// Phase 7.3 — interior EnvCell groups (dungeons / apartments).
//
// Mirrors `buildings.js` for `0x0D…` Environment cells: per-EnvCell
// `THREE.Group` with surface meshes + per-static-object meshes, plus
// portal-graph metadata stashed on the group's `userData` so the
// cell-visibility BFS tick can flip `.visible` per frame.
//
// Coordinate semantics (per `lib.rs:4828-5021`):
//   - `cellOriginX/Y/Z` — already world coords (LB-corner offset added
//     on the wasm side; `landblock_origin_x = (lb_x_byte * 192)` is
//     pre-applied). DO NOT layer another worldOffset on top.
//   - `cellOrientationQw/Qx/Qy/Qz` — full quaternion in AC convention;
//     pass through `acQuatToThree`.
//   - The cell mesh (`takeMesh()`) carries cell-local vertex coords
//     (relative to `cellOrigin`). It must live under a child group
//     whose transform IS `(cellOrigin, cellOrientation)`.
//   - Static-object placements (`takeStaticObjects()`) carry
//     **world-frame** x/y/z + qw/qx/qy/qz. Stab frames are stored
//     landblock-local in the DAT — NOT cell-relative (retail applies
//     them verbatim: CEnvCell::init_static_objects, acclient.c:347955)
//     — so the wasm side adds ONLY the landblock corner offset, never
//     the cell frame. They render as direct children of the cell
//     container with NO additional transform from the cell.
//   - Surface DIDs in the wasm mesh are pre-OR'd with `0x08000000`
//     (Phase 6C closure at commit `bc71009`); the existing
//     `MaterialCache.preload()` chain handles them as ordinary surface
//     fetches.
//
// Output topology (per cell):
//   cellContainer (Group, identity transform; named `envcell-<cellIdHex>`)
//     ├─ meshGroup (Group, position = cellOrigin, quaternion = cellOrientation)
//     │   ├─ Mesh (per-surface geometry — cell-local vertex coords)
//     │   └─ ...
//     └─ Mesh (per-static-object — world-frame, no parent transform)
//
// `cellContainer.userData = { cellId, environmentId, portalCellIds,
// isEnvCell: true }`. The visibility BFS pulls the renderSet from the
// session handle and flips `.visible` on the outer container so both
// the per-cell mesh and the per-static-object children blink in unison.

import * as THREE from "three";
import { RENDER_LAYER_PORTAL_CELL } from "./portal_stencil.js";
import {
  clipAperturesForPunch,
  makeNearPlane,
  makeLosCache,
  isCameraBelowTerrain,
  nodeInLandblock,
  pickSidednessSource,
} from "./portal_clip.js";
// LANE-D `?portalPass2` (default OFF). Import only — nothing here runs, and no
// GPU resource is created, unless PORTAL_PASS2 is true. See scene3d/portal_pass2.js.
import { readPortalPass2Flag, portalPass2Filter, portalPass2DisarmedDiag } from "./portal_pass2.js";
const PORTAL_PASS2 = readPortalPass2Flag(null);
import {
  meshToGeometryGroups,
  meshToFusedGeometry,
  placementToMatrix4,
  acQuatToThree,
} from "./adapter.js";
import { materialCanCastShadow, VERTEX_BAKE } from "./materials.js";
import { fuseSurfaceGroups } from "./cell_fusion.js";
import { mergeCellStatics, cellStaticMergeEnabled } from "./cell_static_merge.js";
import { syncCellStaticGroups } from "./cell_static_groups.js";
import { readSearchParam } from "./search_param.js";
import { landblockOrigin } from "./gpu_batch/row_texture.js";
// ST9 (`?drawPools`, ENVCELL-POOL-SWAP): the interior producer swap. Every
// reader below is behind `envCellPoolsActive()`, which is false unless the full
// F-11.3 chain armed the pooled world (index.js `initPoolWorld`) AND
// `?portalStencil` is off — so the OFF arm never reaches any of it.
// NB single line (the statics.js:80 rule): harnesses that load this module by
// stripping `^\s*import .*$` LINE-wise would leave a dangling `} from ...`.
import { envCellPoolsActive, offerCellSurfacesToPools, poolCellVisibilityTick, poolCellsSetAllVisible, releasePooledCellsForLb } from "./pool_envcells.js";
import { getPoolRegistry } from "./pool_registry.js";
// T13 (ST3, `?geomBundles`): per-LB envcell meshes from HBG1 bundles.
import { geomBundlesActive, assembleEnvcells as assembleGeomEnvcells, cellToGeometryGroups, countGeomFallback } from "./geom_bundles.js";
import { lbKeyOf, isNearPlayerLb } from "./landblock_lru.js";
import { getOcclusionCuller, CELL_SHRINK_M } from "./occlusion_cull.js";
// ?interiorShadowCull (perf 2026-10-17): interiors cast no sun shadows while the
// camera is outdoors.
import { interiorCastWanted, syncCellShadowCast, requestShadowRaster } from "./interior_shadow_cull.js";
// R3-5 `?interiorBatch` (2026-10-30, DEFAULT OFF; `=on` opt-in, `=plan` census
// only): per-landblock merged interior draws with per-cell visibility bits
// (scene3d/gpu_batch/interior_batch.js). Off: seven constant-false branches
// below, nothing called. NB single line (the statics.js:80 line-strip rule).
import { interiorBatchMode, noteInteriorBatchBuilt, ibNoteVisible, syncInteriorBatches, ibNotePooled } from "./gpu_batch/interior_batch.js";
const IB_MODE = interiorBatchMode();
const IB_ON = IB_MODE !== "off";
const CELL_STATIC_GROUPS = !IB_ON && cellStaticMergeEnabled() &&
  !["off", "0", "false", "no"].includes(
    (readSearchParam(globalThis.location?.search ?? "", "cellStaticGroups") || "").trim().toLowerCase());
// ?interiorApertureCull (perf 2026-10-17): outdoors, an interior room is drawn
// only when a door/window it can be seen through is in view.
import {
  interiorApertureCullActive,
  interiorApertureCullMode,
  interiorApertureCullStats,
  apertureViewRects,
  cellSeenThroughApertures,
} from "./interior_aperture_cull.js";
// ST8 stage A (?frameWork, SPEC §3 T21) — W6 chunk-yield adapter; flag OFF
// returns exactly today's setTimeout(0) macrotask yield (byte-identical).
import { frameWorkW6Yield } from "./frame_work.js";
import { STREAM_BAKE_DEFAULT_MAX_IN_FLIGHT } from "./stream_bake_guard.js";
import { guardedCompileAsync } from "./bake_prewarm.js";
import { modelMeshFetcher, surfacePixelsFetcher } from "./bake_worker_client.js";
import { attachStaticDefaultScriptsWorld, tickStaticScriptRadius } from "./statics.js";
// Task #9 — interior animated scenery (banners/flags via default_animation 0x03).
import { attachAnimatedScenery, animSceneryEnabled } from "./animated_scenery.js";
import { objectBakeAllowed, buildingBakeAllowed, tickObjectRadius } from "./object_radius.js";
// ?flightResidency (flight experience Phase 1): the object window follows the flight-biased centre.
import { flightResidencyEnabled, residencyCentreLbKey, flightLightActive } from "./residency.js";
const FLIGHT_RESIDENCY_ON = flightResidencyEnabled();
// Non-solid arrival gizmo. In the Olthoi nest (02fd03a6) this two-metre
// red arrow shares the exact drop point with the player. Keep it available
// to map authors, and skip only this Setup in the EnvCell static list.
const SHOW_DROP_MARKERS = new URLSearchParams(globalThis.location?.search || "").get("cellDropMarkers") === "on";
const renderCellStatic = (did) => did !== 0x02000c39 || SHOW_DROP_MARKERS;
// ?objWindowRig (flight experience, 2026-11-01; DEFAULT ON, `=off` escape). The object window (?objRadius) and
// the static-script radius were centred on the wasm RENDER SET. In flight that set stops following the aircraft
// (the 1070 tour A residency log: 603 of 641 object-window hides fired at Chebyshev 4 from the aircraft — inside
// the window — and 690 of 777 statics attaches landed at d = 4, then were hidden on arrival against the stale
// centre: the owner's "trees only around Holtburg"). The window is now centred on the RIG's landblock (the same
// centre the slot grid and its object gate use; outdoors on foot it is the render set's landblock), flight-biased
// under ?flightResidency, and ticked every frame from index.js so an empty render set cannot freeze it.
export const OBJ_WINDOW_RIG_ON = (() => {
  try {
    const v = (new URLSearchParams(globalThis.location?.search || "").get("objWindowRig") || "").trim().toLowerCase();
    return !(v === "off" || v === "0" || v === "false" || v === "no");
  } catch (_) {
    return true;
  }
})();
/**
 * The object window's centre set: the rig's landblock (flight-biased), or the render set's landblocks when the
 * rig is unknown / ?objWindowRig=off. Reuses one scratch Set per scene.
 */
export function objectWindowCentres(scene3d, seen) {
  const out = scene3d._objWindowSeenScratch || (scene3d._objWindowSeenScratch = new Set());
  out.clear();
  let rig = null;
  if (OBJ_WINDOW_RIG_ON) {
    try { rig = scene3d.landblockLru?.getCurrentLbId?.(); } catch (_) { rig = null; }
  }
  if (typeof rig === "number" && rig !== 0) {
    const k = ((rig >>> 16) << 16) >>> 0;
    out.add(FLIGHT_RESIDENCY_ON ? residencyCentreLbKey(k) : k);
    return out;
  }
  if (seen) for (const k of seen) out.add(FLIGHT_RESIDENCY_ON ? residencyCentreLbKey(k) : k);
  return out;
}
import {
  VIEWER_CELL_ON,
  VIEWER_SPHERE_RADIUS_M,
  VIEWER_PIVOT_Z_M,
  isIndoorCellId,
  publishViewerCell,
  viewerIndoorOr,
  viewerState,
} from "./viewer_cell.js";
// cells-portals-1 — `?rigCellGate` (DEFAULT ON since 2026-10-19, `=off`
// escape): tickPortalSeal publishes the walk's outside-view count for the
// gate's landcell-rig clause.
import { rigCellGateEnabled } from "./rig_cell_gate.js";
// `?reversedZ=on` (shader_logdepth.js REVERSED-Z): every MVP below feeds code
// written for GL clip space (the wasm frustum + PView walks, portal_clip,
// interior_aperture_cull). glClipProjection returns the camera's own matrix on
// the log buffer (no copy) and a GL-convention copy under reversed depth.
import { glClipProjection } from "./shader_logdepth.js";
const _glClipProj = new THREE.Matrix4();
// cells-portals-2 — `?indoorLandscapeGate` (DEFAULT ON since 2026-10-19, `=off`
// escape): tickPortalSeal decides whether the armed indoor frame may skip the
// landscape (retail LScape::draw runs only under `outside_view.view_count`,
// acclient.c:461476).
import {
  indoorLandscapeGateEnabled,
  indoorLandscapeSkip,
  indoorLandscapeCellState,
  widenClipXY,
  boxQueryMvp,
  minDistToApertures,
  INDOOR_LANDSCAPE_GATE_STATS,
  INDOOR_LANDSCAPE_MIN_ZERO_FRAMES,
  INDOOR_LANDSCAPE_NEAR_PORTAL_M,
  INDOOR_LANDSCAPE_WIDE_CLIP,
} from "./indoor_landscape_gate.js";

// ?cellBugParity=retail keeps indoor cells visible from outdoors — matches a known retail rendering quirk for nostalgia research.
const CELL_BUG_PARITY = (() => {
  try {
    if (typeof globalThis !== "undefined" && globalThis.location && globalThis.location.search) {
      return new URLSearchParams(globalThis.location.search).get("cellBugParity") === "retail";
    }
  } catch (_) {}
  return false;
})();

// ?cellStaticBias — default-ON (2026-07-06). Nudge EnvCell décor props (wall/
// floor-flush SetupModels — tapestries, sconces, signs, rugs) a hair toward the
// camera in log-depth space via getCachedStaticBias, so they win the coplanar
// depth tie against the cell wall/floor they sit on instead of z-fighting it
// (the "z-fight near walls" seen in dungeon hallways + building interiors). The
// biased material is a cache-owned CLONE — the shared getCached base is never
// mutated. `=off` restores the plain shared getCached material (A/B escape).
const CELL_STATIC_BIAS = (() => {
  try {
    if (typeof globalThis !== "undefined" && globalThis.location && globalThis.location.search) {
      return new URLSearchParams(globalThis.location.search).get("cellStaticBias") !== "off";
    }
  } catch (_) {}
  return true;
})();

// ?indoorDepthSplit (2026-08-04) — TERRAIN-OVER-INTERIORS, camera-inside case.
//
// Retail's indoor frame is NOT a shared-depth pass. `SmartBox::RenderNormalMode`
// (acclient.c:144889) branches on `(viewer.objcell_id & 0xFFFF) < 0x100`; the
// EnvCell branch calls `DrawInside` → `PView::DrawCells(pview, 0)`
// (acclient.c:461450), which does, in order:
//   1. `if (outside_view.view_count)` → `LScape::draw` (:461480), the landscape
//      SCREEN-CLIPPED to the accumulated exterior-portal view polygons
//      (`cliplandscape = 1`, acclient.c:45789);
//   2. `Clear(4 /*Z only*/, …, 1.0f)` (:461484) — a FULL-SCREEN depth wipe
//      (`RenderDeviceD3D::Clear` resets to the full presentation rect first,
//      acclient.c:457577), colour untouched;
//   3. `DrawPortalPolyInternal(portal, /*zClear=*/0)` (:461536) for every portal
//      with `other_cell_id == -1`, re-stamping the exterior portal PLANES at
//      their true depth;
//   4. `DrawEnvCell` per cell of `cell_draw_list`, then `DrawObjCellForDummies`.
// There is no terrain-vs-building exclusion anywhere in retail — the Z wipe IS
// the mechanism. So terrain physically cannot occlude an interior indoors.
//
// Our pipeline dropped the equivalent split on 2026-05-29 (see the long note in
// atmosphere_pipeline.js `preFrameSkySync`) because it fired whenever the
// player's cell classified indoor — and building plots ARE EnvCells, so it drew
// interiors/basements/downhill cottages THROUGH terrain while the player stood
// visually outside. The regression was NOT the clear; retail does the clear.
// It was (a) the trigger and (b) WHAT the second pass drew: retail draws
// `cell_draw_list` — the portal-clipped BFS from the viewer's own cell — while
// we draw the UNION of the PView walk and the raw AABB-frustum set, which under
// `?stablist` admits every frustum-visible SeenOutside cell in town.
//
// Modes:
//   off    (DEFAULT) — byte-identical to today. No split, no set restriction.
//   on               — arm when `isCurrentCellIndoor()` AND the camera is
//                      BELOW the terrain surface at its own (x, y). That
//                      second clause is the precise anti-regression: standing
//                      on a Holtburg plot the camera is ABOVE terrain, so the
//                      split cannot arm; a camera under the surface is exactly
//                      the case where the heightfield encloses it and terrain
//                      wins depth in every horizontal direction (the reported
//                      Yaraq bug). Fails CLOSED on an unbaked landblock.
//   retail           — arm on `isCurrentCellIndoor()` alone (retail :144889),
//                      for A/B against the historical see-through.
// In BOTH armed modes the cells pass is restricted to the portal set (retail
// `cell_draw_list`), dropping the frustum/stablist admissions.
const INDOOR_DEPTH_SPLIT = (() => {
  try {
    if (typeof globalThis !== "undefined" && globalThis.location) {
      const v = new URLSearchParams(globalThis.location.search || "").get(
        "indoorDepthSplit",
      );
      if (v === "off") return "off";
      if (v === "retail") return "retail";
      if (v === "strict") return "strict";
      return "on"; // DEFAULT-ON (2026-08-04 — user-verified live indoors on R9 290)
    }
  } catch (_) {}
  return "off";
})();

// ROUND 5 BOOT BANNER. The round-4 transition log never reached the user's
// console even though the behaviour changed — the signature of a STALE
// service-worker bundle (`holtburger-content-v2` caches JS across Ctrl+R and
// browser restarts; only `?nosw=1` clears it), which would also explain the
// round-4 report exactly: round-3 code armed off the CAMERA (so it worked when
// fully inside, where the camera is also below grade) and had no log at all.
// This line is emitted at MODULE LOAD, before any tick, so its ABSENCE is
// itself the diagnosis: no banner ⇒ stale bundle ⇒ add `?nosw=1`.
const INDOOR_SPLIT_BUILD = "2026-08-04-r5";

// ?punchSidedness (2026-08-04 round 7) — SHIPPED DEFAULT: OFF (absent → "off",
// owner-directed 2026-08-12; see the reader below). Off is the round-4
// behaviour the user confirmed working outdoors. `=on` (also 1/true/yes)
// enables the retail `portal_side` sidedness gate; `=heuristic` the AABB-centre
// A/B arm. Comments below that describe it as "on by default" record the
// flip history of 2026-08-12, NOT the current default.
//
// The round-5 sidedness gate (`apertureFacesAway`) regressed the outdoor punch.
// It rests on the sign of "is the room centre inside or outside this doorway",
// derived from the cell's AABB centre, and that sign is unreliable for real AC
// rooms: a doorway in a long wall puts the AABB centre near the wall plane, and
// an L-shaped or multi-part cell can put it outside the room entirely. Round 7
// added an orientation-confidence guard (`SIDEDNESS_MIN_INWARD_M`) so the gate
// fails OPEN when the sign is untrustworthy — but "outdoor punch works" is a
// confirmed-good state and a speculative gate does not get to risk it by
// default. `?punchSidedness=on` to A/B the far-side-door fix it was written for.
//
// ── PORTAL-FLAGS-DECODE (2026-08-11) — the flag is now THREE-VALUED ──────
// The premise above ("we cannot know which face is outside, so we infer it
// from the AABB centre") was false. `CellPortal.flags` bit 1 IS `portal_side`,
// retail's own Sidedness for the polygon plane — it was simply never decoded,
// because the bit is stored INVERTED (acclient.c:362389) and neither ACE nor
// DRW carries the inversion. It is exact: measured over the retail baseline it
// names the owning room's interior on 15,186/15,186 outdoor-facing portals,
// none on-plane (holtburger-dat tests/cell_portal_flags_parity.rs).
//
//   absent / =off  DEFAULT (owner-directed 2026-08-12) — no sidedness gate.
//                  Byte-identical to the round-4 arm the user confirmed
//                  working outdoors.
//   =on            the retail `portal_side` gate — the REAL flag, via the v3
//                  export. No confidence guard, because there is nothing to
//                  be unconfident about.
//   =heuristic     the round-5/7 AABB-centre inference, kept ONLY as the
//                  A/B reference arm for the eye test.
//
// -- The case for ON (it WAS default-on for part of 2026-08-12, after a
// flip / revert / measure / re-flip; the owner then set it back to OFF) --
// The paragraph above explains why this sat opt-in: a *speculative* gate does
// not get to risk a confirmed-good outdoor punch. That reason is now void --
// the gate is not speculative. It reads retail's own `portal_side` bit and
// agrees with the retail baseline on 15,186/15,186 outdoor-facing portals.
//
// What moved it: the owner reported "the sideportalpunch is making windows
// visible through roofs, walls etc". S12 lane B root-caused it -- retail's
// PView::ConstructView clears THREE rejects before it punches (sidedness;
// GetClip + `if (!ppoly) return 0`; CEnvCell::GetVisible + Render::copy_view)
// and we implement ONE of the three. Our only occlusion gate is
// terrainRayBlocked, which samples the terrain HEIGHTFIELD -- and a roof is
// not terrain. The punch material is AlwaysDepth writing FAR_DEPTH, so an
// aperture behind a roof overwrites that roof's DEPTH while its COLOUR stays.
// Structural, not tuning. Measured on the T4 (s12-B-holtburg-roof-THREEWAY):
// with the gate ON the aperture stops drawing through the slates and the
// frame matches the `?portalPunch=off` reference -- the claim is "on matches
// no-punch", not the weaker "on looks better than off".
//
// THE FULL HISTORY, because this default moved three times in one night and a
// bisect will land in the middle of it: flipped ON (421cdf0a) -> reverted to OFF
// (e8a94405, converse case unmeasured) -> MEASURED (26c7cd63) -> ON again ->
// OFF (owner-directed isolation arm; the current default — see the reader).
// The revert was conditional on exactly the measurement that then arrived; both
// risks it named are closed:
//   (1) DAT-space vs AC-WORLD-space. The 15,186/15,186 portal_side parity is a
//       DAT-space number; the live gate applies the plane in world space after
//       the wasm->world transform, where a reflection would invert it silently.
//       mkprobe's census tests that link TWO-SIDED: per aperture it asks the
//       SHIPPED gate for a verdict at the owning cell's AABB centre (inside ->
//       must drop) AND at that point's mirror through the aperture plane
//       (outside -> must allow); an inversion fails every case. 127 apertures,
//       0 bad, 0 degenerate, 18 of them "strong" (centre >= 2.0 m off plane)
//       and correct in BOTH directions.
//   (2) the n-low 8 offered / 0 kept / 8 BACKFACE row. mkaudit re-ran that exact
//       camera and classified every drop: 1 correctDrop, 0 SUSPICIOUS (the
//       far-side regression signature), 7 near-plane weakWitness. suspicious is
//       0 and offenders empty across all eight probe cameras.
// And the punch still fires at ground level square-on, cameras derived from
// geometry rather than from the gate: door1 3/5 kept, door2 3/4, door3 3/4,
// door4 13/24, walls 26/46 and 13/58 -- with sidednessSource "flag" and the T4
// renderer asserted in-page on every row.
// HONEST LIMIT (the verdict's own words): 7 of the 8 n-low drops are weak
// witnesses the audit alone cannot adjudicate; they are covered by the census's
// weak bucket (109 cases, 0 bad). The claim is 0 proven-wrong out of 8 and
// 127/127 two-sided agreement on the sign -- not 8 independently proven drops.
// Absent / `?punchSidedness=off` = no gate, byte-identical to the old arm.
const PUNCH_SIDEDNESS_MODE = (() => {
  try {
    if (typeof globalThis !== "undefined" && globalThis.location) {
      const v = new URLSearchParams(globalThis.location.search || "")
        .get("punchSidedness")?.toLowerCase();
      if (v === "on" || v === "1" || v === "true" || v === "yes") return "on";
      if (v === "heuristic") return "heuristic";
    }
  } catch (_) {}
  // ⚠ DEFAULT OFF — OWNER-DIRECTED 2026-08-12; `?punchSidedness=on` opts in.
  return "off";
})();

/** Back-compat boolean for the diag lines: "is a sidedness gate armed at all". */
const PUNCH_SIDEDNESS = PUNCH_SIDEDNESS_MODE !== "off";

// ── CORRECTED 2026-08-12: the "terrain-batch wants 17 texture units" warning
// is NOT a renderer fault, and is not a candidate cause of any black frame.
// It was the leading competing explanation when this flag was flipped off for
// a session; it is a red herring, and it is written down here because it is
// loud enough (42 warnings/second) to re-recruit the next person who reads a
// console.
//
// MEASURED on the owner's 1070 (`gl.getProgramParameter(prog, ACTIVE_UNIFORMS)`
// + `gl.getActiveUniform` over all 89 live programs):
//   terrain-batch declares 17 active samplers, in this driver order —
//     batchingTexture, batchingIdTexture,            <- three.js BatchedMesh, VERTEX stage
//     uAtlas, uAtlasNormalAo, uEnvCube, uVertexTypes, uRoadTexture,
//     uTerrainPalette, uTerrainDetailNormalArray, uTerrainDetailTex,
//     uMacroTex, uMergeData, uAlphaMasks, uCloudShadowMap,
//     uCsmShadowMap0, uCsmShadowMap1, uCsmShadowMap2   <- 15 authored, FRAGMENT stage
//
// WHY IT IS BENIGN. three.js warns when its allocation counter reaches
// `capabilities.maxTextures`, which is `MAX_TEXTURE_IMAGE_UNITS` (16 here) —
// a FRAGMENT-stage limit — but the counter is global across both stages. The
// limits that actually bind are: distinct units per stage <= 16 (we use 15 in
// the fragment stage and 2 in the vertex stage) and the unit INDEX passed to
// glUniform1i < MAX_COMBINED_TEXTURE_IMAGE_UNITS, which this GPU reports as
// 32. Unit 16 is therefore legal, nothing fails to bind, and the terrain
// visibly draws correctly on a live screencast while the warning fires ~once
// per frame. Do not "fix" this by dropping a terrain feature.
// SILENCED 2026-10-07: scene3d/index.js now sets
// renderer.capabilities.maxTextures to MAX_COMBINED_TEXTURE_IMAGE_UNITS, the
// limit three.js's shared unit counter actually has to stay under. It was
// re-verified on the 1070: unit 16 bound, gl.getError() == 0.
//
// WHAT IT DOES COST, and the real follow-up: the authored budget documented in
// `terrain_shared_glsl.js` ("the monolith is at 16/16 fragment texture units")
// no longer describes the shipped path — DEFAULT-ON `?terrainBatch` renders
// through a BatchedMesh, which adds those two vertex samplers on top. The
// fragment stage is at 15/16 with HB_TERRAIN_TRAIL_MAP off, so exactly ONE
// authored fragment sampler of headroom remains, and adding a second (trail
// map + anything) is a REAL overflow rather than a warning. The clean fix when
// someone needs that headroom is to pack uCsmShadowMap0/1/2 into one
// sampler2DArray (3 units -> 1); it is not urgent and it is not this file.

// `?punchLosSunken` (2026-08-10) — DEFAULT-ON, `=off` restores the round-7
// terrain-LOS verdict. See `terrainRayBlocked` in portal_clip.js: a below-grade
// aperture makes the tail of the camera→aperture segment run underground, which
// the LOS march read as an occluder and dropped — the Yaraq blacksmith's sunken
// room with grass drawn over it. `=off` is the isolation arm for the eye test
// (compare `__diag`-free one-paste `liveScene3d._portalPunchDiag.dropped.terrain`
// between the two arms; ON should drop strictly fewer).
const PUNCH_LOS_SUNKEN = (() => {
  try {
    if (typeof globalThis !== "undefined" && globalThis.location) {
      const v = new URLSearchParams(globalThis.location.search || "")
        .get("punchLosSunken")?.toLowerCase();
      if (v != null) return !(v === "off" || v === "0" || v === "false" || v === "no");
    }
  } catch (_) {}
  return true;
})();

/** Mirrors the `?portalPunch` reader in index.js so the diag can report it. */
const PORTAL_PUNCH_FLAG_ON = (() => {
  try {
    if (typeof globalThis !== "undefined" && globalThis.location) {
      return new URLSearchParams(globalThis.location.search || "")
        .get("portalPunch")?.toLowerCase() !== "off"; // DEFAULT-ON 2026-08-04
    }
  } catch (_) {}
  return false;
})();

/** Last `?portalPass2` verdict, module-scoped so `__portalPass2.last()` works
 *  regardless of which scene3d instance is live. */
let _portalPass2Last = null;

// Boot banner + flag mirror (round 7). `_portalPunchDiag === undefined` cost a
// round-trip because it could mean "flag off", "stale bundle", or "the tick
// never ran". `window.__portalPunch` is stamped at MODULE LOAD, so its absence
// means STALE BUNDLE and nothing else; `enabled` settles flag presence at a
// glance; and `_portalPunchDiag` is stamped on EVERY tick when the flag is on,
// including every early-return path.
try {
  globalThis.__portalPunch = {
    build: INDOOR_SPLIT_BUILD,
    enabled: PORTAL_PUNCH_FLAG_ON,
    sidedness: PUNCH_SIDEDNESS,
    // Which arm `?punchSidedness` selected: off | on | heuristic. The bare
    // boolean above cannot distinguish the real flag from the round-5
    // inference, and an eye test has to know which one it is looking at.
    sidednessMode: PUNCH_SIDEDNESS_MODE,
  };
  // LANE-D diag surface. Stamped at MODULE LOAD for the same reason
  // `__portalPunch` is: absent === STALE BUNDLE, and nothing else.
  // `last()` returns the per-BUILDING breakdown (offered/kept/droppedOccluded
  // per group, in back-to-front draw order) from the most recent armed tick —
  // the "armed vs unarmed" tell the next session needs.
  globalThis.__portalPass2 = {
    enabled: PORTAL_PASS2,
    // Read from a module-scoped stamp, NOT from `liveScene3d`: that global is a
    // one-time init snapshot, so a late-stamped field on it reads null forever.
    last: () => _portalPass2Last,
  };
  if (PORTAL_PASS2) {
    // eslint-disable-next-line no-console
    console.log(
      "[portalPass2] ARMED (default is OFF) — per-building grouping + " +
      "back-to-front order + nearer-building occluder; read __portalPass2.last()",
    );
  }
  if (PORTAL_PUNCH_FLAG_ON) {
    // eslint-disable-next-line no-console
    console.log(
      `[portalPunch] build=${INDOOR_SPLIT_BUILD} enabled=true sidedness=${PUNCH_SIDEDNESS_MODE} ` +
      `— if you do not see this line, your bundle is STALE: add ?nosw=1`,
    );
  }
} catch (_) {}
/** Last logged `armed|reason`, module-scoped so a scene rebuild cannot reset it. */
let _indoorSplitLastLog = null;
if (INDOOR_DEPTH_SPLIT !== "off") {
  try {
    // eslint-disable-next-line no-console
    console.log(
      `[indoorDepthSplit] build=${INDOOR_SPLIT_BUILD} mode=${INDOOR_DEPTH_SPLIT} ` +
      `— if you do not see this line, your bundle is STALE: add ?nosw=1`,
    );
  } catch (_) {}
}

/** Metres the camera must sit below the terrain surface before "on" arms. */
const INDOOR_SPLIT_BELOW_TERRAIN_M = 0.5;

// ── Which geometry the armed cells pass must draw (2026-08-04 round 2) ──
//
// Round 1 assumed "interior == cellsGroup (layer 1)". Live verification killed
// that: at the Holtburg meeting hall (cell 0xA9B4011A) the split armed
// correctly but the ROOM VANISHED, because `cellContainers3d` was EMPTY and
// `cellsGroup` had no layer-1 meshes there — so the world pass (WORLD_ONLY)
// excluded nothing useful and the cells pass (INDOOR_ONLY) had nothing to draw.
//
// What is actually on screen inside a town building, established by reading
// every layer assignment in scene3d/ (`rg -n 'layers\.(set|enable|disable)'`):
//   · terrainGroup   — index.js:1318, NEVER stamped → layer 0
//   · buildingsGroup — index.js:1319, NEVER stamped → layer 0  ← the room SHELL
//   · staticsGroup   — index.js:1320, NEVER stamped → layer 0  ← interior props
//   · cellsGroup     — index.js:1343 → layer 1 (EnvCell surfaces, when baked)
//   · entitiesGroup  — index.js:1344 → layer 1
// The building MODEL carries the walls you see from inside (retail draws it via
// `DrawBuilding`/`CBuildingObj`, separately from the EnvCells `DrawEnvCell`
// draws). So the interior lives MOSTLY ON LAYER 0, alongside terrain — which is
// exactly why the shared-depth pass lets terrain occlude it, and why splitting
// on the existing layer scheme could never fix it.
//
// (The DAT confirms the EnvCells are real — WorldBuilder.Terminal
// `pvs-visibility-snapshot 0xA9B4011A` returns a 9-cell portal graph
// 0xA9B40116-0xA9B4011E. Their absence from `cellContainers3d` on the probe box
// is a SEPARATE streaming gap, noted in the docs row. The fix below does not
// depend on it either way.)
//
// The fix: while armed, move buildingsGroup + staticsGroup onto the INDOOR
// layer, so the passes become "terrain" vs "everything else" — retail's actual
// division (`LScape::draw` then Z-wipe then the cell/building draws). Chosen
// over moving TERRAIN to a new layer because layer 1 is already the codebase's
// "indoor content" layer and is therefore already covered by:
//   · every light (`lighting.js:276/2466/2642`, `csm.js:245`,
//     `atmosphere_lights.js:174-175` all `layers.enable(1)`) → no black geometry
//   · every raycaster (`picking.js:476`, `ragdoll_env.js:136-137`) → picking,
//     ragdoll ground contact and decal placement keep working
// Moving terrain to a fresh layer 3 would have broken all of those. Terrain
// never moves, so nothing that depends on terrain being on layer 0 is touched.
// Blood decals are parented to entitiesGroup (blood_decals.js:862), not to
// these two groups, so the layer-0 restore cannot strand them.
//
// Consequence: NO mask change is needed in atmosphere_pipeline.js — the armed
// world pass keeps `CAM_LAYER_MASK_WORLD_ONLY` (now = terrain alone) and the
// armed cells pass keeps `CAM_LAYER_MASK_INDOOR_ONLY` (now = shell + props +
// EnvCells + entities). Off-state is still byte-identical: nothing is ever
// re-layered unless the flag arms.
const SPLIT_RELAYER_GROUPS = ["buildingsGroup", "staticsGroup"];
const RENDER_LAYER_WORLD = 0;
const RENDER_LAYER_INDOOR = 1;
/** Backstop re-stamp cadence while armed, in ticks (catches any signature miss). */
const SPLIT_RELAYER_BACKSTOP_TICKS = 60;

/**
 * Does this top-level buildings/statics child belong to landblock `lbKey`?
 *
 * NARROWING GRANULARITY (the honest answer to "operate at whatever granularity
 * the baked path offers"): the baked path offers PER-LANDBLOCK, not per-cell.
 * Top-level children carry `userData.landblockId` (buildings.js:490 per
 * placement, statics.js:1257 per static, static_batch_x:1758 per batched
 * surface); merged instanced statics instead carry `coversLbKeys`
 * (statics.js:1444) and can span several LBs. There is no per-cell mapping to
 * narrow with, so the split narrows to the player's own LB.
 *
 * FAILS CLOSED on an untagged node — it stays on layer 0 and keeps its terrain
 * occlusion. That direction is deliberate: leaving a node behind means the
 * original bug persists for that node (no NEW artifact), whereas hoisting an
 * unknown world-spanning merged batch past the depth clear would manufacture a
 * fresh see-through. The room SHELL is a tagged building placement, so the
 * thing the fix exists for is always covered.
 */
// Implementation lives in portal_clip.js (pure, unit-tested); see the doc
// comment there for the fail-closed rationale and the userData shapes.
const _nodeInLandblock = nodeInLandblock;

/**
 * Move (or restore) the player's-landblock buildings/statics between the WORLD
 * and INDOOR layers. Other landblocks are left on layer 0 on purpose: they then
 * draw in the pre-clear world pass alongside terrain, KEEPING their terrain
 * occlusion, and their colour survives the depth clear — so the town seen
 * through the doorway looks exactly as it does today. Only the LB you are
 * standing in is hoisted past the clear.
 *
 * PERF (2026-08-04). This is re-entered whenever `_splitGroupSignature` moves,
 * and that signature is the raw child count of `buildingsGroup` +
 * `staticsGroup` — which changes on EVERY streaming add anywhere in the ring,
 * i.e. on most frames while a town is still settling. Re-stamping a subtree
 * that is already on the target layer is pure waste, so a node records its
 * stamped layer in `userData.__splitLayer` and is skipped on the next pass.
 * `force` (used by the periodic backstop and by every transition) ignores the
 * tag, so the safety net that catches a node which grew children after being
 * stamped still runs — just at 1/SPLIT_RELAYER_BACKSTOP_TICKS of the cost.
 */
const _stampStack = [];
function _stampSplitLayers(scene3d, layer, lbKey, force = false) {
  let hoisted = 0;
  let skipped = 0;
  let already = 0;
  for (let gi = 0; gi < SPLIT_RELAYER_GROUPS.length; gi++) {
    const g = scene3d?.[SPLIT_RELAYER_GROUPS[gi]];
    const children = g && g.children;
    if (!Array.isArray(children)) continue;
    try {
      for (let ci = 0, clen = children.length; ci < clen; ci++) {
        const child = children[ci];
        if (!child || !_nodeInLandblock(child, lbKey)) { skipped++; continue; }
        const ud = child.userData;
        const subLen = Array.isArray(child.children) ? child.children.length : 0;
        if (!force && ud && ud.__splitLayer === layer && ud.__splitChildCount === subLen) {
          already++;
          hoisted++;
          continue;
        }
        _stampStack.length = 0;
        _stampStack.push(child);
        while (_stampStack.length > 0) {
          const o = _stampStack.pop();
          if (o.layers) o.layers.set(layer);
          const kids = o.children;
          if (Array.isArray(kids)) {
            for (let ki = kids.length - 1; ki >= 0; ki--) {
              const k = kids[ki];
              if (k) _stampStack.push(k);
            }
          }
        }
        _stampStack.length = 0;
        if (ud) {
          ud.__splitLayer = layer;
          ud.__splitChildCount = subLen;
        }
        hoisted++;
      }
    } catch (_) {
      _stampStack.length = 0;
      /* a mid-traverse mutation must never break the tick */
    }
  }
  // DIAGNOSTIC (2026-08-04 round 2). `hoisted === 0` means the split had
  // NOTHING to move and can only be drawing EnvCell geometry — which is
  // precisely the round-1 failure (empty `cellContainers3d` ⇒ blank room).
  // Publishing it makes that state observable from the probe instead of
  // needing a screenshot to notice. See the docs row's atlas caveat: under
  // the default `?statAtlas` / `?buildingBatch` the building shell is merged
  // into cross-LB `BatchedMesh` buckets that deliberately carry NO
  // `userData.landblockId` (static_atlas.js:1012), so it CANNOT be hoisted
  // and `hoisted` will be low or zero.
  if (scene3d) {
    scene3d._splitRelayerDiag = { layer, lbKey, hoisted, skipped, already, force };
  }
  return hoisted;
}

/**
 * Cheap change detector for "did new geometry stream into these groups".
 * Meshes added while armed default to layer 0 and would otherwise be drawn in
 * the pre-clear world pass — i.e. occluded by terrain, the very bug — until
 * the next backstop. Batched surfaces also MOVE between buildingsGroup and
 * staticsGroup (static_batch_x / static_atlas), and any such move changes at
 * least one child count.
 */
// DEFECT 3 (fountain particles vanish when an interior is viewed from outside
// through `?portalPunch`) was fixed at EMISSION TIME on 2026-08-04; the
// per-tick `staticsGroup` sweep and its `INDOOR_PARTICLE_LAYER` gate that used
// to live here are retired.
//
// ROOT CAUSE (unchanged, recorded for the next reader). The static
// ParticleManager is constructed with `scene: scene3d.staticsGroup`
// (statics.js), and the emitter adds each live mesh to THAT SCENE, not to its
// anchor (`particle_emitter.js` `this._scene.add(mesh)`; `particle_manager.js`
// `this._scene.add(im)` for instanced buckets). The anchor Group is only a
// transform frame read via `_resolveAnchorFrame`. So particle meshes are FLAT
// SIBLINGS of the anchor, and they used to be on LAYER 0 — under the punch the
// world pass paints them, the punch stamps far-Z in the aperture, and the cells
// pass paints the interior OVER them. Fully inside there is no split, which is
// why they only vanished when looking in from outside.
//
// THE FIX now lives where the interior/outdoor distinction actually exists:
// statics.js `_runStaticParticleChain` derives `renderLayer` from the anchor's
// `userData.isCellStaticScriptAnchor` and passes it through
// `manager.addEmitter(req)`; the manager stamps every slot mesh in its
// meshFactory and keys instanced buckets by (gfxobj, layer). Interior emitters
// land on layer 1 and ride the cells pass; outdoor ones stay on layer 0 and are
// correctly occluded by the punch — the discrimination the sweep could not do,
// which is why it was never promoted past default-OFF. `?indoorParticleLayer=off`
// (read in statics.js) disables the mechanism.
//
// NOTE for anyone adding a layer sweep here again: `_stampSplitLayers` below
// cannot reach particle meshes anyway — it only descends children that pass
// `nodeInLandblock`, and a particle mesh carries neither `landblockId` nor
// `coversLbKeys`. That is also what makes the emission-time stamp stable.

function _splitGroupSignature(scene3d) {
  let sig = 0;
  for (const name of SPLIT_RELAYER_GROUPS) {
    const g = scene3d?.[name];
    sig = sig * 65537 + (g?.children?.length ?? 0);
  }
  return sig;
}

// Scratch objects for the per-frame AC-space camera derivation (allocation-free).
const _acCamVec = { x: 0, y: 0, z: 0 };
const _acFwdVec = { x: 0, y: 0, z: 0 };
const _v3a = new THREE.Vector3();
const _v3b = new THREE.Vector3();

/**
 * Camera position + forward in AC world coords (Z-up), derived by pulling the
 * THREE-space camera back through `worldRoot`'s AC→THREE rotation. The camera
 * lives OUTSIDE worldRoot (see `tickCellVisibility3D`'s MVP note), so
 * `worldToLocal` is the exact inverse of the transform the aperture vertices
 * were authored in. Returns false when the inputs aren't ready.
 */
function acCameraFrame(camera, worldRoot) {
  if (!camera || !worldRoot) return false;
  try {
    camera.getWorldPosition(_v3a);
    // A point one metre down the view axis; the DIFFERENCE of the two
    // worldToLocal results is the rotated direction (translation cancels).
    camera.getWorldDirection(_v3b);
    _v3b.add(_v3a);
    worldRoot.worldToLocal(_v3a);
    worldRoot.worldToLocal(_v3b);
    if (!Number.isFinite(_v3a.x) || !Number.isFinite(_v3b.x)) return false;
    _acCamVec.x = _v3a.x; _acCamVec.y = _v3a.y; _acCamVec.z = _v3a.z;
    _acFwdVec.x = _v3b.x - _v3a.x;
    _acFwdVec.y = _v3b.y - _v3a.y;
    _acFwdVec.z = _v3b.z - _v3a.z;
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * DEFECT 1 (2026-08-04 round 4) — the local player's position in AC WORLD
 * metres, or null.
 *
 * Round 3 armed the split from the CAMERA position alone. In third person the
 * camera trails the player and sits ABOVE the terrain surface while the player
 * is under it — which is exactly a sunken Yaraq shop, and exactly why the user
 * saw "no difference". Arming needs the player position too.
 *
 * TWO TRAPS this function exists to encapsulate:
 *   · `getLocalPlayerPose()` returns LANDBLOCK-LOCAL x/y. `terrainHeightAt`
 *     wants AC world metres, so the landblock corner (192 m per LB, byte-packed
 *     into the id) must be folded in — the same conversion camera.js's
 *     `__cam.world()` does at camera.js:1204-1218. Passing the raw local x/y
 *     would sample a landblock near the world origin and return null or a
 *     wildly wrong height.
 *   · the returned pose is a WASM BOX and must be `.free()`d or it leaks every
 *     frame (same note as camera.js `_integratorWorldPose`).
 */
function playerAcPosition(sessionHandle) {
  if (!sessionHandle || typeof sessionHandle.getLocalPlayerPose !== "function") {
    return null;
  }
  let p = null;
  try {
    p = sessionHandle.getLocalPlayerPose();
    if (!p) return null;
    const lb = p.landblockId >>> 0;
    const out = {
      x: ((lb >>> 24) & 0xff) * 192 + p.x,
      y: ((lb >>> 16) & 0xff) * 192 + p.y,
      z: p.z,
    };
    return Number.isFinite(out.x) && Number.isFinite(out.y) && Number.isFinite(out.z)
      ? out
      : null;
  } catch (_) {
    return null;
  } finally {
    try { p?.free?.(); } catch (_) { /* already released */ }
  }
}

/**
 * `terrainHeightAt` bound to a session handle, or null when unavailable
 * (missing export on a stale `pkg/` → callers degrade to "unknown height",
 * which fails CLOSED for the split arm and OPEN for the LOS cull).
 *
 * Memoised on the handle so the two per-frame consumers don't allocate a
 * fresh closure every rAF tick.
 */
let _heightSamplerHandle = null;
let _heightSampler = null;
function heightSamplerFor(sessionHandle) {
  if (!sessionHandle || typeof sessionHandle.terrainHeightAt !== "function") {
    return null;
  }
  if (_heightSamplerHandle === sessionHandle) return _heightSampler;
  _heightSamplerHandle = sessionHandle;
  // The method is resolved ONCE: `window.__sessionHandle` is the rejection-feedback Proxy, and a property read per
  // sample went through its `get` trap — the punch's terrain LOS rays read 12-48 samples per ray, several rays per
  // aperture, every frame (1070 uncapped profile: the trap alone was 1.7 % of the main thread). `.bind` keeps the
  // raw wasm object working too (its methods need `this`); the Proxy already returns a bound wrapper.
  const heightAt = sessionHandle.terrainHeightAt.bind(sessionHandle);
  _heightSampler = (x, y) => {
    try {
      return heightAt(x, y);
    } catch (_) {
      return null;
    }
  };
  return _heightSampler;
}

// RND-04 (2026-07-27) — pick the material for one EnvCell surface group.
// `baked` is decided ONCE PER CELL (every group of a cell comes from the same
// packed ModelMesh, so the `acBakedLight` attribute is present on all of them
// or none) and must agree with whether the geometry handed to the Mesh
// actually carries the attribute: under `?vertexBake`'s retail arm the baked
// material drops its direct lighting, so a baked material on un-baked
// geometry reads (0,0,0) and renders the surface black. Falls back to the
// shared `getCached` material whenever the bake is unavailable, which is what
// makes a pre-RND-04 wasm bundle a no-op rather than a blackout.
function cellMaterialFor(scene3d, group, baked) {
  const mc = scene3d.materialCache;
  const mat = baked
    ? mc.getCachedCellBaked(group.surfaceDid)
    : mc.getCached(group.surfaceDid);
  // lighting-materials-7 — `?envDetailTex=on` (default OFF): retail's
  // environment detail pass on the cell STRUCTURE only
  // (RenderDeviceD3D::DrawEnvCell, acclient.c:456894; the statics inside a cell
  // draw without it). Same object back when the flag is off.
  return typeof mc.applyEnvDetail === "function"
    ? mc.applyEnvDetail(mat, "environment", group.surfaceDid)
    : mat;
}

/**
 * ST9 (ENVCELL-POOL-SWAP) — offer one cell's resolved surface groups to the
 * (sector × class) draw pools. Returns a per-group "was pooled" array (or null
 * when the pooled world is not armed), and the caller buckets/builds ONLY the
 * groups that came back refused.
 *
 * The instance transform is the cell's mesh-group matrix: a cell surface's own
 * local TRS is identity and the cell CONTAINER carries none, so `meshGroup`'s
 * matrix is the member's transform in cells-group space — which is the space
 * the "ec" pools live in (`pool_envcells.js#armEnvCellPoolGroups`).
 *
 * Shadow flags are PER SURFACE here, not the fused bucket's OR fold: they are
 * class-key axes (D-07.6), so per-surface is both the exact semantics (the
 * `?envcellFusion=off` path's) and the only one a pool can express.
 */
function _offerCellSurfaces(scene3d, snap, meshGroup, resolved, cellsShadow, lbKey) {
  // lighting-materials-7 (`?envDetailTex=on`, default OFF) — a pooled surface
  // draws with its class material, which would drop the env-detail patch, so a
  // cell carrying it stays on the legacy producer (null = "pools not armed").
  // Flag off: no material carries the marker.
  if (resolved.some((e) => e && e.material && e.material.userData && e.material.userData.__envDetailKind)) {
    return null;
  }
  try {
    meshGroup.updateMatrix();
    return offerCellSurfacesToPools(scene3d, {
      lbKey: lbKey >>> 0,
      cellId: snap.cellId >>> 0,
      cellMatrix: meshGroup.matrix,
      meshGroup,
      entries: resolved.map((e) => ({
        ...e,
        castShadow: cellsShadow ? materialCanCastShadow(e.material) : false,
        receiveShadow: cellsShadow,
      })),
    });
  } catch (e) {
    // fail-soft: this cell renders through the legacy producer, once.
    // eslint-disable-next-line no-console
    console.warn("[scene3d.cells/drawPools] pool offer failed, keeping the legacy path:", String(e?.message ?? e));
    return null;
  }
}

// C1 (2026-06-20 busted-world load fix): cap the per-frame PVS-ring bake
// fan-out. `tickPvsLoadExpansion` otherwise fires the whole radius-N ring
// (~363 hooks at radius 5) on every LB-crossing all at once, saturating the
// bake worker/network and multiplying the late-paint stall + the single-fetch-
// throw poison. With the cap, only up to K NEW (not-yet-baked) LBs are STARTED
// per call, nearest-to-player first; the fire signature is held until the ring
// fully drains so subsequent frames keep filling progressively.
//
// `?pvsBakeCap` — default-ON, K = PVS_BAKE_DEFAULT_K (4). `=off` restores the
// legacy uncapped all-at-once fan-out. `=N` (positive integer) overrides K.
// NOTE: K needs 1070 roam-feel tuning.
const PVS_BAKE_DEFAULT_K = 4;
const PVS_BAKE_CAP = (() => {
  try {
    if (typeof globalThis !== "undefined" && globalThis.location && globalThis.location.search) {
      const raw = new URLSearchParams(globalThis.location.search).get("pvsBakeCap");
      if (raw === "off") return { enabled: false, k: PVS_BAKE_DEFAULT_K };
      if (raw != null) {
        const n = parseInt(raw, 10);
        if (Number.isFinite(n) && n > 0) return { enabled: true, k: n };
      }
    }
  } catch (_) {}
  return { enabled: true, k: PVS_BAKE_DEFAULT_K };
})();

// Step 1a (2026-07-07) — indoor PVS-ring radius. Indoors (a dungeon / cell
// interior) there is no line-of-sight to the surface landblocks the radius-N
// prefetch ring pulls in, so `tickPvsLoadExpansion` collapses the ring to this
// small skirt when `isCurrentCellIndoor()` is true. Default 1 (a 1-LB skirt =
// 3×3, vs the outdoor 121-LB radius-5 ring) — the render-set (`getRenderSet`)
// already bakes everything the PVS can actually see (incl. surface visible
// through a dungeon mouth), so the ring is pure outdoor-roam prefetch. This
// trims residency at the SOURCE (Town Network 68 LBs → single digits), which
// shrinks every downstream per-frame statics walk proportionally. `=0` = most
// aggressive (render-set only); `=N >= pvsRingRadius` disables the gate.
// 2026-08-03 residency task #10 — `?fogRingCap` (DEFAULT ON, `=off` escape).
// Cap the outdoor prefetch ring by the AUTHORED fog band: night fog is
// 0→400 m, so baking terrain/statics/buildings to the radius-5 edge
// (~1056 m) made ~80 % of the night working set invisible. The cap reads
// `scene3d._authoredFogMaxM` (published by loop.js::tickDistanceFogColor
// from the SkyState snapshot — authored values, NOT the drawn-edge-derived
// fogFar, which would feed back). Absent snapshot (headless / boot) → no
// cap, fail-open to the full ring. The capped radius feeds `fireSig`, so a
// dawn fogMax lerp re-fires the sweep and the ring reopens by itself.
const FOG_RING_CAP_ENABLED = (() => {
  try {
    if (typeof globalThis !== "undefined" && globalThis.location && globalThis.location.search) {
      const v = new URLSearchParams(globalThis.location.search).get("fogRingCap");
      if (v != null) {
        const t = String(v).toLowerCase();
        return !(t === "off" || t === "0" || t === "false" || t === "no");
      }
    }
  } catch (_) {}
  return true;
})();

const INDOOR_PVS_RING_RADIUS = (() => {
  try {
    if (typeof globalThis !== "undefined" && globalThis.location && globalThis.location.search) {
      const raw = new URLSearchParams(globalThis.location.search).get("indoorPvsRing");
      if (raw != null) {
        const n = parseInt(raw, 10);
        if (Number.isFinite(n) && n >= 0) return n;
      }
    }
  } catch (_) {}
  return 1;
})();

// PORTAL-P0 leg 1 (2026-08-10) — `?envcellRing`, DEFAULT-ON, `=off` escape.
//
// The render half of "the neighbouring landblock's building has no interior".
// Until this landed, `loadEnvCellsForLandblock` had exactly ONE production
// driver — world_stream.js's per-position-update hook — and that hook is
// single-LB scope by design ("interior cells only matter when the player is
// inside the building"). A building one landblock away therefore rendered as an
// exterior shell with nothing behind its doorway until the player crossed into
// its LB, which is also the moment the interior bake starts (the worst possible
// time for it).
//
// Scope is deliberately NOT the radius-5 statics/buildings/terrain ring: an
// interior bake is the most expensive per-LB bake in the client (Academy is 568
// cells in ONE landblock), so this fires only for the render-set LBs plus a
// radius-<=1 skirt, throttled to a couple of starts in flight at a time.
const ENVCELL_RING_ENABLED = (() => {
  try {
    if (typeof globalThis !== "undefined" && globalThis.location && globalThis.location.search) {
      const v = new URLSearchParams(globalThis.location.search).get("envcellRing");
      if (v != null) {
        const t = String(v).toLowerCase();
        return !(t === "off" || t === "0" || t === "false" || t === "no");
      }
    }
  } catch (_) {}
  return true;
})();
// Skirt around every render-set LB. 1 = the player's 3x3 (and, indoors, the 3x3
// around anything the portal walk can see). Never widened by `pvsRingRadius`.
const ENVCELL_RING_RADIUS = 1;
// Start at most this many NEW interior bakes per sweep, and never while this
// many are already mid-build — `loadEnvCellsForLandblock` is NOT behind the
// stream-bake guard (it predates it), so this driver has to do its own bounding
// or an LB crossing in a town fires 9 interior bakes in one frame.
const ENVCELL_RING_MAX_STARTS_PER_TICK = 1;
const ENVCELL_RING_MAX_IN_FLIGHT = 2;
// A FAILED build clears its in-flight marker and never marks the LB loaded
// (cells.js `finally`), so an unthrottled per-frame driver would re-fire it
// every frame forever. Back off, then give up until the LB is evicted/re-entered.
const ENVCELL_RING_RETRY_MS = 5000;
const ENVCELL_RING_MAX_ATTEMPTS = 3;
// `?envcellSkirtWait` — DEFAULT-ON, `=off` escape: no skirt interior bake
// starts while a render-set LB's own interior is mid-build (see the ring).
const ENVCELL_SKIRT_WAIT = (() => {
  try {
    const v = new URLSearchParams(globalThis.location?.search || "").get("envcellSkirtWait");
    return !(v === "off" || v === "0" || v === "false");
  } catch (_) {
    return true;
  }
})();
// `?envcellStaticsOverlap` — DEFAULT-ON, `=off` escape: an interior build
// starts Step C's static-mesh fetch before awaiting Step B (see the build).
const ENVCELL_STATICS_OVERLAP = (() => {
  try {
    const v = new URLSearchParams(globalThis.location?.search || "").get("envcellStaticsOverlap");
    return !(v === "off" || v === "0" || v === "false");
  } catch (_) {
    return true;
  }
})();

// `?interiorEarlyBake` (A1-lite, 2026-10-09) — DEFAULT-ON, `=off` escape
// (off|0|false|no). Step B (the cells' surface decode) and Step C (the cell
// statics' meshes, then their surfaces) used to start only after
// `fetchEnvCellsInLandblock` resolved — i.e. after the Environments, every
// stab's geometry walk and the whole per-cell loop. Their inputs are known as
// soon as the EnvCell records land: the cells' surface tables and stab ids.
// ON, for the PLAYER'S OWN landblock only (`isNearPlayerLb(…, 0)`, else the
// session's own cell — `_earlyBakeOwnLb`; a build that starts before either
// knows waits for them until its Step B; ring and skirt builds keep today's
// order) and when the wasm has the export (a stale
// pkg = no-op): `fetchEnvCellDepsInLandblock` runs beside the build — same
// LandblockInfo/EnvCell keys on the same urgent lane in the same turn, so the
// two calls share every request — and as soon as it resolves, Step B's
// surface preload and Step C's mesh fetch (then its surface preload) go to the
// bake worker on the build's own lane (`urgent`, lane 0). The build's Step B
// joins through `materialCache.preload`'s in-flight/cached dedupe; its Step C
// takes the early mesh promise instead of fetching again. Any failure — deps
// rejected, early fetch failed, ids that do not cover the build's — falls
// back to the normal path; a deps call still pending when the build reaches
// Step B is abandoned, never awaited. Counters: `window.__interiorEarlyBake`.
const INTERIOR_EARLY_BAKE = (() => {
  try {
    const v = new URLSearchParams(globalThis.location?.search || "").get("interiorEarlyBake");
    return !(v === "off" || v === "0" || v === "false" || v === "no");
  } catch (_) {
    return true;
  }
})();

/** `?interiorEarlyBake` counters (also `window.__interiorEarlyBake`). */
const _interiorEarlyBakeStats = {
  kicked: 0, // builds that started the deps call
  notPlayerLb: 0, // builds not on the player's own landblock (no kick)
  bySessionCell: 0, // kicks the session's own cell decided (isNearPlayerLb said no)
  waited: 0, // builds that started before the player's landblock was known
  waitKicked: 0, // … and kicked once it was (theirs)
  waitedOut: 0, // … still unknown when the build reached Step B (no kick)
  posted: 0, // deps resolved before Step B → Step B + C started early
  depsFailed: 0, // the deps call threw/rejected (build unaffected)
  abandoned: 0, // deps still pending when the build reached Step B
  staticsJoined: 0, // Step C used the early meshes as-is
  staticsRemapped: 0, // Step C used them reordered (ids differed in order)
  staticsRefetched: 0, // early meshes unusable (fetch failed / ids missing) → normal fetch
  lastDepsMs: null, // ms from build start to deps for the last kick
};
try {
  if (typeof window !== "undefined") window.__interiorEarlyBake = _interiorEarlyBakeStats;
} catch (_) { /* fail-soft */ }

function _earlyBakeNowMs() {
  try {
    return globalThis.performance?.now ? globalThis.performance.now() : Date.now();
  } catch (_) {
    return Date.now();
  }
}

/** Step C's own surface set for a mesh batch: every surface of every mesh it
 *  keeps (non-null, `triCount > 0`) — the same rule as Step C below. */
function _earlyStaticSurfaceDids(meshes) {
  const dids = new Set();
  for (const m of meshes || []) {
    if (!m || m.triCount === 0) continue;
    const surfaces = m.surfaces;
    if (!surfaces) continue;
    for (const d of surfaces) dids.add(d >>> 0);
  }
  return [...dids];
}

/**
 * `?interiorEarlyBake`: start the deps call beside the build's own
 * `fetchEnvCellsInLandblock` and, when it resolves, post Step B + Step C early.
 * Returns a kick handle (`state` pending|ready|failed|late) or null. Never
 * throws; nothing it does can fail the build.
 */
/**
 * The cell the SESSION puts the local player in (0 = not known yet): the pose's
 * cell, else the cell-scene snapshot — portal_space.js `resolveLoginCell`'s
 * order. Server truth, unlike the rig-derived landblock below.
 */
function _sessionPlayerCellId() {
  const h = globalThis.__sessionHandle;
  if (!h) return 0;
  let p = null;
  try {
    if (typeof h.getLocalPlayerPose === "function") {
      p = h.getLocalPlayerPose();
      const c = p ? p.landblockId >>> 0 : 0;
      if (c) return c;
    }
  } catch (_) { /* fall through */ } finally {
    try { p?.free?.(); } catch (_) { /* best effort */ }
  }
  try {
    if (typeof h.getCurrentCellId === "function") return (h.getCurrentCellId() >>> 0) || 0;
  } catch (_) { /* unknown */ }
  return 0;
}

/**
 * Is `lbKey` the player's own landblock? 1 yes, 0 no, -1 not known yet.
 *
 * `isNearPlayerLb(…, 0)` alone missed the academy on the 1070 (run f1,
 * 2026-10-09 evening: `notPlayerLb 1`, walls 19.5 s instead of ~8): its rig
 * test is `floor(position / 192 m)`, and the academy's cells lie south of
 * 0x8602's footprint, so a placed rig reads 0x8601 — before the rig is placed
 * it falls back to the initial centre, which is why earlier runs kicked — and
 * the server-position stamp it also honours had not landed yet. The session's
 * own cell (`0x860201AD`) is the authoritative answer when the session has it.
 */
function _earlyBakeOwnLb(scene3d, lbKey) {
  if (isNearPlayerLb(scene3d, lbKey, 0)) return 1;
  const cell = _sessionPlayerCellId();
  if (!cell) return -1;
  return ((cell & 0xffff0000) >>> 0) === ((lbKey & 0xffff0000) >>> 0) ? 1 : 0;
}

/** Re-check interval / ceiling while the player's landblock is not known. */
const EARLY_BAKE_WAIT_POLL_MS = 100;
const EARLY_BAKE_WAIT_MAX_MS = 15000;

function startInteriorEarlyBake(scene3d, lbKey, wasmExports, mmFetch, spFetch) {
  if (!INTERIOR_EARLY_BAKE) return null;
  if (!wasmExports || typeof wasmExports.fetchEnvCellDepsInLandblock !== "function") return null;
  const own = _earlyBakeOwnLb(scene3d, lbKey);
  if (own === 0) {
    _interiorEarlyBakeStats.notPlayerLb += 1;
    return null;
  }
  const lbHex = `0x${(lbKey >>> 0).toString(16).padStart(8, "0")}`;
  const t0 = _earlyBakeNowMs();
  if (own === 1) {
    if (!isNearPlayerLb(scene3d, lbKey, 0)) _interiorEarlyBakeStats.bySessionCell += 1;
    const kick = { state: "pending", ids: null, statics: null, consumed: false, released: false };
    return _kickInteriorEarlyDeps(kick, scene3d, lbKey, lbHex, t0, wasmExports, mmFetch, spFetch) ? kick : null;
  }
  // Not known yet (a login: the build starts from the first position update,
  // before the session's pose has a cell and before the rig is placed). Keep
  // asking until the build reaches Step B, which releases the kick (counted as
  // `waitedOut` there) — the deps call then finds its records already fetched.
  _interiorEarlyBakeStats.waited += 1;
  const kick = { state: "waiting", ids: null, statics: null, consumed: false, released: false };
  const poll = () => {
    if (kick.released || kick.state !== "waiting") return;
    const o = _earlyBakeOwnLb(scene3d, lbKey);
    if (o === -1 && _earlyBakeNowMs() - t0 < EARLY_BAKE_WAIT_MAX_MS) {
      setTimeout(poll, EARLY_BAKE_WAIT_POLL_MS);
      return;
    }
    if (o !== 1) {
      kick.state = "skipped";
      _interiorEarlyBakeStats.notPlayerLb += 1;
      return;
    }
    kick.state = "pending";
    _interiorEarlyBakeStats.waitKicked += 1;
    if (!isNearPlayerLb(scene3d, lbKey, 0)) _interiorEarlyBakeStats.bySessionCell += 1;
    if (!_kickInteriorEarlyDeps(kick, scene3d, lbKey, lbHex, t0, wasmExports, mmFetch, spFetch)) {
      kick.state = "failed";
    }
  };
  setTimeout(poll, EARLY_BAKE_WAIT_POLL_MS);
  return kick;
}

/** The deps call and what follows it, for a kick that is `pending`. False when the call threw. */
function _kickInteriorEarlyDeps(kick, scene3d, lbKey, lbHex, t0, wasmExports, mmFetch, spFetch) {
  let depsPromise;
  try {
    depsPromise = Promise.resolve(wasmExports.fetchEnvCellDepsInLandblock(lbKey >>> 0));
  } catch (e) {
    _interiorEarlyBakeStats.depsFailed += 1;
    // eslint-disable-next-line no-console
    console.warn(`[interiorEarlyBake] envcells ${lbHex}: deps call failed (build unaffected):`, e);
    return false;
  }
  _interiorEarlyBakeStats.kicked += 1;
  const onFailed = (e) => {
    if (kick.state === "pending") kick.state = "failed";
    _interiorEarlyBakeStats.depsFailed += 1;
    // eslint-disable-next-line no-console
    console.warn(`[interiorEarlyBake] envcells ${lbHex}: deps failed (build unaffected):`, e);
  };
  depsPromise.then((json) => {
    if (kick.released) {
      // The build already passed Step B (or ended): post nothing.
      kick.state = "late";
      return;
    }
    let surfaceDids;
    let stabIds;
    let numCells = 0;
    try {
      const deps = typeof json === "string" ? JSON.parse(json) : json;
      surfaceDids = Array.isArray(deps?.cellSurfaceDids) ? deps.cellSurfaceDids.map((d) => d >>> 0) : [];
      stabIds = Array.isArray(deps?.stabIds) ? deps.stabIds.map((d) => d >>> 0).filter(renderCellStatic) : [];
      numCells = Number(deps?.numCells) || 0;
    } catch (e) {
      onFailed(e);
      return;
    }
    kick.state = "ready";
    // A landblock with no interior (open countryside: no LandblockInfo record
    // or num_cells 0) resolves to empty lists: nothing to start early, so no
    // `posted` count and no "started early" line (one per outdoor LB entered).
    if (surfaceDids.length === 0 && stabIds.length === 0) return;
    _interiorEarlyBakeStats.posted += 1;
    _interiorEarlyBakeStats.lastDepsMs = Math.round(_earlyBakeNowMs() - t0);
    // Step B, early: the build's later preload of its (subset) DIDs finds them
    // cached or in flight (MaterialCache#preload dedupe) and only waits.
    if (surfaceDids.length > 0) {
      try {
        Promise.resolve(scene3d.materialCache.preload(surfaceDids, spFetch)).catch((e) => {
          // eslint-disable-next-line no-console
          console.warn(`[interiorEarlyBake] envcells ${lbHex}: early cell-surface preload failed (Step B retries):`, e);
        });
      } catch (_) { /* Step B runs as before */ }
    }
    // Step C, early: the mesh fetch (settled, so it can never reject
    // unhandled), then the meshes' own surfaces as soon as they land.
    if (stabIds.length > 0 && typeof wasmExports.fetch_model_meshes === "function") {
      try {
        kick.ids = stabIds;
        kick.statics = Promise.resolve(mmFetch(new Uint32Array(stabIds))).then(
          (v) => ({ v }),
          (e) => ({ e }),
        );
        kick.statics.then((r) => {
          if (!r || !r.v || kick.released) return undefined;
          const dids = _earlyStaticSurfaceDids(r.v);
          if (dids.length === 0) return undefined;
          return Promise.resolve(scene3d.materialCache.preload(dids, spFetch)).catch(() => {});
        }).catch(() => {});
      } catch (_) {
        kick.ids = null;
        kick.statics = null;
      }
    }
    // eslint-disable-next-line no-console
    console.log(
      `[interiorEarlyBake] envcells ${lbHex}: deps after ${_interiorEarlyBakeStats.lastDepsMs} ms ` +
        `(${numCells} cells, ${surfaceDids.length} surfaces, ${stabIds.length} statics) — Step B+C started early`,
    );
  }, onFailed).catch(() => {});
  return true;
}

/**
 * Step C's join: the early mesh promise re-shaped to the build's own id list,
 * settled as `{v}` / `{e}` like the build's own early fetch. Null when the kick
 * cannot serve this build (not ready, no statics, an id it never fetched) —
 * the build then fetches as before. An early fetch that FAILED is retried once
 * the normal way rather than reported (the early path never fails the build).
 */
function joinEarlyInteriorStatics(kick, staticIds, mmFetch) {
  if (!kick || kick.state !== "ready" || !kick.statics || !kick.ids || !staticIds) return null;
  const early = kick.ids;
  let index = null;
  const same =
    early.length === staticIds.length && early.every((d, i) => d === (staticIds[i] >>> 0));
  if (!same) {
    const pos = new Map();
    early.forEach((d, i) => {
      if (!pos.has(d)) pos.set(d, i);
    });
    index = [];
    for (const d of staticIds) {
      const i = pos.get(d >>> 0);
      if (i === undefined) return null; // released (freed) by the build's finally
      index.push(i);
    }
  }
  kick.consumed = true;
  const refetch = () => {
    _interiorEarlyBakeStats.staticsRefetched += 1;
    return Promise.resolve(mmFetch(new Uint32Array(staticIds))).then((v) => ({ v }), (e) => ({ e }));
  };
  return kick.statics.then((r) => {
    try {
      if (!r || r.e || !r.v || typeof r.v.length !== "number") return refetch();
      if (!index) {
        _interiorEarlyBakeStats.staticsJoined += 1;
        return { v: r.v };
      }
      const used = new Set(index);
      const out = index.map((i) => r.v[i]);
      for (let i = 0; i < r.v.length; i += 1) {
        if (used.has(i)) continue;
        const m = r.v[i];
        try { if (m && typeof m.free === "function") m.free(); } catch (_) { /* best effort */ }
      }
      _interiorEarlyBakeStats.staticsRemapped += 1;
      return { v: out };
    } catch (_) {
      return refetch();
    }
  });
}

/** End of the build: post nothing more, free early meshes nobody took. */
function releaseEarlyInteriorBake(kick) {
  if (!kick || kick.released) return;
  kick.released = true;
  if (kick.statics && !kick.consumed) {
    kick.statics.then((r) => {
      if (!r || !r.v) return;
      for (const m of r.v) {
        try { if (m && typeof m.free === "function") m.free(); } catch (_) { /* best effort */ }
      }
    }).catch(() => {});
  }
}

// `?interiorWallsFirst` (2026-10-09) — DEFAULT-ON, `=off` escape
// (off|0|false|no). An interior build attached NOTHING until Step C (the cell
// statics' meshes, then their surfaces) had finished, although the walls only
// need Step B. Academy 0x8602 on the 1070 (run fin2A1): Step B's 41 cell
// materials were cached by ~13.8 s, then the build waited on Step C — the
// statics' fetch_model_meshes (5.6 s in the bake worker) and their 232
// surfaces (one fetchSurfacesPixels call, 13.9 s) — and cellsGroup stayed
// empty until 28.6 s. ON, for a build that has cell statics to fetch: Step C
// runs in the background while Step D builds the walls/floors/ceilings (the
// cell meshes with their Step B materials), prewarms them and attaches them
// exactly as before (layer 1, frozen matrices, `cellContainers3d`), so the
// visibility tick, PVS, the occlusion boxes and portal_space's
// `destinationCellsReady` see them at once. When Step C settles, every cell's
// statics are built as Step D builds them (animated peel, `?cellStaticMerge`,
// scripted props), into a detached staging group, prewarmed, residency-checked
// and moved into the live containers. Only THEN is the landblock built:
// `envCellLoadedLbs`, the in-flight marker's release (`finally`), the build's
// result (so `loadEnvCellsForLandblock` tracks the disposables and rescans
// lights), the default-script / animated-scenery attach. Until then the
// landblock stays in `envCellBuildInFlight`, so `__interiorBuildPending`, the
// skirt wait, the texture-upgrade pause and the watchdog read "building" as
// before. Evicted / parked / superseded between the walls and the statics
// (the generation token no longer matches): the walls leave the scene, the
// registry (only entries still pointing at them) and a park stash, every
// geometry this build made is disposed, nothing more attaches, and the result
// is `evictedDuringBuild` — today's end state. The NEXT build of that
// landblock, at its own walls attach, detaches an older build's walls an
// unpark re-registered and drops any still in the park stash (so a later
// unpark cannot re-register them over its own). A Step C fetch failure keeps
// the walls and reports the statics exactly as before (warned, counted
// `skippedNoMesh`, LB marked built); an unexpected throw after the walls
// attached removes them again and rethrows (today's "build failed, nothing
// attached, retried" semantics). Builds without cell statics keep the
// single-stage path. Counters: `window.__interiorWallsFirst`.
const INTERIOR_WALLS_FIRST = (() => {
  try {
    const v = new URLSearchParams(globalThis.location?.search || "").get("interiorWallsFirst");
    return !(v === "off" || v === "0" || v === "false" || v === "no");
  } catch (_) {
    return true;
  }
})();

/** `?interiorWallsFirst` counters (also `window.__interiorWallsFirst`). */
const _interiorWallsFirstStats = {
  builds: 0, // builds that attached their walls before Step C settled
  wallsAttached: 0, // cell containers attached that way (sum)
  staticsAttached: 0, // of those builds, the ones whose statics then joined the walls
  cancelled: 0, // evicted / parked / superseded between the walls and the statics
  rolledBack: 0, // a throw after the walls attached: walls removed, error rethrown
  stashDropped: 0, // walls-only containers taken back out of a park stash
  staleStashDropped: 0, // an older build's walls taken out of a park stash at this build's walls attach
  replaced: 0, // a stale container of the same cell detached at the walls attach
  lastWallsMs: null, // build start → walls attached (last build)
  lastStaticsMs: null, // build start → statics attached (last build)
  // Where the gap between the walls and the statics goes (last build, ms from
  // build start): Step C settled (meshes + their surfaces decoded and
  // installed), statics built into staging, staging prewarmed.
  lastStepCMs: null,
  lastStagedMs: null,
  lastPrewarmedMs: null,
};
try {
  if (typeof window !== "undefined") window.__interiorWallsFirst = _interiorWallsFirstStats;
} catch (_) { /* fail-soft */ }

/**
 * `?interiorWallsFirst` cancel: a park between the walls and the statics
 * stashed this build's walls-only containers in the LRU's pool record
 * (landblock_lru.js `park` ④, `p.cells` = [cellId, container] pairs). Take
 * them back out so `unpark` cannot re-register containers whose geometry was
 * disposed and whose landblock was never marked built (the rebuild on return
 * would orphan them). Also called by a NEWER build at its walls attach to
 * drop an older build's stashed walls (`drop` = "not mine"): an unpark after
 * that attach would otherwise re-register them over the newer build's
 * containers, and the older build's cancel would then delete those registry
 * entries — the newer build's walls orphaned in cellsGroup, the landblock
 * built with its cells unregistered. Removes the pairs whose container
 * `drop(container)` accepts. Returns the number dropped.
 */
function _dropCellsFromParkStash(scene3d, lbKey, drop) {
  try {
    const pool = scene3d?.landblockLru?.parkPool;
    const p = pool && typeof pool.get === "function" ? pool.get(lbKey >>> 0) : null;
    if (!p || !Array.isArray(p.cells) || p.cells.length === 0) return 0;
    const kept = p.cells.filter((pair) => !(Array.isArray(pair) && drop(pair[1])));
    const n = p.cells.length - kept.length;
    if (n > 0) p.cells = kept;
    return n;
  } catch (_) {
    return 0;
  }
}

// Step 1b (2026-07-08) — sealed-dungeon outdoor cull. Default ON;
// `?sealedCull=off` (or `0`/`false`) restores the Phase 5 unconditional
// "outdoor groups always visible indoors" behaviour. When ON,
// `tickCellVisibility3D` hides terrainGroup / buildingsGroup / staticsGroup
// whenever the current indoor dungeon has zero outdoor-facing portals — a
// fully-enclosed hub like Town Network (LB 0x0007: 205 cells, PVS
// interior-only, 0 exterior portals, sitting on flat deep-sea ocean beside
// the 416 m world-edge mountain wall). Retail's PVS from such a cell is
// interior-only, so that ocean + mountain paint is drawn every frame and
// never seen. Mouthed dungeons / cottages (any outdoor-facing portal) keep
// the current always-visible behaviour. Detection: `sessionHandle
// .currentDungeonHasOutdoorPortal()` (see src/lib.rs).
const SEALED_CULL_ENABLED = (() => {
  try {
    if (typeof globalThis !== "undefined" && globalThis.location && globalThis.location.search) {
      const raw = new URLSearchParams(globalThis.location.search).get("sealedCull");
      if (raw === "off" || raw === "0" || raw === "false") return false;
    }
  } catch (_) {}
  return true;
})();

// Step 1c (2026-07-08) — sealed-dungeon residency reclaim. Default ON;
// `?sealedEvict=off` keeps the visibility cull but leaves the outdoor
// terrain/statics RESIDENT (baked + walked per frame). When ON, a fully-
// enclosed indoor dungeon (detected by ?sealedCull) both (a) drops the PVS
// prefetch skirt to radius 0 so no outdoor LB re-bakes and (b) evicts every
// resident LB except the dungeon's own via the LRU — reclaiming the ~127
// resident LBs / millions of triangles that pegged the main thread. Requires
// SEALED_CULL_ENABLED (the sealed detection); independent escape so the
// aggressive dispose/re-bake half can be rolled back without losing the cull.
const SEALED_EVICT_ENABLED = (() => {
  try {
    if (typeof globalThis !== "undefined" && globalThis.location && globalThis.location.search) {
      const raw = new URLSearchParams(globalThis.location.search).get("sealedEvict");
      if (raw === "off" || raw === "0" || raw === "false") return false;
    }
  } catch (_) {}
  return true;
})();

// Step 1 perf (2026-07-08) — freeze static EnvCell matrices. Default ON;
// `?freezeStaticMatrix=off` restores per-frame matrix updates. Interior cell
// geometry (walls/floors/props + fixed torch point lights) never moves, but
// three's per-frame `updateMatrixWorld` still traversed all of it — ~8% of the
// frame at a dense hub (a CPU profile at Town Network: `updateMatrixWorld` 7.7%,
// cellsGroup ≈ 1,100 of ~2,900 scene nodes). When ON, each cell container's
// world matrix is computed once at attach (ancestor-safe via
// updateWorldMatrix(true,true)) and then its WHOLE subtree is frozen
// (`_freezeCellSubtree`): three r184 recomposes every `matrixAutoUpdate` node
// and walks into the children of a `matrixWorldAutoUpdate=false` one, so
// freezing only the container saved one multiply per cell. The walk still
// visits each node; it no longer composes or multiplies. SAFE: default-script
// particles live in `staticsGroup`, and what is parented here AFTER the attach
// (the animated props `attachAnimatedScenery` hangs on their cell, Setup
// lights) keeps auto-updating under the frozen nodes.
/** ?cellStaticMerge totals (window.__cellStaticMerge): props merged, the draw ranges they
 *  had, the merged meshes they became. */
const _cellStaticMergeStats = { props: 0, ranges: 0, meshes: 0, errors: 0 };
try { if (typeof window !== "undefined") window.__cellStaticMerge = _cellStaticMergeStats; } catch (_) { /* fail-soft */ }

const FREEZE_STATIC_MATRIX = (() => {
  try {
    if (typeof globalThis !== "undefined" && globalThis.location && globalThis.location.search) {
      const raw = new URLSearchParams(globalThis.location.search).get("freezeStaticMatrix");
      if (raw === "off" || raw === "0" || raw === "false") return false;
    }
  } catch (_) {}
  return true;
})();
/** FREEZE_STATIC_MATRIX: stop three recomposing `root`'s subtree (world matrices already computed). */
function _freezeCellSubtree(root) {
  root.traverse((o) => {
    o.matrixAutoUpdate = false;
    o.matrixWorldAutoUpdate = false;
  });
}

// Goal-1 draw-distance throttle (2026-06-22): a bounded distance-priority
// bake-START gate that supersedes PVS_BAKE_CAP's "K new starts per frame".
// The K-per-frame cap fires a FIXED number of new LBs each frame regardless
// of how many bakes are already running, so at large `pvsRingRadius` it keeps
// kicking off new fan-outs (and re-firing the ones the guard's global
// maxInFlight rejects) every frame — wasted fire-and-forget churn that scales
// with ring area. Instead, drain the (already distance-sorted, already
// `isNewBake`-filtered) ring into the stream guard's AVAILABLE in-flight slots
// only: each frame start nearest-unbaked LBs while the guard's in-flight count
// is below `targetInFlight`, then hold the fire signature (re-enter next frame)
// while new LBs remain. This makes ring radius set EVENTUAL coverage with a
// FIXED bake-start ceiling, instead of an instantaneous per-frame multiplier.
//
// Invariants preserved by construction (see the failure-mode map): no separate
// queue structure — the SOURCE OF TRUTH stays `isNewBake` (the per-domain
// baked-Sets, written only AFTER a bake succeeds) + the guard's own in-flight
// Set, so a starved/cooling/evicted LB is never marked baked and stays
// retryable (no mark-baked-before-fetch poison, nothing to evict). The
// signature is held (`skipped != done`) until no new LB remains. The guard's
// `maxInFlight` (default 6) is the HARD backstop; `targetInFlight` is the soft
// pacing target (a single dequeue fires up to 3 domains, so actual in-flight
// can briefly exceed `targetInFlight` but never the guard's hard cap).
//
// `?pvsStreamQueue` — default-ON, targetInFlight = STREAM_BAKE_DEFAULT_MAX_IN_FLIGHT
// (6). `=off` falls back to the PVS_BAKE_CAP K-per-frame path (and, if that is
// also `?pvsBakeCap=off`, to the legacy uncapped fan-out). `=N` (positive
// integer) overrides targetInFlight. NOTE: targetInFlight needs 1070 roam-feel
// tuning vs the guard's maxInFlight.
const PVS_STREAM_QUEUE = (() => {
  try {
    if (typeof globalThis !== "undefined" && globalThis.location && globalThis.location.search) {
      const raw = new URLSearchParams(globalThis.location.search).get("pvsStreamQueue");
      if (raw === "off") return { enabled: false, targetInFlight: STREAM_BAKE_DEFAULT_MAX_IN_FLIGHT };
      if (raw != null) {
        const n = parseInt(raw, 10);
        if (Number.isFinite(n) && n > 0) return { enabled: true, targetInFlight: n };
      }
    }
  } catch (_) {}
  return { enabled: true, targetInFlight: STREAM_BAKE_DEFAULT_MAX_IN_FLIGHT };
})();

// Phase 4 PView port (2026-05-25): module-scope scratch for the
// per-frame MVP matrix passed to `getRenderSetWithFrustum`. Allocated
// lazily on first call so capture-time setups without a Three.js
// scene don't pay for them.
let _mvpScratch = null;
let _mvpMatrixScratch = null;

// Session-monotonic EnvCell build tokens (see `buildGen` in
// buildEnvCellsForLandblock). Must never be reissued for the same lbKey.
let _envCellBuildSeq = 0;

// ─────────────────────────────────────────────────────────────────
// `?envcellUrgent=off` — DEFAULT ON since 2026-08-04 (user-verified
// live; docs/url-flags.md:480). The reader below is `!== "off"`, so an
// absent param reads ON — DELIBERATE here, not the memory-§4 flag-default
// footgun. `?envcellUrgent=off` is the escape.
//
// BUG-2 (2026-08-04, interiors arrive minutes after the outdoors).
// The 2026-07-02 "streamFix urgent lane" gave every OUTDOOR per-LB
// baker a player-proximity urgency hint that it threads into its wasm
// fetches — statics.js:1837/:1963-1969, buildings.js:744/:864-869,
// terrain_ring.js:116-124 all do
//   `const urgent = isNearPlayerLb(scene3d, lbKey)`
//   `const spFetch = (dids) => spFetchRaw(dids, urgent)`.
// The interior path never got it. On the Rust side only the EnvCell
// RECORD prefetch is urgent (lib.rs `fetch_env_cells_in_landblock`
// :20448/:20473/:20511/:20539 call `prefetch_urgent`); the two stages
// the visible geometry actually blocks on —
//   Step B  `materialCache.preload(cellSurfaceDids, spFetch)`
//   Step C  `mmFetch(uniqueStaticDids)` + its own surface preload
// — were called with NO trailing `urgent`, so `fetch_surfaces_pixels` /
// `fetch_model_meshes` took `urgent.unwrap_or(false)` (lib.rs:12055)
// and every one of their shard rounds went out on the NORMAL lane:
//   • `fetch_sem.acquire()` FIFO, 32 permits SPLIT across the main
//     wasm instance and the bake worker (concurrency.rs:19-29, :49),
//     shared with the speculative outdoor ring flood;
//   • `FetchPriority::Low` on the browser fetch itself
//     (manifest_source.rs:742-753) — the browser then deprioritises
//     them behind every outdoor shard;
//   • lane 1/2 instead of lane 0 in the bake-worker dispatch queue
//     (bake_worker_client.js:439-447, laneForBakeMessage :699-701).
// `prefetch.rs::run_walk_loop` runs up to 8 SEQUENTIAL discovery rounds
// (:375, Setup→GfxObj→Surface→SurfaceTexture→RenderSurface→Palette),
// each at least one full RTT, so over a high-latency cloudflared tunnel
// the interior build is round-trip bound AND queued last.
//
// ON: thread the same `isNearPlayerLb` hint the outdoor bakers use into
// the EnvCell bake's two fetchers. No new requests, no new queue — the
// same batches move to the lane that already exists for exactly this
// ("the player is IN this landblock; its interior is player-blocking").
// Behind a flag because it reprioritises streaming; promote to on-when-
// absent once a live capture confirms the interior latency drop.
const ENVCELL_URGENT_ON = (() => {
  try {
    return (
      new URLSearchParams(globalThis.location?.search || "").get("envcellUrgent")
      ?.toLowerCase() !== "off"
    );
  } catch (_) {
    return false;
  }
})();

/**
 * ST9 cancel path of buildEnvCellsForLandblock (2026-10-18 review §7): a build
 * whose generation no longer matches drops its landblock's pooled cells only
 * when the landblock was evicted (no generation). A newer build of the same
 * landblock released them at its own Step D and may have fed its cells since;
 * releasing then took the newer build's interior out of the pools. (The
 * walls-first `dropOwnWalls` already guarded this.) `release` is a test seam.
 * @returns {boolean} whether the pools were released
 */
export function releaseCancelledBuildPools(scene3d, lbKey, release = releasePooledCellsForLb) {
  if (scene3d.envCellBuildGen.get(lbKey) !== undefined) return false;
  release(lbKey);
  return true;
}

/**
 * Top-level: load every EnvCell for a single landblock and add the
 * resulting Groups under `scene3d.cellsGroup`. Idempotent — second
 * call for the same `landblockId` no-ops via the
 * `scene3d.envCellLoadedLbs` set.
 *
 * Pipeline:
 *   1. fetchEnvCellsInLandblock(landblockId)  // wasm round-trip.
 *   2. Preload all referenced cell-mesh surface DIDs via
 *      `materialCache.preload()`.
 *   3. Union of unique static-object DIDs across cells →
 *      `fetch_model_meshes()` round-trip → fused geometries per DID
 *      (mirrors `buildHoltburgStatics`'s shape, but per-cell in flow).
 *      Skip statics whose model_id has 0 triangles or whose fetch
 *      failed.
 *   4. For each placement: `buildOneEnvCell()` → add Group to
 *      `cellsGroup`. Track in `scene3d.cellContainers3d:
 *      Map<cellId, Group>`.
 *
 * Returns:
 *   {
 *     landblockId: u32,
 *     cellCount: number,        // groups added to cellsGroup
 *     surfaceCount: number,      // unique cell-mesh surface DIDs
 *     staticObjectCount: number, // sum of statics attached across cells
 *     skippedZeroTri: number,    // static DIDs whose model has 0 tris
 *     skippedNoMesh: number,     // static DIDs whose model fetch failed
 *   }
 */
// F14-3 — `?cellStaticMultiSurface=on` (default OFF). Cell-static props
// (lanterns, braziers, tables, chests, beds) are multi-surface, but the
// renderer fused each into a single-material mesh painted with only its
// FIRST surface. When ON, each prop is built as ONE fused geometry with
// per-surface addGroups + a parallel materials array (THREE.Mesh binds the
// right material per group), so every surface textures correctly. Default
// OFF pending a 1070 eye-test (changes interior prop textures).
function readCellStaticMultiSurface() {
  // INTEGRATED always-on — 1070 eye-test PASSED 2026-06-10 (interior props
  // texture correctly per-surface). JS, live on reload. Was the default-OFF
  // `?cellStaticMultiSurface=on` gate.
  return true;
}

// F14-3 — build one fused multi-surface BufferGeometry + parallel materials
// array from `meshToGeometryGroups` output (each group = {geometry, surfaceDid}).
// Mirrors the cell-surface fused build but with no opaque/transparent split
// (props are small — the transparent-sort artifact is negligible next to
// whole-prop mistexturing). Returns { geometry, materials } or null.
function buildFusedMultiSurfaceStatic(groups, materialCache) {
  if (!groups || groups.length === 0) return null;
  let totalVerts = 0;
  for (const g of groups) totalVerts += g.geometry.attributes.position.count;
  if (totalVerts === 0) return null;
  const mergedPos = new Float32Array(totalVerts * 3);
  const mergedUv = new Float32Array(totalVerts * 2);
  const mergedNormal = new Float32Array(totalVerts * 3);
  const materials = [];
  const fused = new THREE.BufferGeometry();
  let vertexOffset = 0;
  for (let i = 0; i < groups.length; i += 1) {
    const src = groups[i].geometry;
    const vertCount = src.attributes.position.count;
    mergedPos.set(src.attributes.position.array, vertexOffset * 3);
    mergedUv.set(src.attributes.uv.array, vertexOffset * 2);
    mergedNormal.set(src.attributes.normal.array, vertexOffset * 3);
    fused.addGroup(vertexOffset, vertCount, i);
    vertexOffset += vertCount;
    materials.push(
      (CELL_STATIC_BIAS
        ? materialCache.getCachedStaticBias(groups[i].surfaceDid >>> 0)
        : materialCache.getCached(groups[i].surfaceDid >>> 0)) || materialCache.fallbackMaterial,
    );
  }
  fused.setAttribute("position", new THREE.BufferAttribute(mergedPos, 3, false));
  fused.setAttribute("uv", new THREE.BufferAttribute(mergedUv, 2, false));
  fused.setAttribute("normal", new THREE.BufferAttribute(mergedNormal, 3, false));
  fused.computeBoundingSphere();
  for (const g of groups) { try { g.geometry.dispose?.(); } catch (_) {} }
  return { geometry: fused, materials };
}

// =============================================================================
// Milestone 1 — EnvCell 9-coefficient L2 Spherical Harmonics (108 bytes / cell)
// Precomputes 1-bounce indirect bounce lighting probe per EnvCell from ambient,
// emissive meshes and interior lights. Evaluated via Ramamoorthi polynomials.
// =============================================================================
export function computeEnvCellL2Sh(snap) {
  const sh = new Float32Array(27);
  // Base ambient: outdoor portal connected gets daylight tint, enclosed dungeon gets warm stone ambient.
  const hasExteriorPortal = Array.isArray(snap.portalCellIds) && snap.portalCellIds.length > 0;
  const baseR = hasExteriorPortal ? 0.22 : 0.12;
  const baseG = hasExteriorPortal ? 0.24 : 0.10;
  const baseB = hasExteriorPortal ? 0.28 : 0.08;
  const Y0 = 0.282095;
  sh[0] = baseR / Y0;
  sh[1] = baseG / Y0;
  sh[2] = baseB / Y0;

  // Static snapshot lights and emissives
  const statics = snap.staticSnaps;
  if (Array.isArray(statics)) {
    const cx = snap.cellOriginX || 0;
    const cy = snap.cellOriginY || 0;
    const cz = snap.cellOriginZ || 0;
    for (let i = 0; i < statics.length; i++) {
      const so = statics[i];
      if (!so) continue;
      // Lights / braziers / crystals
      const dx = (so.x || 0) - cx;
      const dy = (so.y || 0) - cy;
      const dz = (so.z || 0) - cz;
      const distSq = dx * dx + dy * dy + dz * dz;
      const dist = Math.sqrt(distSq) || 1.0;
      const nx = dx / dist, ny = dy / dist, nz = dz / dist;
      // Light flux contribution
      const flux = 0.08 / Math.max(1.0, distSq * 0.05);
      const lr = 1.0 * flux, lg = 0.85 * flux, lb = 0.6 * flux; // warm torch tint
      const Y1 = 0.488603 * ny;
      const Y2 = 0.488603 * nz;
      const Y3 = 0.488603 * nx;
      const Y4 = 1.092548 * nx * ny;
      const Y5 = 1.092548 * ny * nz;
      const Y6 = 0.315392 * (3.0 * nz * nz - 1.0);
      const Y7 = 1.092548 * nx * nz;
      const Y8 = 0.546274 * (nx * nx - ny * ny);

      sh[3] += lr * Y1;  sh[4] += lg * Y1;  sh[5] += lb * Y1;
      sh[6] += lr * Y2;  sh[7] += lg * Y2;  sh[8] += lb * Y2;
      sh[9] += lr * Y3;  sh[10] += lg * Y3; sh[11] += lb * Y3;
      sh[12] += lr * Y4; sh[13] += lg * Y4; sh[14] += lb * Y4;
      sh[15] += lr * Y5; sh[16] += lg * Y5; sh[17] += lb * Y5;
      sh[18] += lr * Y6; sh[19] += lg * Y6; sh[20] += lb * Y6;
      sh[21] += lr * Y7; sh[22] += lg * Y7; sh[23] += lb * Y7;
      sh[24] += lr * Y8; sh[25] += lg * Y8; sh[26] += lb * Y8;
    }
  }
  return sh;
}

/** Evaluate Ramamoorthi & Hanrahan 2001 irradiance polynomials for an L2 SH probe. */
export function evaluateRamamoorthiSh(sh, normal) {
  const x = normal.x, y = normal.y, z = normal.z;
  const c1 = 0.429043, c2 = 0.511664, c3 = 0.743125, c4 = 0.886227, c5 = 0.247708;
  const out = { r: 0, g: 0, b: 0 };
  const channels = ["r", "g", "b"];
  for (let c = 0; c < 3; c++) {
    const val =
      c1 * sh[24 + c] * (x * x - y * y) +
      c3 * sh[18 + c] * z * z +
      c4 * sh[0 + c] -
      c5 * sh[18 + c] +
      2.0 * c1 * (sh[12 + c] * x * y + sh[21 + c] * x * z + sh[15 + c] * y * z) +
      2.0 * c2 * (sh[9 + c] * x + sh[3 + c] * y + sh[6 + c] * z);
    out[channels[c]] = Math.max(0, val);
  }
  return out;
}

export async function buildEnvCellsForLandblock(scene3d, landblockId, wasmExports) {
  if (!scene3d || !scene3d.cellsGroup) {
    throw new Error("buildEnvCellsForLandblock: scene3d.cellsGroup missing");
  }
  if (
    !wasmExports ||
    typeof wasmExports.fetchEnvCellsInLandblock !== "function" ||
    typeof wasmExports.fetch_surfaces_pixels !== "function"
  ) {
    throw new Error(
      "buildEnvCellsForLandblock: wasmExports missing fetchEnvCellsInLandblock / fetch_surfaces_pixels"
    );
  }
  // M2 (worker-based asset bake): worker-routed decoders when enabled
  // (`?bakeWorker=1`); identical references to wasmExports.* when disabled
  // (byte-identical to pre-M2). Drop-in results (consumers guard `.free()`).
  const mmFetchRaw = modelMeshFetcher(wasmExports);
  const spFetchRaw = surfacePixelsFetcher(wasmExports);
  if (!scene3d.materialCache) {
    throw new Error(
      "buildEnvCellsForLandblock: scene3d.materialCache missing — Phase 7.2 should have installed it before EnvCell load"
    );
  }
  if (!(scene3d.cellContainers3d instanceof Map)) {
    scene3d.cellContainers3d = new Map();
  }
  if (!(scene3d.envCellLoadedLbs instanceof Set)) {
    scene3d.envCellLoadedLbs = new Set();
  }

  // Perf C1 — EnvCell surface-mesh fusion: fuse all surface BufferGeometries
  // within a cell into a single (or two — split when the cell mixes opaque +
  // transparent) `THREE.Mesh` with a parallel materials array and
  // `addGroup(start, count, materialIndex)`. Three.js binds the correct
  // material per group automatically. Each cell drops from N draws to 1 (or
  // 2), killing the 96–832 per-frame material binds indoor measurements
  // report at Academy PVS depth.
  //
  // W3 net-fixwave (2026-07-10, A08-5): default-ON for EVERY url, including
  // BARE ones. The old reader defaulted the `let` to false and only read the
  // flag inside an `if (location.search)` PRESENCE guard — so fusion was ON
  // whenever ANY query string was present (every fleet A/B and probe ran it)
  // but OFF on a bare field URL: every prior bare-URL measurement ran a
  // config no probe ever exercised. `?envcellFusion=off` (also 0/false)
  // disables.
  let envcellFusion = true;
  try {
    if (typeof globalThis !== "undefined" && globalThis.location) {
      const v = new URLSearchParams(globalThis.location.search || "")
        .get("envcellFusion")?.toLowerCase();
      envcellFusion = !(v === "off" || v === "0" || v === "false");
    }
  } catch (_) {
    envcellFusion = true;
  }

  // F3 (2026-06-01): time-slice the Step-D per-cell instantiation loop so a
  // landblock with hundreds of EnvCells (Academy = 568) doesn't build them all
  // in one synchronous burst — the documented ~567ms first-sight hitch. (The
  // compileAsync prewarm below handles the GPU upload/compile; THIS handles the
  // synchronous JS geometry construction, which is what still hitches on a real
  // GPU.) Builds in ~6ms chunks, yielding to the event loop between chunks.
  // Default ON; disable with `?noEnvcellTimeSlice=1`. Safe to yield here: Pass 1
  // already drained+freed every wasm handle, so no wasm linear memory is held
  // across the await. A timer works even when on-demand rendering
  // pauses and there are no idle slots during streaming.
  let envcellTimeSlice = true;
  try {
    if (typeof globalThis !== "undefined" && globalThis.location && globalThis.location.search) {
      envcellTimeSlice =
        new URLSearchParams(globalThis.location.search).get("noEnvcellTimeSlice") !== "1";
    }
  } catch (_) {
    envcellTimeSlice = true;
  }
  const ENVCELL_BUILD_BUDGET_MS = 6;

  const lbKey = (landblockId & 0xffff_0000) >>> 0;
  // `?envcellUrgent=on` (see ENVCELL_URGENT_ON above) — close the bake's lane
  // over both fetchers, exactly as statics.js:1963-1969 does for the outdoor
  // props. `isNearPlayerLb` is Chebyshev<=1, i.e. the player's own 3x3, and is
  // itself fail-soft `false` (and `?streamFix=off`-aware). Flag OFF => the
  // trailing arg is `false`, which is what `Option<bool>` already defaulted to,
  // so the off-path is byte-identical to pre-fix.
  const urgent = ENVCELL_URGENT_ON && isNearPlayerLb(scene3d, lbKey);
  const mmFetch = (ids) => mmFetchRaw(ids, urgent);
  const spFetch = (dids) => spFetchRaw(dids, urgent);
  if (scene3d.envCellLoadedLbs.has(lbKey)) {
    // Phase 9a warm-park: the loaded mark stays set while parked, so this
    // idempotent short-circuit is the envcell unpark seam (mirrors the
    // terrain/buildings/statics fast-paths in index.js).
    try {
      if (scene3d.landblockLru?.isParked?.(lbKey)) scene3d.landblockLru.unpark(lbKey);
    } catch (_) {}
    return {
      landblockId: lbKey,
      cellCount: 0,
      surfaceCount: 0,
      staticObjectCount: 0,
      skippedZeroTri: 0,
      skippedNoMesh: 0,
      idempotent: true,
      disposables: { geometries: [], materials: [], textures: [] },
    };
  }
  // geom-audit (2026-07-02): the LB used to be marked LOADED before the
  // wasm fetch — a failed/starved fetch then left the interior empty for
  // the whole session with no retry (the missing-grocer-furniture class).
  // Mark loaded only on SUCCESS; dedupe concurrent callers (world_stream
  // fires this on every position update) via an in-flight set that also
  // serves as the mid-build eviction signal (landblock_lru clears it).
  if (!(scene3d.envCellBuildInFlight instanceof Set)) {
    scene3d.envCellBuildInFlight = new Set();
  }
  if (!(scene3d.envCellBuildGen instanceof Map)) {
    scene3d.envCellBuildGen = new Map();
  }
  if (scene3d.envCellBuildInFlight.has(lbKey)) {
    return {
      landblockId: lbKey,
      cellCount: 0,
      surfaceCount: 0,
      staticObjectCount: 0,
      skippedZeroTri: 0,
      skippedNoMesh: 0,
      inFlight: true,
      disposables: { geometries: [], materials: [], textures: [] },
    };
  }
  scene3d.envCellBuildInFlight.add(lbKey);
  // Generation token: an evict during this build deletes the gen entry
  // (and the in-flight marker), and any LATER rebuild bumps it — either
  // way this build's attach guard sees a mismatch and bails instead of
  // attaching stale duplicates.
  // 2026-08-03 — the token is drawn from a SESSION-MONOTONIC sequence, not
  // from the map. Deriving it from `get(lbKey) | 0` restarted the count at 1
  // after every evict (evict DELETES the entry), so the next build was handed
  // the cancelled build's own token: its attach guard matched, both builds
  // attached, and the loser's containers were orphaned in cellsGroup outside
  // `cellContainers3d` (unevictable) — plus its `finally` cleared the winner's
  // in-flight marker. A number that is never reissued cannot alias.
  const buildGen = ++_envCellBuildSeq;
  scene3d.envCellBuildGen.set(lbKey, buildGen);
  const ownsBuild = () => scene3d.envCellBuildGen.get(lbKey) === buildGen;
  // `?interiorWallsFirst` timing base (console + counters only).
  const buildT0 = _earlyBakeNowMs();
  // `?interiorEarlyBake` kick handle (null when off / not the player's LB /
  // stale pkg); released in the `finally` so nothing posts after the build.
  let earlyBake = null;
  try {

  // `?interiorEarlyBake`: the deps call starts in the SAME turn as the build's
  // fetch, so their LandblockInfo and EnvCell rounds share every request.
  earlyBake = startInteriorEarlyBake(scene3d, lbKey, wasmExports, mmFetch, spFetch);
  // `?interiorBuildShare` (registry from app/landblock_stream.js): join an
  // in-flight build of this LB instead of running a second one. This build is
  // the READER — Pass 1 drains + frees the handles; a joined observer never
  // touches them. No registry (capture pages, unit tests) = the direct call.
  const interiorShare = globalThis.__hbInteriorBuildShare;
  const placements = await (typeof interiorShare?.fetch === "function"
    ? interiorShare.fetch(lbKey, wasmExports.fetchEnvCellsInLandblock, { who: "cells", reads: true, thisArg: wasmExports })
    : wasmExports.fetchEnvCellsInLandblock(lbKey));
  // geom-audit: one bounded breadcrumb per interior LB build so a
  // stalled/failed interior is diagnosable from the console (the
  // 2026-07-02 grocer bug ran for whole sessions with zero evidence).
  // eslint-disable-next-line no-console
  console.log(
    `[scene3d.cells] envcells 0x${lbKey.toString(16).padStart(8, "0")}: ` +
      `${placements ? placements.length : 0} placements fetched`
  );
  if (!placements || placements.length === 0) {
    // Legit no-interior LB (open countryside) — mark loaded so the
    // per-position-update re-fires stay cheap. A prefetch ERROR throws
    // out of this function instead (not marked → retried).
    if (ownsBuild()) scene3d.envCellLoadedLbs.add(lbKey);
    return {
      landblockId: lbKey,
      cellCount: 0,
      surfaceCount: 0,
      staticObjectCount: 0,
      skippedZeroTri: 0,
      skippedNoMesh: 0,
      disposables: { geometries: [], materials: [], textures: [] },
    };
  }

  // The wasm-side `EnvCellPlacement` exposes destructive `takeMesh`,
  // `takeStaticObjects`, `takePortalCellIds`. To avoid juggling wasm
  // handles across the (preload → instantiate) boundary, we drain
  // every placement up-front into JS-owned snapshots (Pass 1), then
  // run material preload + static geometry fetch (Steps B + C), then
  // instantiate THREE Groups from the snapshots (Step D). Mirrors the
  // 7.2 buildings phase's bake-then-preload-then-instantiate shape.

  const uniqueStaticDids = new Set();

  // ---- Pass 1: drain placements into JS-owned snapshots --------------
  // T13 (`?geomBundles`): assemble the WHOLE LB's cell meshes from the
  // HBG1 kind-2 payloads in one sync call (slot→DID remap + back-face DID
  // rule + vertex light bake over unique verts run wasm-side, pass 4
  // D-04.7). Runs AFTER fetchEnvCellsInLandblock, so every input record is
  // resident. Cells the bundle cannot serve fall through to the UNCHANGED
  // per-cell takeMesh drain, counted. NOTE the runtime env triangulation
  // inside fetchEnvCellsInLandblock still runs for collision/AABB/portal
  // products at ST3 — retiring it is the ST9/ST10 producer swap.
  let envBundle = null;
  if (geomBundlesActive()) {
    try {
      const cellIds = placements.map((pl) => pl.cellId >>> 0);
      envBundle = assembleGeomEnvcells(lbKey >>> 0, cellIds);
      if (envBundle && envBundle.missingIds.length > 0) {
        countGeomFallback(envBundle.missingIds.length);
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[scene3d.cells] envcell bundle assembly failed (legacy drain):", e);
      envBundle = null;
    }
  }
  const snapshots = [];
  const allCellSurfaceDids = new Set();
  for (const pl of placements) {
    const cellId = pl.cellId >>> 0;
    const environmentId = pl.environmentId >>> 0;
    const cellOriginX = pl.cellOriginX;
    const cellOriginY = pl.cellOriginY;
    const cellOriginZ = pl.cellOriginZ;
    const cellOrientationQw = pl.cellOrientationQw;
    const cellOrientationQx = pl.cellOrientationQx;
    const cellOrientationQy = pl.cellOrientationQy;
    const cellOrientationQz = pl.cellOrientationQz;

    const portalCellIds = Array.from(pl.takePortalCellIds(), (v) => v >>> 0);

    // Drain mesh → geometry groups + DIDs. The `meshToGeometryGroups`
    // helper handles the wasm `ModelMesh.surfaces` getter (which
    // already carries the 0x08000000 OR mask for env-cell surfaces
    // per the wasm-side helper).
    // T13: bundle-served cells build groups from the descriptor instead
    // (same shape, acBakedLight attached from the bundle's light bake);
    // pl's own mesh is left in the handle and dropped by pl.free().
    let surfaceGroups;
    let surfaceDids;
    const bundleCell = envBundle ? envBundle.byCell.get(cellId) : undefined;
    if (bundleCell) {
      const r = cellToGeometryGroups(bundleCell, envBundle.buffer);
      if (r) {
        surfaceGroups = r.groups;
        surfaceDids = r.surfaceDids;
      }
    }
    if (!surfaceGroups) {
      const mesh = pl.takeMesh();
      ({ groups: surfaceGroups, surfaceDids } = meshToGeometryGroups(mesh));
      if (mesh && typeof mesh.free === "function") mesh.free();
    }
    for (const did of surfaceDids) allCellSurfaceDids.add(did >>> 0);

    // Snapshot static placements into plain objects + free wasm sides.
    const staticSnaps = [];
    const stPlacements = pl.takeStaticObjects();
    for (const so of stPlacements) {
      const did = so.did >>> 0;
      if (!renderCellStatic(did)) {
        so.free?.();
        continue;
      }
      uniqueStaticDids.add(did);
      staticSnaps.push({
        did,
        x: so.x, y: so.y, z: so.z,
        qw: so.qw, qx: so.qx, qy: so.qy, qz: so.qz,
        // 2026-06-23: interior default_script (0x33) for the ambient
        // particle chain (braziers/torches/fountains). typeof-guarded —
        // soft-degrades to 0 until the wasm exposes `defaultScriptId` on
        // EnvCell statics (batched rebuild); 0 is skipped at zero cost by
        // the attach filter, so this is a no-op until then.
        defaultScriptId:
          typeof so.defaultScriptId === "number" ? so.defaultScriptId >>> 0 : 0,
        // Task #9 — interior default_animation (0x03) for animated props
        // (banners/flags). typeof-guarded; soft-degrades to 0 pre-rebuild.
        defaultAnimationId:
          typeof so.defaultAnimationId === "number" ? so.defaultAnimationId >>> 0 : 0,
      });
      if (typeof so.free === "function") so.free();
    }

    snapshots.push({
      cellId,
      environmentId,
      cellOriginX,
      cellOriginY,
      cellOriginZ,
      cellOrientationQw,
      cellOrientationQx,
      cellOrientationQy,
      cellOrientationQz,
      portalCellIds,
      surfaceGroups,
      staticSnaps,
    });

    if (typeof pl.free === "function") pl.free();
  }

  // LRU wave H4 — per-LB owned BufferGeometries get accumulated through
  // Step C (cell-static fused geoms) + Step D (cell surface meshes + any
  // fused opaque/transparent meshes) so `loadEnvCellsForLandblock` can hand
  // them to `landblockLru.track()` for eviction-time dispose(). Materials
  // and textures stay empty: every material (cell surfaces + cell-static
  // surfaces) is `materialCache.getCached`-shared cross-LB.
  const lbDisposableGeometries = [];

  // `?envcellStaticsOverlap` (2026-10-09): start Step C's static-mesh fetch
  // now, so its sequential discovery rounds (Setup→GfxObj→Surface→…, one RTT
  // each) stream while Step B decodes the cell surfaces in the bake worker.
  // Back to back, the Training Academy (568 cells, 200 statics) spent ~4 s on
  // that fetch AFTER the 232-surface decode (1070, fresh profile). The result
  // is settled into a plain object so a failure cannot surface as an
  // unhandled rejection while Step B is awaited; Step C rethrows it.
  const staticIds =
    uniqueStaticDids.size > 0 && typeof wasmExports.fetch_model_meshes === "function"
      ? [...uniqueStaticDids]
      : null;
  // `?interiorEarlyBake`: decide here, before Step B, whether this build joins
  // the early work. Deps still pending (they share the build's first two
  // rounds, so this should not happen) are abandoned, never awaited.
  if (earlyBake && earlyBake.state === "pending") {
    _interiorEarlyBakeStats.abandoned += 1;
    releaseEarlyInteriorBake(earlyBake);
  } else if (earlyBake && earlyBake.state === "waiting") {
    // Still no player landblock: the build goes on the normal way.
    _interiorEarlyBakeStats.waitedOut += 1;
    releaseEarlyInteriorBake(earlyBake);
  }
  const staticsJoined = earlyBake ? joinEarlyInteriorStatics(earlyBake, staticIds, mmFetch) : null;
  const staticMeshesEarly =
    staticsJoined ??
    (ENVCELL_STATICS_OVERLAP && staticIds
      ? mmFetch(new Uint32Array(staticIds)).then((v) => ({ v }), (e) => ({ e }))
      : null);

  // ---- Step B: preload all referenced cell-mesh surface DIDs --------
  if (allCellSurfaceDids.size > 0) {
    try {
      await scene3d.materialCache.preload(
        [...allCellSurfaceDids],
        spFetch
      );
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn(
        "[scene3d.cells] materialCache.preload (cell surfaces) failed:",
        e
      );
    }
  }

  // ---- Step C: fetch per-DID fused static geometries -----------------
  // Mirrors `buildHoltburgStatics` shape but only for the DIDs this
  // landblock's cells actually reference. Skip the round-trip if no
  // statics; many sentinel cells in dungeon graphs are empty.
  const staticGeomByDid = new Map();
  const staticMatByDid = new Map();
  let skippedZeroTri = 0;
  let skippedNoMesh = 0;
  // geom-audit: every dropped stab DID with its reason — surfaced in the
  // per-build warn below + stamped for __diag.geometry.audit().
  const droppedStaticDids = [];
  // `?interiorWallsFirst`: Step C as one closure (body unchanged, indentation
  // left as-is to keep the diff reviewable) so it can run beside Step D's
  // walls. OFF, or no cell statics to fetch: awaited right here, as before.
  const runStepC = async () => {
  if (staticIds) {
    const ids = staticIds;
    let staticMeshes;
    try {
      if (staticMeshesEarly) {
        const r = await staticMeshesEarly;
        if (r.e) throw r.e;
        staticMeshes = r.v;
      } else {
        staticMeshes = await mmFetch(new Uint32Array(ids));
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[scene3d.cells] fetch_model_meshes (cell statics) failed:", e);
      skippedNoMesh = ids.length;
      for (const id of ids) droppedStaticDids.push({ did: id >>> 0, reason: "batch-failed" });
    }
    if (staticMeshes) {
      const allStaticSurfaceDids = new Set();
      const dominantByDid = new Map();
      // F14-3 — when ON, keep each prop's per-surface groups so it can be
      // built as a multi-material mesh after the surfaces preload below.
      const multiSurface = readCellStaticMultiSurface();
      const staticGroupsByDid = new Map();
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i];
        const m = staticMeshes[i];
        if (!m) {
          skippedNoMesh += 1;
          droppedStaticDids.push({ did: id >>> 0, reason: "no-mesh" });
          continue;
        }
        if (m.triCount === 0) {
          skippedZeroTri += 1;
          // geom-audit: decodeMisses > 0 = decode-starved (records were
          // unavailable — wasm already warned + retried); 0 = authored-
          // empty. typeof-guarded for a stale pkg/worker payload.
          const misses = typeof m.decodeMisses === "number" ? m.decodeMisses >>> 0 : -1;
          droppedStaticDids.push({ did: id >>> 0, reason: misses > 0 ? "decode-starved" : "zero-tri" });
          if (typeof m.free === "function") m.free();
          continue;
        }
        const surfacesArr = m.surfaces;
        for (const did of surfacesArr) allStaticSurfaceDids.add(did >>> 0);
        if (surfacesArr.length > 0) {
          dominantByDid.set(id, surfacesArr[0] >>> 0);
        }
        if (multiSurface) {
          // Per-surface groups; the fused multi-material build runs after
          // the surfaces are preloaded (materials must be cached first).
          const { groups } = meshToGeometryGroups(m);
          if (groups && groups.length > 0) staticGroupsByDid.set(id, groups);
        } else {
          const geom = meshToFusedGeometry(m);
          if (geom) staticGeomByDid.set(id, geom);
        }
        if (typeof m.free === "function") m.free();
      }
      // Preload static-side surfaces too (cheap if already cached;
      // dedupes via MaterialCache#preload).
      if (allStaticSurfaceDids.size > 0) {
        try {
          await scene3d.materialCache.preload(
            [...allStaticSurfaceDids],
            spFetch
          );
        } catch (e) {
          // eslint-disable-next-line no-console
          console.warn(
            "[scene3d.cells] materialCache.preload (static surfaces) failed:",
            e
          );
        }
      }
      // F14-3 — flag ON: build the fused multi-material geometry + materials
      // array now that the surfaces are cached. Stored the same way as the
      // single-material path so the mesh-creation loop is unchanged (THREE.Mesh
      // binds an array of materials per geometry group automatically).
      if (multiSurface) {
        for (const [id, groups] of staticGroupsByDid) {
          const built = buildFusedMultiSurfaceStatic(groups, scene3d.materialCache);
          if (!built) continue;
          staticGeomByDid.set(id, built.geometry);
          staticMatByDid.set(id, built.materials);
          lbDisposableGeometries.push(built.geometry);
        }
      }
      for (const [id, geom] of staticGeomByDid) {
        // Multi-surface props (F14-3) already have their geometry pushed to
        // lbDisposableGeometries and their materials array set above.
        if (staticMatByDid.has(id)) continue;
        const dom = dominantByDid.get(id);
        if (typeof dom === "number" && dom !== 0) {
          staticMatByDid.set(
            id,
            CELL_STATIC_BIAS
              ? scene3d.materialCache.getCachedStaticBias(dom)
              : scene3d.materialCache.getCached(dom),
          );
        } else {
          staticMatByDid.set(id, scene3d.materialCache.fallbackMaterial);
        }
        // Per-LB owned: staticGeomByDid is fresh for each bake call (no
        // cross-LB cache), so each cell-static fused geometry is owned by
        // this LB even when multiple cells share the same DID within it.
        lbDisposableGeometries.push(geom);
      }
    }
  }
  // geom-audit (2026-07-02): NOTHING dropped from an interior may be
  // silent — every skipped stab DID logs with its reason so the class
  // "furniture missing, no console evidence" cannot recur.
  if (droppedStaticDids.length > 0) {
    // eslint-disable-next-line no-console
    console.warn(
      `[geom-audit] envcells 0x${lbKey.toString(16).padStart(8, "0")}: ` +
        `${droppedStaticDids.length}/${uniqueStaticDids.size} cell-static models dropped: ` +
        droppedStaticDids
          .map((d) => `0x${d.did.toString(16)}(${d.reason})`)
          .join(" ")
    );
  }
  };
  // `?interiorWallsFirst`: only a build with statics to wait for splits.
  // Settled into a plain object so a throw cannot surface as an unhandled
  // rejection while the walls are built; stage 2 rethrows it.
  const wallsFirst = INTERIOR_WALLS_FIRST && staticIds !== null;
  const stepCSettled = wallsFirst
    ? runStepC().then(() => ({ ok: true }), (e) => ({ ok: false, e }))
    : null;
  // OFF: awaited here, as before (with no statics Step C is a no-op: skipped).
  if (!wallsFirst && staticIds) await runStepC();

  // ---- Step D: instantiate each cell from snapshots -----------------
  // ST9 (ENVCELL-POOL-SWAP) — RELEASE BEFORE RE-FEED. This LB may already own
  // pooled cell instances from an earlier build (LRU evict + re-approach
  // rebuilds from scratch); feeding again without releasing would DOUBLE every
  // interior surface. The grid's own release is TILE-scoped (2×2 LBs) and
  // cannot stand in. No-op unless the pooled world is armed and this LB fed.
  // A suspended fetch may resume after its replacement has started feeding
  // the same cells. Only the current build may release or submit surfaces.
  if (ownsBuild()) releasePooledCellsForLb(lbKey);
  const envCellPools = envCellPoolsActive();
  let cellCount = 0;
  let staticObjectCount = 0;
  // Perf C1 — telemetry for the validation pass. Counts how many cells
  // had at least one transparent surface so we can validate the split
  // policy against real Academy data in the A/B run.
  let fusedCellsWithTransparent = 0;
  let fusedCellsOpaqueOnly = 0;
  // 2026-05-21 — Accumulate cellContainers into a local array instead
  // of adding to scene3d.cellsGroup in the for-loop. Lets us batch
  // `renderer.compileAsync(subtree, camera, scene)` once at the end
  // to pre-warm shader programs + texture uploads via
  // KHR_parallel_shader_compile, killing the 567ms (low-agent) /
  // 708ms (wire-agent) hitch that fires when 1269 cell meshes hit
  // the renderer in one tick (cell-visibility BFS flips them visible
  // on first sight). The compile runs in the driver's background
  // thread on real GPUs; on SwiftShader/llvmpipe it falls back to
  // sync compile but the code shape is the same.
  const newCells = [];
  // 2026-06-23: interior static props (braziers/torches/fountains) whose
  // SetupModel carries a `default_script` (0x33). Collected during the
  // cell build (world-frame transform + defaultScriptId already on the
  // snapshot) and handed to `attachStaticDefaultScriptsWorld` after the
  // cells attach — the indoor twin of the outdoor scenery path. Stays
  // empty (no-op) until the wasm exposes `defaultScriptId` on EnvCell
  // statics (batched rebuild).
  const scriptedInteriorStatics = [];
  // Task #9 — interior props with a default_animation (0x03); peeled out of the
  // frozen per-cell mesh path (when ?animScenery is on) and handed to the
  // world-frame animated builder so banners/flags wave indoors too.

  const animatedInteriorStatics = [];
  const animSceneryOn = animSceneryEnabled();
  // `?interiorWallsFirst`: one statics closure per cell, parallel to newCells.
  const deferredCellStatics = [];
  let _chunkStart = performance.now();
  for (const snap of snapshots) {
    if (!ownsBuild()) break; // also covers re-entry during frameWorkW6Yield
    const cellContainer = new THREE.Group();
    cellContainer.name = `envcell-${snap.cellId.toString(16).padStart(8, "0")}`;
    const l2sh = computeEnvCellL2Sh(snap);
    cellContainer.userData = {
      cellId: snap.cellId,
      environmentId: snap.environmentId,
      portalCellIds: snap.portalCellIds,
      isEnvCell: true,
      expectedStatics: snap.staticSnaps.length,
      peeledAnimated: 0,
      missingStaticDids: [],
    };
    Object.defineProperty(cellContainer.userData, "l2sh", { value: l2sh, enumerable: false, writable: true, configurable: true });
    Object.defineProperty(cellContainer.userData, "envCellSh", { value: l2sh, enumerable: false, writable: true, configurable: true });

    const meshGroup = new THREE.Group();
    meshGroup.name = `mesh-${snap.cellId.toString(16).padStart(8, "0")}`;
    meshGroup.position.set(snap.cellOriginX, snap.cellOriginY, snap.cellOriginZ);
    meshGroup.quaternion.copy(
      acQuatToThree(
        snap.cellOrientationQw,
        snap.cellOrientationQx,
        snap.cellOrientationQy,
        snap.cellOrientationQz
      )
    );

    // Phase 3.3 — CSM and Phase 0.1 are mutually exclusive paths but
    // share the caster/receiver tagging. Flip on for either.
    const cellsShadow = !!scene3d.shadowsEnabled || !!scene3d.csmEnabled;
    if (envcellFusion) {
      // Perf C1 — fused path. Build at most TWO meshes per cell: one
      // for opaque surfaces, one for transparent. Splitting on the
      // material's `.transparent` flag preserves Three.js's per-mesh
      // transparent-queue gating; mixing both in a single Mesh breaks
      // depth-sorting for the transparent triangles.
      //
      // Each surface group already has its own non-indexed
      // BufferGeometry (position[N*9], uv[N*6], normal[N*9]) from
      // `meshToGeometryGroups`. We concatenate per-bucket, then use
      // `addGroup(vertexStart, vertexCount, materialIndex)` to map
      // each surface's run of vertices to the materialIndex slot in
      // the parallel materials array. Three.js will bind the correct
      // material per group automatically at draw time.
      //
      // castShadow / receiveShadow are per-Mesh in Three.js, not
      // per-group — under fused mode the cell's castShadow becomes
      // the OR of contributing surfaces' shadow-cast flags
      // (`materialCanCastShadow`). This is a deliberate semantic
      // shift documented in § C1 of the perf plan; for translucent-
      // bearing cells the artifact is shadow-on-glass, considered
      // acceptable per the briefing. The opaque/transparent split
      // limits the OR fold to within-bucket only — opaque cells stay
      // exact; transparent cells lump glows together (rare in retail).
      const opaqueGroups = [];
      const transparentGroups = [];
      // RND-04: cell-wide, because material choice and the fused attribute
      // must agree (see cellMaterialFor). `VERTEX_BAKE.enabled` short-circuits
      // so `?vertexBake=off` never even looks at the attribute.
      const cellBaked =
        VERTEX_BAKE.enabled &&
        snap.surfaceGroups.length > 0 &&
        snap.surfaceGroups.every((g) => g.geometry.getAttribute("acBakedLight"));
      // RND-04 handshake with lighting.js: the pool only drops interior
      // static lights once a real baked attribute has been seen, so a wasm
      // bundle without the bake leaves dungeon lighting exactly as it was.
      if (cellBaked) scene3d._acVertexBakeActive = true;
      // ST9 (ENVCELL-POOL-SWAP): resolve materials first, offer the surfaces to
      // the (sector × class) pools, and bucket only what the pools REFUSED —
      // which then fuses exactly as it does today. A pooled surface leaves the
      // bucket entirely; the bucket's all-or-nothing baked contract survives
      // (removing members from a bucket whose every member carries
      // `acBakedLight` leaves that true).
      const resolvedGroups = snap.surfaceGroups.map((g) => ({
        group: g,
        material: cellMaterialFor(scene3d, g, cellBaked),
      }));
      const pooledFlags = envCellPools
        ? _offerCellSurfaces(scene3d, snap, meshGroup, resolvedGroups, cellsShadow, lbKey)
        : null;
      // R3-5 `?interiorBatch`: the offer's verdict, for the batch's pooled / legacy split.
      if (IB_ON && pooledFlags) ibNotePooled(cellContainer, resolvedGroups, pooledFlags);
      for (let gi = 0; gi < resolvedGroups.length; gi += 1) {
        if (pooledFlags && pooledFlags[gi]) continue;
        const { group: g, material: mat } = resolvedGroups[gi];
        if (mat && mat.transparent === true) {
          transparentGroups.push({ group: g, material: mat });
        } else {
          opaqueGroups.push({ group: g, material: mat });
        }
      }
      if (transparentGroups.length > 0) fusedCellsWithTransparent += 1;
      else fusedCellsOpaqueOnly += 1;

      const buildFusedMesh = (bucket, kind) => {
        if (bucket.length === 0) return null;

        // Materials parallel to addGroup's materialIndex slots. The
        // `.filter(Boolean)` guards against the (unexpected) case
        // where getCached returns null/undefined; the cache returns
        // its fallbackMaterial for misses so this is belt-and-braces
        // — but a `THREE.Mesh(geom, [undefined, m, ...])` silently
        // paints with the default purple lambert at the undefined
        // slot, which is a visually obvious regression we want to
        // shout about, not absorb.
        const materials = bucket.map((b) => b.material).filter(Boolean);
        if (materials.length !== bucket.length) {
          throw new Error(
            `buildEnvCellsForLandblock: cell ${snap.cellId.toString(16)} ${kind} ` +
              `bucket has ${bucket.length} groups but only ${materials.length} ` +
              `non-null materials — refusing to construct fused Mesh with sparse holes`
          );
        }

        // Fusion extracted to cell_fusion.js (E1-DIRTY fix 2026-08-10):
        // handles both legacy non-indexed slabs and T13 indexed
        // shared-stream bundle groups — feeding the latter through the old
        // non-indexed copy was the "fractured interiors" defect (the raw
        // vertex stream drawn as triangle soup). Node coverage:
        // harness/test_cell_fusion.mjs.
        const fused = fuseSurfaceGroups(bucket, cellBaked);
        lbDisposableGeometries.push(fused);

        const m = new THREE.Mesh(fused, materials);
        m.name = `surfaces-fused-${kind}-${snap.cellId.toString(16).padStart(8, "0")}`;
        m.userData = {
          cellId: snap.cellId,
          fused: true,
          fusedKind: kind,
          surfaceCount: bucket.length,
        };
        if (cellsShadow) {
          // OR of per-material cast flags within the bucket. Single
          // transparent surface in the transparent bucket already
          // returns false from `materialCanCastShadow` (Translucent
          // bit), so the OR there is typically false — matching
          // the per-surface gate's outcome for those surfaces.
          let cast = false;
          for (const b of bucket) {
            if (materialCanCastShadow(b.material)) {
              cast = true;
              break;
            }
          }
          m.castShadow = cast;
          m.receiveShadow = true;
        }
        return m;
      };

      const opaqueMesh = buildFusedMesh(opaqueGroups, "opaque");
      if (opaqueMesh) meshGroup.add(opaqueMesh);
      const transparentMesh = buildFusedMesh(transparentGroups, "transparent");
      if (transparentMesh) meshGroup.add(transparentMesh);
    } else {
      const cellBakedUnfused =
        VERTEX_BAKE.enabled &&
        snap.surfaceGroups.length > 0 &&
        snap.surfaceGroups.every((g) => g.geometry.getAttribute("acBakedLight"));
      if (cellBakedUnfused) scene3d._acVertexBakeActive = true;
      // ST9 (ENVCELL-POOL-SWAP) — same offer on the `?envcellFusion=off` arm,
      // so the two legacy shapes stay symmetric under pooling.
      const resolvedUnfused = snap.surfaceGroups.map((g) => ({
        group: g,
        material: cellMaterialFor(scene3d, g, cellBakedUnfused),
      }));
      const pooledUnfused = envCellPools
        ? _offerCellSurfaces(scene3d, snap, meshGroup, resolvedUnfused, cellsShadow, lbKey)
        : null;
      if (IB_ON && pooledUnfused) ibNotePooled(cellContainer, resolvedUnfused, pooledUnfused);
      for (let gi = 0; gi < resolvedUnfused.length; gi += 1) {
        if (pooledUnfused && pooledUnfused[gi]) continue;
        const { group: g, material: mat } = resolvedUnfused[gi];
        const m = new THREE.Mesh(g.geometry, mat);
        m.name = `surface-${(g.surfaceDid >>> 0).toString(16).padStart(8, "0")}`;
        m.userData = {
          cellId: snap.cellId,
          surfaceDid: g.surfaceDid,
        };
        // Visual-fidelity Phase 0.1 — interior walls / floors / ceilings
        // cast AND receive shadows from each other. Translucent /
        // additive surfaces (windows, magical glows) skip casting.
        if (cellsShadow) {
          m.castShadow = materialCanCastShadow(mat);
          m.receiveShadow = true;
        }
        meshGroup.add(m);
        lbDisposableGeometries.push(g.geometry);
      }
    }
    cellContainer.add(meshGroup);

    // `?interiorWallsFirst`: this cell's statics as one closure (body
    // unchanged, indentation left as-is). `target` receives the prop meshes —
    // the container itself (OFF: called right here, exactly as before), or
    // a detached staging group the walls-first stage moves into the live
    // container once Step C has settled. The geom-audit stamps and
    // `mergedStatics` always land on the container's userData.
    const addCellStatics = (target, cellsShadow) => {
    for (const so of snap.staticSnaps) {
      // Collect scripted interior props for the ambient particle chain
      // (independent of geometry — a script-only static still emits).
      if ((so.defaultScriptId >>> 0) !== 0) {
        scriptedInteriorStatics.push({
          defaultScriptId: so.defaultScriptId >>> 0,
          // ?staticPartAnchor: the Setup whose part frames the hooks ride.
          modelId: so.did >>> 0,
          x: so.x, y: so.y, z: so.z,
          qw: so.qw, qx: so.qx, qy: so.qy, qz: so.qz,
          // 2026-07-07 leak fix: thread the LB (as the animated sibling does at
          // :876) so the interior owner key can be `static:<lbKey>` and LB
          // eviction reaps these emitters via `_evictStaticParticlesForLb`.
          landblockId,
          // particles-scripts-3: the owning EnvCell (the `cellContainers3d`
          // key) — statics.js stamps it on the anchor for `?particleCellGate`.
          cellId: snap.cellId >>> 0,
        });
      }
      // Task #9 — peel animated interior props (flag-gated) to the world-frame
      // animated builder and SKIP their frozen mesh (no double-render). When the
      // flag is off, fall through to the frozen path (byte-identical).
      if (animSceneryOn && (so.defaultAnimationId >>> 0) !== 0) {
        animatedInteriorStatics.push({
          objId: so.did,
          defaultAnimationId: so.defaultAnimationId >>> 0,
          x: so.x, y: so.y, z: so.z,
          qw: so.qw, qx: so.qx, qy: so.qy, qz: so.qz,
          scale: 1,
          worldFrame: true,
          landblockId,
          sourceObjIdx: snap.cellId >>> 0,
        });
        cellContainer.userData.peeledAnimated += 1;
        continue;
      }
      const geom = staticGeomByDid.get(so.did);
      if (!geom) {
        // geom-audit: per-cell record of the dropped stab (already
        // warned per-DID above; the stamp lets __diag.geometry.audit()
        // attribute the hole to its cell).
        cellContainer.userData.missingStaticDids.push(so.did >>> 0);
        continue;
      }
      const mat = staticMatByDid.get(so.did) || scene3d.materialCache.fallbackMaterial;
      const m = new THREE.Mesh(geom, mat);
      m.name = `cellstatic-${snap.cellId.toString(16).padStart(8, "0")}-${so.did.toString(16).padStart(8, "0")}`;
      // Cell-static props (furniture, lanterns, decorations).
      if (cellsShadow) {
        // F14-3: `mat` is an array for multi-surface props — cast if ANY
        // surface casts (per-Mesh flag, mirrors the cell-surface OR fold).
        m.castShadow = Array.isArray(mat)
          ? mat.some((sub) => materialCanCastShadow(sub))
          : materialCanCastShadow(mat);
        m.receiveShadow = true;
      }
      const xform = placementToMatrix4(so);
      const p = new THREE.Vector3();
      const q = new THREE.Quaternion();
      const sc = new THREE.Vector3();
      xform.decompose(p, q, sc);
      m.position.copy(p);
      m.quaternion.copy(q);
      m.scale.copy(sc);
      m.userData = {
        cellId: snap.cellId,
        modelId: so.did,
        isCellStatic: true,
      };
      target.add(m);
      staticObjectCount += 1;
    }

    // ?cellStaticMerge (DEFAULT ON; bypassed when ?interiorBatch is active so
    // interior_batch.js merges refused cell surfaces + static cell props across
    // the entire landblock without redundant per-cell buffer copies).
    if ((!IB_ON || scene3d.csmEnabled) && cellStaticMergeEnabled()) {
      try {
        const r = mergeCellStatics(THREE, target, {
          origin: landblockOrigin(snap.cellId),
          shadow: cellsShadow, canCastShadow: materialCanCastShadow,
        });
        for (const g of r.geometries) lbDisposableGeometries.push(g);
        cellContainer.userData.mergedStatics = r.props;
        _cellStaticMergeStats.props += r.props;
        _cellStaticMergeStats.ranges += r.ranges;
        _cellStaticMergeStats.meshes += r.meshes;
      } catch (e) {
        _cellStaticMergeStats.errors += 1;
        if (_cellStaticMergeStats.errors === 1) console.warn("[cellStaticMerge] merge failed (props stay unmerged):", e);
      }
    }
    };
    if (wallsFirst) deferredCellStatics.push(addCellStatics);
    else addCellStatics(cellContainer, cellsShadow);

    // Cells default to hidden; the visibility tick flips `.visible`
    // once the player enters one. Keeping them hidden by default
    // avoids paying the frustum-cull cost every frame for cells the
    // BFS would never include.
    cellContainer.visible = false;

    newCells.push({ container: cellContainer, cellId: snap.cellId });
    cellCount += 1;

    // F3 time-slice: once this chunk has spent its frame budget, yield to the
    // event loop so the build spreads across frames instead of one long hitch.
    // ST8 W6 registration (?frameWork): the 6 ms chunk loop is unchanged;
    // only the resume moves under the global P4 cap when the flag is ON.
    if (envcellTimeSlice && (performance.now() - _chunkStart) > ENVCELL_BUILD_BUDGET_MS) {
      await frameWorkW6Yield("cellsBuild", performance.now() - _chunkStart);
      _chunkStart = performance.now();
    }
  }

  // Pre-warm GPU programs + texture uploads for all new cells before
  // they hit the scene graph. compileAsync walks the subtree, finds
  // every material, and dispatches shader compile + texture upload
  // requests. With KHR_parallel_shader_compile (real GPUs), the work
  // happens in the driver background while JS continues. Without it
  // (SwiftShader), compileAsync falls back to sync compile but still
  // returns a Promise so the call shape is identical. Use a temp
  // parent so we hand compileAsync a single subtree.
  const renderer = scene3d.renderer;
  const camera = scene3d.camera;
  if (ownsBuild() && newCells.length > 0 && renderer && camera && typeof renderer.compile === "function") {
    const tempParent = new THREE.Group();
    for (const { container } of newCells) tempParent.add(container);
    try {
      // guardedCompileAsync (bake_prewarm.js, P6 hardening 2026-07-10): same
      // semantics as renderer.compileAsync but a material disposed mid-link
      // (sealed purge racing the warm) counts as done instead of throwing an
      // uncatchable TypeError inside three's own ready-poll timer.
      await guardedCompileAsync(renderer, tempParent, camera, scene3d.scene);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[envcell-compileAsync] failed (cells will lazy-compile on first render):", e);
    }
  }

  // Attach the pre-warmed cells to the live scene graph. Cells default
  // to `.visible=false`; the visibility tick flips them on as the
  // player walks/looks. By this point the GPU programs are ready, so
  // the first-frame-visible cost is minimal.
  //
  // Phase 5 PView render-order fix (2026-05-25): assign every node in the
  // new cell container to layer 1 (RENDER_LAYER_INDOOR). Three.js layer
  // masks are per-object — they don't inherit from `scene3d.cellsGroup`'s
  // mask. Without this, EnvCell meshes render on layer 0 (alongside terrain)
  // and the depth-clear split in atmosphere_pipeline.js can't isolate them.
  // Recursive traverse covers cellContainer, meshGroup, and every Mesh.
  // F3 cancellation guard: if this LB was evicted while this build was
  // suspended at ANY await point, do NOT attach — evict() already removed
  // lbKey from envCellLoadedLbs, so attaching now would orphan these cells
  // and let a later re-approach rebuild duplicates. Dispose the per-LB
  // geometries we built (materials are cache-shared, never disposed here)
  // and bail.
  // envcell-guard (#likely): the `envcellTimeSlice &&` qualifier was
  // WRONG — even the non-time-sliced ("sync") path awaits
  // `renderer.compileAsync` above, which yields to the event loop and lets
  // an eviction tick run before we reach this attach. Guarding only the
  // time-sliced path left the sync path able to re-attach an evicted LB's
  // cells (duplicate cells on re-approach). Always re-check residency.
  // geom-audit (2026-07-02): the LOADED mark now lands only on success, so
  // the mid-build eviction signal is the generation token (landblock_lru's
  // evict deletes it; a later rebuild bumps it — both mismatch).
  if (scene3d.envCellBuildGen.get(lbKey) !== buildGen) {
    for (const g of lbDisposableGeometries) {
      try { if (g && typeof g.dispose === "function") g.dispose(); } catch (_) {}
    }
    // ST9 (ENVCELL-POOL-SWAP): Step D already fed this build's cells into the
    // pools. The containers are being thrown away, so the pooled instances must
    // go with them — otherwise an LB that was evicted mid-build leaves interior
    // geometry in a pool that no container, and no later rebuild, accounts for.
    // Only when evicted (releaseCancelledBuildPools).
    releaseCancelledBuildPools(scene3d, lbKey);
    // `?interiorWallsFirst`: Step C may still be running (nothing attached
    // yet). Whatever geometry it adds after this point goes the same way.
    if (stepCSettled) {
      const disposedUpTo = lbDisposableGeometries.length;
      stepCSettled.then(() => {
        for (let i = disposedUpTo; i < lbDisposableGeometries.length; i += 1) {
          const g = lbDisposableGeometries[i];
          try { if (g && typeof g.dispose === "function") g.dispose(); } catch (_) {}
        }
      });
    }
    return {
      landblockId: lbKey,
      cellCount: 0,
      surfaceCount: allCellSurfaceDids.size,
      staticObjectCount: 0,
      skippedZeroTri,
      skippedNoMesh,
      evictedDuringBuild: true,
      disposables: { geometries: [], materials: [], textures: [] },
    };
  }

  for (const { container, cellId } of newCells) {
    container.traverse((o) => o.layers.set(1));
    // `?interiorWallsFirst`: a cell can still be registered to a stale
    // container here — the walls of an earlier walls-first build that a park
    // stashed and an unpark re-attached before that build noticed its cancel.
    // Detach it so it cannot stay drawn outside the registry; its own build
    // disposes its geometry when it sees the cancel.
    if (wallsFirst) {
      const prev = scene3d.cellContainers3d.get(cellId);
      if (prev && prev !== container && prev.parent) {
        prev.parent.remove(prev);
        _interiorWallsFirstStats.replaced += 1;
      }
    }
    scene3d.cellsGroup.add(container);
    scene3d.cellContainers3d.set(cellId, container);
    // Step 1 perf (2026-07-08) — freeze the static interior's matrices. The
    // cell walls/floors/props + fixed torch lights never move, so skip their
    // per-frame updateMatrixWorld (see FREEZE_STATIC_MATRIX). Compute the world
    // matrix ONCE now — updateWorldMatrix(true,…) walks ancestors first, so this
    // is correct regardless of whether the render loop has updated worldRoot yet
    // this frame — then stop three from re-composing the subtree each frame.
    // Cell VISIBILITY still toggles freely (that never touches the matrix);
    // particles live in staticsGroup, and the animated props join later.
    if (FREEZE_STATIC_MATRIX) {
      container.updateWorldMatrix(true, true);
      _freezeCellSubtree(container);
    }
  }

  // ---- `?interiorWallsFirst` stage 2: the statics join the live walls ----
  // The walls are attached and registered; the landblock is NOT built yet
  // (no `envCellLoadedLbs`, still in `envCellBuildInFlight`, no result).
  if (wallsFirst) {
    const ownWalls = new Set(newCells.map(({ container }) => container));
    // This build holds the current generation token, so the landblock was not
    // built when it started (a built one short-circuits to unpark) and any
    // cells of it still in a park stash are an older build's walls-only
    // containers (park cancelled that build). Drop them NOW: an unpark after
    // this attach would re-register them over these walls, and the older
    // build's cancel would then delete those registry entries — these walls
    // orphaned in cellsGroup and the landblock built with its cells
    // unregistered (an unpark BEFORE this attach is the `replaced` case above).
    _interiorWallsFirstStats.staleStashDropped +=
      _dropCellsFromParkStash(scene3d, lbKey, (c) => !ownWalls.has(c));
    const lbHex = `0x${lbKey.toString(16).padStart(8, "0")}`;
    const wallsMs = Math.round(_earlyBakeNowMs() - buildT0);
    _interiorWallsFirstStats.builds += 1;
    _interiorWallsFirstStats.wallsAttached += newCells.length;
    _interiorWallsFirstStats.lastWallsMs = wallsMs;
    // eslint-disable-next-line no-console
    console.log(
      `[interiorWallsFirst] envcells ${lbHex}: ${newCells.length} cells attached after ${wallsMs} ms ` +
        `— ${staticIds.length} static models still to come`
    );
    // Take THIS build's walls back out of everywhere they can be — the scene,
    // the registry (only entries still pointing at them: a newer build's stay)
    // and a park stash — and dispose every geometry this build made. Pools:
    // a newer build released (and may have re-fed) this LB at its Step D.
    const dropOwnWalls = () => {
      for (const { container, cellId } of newCells) {
        if (scene3d.cellContainers3d.get(cellId) === container) scene3d.cellContainers3d.delete(cellId);
        if (container.parent) container.parent.remove(container);
      }
      _interiorWallsFirstStats.stashDropped +=
        _dropCellsFromParkStash(scene3d, lbKey, (c) => ownWalls.has(c));
      for (const g of lbDisposableGeometries) {
        try { if (g && typeof g.dispose === "function") g.dispose(); } catch (_) {}
      }
      const gen = scene3d.envCellBuildGen.get(lbKey);
      if (gen === undefined || gen === buildGen) releasePooledCellsForLb(lbKey);
    };
    // Evicted / parked / superseded since the walls attached: today's result.
    const cancelled = () => {
      dropOwnWalls();
      _interiorWallsFirstStats.cancelled += 1;
      // eslint-disable-next-line no-console
      console.log(`[interiorWallsFirst] envcells ${lbHex}: evicted or parked before the statics landed — walls removed`);
      return {
        landblockId: lbKey,
        cellCount: 0,
        surfaceCount: allCellSurfaceDids.size,
        staticObjectCount: 0,
        skippedZeroTri,
        skippedNoMesh,
        evictedDuringBuild: true,
        wallsFirst: true,
        disposables: { geometries: [], materials: [], textures: [] },
      };
    };
    try {
      const sc = await stepCSettled;
      _interiorWallsFirstStats.lastStepCMs = Math.round(_earlyBakeNowMs() - buildT0);
      if (!sc.ok) throw sc.e;
      if (scene3d.envCellBuildGen.get(lbKey) !== buildGen) return cancelled();
      // Step D's statics half, per cell, into a detached staging group (same
      // identity frame as the container: props are world-frame children).
      const staged = [];
      const shadowNow = !!scene3d.shadowsEnabled || !!scene3d.csmEnabled;
      let _chunkStartStatics = performance.now();
      for (let i = 0; i < newCells.length; i += 1) {
        const { container, cellId } = newCells[i];
        const staging = new THREE.Group();
        staging.userData = { cellId };
        deferredCellStatics[i](staging, shadowNow);
        if (staging.children.length > 0) staged.push({ container, staging });
        if (envcellTimeSlice && (performance.now() - _chunkStartStatics) > ENVCELL_BUILD_BUDGET_MS) {
          await frameWorkW6Yield("cellsBuild", performance.now() - _chunkStartStatics);
          _chunkStartStatics = performance.now();
        }
      }
      _interiorWallsFirstStats.lastStagedMs = Math.round(_earlyBakeNowMs() - buildT0);
      // Prewarm the props before they reach a live (possibly visible) cell.
      if (staged.length > 0 && renderer && camera && typeof renderer.compile === "function") {
        const tempParent = new THREE.Group();
        for (const { staging } of staged) tempParent.add(staging);
        try {
          await guardedCompileAsync(renderer, tempParent, camera, scene3d.scene);
        } catch (e) {
          // eslint-disable-next-line no-console
          console.warn("[envcell-compileAsync] statics failed (they will lazy-compile on first render):", e);
        }
      }
      _interiorWallsFirstStats.lastPrewarmedMs = Math.round(_earlyBakeNowMs() - buildT0);
      if (scene3d.envCellBuildGen.get(lbKey) !== buildGen) return cancelled();
      // Into the live containers, as the attach above would have left them:
      // the container's current layer mask (1, or the `?portalStencil` cell
      // layer) and, under FREEZE_STATIC_MATRIX, a one-shot world matrix from
      // the container's frozen one, then frozen like the walls.
      for (const { container, staging } of staged) {
        const mask = container.layers.mask;
        for (const child of staging.children.slice()) {
          child.traverse((o) => { o.layers.mask = mask; });
          container.add(child);
          if (FREEZE_STATIC_MATRIX) {
            child.updateWorldMatrix(false, true);
            _freezeCellSubtree(child);
          }
        }
      }
    } catch (e) {
      dropOwnWalls();
      _interiorWallsFirstStats.rolledBack += 1;
      throw e;
    }
    const staticsMs = Math.round(_earlyBakeNowMs() - buildT0);
    _interiorWallsFirstStats.staticsAttached += 1;
    _interiorWallsFirstStats.lastStaticsMs = staticsMs;
    // eslint-disable-next-line no-console
    console.log(
      `[interiorWallsFirst] envcells ${lbHex}: ${staticObjectCount} statics attached after ${staticsMs} ms ` +
        `(+${staticsMs - wallsMs} ms after the walls; Step C settled ${_interiorWallsFirstStats.lastStepCMs} ms, ` +
        `staged ${_interiorWallsFirstStats.lastStagedMs} ms, prewarmed ${_interiorWallsFirstStats.lastPrewarmedMs} ms)`
    );
  }
  // geom-audit: build reached attach — NOW the LB counts as loaded.
  scene3d.envCellLoadedLbs.add(lbKey);
  // R3-5 `?interiorBatch`: the built landblock is offered for batching
  // (single-stage attach and walls-first stage 2 both end here; cancelled or
  // evicted builds never do).
  if (IB_ON) noteInteriorBatchBuilt(scene3d, lbKey, buildGen, newCells);

  // 2026-06-23: light up interior props' default_script particle chains
  // (braziers/torches/fountains) — the indoor twin of the outdoor
  // `attachStaticDefaultScripts`. Fire-and-forget: the cells are already
  // attached, so the chains light up a beat later without blocking the
  // build result. No-op until the wasm exposes `defaultScriptId` on
  // EnvCell statics (the list stays empty); honours `?staticScripts=off`.
  if (scriptedInteriorStatics.length > 0) {
    attachStaticDefaultScriptsWorld(
      scene3d,
      scriptedInteriorStatics,
      wasmExports
    ).catch((e) => {
      // eslint-disable-next-line no-console
      console.warn("[envcell] interior default_script attach failed:", e);
    });
  }

  // Task #9 — interior animated props (banners/flags) via the world-frame
  // animated-scenery builder. Parent each node to ITS cell container (keyed by
  // sourceObjIdx = cellId) so it inherits the cell's enter-to-show visibility
  // gate AND is evicted with the container (the rAF detects the orphaned node).
  // Fire-and-forget; no-op when ?animScenery is off or pre-rebuild.
  if (animatedInteriorStatics.length > 0) {
    const cellContainerById = new Map(newCells.map(({ container, cellId }) => [cellId >>> 0, container]));
    attachAnimatedScenery(scene3d, animatedInteriorStatics, wasmExports, {
      resolveParent: (item) => cellContainerById.get(item.sourceObjIdx >>> 0) || null,
    }).then((r) => {
      // 2026-08-03 (#7 follow-up) — re-freeze what the animated builder could
      // not turn into a live node (over-cap / build failure / pre-rebuild
      // pkg). The peel above SKIPPED these props' frozen meshes, so without
      // this they render nowhere; the interior contract matches statics.js's
      // — a prop is at worst STATIC, never invisible.
      const failed = Array.isArray(r?.failed) ? r.failed : [];
      if (failed.length === 0) return;
      // Residency check: the attach is fire-and-forget, so the LB may have
      // been evicted while it ran — the containers are gone and a
      // re-approach rebuilds from scratch.
      if (scene3d.envCellBuildGen.get(lbKey) !== buildGen) return;
      const shadow = !!scene3d.shadowsEnabled || !!scene3d.csmEnabled;
      let refrozen = 0;
      for (const p of failed) {
        const container = cellContainerById.get(p.sourceObjIdx >>> 0);
        const geom = staticGeomByDid.get(p.objId >>> 0);
        if (!container || !geom) continue;
        const mat = staticMatByDid.get(p.objId >>> 0) || scene3d.materialCache.fallbackMaterial;
        const m = new THREE.Mesh(geom, mat);
        m.name = `cellstatic-${(p.sourceObjIdx >>> 0).toString(16).padStart(8, "0")}-${(p.objId >>> 0).toString(16).padStart(8, "0")}`;
        if (shadow) {
          m.castShadow = Array.isArray(mat)
            ? mat.some((sub) => materialCanCastShadow(sub))
            : materialCanCastShadow(mat);
          m.receiveShadow = true;
        }
        const xform = placementToMatrix4(p);
        xform.decompose(m.position, m.quaternion, m.scale);
        m.userData = {
          cellId: p.sourceObjIdx >>> 0,
          modelId: p.objId >>> 0,
          isCellStatic: true,
        };
        // Match the attach-time container state: layer 1 (cells render
        // layer) and a one-shot world-matrix compose (the container is
        // matrix-frozen, but its own matrixWorld is already correct), then
        // frozen like its neighbours.
        m.layers.set(1);
        container.add(m);
        m.updateWorldMatrix(false, false);
        if (FREEZE_STATIC_MATRIX) _freezeCellSubtree(m);
        if (typeof container.userData?.peeledAnimated === "number") {
          container.userData.peeledAnimated -= 1;
        }
        refrozen += 1;
      }
      if (refrozen > 0) {
        // eslint-disable-next-line no-console
        console.info(`[envcell] re-froze ${refrozen} interior scenery prop(s) the animated builder dropped`);
      }
    }).catch((e) => {
      // eslint-disable-next-line no-console
      console.warn("[envcell] interior animated scenery attach failed:", e);
    });
  }

  return {
    landblockId: lbKey,
    cellCount,
    surfaceCount: allCellSurfaceDids.size,
    staticObjectCount,
    skippedZeroTri,
    skippedNoMesh,
    // Perf C1 telemetry — populated only when `?envcellFusion=1`. Lets
    // the validation pass compute the transparent-bearing-cell rate
    // against real Academy data (briefing's 5% threshold).
    fusedEnabled: envcellFusion,
    fusedCellsWithTransparent: envcellFusion ? fusedCellsWithTransparent : 0,
    fusedCellsOpaqueOnly: envcellFusion ? fusedCellsOpaqueOnly : 0,
    // `?interiorWallsFirst`: present (true) only when the walls went first.
    ...(wallsFirst ? { wallsFirst: true } : null),
    // LRU wave H4 — per-LB owned BufferGeometries (cell surface meshes +
    // optional fused meshes + cell-static fused meshes). All materials and
    // textures stay shared via materialCache, so those arrays are empty.
    disposables: {
      geometries: lbDisposableGeometries,
      materials: [],
      textures: [],
    },
  };

  // geom-audit: the try wraps the whole build (indentation left as-is to
  // keep the diff reviewable); the finally releases the in-flight marker
  // on EVERY exit — success, legit-empty, eviction, or thrown error — so
  // a failed build is retried by the next position-update fire instead
  // of wedging the LB. Gen-guarded: if an evict cleared the marker and a
  // NEWER build re-set it, this stale build must not clear the newer one's.
  } finally {
    // `?interiorEarlyBake`: post nothing after the build; free unclaimed meshes.
    releaseEarlyInteriorBake(earlyBake);
    if (scene3d.envCellBuildGen?.get(lbKey) === buildGen) {
      scene3d.envCellBuildInFlight.delete(lbKey);
    }
  }
}

/**
 * Bug 4 (2026-10-07) — resolve, publish and apply this frame's VIEWER cell
 * (the camera's cell; see scene3d/viewer_cell.js). Walks the head→eye segment
 * in wasm (`resolveViewerCell`), roots the wasm render walks at the result
 * (`setViewerCell`, 0 = the player's own cell) and logs one line per change.
 * Returns the viewer cell (the player's when the flag is off, the export is
 * missing, or the camera is not ready).
 */
let _viewerCellLastLog = "";
const VIEWER_CELL_TRACE_ALL = (() => {
  try {
    return new URLSearchParams(globalThis.location?.search || "").get("diag") === "1";
  } catch (_) { return false; }
})();
/**
 * Film mode (2026-10-13, ?filmMode=on, DEFAULT OFF) — the film camera's OWN
 * viewer cell, or 0. film/runtime/camera_owner.js carries it from the previous
 * eye (`resolveViewerCell(prevEye, eye, 0.3, prevCell)`, seeded from the plan's
 * cell on cuts) and publishes `filmViewer = {cell}` on the scene facade the
 * loop passes here or on `window.liveScene3d` (both are honoured). Never set
 * with the flag off, so this costs a few property reads.
 */
function _filmViewerCell(scene3d) {
  const fv = scene3d.filmViewer ?? globalThis.window?.liveScene3d?.filmViewer;
  const c = fv?.cell;
  return typeof c === "number" && c !== 0 ? c >>> 0 : 0;
}
function updateViewerCell(scene3d, sessionHandle, playerCell, playerIndoor) {
  let viewer = playerCell;
  const canResolve =
    VIEWER_CELL_ON &&
    typeof sessionHandle.resolveViewerCell === "function" &&
    typeof sessionHandle.setViewerCell === "function";
  // Film mode (2026-10-13, ?filmMode=on, DEFAULT OFF): a free film camera
  // brings its own cell — the player-head walk below cannot reach a camera in
  // a room it has no straight line to (the room's cells then vanish). It is
  // rooted (`setViewerCell`) and published below exactly like a walked cell,
  // also under `?viewerCell=off`. Flag off: `filmCell` is always 0.
  const filmCell = _filmViewerCell(scene3d);
  if (filmCell !== 0) {
    viewer = filmCell;
    if (typeof sessionHandle.setViewerCell === "function") {
      try {
        sessionHandle.setViewerCell(viewer !== playerCell ? viewer : 0);
      } catch (_) {}
    }
  } else if (canResolve) {
    const cam = scene3d.cameraSwitcher?.activeCamera ?? scene3d.camera ?? null;
    const pp = playerAcPosition(sessionHandle);
    if (pp && acCameraFrame(cam, scene3d.worldRoot ?? null)) {
      try {
        viewer = sessionHandle.resolveViewerCell(
          pp.x, pp.y, pp.z + VIEWER_PIVOT_Z_M,
          _acCamVec.x, _acCamVec.y, _acCamVec.z,
          VIEWER_SPHERE_RADIUS_M,
          playerCell,
        ) >>> 0;
      } catch (_) {
        viewer = playerCell;
      }
    }
    if (!viewer) viewer = playerCell;
    try {
      sessionHandle.setViewerCell(viewer !== playerCell ? viewer : 0);
    } catch (_) {}
  }
  let seenOutside = false;
  try {
    seenOutside =
      viewer === playerCell
        ? !!sessionHandle.isCurrentCellSeenOutside?.()
        : !!sessionHandle.isCellSeenOutside?.(viewer);
  } catch (_) {}
  publishViewerCell(playerCell, playerIndoor, viewer, seenOutside);
  const viewerIndoor = viewer === playerCell ? !!playerIndoor : isIndoorCellId(viewer);
  scene3d._viewerCell = viewer;
  scene3d._viewerIndoor = viewerIndoor;
  // 2026-10-07 — log meaningful transitions only: outdoors (player AND
  // viewer outdoor) is ONE state, so walking — or the chase camera trailing
  // into the neighbouring 24 m cell — no longer logs every outdoor cell
  // border (~400 lines / 15 min live). Any indoor side still logs per cell
  // pair (the barn-door cases). `?diag=1` restores the every-change trace.
  const key = (VIEWER_CELL_TRACE_ALL || viewerIndoor || playerIndoor)
    ? `${playerCell}|${viewer}`
    : "outdoor";
  if (canResolve && key !== _viewerCellLastLog) {
    _viewerCellLastLog = key;
    try {
      // eslint-disable-next-line no-console
      console.log(
        `[viewerCell] player=0x${(playerCell >>> 0).toString(16)} ` +
        `viewer=0x${(viewer >>> 0).toString(16)} viewerIndoor=${viewerIndoor} ` +
        `playerIndoor=${!!playerIndoor} seenOutside=${seenOutside}`,
      );
    } catch (_) {}
  }
  return viewer;
}

/**
 * Visibility tick — runs per rAF inside the scene3d loop.
 *
 * Reads the wasm-side cell BFS via `sessionHandle`:
 *   - `getCurrentCellId() → u32`
 *   - `getRenderSet(maxDistance) → Uint32Array`
 *   - `isCurrentCellIndoor() → bool`
 *
 * Flips:
 *   - `terrainGroup.visible / buildingsGroup.visible /
 *     staticsGroup.visible = !isIndoor`
 *   - `cellContainer.visible = renderSet.has(cellId)` for every
 *     entry in `cellContainers3d`.
 *
 * Cheap no-op when `sessionHandle` is null/missing or its methods
 * throw — capture-time setups without a live ACE session must still
 * be able to run a render loop.
 */
export function tickCellVisibility3D(scene3d, sessionHandle) {
  // ?indoorLandscapeGate: this tick's drawn-set state, rebuilt below only when
  // the split arms; null (any early return) fails the gate open.
  const lsGate = indoorLandscapeGateEnabled();
  if (lsGate) _lsCellState = null;
  if (!scene3d || !sessionHandle) return;
  if (
    typeof sessionHandle.getCurrentCellId !== "function" ||
    typeof sessionHandle.getRenderSet !== "function" ||
    typeof sessionHandle.isCurrentCellIndoor !== "function"
  ) {
    return;
  }

  // Fix B (2026-07-02) — `?outdoorPview=off` rollback escape for the
  // outdoor portal-clipped interior walk (default ON in the wasm).
  // One-time, typeof-guarded: a stale pkg without the export degrades
  // to its built-in behaviour silently (F18-2 policy).
  if (!scene3d._outdoorPviewFlagSent) {
    scene3d._outdoorPviewFlagSent = true;
    try {
      if (
        typeof sessionHandle.setOutdoorPview === "function" &&
        new URLSearchParams(globalThis.location?.search || "").get("outdoorPview") === "off"
      ) {
        sessionHandle.setOutdoorPview(false);
      }
    } catch (_) {}
  }

  // 2026-07-05 (?stablist) — retail SeenOutside outdoor visibility: admit
  // frustum-visible SeenOutside interior cells to the outdoor render set so a
  // building's static content (furniture/fountains) renders from an outdoor
  // camera, not just the server NPCs. One-time, typeof-guarded (stale pkg
  // degrades silently). Default OFF in the wasm — unclipped, so multi-story
  // satellite cells can float until the portal clip lands.
  if (!scene3d._stablistFlagSent) {
    scene3d._stablistFlagSent = true;
    try {
      if (typeof sessionHandle.setStablistRender === "function") {
        // DEFAULT ON (user-validated 2026-07-05): a building's interior static
        // content renders from an outdoor camera. Off-escape: `?stablist=off`.
        // The wasm setter's own default is false, so JS drives the default here
        // each session (the conservative floating-satellite cull in
        // get_render_set_with_frustum keeps sky-floaters out). Typeof-guarded so
        // a stale pkg without the export degrades to the wasm default (off).
        const on =
          new URLSearchParams(globalThis.location?.search || "").get(
            "stablist",
          ) !== "off";
        sessionHandle.setStablistRender(on);
      }
    } catch (_) {}
  }

  let cellId = 0;
  // Bug 4: the camera's cell. Every RENDER decision below keys off it; the
  // player's `cellId` stays the "is there a pose yet" gate.
  let viewerCell = 0;
  let renderSetArr = null;
  let isIndoor = false;
  // PERF (2026-08-04): the `?indoorDepthSplit` narrowing below needs the SAME
  // portal walk this block already runs, composed from the SAME MVP. Stash it
  // so the armed path reuses it instead of paying a second
  // `getRenderSetWithPView` (a depth-8 portal-clipped BFS) every frame.
  let pviewSetThisTick = null;
  // ?indoorLandscapeGate: the frustum-pruned depth-1 set from the same block.
  let frustumSetThisTick = null;
  try {
    cellId = sessionHandle.getCurrentCellId() >>> 0;
    const playerIndoor = !!sessionHandle.isCurrentCellIndoor();
    // Bug 4 (2026-10-07): render from the VIEWER's cell, as retail does
    // (`SmartBox::RenderNormalMode`, acclient.c:144889). Must run before the
    // walks below, which it re-roots.
    viewerCell = cellId !== 0
      ? updateViewerCell(scene3d, sessionHandle, cellId, playerIndoor)
      : 0;
    isIndoor = cellId !== 0 && viewerCell !== cellId
      ? isIndoorCellId(viewerCell)
      : playerIndoor;
    // F14-6 — stamp the local player's indoor state for the per-frame
    // nameplate LOD tick (nameplate_sprite.js), which flips nameplate /
    // buff-badge depthTest on indoors under ?nameplateOcclusion so dungeon
    // walls occlude overhead names instead of X-raying through.
    scene3d._currentCellIndoor = isIndoor;

    // Phase 4 PView port (2026-05-25): if the wasm exposes the
    // frustum-aware visibility method AND we have a live camera with
    // a valid view+projection, use it. Mirrors WB's
    // `EnvCellManager.GetVisibleCells` (cottage-interior visible from
    // outside via frustum culling on EnvCell AABBs). Fallback to the
    // legacy depth-1 BFS render set when either the helper is absent
    // (older wasm), the camera isn't initialised yet, or the matrix
    // composition throws.
    const camera =
      scene3d.cameraSwitcher?.activeCamera ?? scene3d.camera ?? null;
    const worldRoot = scene3d.worldRoot ?? null;
    const useFrustum =
      typeof sessionHandle.getRenderSetWithFrustum === "function" &&
      camera &&
      camera.projectionMatrix &&
      camera.matrixWorldInverse &&
      worldRoot;
    if (useFrustum) {
      try {
        // Cell AABBs in the wasm spatial scene are stored in AC world
        // coords (Z-up). The camera lives outside `worldRoot` so its
        // view matrix is in THREE world coords (Y-up). To frustum-cull
        // AABBs in AC space, fold `worldRoot.matrixWorld` (the
        // -π/2 X-rotation that maps AC→THREE per adapter.js:1155) into
        // the MVP. Then the frustum extracted from that matrix is
        // already in AC space; AABBs test directly.
        //
        // Composition: mvp = projection · matrixWorldInverse · worldRoot.matrixWorld
        // Three.js's Matrix4.multiplyMatrices(a, b) computes a·b.
        const mvp = _mvpScratch ?? (_mvpScratch = new Float32Array(16));
        const m = _mvpMatrixScratch ?? (_mvpMatrixScratch = new THREE.Matrix4());
        m.multiplyMatrices(glClipProjection(camera, _glClipProj), camera.matrixWorldInverse);
        m.multiply(worldRoot.matrixWorld);
        for (let i = 0; i < 16; i++) mvp[i] = m.elements[i];
        // Phase 5 PView port (2026-05-25): when the wasm exposes the
        // screen-space portal-polygon walk, UNION it with the Phase 4
        // AABB-frustum cull. PView is tighter (precise portal-clip
        // visibility) but has two limitations: (a) LandCell-rooted
        // walks return {current_cell} only because outdoor cells have
        // no portals, and (b) portals with any vertex behind the
        // camera near plane are conservatively skipped. The frustum
        // cull catches both cases — its AABB-vs-frustum is correct
        // from outdoor cameras and isn't sensitive to near-plane
        // geometry. Union = correctness; intersection would be
        // tighter but lose near-portal cells.
        const frustumSet = sessionHandle.getRenderSetWithFrustum(mvp);
        frustumSetThisTick = frustumSet ?? null;
        if (typeof sessionHandle.getRenderSetWithPView === "function") {
          // 2026-05-25 diag(pvs) parametric depth: wasm `getRenderSetWithPView`
          // takes `max_depth: u8`. Walk up to 16 portal hops so grand multi-bay
          // dungeon hubs (e.g. Town Network Outer Rotunda 0x00D7) never clip
          // recessed corridor wings; screen-space portal clipping still prunes
          // off-axis corridors in 1-2 hops.
          const pviewSet = sessionHandle.getRenderSetWithPView(mvp, 16);
          pviewSetThisTick = pviewSet ?? null;
          if (pviewSet && pviewSet.length > 1) {
            // Indoor case: PView returned more than just the seed
            // cell, so the portal walk produced real refined results.
            // Union with frustum to keep near-portal-robust cells.
            const union = new Set();
            for (const v of pviewSet) union.add(v >>> 0);
            for (const v of frustumSet) union.add(v >>> 0);
            renderSetArr = Array.from(union);
          } else {
            // Outdoor case (or PView returned just {current}):
            // PView gives nothing useful, use the frustum cull alone.
            renderSetArr = frustumSet;
          }
        } else {
          renderSetArr = frustumSet;
        }
      } catch (_) {
        renderSetArr = sessionHandle.getRenderSet(1);
      }
    } else {
      renderSetArr = sessionHandle.getRenderSet(1);
    }
  } catch (_) {
    return;
  }

  // Pre-snapshot: cellId === 0 means no current cell yet (player
  // hasn't spawned). Mirror the 2D path's tickCellVisibility — leave
  // visibility alone until the first non-zero cell.
  if (cellId === 0) return;

  // ---- ?indoorDepthSplit arm (2026-08-04) — see the flag block up top ----
  //
  // Decides ONE boolean per frame and publishes it to the atmosphere pipeline,
  // which turns it into retail's `PView::DrawCells` structure (world pass →
  // depth clear → cells pass). When armed we also narrow the cell set to the
  // portal walk — retail's `cell_draw_list` (acclient.c:461450) — because the
  // 2026-05-29 see-through was the frustum/stablist admissions painting through
  // the wiped depth, not the wipe itself.
  //
  // Every step is guarded and every failure path leaves `splitArmed = false`,
  // so a stale `pkg/` (no `terrainHeightAt`), a pre-spawn frame, or a throwing
  // getter all degrade to today's exact behaviour.
  let splitArmed = false;
  let splitReason = INDOOR_DEPTH_SPLIT === "off" ? "flag-off" : (isIndoor ? "" : "not-indoor");
  if (INDOOR_DEPTH_SPLIT !== "off" && isIndoor) {
    if (INDOOR_DEPTH_SPLIT === "on" || INDOOR_DEPTH_SPLIT === "retail") {
      // ROUND 5 — ARM ON "CURRENT CELL IS INDOOR", full stop.
      //
      // Round 4 additionally required the player to be BELOW terrain. That
      // fixed the fully-inside case but left the reported gap: standing at
      // entry level ABOVE a below-ground room, the player is above grade so the
      // gate declined — yet the room below IS visible down its stairwell and
      // still got painted over by terrain.
      //
      // The below-terrain clause was only ever a proxy for "the 2026-05-29
      // see-through cannot recur". That guarantee no longer lives in the ARM
      // gate — it lives in the CONTENT narrowing that rounds 2-3 added: the
      // cells pass is restricted to the portal set (retail `cell_draw_list`)
      // and the re-layering is restricted to the player's own landblock. With
      // those in place, arming on the retail condition (`viewer.objcell_id &
      // 0xFFFF >= 0x100`, acclient.c:144889) is both correct and sufficient,
      // and it closes the entry-level gap because standing in a building's
      // entry IS an EnvCell.
      //
      // `=strict` keeps the round-4 below-terrain-only behaviour as the A/B
      // escape if the see-through ever returns.
      splitArmed = true;
      const sh = heightSamplerFor(sessionHandle);
      const pp = sh ? playerAcPosition(sessionHandle) : null;
      const pBelow = !!(sh && pp && isCameraBelowTerrain(sh, pp.x, pp.y, pp.z, INDOOR_SPLIT_BELOW_TERRAIN_M));
      splitReason = `indoor-cell(playerBelowTerrain=${pBelow})`;
    } else {
      // DEFECT 1 (round 4): arm if EITHER the player OR the camera is below
      // grade. Round 3 tested the camera alone, which in third person trails
      // ABOVE the surface while the player stands in a sunken shop — the
      // reported "no difference". The player test is the primary one (it is
      // what "am I in a below-grade room" actually means); the camera test is
      // kept so a first-person / clipped-into-the-hill camera still arms.
      const cam = scene3d.cameraSwitcher?.activeCamera ?? scene3d.camera ?? null;
      const wr = scene3d.worldRoot ?? null;
      const sampleHeight = heightSamplerFor(sessionHandle);
      if (sampleHeight) {
        const pp = playerAcPosition(sessionHandle);
        if (pp && isCameraBelowTerrain(sampleHeight, pp.x, pp.y, pp.z, INDOOR_SPLIT_BELOW_TERRAIN_M)) {
          splitArmed = true;
          splitReason = "player-below-terrain";
        } else if (
          acCameraFrame(cam, wr) &&
          isCameraBelowTerrain(sampleHeight, _acCamVec.x, _acCamVec.y, _acCamVec.z, INDOOR_SPLIT_BELOW_TERRAIN_M)
        ) {
          splitArmed = true;
          splitReason = "camera-below-terrain";
        } else {
          // Capture WHY we declined, so the one console line below is
          // actionable instead of just "not armed".
          const h = pp ? sampleHeight(pp.x, pp.y) : null;
          splitReason =
            !pp ? "no-player-pose"
            : h == null || !Number.isFinite(h) ? "terrain-height-unknown"
            : `above-terrain(playerZ=${pp.z.toFixed(1)} terrainZ=${Number(h).toFixed(1)})`;
        }
      } else {
        splitReason = "no-terrainHeightAt-export";
      }
    }
  }
  // One line per TRANSITION (never per frame) so the user can simply paste
  // their console back. Covers both the armed and the declined case — a
  // silent "nothing happened" is what cost us rounds 1-3.
  // Module-level (not on scene3d) so a scene rebuild cannot silently reset it
  // and swallow the first transition. Also mirrored to `window.__indoorDepthSplit`
  // so the state can be READ on demand instead of waiting for a transition —
  // one more way for the diagnostic to survive a filtered console.
  if (INDOOR_DEPTH_SPLIT !== "off") {
    try {
      globalThis.__indoorDepthSplit = {
        build: INDOOR_SPLIT_BUILD,
        mode: INDOOR_DEPTH_SPLIT,
        armed: splitArmed,
        reason: splitReason,
        indoor: isIndoor,
        cell: `0x${(cellId >>> 0).toString(16)}`,
        viewerCell: `0x${(viewerCell >>> 0).toString(16)}`,
        relayered: scene3d._splitRelayered === true,
        relayerDiag: scene3d._splitRelayerDiag ?? null,
        path: scene3d.skyDome?._indoorSplitPath ?? null,
      };
    } catch (_) {}
  }
  if (INDOOR_DEPTH_SPLIT !== "off" && _indoorSplitLastLog !== `${splitArmed}|${splitReason}`) {
    _indoorSplitLastLog = `${splitArmed}|${splitReason}`;
    try {
      // eslint-disable-next-line no-console
      console.log(
        `[indoorDepthSplit] ${splitArmed ? "ARMED" : "disarmed"} (${splitReason}) ` +
        `mode=${INDOOR_DEPTH_SPLIT} indoor=${isIndoor} cell=0x${(cellId >>> 0).toString(16)} ` +
        `viewer=0x${(viewerCell >>> 0).toString(16)}`,
      );
    } catch (_) {}
  }
  if (splitArmed) {
    // Retail `cell_draw_list`: the portal-clipped BFS from the viewer's own
    // cell (`PView::ConstructView`, acclient.c:462423), UNIONed with the cheap
    // depth-1 snapshot BFS so a cell whose portal has a vertex behind the near
    // plane (which `getRenderSetWithPView` conservatively skips) isn't lost.
    // NOT the frustum set — that is what painted downhill cottages through
    // terrain in 2026-05-29.
    try {
      const portalSet = new Set();
      // ?indoorLandscapeGate: whichever walk feeds the union below.
      let splitWalk = pviewSetThisTick;
      // Bug 4: the depth-1 set of the VIEWER cell (the walk root).
      const bfs = typeof sessionHandle.getViewerRenderSet === "function"
        ? sessionHandle.getViewerRenderSet()
        : sessionHandle.getRenderSet(1);
      if (bfs) for (const v of bfs) portalSet.add(v >>> 0);
      // PERF: reuse the walk the visibility block above already ran off the
      // IDENTICAL MVP (projection · matrixWorldInverse · worldRoot.matrixWorld)
      // — same camera, same frame, same result. Only fall back to a fresh call
      // when that block did not run (no frustum export / camera not wired /
      // it threw), which is exactly the pre-2026-08-04 behaviour.
      if (pviewSetThisTick) {
        for (const v of pviewSetThisTick) portalSet.add(v >>> 0);
      } else if (typeof sessionHandle.getRenderSetWithPView === "function") {
        const cam = scene3d.cameraSwitcher?.activeCamera ?? scene3d.camera ?? null;
        const wr = scene3d.worldRoot ?? null;
        if (cam?.projectionMatrix && cam.matrixWorldInverse && wr) {
          const mvp = _mvpScratch ?? (_mvpScratch = new Float32Array(16));
          const m = _mvpMatrixScratch ?? (_mvpMatrixScratch = new THREE.Matrix4());
          m.multiplyMatrices(glClipProjection(cam, _glClipProj), cam.matrixWorldInverse);
          m.multiply(wr.matrixWorld);
          for (let i = 0; i < 16; i++) mvp[i] = m.elements[i];
          const pv = sessionHandle.getRenderSetWithPView(mvp, 16);
          if (pv) for (const v of pv) portalSet.add(v >>> 0);
          splitWalk = pv ?? null;
        }
      }
      portalSet.add((viewerCell || cellId) >>> 0); // never lose the "where am I" anchor
      if (portalSet.size) renderSetArr = Array.from(portalSet);
      else splitArmed = false; // nothing to draw → don't wipe depth for nothing
      // ?indoorLandscapeGate (cells-portals-2): residency + BFS-only doorway
      // state of exactly the set the cells pass draws. Pooled cell surfaces
      // check `PoolRegistry.hasCell(id)`; ?cellBugParity (every EnvCell drawn)
      // is not modelled → unknown.
      // Own try: the gate is default-on, and a throw here must fail the GATE
      // open (null state → the world is drawn), never disarm the split.
      if (lsGate && splitArmed) {
        try {
          _lsCellState = CELL_BUG_PARITY
            ? null
            : indoorLandscapeCellState(
              scene3d.cellContainers3d,
              portalSet,
              bfs,
              splitWalk,
              frustumSetThisTick,
              viewerCell || cellId,
              envCellPoolsActive() ? (scene3d.poolRegistry || getPoolRegistry()) : null,
            );
        } catch (_) {
          _lsCellState = null;
        }
      }
    } catch (_) {
      splitArmed = false;
    }
  }
  // Apply / undo the buildings+statics re-layering that makes the armed split
  // mean "terrain" vs "everything else" (see SPLIT_RELAYER_GROUPS above).
  // Idempotent and transition-driven: a steady armed frame with no streaming
  // does ZERO traverses.
  const wasRelayered = scene3d._splitRelayered === true;
  // Bug 4: hoist the landblock the CAMERA is in (the room being drawn).
  const splitLbKey = ((viewerCell || cellId) & 0xffff0000) >>> 0;
  if (splitArmed) {
    const sig = _splitGroupSignature(scene3d);
    scene3d._splitRelayerTick = ((scene3d._splitRelayerTick | 0) + 1) | 0;
    const backstopDue =
      scene3d._splitRelayerTick % SPLIT_RELAYER_BACKSTOP_TICKS === 0;
    const lbChanged = scene3d._splitRelayerLb !== splitLbKey;
    if (lbChanged && wasRelayered) {
      // Walked/teleported to a new LB while armed — put the OLD landblock back
      // before hoisting the new one, or its buildings stay stranded on layer 1.
      _stampSplitLayers(scene3d, RENDER_LAYER_WORLD, scene3d._splitRelayerLb >>> 0, true);
    }
    if (!wasRelayered || lbChanged || sig !== scene3d._splitRelayerSig || backstopDue) {
      // `force` only on the transitions and the periodic backstop; the
      // signature-driven re-entries (one per streaming add, i.e. most frames
      // while a town settles) ride the per-node `__splitLayer` tag and touch
      // only geometry that actually arrived.
      _stampSplitLayers(
        scene3d,
        RENDER_LAYER_INDOOR,
        splitLbKey,
        backstopDue || lbChanged || !wasRelayered,
      );
      scene3d._splitRelayerSig = sig;
      scene3d._splitRelayerLb = splitLbKey;
      scene3d._splitRelayered = true;
    }
  } else if (wasRelayered) {
    _stampSplitLayers(scene3d, RENDER_LAYER_WORLD, scene3d._splitRelayerLb >>> 0, true);
    scene3d._splitRelayered = false;
    scene3d._splitRelayerSig = -1;
    scene3d._splitRelayerLb = 0;
  }
  // DEFECT 3 is no longer handled here. The per-tick staticsGroup sweep that
  // used to live at this point is RETIRED (2026-08-04): interior particles now
  // get the INDOOR layer at EMISSION time, from the one call site that knows
  // the emitter is interior-anchored — statics.js `_runStaticParticleChain`
  // derives `renderLayer` from the anchor's `isCellStaticScriptAnchor` and
  // passes it in `addEmitter(req)`, which stamps each slot mesh in the
  // manager's meshFactory and keys instanced buckets by (gfxobj, layer).
  // That is scoped to interior emitters, so outdoor torches/swamp mist keep
  // layer 0 and correctly do NOT bleed through a punched doorway — the
  // over-hoisting exposure that kept the sweep default-OFF. `?indoorParticleLayer=off`
  // still disables the whole mechanism (read in statics.js).
  scene3d._indoorSplitArmed = splitArmed;
  try {
    scene3d.atmospherePipeline?.setIndoorSplitArmed?.(splitArmed);
  } catch (_) {}

  // Phase 5 PView render-order fix (2026-05-25, WB.GameScene.cs:1610):
  // terrain + outdoor buildings + outdoor statics stay VISIBLE when
  // indoor. Previously this code hid them; that broke retail behaviour
  // through cottage doorways (the doorway-shaped portal opening would
  // show the clear color instead of the landscape outside) and was an
  // incomplete substitute for the proper depth-clear-between-passes
  // pattern WB uses.
  //
  // The atmosphere pipeline's `preFrameSkySync` now reads the SAME
  // indoor flag (via skyDome._lastIsIndoor) and:
  //   1. Renders terrain/buildings/statics on layer 0 first.
  //   2. Clears the depth buffer (color stays).
  //   3. Renders EnvCells + entities on layer 1 with fresh depth.
  // Cottage floors win the second pass; terrain shows through portals
  // because the color buffer still holds the landscape paint.
  //
  // We explicitly force visible=true here so any prior frame's hidden
  // state (from before this fix or from a transitional flip) is cleared.
  // Cost is one comparison per group per tick — negligible.
  //
  // Step 1b (2026-07-08) — sealed-dungeon exception. The Phase 5 keep-
  // visible rule exists for the cottage-DOORWAY case: an opening through
  // which the landscape is seen. A fully-enclosed hub dungeon (Town
  // Network et al.) has no opening, so keeping terrain/buildings/statics
  // visible draws its ocean + 416 m mountain-wall skirt every frame for
  // nothing (retail's PVS from a sealed cell is interior-only — proven:
  // pvs-visibility-snapshot 0x00070143 = 205 interior / 0 surface cells).
  // Hide the outdoor groups when indoor AND the dungeon has no outdoor-
  // facing portal. Re-checked per frame while indoor: the wasm side is a
  // ~140-entry integer scan, far cheaper than a single terrain draw call,
  // and it returns "keep visible" until the cell set loads (no entry-time
  // flicker at a mouthed dungeon). `?sealedCull=off` disables. When the
  // export is missing (stale pkg) the typeof guard leaves terrain visible.
  let wantOutdoorVisible = true;
  if (
    SEALED_CULL_ENABLED &&
    isIndoor &&
    typeof sessionHandle.currentDungeonHasOutdoorPortal === "function"
  ) {
    try {
      wantOutdoorVisible = !!sessionHandle.currentDungeonHasOutdoorPortal();
    } catch (_) {
      wantOutdoorVisible = true;
    }
  }
  if (scene3d.terrainGroup && scene3d.terrainGroup.visible !== wantOutdoorVisible) {
    scene3d.terrainGroup.visible = wantOutdoorVisible;
  }
  if (scene3d.buildingsGroup && scene3d.buildingsGroup.visible !== wantOutdoorVisible) {
    scene3d.buildingsGroup.visible = wantOutdoorVisible;
  }
  if (scene3d.staticsGroup && scene3d.staticsGroup.visible !== wantOutdoorVisible) {
    scene3d.staticsGroup.visible = wantOutdoorVisible;
  }

  // Step 1c (2026-07-08) — sealed-dungeon RESIDENCY reclaim. Hiding the
  // outdoor groups (above) kills the DRAW cost, but the surrounding ocean-
  // skirt + mountain-wall terrain/statics stay BAKED and are walked every
  // frame (a sealed hub kept ~127 LBs / millions of resident tris → the main
  // thread pegged, the "still very bad in Town Network" report). Publish the
  // sealed state so the two residency systems reclaim it: `tickPvsLoadExpansion`
  // drops its prefetch skirt to radius 0 (nothing outdoor re-bakes) and the
  // LRU eviction tick (index.js) purges every resident LB except the dungeon's
  // own. `_sealedEvictLbKey` is the dungeon's LB key when the reclaim should
  // run (0 = don't). Gated by ?sealedEvict (default on); requires the
  // ?sealedCull detection (`wantOutdoorVisible === false` ⇒ sealed).
  const sealed = SEALED_CULL_ENABLED && isIndoor && !wantOutdoorVisible;
  scene3d._sealedEvictLbKey =
    sealed && SEALED_EVICT_ENABLED ? (cellId & 0xffff0000) >>> 0 : 0;

  // Per-cell: build a Set out of the renderSet array for O(1) lookups.
  const visibleSet = new Set();
  if (renderSetArr) {
    for (const v of renderSetArr) visibleSet.add(v >>> 0);
  }
  const registry = scene3d.cellContainers3d;
  if (!(registry instanceof Map)) return;

  // ?interiorApertureCull (perf 2026-10-17, interior_aperture_cull.js) —
  // outdoors, a room stays in the set only if its screen rect touches a
  // front-facing, on-screen door/window aperture (retail reaches interiors
  // from outside only through building portals). 141 interior draws were in
  // view at LB 0xE632. Same arming as the cell proxies: never indoors /
  // split-armed / under ?cellBugParity. A throw steps aside for the frame.
  if (!isIndoor && !splitArmed && !CELL_BUG_PARITY && visibleSet.size > 0 && interiorApertureCullActive()) {
    try {
      _gateInteriorsByAperture(scene3d, sessionHandle, visibleSet, registry, cellId >>> 0, viewerCell >>> 0);
    } catch (_) {
      interiorApertureCullStats().skipped = "threw";
    }
  }

  // ?occlusionCull (perf 2026-10-06, occlusion_cull.js) — outdoors, drop the
  // interior cells whose (shrunk) bounds put no sample on screen last frame:
  // the walls hide them. Through a doorway/window, or over an open courtyard
  // wall, the box shows and the cell stays. The current cell is never a
  // candidate. In a sealed dungeon the portal walk owns the rooms. Rigs may
  // still be behind walls in those rooms. Test them in the cells pass with
  // the walls, only once the landscape pass is reliably empty.
  const occ = getOcclusionCuller(scene3d, THREE);
  if (occ) {
    const occCam = scene3d.cameraSwitcher?.activeCamera ?? scene3d.camera ?? null;
    // The seal runs later this tick. Require both its last verdict and this
    // tick's residency, then recheck the final verdict in entities.js.
    const indoorRigs = sealed && splitArmed && !CELL_BUG_PARITY &&
      scene3d._indoorLandscapeGate?.skip === true &&
      _lsCellState?.allResident === true && _lsCellState.bfsOutdoor === false;
    occ.beginFrame(occCam, (!isIndoor && !splitArmed) || indoorRigs,
      indoorRigs ? RENDER_LAYER_INDOOR : RENDER_LAYER_WORLD);
    if (occ.armed && !indoorRigs && !CELL_BUG_PARITY) {
      for (const cid of visibleSet) {
        if (cid === (cellId >>> 0)) continue;
        const container = registry.get(cid);
        if (!container || !container.userData?.isEnvCell) continue;
        const b = _occCellBox(container);
        if (!b) continue;
        if (!occ.want(cid, b[0], b[1], b[2], b[3], b[4], b[5])) visibleSet.delete(cid);
      }
    }
  }
  // 2026-05-28 perf: instead of iterating the whole registry (typically
  // 600+ entries with only ~10 actually visible), diff against the prior
  // frame's visible set. Cell becomes visible → set true; cell drops out
  // → set false; unchanged cells are skipped entirely. Steady-state diff
  // is 0-3 cells per tick, so the inner loop usually does no work at all.
  // Falls back to full-registry scan under CELL_BUG_PARITY because that
  // mode wants every EnvCell visible regardless of the diff.
  // ST9 (ENVCELL-POOL-SWAP) — the POOLED half of per-cell visibility. Applied
  // from this same tick, on this same set, immediately alongside the container
  // flips below, so a cell whose surfaces are split between a pool and its
  // container can never have the two halves disagree. Inert (and allocation-
  // free) unless the pooled world is armed. The pooled form is a DELTA, like
  // the container form: an unchanged render set performs zero pool mutations,
  // which is the parked-frame CI gate.
  if (envCellPoolsActive()) {
    try {
      if (CELL_BUG_PARITY) poolCellsSetAllVisible();
      else poolCellVisibilityTick(visibleSet);
    } catch (_) { /* fail-soft: the container half still runs */ }
  }
  // ?interiorShadowCull (perf 2026-10-17, interior_shadow_cull.js) — outdoors,
  // the interior rooms in view stop casting sun shadows (the shell already
  // shadows them; 54 shadow draws a frame at LB 0xE632). Synced lazily on the
  // containers drawn this frame — a hidden container casts nothing anyway —
  // and one forced raster when a drawn caster actually changed.
  const castOn = interiorCastWanted(isIndoor);
  let castChanged = false;
  if (CELL_BUG_PARITY) {
    for (const [thisCellId, container] of registry) {
      const want = container?.userData?.isEnvCell
        ? true
        : visibleSet.has(thisCellId >>> 0);
      if (container.visible !== want) {
        container.visible = want;
      }
      if (IB_ON) ibNoteVisible(container, want);
      if (want && syncCellShadowCast(container, castOn)) castChanged = true;
    }
  } else {
    const lastVisible = scene3d._lastCellVisibleSet ?? (scene3d._lastCellVisibleSet = new Set());
    // Visible this frame: ensure container.visible=true. Always check
    // (not just newly-visible) so an LRU-evicted-and-re-baked cell
    // converges — re-bake assigns a fresh container with visible=false
    // even though the cellId may already be in lastVisible. Cost is
    // bounded by visibleSet.size (~11 typically).
    for (const cellId of visibleSet) {
      const container = registry.get(cellId);
      if (!container) continue;
      if (container.visible !== true) {
        container.visible = true;
      }
      if (IB_ON) ibNoteVisible(container, true);
      if (syncCellShadowCast(container, castOn)) castChanged = true;
    }
    // Newly-hidden cells: iterate prior frame's set and flip out anything
    // no longer visible. Typical diff is 0-3 entries.
    for (const cellId of lastVisible) {
      if (visibleSet.has(cellId)) continue;
      const container = registry.get(cellId);
      if (container && container.visible !== false) {
        container.visible = false;
      }
      if (IB_ON && container) ibNoteVisible(container, false);
    }
    // Roll the snapshot forward. Replace contents in place so the Set
    // object is stable across frames (avoids per-frame allocation).
    globalThis.__hbRustWorld?.cellPvs(scene3d, visibleSet, lastVisible); // ?rustWorld: the PVS delta
    lastVisible.clear();
    for (const cellId of visibleSet) lastVisible.add(cellId);
  }
  // RENDER-5: pass scene3d so the managed lights' own shadow.autoUpdate
  // gate (lighting.js mover scope) re-rasters too.
  if (castChanged) requestShadowRaster(scene3d.renderer, scene3d);
  // R3-5 `?interiorBatch`: cast rows, drift, plan / build / activate, one bits upload.
  if (IB_ON) syncInteriorBatches(scene3d, isIndoor, castOn);
  if (CELL_STATIC_GROUPS && (sealed || scene3d._cellStaticGroups)) {
    syncCellStaticGroups(scene3d, viewerCell, visibleSet, sealed && !CELL_BUG_PARITY && !scene3d._portalStencilPass);
  }

  // Wave-3 diag hook: post-flip notify so diag.pvs can detect transitions
  // against the just-applied visibility state. Reuses `cellId` resolved
  // above — no extra wasm call. Optional-chained throughout; never throws.
  try { window.__diag?.pvs?.onCellTick?.(cellId); } catch (_) { /* swallow */ }
}

// ?occlusionCull proxy bounds for an interior cell container, in the MAIN
// scene's frame, shrunk by CELL_SHRINK_M per side (so a drawn cell's own walls
// can never occlude its proxy). Containers are static; the box is cached and
// rebuilt only when the container gains/loses children (statics streaming in).
const _occBox3 = new THREE.Box3();
function _occCellBox(container) {
  const n = container.children.length;
  let c = container.userData.__occBox;
  if (c && c.n === n) return c.b;
  _occBox3.makeEmpty();
  try { _occBox3.setFromObject(container); } catch (_) { return null; }
  if (_occBox3.isEmpty()) return null;
  const mn = _occBox3.min, mx = _occBox3.max;
  const raw = [mn.x, mn.y, mn.z, mx.x, mx.y, mx.z];
  const b = raw.slice();
  for (let k = 0; k < 3; k++) {
    if (b[k + 3] - b[k] > 3 * CELL_SHRINK_M) { b[k] += CELL_SHRINK_M; b[k + 3] -= CELL_SHRINK_M; }
  }
  container.userData.__occBox = { n, b, raw };
  return b;
}
// The same bounds UNSHRUNK (?interiorApertureCull wants the room's full extent:
// its door frames sit on the box edge). Shares the cache above.
function _cellRawBox(container) {
  return _occCellBox(container) ? container.userData.__occBox.raw : null;
}

// ?interiorApertureCull (perf 2026-10-17, interior_aperture_cull.js) — outdoors,
// drop each interior cell whose screen rect touches no front-facing on-screen
// door/window aperture (retail draws interiors from outside only through
// PView::DrawPortal → ConstructView, acclient.c:462565/462507). Runs before the
// occlusion culler, so the rooms it drops never cost a query either.
const _apVp = new THREE.Matrix4();
const _apMvp = new THREE.Matrix4();
const _apMvpArr = new Float32Array(16);
const _apCam = new THREE.Vector3();
const _apRects = [];
const _apCands = [];
function _gateInteriorsByAperture(scene3d, sessionHandle, visibleSet, registry, keepA, keepB) {
  const st = interiorApertureCullStats();
  st.candidates = 0;
  st.culled = 0;
  // Interior rooms in this frame's set (the outdoor LandCells are not in the
  // registry). None → no wasm call at all.
  _apCands.length = 0;
  for (const cid of visibleSet) {
    if (cid === keepA || cid === keepB) continue;
    const container = registry.get(cid);
    if (container && container.userData?.isEnvCell) _apCands.push(cid, container);
  }
  if (_apCands.length === 0) {
    st.skipped = "no-interiors";
    return;
  }
  try {
    _apertureGateCandidates(scene3d, sessionHandle, visibleSet, st);
  } finally {
    _apCands.length = 0; // hold no containers between frames
  }
}
function _apertureGateCandidates(scene3d, sessionHandle, visibleSet, st) {
  const camera = scene3d.cameraSwitcher?.activeCamera ?? scene3d.camera ?? null;
  const worldRoot = scene3d.worldRoot ?? null;
  if (!camera?.projectionMatrix || !camera.matrixWorldInverse || !worldRoot) {
    st.skipped = "no-camera";
    return;
  }
  const hasV3 = typeof sessionHandle.getVisiblePortalAperturesWithSidedness === "function";
  if (!hasV3 && typeof sessionHandle.getVisiblePortalApertures !== "function") {
    st.skipped = "stale-pkg-no-aperture-export";
    return;
  }
  const nearPlane = acCameraFrame(camera, worldRoot) ? makeNearPlane(_acCamVec, _acFwdVec) : null;
  if (!nearPlane) {
    st.skipped = "no-near-plane";
    return;
  }
  // Same composition as the visibility walk above: projection · view for the
  // main-scene cell boxes, · worldRoot for the AC-space aperture polygons.
  _apVp.multiplyMatrices(glClipProjection(camera, _glClipProj), camera.matrixWorldInverse);
  _apMvp.multiplyMatrices(_apVp, worldRoot.matrixWorld);
  for (let i = 0; i < 16; i++) _apMvpArr[i] = _apMvp.elements[i];
  const flat = hasV3
    ? sessionHandle.getVisiblePortalAperturesWithSidedness(_apMvpArr, 0)
    : sessionHandle.getVisiblePortalApertures(_apMvpArr, 0);
  const ap = apertureViewRects(flat, _apMvpArr, {
    nearPlane,
    camAc: _acCamVec,
    withCellCenter: hasV3,
    withPortalSide: hasV3,
    sidedness: interiorApertureCullMode() === "on",
    out: _apRects,
  });
  st.frames += 1;
  st.skipped = "";
  st.offered = ap.offered;
  st.inView = ap.inView;
  st.away = ap.away;
  st.behind = ap.behind;
  st.offscreen = ap.offscreen;
  if (ap.full) {
    st.straddle += 1;
    return;
  }
  camera.getWorldPosition(_apCam);
  const vp = _apVp.elements;
  for (let i = 0; i < _apCands.length; i += 2) {
    const b = _cellRawBox(_apCands[i + 1]);
    if (!b) continue; // unmeasurable → keep
    st.candidates += 1;
    if (cellSeenThroughApertures(b, vp, _apCam, ap.rects)) continue;
    visibleSet.delete(_apCands[i]);
    st.culled += 1;
  }
  st.culledTotal += st.culled;
}

// Portal-stencil feed (2026-07-05, ?portalStencil). Runs each frame AFTER
// tickCellVisibility3D: when OUTDOORS, hands the PortalStencilPass (a) the
// wasm-computed door/window aperture polygons for the current view and (b) the
// portal-visible interior cell containers to draw through them. The pass is
// null when the flag is off → this whole function no-ops. Milestone 1: outdoor
// only (indoor cells render normally in the world pass). See portal_stencil.js
// + docs/RETAIL-PORTAL-RENDERER-AND-CELL-TERRAIN-WATER-RELATIONSHIPS.md.
const _psMvp = new THREE.Matrix4();
const _psMvpArr = new Float32Array(16);
/**
 * Terrain line-of-sight memo for `tickPortalPunch`'s `clipAperturesForPunch`
 * call (see `makeLosCache` in portal_clip.js). Module-scoped: there is exactly
 * one punch pass per client, and the cache keys are AC world coordinates, so a
 * scene rebuild cannot make an entry mean something different.
 */
const _punchLosCache = makeLosCache();

// Near-plane aperture cull (2026-07-06). `getVisiblePortalApertures` emits RAW
// world-space aperture polygons with no near-plane clip and no sidedness check
// (unlike retail's `ConstructView` sidedness + `DrawPortalPolyInternal`
// `polyClipFinish`, and unlike our own near-plane-clipped `getRenderSetWithPView`).
// When the camera is close to / past a doorway some aperture vertices fall behind
// the near plane; the punch pass (`depthFunc=Always`, `frustumCulled=false`) then
// rasterizes the near-plane-straddling polygon over a HUGE screen area → near
// terrain/statics get FAR-punched and the cells pass overdraws them → geometry
// DISAPPEARS as you walk up to a building (real GPUs; SwiftShader clipped the
// degenerate poly and hid the bug — verified live: 2/14 apertures behind near at
// 0.4 m). Drop any aperture with a vertex within the near plane so the punch only
// covers well-formed, fully-in-front doorways; distant apertures (the actual
// terrain-over-entrance reveal) are untouched. `clip.w` = view-forward metres.
//
// WIRE SHAPE: v1 ONLY (`[count, (nv, x,y,z ×nv) × count]`). Its caller must
// therefore fetch the v1 export — see the note in `tickPortalStencil`.
const _APERTURE_NEAR_CULL_M = 0.2; // > camera.near (0.1); margin for fp slop
function nearPlaneCullApertures(flat, mvpArr) {
  if (!flat || flat.length < 1) return flat;
  const e = mvpArr;
  let k = 0;
  const count = flat[k++] | 0;
  if (count <= 0) return flat;
  const out = [0];
  let kept = 0;
  for (let a = 0; a < count; a++) {
    const nv = flat[k++] | 0;
    const start = k;
    let minW = Infinity;
    for (let v = 0; v < nv; v++) {
      const x = flat[k], y = flat[k + 1], z = flat[k + 2];
      k += 3;
      const w = e[3] * x + e[7] * y + e[11] * z + e[15];
      if (w < minW) minW = w;
    }
    if (nv >= 3 && minW > _APERTURE_NEAR_CULL_M) {
      out.push(nv);
      for (let i = 0; i < nv * 3; i++) out.push(flat[start + i]);
      kept++;
    }
  }
  out[0] = kept;
  return out;
}
// Move an interior cell container's whole subtree between its home layer
// (RENDER_LAYER_INDOOR=1, drawn by the world pass) and the portal-cell layer
// (RENDER_LAYER_PORTAL_CELL=2, drawn ONLY by the stencil pass, masked).
function _setCellLayer(container, layer) {
  container.traverse((o) => o.layers.set(layer));
}
export function tickPortalStencil(scene3d, sessionHandle) {
  const pass = scene3d?._portalStencilPass;
  if (!pass || !sessionHandle) return;
  if (typeof sessionHandle.getVisiblePortalApertures !== "function") return;

  // Containers currently parked on the portal-cell layer, so we can move them
  // back to layer 1 when they leave the set / the player goes indoors.
  const moved = scene3d._portalMovedCells ?? (scene3d._portalMovedCells = new Set());
  const restoreAll = () => {
    if (moved.size) {
      for (const c of moved) _setCellLayer(c, 1); // RENDER_LAYER_INDOOR
      moved.clear();
    }
  };

  // The pass disabled itself after a render error → behave as if the flag were
  // off: un-park every cell (the world pass draws them again — interiors stay
  // visible via the default path) and stop feeding the pass.
  if (pass._errored) {
    pass.setApertures(null);
    pass.setCells([]);
    restoreAll();
    return;
  }

  let indoor = false;
  try {
    // Bug 4: the camera's cell decides (viewer_cell.js).
    indoor = viewerIndoorOr(sessionHandle.isCurrentCellIndoor?.());
  } catch (_) {}
  const camera = scene3d.cameraSwitcher?.activeCamera ?? scene3d.camera ?? null;
  const worldRoot = scene3d.worldRoot ?? null;
  // (No `pass.mainCamera = camera` here: pmndrs Pass.mainCamera is an empty
  // setter, so it was a no-op. atmosphere_pipeline.js assigns the pass's real
  // `.camera` from the active camera every frame.)

  // Milestone: outdoor only. Indoor (or no camera) → clear + un-park all cells
  // so the world pass draws them normally again.
  if (indoor || !camera?.projectionMatrix || !camera.matrixWorldInverse || !worldRoot) {
    pass.setApertures(null);
    pass.setCells([]);
    restoreAll();
    return;
  }

  try {
    // Same MVP composition tickCellVisibility3D uses: fold worldRoot's AC→three
    // rotation in so the AC-space aperture verts project correctly.
    _psMvp.multiplyMatrices(glClipProjection(camera, _glClipProj), camera.matrixWorldInverse);
    _psMvp.multiply(worldRoot.matrixWorld);
    for (let i = 0; i < 16; i++) _psMvpArr[i] = _psMvp.elements[i];

    // WIRE-SHAPE FIX (2026-08-11, PORTAL-FLAGS-DECODE). Round 5 switched this
    // fetch to the v2 export "so retail's ConstructView sidedness reject is
    // possible" — but this path never ran that reject, and the reader below
    // (`nearPlaneCullApertures`) only ever parsed v1. So since 2026-08-04 the
    // three cell-centre floats have been read as vertex coordinates, every
    // aperture's vertex run has started three floats early, and the last one
    // has run off the end of the buffer. `?portalStencil` is DEFAULT-OFF so
    // no default arm was affected, but the flag's own arm was fed garbage.
    //
    // Fetch v1, which is the shape this path actually consumes. The stencil
    // pass wants bare polygons; when it grows a sidedness gate it should take
    // the v3 export and `clipAperturesForPunch`, as `tickPortalPunch` does.
    const flat = sessionHandle.getVisiblePortalApertures(_psMvpArr, 0);
    pass.setApertures(nearPlaneCullApertures(flat, _psMvpArr));

    // Portal-visible interior cells (idx >= 0x100): PARK each on the portal-cell
    // layer (so the world pass skips it → no terrain-occluded double draw), and
    // un-park any that dropped out of the set this frame.
    const registry = scene3d.cellContainers3d;
    const cells = [];
    const wanted = new Set();
    if (registry instanceof Map) {
      for (const [cid, container] of registry) {
        if (!container?.visible) continue;
        if (((cid >>> 0) & 0x7fff) < 0x100) continue; // interior cells only
        cells.push(container);
        wanted.add(container);
        if (!moved.has(container)) {
          _setCellLayer(container, RENDER_LAYER_PORTAL_CELL);
          moved.add(container);
        }
      }
    }
    if (moved.size > wanted.size) {
      for (const c of moved) {
        if (!wanted.has(c)) {
          _setCellLayer(c, 1); // RENDER_LAYER_INDOOR
          moved.delete(c);
        }
      }
    }
    pass.setCells(cells);
  } catch (_) {
    pass.setApertures(null);
    pass.setCells([]);
    restoreAll();
  }
}

// Portal-punch feed (2026-07-05, ?portalPunch). Runs each frame AFTER
// tickCellVisibility3D: when OUTDOORS, hands the PortalPunchPass the wasm-computed
// door/window aperture polygons for the current view. The pass punches depth to
// FAR inside them so the interior EnvCells (already on layer 1 and set visible by
// tickCellVisibility3D) win depth through the doorway when the atmosphere
// pipeline draws them in the INDOOR_ONLY cells pass. Unlike tickPortalStencil,
// this does NOT re-layer cells — the world/cells split does the masking. The pass
// is null when the flag is off → this whole function no-ops. Milestone: outdoor
// only (indoor cells render normally in the shared world pass).
/**
 * Stamp `_portalPunchDiag` on EVERY early-return path so `undefined` can only
 * ever mean "flag off, or stale bundle" — never "the tick silently bailed".
 * `reason` names the bail so one paste is self-describing.
 */
function _punchDiag(scene3d, reason, extra = null) {
  if (!scene3d || !PORTAL_PUNCH_FLAG_ON) return;
  scene3d._portalPunchDiag = {
    reason,
    offered: 0,
    kept: 0,
    dropped: { boundary: 0, backface: 0, straddle: 0, nearPlane: 0, project: 0, oversize: 0, terrain: 0 },
    rect: null,
    gates: {
      sidedness: PUNCH_SIDEDNESS,
      terrainLos: true,
      losSunkenExempt: PUNCH_LOS_SUNKEN,
      straddle: true,
    },
    ...(extra || {}),
  };
}

// Bug 7: `[punch-los]` rate limit (see tickPortalPunch).
const PUNCH_LOS_LOG_MS = 5000;
let _punchLosLastCount = 0;
let _punchLosLastLogMs = -Infinity;

export function tickPortalPunch(scene3d, sessionHandle) {
  const pass = scene3d?._portalPunchPass;
  if (!pass || !sessionHandle) {
    _punchDiag(scene3d, !sessionHandle ? "no-session" : "no-punch-pass(flag off?)");
    return;
  }
  if (typeof sessionHandle.getVisiblePortalApertures !== "function") {
    _punchDiag(scene3d, "stale-pkg-no-aperture-export");
    return;
  }
  // Pass disabled itself after a render error → stop feeding it; interiors fall
  // back to the default (occluded) world-pass draw and preFrameSkySync stops
  // splitting (its punchActive gate reads pass.hasApertures, cleared below).
  if (pass._errored) {
    pass.setApertures(null);
    _punchDiag(scene3d, "pass-errored");
    return;
  }

  let indoor = false;
  try {
    // Bug 4: the camera's cell decides (viewer_cell.js). Player outside with
    // the camera inside a building used to punch the doorway from inside.
    indoor = viewerIndoorOr(sessionHandle.isCurrentCellIndoor?.());
  } catch (_) {}
  const camera = scene3d.cameraSwitcher?.activeCamera ?? scene3d.camera ?? null;
  const worldRoot = scene3d.worldRoot ?? null;
  // (No `pass.mainCamera = camera`: an empty pmndrs setter, i.e. a no-op. The
  // composer path gets `.camera` from atmosphere_pipeline.js every frame, and
  // the ?punchRetail in-scene path draws with the world pass's camera.)
  // ?punchRetail: the punch mesh is drawn INSIDE the world pass and
  // PortalPunchPass.render never runs, so the union scissor rect (its only
  // reader) is not computed.
  const wantRect = pass.inScene !== true;

  // ?flightLight (residency.js): an aircraft airborne above 40 m sees into no doorway; the per-frame terrain LOS
  // rays over every aperture were ~6 % of the main thread in flight (1070 uncapped profile, Holtburg's interiors
  // still resident after take-off). Same disarm as indoors: interiors draw occluded, the split stops.
  if (flightLightActive()) {
    pass.setApertures(null);
    _punchDiag(scene3d, "airborne(flightLight)");
    return;
  }
  // Outdoor only. Indoor / no camera → clear apertures so the split disarms and
  // the shared world pass draws interiors normally again.
  if (
    indoor ||
    !camera?.projectionMatrix ||
    !camera.matrixWorldInverse ||
    !worldRoot
  ) {
    pass.setApertures(null);
    // Indoors is the EXPECTED bail (the punch is an outdoor mechanism), but it
    // is also the single most likely explanation for "kept is always 0", so it
    // gets named rather than left silent.
    _punchDiag(scene3d, indoor ? "indoor(punch is outdoor-only)" : "no-camera-or-worldroot");
    return;
  }

  try {
    // Same MVP composition tickCellVisibility3D / tickPortalStencil use: fold
    // worldRoot's AC→three rotation in so the AC-space aperture verts project
    // correctly.
    _psMvp.multiplyMatrices(glClipProjection(camera, _glClipProj), camera.matrixWorldInverse);
    _psMvp.multiply(worldRoot.matrixWorld);
    for (let i = 0; i < 16; i++) _psMvpArr[i] = _psMvp.elements[i];
    // Own typeof-guards — these used to read `hasV2` from tickPortalStencil's
    // scope: a cross-function ReferenceError thrown EVERY frame and eaten by
    // the catch below, leaving the punch structurally dead with a frozen diag.
    const hasV3 =
      typeof sessionHandle.getVisiblePortalAperturesWithSidedness === "function";
    const hasV2 =
      typeof sessionHandle.getVisiblePortalAperturesWithCellCenter === "function";

    // WIRE-SHAPE FIX (2026-08-11, PORTAL-FLAGS-DECODE). This fetched v1 and
    // then told `clipAperturesForPunch` to parse v2 (`withCellCenter: hasV2
    // && PUNCH_SIDEDNESS`). With `?punchSidedness=on` the reader consumed
    // three vertex coordinates as a cell centre and walked off the end of the
    // buffer — so the flag's arm was misparsing its own input, on top of the
    // AABB-centre inference being unreliable. Both halves of "the round-5
    // sidedness gate regressed the outdoor punch" are addressed here: the
    // shape now MATCHES the export by construction (one `sidednessSource`
    // decides both), and `=on` uses retail's real flag instead of a guess.
    //
    // `=on` with no v3 export (stale `pkg/`) degrades to "off", NOT to the
    // heuristic: off is the confirmed-good arm and the heuristic is the known
    // regressing one. `sidednessSource` names whichever happened, so a diag
    // paste can never leave it ambiguous.
    const pick = pickSidednessSource(PUNCH_SIDEDNESS_MODE, hasV3, hasV2);
    const sidednessSource = pick.source;
    const flat =
      sidednessSource === "flag"
        ? sessionHandle.getVisiblePortalAperturesWithSidedness(_psMvpArr, 0)
        : sidednessSource === "heuristic"
          ? sessionHandle.getVisiblePortalAperturesWithCellCenter(_psMvpArr, 0)
          : sessionHandle.getVisiblePortalApertures(_psMvpArr, 0);

    // OVER-PUNCH FIX (2026-08-04) — the 2026-07-06 R9-290 blackout.
    //
    // The old feed was `nearPlaneCullApertures`, which DROPS any aperture with
    // a vertex near the near plane and does nothing else. Retail's
    // `DrawPortalPolyInternal` (acclient.c:453882) runs four gates our port had
    // none of, and `clipAperturesForPunch` (scene3d/portal_clip.js) is the port
    // of all four:
    //   · the all-±12 LandCell-wall degenerate reject (:453919-453932);
    //   · `ACRender::polyClipFinish` (:453941) — CLIP against the near plane
    //     (retail `cdstW` ≈ 0.0999999, acclient.c:60530) rather than discard
    //     the whole doorway, plus `if (clip_pts >= 3)` (:453942);
    //   · a screen-area sanity clamp — retail's second polyClipFinish stage
    //     clips to the current portal-view POLYGON, which we cannot reproduce
    //     without a full PView port, so the clamp + the scissor below stand in
    //     for its bounding effect;
    //   · a terrain line-of-sight cull, standing in for
    //     `PView::ConstructView`'s sidedness reject (acclient.c:462513-462543),
    //     which we cannot port verbatim because `getVisiblePortalApertures`
    //     does not carry `portal_side`.
    //
    // Deliberately NOT a depth test against the world pass. Retail's punch is
    // `DEPTHTEST_ALWAYS` (:453953) and it has to be: the bug being fixed is
    // "terrain wrongly wins depth in front of the interior", so depth-testing
    // the aperture against that same buffer would reject exactly the apertures
    // that need punching. The bound is the CLIP, as it is in retail.
    let punchFlat = null;
    let punchRect = null;
    const nearPlane = acCameraFrame(camera, worldRoot)
      ? makeNearPlane(_acCamVec, _acFwdVec)
      : null;
    if (!nearPlane) _punchDiag(scene3d, "no-near-plane(degenerate camera)");
    // LANE-D `?portalPass2` — retail reachability + per-building grouping +
    // back-to-front order + nearer-building occluder, applied to the SAME wire
    // stream before the existing clip. OFF by default: `feedFlat === flat`, no
    // call, no allocation.
    let feedFlat = flat;
    if (PORTAL_PASS2) {
      const p2 = portalPass2Filter(flat, _psMvpArr, {
        camAc: _acCamVec,
        withCellCenter: pick.withCellCenter,
        withPortalSide: pick.withPortalSide,
      });
      feedFlat = p2.flat;
      scene3d._portalPass2Diag = p2.diag;
      _portalPass2Last = p2.diag;
    } else if (scene3d._portalPass2Diag === undefined) {
      scene3d._portalPass2Diag = portalPass2DisarmedDiag();
    }
    if (nearPlane) {
      const res = clipAperturesForPunch(feedFlat, _psMvpArr, {
        nearPlane,
        camAc: _acCamVec,
        sampleHeight: heightSamplerFor(sessionHandle),
        // Straight off the SAME `pick` that chose the export above, so the
        // parse can no longer disagree with the feed.
        withCellCenter: pick.withCellCenter,
        withPortalSide: pick.withPortalSide,
        // PERF (2026-08-04): the terrain-LOS gate is 11 `terrainHeightAt`
        // wasm calls PER SURVIVING APERTURE PER FRAME — in a town that is
        // several hundred boundary crossings every frame, re-deriving an
        // answer that only changes when the camera moves. The memo is owned
        // here (module-scoped, one per client) so `clipAperturesForPunch`
        // stays a pure function for the unit tests.
        losCache: _punchLosCache,
        losSunkenExempt: PUNCH_LOS_SUNKEN,
        wantRect,
      });
      if (res.kept > 0) {
        punchFlat = res.flat;
        punchRect = res.rect;
      }
      // Bug 7 (2026-10-07): confirm in-game that doorways behind hills stop
      // being punched — one line when the count of terrain-hidden apertures
      // changes, at most every PUNCH_LOS_LOG_MS.
      {
        const hidden = res.dropped?.terrain | 0;
        const nowMs = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
        if (hidden !== _punchLosLastCount && nowMs - _punchLosLastLogMs >= PUNCH_LOS_LOG_MS) {
          _punchLosLastCount = hidden;
          _punchLosLastLogMs = nowMs;
          try {
            // eslint-disable-next-line no-console
            console.log(
              `[punch-los] ${hidden} doorway aperture(s) hidden behind terrain not punched ` +
              `(kept ${res.kept})`,
            );
          } catch (_) {}
        }
      }
      // ONE-PASTE DIAGNOSTIC. `kept > 0` with the interior visible is the
      // success condition; if `kept === 0` the `dropped` breakdown names the
      // exact gate responsible, and `gates` says which optional gates were even
      // running, so a single paste is self-describing.
      scene3d._portalPunchDiag = {
        reason: res.kept > 0 ? "ok" : "all-apertures-dropped",
        offered: (feedFlat && feedFlat.length ? feedFlat[0] | 0 : 0),
        pass2: scene3d._portalPass2Diag ?? null,
        kept: res.kept,
        dropped: res.dropped,
        rect: res.rect,
        gates: {
          // ?punchOcclusion (2026-08-14, LANE A) — is the MARK/PUNCH stencil
          // occlusion gate actually armed on the pass this frame? Read off the
          // pass, not off a flag, so "I passed the flag" and "the composer gave
          // me a stencil attachment" can never be confused in a diag paste.
          occlusionGated: pass.occlusionGated === true,
          // ?punchRetail — the punch draws INSIDE the world pass, ordered
          // terrain → punch → shells/statics/cells/entities (no split).
          retailOrder: pass.inScene === true,
          sidedness: sidednessSource !== "off" && sidednessSource !== "unavailable",
          // "flag" = retail portal_side (v3) · "heuristic" = the round-5
          // AABB-centre inference (v2) · "off" = no gate · "unavailable" =
          // the mode was armed but its export is missing (stale pkg/).
          sidednessSource,
          sidednessMode: PUNCH_SIDEDNESS_MODE,
          sidednessExportPresent: hasV3,
          cellCenterExportPresent: hasV2,
          terrainLos: true,
          losSunkenExempt: PUNCH_LOS_SUNKEN,
          straddle: true,
        },
      };
    }
    pass.setApertures(punchFlat, punchRect);
  } catch (e) {
    pass.setApertures(null, null);
    // A swallowed throw here hid a punch-killing ReferenceError for days —
    // name it in the diag so "tick-threw" can never masquerade as "no
    // apertures" again.
    _punchDiag(scene3d, "tick-threw:" + (e?.message ?? e));
  }
}

/**
 * Resolve the seal pass for whichever renderer is driving this frame.
 *
 * PORTAL-P0 leg 3 (2026-08-10). The composer owns a `portalSealPass` slot, but
 * the DIRECT render path (`?wireframe=1`, `?atmosphere=off`, and the ~8-43 s
 * pre-atmosphere-bake window — scene3d/index.js's "Direct render path", reached
 * exactly when `atmospherePipeline` is falsy) had no seal at all: it does
 * world → `clearDepth()` → cells with nothing between the wipe and the cells
 * pass, so retail's step 3 (`DrawPortalPolyInternal(portal, zClear=0)`,
 * acclient.c:461536) simply did not happen and interiors overpainted the
 * world-pass colour seen through every doorway. A SwiftShader bot is exactly
 * the configuration that lands there, so the round-6 seal was invisible to
 * every headless run.
 *
 * The two paths are mutually exclusive by construction (the direct path is the
 * `if (atmospherePipeline) { … return; }` fall-through), so one seal pass is
 * live at a time and the composer's instance always wins when it exists.
 *
 * Minted lazily via `import()` rather than a static import: `PortalPunchPass`
 * pulls in `postprocessing` (a CDN module in the import map), and the direct
 * path's whole point is the configurations that never build the composer — a
 * static import would make every `?wireframe=1` boot fetch it. The first armed
 * frame kicks the import and returns null; the pass is fed from the next frame
 * on. Also gated on the split being armed, so an unarmed session never fetches.
 */
function resolveSealPass(scene3d) {
  const composerPass = scene3d?.atmospherePipeline?.portalSealPass ?? null;
  if (composerPass) return composerPass;
  if (!scene3d || scene3d._indoorSplitArmed !== true) return null;
  if (scene3d._directPortalSealPass) return scene3d._directPortalSealPass;
  if (INDOOR_DEPTH_SPLIT === "off" || scene3d._directPortalSealPending) return null;
  scene3d._directPortalSealPending = true;
  import("./portal_punch.js")
    .then((m) => {
      // `scene`/`camera` ctor args are unused by the pass (it renders its own
      // aperture scene); the direct render path assigns `.camera` per frame
      // from the active camera, exactly as the composer's `render()` does.
      scene3d._directPortalSealPass = new m.PortalPunchPass(null, null, "seal");
    })
    .catch((e) => {
      // eslint-disable-next-line no-console
      console.warn("[portal_seal] direct-path seal pass unavailable:", e);
    });
  return null;
}

/**
 * Portal-SEAL feed (2026-08-04 round 6, `?indoorDepthSplit`). The indoor twin of
 * `tickPortalPunch`: while the split is armed, hands the seal pass the current
 * view's outdoor-facing apertures so it can re-stamp them at TRUE depth between
 * the depth wipe and the cells pass — retail `PView::DrawCells` step 3
 * (`DrawPortalPolyInternal(portal, zClear=0)`, acclient.c:461536).
 *
 * PASS-SLOT CONTRACT this exists to make true (round-6 particle ordering):
 *   · layer-0 content — terrain, other-LB buildings/statics, and EVERY outdoor
 *     particle (particle meshes are plain scene-graph children of staticsGroup;
 *     there is NO separate particle render pass — zero `renderer.render()` calls
 *     under scene3d/particles or scene3d/vfx) — is drawn by the WORLD pass with
 *     world depth intact, and its colour inside the aperture is then PROTECTED
 *     by this seal.
 *   · layer-1 content — the interior shell, EnvCells, entities, and (once the
 *     emitter-side `renderLayer` threading lands) interior-anchored particles —
 *     is drawn by the CELLS pass against the interior's own fresh depth.
 * Without the seal, the wipe leaves layer-0 colour with no depth at all, so the
 * cells pass overpaints it even where it is genuinely nearer — which is the
 * reported doorway-full-of-fountain-blobs / interior-particles-missing frame.
 *
 * Deliberately NOT sidedness- or terrain-culled: retail seals every
 * outdoor-facing portal of the cells it draws, unconditionally. Only the
 * near-plane clip and the straddle drop apply (a doorway the camera is standing
 * in has no meaningful plane to seal).
 *
 * WHICH portals (2026-10-05 round 2). Retail stamps only the `other_cell_id ==
 * -1` portals of the cells in `cell_draw_list` — the cells the PView walk
 * reached — and only when `outside_view.view_count != 0` (acclient.c:461483).
 * `getVisiblePortalApertures` has no reachability: it returns the
 * outdoor-facing portals of EVERY frustum-visible EnvCell of every loaded
 * landblock, which is how the seal had apertures while the player stood in
 * dungeon cell 0x01D90100 (the frustum reaches the surface buildings of the
 * loaded neighbour landblocks; retail stamps nothing there). The seal now
 * reads wasm `getPViewOutsidePortals` — the same walk as the cells pass's
 * portal set, emitting each reached cell's outdoor portals that survive that
 * cell's view clip. A stale `pkg/` without the export falls back to the
 * unrestricted export (`_portalSealDiag.source` says which).
 *
 * Also publishes the OUTDOOR REMAINDER (+ its doorway rect) that
 * SealRemainderPass / the direct path draw BEFORE the wipe (retail draws all
 * outdoor content before Clear(4) and the stamp; see portal_punch.js
 * drawOutdoorRemainder) and flags entities standing in outdoor landcells.
 */
let _sealStalePkgWarned = false;
export function tickPortalSeal(scene3d, sessionHandle) {
  // ?indoorLandscapeGate (cells-portals-2, default ON): the seal body captures
  // its walk's raw outside-view count, then the gate decides this tick's
  // landscape skip whichever way the body returned. Under `=off`: the body
  // alone (plus one `false` to the pipeline if a runtime toggle left a skip
  // set).
  if (!indoorLandscapeGateEnabled()) {
    if (_lsSkipPushed) _pushIndoorLandscapeSkip(scene3d, false);
    _tickPortalSealBody(scene3d, sessionHandle);
    return;
  }
  _lsRawCount = null;
  _lsCapture = true;
  try {
    _tickPortalSealBody(scene3d, sessionHandle);
  } finally {
    _lsCapture = false;
    tickIndoorLandscapeGate(scene3d, sessionHandle, _lsRawCount);
  }
}

// ── ?indoorLandscapeGate (cells-portals-2) ─────────────────────────────────
// Per-client state, like the seal pass itself. `_lsCellState` is rebuilt each
// tick by tickCellVisibility3D (null unless the split armed this tick).
let _lsCellState = null;
let _lsRawCount = null;
let _lsCapture = false;
let _lsZeroTicks = 0;
let _lsSkipPushed = false;
const _lsWideMvp = new Float32Array(16);
const _lsBoxMvp = new Float32Array(16);

function _pushIndoorLandscapeSkip(scene3d, skip) {
  _lsSkipPushed = !!skip;
  try {
    scene3d?.atmospherePipeline?.setIndoorLandscapeSkip?.(!!skip);
  } catch (_) {}
}

// Aperture count of a flat `[count, …]` walk result; null when unreadable.
function _lsFlatCount(flat) {
  if (!flat || !(flat.length > 0)) return null;
  const n = Number(flat[0]);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

/**
 * ?indoorLandscapeGate (default ON) — may this tick's armed indoor frame skip the
 * landscape (retail draws LScape::draw only under `outside_view.view_count`,
 * PView::DrawCells acclient.c:461476)? Hands the answer to the pipeline
 * (`setIndoorLandscapeSkip`, honoured only on an armed indoor frame) and
 * mirrors it into INDOOR_LANDSCAPE_GATE_STATS. Every clause fails open; see
 * scene3d/indoor_landscape_gate.js.
 *
 * @param {number|null} rawCount the seal walk's `flat[0]` this tick (null =
 *   the seal did not walk: split not armed, stale pkg, a throw)
 */
export function tickIndoorLandscapeGate(scene3d, sessionHandle, rawCount) {
  const st = INDOOR_LANDSCAPE_GATE_STATS;
  st.ticks++;
  const cells = _lsCellState;
  st.count = null;
  st.wideCount = null;
  st.nearOutdoorPlaneM = null;
  st.allResident = cells ? cells.allResident : null;
  st.bfsOutdoor = cells ? cells.bfsOutdoor : null;
  st.drawnCells = cells ? cells.drawnCells : 0;
  let count = null;
  let reason = "";
  try {
    if (!scene3d || scene3d._indoorSplitArmed !== true) reason = "not-armed";
    else if (rawCount == null) reason = "count-unknown";
    else if (rawCount > 0) {
      count = rawCount;
      reason = "outside-view";
    } else {
      // The walk ran before cameraSwitcher.tick (one frame stale): a doorway
      // turning into view this frame is caught by the same walk through a
      // wider frustum. `_psMvpArr` is this tick's seal MVP (rawCount != null
      // means the body composed it).
      let wide = null;
      if (typeof sessionHandle?.getPViewOutsidePortals === "function") {
        widenClipXY(_psMvpArr, INDOOR_LANDSCAPE_WIDE_CLIP, _lsWideMvp);
        wide = _lsFlatCount(sessionHandle.getPViewOutsidePortals(_lsWideMvp, 0));
      }
      st.wideCount = wide;
      if (wide == null) reason = "count-unknown";
      else {
        count = rawCount + wide;
        if (wide > 0) reason = "outside-view-wide";
      }
    }
  } catch (_) {
    count = null;
    reason = "threw";
  }
  st.count = count;
  _lsZeroTicks = count === 0 ? _lsZeroTicks + 1 : 0;
  st.zeroFrames = _lsZeroTicks;
  let near = null;
  if (!reason) {
    if (!cells) reason = "cells-unknown";
    else if (cells.allResident !== true) reason = "not-resident";
    else if (cells.bfsOutdoor !== false) reason = "bfs-doorway";
    else if (_lsZeroTicks < INDOOR_LANDSCAPE_MIN_ZERO_FRAMES) reason = "settling";
    else {
      // Last (it costs a wasm call): every outdoor portal of the cells within
      // reach of the camera — a box query through the frustum aperture export.
      try {
        const camera = scene3d.cameraSwitcher?.activeCamera ?? scene3d.camera ?? null;
        if (
          typeof sessionHandle?.getVisiblePortalApertures === "function" &&
          acCameraFrame(camera, scene3d.worldRoot ?? null)
        ) {
          boxQueryMvp(
            _acCamVec.x, _acCamVec.y, _acCamVec.z,
            INDOOR_LANDSCAPE_NEAR_PORTAL_M + 0.5,
            _lsBoxMvp,
          );
          near = minDistToApertures(
            sessionHandle.getVisiblePortalApertures(_lsBoxMvp, 0),
            _acCamVec.x, _acCamVec.y, _acCamVec.z,
          );
        }
      } catch (_) {
        near = null;
      }
      st.nearOutdoorPlaneM = near;
      if (near == null) reason = "near-unknown";
    }
  }
  const skip = indoorLandscapeSkip({
    flag: true,
    count,
    zeroFrames: _lsZeroTicks,
    allResident: cells ? cells.allResident : null,
    bfsOutdoor: cells ? cells.bfsOutdoor : null,
    nearOutdoorPlaneM: near,
  });
  st.skip = skip;
  st.reason = skip ? "skip" : reason || "near-portal";
  if (scene3d) scene3d._indoorLandscapeGate = st;
  _pushIndoorLandscapeSkip(scene3d, skip);
  return skip;
}

/**
 * ?rigCellGate (default ON) — the outside-view count the gate's landcell clause reads:
 * the walk's raw `flat[0]`, except that a 0 is only trusted when the camera is
 * NOT within INDOOR_LANDSCAPE_NEAR_PORTAL_M of an outdoor portal. A doorway
 * closer than the 0.1 m near plane projects to nothing (pview_project_polygon
 * near-clips the whole polygon), so the walk reports 0 while the outdoors fills
 * the screen — the same case ?indoorLandscapeGate guards with this distance.
 * Near a portal, or unmeasurable (no box-query export, no camera frame, an
 * empty / malformed result, a throw) → null, which fails the clause open.
 */
function _rigGateOutsideCount(flat, sessionHandle, camera, worldRoot) {
  const n = flat && flat.length > 0 ? Number(flat[0]) : 0;
  const count = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  if (count > 0) return count;
  let near = null;
  try {
    if (
      typeof sessionHandle.getVisiblePortalApertures === "function" &&
      acCameraFrame(camera, worldRoot)
    ) {
      boxQueryMvp(
        _acCamVec.x, _acCamVec.y, _acCamVec.z,
        INDOOR_LANDSCAPE_NEAR_PORTAL_M + 0.5,
        _lsBoxMvp,
      );
      near = minDistToApertures(
        sessionHandle.getVisiblePortalApertures(_lsBoxMvp, 0),
        _acCamVec.x, _acCamVec.y, _acCamVec.z,
      );
    }
  } catch (_) {
    near = null;
  }
  return typeof near === "number" && near > INDOOR_LANDSCAPE_NEAR_PORTAL_M ? 0 : null;
}

function _tickPortalSealBody(scene3d, sessionHandle) {
  // ?rigCellGate (cells-portals-1, default ON): retail's
  // `outside_view.view_count` for the gate's landcell-rig clause
  // (rig_cell_gate.js) — the raw count of the walk's outside portals, before
  // the punch clip below drops straddles. Reset every frame; null (unknown: no
  // seal pass, stale pkg, a throw, or a 0 with the camera near an outdoor
  // portal — see _rigGateOutsideCount) fails the clause open. Under `=off`:
  // never written.
  const rigGate = !!scene3d && rigCellGateEnabled();
  if (rigGate) scene3d._rigGateOutsideViewCount = null;
  const pass = resolveSealPass(scene3d);
  if (!pass || !sessionHandle) return;
  const hasOutside = typeof sessionHandle.getPViewOutsidePortals === "function";
  if (!hasOutside && typeof sessionHandle.getVisiblePortalApertures !== "function") return;
  if (pass._errored || !scene3d._indoorSplitArmed) {
    pass.setApertures(null, null);
    pass.outdoorRemainder = null;
    pass.remainderRect = null;
    return;
  }
  const camera = scene3d.cameraSwitcher?.activeCamera ?? scene3d.camera ?? null;
  const worldRoot = scene3d.worldRoot ?? null;
  if (!camera?.projectionMatrix || !camera.matrixWorldInverse || !worldRoot) {
    pass.setApertures(null, null);
    return;
  }
  try {
    _psMvp.multiplyMatrices(glClipProjection(camera, _glClipProj), camera.matrixWorldInverse);
    _psMvp.multiply(worldRoot.matrixWorld);
    for (let i = 0; i < 16; i++) _psMvpArr[i] = _psMvp.elements[i];
    const flat = hasOutside
      ? sessionHandle.getPViewOutsidePortals(_psMvpArr, 0)
      : sessionHandle.getVisiblePortalApertures(_psMvpArr, 0);
    // ?indoorLandscapeGate: the RAW walk count, like the rig gate's below.
    if (_lsCapture && hasOutside) _lsRawCount = _lsFlatCount(flat);
    if (rigGate && hasOutside) {
      scene3d._rigGateOutsideViewCount = _rigGateOutsideCount(flat, sessionHandle, camera, worldRoot);
    }
    const nearPlane = acCameraFrame(camera, worldRoot)
      ? makeNearPlane(_acCamVec, _acFwdVec)
      : null;
    if (!nearPlane) {
      pass.setApertures(null, null);
      return;
    }
    // No sampleHeight and no withCellCenter → terrain-LOS and sidedness are
    // skipped by construction, matching retail's unconditional seal.
    const res = clipAperturesForPunch(flat, _psMvpArr, {
      nearPlane,
      camAc: _acCamVec,
    });
    // The seal is a depth WALL, not a hole: no scissor. Bounding it to the
    // aperture rects would be harmless but pointless, and a wrong rect would
    // silently drop part of the wall.
    pass.setApertures(res.kept > 0 ? res.flat : null, null);
    if (res.kept > 0) {
      markOutdoorEntities(scene3d);
      pass.outdoorRemainder = sealOutdoorRemainder(scene3d);
      // Round 3: the pre-draw's PortalList clip — the union rect of exactly
      // the doorways being sealed.
      pass.remainderRect = res.rect ?? null;
    } else {
      pass.outdoorRemainder = null;
      pass.remainderRect = null;
    }
    if (!hasOutside && !_sealStalePkgWarned) {
      _sealStalePkgWarned = true;
      try {
        // eslint-disable-next-line no-console
        console.warn(
          "[portal_seal] wasm pkg/ lacks getPViewOutsidePortals — the seal (and " +
          "its outdoor-remainder pre-draw) is fed from EVERY frustum-visible " +
          "EnvCell's doorways, not the reached ones. Rebuild pkg/.",
        );
      } catch (_) {}
    }
    scene3d._portalSealDiag = {
      kept: res.kept,
      dropped: res.dropped,
      source: hasOutside ? "pview-outside" : "frustum-unrestricted",
      remainderDraws: pass.remainderDraws ?? 0,
      remainderNarrowed: pass.remainderNarrowed ?? 0,
      depthRestores: pass.depthRestores ?? 0,
    };
  } catch (_) {
    pass.setApertures(null, null);
    pass.outdoorRemainder = null;
  }
}

/**
 * The groups the seal pass's outdoor-remainder pre-draw needs (portal_punch.js
 * collectOutdoorRemainderHidden). null when the scene is not wired.
 */
export function sealOutdoorRemainder(scene3d) {
  if (!scene3d?.scene || !scene3d.worldRoot) return null;
  return {
    scene: scene3d.scene,
    worldRoot: scene3d.worldRoot,
    buildingsGroup: scene3d.buildingsGroup ?? null,
    staticsGroup: scene3d.staticsGroup ?? null,
    entitiesGroup: scene3d.entitiesGroup ?? null,
  };
}

/**
 * Flag each entity root standing in an OUTDOOR landcell (`cell & 0xFFFF <
 * 0x100`) with `userData.__splitOutdoor = true`, so the seal's pre-draw paints
 * it before the doorway wall — retail draws landcell objects in LScape::draw,
 * before the stamp, and only EnvCell objects after it (DrawObjCellForDummies,
 * acclient.c:461597). Cell index: the landcell of the last KIND_POSITION
 * (`_wireCellIdx`, written by loop.js `_armPosition` via noteEntityLandcell)
 * or the spawn cell (`_outdoorCellIdx`, entities.js).
 * An entity with no known cell stays unflagged = drawn after the wall (the
 * pre-round-2 behaviour).
 */
export function markOutdoorEntities(scene3d) {
  const em = scene3d?.entityManager;
  const map = em?.entityMap;
  if (!map || typeof map.forEach !== "function") return 0;
  // The local player's (spawn-time / wire) cell index can be stale, so it
  // takes its cell from the live pose instead. Bug 4 (2026-10-07): the split
  // now arms on the CAMERA's cell, so with the camera inside a doorway the
  // player may be standing outdoors; it used to be treated as inside always.
  let self = 0;
  try { self = (em._localPlayerGuid?.() ?? 0) >>> 0; } catch (_) { self = 0; }
  const vs = viewerState();
  const selfOutdoor = vs.valid && !vs.playerIndoor;
  let n = 0;
  map.forEach((inst, guid) => {
    const root = inst?.root;
    if (!root || !root.userData) return;
    const ci = inst._wireCellIdx ?? inst._outdoorCellIdx;
    const isSelf = self !== 0 && (guid >>> 0) === self;
    const outdoor = isSelf
      ? selfOutdoor
      : ci != null && Number.isFinite(ci) && (ci & 0x7fff) < 0x0100;
    root.userData.__splitOutdoor = outdoor;
    if (outdoor) n++;
  });
  return n;
}

/**
 * The writer for `_wireCellIdx` (round 3: nothing wrote it before, so an
 * entity that spawned indoors and walked out stayed "indoor" for the seal's
 * pre-draw forever). Called by loop.js `_armPosition` on every KIND_POSITION
 * with the update's full cell id (`landblockId`, `0xXXYYcccc`); keeps the low
 * 16 bits, the landcell (`< 0x100` = outdoor), and the full id in
 * `_wireCellId` for `?rigCellGate` (the cell-container registry is keyed by
 * the full id; rig_cell_gate.js).
 */
export function noteEntityLandcell(em, guid, cellId) {
  const inst = em?.entityMap?.get?.(guid >>> 0);
  if (!inst) return false;
  inst._wireCellIdx = (cellId >>> 0) & 0xffff;
  inst._wireCellId = cellId >>> 0;
  return true;
}


/**
 * Per-frame PVS-driven content-load expander (2026-05-16 bandwidth pass).
 *
 * The boot rings cover a tight neighborhood (statics + buildings both at
 * radius=2 = 5×5 = 25 LBs) instead of the prior 13×13 = 169 to cut
 * setup/mesh/surface-pixel fetches by ~85 %. This function fills the
 * gap by reading the wasm renderSet each frame and firing
 * `loadStaticsForLandblock` + `loadBuildingsForLandblock` for any LB
 * whose cell is now visible but hasn't been baked. Both hooks are
 * idempotent — `staticsBakedLbs.has(lbKey)` / `buildingsBakedLbs.has(lbKey)`
 * early-return on re-fires — so calling them every rAF is cheap even
 * at 60 Hz × dozens of visible cells.
 *
 * Complement to `handlePositionUpdate`'s per-LB-entry hook in
 * `index.html`: that catches LBs the player is STANDING in; PVS catches
 * LBs the player can SEE without standing in them yet (cross-LB
 * line-of-sight, e.g. looking across a flat field at distant buildings).
 *
 * Cheap no-op when sessionHandle is null/missing or both load hooks are
 * absent — capture-time setups without a live session continue to run
 * the render loop unaffected.
 */
// Bug 5 (2026-10-07): re-sweep cadence while the ring has unbaked / parked LBs.
const PVS_RESWEEP_MS = 500;

export function tickPvsLoadExpansion(scene3d, sessionHandle) {
  if (!scene3d || !sessionHandle) return;
  if (typeof sessionHandle.getRenderSet !== "function") return;
  const loadStatics =
    typeof scene3d.loadStaticsForLandblock === "function"
      ? scene3d.loadStaticsForLandblock.bind(scene3d)
      : null;
  const loadBuildings =
    typeof scene3d.loadBuildingsForLandblock === "function"
      ? scene3d.loadBuildingsForLandblock.bind(scene3d)
      : null;
  // 2026-06-20 barren-wilderness fix: terrain MESH must widen in lockstep with
  // the statics/scenery ring, otherwise baking statics at radius>1 floats trees
  // over the void terrain beyond the 3×3 startup patch (index.html
  // ensureTerrainAroundLandblock). The per-LB terrain baker is self-contained
  // (fetches its own heightmaps) and idempotent via terrainBakedLbs. Distant
  // terrain only needs to be VISIBLE — wasm collision (populateTerrain) stays a
  // tight 3×3 around the player via the index.html prefetch, unchanged here.
  const loadTerrain =
    typeof scene3d.loadTerrainForLandblock === "function"
      ? scene3d.loadTerrainForLandblock.bind(scene3d)
      : null;
  // PORTAL-P0 leg 1 (`?envcellRing`) — the interior feed. Deliberately NOT part
  // of the three-domain ring below: it runs on its own radius-<=1 scope and its
  // own start budget (see the ENVCELL_RING_* constants).
  const loadEnvCells =
    ENVCELL_RING_ENABLED && typeof scene3d.loadEnvCellsForLandblock === "function"
      ? scene3d.loadEnvCellsForLandblock.bind(scene3d)
      : null;
  if (!loadStatics && !loadBuildings && !loadTerrain && !loadEnvCells) return;

  let renderSetArr = null;
  try {
    renderSetArr = sessionHandle.getRenderSet(1);
  } catch (_) {
    return;
  }
  if (!renderSetArr || renderSetArr.length === 0) return;

  // Extract unique LB keys (high 16 bits of cell ID) from the renderSet
  // and fire the per-LB hooks for each. Re-fires for already-baked LBs
  // are no-ops via the per-domain idempotency Set checks.
  const seen = scene3d._pvsSeenLbScratch || (scene3d._pvsSeenLbScratch = new Set());
  seen.clear();
  for (let i = 0; i < renderSetArr.length; i += 1) {
    const cellId = renderSetArr[i] >>> 0;
    // pvs-signed-key — `cellId & 0xffff0000` (a raw bitwise AND) yields a
    // SIGNED 32-bit int when bit 31 is set (e.g. 0xA9B40000 → negative),
    // which then mismatches the unsigned lb-keys the bake/idempotency
    // Sets are keyed on. `lbKeyOf` applies `>>> 0` as its LAST op so the
    // key is always the canonical unsigned 32-bit lb-key.
    const lbKey = lbKeyOf(cellId);
    if (lbKey === 0) continue;
    if (seen.has(lbKey)) continue;
    seen.add(lbKey);
  }
  // ?objRadius (perf T7, default off ⇒ no-op): hide/show object-baked LBs
  // against the near radius on each landblock crossing. ?flightResidency
  // (flight experience Phase 1): while flying the window is centred on the
  // flight-biased residency centre (the same one the slot grid uses).
  const objCentres = objectWindowCentres(scene3d, seen);
  tickObjectRadius(scene3d, objCentres);
  // ?staticScriptRadius (default 2): static default_script emitters only
  // within the near radius; torn down / rebuilt on each landblock crossing.
  // (?objWindowRig: the same rig-centred set, so emitters follow an aircraft.)
  tickStaticScriptRadius(scene3d, OBJ_WINDOW_RIG_ON ? objCentres : seen);
  // 2026-05-28 perf: expand the load ring by one LB so prefetch leads
  // motion. Drive-2 captured a 3.3s spike at +101.9s when the player
  // approached the edge of the original PVS-driven ring and 6 new LBs
  // had to load all at once. By also firing load hooks for the 8-LB
  // neighbour ring around every PVS-visible LB, those loads start ~5s
  // earlier (one ring's traversal time at run speed). Idempotency in
  // both loadStatics + loadBuildings makes redundant calls free.
  //
  // 2026-06-20 barren-wilderness fix: the ring radius is now player-tunable
  // (`scene3d.pvsRingRadius`, default 5 = 11×11 ≈ 960 m). Outdoors `seen` is a
  // single LB (the player's — outdoor renderSet is structurally {current}), so
  // this is exactly a player-centered radius-N ring, matching the radius-6 boot
  // ring's "full visible horizon" intent as the player roams away from the
  // Holtburg-hardcoded boot bake. Falls back to 1 (the legacy 3×3) when the
  // property is absent (older build / capture path).
  let ringRadius =
    Number.isFinite(scene3d.pvsRingRadius) && scene3d.pvsRingRadius >= 0
      ? scene3d.pvsRingRadius | 0
      : 1;
  // Step 1a (2026-07-07) — indoor gate: a dungeon/interior can't see the
  // surface LBs the ring would pull, so at a hub dungeon the outdoor radius-5
  // ring (121 LBs) makes ~68 LBs resident and the per-frame statics tick O(that).
  // Collapse to INDOOR_PVS_RING_RADIUS indoors. The render-set (`seen`) is baked
  // regardless of ring radius, so anything the PVS actually sees (incl. surface
  // through a dungeon mouth) still loads. `isCurrentCellIndoor` is a cheap wasm
  // bool; only consulted when the gate could tighten the ring. Zero effect
  // outdoors (isIndoor=false). Fold into the fireSig below so an indoor↔outdoor
  // transition re-fires the sweep at the new radius.
  // Step 1c (2026-07-08) — sealed dungeon: NOTHING outdoor is visible (no
  // exterior portal), so prefetch nothing beyond the interior render-set.
  // Collapse the ring to 0 so the ocean-skirt / mountain-wall LBs never bake
  // (the LRU eviction tick reclaims any already resident). `_sealedEvictLbKey`
  // is published by `tickCellVisibility3D` (runs earlier this frame) and is
  // non-zero only when ?sealedCull + ?sealedEvict are on and the dungeon is
  // sealed. Takes precedence over the radius-1 indoor skirt below.
  // ST7 (`?slotGrid`, T20 — SPEC §1.4): when the slot grid is armed it is
  // the OUTDOOR-ring residency authority — grid slot admits drive the same
  // three per-LB feeds event-driven (scene3d/residency_grid.js adapter), so
  // this sweep collapses to the renderSet-derived LBs only (indoor
  // visibility, incl. surface seen through a dungeon mouth, still loads).
  // OFF arm: the property is undefined and this line is inert — the
  // per-packet ring recompute below stays byte-identical (the kill path).
  if (scene3d._slotGridDrivesRing === true) {
    ringRadius = 0;
  } else if (scene3d._sealedEvictLbKey) {
    ringRadius = 0;
  } else if (ringRadius > INDOOR_PVS_RING_RADIUS) {
    let indoor = false;
    try {
      if (typeof sessionHandle.isCurrentCellIndoor === "function") {
        indoor = !!sessionHandle.isCurrentCellIndoor();
      }
    } catch (_) {
      indoor = false;
    }
    if (indoor) ringRadius = INDOOR_PVS_RING_RADIUS;
  }
  // Residency task #10 — authored-fog cap (see FOG_RING_CAP_ENABLED above).
  // `+1` keeps one LB of margin past full fog so the fogged edge itself is
  // always backed by real terrain (mirrors the fog-before-edge invariant
  // from the other side). Ceil quantizes the dawn/dusk lerp to LB steps, so
  // the fireSig churn during a transition is a handful of re-sweeps, not
  // per-frame. Applies AFTER the indoor/sealed collapses (never widens).
  if (FOG_RING_CAP_ENABLED && ringRadius > 1) {
    const fogMaxM = +scene3d._authoredFogMaxM;
    if (Number.isFinite(fogMaxM) && fogMaxM > 0) {
      const fogRadiusLb = Math.ceil(fogMaxM / 192) + 1;
      if (fogRadiusLb < ringRadius) ringRadius = fogRadiusLb;
    }
  }

  // ---- PORTAL-P0 leg 1 (`?envcellRing`) — interior feed for the ring --------
  //
  // Runs BEFORE the `fireSig` short-circuit on purpose: the start budget below
  // is per-TICK, so this driver needs to re-enter every frame to fill its (at
  // most 9-LB) scope one bake at a time. The per-frame cost when there is
  // nothing to do is ~18 Set lookups over the eligible LBs, i.e. nothing.
  //
  // Idempotency: `envCellLoadedLbs` (set only on SUCCESS, cells.js:1049/:1738)
  // and `envCellBuildInFlight` (added SYNCHRONOUSLY before the build's first
  // await, cells.js:1020) are checked here rather than relying on
  // buildEnvCellsForLandblock's own short-circuit — its idempotent path still
  // allocates a promise AND runs `_rescanSetupLights()` per call, which is not
  // free at ring cadence. Eviction clears both sets, so a re-approached LB
  // re-bakes normally.
  if (loadEnvCells) {
    const ecLoaded =
      scene3d.envCellLoadedLbs instanceof Set ? scene3d.envCellLoadedLbs : null;
    const ecInFlight =
      scene3d.envCellBuildInFlight instanceof Set ? scene3d.envCellBuildInFlight : null;
    if (!(scene3d._envCellRingAttempts instanceof Map)) {
      scene3d._envCellRingAttempts = new Map();
    }
    const attempts = scene3d._envCellRingAttempts;
    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    let starts = 0;
    const onEnvCellRingError = (e) => {
      if (scene3d._pvsLoadEnvCellsWarned) return;
      scene3d._pvsLoadEnvCellsWarned = true;
      // eslint-disable-next-line no-console
      console.warn("[scene3d.cells] PVS loadEnvCellsForLandblock failed:", e);
    };
    const fireEnvCells = (lbKey) => {
      if (starts >= ENVCELL_RING_MAX_STARTS_PER_TICK) return;
      if (lbKey === 0) return;
      if (ecLoaded?.has(lbKey)) {
        attempts.delete(lbKey);
        return;
      }
      if (ecInFlight?.has(lbKey)) return;
      if (ecInFlight && ecInFlight.size >= ENVCELL_RING_MAX_IN_FLIGHT) return;
      const prior = attempts.get(lbKey);
      if (prior) {
        if (prior.n >= ENVCELL_RING_MAX_ATTEMPTS) return;
        if (nowMs < prior.nextMs) return;
        prior.n += 1;
        prior.nextMs = nowMs + ENVCELL_RING_RETRY_MS;
      } else {
        attempts.set(lbKey, { n: 1, nextMs: nowMs + ENVCELL_RING_RETRY_MS });
      }
      starts += 1;
      try {
        const p = loadEnvCells(lbKey);
        // `loadEnvCellsForLandblock` returns a promise that REJECTS on a failed
        // build (its callers to date never attached a handler); swallow it with
        // one warn so the ring can't spray unhandled rejections.
        if (p && typeof p.catch === "function") p.catch(onEnvCellRingError);
      } catch (e) {
        onEnvCellRingError(e);
      }
    };
    const envRadius = Math.min(ENVCELL_RING_RADIUS, ringRadius);
    for (const lbKey of seen) {
      fireEnvCells(lbKey);
      if (starts >= ENVCELL_RING_MAX_STARTS_PER_TICK) break;
    }
    // 2026-10-09 (`?envcellSkirtWait`) — the skirt waits while a render-set
    // LB's own interior is still building. A new character spawns inside a
    // Training Academy (568 cells), and until that build lands nothing knows
    // the dungeon is sealed (`_sealedEvictLbKey` needs its cells), so the
    // radius-1 indoor skirt started the west neighbour 0x8502 — another
    // 568-cell academy — beside it: on the 1070 (fresh profile) both fetched
    // together and the player's own academy appeared ~70 s after Enter. Own
    // interior first; once built, a sealed dungeon collapses the skirt to 0.
    // A failed own build leaves the in-flight set, so it never blocks for good.
    let seenBuilding = false;
    if (ENVCELL_SKIRT_WAIT && ecInFlight) {
      for (const lbKey of seen) {
        if (ecInFlight.has(lbKey)) { seenBuilding = true; break; }
      }
    }
    // `?interiorHold` (2026-10-09) — publish "an indoor player's interior is
    // still to build" for bandwidth_tier.js: the t1024 terrain promotion and
    // the macro maps (68 + 9 MB nobody sees from a sealed dungeon) wait for
    // it instead of sharing the six HTTP/1.1 connections with its records.
    // Pending = indoors and a render-set LB neither built nor out of retries.
    let interiorPending = false;
    let indoorNow = false;
    try {
      indoorNow = typeof sessionHandle.isCurrentCellIndoor === "function"
        && !!sessionHandle.isCurrentCellIndoor();
    } catch (_) {
      indoorNow = false;
    }
    if (indoorNow) {
      for (const lbKey of seen) {
        if (ecLoaded?.has(lbKey)) continue;
        const prior = attempts.get(lbKey);
        if (ecInFlight?.has(lbKey) || !prior || prior.n < ENVCELL_RING_MAX_ATTEMPTS) {
          interiorPending = true;
          break;
        }
      }
    }
    if (typeof window !== "undefined" && window.__interiorBuildPending !== interiorPending) {
      window.__interiorBuildPending = interiorPending;
    }
    if (envRadius > 0 && !seenBuilding) {
      for (const lbKey of seen) {
        if (starts >= ENVCELL_RING_MAX_STARTS_PER_TICK) break;
        const eX = (lbKey >>> 24) & 0xff;
        const eY = (lbKey >>> 16) & 0xff;
        for (let dx = -envRadius; dx <= envRadius; dx += 1) {
          for (let dy = -envRadius; dy <= envRadius; dy += 1) {
            if (dx === 0 && dy === 0) continue;
            const nx = eX + dx;
            const ny = eY + dy;
            if (nx < 0 || nx > 0xff || ny < 0 || ny > 0xff) continue;
            fireEnvCells(((nx << 24) | (ny << 16)) >>> 0);
            if (starts >= ENVCELL_RING_MAX_STARTS_PER_TICK) break;
          }
          if (starts >= ENVCELL_RING_MAX_STARTS_PER_TICK) break;
        }
      }
    }
  }

  // Per-frame fire-storm guard: the fire loop below makes
  // (ringSize × 3-domain) idempotent hook calls — at radius 5 that is
  // 121×3 ≈ 363 calls/frame, each allocating a guarded-bake Promise even
  // for already-baked LBs (the baked-Set short-circuit lives inside the
  // async closure, past the allocation). The LBs to (re)fire only change
  // when the player's `seen` set or the ring radius changes (an LB
  // crossing / renderSet shift), so skip the whole sweep when the
  // signature is unchanged since last frame — collapsing the steady-state
  // cost to one sweep per LB-crossing while still leading motion. `seen`
  // derives from a wasm-sorted renderSet so its iteration order is stable
  // frame-to-frame. (A cooldown-backed-off failed bake retries on the next
  // signature change, which roaming produces within seconds.)
  // Bug 5 (2026-10-07): publish the effective draw ring so the LRU never
  // reclaims (parks) a landblock the sweep wants drawn.
  scene3d._pvsEffectiveRingRadius = ringRadius;
  let fireSig = String(ringRadius);
  for (const lbKey of seen) fireSig += "," + lbKey;
  // Steady-state short-circuit: skip the whole sweep when the signature is
  // unchanged since last frame. Under the bake cap, the signature is recorded
  // ONLY once the ring is fully drained (a partially-drained ring stores a
  // sentinel below that can't match `fireSig`), so the cap still re-enters each
  // frame to fill the remaining LBs progressively while a fully-baked ring
  // collapses to one sweep per LB-crossing — exactly as the uncapped path does.
  if (scene3d._pvsLastFireSig === fireSig) {
    // Bug 5 (2026-10-07, terrain holes): the signature used to latch for
    // good once every ring LB had been FIRED, even when a bake was skipped
    // (stream-guard failure cooldown, prefetch error) or an LB was parked by
    // the LRU — nothing re-requested those until the next LB crossing, and
    // they showed as holes. While the last sweep left ring LBs unbaked or
    // parked, re-sweep at a bounded cadence (the guard still rate-limits).
    if (!scene3d._pvsSweepIncomplete) return;
    const nowMs = (typeof performance !== "undefined") ? performance.now() : Date.now();
    if (nowMs < (scene3d._pvsResweepAtMs || 0)) return;
    scene3d._pvsResweepAtMs = nowMs + PVS_RESWEEP_MS;
  }
  const ringSeen = scene3d._pvsRingLbScratch || (scene3d._pvsRingLbScratch = new Set());
  ringSeen.clear();
  for (const lbKey of seen) {
    ringSeen.add(lbKey);
    const lbX = (lbKey >>> 24) & 0xff;
    const lbY = (lbKey >>> 16) & 0xff;
    for (let dx = -ringRadius; dx <= ringRadius; dx += 1) {
      for (let dy = -ringRadius; dy <= ringRadius; dy += 1) {
        if (dx === 0 && dy === 0) continue;
        const nx = lbX + dx;
        const ny = lbY + dy;
        if (nx < 0 || nx > 0xff || ny < 0 || ny > 0xff) continue;
        ringSeen.add(((nx << 24) | (ny << 16)) >>> 0);
      }
    }
  }

  // Fire-and-forget the three per-domain hooks for one ring LB. Each hook
  // resolves a Promise but we don't await it; the per-domain baked-Set + the
  // stream guard's in-flight/cooldown dedup make re-fires near-free.
  const fireOne = (lbKey) => {
    const lbX = (lbKey >>> 24) & 0xff;
    const lbY = (lbKey >>> 16) & 0xff;
    // ?objRadius (perf T7): outside the near radius the ring is terrain-only;
    // buildings extend out to bldRadiusSetting() (d<=5).
    const objOk = objectBakeAllowed(objCentres, lbKey);
    const bldOk = buildingBakeAllowed(objCentres, lbKey);
    if (loadTerrain) {
      try {
        loadTerrain(lbX, lbY);
      } catch (e) {
        if (!scene3d._pvsLoadTerrainWarned) {
          scene3d._pvsLoadTerrainWarned = true;
          // eslint-disable-next-line no-console
          console.warn("[scene3d.cells] PVS loadTerrainForLandblock threw:", e);
        }
      }
    }
    if (loadBuildings && bldOk) {
      try {
        loadBuildings(lbX, lbY);
      } catch (e) {
        if (!scene3d._pvsLoadBuildingsWarned) {
          scene3d._pvsLoadBuildingsWarned = true;
          // eslint-disable-next-line no-console
          console.warn("[scene3d.cells] PVS loadBuildingsForLandblock threw:", e);
        }
      }
    }
    if (loadStatics && objOk) {
      try {
        loadStatics(lbX, lbY);
      } catch (e) {
        if (!scene3d._pvsLoadStaticsWarned) {
          scene3d._pvsLoadStaticsWarned = true;
          // eslint-disable-next-line no-console
          console.warn("[scene3d.cells] PVS loadStaticsForLandblock threw:", e);
        }
      }
    }
  };

  if (!PVS_BAKE_CAP.enabled && !PVS_STREAM_QUEUE.enabled) {
    // Legacy uncapped fan-out (`?pvsBakeCap=off&pvsStreamQueue=off`): fire the
    // whole ring at once, then record the signature so the steady-state sweep
    // is one per LB-crossing.
    scene3d._pvsLastFireSig = fireSig;
    for (const lbKey of ringSeen) fireOne(lbKey);
    return;
  }

  // Capped path: an LB is a "new bake" if ANY present domain hasn't baked it
  // yet. Start at most K new bakes per call, nearest-to-player first, so the
  // ring fills progressively instead of saturating the bake worker/network all
  // at once. Already-fully-baked LBs are skipped (their hooks are no-ops).
  const tBaked = scene3d.terrainBakedLbs instanceof Set ? scene3d.terrainBakedLbs : null;
  const sBaked = scene3d.staticsBakedLbs instanceof Set ? scene3d.staticsBakedLbs : null;
  const bBaked = scene3d.buildingsBakedLbs instanceof Set ? scene3d.buildingsBakedLbs : null;
  const lru = scene3d.landblockLru || null;
  const isNewBake = (lbKey) => {
    // Bug 5: a PARKED LB keeps its baked marks, so it never read as "new" and
    // stayed invisible inside the ring; firing it lets the loaders' fast path
    // (index.js loadTerrainForLandblock) unpark it.
    try { if (lru?.isParked?.(lbKey)) return true; } catch (_) { /* fall through */ }
    // ?objRadius (perf T7): objects outside the near radius are never "new" —
    // fireOne will not start them, so counting them would hold the sweep open.
    const objOk = objectBakeAllowed(objCentres, lbKey);
    const bldOk = buildingBakeAllowed(objCentres, lbKey);
    if (loadTerrain && tBaked && !tBaked.has(lbKey)) return true;
    if (bldOk && loadBuildings && bBaked && !bBaked.has(lbKey)) return true;
    if (objOk && loadStatics && sBaked && !sBaked.has(lbKey)) return true;
    // No baked-Set wired for a present domain → can't prove baked; treat as new
    // so we still make progress (and the per-key guard dedups the re-fire).
    if (loadTerrain && !tBaked) return true;
    if (bldOk && loadBuildings && !bBaked) return true;
    if (objOk && loadStatics && !sBaked) return true;
    return false;
  };

  // Sort the ring by Chebyshev distance to the nearest `seen` (player) LB so
  // the closest unbaked LBs paint first.
  const ringArr = scene3d._pvsRingSortScratch || (scene3d._pvsRingSortScratch = []);
  ringArr.length = 0;
  for (const lbKey of ringSeen) ringArr.push(lbKey);
  const distToPlayer = (lbKey) => {
    const lbX = (lbKey >>> 24) & 0xff;
    const lbY = (lbKey >>> 16) & 0xff;
    let best = Infinity;
    for (const pKey of seen) {
      const pX = (pKey >>> 24) & 0xff;
      const pY = (pKey >>> 16) & 0xff;
      const d = Math.max(Math.abs(lbX - pX), Math.abs(lbY - pY));
      if (d < best) best = d;
    }
    return best;
  };
  ringArr.sort((a, b) => distToPlayer(a) - distToPlayer(b));

  if (PVS_STREAM_QUEUE.enabled) {
    // Goal-1 stream-queue path: start nearest-unbaked LBs only while the stream
    // guard's in-flight count is below `targetInFlight`, so the number of bakes
    // (and their fetch fan-outs) live at once is bounded by `targetInFlight`
    // regardless of ring radius. Re-read `inFlight.size` each iteration: a
    // `fireOne` enqueues up to 3 guarded bakes which the guard adds to its
    // in-flight Set synchronously (stream_bake_guard.js), so the next
    // iteration's read reflects the previous start. The guard state may not
    // exist until the first guarded bake creates it, so treat a missing Set as
    // size 0 (the first fireOne then creates it). A `fireOne` for an LB whose
    // domains are all in-flight/cooling is a cheap no-op (the guard resolves
    // null without growing in-flight), so a cooling-down nearest LB does NOT
    // block the drain — the next iteration simply advances to the next-nearest.
    const target = PVS_STREAM_QUEUE.targetInFlight | 0;
    let remaining = false;
    for (let i = 0; i < ringArr.length; i += 1) {
      const lbKey = ringArr[i];
      if (!isNewBake(lbKey)) continue; // already fully baked — skip cheaply
      const guard = scene3d._streamGuardState;
      const inFlightSize =
        guard && guard.inFlight instanceof Set ? guard.inFlight.size : 0;
      if (inFlightSize >= target) {
        remaining = true; // budget full — more new bakes left for a later frame
        break;
      }
      fireOne(lbKey);
    }
    // Hold the signature (re-enter next frame) while new LBs remain, so the ring
    // fills progressively as in-flight slots free; record it once nothing new
    // remains so the steady-state cost collapses to one sweep per LB-crossing.
    // Bug 5: a bake that failed (guard cooldown) or an LB still parked keeps
    // `_pvsSweepIncomplete` set, so the latched sweep re-runs every
    // PVS_RESWEEP_MS instead of waiting for the next LB crossing.
    scene3d._pvsLastFireSig = remaining ? null : fireSig;
    scene3d._pvsSweepIncomplete = remaining || ringArr.some(isNewBake);
    return;
  }

  const maxNew = PVS_BAKE_CAP.k | 0;
  let started = 0;
  let remaining = false;
  for (let i = 0; i < ringArr.length; i += 1) {
    const lbKey = ringArr[i];
    if (!isNewBake(lbKey)) continue; // already fully baked — skip cheaply
    if (started >= maxNew) {
      remaining = true; // more new bakes left for a later frame
      break;
    }
    fireOne(lbKey);
    started += 1;
  }
  // Hold the signature (force a re-entry next frame) until the ring is fully
  // drained, so subsequent frames keep filling the remaining LBs progressively
  // instead of re-deciding from scratch. Once nothing new remains, record the
  // signature so the steady-state cost collapses to one sweep per LB-crossing.
  if (!remaining) {
    scene3d._pvsLastFireSig = fireSig;
  } else {
    scene3d._pvsLastFireSig = null;
  }
  // Bug 5: see the stream-queue path.
  scene3d._pvsSweepIncomplete = remaining || ringArr.some(isNewBake);
}
