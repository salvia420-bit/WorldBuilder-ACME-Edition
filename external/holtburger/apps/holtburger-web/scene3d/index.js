// Phase 7.0+ — three.js public entry point. Mirrors `renderNeighbourhood`'s
// role on the 2D PIXI path. Only loaded when `?renderer=3d` is present.
//
// Phase 7.0 shipped scaffolding (Scene + PerspectiveCamera +
// WebGLRenderer + worldRoot rotation + hello-cube). Phase 7.1 adds
// the Holtburg 9-LB heightfield terrain + bilinear-blend shader +
// road overlays via `buildHoltburgTerrain` from `./terrain.js`.
// Phase 7.2 adds buildings (per-part Object3D trees) and statics
// (fused per-model meshes) via `./buildings.js` + `./statics.js`.
//
// Coordinate system: AC is Z-up; three.js is Y-up. We rotate `worldRoot`
// by -π/2 about X so AC world coordinates (x east, y north, z up) map to
// three.js world coordinates (x east, z south, y up) without inverting
// any winding orders. See migration plan §"Strategic decisions" item 4.

import * as THREE from "three";
import { applyBatchedMeshColorTextureFix } from "./three_batchedmesh_colortexture_fix.js";
// World-expand step 1 Objective 8 — `bakeXRing` are imported here +
// called at radius=6 below; `bakeXForLandblock` are exposed via
// `liveScene3d.loadXForLandblock` (Objective 5) and used by the lazy
// LB-entry hook (Objective 6). The radius=1 back-compat wrappers
// (`buildHoltburgX`) are NOT imported here any longer — they remain
// exported from their source files for the Phase 7.1 + visual-fidelity
// wave 1-6 captures that still call them directly.
import {
  bakeTerrainForLandblock,
  resolveTerrainRingOpts,
  tickTerrainLodRebake,
} from "./terrain.js?v=phase-d-batch";
import { waterPassEnabled } from "./terrain_water_flow.js";
import { auditTerrainRing } from "./terrain_hole_audit.js";
// Bug 5 (2026-10-07): 1 Hz terrain self-heal audit. Default ON.
const TERRAIN_AUDIT_ON = (() => {
  try {
    const v = new URLSearchParams(globalThis.location?.search || "").get("terrainAudit");
    return !(v != null && ["off", "0", "false", "no"].includes(v.toLowerCase()));
  } catch (_) { return true; }
})();
import {
  bakeBuildingsForLandblock,
} from "./buildings.js";
import {
  bakeStaticsForLandblock,
  getOrCreateMaterialCache,
  SEALED_STATICS_SKIP_ON,
  armWalkInInstanceDefault,
} from "./statics.js";
// ?statAtlas cross-LB static atlas per-LB eviction hook. Imported with the SAME
// specifier statics.js uses (no ?v=) so it is the SAME module instance → shares
// _lbMembership state. Wired onto liveScene3d at LRU construction so the LRU's
// evict always finds it (closes the boot-ring-before-first-per-LB-feed identity gap).
import {
  evictStaticAtlasForLb,
  staticArraysForMaterial,
  parkStaticAtlasForLb,
  unparkStaticAtlasForLb,
} from "./static_atlas.js";
// ?statBatchCrossLb (default-OFF) — same deterministic-wiring story as
// evictStaticAtlasForLb above, for the cross-LB per-material ?staticBatch
// buckets (plain specifier everywhere → one module instance → shared state).
import { evictStaticBatchXForLb, parkStaticBatchXForLb, unparkStaticBatchXForLb, armStaticBatchXDefaults } from "./static_batch_x.js";
import { afterObjectBake, afterUnpark as objRadiusAfterUnpark, getObjectRadiusStats, objectRadiusHides, objectBakeAllowed, buildingBakeAllowed, objRadiusSetting, bldRadiusSetting, objectRadiusWantsHidden, objRadiusCommitHide, setObjRadiusFadeDeferred, tickObjectRadius } from "./object_radius.js";
// ?residencyLog (flight-experience Phase 0, default OFF): per-frame residency sampler.
import { residencyLogEnabled, tickResidencyLog, installResidencyLogProbe, rlogSetGridModule, rlogSetPresenceProbe, rlogSetObjFadeActive } from "./residency_log.js";
// ?lbFade (flight experience Phase 1, DEV opt-in): the per-landblock presence field.
// ?worldTier / ?flightView (flight experience Phase 4): the world tier + the altitude-driven view policy.
import { initWorldTerrain } from "./world_terrain.js";
import { initSurfacePlanes } from "./surface_planes.js";
import { initDericostWorld } from "./dericost_world.js";
import { initFarForest, farForestEnabled } from "./far_forest.js";
import { flightViewEnabled, tickAltitudePolicy, flightViewDiag, altitudeGridFreeze } from "./altitude_policy.js";
const FLIGHT_VIEW_ON = flightViewEnabled();
import { lbFadeOn, objFadeOn, installLbFadeChunks, tickLbPresence, flushLbPresence, getLbPresence, lbPresenceDiag, CH_OBJ, noteObjectsAttached, objectsAttached } from "./lb_presence.js";
import { getStaticGeomCache, armStaticGeomCacheDefault } from "./static_geom_cache.js";
// Frame-split probe (2026-08-06) — imported for its side effect only: it
// installs `window.__frameSplitArm/Report/Census/Ballast` and nothing else.
// Costs one module parse and zero frame time until something arms it, the same
// shape as `window.__statMergeProjection` in static_atlas.js, so it carries no
// URL flag. Splits the ~5.72 ms of `renderer.render()` that is neither the draw
// funnel nor the multidraw rebuild — see docs/2026-08-06-frame-remainder-probe.md.
import "./frame_split.js";
// Stall probe (2026-08-06) — same side-effect-only contract as frame_split
// above: installs `window.__stallArm/Disarm/Reset/Report/Samples` and nothing
// else, costs zero frame time until armed, carries no URL flag. Where
// frame_split splits the AVERAGE render call, this one rings the frames whose
// interval exceeds a threshold and attributes them by differencing the
// already-cumulative ms counters (LINK_STATUS, xu7 decodeMs, GL upload) across
// the frame edge — the p99 1630 ms that no average can see. See
// docs/2026-08-06-p99-stall-attribution.md.
import "./stall_probe.js";
// X6 `?texBc7` (DEFAULT-OFF) — the BPTC capability probe. MUST run against the
// app's real WebGL context before any BC7 texture is constructed: without the
// extension three's `convert()` yields a null gl format and warns per texture,
// so the whole path gates on this one probe (see bc7_textures.js header).
import {
  initBc7, bc7Available, bc7LayerStagingSafe, bc7RecordCacheBytes, invalidateFullTierUploads,
} from "./bc7_textures.js";
import { createTextureWarmup, textureSlotFree, textureWarmupEnabled } from "./texture_warmup.js";
import { buildEnvCellsForLandblock, objectWindowCentres, OBJ_WINDOW_RIG_ON } from "./cells.js";
// Phase D.1 — synthetic ACE entity-spawn injector. The third
// placement stream (after `fetch_landblock_objects` DAT-explicit and
// `fetch_landblock_scenery` DAT-baked). See `scene3d/spawns.js`'s
// header for the dispatch-surface contract.
import { ensureSpawnsForLandblock } from "./spawns.js";
import { getBakeWorkerClient, applyPageShardBudget } from "./bake_worker_client.js"; // __diag.datDecode worker relay (A07 §3.6)
import { getPackFetchController } from "./pack_fetch_controller.js";
import { summarizeMemCensus, memCensusVerdict } from "./mem_census.js"; // __diag.wasmMem page roll-up (2026-08-05)
import {
  texCensusEnabled,
  installTextureCensus,
  textureCensus,
  registerTextureOwnerProbe,
} from "./texture_census.js"; // __diag.textures WeakRef census (2026-08-05)

// Install the texture census at MODULE-IMPORT time, not from init3D. Its trace
// point is three's own `addEventListener('dispose', …)`, which fires once per
// texture at first upload — a texture already uploaded when the hook lands is
// invisible to the census forever. This is the earliest point in the renderer
// that has a `THREE` binding. Strict `?texCensus=on` opt-in: the census retains
// one record per texture, which is the very thing it exists to measure.
if (texCensusEnabled()) {
  installTextureCensus(THREE);
  console.log("[texCensus] ?texCensus=on — tracing textures weakly from module import");
}
import { tickPerFrame, installSharedDrainHook, noteLocalPlayerLandblockForSpawnFlush } from "./loop.js";
import { portalSpaceOwnsFrame, renderPortalSpaceFrame, renderPortalSpaceOverlay, portalSpaceFrameIntervalMs } from "./portal_space.js";
// ST8 stage A (?frameWork, SPEC §3 T21 / pass-08 D-08.2) — the post-render
// stream slot (P4) + the ?framePhase census instrument. Flag OFF: every call
// below is a guarded no-op and the legacy task placement is byte-identical.
import {
  frameWorkEnabled,
  frameWorkP4,
  frameWorkW1Run,
  frameWorkW6Run,
  frameWorkNoteLbKey,
  framePhaseBegin,
  framePhaseCut,
  framePhaseCommit,
  getFrameWorkScheduler,
} from "./frame_work.js";
// ST9 (?drawPools, SPEC §3 T22 + T22-PRODUCER) — the pooled world. Every
// export below is inert unless the FULL F-11.3 chain is armed (initPoolWorld
// returns null and says why), so the OFF arm never leaves the legacy stack.
import {
  initPoolWorld,
  poolWorldActive,
  poolWorldCensus,
  poolOnSlotState,
  poolOnTeleport,
  poolOnAdmit,
  poolTickP4,
} from "./pool_producer.js";
import { getPoolRegistry } from "./pool_registry.js";
import { initPoolPrewarm, prewarmWorkList } from "./pool_prewarm.js";
// ENVCELL-POOL-SWAP (ST9, `?drawPools`) — the interior producer's arming +
// census. Inert unless initPoolWorld armed the full F-11.3 chain.
import {
  armEnvCellPoolGroups,
  envCellPoolCensus,
  reofferParkedCellsIfReleased,
  releasePooledCellsForLb,
} from "./pool_envcells.js";

if (typeof window !== "undefined") {
  try {
    armStaticGeomCacheDefault(true);
    armStaticBatchXDefaults(true);
    armWalkInInstanceDefault(false);
    applyPageShardBudget(window);
    window.__hbGetPackIndexBytes = () => {
      try {
        const ctl = getPackFetchController();
        return ctl?.armed ? ctl.getIndexBytes?.() : undefined;
      } catch (_) {
        return undefined;
      }
    };
  } catch (_) { /* fail-soft */ }
}
// A11-S3 (`?particleClock=sim`): install the loop-owned sim clock into the
// shared particle/script time hook (one clock for mixers + particles +
// script queues, mirroring retail's single Timer::cur_time static,
// acclient.c:46992). Install point is below, right after liveScene3d exists.
// `currentTime` (2026-08-04): __diag.portalEmitterState() must read the SAME
// clock the emitters gate emission on (ShouldEmitParticle's
// `currentTime() - lastEmitTime > birthrate`), not a private performance.now(),
// or the "is this emitter due to birth?" verdict would be measured against the
// wrong timebase under `?particleClock=sim`.
import { currentTime, particleClockMode, setCurrentTime } from "./particles/time_rng.js";
import { ownerRegistry as particleOwnerRegistry } from "./particles/owner_registry.js"; // P3.8 __diag.particles() bridge
import { EntityManager } from "./entities.js";
// held-6 (2026-10-08): flushWieldedDirty's fallback mount = ACE GetPlacementLocation.
import { heuristicParentLocation } from "./held_location.js";
// `entMB` instrument + `?recolor` arm label for `__diag.entityOwned()`
// (2026-07-26, RESULTS-matcache-falsifier next-move 1).
import { entityOwnedTally } from "./entity_owned_tally.js";
import { RECOLOR_ON } from "./recolor_flag.js";
// 2026-08-03 residency #9 — the five residency radii now derive from ONE base
// policy constant; see scene3d/residency.js for the derivation + the URL-flag
// grammars (unchanged) it preserves.
import { PVS_RING_RADIUS, LRU_SIZING_RADIUS, flightResidencyEnabled, residencyCentreLbKey, flightLightActive } from "./residency.js";
import { CameraSwitcher, createOrthoCamera } from "./camera.js";
import { retailFovEnabled, clampGameFovDeg, applyRetailFov, RETAIL_GAME_FOV_DEFAULT_DEG } from "./camera_math.js";
import { setupSceneLighting, attachSetupModelLights } from "./lighting.js";
import { getDungeonLightPercent } from "./visual_options.js";
import { withWarmTarget, installLinkProbe, SHADER_PREWARM_ON } from "./shader_prewarm.js";
import { guardedCompileAsync } from "./bake_prewarm.js";
import { createSkyFallback, observeSkyStartup, renderFallbackSky, matchFallbackFog, sceneExposure } from "./sky_startup.js";
import { installDrawSortProgram } from "./draw_sort_program.js";
import { installAsyncLinkGuard } from "./async_link_guard.js";
import { retainNewPrograms } from "./program_retention.js";
import { installLightLoops, patchRetailLightPars } from "./light_loops.js";
import { installRadialFog } from "./radial_fog.js";
import {
  reversedZRequested,
  reversedZExplicit,
  threeContextAttributes,
  probeClipControl,
  resolveDepthMode,
  depthRendererParams,
  installReversedZ,
  reversedZDiagSnapshot,
} from "./shader_logdepth.js";
import { installSkipHiddenMatrix } from "./skip_hidden_matrix.js";
import { installBatchedIndirectPerCamera } from "./batched_indirect_per_camera.js";
import { installShadowCasterList } from "./shadow_caster_list.js";
import { installSkipEmptyMultiDraw } from "./skip_empty_multidraw.js";
import { installBatchedRunsChunks, installBatchedRuns, supportsBatchedRuns, batchedRunsFrameTotals } from "./batched_runs.js";
import { installDrawExec } from "./draw_exec.js";
import { parseCloudResScale, applyCloudResScale } from "./cloud_res_scale.js";
import { installDepthBandSort } from "./depth_band_sort.js";
import { installRigPalette } from "./rig_palette.js";
import { freezeWorldRoots, installFreezeWorldRootsSeam } from "./freeze_world_roots.js";
import { resolveCanvasDepth, installCanvasDepthSeam, screenTarget, presentScreenTarget } from "./canvas_depth.js";
import { installUniformBindPatch, uniformBindPatchTick, installLightUboChunks } from "./uniform_bind_patch.js";
import { syncBatchMatVariants, batchMatVariantStats } from "./batched_material_variant.js";
import {
  adaptiveResEnabled,
  adaptiveResSettleEnabled,
  adaptiveResGpuCheckEnabled,
  computeInitialRenderScale,
  adaptiveResBootGraceEnabled,
  bootGraceActive,
  createFenceGpuProbe,
  AdaptiveRenderScaleController,
} from "./adaptive_render_scale.js";
import { readDisplayPreferences, resizeSceneTargets, resolutionSession } from "./display_preferences.js";
import { SkyLightingController } from "./sky_lighting.js";
import { SkyDome } from "./sky_dome.js";
// T3 (terrainplan.md) — sky IBL, opt-in ?ibl=on.
import { IblEnvironment, readIblFlag, readIblRefreshMs } from "./ibl_environment.js";
import { CloudOverlay } from "./cloud_overlay.js";
// SKY-4 remainder (2026-10-18 follow-up): the coverage knobs below mark the
// effect as knob-owned (same specifier as cloud_overlay/cloud_volume, so the
// same module instance and the same mark).
import { setCloudCoverageKnob } from "./cloud_storm_look.js";
import {
  acToThree,
  loadDetailTileCache,
  loadTerrainDetailNormalArray,
  setAdapterMaxAnisotropy,
  setAdapterTextureDownscale,
  setAtlasTilePx,
} from "./adapter.js";
import { createNameplateOverlay } from "./hud.js";
import { hudDietOn, makeCanvasCssSize } from "../ui/hud_diet.js";
import { recordRenderedFrame, removeFrameMeter } from "../ui/frame_meter.js";
// Retail target indicator (2026-08-02) — VividTargetIndicator corner
// brackets, replacing the vibe-coded selection torus. See
// scene3d/selection_brackets.js for the acclient.c chain.
import {
  createSelectionBracketOverlay,
  readSelectionIndicatorMode,
} from "./selection_brackets.js";
import { AudioManager } from "./audio/audio_manager.js";
import { emitterPosThree } from "./audio/emitter_position.js";
import { SoundTableCache, audioUrgentFetchEnabled } from "./audio/sound_table_cache.js";
import { createWavePrefetch } from "./audio/wave_prefetch.js";
import { AmbientRuntime } from "./audio/ambient_runtime.js";
import { BakedAmbientSource } from "./audio/baked_ambient_source.js";
import { LandblockLRU, lbKeyFromXY, isNearPlayerLb } from "./landblock_lru.js";
import { getQuality, installQualityOnWindow } from "./quality.js";
import { ACMoons } from "./ac_moons.js";
import { holdForGround } from "./bandwidth_tier.js";
import { installDiag } from "./diag.js";
import { installWebglContextRecovery } from "./webgl_context_recovery.js";
// app-loop-4 — the net watchdog also pumps on the keepalive worker's beat.
import { onKeepaliveBeat } from "./keepalive_worker_client.js";
import { pumpIfStale, PUMP_STALE_HIDDEN_MS, PUMP_STALE_VISIBLE_MS } from "./net_pump_gate.js";
// Wave 15 — opt-in bulk icon preload (?preloadIcons=1). Default OFF.
// Populates the shared `ui/ac_icon_cache.js` cache so subsequent icon
// fetches in inventory/vendor/container/trade/buffs/spell-research
// return synchronously. See docs/wave-15-icon-preload-2026-05-26.md.
// `iconCacheStats` is P0.4/LEAK-03's instrument — see __diag.iconCache below.
import {
  preloadAllIcons as preloadAllIconsShared,
  iconCacheStats,
} from "../ui/ac_icon_cache.js";
// 2026-06-09 — per-LB streaming-bake resilience (terrain/buildings/statics).
// See stream_bake_guard.js: stops a shard-fetch failure from being hammered
// into an OOM crash by the per-position-update ring driver.
import { guardedStreamBake, createStreamGuardState, summarizeStreamBakeWait } from "./stream_bake_guard.js";
// A4 (2026-07-11 s13) — batched 3×3 terrain-ring planner (docs/1120-appendix.md
// A4 / Conflict C2). Pure injected-deps core; the loadTerrainRing facade below
// wraps it. See terrain_ring.js for the ownership + F1-fallback contract.
import { runTerrainRingBatch } from "./terrain_ring.js";
// Far-terrain wave (2026-08-02). S1 = retail range fog (this file only reads
// the flag to decide whether `scene.fog` exists at all); S2/S3 = the Far
// Composite Ring, installed as a SIBLING of terrainGroup so the LRU's
// terrainGroup.children scans never see it. Hard no-op behind ?farTerrain=off.
import { terrainFogEnabled } from "./far_terrain_flags.js";

// 2026-08-03 LOAD FIX — ONE resolver for "does the AC linear distance fog
// ship on?", used at BOTH scene construction (preInit3D) and the atmosphere
// gate (init3D). `parameters.fog` is part of every material's program cache
// key in three, so the two sites MUST agree: when the gate was the only
// writer, scene.fog flipped null→Fog after the rAF loop was already drawing
// and the entire world program set compiled twice (once fogless, once
// fogged). `?fogLerp=on|off` overrides; otherwise follows terrainFogEnabled()
// (i.e. ?farTerrain / ?terrainFog, default ON).
function acFogLerpEnabled() {
  try {
    if (typeof window === "undefined" || !window.location?.search) {
      return terrainFogEnabled();
    }
    const v = new URLSearchParams(window.location.search).get("fogLerp");
    const s = typeof v === "string" ? v.toLowerCase() : null;
    if (s === "on" || s === "1" || s === "true" || s === "yes") return true;
    if (s === "off" || s === "0" || s === "false" || s === "no") return false;
    return terrainFogEnabled();
  } catch (_) {
    return false;
  }
}
import { initFarTerrain, updateFarCoverage } from "./far_terrain.js";
// S15b (2026-07-11) — ?fixedGrid player-centered TERRAIN slot-grid residency
// driver (docs/PLAN-fixed-slot-grid-residency-2026-07-11.md §2, landing §5.3).
// Pure injected-deps core; the loadTerrainRing facade below injects the live
// deps (fetch → runTerrainRingBatch; release → the existing LRU path).
import { FixedSlotGrid, EdgeParkScheduler, FIXED_GRID_TERRAIN_RADIUS } from "./fixed_grid.js";
// Terrain-VFX spine (Wave 0B — docs/2026-07-31-terrain-vfx-plan.md §2.2). Owns
// the per-landblock spawn/despawn lifecycle for every terrain effect family so
// none of them touches landblock_lru.js or fixed_grid.js. THREE is INJECTED
// (the module imports no three), and it installs its own park/unpark/evict
// hooks by CHAINING onto terrain_batch.js's — never clobbering them.
import { initTerrainVfx, terrainVfxNoteLandblockMesh } from "./terrain_vfx.js";
import { createWeatherSystem } from "./weather/weather_system.js";
import { createUnderwaterSubmersionRenderer } from "./underwater_submersion.js";
import { wireframeFlagOn } from "./wireframe_flag.js";
// Terrain-VFX family §3.1 GRASS (Wave 1A). Registers a camera-scoped provider
// with the spine above — but ONLY under `?terrainGrass=on`: with the flag off
// initTerrainGrass registers nothing, so a bare-default boot is byte-identical
// (it does not even trigger the spine's on-demand terrain-oracle import).
import { initTerrainGrass } from "./terrain_grass.js";
// Tier-2 particle upgrade (2026-10-10): the ambient GPU fields (a camera-scope
// terrain-VFX provider; registers nothing unless `?fxFields` is on — high / ultra).
import { initFxFields } from "./vfx/fx_fields.js";
// Terrain SAND family (Wave 1B, plan §3.2) — streamers + dust devils. Same
// injected-THREE contract as the spine above; the grain sparkle is a terrain
// fragment-shader term and needs no import here. `initTerrainSand` returns null
// (registering nothing) unless `?terrainSand=on`.
import { initTerrainSand } from "./terrain_sand.js";
// Terrain SNOW/ICE family (Wave 2A, plan §3.4) — slope-biased spindrift ribbons
// + persistent footprints. The crystal sparkle and the ice material treatment
// are terrain fragment-shader terms and need no import here. Same injected-THREE
// contract as the spine. `initTerrainSnow` returns null (registering nothing)
// unless `?terrainSnow=on` or `?terrainIce=on`.
import { initTerrainSnow } from "./terrain_snow.js";
// Terrain VOLCANO/OBSIDIAN family (Wave 2B, plan §3.6) — heat-haze state +
// landblock-scoped ember vents. Same injected-THREE contract; the heat-shimmer
// EFFECT itself is constructed inside `atmosphere_pipeline.js` (it must go into
// the EXISTING EffectPass, never a new pass) and the crack glow + obsidian
// specular are terrain fragment-shader terms, so neither needs an import here.
// `initTerrainVolcano` returns null (registering nothing) unless
// `?terrainVolcano=on`.
import { initTerrainVolcano } from "./terrain_volcano.js";
// 2026-10-23 — OBSIDIAN (split out of the volcano family: code 6 is volcanic
// glass, not lava). Its effect is a terrain-shader block; this registers the
// live-knob provider and `window.__terrainObsidian` under `?terrainObsidian=on`.
import { initTerrainObsidian } from "./terrain_obsidian.js";
import { initDesertHaze } from "./terrain_desert_haze.js";
import { initWaterfallsVfx } from "./terrain_waterfalls.js";
import { initSpiresVfx } from "./terrain_spires_vfx.js";
// Terrain DIRT/MUD family (Wave 3B, plan §3.7) — footfall dust puffs + mud
// prints + the dry dust haze. The mud dent/darkening and the wet-mud sheen are
// terrain fragment-shader terms and need no import here; the puff trigger is the
// `Sound.Footstep1/2` animation hook in `entities.js`, which calls the
// `scene3d.onTerrainFootfall` property THIS module installs. Same injected-THREE
// contract as the spine. `initTerrainDirt` returns null (registering nothing)
// unless `?terrainDirt=on`.
import { initTerrainDirt } from "./terrain_dirt.js";
// Terrain SWAMP/MARSH family (Wave 3A, plan §3.5) — the shared camera-scoped
// ground fog (`scene3d/ground_fog.js`, which snow/volcano compose later) plus
// landblock-scoped marsh-gas vents and the GROUND anchor source for the
// existing firefly/pollen components. Same injected-THREE contract; nothing in
// this family touches the terrain fragment shader. `initTerrainSwamp` returns
// null (registering nothing) unless `?terrainSwamp=on`.
import { initTerrainSwamp } from "./terrain_swamp.js";
// Terrain ROCK/BARREN family (Wave 4A, plan §3.3) — the camera-scoped opaque,
// LIT pebble/rubble scatter (the one scatter field in the programme that is not
// an additive veil, so it reads the sky snapshot for its AC sun/ambient term)
// plus the grey grit streamers. Same injected-THREE contract; nothing in this
// family touches the terrain fragment shader. The family master is DEFAULT ON
// at high / ultra since 2026-10-19 (ahead of its 1070 eye test); at low / mid,
// or under `?terrainRock=off`, `initTerrainRock` returns null (registering
// nothing).
import { initTerrainRock } from "./terrain_rock.js";
import { initShoreScatter } from "./terrain_shore.js";
import { readLightClampRetailFlag, VFX_GLOBALS } from "./materials.js";
import { readParticleEnv } from "./vfx/particle_env.js";
import { pipelineStageEnabled, pipelinePrereqConflicts, pipelineFlagIsOn } from "./pipeline_flags.js";

// streamFix (2026-07-02, town-portal streaming): default-ON master gate for the
// already-baked FAST-PATH in the three per-LB loaders below (`?streamFix=off`
// escapes back to the pre-fix scheduling). Root cause it closes (measured on
// the 1070, 12-town @telepoi circuit): the position-update streamer fires
// NINE 3×3 loadTerrainForLandblock calls + loadStatics + loadBuildings per
// local position update with the per-domain baked-Set idempotency check
// INSIDE the async baker — i.e. PAST guardedStreamBake's synchronous
// in-flight claim. The first 6 already-baked terrain no-ops claimed ALL
// STREAM_BAKE_DEFAULT_MAX_IN_FLIGHT=6 guard slots within the same task
// (their null-resolutions only clear at the next microtask checkpoint), so
// the same-frame PVS stream-queue tick read `inFlight=6 >= target` and fired
// NOTHING — 51/51 checks blocked while idle at Holtburg, and every
// world_stream statics/buildings fire was cap-skipped the same way. With
// position self-echoes (~12.8/s) arriving at least as fast as the PVS
// throttle (10 Hz), the whole streaming system starved — the "by the third
// town nothing loads" report. The fix: consult the per-domain baked Set
// BEFORE claiming a guard slot, so idempotent re-fires never consume the
// global bake budget. LRU recency for re-touched baked LBs is preserved via
// landblockLru.touch() (tickEviction already refreshes the player 3×3 floor
// every frame).
const STREAM_FIX_ENABLED = (() => {
  try {
    const v = new URLSearchParams(window.location?.search || "").get("streamFix");
    return v !== "off" && v !== "0" && v !== "false";
  } catch (_) {
    return true;
  }
})();

// A4 (2026-07-11 s13): default-ON gate for the batched 3×3 terrain-ring
// facade (loadTerrainRing). ?terrainRingBatch=off|0|false restores the 9-solo
// loadTerrainForLandblock loop (one single-element fetch_landblock_heightmaps
// per LB). See docs/1120-appendix.md §1 A4.
const TERRAIN_RING_BATCH_ENABLED = (() => {
  try {
    const v = new URLSearchParams(window.location?.search || "").get("terrainRingBatch");
    return v !== "off" && v !== "0" && v !== "false";
  } catch (_) {
    return true;
  }
})();

// S15b (2026-07-11): ?fixedGrid player-centered terrain slot-grid residency
// driver. DEFAULT-ON since the S16 flip (2026-07-11) — the A/B soak
// (battery-s16soak-20260711T154025Z: paired 62-POI median delta 0 ms
// teleport-parity, 12/12 live shifts, steady-state zero terrain work, deaths
// 3v3 arm-equal) cleared the plan §4 flip gates; the 1070 seam/LOD eye-test is
// still owed but the `?fixedGrid=off` escape covers the interim. Reader mirrors
// FIXED_GRID_PARK_ENABLED's default-ON shape: absent → ON; only the explicit
// off-spellings (off/0/false) disable (that is the escape restoring the pre-S15
// path). Accepts 1/on/true as explicit-on for symmetry. See
// docs/PLAN-fixed-slot-grid-residency-2026-07-11.md.
const FIXED_GRID_ENABLED = (() => {
  try {
    const v = new URLSearchParams(window.location?.search || "").get("fixedGrid");
    return v !== "off" && v !== "0" && v !== "false";
  } catch (_) {
    return true;
  }
})();
// ?diag=1 AND ?fixedGrid on → the grid periodically asserts its resident record
// against terrainBakedLbs and warns loudly on divergence (plan §2). Cheap; only
// runs on steady (no-move) ticks and only when both flags are set.
const FIXED_GRID_DIAG = (() => {
  try {
    return new URLSearchParams(window.location?.search || "").get("diag") === "1";
  } catch (_) {
    return false;
  }
})();

// S15c (2026-07-11): sub-escape for the fixedGrid vacated-edge PARK wiring.
// ONLY meaningful when ?fixedGrid is on (the scheduler is constructed only under
// FIXED_GRID_ENABLED). DEFAULT-ON-WITHIN-fixedGrid per the house footgun rule:
// absent → on; only the explicit off-spellings (off/0/false) disable. This lets
// the A/B soak isolate the grid RESIDENCY change (S15b) from the grid+PARK
// change (S15c): park alters reclaim timing + park-pool size, a distinct risk
// surface worth its own on/off. `?fixedGrid=1&fixedGridPark=off` = S15b behavior
// exactly (releaseEdge no-op, LRU positional eviction owns the trailing edge).
const FIXED_GRID_PARK_ENABLED = (() => {
  try {
    const v = new URLSearchParams(window.location?.search || "").get("fixedGridPark");
    return v !== "off" && v !== "0" && v !== "false";
  } catch (_) {
    return true;
  }
})();
// B1 (2026-07-24, S18 owed item / stream-soak): sealed-aware fixedGrid terrain
// gate. Inside a SEALED dungeon (cells.js publishes `_sealedEvictLbKey`) the
// outdoor ring is culled AND the sealed-evict LRU reclaims it — yet today the
// slot grid keeps shifting/re-fetching that terrain every crossing (fighting
// the LRU), which is pure main-thread waste in exactly the portal-only hubs
// where the 8GB rig is already saturated. When sealed, FREEZE the grid (skip
// update/fetch/assert); on the sealed→outdoor transition force a full re-seed
// (center=null) because the LRU evicted our terrain while we were frozen, so a
// plain shift would leave interior holes (fixed_grid.js header divergence note).
// DEFAULT-ON-WITHIN-fixedGrid with an explicit off escape (house footgun rule).
const FIXED_GRID_SEALED_FREEZE = (() => {
  try {
    const v = new URLSearchParams(window.location?.search || "").get("fixedGridSealedFreeze");
    return v !== "off" && v !== "0" && v !== "false";
  } catch (_) {
    return true;
  }
})();
// Hysteresis dwell before the vacated edge is parked (EdgeParkScheduler). ~one
// LB crossing so a zig-zag over a boundary re-adopts (cancels) instead of
// park/unpark-storming (the session-11 sealedKeepRing failure class); a
// committed walk-away parks after this window. Not URL-exposed (kept off the
// flag surface); the scheduler takes it as an injected dep so tests can vary it.
const FIXED_GRID_PARK_HYSTERESIS_MS = 2000;
// Post-crossing grace for the ?diag=1 derived-view assert (docs/1123.md §3):
// an `unbacked` block LB seen within this window of a seed/teleport/shift is the
// async bake catching up, classified transient (counted, not warned) so a full
// diag battery can gate on "0 non-transient warns". Anything still unbacked past
// it — or any untracked/offBlock — stays loud.
const FIXED_GRID_DIAG_GRACE_MS = 3000;

// Extract the lb-keys with an in-flight TERRAIN bake from the stream guard's
// in-flight set (keys shaped `terrain:<decimal lbKey>` — stream_bake_guard.js /
// landblock_lru.js `_hasInFlightBake`). Feeds the fixedGrid derived-view
// assertion so a just-dispatched (not-yet-baked) edge LB isn't mis-flagged as
// an over-claim. Returns null when the guard isn't wired (unit/capture paths).
/**
 * F3 (2026-08-03) — `?targetFps=N` pacing delay, in ms.
 *
 * The budget must be charged against the previous frame's START, not against
 * the previous `scheduleNext()` call: the gap between two scheduleNext calls
 * is `delay + work`, so subtracting it charged the sleep to itself and the
 * pacer alternated `I` / `0` delays (measured average period `(I + work)/2` —
 * `?targetFps=10` ran at ~17 fps with a 6× frame-time sawtooth).
 *
 * `lastFrameStartMs === null` (boot, and the post-context-loss `onResume`
 * baseline reset) ⇒ 0, i.e. schedule immediately and let the cadence establish
 * from the next frame — the pre-fix behaviour for that case.
 * Pure: exported only so the unit harness can drive it.
 */
export function pacerDelayMs(frameIntervalMs, lastFrameStartMs, nowMs) {
  if (!(frameIntervalMs > 0)) return 0;
  if (lastFrameStartMs === null || !Number.isFinite(lastFrameStartMs)) return 0;
  return Math.max(0, frameIntervalMs - (nowMs - lastFrameStartMs));
}

/**
 * The pace of a cap set at runtime (`window.__setFrameCap` — the VTank
 * profile's EnableFPSLimit, 2026-10-19). The exact pacer above sleeps a cap at
 * the display's own rate (60 fps on a 60 Hz screen) for one whole refresh, so
 * the timer lands just past the next vsync and every frame waits one more —
 * 30 fps. The URL cap (?targetFps, which tooling measures with) keeps the exact
 * pacer; a runtime cap runs this gate instead.
 *
 * 2026-10-20 (improvement hunt recent-rynth-diff-3): a timeline gate replaces
 * the 10-19 soft sleep (`softCapDelayMs`: the exact delay minus 4 ms, then
 * rAF). That sleep was exact only where the refresh period divides the
 * interval; elsewhere its wake-up missed the vsync before the target, so a 60
 * cap ran 37.5 fps on 75 Hz, 50 on 100 Hz, 72 on 144 Hz and 55 on 165 Hz (a 30
 * cap: 25 / 25 / 28.8 / 27.5). Now requestAnimationFrame runs every refresh
 * while a runtime cap is set (init3D scheduleNext → softCapTick), and each
 * callback asks `shouldRender(ts, intervalMs)` before any frame work:
 *   - skip the refresh while ts < due - half a refresh;
 *   - after a render, due = max(due + I, ts - I): the timeline moves one
 *     interval per frame, so the average is the cap on any refresh rate (60 on
 *     75 / 100 / 144 / 165 Hz), and a stall carries at most one interval of
 *     catch-up, never the whole stall;
 *   - a cap within SOFT_CAP_LOCK_TOLERANCE of a whole number n of refreshes
 *     (60 or 30 on 60 / 120 / 240 Hz — and on a 59.94 or 120.05 Hz screen)
 *     re-anchors on the vsync it rendered instead, due = ts + n refreshes: the
 *     screen's own rate / n, every gap exactly n refreshes, as the 10-19 sleep
 *     gave there. A bare timeline beats against a screen a hair off its
 *     nominal rate — at the default 60 cap, one doubled or halved gap every
 *     20-60 s, and a run of them while rAF jitter straddles the threshold.
 * The refresh period is measured from the rAF deltas the gate sees: an EMA over
 * single-refresh deltas; two clearly shorter deltas within 8 calls re-seed it
 * down (the first sample was a multi-refresh gap after a long frame — a lone
 * short one is jitter), 32 longer ones in a row re-seed it up (the window moved
 * to a slower screen). Before the first delta the gate runs the timeline with
 * no slack. A change of interval (the 60 ↔ 30 focus switch, the portal
 * tunnel's 30 fps pace) keeps the phase: due moves by the difference. A gap of
 * 250 ms or more between calls starts a new timeline (renders at once).
 * Pure: exported for the unit harness (tests/frame_cap.test.mjs).
 */
export const SOFT_CAP_LOCK_TOLERANCE = 0.02;
export function createSoftCapGate() {
  let due = null; // the rAF time the next frame is due (null: render the next call)
  let dueIntervalMs = 0; // the interval `due` was laid with
  let lastTs = null; // the previous call's rAF time
  let periodMs = 0; // the measured refresh period (0: not yet)
  let longRun = 0; // multi-refresh deltas in a row
  let shortWindow = 0; // calls left in which a second short delta re-seeds the period
  let lockN = 0; // refreshes per frame while locked (0: on the timeline)
  return {
    /** Render on this rAF callback (`ts`, ms) under a cap of `intervalMs`? */
    shouldRender(ts, intervalMs) {
      if (!(intervalMs > 0) || !Number.isFinite(ts)) return true;
      if (lastTs !== null) {
        const d = ts - lastTs;
        if (d >= 250) {
          due = null; // a hidden tab, a long hitch, a cap set again after a stretch uncapped
        } else if (d > 0.5) {
          if (periodMs === 0) {
            periodMs = d;
          } else if (d < periodMs * 0.7) {
            longRun = 0;
            if (shortWindow > 0) {
              periodMs = d;
              shortWindow = 0;
            } else {
              shortWindow = 8;
            }
          } else {
            if (shortWindow > 0) shortWindow -= 1;
            if (d < periodMs * 1.4) {
              periodMs += (d - periodMs) / 8;
              longRun = 0;
            } else if (++longRun >= 32) {
              periodMs = d;
              longRun = 0;
            }
          }
        }
      }
      lastTs = ts;
      if (due !== null && intervalMs !== dueIntervalMs) due += intervalMs - dueIntervalMs;
      dueIntervalMs = intervalMs;
      if (due !== null && ts < due - periodMs / 2) return false;
      const n = periodMs > 0 ? Math.round(intervalMs / periodMs) : 0;
      if (n >= 1 && Math.abs(intervalMs - n * periodMs) <= SOFT_CAP_LOCK_TOLERANCE * intervalMs) {
        lockN = n;
        due = ts + n * periodMs;
      } else {
        lockN = 0;
        due = due === null ? ts + intervalMs : Math.max(due + intervalMs, ts - intervalMs);
      }
      return true;
    },
    /** Diagnostics (`window.__softCapGateState()`). */
    state() {
      return { periodMs, lockN, due, intervalMs: dueIntervalMs };
    },
  };
}

function terrainInFlightLbKeys(streamGuardState) {
  const inFlight = streamGuardState?.inFlight;
  if (!(inFlight instanceof Set) || inFlight.size === 0) return null;
  const out = new Set();
  for (const s of inFlight) {
    if (typeof s === "string" && s.startsWith("terrain:")) {
      const n = Number.parseInt(s.slice("terrain:".length), 10);
      if (Number.isFinite(n)) out.add(n >>> 0);
    }
  }
  return out;
}

const METERS_PER_LANDBLOCK = 192.0;
// HOLTBURG_X / HOLTBURG_Y retired (spawn-driven-boot): no landblock is special
// at boot — the world streams around the player's real spawn LB.
// 2026-08-03 residency #9 + #12 — the ring radii that used to live here
// (STATICS_RING_RADIUS / BUILDINGS_RING_RADIUS / PVS_RING_RADIUS, three
// hand-tuned IIFEs with three unrelated defaults) now derive from ONE base
// policy constant in `./residency.js`. Imported at the top of this file as:
//
//   PVS_RING_RADIUS   = base       (5) — the player-centered prefetch/bake ring
//                                       published as `scene3d.pvsRingRadius`
//                                       and consumed by cells.js's
//                                       `tickPvsLoadExpansion`. THIS is the
//                                       client's draw distance.
//   LRU_SIZING_RADIUS = base + 1   (6) — the landblock-LRU cap input (`ringMax`
//                                       at the LRU construction below), i.e.
//                                       max(?staticsRadius, ?buildingsRadius,
//                                       PVS_RING_RADIUS). Anti-thrash margin,
//                                       NOT a draw distance.
//
// Defaults are byte-identical to the pre-fold values (ring 5, lbCap 203) and
// every URL flag keeps its exact previous grammar — `?pvsRingRadius`,
// `?staticsRadius`, `?buildingsRadius` and `?agentic=low` all still parse and
// still land on the same derived value. residency.js carries the full history
// (the retired Holtburg boot ring, the 2026-06-20 barren-wilderness fix, the
// 2026-06-22 ceiling raise to 12) that used to be transcribed here.
//
// WARNING: `?staticsRadius` / `?buildingsRadius` are NOT statics/buildings draw
// distance any more. The eager boot ring they sized was retired in
// `docs/2026-06-30-spawn-driven-boot-retire-holtburg-ring.md`; their only
// surviving effect is widening (or, via `?agentic=low`, shrinking) the LRU cap.
// Statics and buildings stream on the PVS ring like everything else.

// 2026-05-21 cold-boot Phase G (eager-init) — session-independent
// scene3d bootstrap. Runs during page-init while the user is still
// reading the login form, so the renderer + atmosphere LUTs + detail
// tiles are warm by the time the post-Connect `init3D` opens.
//
// Cuts ~10s off the cold-boot gap between the 2nd Connect and phase7.2
// buildings by overlapping renderer + quality + detail-tile +
// atmosphere-LUT-load with the handshake + character-select round-trip.
//
// What lives here (session-independent):
//   - canvas sizing + WebGLRenderer (incl. pixelRatio + anisotropy)
//   - quality preset + URL flag parsing (shadows / forceDetail / etc.)
//   - shadow / CSM setup
//   - scene + worldRoot + group placeholders + hello-cube
//   - sceneLighting (sun + ambient + lightsGroup)
//   - PerspectiveCamera + resize listener + render-scale setter
//   - atmosphereRuntimePromise (LUT load — runs concurrent with the
//     post-Connect phase7 streaming once `init3D` resumes)
//   - detailTileCache + terrainDetailNormalArray (async asset loads
//     gated on quality flags)
//
// What stays in init3D (session/wasm-dependent):
//   - terrain/buildings/statics/envCells bake (needs wasmExports)
//   - entity manager + camera switcher (needs sessionHandle accessor)
//   - audio manager / sound table cache / ambient runtime (needs wasm)
//   - sky dome / cloud overlay / atmosphere lights+sky (touches the
//     init3D-scoped `liveScene3d`)
//
// The returned handle plugs back into `init3D(canvas, sessionHandle,
// wasmExports, preInitHandle)`. When preInitHandle is null/undefined
// `init3D` calls `preInit3D(canvas)` itself so the existing single-
// argument call sites (Phase 7.0 hello-cube capture, etc.) keep
// working unchanged.
// Problem-B measurement (?renderDiag=on) — per-frame snapshot of the real GPU/
// scene cost to `window.__diag.render`, the "measure first" enabler. Most
// load-bearing field is `programs` (renderer.info.programs.length, the compiled
// shader-program count): it is the DIRECT Problem-A signal — with ?lightPool=on
// it must stay FLAT across a monster's spell cast instead of climbing (each
// climb = the per-type-light-count relink that freezes the frame). `sceneNodes`
// / `meshNodes` are the Problem-B traversal + draw-candidate signals. NOTE:
// `calls`/`triangles` reflect the LAST render pass; under the atmosphere
// composer that is the post pass, so for an accurate draw-call TOTAL run with
// ?atmosphere=off. Zero overhead unless the flag is set.
let _renderDiagArmed;
let _diagFrameCalls = 0;
let _diagFrameTris = 0;
let _diagCensusTick = 0;
let _diagLastNodes = 0;
let _diagLastMeshes = 0;
function _ensureRenderDiagAccumulator(renderer) {
  if (!renderer || renderer.__hbDiagWrapped || typeof renderer.render !== "function") return;
  const origRender = renderer.render;
  renderer.render = function hbDiagAccumRender() {
    const r = origRender.apply(this, arguments);
    const ri = this.info && this.info.render;
    if (ri) {
      _diagFrameCalls += ri.calls | 0;
      _diagFrameTris += ri.triangles | 0;
    }
    return r;
  };
  Object.defineProperty(renderer, "__hbDiagWrapped", { value: true, configurable: true });
}
function recordRenderDiag(renderer, scene) {
  recordRenderedFrame();
  // ?vfxGauge=on (build-spec §11.7) — close the T_cpu/T_gpu window opened by
  // vfxGaugeBeginFrame just before the render submission. Independent of the
  // ?renderDiag flag below; itself a no-op when ?vfxGauge is off (so this line
  // adds zero cost on the normal render path).
  vfxGaugeEndFrame(renderer);
  // render-perf-1 (program_retention.js, default ON, ?programRetain=off): hold
  // one extra reference on each WebGLProgram linked since the last frame so a
  // material dispose never makes three destroy (and later relink) it. Rides
  // this shared render tail; one array/length/tail compare when nothing new.
  // Also publishes __diag.programs (relinks counted with the flag off too).
  retainNewPrograms(renderer);
  // fps wave 2 (uniform_bind_patch.js): re-adopt three's programs array after
  // a context restore. One identity compare per frame.
  uniformBindPatchTick(renderer);
  if (_renderDiagArmed === undefined) {
    try {
      _renderDiagArmed =
        typeof window !== "undefined" &&
        /(?:^|[?&])renderDiag=(on|1|true|yes)(?:&|$)/i.test(window.location.search);
    } catch (_) {
      _renderDiagArmed = false;
    }
  }
  if (!_renderDiagArmed || !renderer || !renderer.info) return;
  _ensureRenderDiagAccumulator(renderer);
  try {
    if ((_diagCensusTick++ % 15) === 0 && scene && typeof scene.traverse === "function") {
      let nCount = 0;
      let mCount = 0;
      scene.traverse((o) => {
        nCount += 1;
        if (o.isMesh || o.isInstancedMesh || o.isBatchedMesh) mCount += 1;
      });
      _diagLastNodes = nCount;
      _diagLastMeshes = mCount;
    }
    const nodes = _diagLastNodes;
    const meshes = _diagLastMeshes;
    if (!window.__diag) window.__diag = {};
    const info = renderer.info;
    // `calls` counts a BatchedMesh multidraw as ONE call however many ranges it
    // carries (ANGLE/D3D11 draws them one by one on the GPU-process thread). The
    // batched_runs.js totals give this frame's real range counts: `subDraws` =
    // ranges three was asked to draw, `issuedSubDraws` = ranges sent after
    // ?batchedRuns regrouped them (equal with the flag off).
    const br = batchedRunsFrameTotals();
    const totalCalls = _diagFrameCalls > 0 ? _diagFrameCalls : (info.render?.calls ?? 0);
    const totalTris = _diagFrameTris > 0 ? _diagFrameTris : (info.render?.triangles ?? 0);
    _diagFrameCalls = 0;
    _diagFrameTris = 0;
    window.__diag.render = {
      ts:
        typeof performance !== "undefined" && performance.now
          ? performance.now()
          : 0,
      calls: totalCalls,
      triangles: totalTris,
      programs: Array.isArray(info.programs) ? info.programs.length : 0,
      geometries: info.memory?.geometries ?? 0,
      textures: info.memory?.textures ?? 0,
      sceneNodes: nodes,
      meshNodes: meshes,
      batchedCalls: br.batchedCalls,
      subDraws: br.subDraws,
      issuedSubDraws: br.issued,
    };
  } catch (_) {
    /* a diagnostic must never break the frame */
  }
}

// ── Visual-Behavior Suite — ?vfxGauge=on tick instrumentation (build-spec
// §11.7, the gauge Half-B Timing-Meter runtime hook). Wraps the render tick
// (tickPerFrame → renderer.render → recordRenderDiag) with a T_cpu
// performance.now() pair + a T_gpu source: (1) EXT_disjoint_timer_query_webgl2
// if present, (2) a gl.finish() fence (perturbs the pipeline — gauge-only),
// (3) else N/A. Exposes the numbers on window.__diag.vfxGauge.
//
// CRITICAL (build-spec §11.7): ZERO cost when unarmed. The whole apparatus
// sits behind ONE lazy module flag (mirrors `_renderDiagArmed` above). When
// ?vfxGauge is off, vfxGaugeBeginFrame/vfxGaugeEndFrame return on their first
// line and the normal render path is byte-IDENTICAL (no timestamp, no GL call,
// no allocation). The timing numbers are 1070-only meaningful — on SwiftShader
// they are reported but flagged software-GL (the C# Half-A is the CI gate).
let _vfxGaugeState; // undefined = not yet probed; null = disarmed; object = armed
function _vfxGaugeArm(renderer) {
  if (_vfxGaugeState !== undefined) return _vfxGaugeState;
  let armed = false;
  try {
    armed =
      typeof window !== "undefined" &&
      /(?:^|[?&])vfxGauge=(on|1|true|yes)(?:&|$)/i.test(window.location.search);
  } catch (_) {
    armed = false;
  }
  if (!armed) {
    _vfxGaugeState = null;
    return null;
  }
  // Probe the GPU-time source ONCE (only when armed → zero cost when off).
  let gl = null,
    timerExt = null,
    useFence = false;
  try {
    gl = renderer && renderer.getContext ? renderer.getContext() : null;
    if (gl && typeof gl.getExtension === "function") {
      timerExt = gl.getExtension("EXT_disjoint_timer_query_webgl2");
    }
    // ?vfxGaugeFence=on opts into the gl.finish() fence when no timer query
    // exists. It perturbs the async-submit pipeline so it is OPT-IN only.
    if (!timerExt) {
      useFence =
        /(?:^|[?&])vfxGaugeFence=(on|1|true|yes)(?:&|$)/i.test(
          window.location.search
        );
    }
  } catch (_) {
    /* leave source as N/A */
  }
  let gpuSource = "n/a";
  if (timerExt) gpuSource = "timerQuery";
  else if (useFence) gpuSource = "fence";
  _vfxGaugeState = {
    gl,
    timerExt,
    useFence,
    gpuSource,
    query: null, // ACTIVE query (begun this frame, not yet ended)
    pending: null, // ENDED query awaiting its async result (F6)
    tCpuStart: 0,
    tCpuMs: 0,
    tGpuMs: -1, // -1 = not-yet / N/A
    frames: 0,
  };
  try {
    // eslint-disable-next-line no-console
    console.log(
      `[vfx-gauge] ?vfxGauge=on — T_gpu source: ${gpuSource}` +
        (gpuSource === "n/a"
          ? " (no timer query; add ?vfxGaugeFence=on for a gl.finish fence — perturbs)"
          : "")
    );
  } catch (_) {
    /* logging must never break boot */
  }
  return _vfxGaugeState;
}

function vfxGaugeBeginFrame(renderer) {
  const s = _vfxGaugeArm(renderer);
  if (!s) return; // disarmed → byte-identical render path, ZERO cost
  try {
    s.tCpuStart =
      typeof performance !== "undefined" && performance.now
        ? performance.now()
        : 0;
    // F6: begin only when nothing is active AND nothing is still awaiting a
    // result — one query in flight at a time keeps begin/end strictly paired.
    if (s.timerExt && s.gl && !s.query && !s.pending) {
      // Begin a GPU timer query around this frame's submission.
      const q = s.gl.createQuery();
      s.gl.beginQuery(s.timerExt.TIME_ELAPSED_EXT, q);
      s.query = q;
    }
  } catch (_) {
    /* a gauge must never break the frame */
  }
}

function vfxGaugeEndFrame(renderer) {
  const s = _vfxGaugeState;
  if (!s) return; // disarmed (or not yet probed) → nothing to do
  try {
    if (s.timerExt && s.gl) {
      // F6 (2026-08-03): end ONLY the query this frame actually began. The old
      // shape ended on every frame `s.query` was non-null — but `s.query` was
      // only cleared once a result landed (1-2 frames later), so the in-between
      // frames issued an unmatched `endQuery` = GL INVALID_OPERATION every
      // other frame, and the number reported spanned an unknown frame count.
      if (s.query) {
        s.gl.endQuery(s.timerExt.TIME_ELAPSED_EXT);
        s.pending = s.query;
        s.query = null;
      }
      // Poll the ENDED query on LATER frames (results are async — never block).
      if (s.pending) {
        const available = s.gl.getQueryParameter(
          s.pending,
          s.gl.QUERY_RESULT_AVAILABLE
        );
        const disjoint = s.gl.getParameter(s.timerExt.GPU_DISJOINT_EXT);
        if (available || disjoint) {
          // A disjoint invalidates the timing — drop it rather than report it
          // (and rather than leak the query object, which the old code did).
          if (available && !disjoint) {
            s.tGpuMs = s.gl.getQueryParameter(s.pending, s.gl.QUERY_RESULT) / 1e6;
          }
          s.gl.deleteQuery(s.pending);
          s.pending = null;
        }
      }
    } else if (s.useFence && s.gl) {
      // Fence fallback — gl.finish() blocks until the GPU drains this frame,
      // so (now − cpuStart) ≈ max(T_cpu, T_gpu). Perturbs; gauge-only, opt-in.
      s.gl.finish();
      s.tGpuMs =
        (typeof performance !== "undefined" && performance.now
          ? performance.now()
          : 0) - s.tCpuStart;
    }
    s.tCpuMs =
      (typeof performance !== "undefined" && performance.now
        ? performance.now()
        : 0) - s.tCpuStart;
    s.frames += 1;
    if (!window.__diag) window.__diag = {};
    window.__diag.vfxGauge = {
      armed: true,
      gpuSource: s.gpuSource,
      tCpuMs: s.tCpuMs,
      tGpuMs: s.tGpuMs, // -1 when N/A / not-yet-available
      frames: s.frames,
      // SwiftShader has no representative GPU clock — flag it loudly so a
      // reader never mistakes a software-GL number for a 1070 measurement.
      note:
        s.gpuSource === "n/a"
          ? "T_gpu N/A — no timer query (Half-A C# estimator is the CI gate; timing is 1070-only)"
          : "timing is 1070-only meaningful; SwiftShader GPU clock is not representative",
    };
  } catch (_) {
    /* a gauge must never break the frame */
  }
}

// 2026-08-05 — `?msaa`, DEFAULT 2. This is the OTHER half of the `_canvasMsaa`
// note in preInit3D: dropping canvas MSAA on 08-01 was correct (it multisampled
// a framebuffer that only receives fullscreen quads) but it left the world with
// no antialiasing at all, because geometry renders into the composer's render
// targets. So request the samples THERE — pmndrs
// `EffectComposer({ multisampling: N })` sets `samples` on both ping-pong RTs
// (postprocessing 6.39 build/index.js:927 createBuffer -> :1139
// `renderTarget.samples = multisampling`, and outputBuffer is a clone).
//
// Depth survives the resolve: three r184 blits DEPTH_BUFFER_BIT (and stencil
// when `resolveStencilBuffer`) alongside colour whenever `resolveDepthBuffer`
// is set, which is its default — so the shared DepthTexture the cloud overlay
// and ground fog sample keeps getting real depth. Stencil composes with
// `?portalStencil` for the same reason.
//
// 2 samples is the deliberate default rather than 4: at HalfFloat the two
// ping-pong RTs are the biggest allocation in the frame, and 2x buys the
// large majority of the visible edge cleanup for half the multisample store
// and half the resolve bandwidth of 4x.
//
// `?msaa=0` / `off` / `false` / `no` disables; `?msaa=4` (or 8) raises it.
// The `low` preset still wins — `quality.flags.antialias` is false there and
// gates the value handed to the pipeline (see the createAtmospherePipeline
// call in init3D).
//
// MODULE SCOPE ON PURPOSE: the canvas twin lives in `preInit3D` (it feeds the
// WebGLRenderer ctor), but the composer is built in `init3D` — a separate
// function. The first cut declared this next to `_canvasMsaa` and the pipeline
// init died with `ReferenceError: _msaaSamples is not defined`, caught by the
// `[sky-k.2/k.3]` warn, i.e. the whole atmosphere pipeline silently fell back
// to the degraded direct-to-canvas path. Keep it callable from both.
function msaaSampleCount() {
  try {
    const v = new URLSearchParams(window.location.search).get("msaa");
    if (v == null || v === "") return 2;
    const t = String(v).toLowerCase();
    if (t === "off" || t === "false" || t === "no") return 0;
    const n = Number(t);
    // A garbled value must not silently disable AA — fall back to the default.
    if (!Number.isFinite(n) || n < 0) return 2;
    return Math.min(8, n | 0);
  } catch (_) {
    return 2;
  }
}

// models-camera-2 (2026-10-13) — `?retailFov`, DEFAULT ON since 2026-10-19
// (flipped ahead of its 1070 eye test, which is still owed); `?retailFov=off`
// (or 0/false/no) keeps the fixed 60° vertical FOV byte-identical to the
// pre-flip build. Retail derives fovY from the Render.FieldOfView preference
// (`m_fGameFOV / (aspect - 0.1)`, SmartBox draw acclient.c:144897 — see
// camera_math.retailVerticalFovDeg). Module scope for the same reason as
// msaaSampleCount: the camera is built in preInit3D, the resize handler that
// re-derives it lives in init3D.
const RETAIL_FOV_ON = retailFovEnabled(
  typeof window !== "undefined" ? window.location?.search : "",
);
let _retailGameFovDeg = RETAIL_GAME_FOV_DEFAULT_DEG;

/** Saved Camera-tab Field of View (`holtburger_camera_v1`), sanitised. */
function storedGameFovDeg() {
  try {
    if (typeof localStorage === "undefined") return RETAIL_GAME_FOV_DEFAULT_DEG;
    const raw = localStorage.getItem("holtburger_camera_v1");
    return clampGameFovDeg(raw ? JSON.parse(raw)?.fieldOfView : undefined);
  } catch (_) {
    return RETAIL_GAME_FOV_DEFAULT_DEG;
  }
}

export async function preInit3D(canvas) {
  // 2026-05-23 — install window.__diag observability surface eagerly so
  // every spawn from the autoLogin handshake onwards is captured. The
  // hooks in entities.js are optional-chained against window.__diag so
  // pre-install spawns become no-ops (rare; the autoLogin spawn fires
  // after preInit3D in the typical boot path).
  installDiag();

  // Canvas sizing — index.html's <canvas> has width="512" height="512"
  // as an attribute fallback for the 2D path's pixel-art look. For
  // the 3D path we override to a viewport-relative size so the world
  // actually fills the screen instead of rendering into a 512px square
  // that gets lost on a 4K display.
  //
  // Pick min(viewport - chrome, sensible cap) so:
  //   - The canvas grows to fill the visible area on big screens.
  //   - We cap at 1920×1080 in CSS pixels so the GPU isn't asked to
  //     fill 4K natively (the wasm bundle + three.js already strain
  //     mid-range GPUs at higher res).
  //   - devicePixelRatio caps at 2 so HiDPI screens don't quadruple
  //     the draw cost.
  // 2026-05-21 — agent mode (`?agent=1` / `?autoLogin=1`) strips all
  // page chrome, so the canvas fills the full viewport. The CSS rule
  // `html.agent-mode #canvas { width: 100% !important }` drives the
  // displayed size; we still set the backing store to the matching
  // pixel count so WebGL renders sharp.
  const _isAgentMode =
    typeof document !== "undefined" &&
    document.documentElement?.classList?.contains("agent-mode");
  const _isFsInitial = typeof document !== "undefined" && !!document.fullscreenElement;
  const layoutChromeH = (_isAgentMode || _isFsInitial) ? 0 : 320;
  const layoutMarginW = (_isAgentMode || _isFsInitial) ? 0 : 32;
  const cssW = Math.min(window.innerWidth - layoutMarginW, (_isAgentMode || _isFsInitial) ? 4096 : 1920);
  const cssH = Math.min(window.innerHeight - layoutChromeH, (_isAgentMode || _isFsInitial) ? 2160 : 1080);
  if (!_isAgentMode) {
    // Normal mode: pin the canvas's CSS size explicitly so the layout
    // doesn't shift as content loads. In agent mode the CSS-rule
    // !important wins over inline style anyway, so skip it to keep
    // intent clear.
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
  }
  canvas.width = cssW;
  canvas.height = cssH;

  // Phase X.1 — resolve the visual-fidelity quality preset from URL +
  // UA before any subsystem inits. Stored on `liveScene3d.quality` so
  // each later phase (POM, CSM, terrain subdiv, hero assets)
  // can gate off the same single source of truth. This phase does
  // not gate any feature itself — every gate lives in its own phase.
  // Devtools: `window.__quality` mirrors the resolved object.
  const quality = installQualityOnWindow(getQuality());
  // eslint-disable-next-line no-console
  console.log(
    `[phase-x.1] quality preset=${quality.preset} source=${quality.source}`
  );

  // 2026-05-21 — wire-agent mode (?wireframe=1). Orthogonal to the
  // quality preset; when set, replaces all surface materials with
  // shared per-hash MeshBasicMaterial({wireframe:true}) and skips the
  // atmosphere/composer/clouds/skydome/CSM pipelines entirely. Designed
  // so software-WebGL (SwiftShader) can render the scene at usable
  // fps for cloud-scaled bot fleets while preserving wasm + protocol +
  // plugin + scene-graph code paths intact. Does NOT mutate the
  // quality preset — `?quality=ultra&wireframe=1` is valid and yields
  // wireframe-everything regardless of preset.
  // Shared reader (scene3d/wireframe_flag.js): accepts 1/on/true/yes.
  const wireframeMode = wireframeFlagOn();
  // 2026-05-23 — `?diag=1` keeps the audio + ambient chain constructed
  // even under ?wireframe=1, so the diag layer's events surface has
  // something to observe. Headless browsers without a user gesture
  // never actually unlock the AudioContext, so audioManager.play()
  // is a silent no-op — but `_pushEventRecord` fires BEFORE the play
  // call, which is the part the diag.events.diff() consumes. Same
  // pattern keeps SoundTableCache + AmbientRuntime alive for the
  // ambient-channel sampling timers.
  const diagMode = (() => {
    try {
      if (typeof window === "undefined") return false;
      return new URLSearchParams(window.location.search).get("diag") === "1";
    } catch (_) { return false; }
  })();
  // 2026-07-04 — wire-agent solid-fill companion pass toggle. Default ON
  // (preserves the depth-occluded wireframe look): `addFillCompanions`
  // attaches a second solid draw per wire mesh so wireframe lines don't
  // bleed through geometry. `?wireFill=0` disables the whole companion
  // pass for the cheapest possible wireframe (half the draw submissions
  // on a CPU-submission-bound frame). Only meaningful under ?wireframe=1.
  const wireFill = (() => {
    try {
      if (typeof window === "undefined") return true;
      return new URLSearchParams(window.location.search).get("wireFill") !== "0";
    } catch (_) { return true; }
  })();
  const audioConstructable = !wireframeMode || diagMode;
  if (wireframeMode) {
    // eslint-disable-next-line no-console
    console.log("[wire-agent] ?wireframe=1 — skipping atmosphere/clouds/skydome/CSM, wireframe materials");
  }

  // 2026-05-23 — render cadence controls for multi-agent fleets.
  // `?targetFps=N` (N > 0, capped at 240) paces the render loop at N
  // frames per second via setTimeout chained to rAF instead of bare rAF.
  // Useful when you want a low-CPU wire agent that still moves through
  // simulation at a sensible rate (e.g. 10 fps for protocol tests).
  // `?renderOnDemand=1` short-circuits the rAF re-arm entirely — the
  // loop runs ONE tick at boot, then idles until `window.__renderOnce()`
  // is invoked. Designed for screenshot-driven tests: drive the wire
  // round-trip, call `__renderOnce()`, screenshot, repeat. Zero idle
  // CPU between captures. Both flags compose with wireframe + agentic.
  const targetFps = (() => {
    try {
      if (typeof window === "undefined") return 0;
      const raw = parseFloat(new URLSearchParams(window.location.search).get("targetFps") ?? "");
      if (!Number.isFinite(raw) || raw <= 0) return 0;
      return Math.min(raw, 240);
    } catch (_) { return 0; }
  })();
  const renderOnDemand = (() => {
    try {
      if (typeof window === "undefined") return false;
      return new URLSearchParams(window.location.search).get("renderOnDemand") === "1";
    } catch (_) { return false; }
  })();
  if (targetFps > 0) {
    // eslint-disable-next-line no-console
    console.log(`[render-cadence] ?targetFps=${targetFps} — pacing rAF at ${(1000 / targetFps).toFixed(1)} ms/frame`);
  }
  if (renderOnDemand) {
    // eslint-disable-next-line no-console
    console.log("[render-cadence] ?renderOnDemand=1 — rAF disabled; call window.__renderOnce() to advance one frame");
  }

  // 2026-05-23 — Tier-3 network-drain decouple. `?netDrainHz=N` drives a
  // setInterval(1000/N ms) that calls `tickPerFrame` independently of rAF
  // so the JS-side observation of the wasm event queues stays current
  // during 0-fps idle. Useful paired with ?renderOnDemand=1 — the wasm
  // recv_loop is already a long-running async task draining the wire
  // continuously, but the JS-side scene-graph propagation (drainEntity
  // Events3D, cell-visibility, PVS expansion, local-player pose) is
  // rAF-gated. Without this flag, an idle screenshot-on-demand agent
  // accumulates 5+ seconds of EntityUpdates that all process in the
  // first __renderOnce() — spike. With it, drains roll continuously.
  //
  // N is capped at 60 (no point above rAF cadence). Default 0 = no
  // interval; preserves current behaviour. Multiple calls per "tick"
  // are safe — pollEntityUpdates() uses std::mem::take so re-entry
  // returns an empty vec (Tier-3 grounding agents 1+2 confirmed).
  const netDrainHz = (() => {
    try {
      if (typeof window === "undefined") return 0;
      const raw = parseFloat(new URLSearchParams(window.location.search).get("netDrainHz") ?? "");
      if (!Number.isFinite(raw) || raw <= 0) return 0;
      return Math.min(raw, 60);
    } catch (_) { return 0; }
  })();
  if (netDrainHz > 0) {
    // eslint-disable-next-line no-console
    console.log(`[net-drain] ?netDrainHz=${netDrainHz} — setInterval drain at ${(1000 / netDrainHz).toFixed(1)} ms`);
  }

  // A1-O4 (2026-06-12, W4 S2) — `?singleDriver=on`: scene3d claims the
  // frame pump (the 2D loop's pumpNetFrame, exposed as
  // window.__netFramePump) and runs it as tickPerFrame's CRITICAL phase
  // #0; the 2D rAF driver parks. Claim rule (one boolean, no judgment):
  // claim iff singleDriver && !(renderOnDemand && !(netDrainHz > 0)) —
  // the excluded combo (renderOnDemand without netDrainHz) has NO
  // periodic 3D caller of tickPerFrame, so claiming would starve
  // net/chat; warn and leave the 2D loop as the net driver.
  const singleDriverRequested = (() => {
    try {
      if (typeof window === "undefined") return false;
      return new URLSearchParams(window.location.search)
        .get("singleDriver") !== "off";
    } catch (_) { return false; }
  })();
  const singleDriverOn =
    singleDriverRequested && !(renderOnDemand && !(netDrainHz > 0));
  if (singleDriverRequested && !singleDriverOn) {
    // eslint-disable-next-line no-console
    console.warn("[singleDriver] ?renderOnDemand=1 without ?netDrainHz — 2D loop remains the net driver");
  } else if (singleDriverOn) {
    // eslint-disable-next-line no-console
    console.log("[singleDriver] ?singleDriver=on — scene3d will claim the frame pump after the drain hook installs");
  }
  // 2026-05-23 — Tier-3 ?nullRender=1: skip the renderer.render() call in
  // tick(). Sim/protocol/state-propagation still runs (cell visibility,
  // PVS, entity drain, animation mixers); GPU work is zero. Pairs with
  // ?renderOnDemand=1 + ?netDrainHz=30 for pure-protocol bots that
  // need to be alive in the world but never paint a pixel. The canvas
  // stays frozen at boot-time content. Flag name avoids collision with
  // the existing ?renderer=3d|2d (renderer-type) URL param.
  const nullRender = (() => {
    try {
      if (typeof window === "undefined") return false;
      return new URLSearchParams(window.location.search).get("nullRender") === "1";
    } catch (_) { return false; }
  })();
  if (nullRender) {
    // eslint-disable-next-line no-console
    console.log("[render-cadence] ?nullRender=1 — skipping renderer.render() in tick");
  }

  // A1-O3 (2026-06-12, W3+ S1) — `?syncPhysicsTick=on`: synchronous-feel
  // physics tick via a frame-top microtask-flush boundary. At the TOP of
  // each 3D frame, JS enqueues `handle.tickMovement()` itself (waking the
  // wasm recv-loop task, whose TickMovement arm runs to completion in one
  // microtask — every await on the tick path is ready-on-first-poll;
  // WsTransport::send_to never yields) and then hops exactly one
  // microtask (`await Promise.resolve()`). wasm-bindgen-futures schedules
  // its task flush as microtask M1 BEFORE our continuation M2, so when
  // the frame resumes, `tickPerFrame` reads a SAME-FRAME post-integration
  // pose — retail's integrate → publish → read → render contract
  // (`CPhysics::UseTime` acclient.c:146285 fires
  // `PlayerPhysicsUpdatedCallback` 311371-311378 before net dispatch
  // 146296-146316). Pair with `?unifiedTick=on&posePublishPostTick=on`;
  // without posePublishPostTick the camera still reads a pre-tick pose
  // (one-shot warning below). If the scheduling assumption ever fails,
  // the tick simply lands next frame — exactly today's behavior (no
  // crash surface; `?syncTickDiag=1` counters are the canary). JS-only,
  // live on reload, no wasm rebuild, manifest unchanged.
  const syncPhysicsTick = (() => {
    try {
      if (typeof window === "undefined") return false;
      return new URLSearchParams(window.location.search)
        .get("syncPhysicsTick") !== "off";
    } catch (_) { return false; }
  })();
  // Diag counters for headless acceptance — kept off the hot path (the
  // extra getLocalPlayerPose snapshots cross the wasm boundary twice per
  // frame) unless explicitly requested.
  const syncTickDiag = (() => {
    try {
      if (typeof window === "undefined") return false;
      return new URLSearchParams(window.location.search)
        .get("syncTickDiag") === "1";
    } catch (_) { return false; }
  })();
  if (syncPhysicsTick) {
    // eslint-disable-next-line no-console
    console.log("[sync-tick] ?syncPhysicsTick=on — frame-top tickMovement enqueue + microtask flush before tickPerFrame");
    try {
      // posePublishPostTick is DEFAULT ON (2026-10-06); warn only on its escape.
      if (/[?&]posePublishPostTick=off/.test(window.location.search)) {
        // eslint-disable-next-line no-console
        console.warn("[sync-tick] ?syncPhysicsTick=on with ?posePublishPostTick=off — the camera still reads a pre-tick pose; the same-frame contract needs both");
      }
    } catch (_) { /* warning is best-effort */ }
  }
  if (syncTickDiag && typeof window !== "undefined") {
    window.__syncTickDiag = {
      enqueued: 0,
      hopCompleted: 0,
      poseChangedSameFrame: 0,
      skipped2d: 0,
    };
  }

  // A1 (perf plan 2026-05-18) — antialias is read from the quality
  // preset (with optional Graphics-tab override). MSAA costs ~25% of
  // frametime on weaker GPUs; off at `low`, on otherwise.
  //
  // 2026-08-01 (perf-synthesis §4 "MSAA allocated for nothing at mid+"):
  // the context's `antialias` only multisamples the DEFAULT framebuffer
  // (the canvas). With the composer active the canvas only ever receives
  // fullscreen quads (composer output + cloud overlay) — no geometric
  // edges — while world geometry renders into the composer's
  // NON-multisampled RTs (no `multisampling` option is passed), so the
  // MSAA storage + per-frame resolve was pure waste at mid+. Request it
  // only for `?wireframe=1` (direct-to-canvas geometry, where it works)
  // or the explicit `?canvasMsaa=on` escape. Note: the pre-composer boot
  // window and the atmosphere-failure fallback render direct-to-canvas
  // without AA under this default — loading frames / degraded mode only.
  const _canvasMsaa = (() => {
    try {
      return new URLSearchParams(window.location.search).get("canvasMsaa") === "on";
    } catch (_) {
      return false;
    }
  })();
  // ?lightLoops (2026-10-06): point / spot light loops stay real loops, so a lit program is
  // ~4x less fragment code (D3DCompile ~3 s per program on the 1070). Must precede every compile.
  installLightLoops(THREE);
  // Include plain MeshStandardMaterial rigs as well as cached world surfaces.
  // Apply before the light UBO rewrite and the first shader compile.
  if (readLightClampRetailFlag()) {
    THREE.ShaderChunk.lights_pars_begin = patchRetailLightPars(THREE.ShaderChunk.lights_pars_begin);
  }
  // ?batchedRuns (2026-10-19, DEFAULT ON, `=off` escape): the batching chunks
  // learn the instanced RUN layout (scene3d/batched_runs.js), so an opted-in
  // static bucket draws one range per geometry, not per instance. Inert for
  // every other BatchedMesh. Must precede every compile.
  try { installBatchedRunsChunks(THREE); } catch (_) { /* never break boot */ }
  // ?lightUbo (fps wave 2, 2026-10-17, DEFAULT ON, `=off` escape): the dir /
  // point / spot / hemisphere light arrays become std140 uniform blocks, one
  // buffer write per render() instead of ~26 uniform calls per lit program.
  // The chunk edit is inert until installUniformBindPatch (below, main
  // renderer only) injects its define, so the paperdoll / dye viewports keep
  // the stock declarations. Must precede every compile.
  try { installLightUboChunks(THREE); } catch (_) { /* never break boot */ }
  // ?radialFog (added 2026-10-13; DEFAULT ON since 2026-10-19, ahead of its 1070
  // eye test; =off|0|false|no escape): retail range fog (acclient.c
  // RenderDeviceD3D::SetDefaultD3DStates, D3DRS_RANGEFOGENABLE = TRUE). three's
  // fog_vertex chunk fogs by eye-to-vertex distance, matching the terrain
  // shaders' vFogDist (scene3d/radial_fog.js). Must precede every compile.
  // Under ?radialFog=off nothing is touched.
  installRadialFog(THREE);
  // ?lbFade (flight experience Phase 1, DEV opt-in): the per-landblock presence
  // fade (scene3d/lb_presence.js) — three's common / project_vertex /
  // clipping_planes_fragment chunks gain an `#ifdef HB_LB_FADE` screen-door
  // fade; only materials that `applyLbFade` gives the define compile it.
  // Must precede every compile. Off: nothing is touched.
  try { installLbFadeChunks(THREE); } catch (_) { /* never break boot */ }
  // ?reversedZ (2026-10-17; DEFAULT ON since 2026-10-19, `=off` escape):
  // reversed-Z depth instead of the logarithmic buffer, so opaque draws keep
  // early depth rejection (the log buffer makes every program write
  // gl_FragDepth). Needs EXT_clip_control, probed on THIS canvas with three's
  // own context attributes (the same context three then gets back); without it
  // the log buffer stays, logged once (a warning only for an explicit `=on`).
  // `=off`: no probe, the pre-flip renderer parameters exactly.
  // See shader_logdepth.js "REVERSED-Z" for what three does and what we fix.
  const _rendererAntialias = !!quality.flags.antialias && (wireframeMode || _canvasMsaa);
  // ?canvasDepth (fps review 2026-10-19, DEFAULT ON = three's default canvas
  // depth buffer; `=off` drops it, pmndrs' recommended setting: the composer's
  // targets carry their own depth and the canvas only receives fullscreen
  // quads). Without it the direct path and the portal tunnel draw through
  // canvas_depth.js screenTarget(). Refused under ?wireframe=1 / ?canvasMsaa=on.
  const _canvasDepth = resolveCanvasDepth({
    search: globalThis.location?.search || "",
    wireframe: wireframeMode,
    canvasMsaa: _canvasMsaa,
  });
  let _depthMode = resolveDepthMode({ requested: false });
  if (reversedZRequested()) {
    _depthMode = resolveDepthMode({
      requested: true,
      clipControl: probeClipControl(canvas, threeContextAttributes({ antialias: _rendererAntialias, depth: _canvasDepth.depth })),
    });
    if (!_depthMode.reversed && reversedZExplicit()) {
      // eslint-disable-next-line no-console
      console.warn(`[reversedZ] ?reversedZ=on but ${_depthMode.reason} — keeping the logarithmic depth buffer`);
    } else if (!_depthMode.reversed) {
      // eslint-disable-next-line no-console
      console.info(`[reversedZ] ${_depthMode.reason} — keeping the logarithmic depth buffer`);
    }
  }
  let renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: !!quality.flags.antialias && (wireframeMode || _canvasMsaa),
    depth: _canvasDepth.depth,
    ...depthRendererParams(_depthMode.mode),
  });
  let _rzFixes = null;
  if (_depthMode.reversed) {
    const _rz = installReversedZ(THREE, renderer);
    _rzFixes = _rz;
    if (!_rz.installed) {
      // The probe saw the extension but three did not arm it — never run with
      // neither encoding: rebuild on the same canvas (same context) with log.
      // eslint-disable-next-line no-console
      console.warn("[reversedZ] renderer did not arm a reversed depth buffer — rebuilding with the logarithmic buffer", _rz.notes);
      renderer.dispose();
      _depthMode = { mode: "log", reversed: false, reason: "renderer-not-reversed" };
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: _rendererAntialias,
        depth: _canvasDepth.depth,
        ...depthRendererParams("log"),
      });
    } else {
      // eslint-disable-next-line no-console
      console.log(`[reversedZ] on — EXT_clip_control reversed float depth, no log-depth writes (depthFuncFix=${_rz.depthFuncFix}, packing=${_rz.packing}, sortKeyFix=${_rz.sortKeyFix}, baseCameraFix=${_rz.baseCameraFix}, pcfShadowFix=${_rz.pcfShadowFix})`, _rz.notes.length ? _rz.notes : "");
    }
  }
  if (_canvasDepth.requestedOff) {
    // eslint-disable-next-line no-console
    console.info(_canvasDepth.depth
      ? `[canvasDepth] ?canvasDepth=off ${_canvasDepth.reason} — keeping the canvas depth buffer`
      : "[canvasDepth] off — no canvas depth buffer; direct-path and portal-tunnel frames draw through an offscreen target");
  }
  installCanvasDepthSeam(renderer, _canvasDepth);
  try {
    if (typeof window !== "undefined") {
      window.__depthMode = Object.freeze({
        ..._depthMode,
        requested: reversedZRequested(),
        logarithmic: renderer.capabilities.logarithmicDepthBuffer === true,
        reversedState: renderer.state.buffers.depth.getReversed() === true,
        fixes: _rzFixes ? {
          depthFuncFix: _rzFixes.depthFuncFix,
          packing: _rzFixes.packing,
          sortKeyFix: _rzFixes.sortKeyFix,
          baseCameraFix: _rzFixes.baseCameraFix,
          // 2026-10-20 (recent-render-diff-2): three's 2D PCF shadow bias sign.
          pcfShadowFix: _rzFixes.pcfShadowFix === true,
          notes: _rzFixes.notes.slice(),
        } : null,
      });
      // Read-only, both depth modes: the sky A/B's discriminators (LUT source,
      // cloud noise source and whether its GPU textures were generated, the
      // clouds program's depth define, the base-Camera fix). Sync readback of
      // four texels — console use only.
      window.__reversedZDiag = () => reversedZDiagSnapshot({
        renderer,
        cloudOverlay: window.__cloudOverlay ?? null,
        atmosphereRuntime: window.__atmosphereRuntime ?? null,
        Camera: THREE.Camera,
        readRT: (rt) => {
          const px = new Uint8Array(4);
          renderer.readRenderTargetPixels(rt, rt.width >> 1, rt.height >> 1, 1, 1, px);
          return px;
        },
      });
    }
  } catch (_) { /* diag only */ }
  // Goal-1 (2026-06-22): three.js `renderer.debug.checkShaderErrors` defaults TRUE, which
  // forces a SYNCHRONOUS `getProgramInfoLog`/LINK_STATUS read after every shader-program
  // link — a main-thread FLUSH that blocks on the GPU compile. The 1070 `pvsRingRadius=10`
  // draw-distance probe measured this at ~63 % of the cold fill (first-load shader linking;
  // warm reloads hit Chrome's on-disk program cache and run ~idle). Disabling it lets
  // programs link in the driver background (KHR_parallel_shader_compile + the bake_prewarm
  // compileAsync path) instead of stalling the fill. Default OFF for perf;
  // `?shaderErrorCheck=on` restores three.js's checking for shader development (a broken
  // shader then logs the GLSL info log instead of just a raw GL error on first draw).
  try {
    const shaderErrCheck =
      typeof window !== "undefined" && window.location && window.location.search
        ? new URLSearchParams(window.location.search).get("shaderErrorCheck") === "on"
        : false;
    renderer.debug.checkShaderErrors = shaderErrCheck;
  } catch (_) { /* renderer.debug always exists; guard is belt-and-suspenders */ }
  // 2026-05-21 Phase F — explicitly enable EXT_float_blend so the GPU
  // stops emitting "Using format enabled by implicitly enabled extension"
  // warnings every frame the atmosphere LUTs are sampled.
  renderer.getContext().getExtension("EXT_float_blend");
  // 2026-10-07 — three.js warns "Trying to use 16 texture units while this GPU
  // supports only 16" whenever its texture-unit counter reaches
  // capabilities.maxTextures (MAX_TEXTURE_IMAGE_UNITS, a FRAGMENT-stage limit).
  // But that counter is shared by both shader stages, and the limit a unit
  // index must stay under is MAX_COMBINED_TEXTURE_IMAGE_UNITS (32 on the 1070).
  // terrain-batch puts 2 vertex samplers (BatchedMesh) + 15 fragment samplers
  // on units 0..16. That's legal: on the live 1070, uCsmShadowMap2 is on unit 16
  // with gl.getError() == 0. But it logged the warning every frame (~80/s).
  // maxTextures has no other reader in r184, and a real per-stage overflow
  // still fails loudly at program link. See cells.js "CORRECTED 2026-08-12".
  try {
    const gl = renderer.getContext();
    renderer.capabilities.maxTextures = gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS);
  } catch (_) { /* capability tweak must never break boot */ }
  // fps wave 2 (2026-10-17, uniform_bind_patch.js) — `?texUnitPin` (scene-wide
  // samplers on fixed texture units, so a program switch stops rebinding the
  // DFG LUT / IBL PMREM / detail tile / CSM maps), `?lightUbo` (the light
  // arrays in uniform blocks, bound per program here; see installLightUboChunks
  // above) and `?lightUploadOnce` (the remaining light uniforms walked once per
  // program per render+camera, not per program switch). All DEFAULT ON, `=off`
  // escapes, output-identical. AFTER the maxTextures line above: the pins sit
  // at the top of that range.
  try { installUniformBindPatch(renderer); } catch (_) { /* never break boot */ }
  // X6 `?texBc7=on` — probe EXT_texture_compression_bptc on THIS context. No-op
  // (and silent) with the flag absent; with the flag on it logs which arm the
  // boot took. Everything downstream reads `bc7Available()`, so an unsupported
  // GPU (SwiftShader — the dev laptop) behaves exactly like flag-off.
  try {
    initBc7(renderer);
  } catch (_) { /* capability probes must never break boot */ }
  // ?linkProbe=on — wrap gl.linkProgram/getProgramParameter to split the
  // cheap COMPLETION_STATUS_KHR ready-polls from forced LINK_STATUS waits
  // (the walk-stall score; see shader_prewarm.js). No-op with the flag off.
  try {
    installLinkProbe(renderer);
    // Perf T10 — program-grouped opaque sort (`?drawSortProgram=on`) and the
    // `window.__drawSort` live A/B seam (always installed; sort off by default).
    installDrawSortProgram(renderer);
    // ?depthBandSort (fps review 2026-10-19, DEFAULT OFF): a coarse depth band
    // ahead of the program key, nearer first, under reversed-Z only. Always
    // installed (inert at 0 bands) so `window.__depthBandSort.set(n)` can A/B it
    // live; see depth_band_sort.js.
    installDepthBandSort(renderer);
    if (SHADER_PREWARM_ON) {
      // eslint-disable-next-line no-console
      console.log(
        "[shader_prewarm] ?shaderPrewarm=on — all warms compile against the HalfFloat warm target (composer variant)"
      );
    }
  } catch (_) { /* diag installs must never break boot */ }
  // 2026-05-21 Phase A/D follow-on — kick off the atmosphere LUT load
  // CONCURRENTLY with everything else. The post-Connect `init3D` arm
  // awaits the result of this promise; bake/load runs in parallel with
  // page-init + handshake + login + character-select instead of
  // sequentially after them.
  // Wire-agent: skip atmosphere entirely. Render falls back to direct
  // renderer.render at L1218 when atmospherePipeline stays null, which
  // is the path we want for the wireframe scene.
  const atmosphereRuntimePromise = wireframeMode
    ? Promise.resolve(null)
    : import("./atmosphere_runtime.js?v=lutbake").then(
        // A live renderer can generate the LUTs during login, saving a
        // 7.4 MiB transfer. Explicit choices and the low-bandwidth hold
        // are resolved in one place by atmosphereLutPlan.
        ({ AtmosphereRuntime }) => new AtmosphereRuntime({ renderer, autoBake: !nullRender })
      );
  observeSkyStartup(atmosphereRuntimePromise);
  // Cap DPR at 2 — beyond that the cost outpaces the visual gain on
  // a textured-mesh scene of this complexity.
  const browserSearch = typeof window !== "undefined" ? window.location?.search : "";
  const display = readDisplayPreferences(browserSearch);
  const _basePixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  // Start near the pixel budget on HiDPI displays. Render-on-demand
  // previews also get the initial cap, without a running controller.
  const autoAllowed = adaptiveResEnabled() && !nullRender && typeof window !== "undefined";
  function initialScale() {
    if (!autoAllowed) return 1;
    try {
      return computeInitialRenderScale({
        basePixelRatio: Math.min(window.devicePixelRatio || 1, 2),
        cssW: canvas.clientWidth || cssW,
        cssH: canvas.clientHeight || cssH,
        maxScale: 1,
      });
    } catch (_) { return 1; }
  }
  let _renderScale = display.autoResolution ? initialScale() : display.renderScale;
  renderer.setPixelRatio(_basePixelRatio * _renderScale);
  // Expose a live setter so the user can sweep render scale from
  // devtools without reloading. Resize each target once per change.
  if (typeof window !== "undefined") {
    window.__setRenderScale = (scale, opt = {}) => {
      const n = Number(scale);
      if (!Number.isFinite(n) || n <= 0 || n > 2) {
        // eslint-disable-next-line no-console
        console.warn(`[render-scale] invalid value ${scale}; expected (0, 2]`);
        return;
      }
      _renderScale = n;
      const pr = Math.min(window.devicePixelRatio || 1, 2) * n;
      if (renderer.getPixelRatio() !== pr) {
        // Three's setPixelRatio already calls setSize with the current
        // logical size. Reading clientHeight here can force layout and
        // lose a pixel to a CSS border on every scale change.
        const size = renderer.getSize(new THREE.Vector2());
        renderer.setPixelRatio(pr);
        const scene = window.liveScene3d;
        try { resizeSceneTargets(scene, scene?.atmospherePipeline, size.x, size.y); } catch (_) {}
      }
      if (opt.manual || opt.user) {
        window.__adaptiveRenderScale?.notifyManual?.(n);
      }
      // eslint-disable-next-line no-console
      console.log(`[render-scale] applied scale=${n} → pixelRatio=${pr}`);
    };
  }
  renderer.setSize(cssW, cssH, false);
  renderer.setClearColor(0x101418, 1);
  // The frame callback keeps this handle across preview, Apply and
  // Cancel. Only the active automatic mode owns a probe and rAF loop.
  let adaptiveGpuProbe = null;
  if (typeof window !== "undefined") {
    window.__displayResolution?.dispose?.();
    const applyScale = (n) => {
      try { window.__setRenderScale(n); } catch (_) { /* best-effort */ }
    };
    const readScale = () => _renderScale;
    adaptiveGpuProbe = resolutionSession({
      enabled: autoAllowed && !renderOnDemand,
      initialScale,
      readScale,
      applyScale,
      onController: (controller) => { window.__adaptiveRenderScale = controller; },
      create() {
        const probe = adaptiveResGpuCheckEnabled() ? createFenceGpuProbe(renderer.getContext()) : null;
        const controller = new AdaptiveRenderScaleController({
          getScale: readScale,
          applyScale,
          minScale: 0.35,
          maxScale: 1,
          settle: adaptiveResSettleEnabled(),
          gpuProbe: probe,
          isBooting: adaptiveResBootGraceEnabled()
            ? () => bootGraceActive(window.__bootStateHistory)
            : null,
          log: (m) => { try { console.log(m); } catch (_) {} },
        });
        return { controller, probe };
      },
    });
    window.__displayResolution = adaptiveGpuProbe;
    adaptiveGpuProbe.set(display);
  }

  // Texture quality — anisotropic texture filtering. The 2026-05-20
  // hardcoded `setAdapterMaxAnisotropy(1)` (≡ OFF) disabled anisotropy on
  // EVERY adapter-built texture (the 33-layer terrain atlas, road tile,
  // detail diffuse/normal arrays, and object surface textures), which made
  // all of them smear into directional bands at grazing angles — the
  // reported "roads & terrain streaked/smeared" bug, confirmed on the GTX
  // 1070 at quality=high (live atlas anisotropy=1 vs GPU max=16). 2026-06-21:
  // drive it from the quality preset's `anisotropy` cap (low:1, mid:4,
  // high/ultra:16), clamped to the GPU's reported max. `?anisotropy=N`
  // overrides for an on-device A/B (=1 reproduces the old smeared look).
  const _gpuMaxAniso = renderer.capabilities?.getMaxAnisotropy?.() ?? 1;
  const _anisoParam = Number.parseInt(
    new URLSearchParams(window.location.search).get("anisotropy"),
    10,
  );
  const _anisoCap =
    Number.isFinite(_anisoParam) && _anisoParam >= 1
      ? _anisoParam
      : (quality?.flags?.anisotropy ?? _gpuMaxAniso);
  setAdapterMaxAnisotropy(Math.max(1, Math.min(_anisoCap, _gpuMaxAniso)));

  // 2026-05-21 — texture knobs (URL flags, default off).
  //   `?textureScale=N` divides every surface + normal texture by N
  //     before GPU upload (1 = native 512×512; 2 = 256; 4 = 128; 8 = 64).
  //   `?atlasTilePx=N` shrinks the 33-layer terrain atlas's per-layer
  //     size (default 512; min 16). 16-256 all valid powers of two.
  // Neither is part of `?agentic=low` by default — empirical test
  // showed only ~0.7s save in agentic-low boot from downscaling both
  // (16.3s vs 17.0s), well inside run-to-run variance, and the visual
  // quality loss (blurry stride-decimated textures) isn't worth it
  // for boots a human might glance at. Available as explicit URL
  // overrides if you really want the smallest possible scene.
  try {
    const _ps = new URLSearchParams(window.location.search);
    const _rawScale = _ps.get("textureScale");
    if (_rawScale) {
      const n = Number.parseInt(_rawScale, 10);
      if (Number.isFinite(n) && n >= 1 && n > 1) {
        setAdapterTextureDownscale(n);
        // eslint-disable-next-line no-console
        console.log(`[adapter] textureDownscale div=${n}`);
      }
    }
    const _rawAtlas = _ps.get("atlasTilePx");
    if (_rawAtlas) {
      const n = Number.parseInt(_rawAtlas, 10);
      if (Number.isFinite(n) && n >= 16) {
        setAtlasTilePx(n);
        // eslint-disable-next-line no-console
        console.log(`[adapter] atlasTilePx=${n}`);
      }
    } else {
      // Use the resolved preset, including hardware detection or a saved
      // choice. A 1K pack stays at full resolution. If only the original
      // 512px tiles are available the adapter can use their native size.
      const _q = quality.preset;
      if (_q === "high" || _q === "ultra") {
        setAtlasTilePx(1024, { preferNative: true });
        // eslint-disable-next-line no-console
        console.log("[adapter] atlasTilePx up to 1024 (quality " + _q + " 1K tier)");
      }
    }
  } catch (_) { /* default off */ }

  // getQuality resolves the saved mode, preset and URL together.
  // The unlit wire renderer has no shadow receivers.
  const shadowsEnabled = !wireframeMode && !!quality.flags.singleShadow;
  const csmEnabled = !wireframeMode && !!quality.flags.csm;

  if (shadowsEnabled || csmEnabled) {
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    // eslint-disable-next-line no-console
    console.log(
      `[visfid] shadow path: ${csmEnabled ? "CSM (Phase 3.3)" : "single-shadow (Phase 0.1)"}`
    );
  }

  // Upstream three r184 bug (2026-07-15): BatchedMesh has no `colorTexture`
  // property (its field is `_colorsTexture`), but WebGLRenderer's two BatchedMesh
  // colour branches read `object.colorTexture` — so `undefined !== null` is TRUE
  // and EVERY BatchedMesh re-resolves its program EVERY frame, to arrive back at
  // the identical program. Aliasing the real field makes both branches inert.
  // MEASURED on the 1070 at a settled Holtburg (net-review/npc-counter-probe.mjs,
  // counting inside three's own source): that branch 179/frame -> 0, getProgram
  // 258/frame -> 78, renderCPU 28.29 -> 24.95 ms (-11.8%, A spread 1.70 ms).
  // Must run BEFORE any BatchedMesh is constructed. `?bmColorTextureFix=off`
  // escapes. No visual surface — see the module header.
  applyBatchedMeshColorTextureFix(THREE);

  const scene = new THREE.Scene();
  // ?skipHiddenMatrix (perf 2026-10-06, skip_hidden_matrix.js) — the per-frame
  // matrix walk stops at invisible subtrees; re-shown subtrees recompute in full.
  try { installSkipHiddenMatrix(THREE); } catch (_) { /* never break boot */ }
  // ?asyncLink (perf 2026-10-06, async_link_guard.js) — a world draw whose
  // shader program is new or still linking is skipped and compiled in the
  // background instead of freezing the frame on a synchronous link (1-2 s per
  // MeshStandard variant on ANGLE/D3D11).
  try { installAsyncLinkGuard(renderer, () => scene); } catch (_) { /* never break boot */ }
  // Perf 2026-10-07 (prof3: 1070 ultra, CSM re-rastering every frame while
  // fighting/running) — three exact-output trims of the shadow + batch path:
  //   ?bmIndirectPerCamera — one BatchedMesh indirect texture per camera; a
  //     rebuild that reproduces what that camera's texture holds is not
  //     re-uploaded (was 4 uploads/bucket/frame with CSM; prof3 uploadTexture
  //     2.44 ms/frame).
  //   ?shadowCasterList — the shadow pass walks the scene once per raster,
  //     not once per cascade light (prof3 shadow renderObject self 2.7 ms/frame).
  //   ?skipEmptyMultiDraw — a BatchedMesh whose rebuild culled everything
  //     skips three's per-draw setup (it issues no GL draw either way).
  try { installBatchedIndirectPerCamera(THREE); } catch (_) { /* never break boot */ }
  try { installShadowCasterList(renderer); } catch (_) { /* never break boot */ }
  try { installSkipEmptyMultiDraw(renderer); } catch (_) { /* never break boot */ }
  // ?batchedRuns (2026-10-19) — the draw half: an opted-in, unsorted static
  // bucket is regrouped into per-geometry instanced runs at draw time. ANGLE
  // D3D11 loops a multidraw range by range on Chrome's GPU-process thread (a
  // draw + a vertex-uniform-buffer upload each); 2026-07-15 Holtburg measured
  // 5,838 ranges/frame behind 1,921 counted calls. `__batchedRuns.frame()`.
  try { installBatchedRuns(renderer); } catch (_) { /* never break boot */ }
  try { installDrawExec(renderer, () => scene); } catch (_) { /* ?drawExec (stage 3 S3.1; DEFAULT ON since 2026-10-26, `=off` escape): outermost static-draw executor, draw_exec.js */ }
  // Wave 3 / L2 fix (2026-05-28) — particle_manager.js was the original
  // home of this URL parse, but it's `await import()`'d from
  // play_effect_vfx.js:1063 and entities.js:4434 (dynamic import), so
  // its module-load code runs AFTER this scene construction. Reading
  // `window.__particleSortObjects` here found `undefined`, so the
  // `?particleSortObjects=off` toggle never took effect. Parse the
  // flag inline instead; particle_manager.js's later parse stays
  // (idempotent, same URL produces the same answer) for back-compat.
  let particleSortObjectsOff = false;
  try {
    if (typeof window !== "undefined" && window.location) {
      const v = new URLSearchParams(window.location.search).get("particleSortObjects");
      if (v != null && v.toLowerCase() === "off") particleSortObjectsOff = true;
    }
  } catch (_) {}
  if (particleSortObjectsOff) scene.sortObjects = false;
  if (typeof window !== "undefined") {
    window.__particleSortObjects = !particleSortObjectsOff;
  }
  // T2 (2026-05-28) — per-poly back-face culling. Single-sided polygons
  // (sides_type != 1) render FrontSide with reversed winding (acclient
  // D3DPolyRender @455346: only sides_type==1 is two-sided). A 1070 headless
  // eye-test (2026-05-28) had flipped this default-ON, but on the R9 290 real
  // GPU it drops wrongly-wound building/static polys (invisible / inside-out),
  // the same class as the 2026-07-02 "half-missing forge" bug. Reverted to
  // default-OFF (2026-07-06) pending a real-GPU re-validation — off = DoubleSide
  // (historically safe). Opt in with `?perPolyCull=on`.
  try {
    if (typeof window !== "undefined" && window.location) {
      const v = new URLSearchParams(window.location.search).get("perPolyCull");
      globalThis.__perPolyCull = v != null && v.toLowerCase() === "on";
    } else {
      globalThis.__perPolyCull = false;
    }
  } catch (_) {
    globalThis.__perPolyCull = false;
  }
  if (wireframeMode) {
    // 2026-05-22 — vertical sky gradient via a 1×256 CanvasTexture in
    // equirectangular mapping. Three.js samples it for `scene.background`
    // based on the camera direction's Y; the horizon stop matches the
    // FogExp2 colour so distant wire geometry fades into the horizon
    // line seamlessly. One Texture, zero extra draw calls (the renderer
    // uses its built-in equirect-background path). Replaces the prior
    // flat-colour 0x1a1f26 background.
    const horizon = 0x2c2f38;   // slightly warmer / lighter than the prior bg
    const zenith  = 0x0a0e16;   // dark blue-grey
    const ground  = 0x080808;   // near-black earth below
    const bg = new THREE.Color(horizon);

    const skyCanvas =
      (typeof OffscreenCanvas !== "undefined") ? new OffscreenCanvas(1, 256) :
      (typeof document !== "undefined") ? document.createElement("canvas") : null;
    if (skyCanvas) {
      if (skyCanvas instanceof HTMLCanvasElement) { skyCanvas.width = 1; skyCanvas.height = 256; }
      const ctx = skyCanvas.getContext("2d");
      const grad = ctx.createLinearGradient(0, 0, 0, 256);
      grad.addColorStop(0.00, `#${zenith.toString(16).padStart(6, "0")}`);
      grad.addColorStop(0.42, `#${horizon.toString(16).padStart(6, "0")}`);
      grad.addColorStop(0.55, `#${horizon.toString(16).padStart(6, "0")}`);
      grad.addColorStop(1.00, `#${ground.toString(16).padStart(6, "0")}`);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 1, 256);
      const skyTex = new THREE.Texture(skyCanvas);
      skyTex.mapping = THREE.EquirectangularReflectionMapping;
      skyTex.colorSpace = THREE.SRGBColorSpace;
      skyTex.needsUpdate = true;
      scene.background = skyTex;
    } else {
      scene.background = bg;
    }
    // Fog colour stays tuned to the horizon stop so the wire-far-plane
    // dissolves into the gradient instead of into a contrasting flat.
    scene.fog = new THREE.FogExp2(horizon, 0.004);
  } else if (acFogLerpEnabled()) {
    // 2026-08-03 LOAD FIX — create the AC linear fog AT CONSTRUCTION instead
    // of letting the async atmosphere gate flip scene.fog null→Fog after the
    // rAF loop is already drawing (which re-keyed and re-linked the whole
    // world program set — every material's program cache key includes
    // `parameters.fog`). Seed = AC's clear-day tint + default band; the gate
    // and loop.js::tickDistanceFogColor only re-point color/near/far on this
    // SAME instance, which is uniform-only.
    scene.fog = new THREE.Fog(new THREE.Color(0xc3c8dc), 200, 2500);
  }

  const worldRoot = new THREE.Group();
  worldRoot.name = "worldRoot";
  worldRoot.rotation.x = -Math.PI / 2;
  scene.add(worldRoot);

  const terrainGroup = new THREE.Group(); terrainGroup.name = "terrain";
  const buildingsGroup = new THREE.Group(); buildingsGroup.name = "buildings";
  const staticsGroup = new THREE.Group(); staticsGroup.name = "statics";
  // The boot and streaming builders share this group. Pick one region size
  // for its lifetime, including across a graphics context restore.
  staticsGroup.userData.scenerySupportsInstancedRuns = supportsBatchedRuns(renderer);
  const cellsGroup = new THREE.Group(); cellsGroup.name = "cells";
  const entitiesGroup = new THREE.Group(); entitiesGroup.name = "entities";
  worldRoot.add(terrainGroup, buildingsGroup, staticsGroup, cellsGroup, entitiesGroup);
  // ?freezeWorldRoots (fps review 2026-10-19, DEFAULT ON since 2026-10-30): these seven never
  // move, so armed they compose once and stop forcing their subtrees through
  // every frame's matrix walk (freeze_world_roots.js). The verify seam is
  // installed either way: `await __freezeWorldRoots.verify()`.
  try {
    freezeWorldRoots(THREE, [scene, worldRoot, terrainGroup, buildingsGroup, staticsGroup, cellsGroup, entitiesGroup]);
    installFreezeWorldRootsSeam(renderer, scene);
  } catch (_) { /* never break boot */ }
  // ?punchRetail (2026-10-05) draw-order phase tags, read by the opaque sort in
  // atmosphere_pipeline.js (nearest tag up the parent chain wins). ONLY the
  // terrain surface draws before the doorway punch (phase 0) — it is the one
  // thing the punch exists to erase. Everything else under worldRoot (shells,
  // statics, cells, entities, AND sibling decoration groups such as grass,
  // scatter, pebbles that hang straight off worldRoot) is phase 2, so it
  // depth-tests normally over a punched doorway instead of being painted
  // over by the interior. The punch mesh is phase 1. Inert without the flag.
  worldRoot.userData.__punchPhase = 2;
  terrainGroup.userData.__punchPhase = 0;

  // Phase 5 PView render-order fix (2026-05-25) — mirrors WB.GameScene.cs:1610.
  // Two-layer split so the renderer can interleave a depth-clear between
  // "terrain + outdoor buildings + outdoor statics" (layer 0) and "EnvCells
  // + entities" (layer 1) WHEN the camera is inside an EnvCell. The depth
  // clear removes terrain-Z so cottage floors don't Z-fight the terrain
  // they sit on. Outdoor case unchanged: camera enables both layers and the
  // composer's single world RenderPass draws everything in one shot.
  //
  // Why entitiesGroup is on layer 1 too: entities can be inside cottages
  // (NPCs, the local player) and must render AFTER the depth-clear so cell
  // walls don't overpaint them. For outdoor entities (around the academy
  // ring) this is invisible — the single-pass camera enables both layers.
  //
  // cellsGroup itself gets layer 1; child cell containers receive layer 1
  // on attach in cells.js::buildEnvCellsForLandblock (Three.js layer masks
  // are per-object, not inherited from parent).
  const RENDER_LAYER_WORLD = 0; // terrain + outdoor buildings + outdoor statics
  const RENDER_LAYER_INDOOR = 1; // EnvCells + entities
  cellsGroup.layers.set(RENDER_LAYER_INDOOR);
  entitiesGroup.layers.set(RENDER_LAYER_INDOOR);

  // Hello-world cube — kept for the Phase 7.0 capture path's assertion.
  // Wire-agent uses MeshBasicMaterial wire so the cube doesn't stand out
  // as the lone textured mesh in an otherwise all-wire scene.
  const cubeGeom = new THREE.BoxGeometry(2, 2, 2);
  cubeGeom.computeBoundingSphere();
  const cubeMat = wireframeMode
    ? new THREE.MeshBasicMaterial({ color: 0xff8844, wireframe: true })
    : new THREE.MeshStandardMaterial({ color: 0xff8844, roughness: 0.6, metalness: 0.1 });
  const cube = new THREE.Mesh(cubeGeom, cubeMat);
  cube.name = "hello-cube";
  cube.position.set(0, 0, 5);
  worldRoot.add(cube);

  // Phase 7.6 — scene lighting (sun + ambient + optional hemisphere).
  // Wire-agent: MeshBasicMaterial ignores ALL lights, so directional
  // sun + ambient + hemisphere + CSM cascades are pure overhead. Return
  // a null-stub that satisfies the downstream `lighting.*` reads
  // (which all use optional chaining: `lighting.sun?.castShadow`,
  // `lighting.csmState && ...`). Skips ~50-200ms of cold-start light-
  // construction + the per-frame matrix updates the THREE renderer does
  // for any DirectionalLight in the scene graph.
  const lighting = wireframeMode
    ? { sun: null, ambient: null, hemisphere: null, lightsGroup: null, csmState: null, dispose: () => {} }
    : setupSceneLighting(scene, {
        // Half the width of the single shadow map. The cascaded
        // path fits its own projection for each viewer distance.
        sceneSize: 128,
        castShadow: shadowsEnabled,
        csm: csmEnabled,
        getDungeonLightPercent,
      });
  const csmState = lighting.csmState ?? null;

  const camera = new THREE.PerspectiveCamera(60, cssW / cssH, 0.1, 5000);
  // models-camera-2: by default (`?retailFov`, DEFAULT ON since 2026-10-19)
  // the fixed 60° gives way to the retail vertical FOV of the saved Field of
  // View (default 90°); `?retailFov=off` keeps 60°. A value
  // Render::SetFOVRad would refuse (≥ π at a very tall viewport) keeps 60°.
  if (RETAIL_FOV_ON) {
    _retailGameFovDeg = storedGameFovDeg();
    if (applyRetailFov(camera, _retailGameFovDeg)) camera.updateProjectionMatrix();
    // Live setter for the Camera tab's Field of View slider
    // (ui/camera_settings.js); not registered under `?retailFov=off`.
    window.__setGameFov = (deg) => {
      _retailGameFovDeg = clampGameFovDeg(deg);
      if (applyRetailFov(camera, _retailGameFovDeg)) camera.updateProjectionMatrix();
      return camera.fov;
    };
  }
  camera.position.set(15, 15, 15);
  camera.lookAt(0, 0, 5);
  // Phase 5 PView render-order fix (2026-05-25): camera defaults to layer 0
  // only; enable layer 1 so the outdoor single-pass render captures cellsGroup
  // + entitiesGroup as it always has. The atmosphere pipeline + the direct-
  // render fallback both flip masks per-frame when indoor to drive the
  // WB-1610 terrain → depth-clear → cells render order; the rest of the time
  // both layers stay enabled. This mask is also restored after each indoor
  // split (so any consumer that reads camera.layers — raycaster pickers,
  // CSM, etc. — sees the "both layers" state under steady-state outdoor).
  camera.layers.enable(RENDER_LAYER_INDOOR);

  // Phase 0.2 — detail tile cache (gated on `quality.flags.detailFlag`).
  const forceDetail = (() => {
    try {
      if (typeof window === "undefined" || !window.location?.search) return false;
      const params = new URLSearchParams(window.location.search);
      return params.get("forceDetail") === "on";
    } catch (_) {
      return false;
    }
  })();
  // 2026-05-21 cold-boot win: the two detail-asset loaders below
  // (Phase 0.2 detail tile cache + Phase 1.2 terrain detail-normal
  // DataArrayTexture) are independent PNG fetches that decode through
  // the DOM Image+canvas path. Run them concurrently instead of
  // sequentially — the atmosphereRuntimePromise above is already
  // concurrent with these via the same fire-and-forget shape.
  const detailEnabled = !!quality?.flags?.detailFlag || forceDetail;
  const terrainDetailNormalEnabled = !!quality?.flags?.terrainDetailNormal;
  const detailTileCachePromise = detailEnabled
    ? loadDetailTileCache().catch((e) => {
        // eslint-disable-next-line no-console
        console.warn("[phase-0.2] detail tile load failed:", e);
        return null;
      })
    : Promise.resolve(null);
  const terrainDetailNormalPromise = terrainDetailNormalEnabled
    ? loadTerrainDetailNormalArray().catch((e) => {
        // eslint-disable-next-line no-console
        console.warn("[phase-1.2] terrain detail normal load failed:", e);
        return null;
      })
    : Promise.resolve(null);
  const [detailTileCache, terrainDetailNormalResult] = await Promise.all([
    detailTileCachePromise,
    terrainDetailNormalPromise,
  ]);
  if (detailEnabled && detailTileCache) {
    // eslint-disable-next-line no-console
    console.log(
      `[phase-0.2] detail tiles loaded: ${detailTileCache.size}/5 (forceDetail=${forceDetail})`
    );
  }
  let terrainDetailNormalArray = null;
  if (terrainDetailNormalEnabled) {
    if (terrainDetailNormalResult) {
      terrainDetailNormalArray = terrainDetailNormalResult.texture;
      // eslint-disable-next-line no-console
      console.log(
        `[phase-1.2] terrain detail normal array loaded: ${terrainDetailNormalResult.keys.length} slices`
      );
    } else {
      // eslint-disable-next-line no-console
      console.warn(
        "[phase-1.2] terrain detail normal array unavailable; shader will run baseline"
      );
    }
  }

  return {
    canvas,
    cssW,
    cssH,
    layoutChromeH,
    layoutMarginW,
    _isAgentMode,
    renderer,
    scene,
    worldRoot,
    terrainGroup,
    buildingsGroup,
    staticsGroup,
    cellsGroup,
    entitiesGroup,
    cube,
    lighting,
    csmState,
    camera,
    quality,
    shadowsEnabled,
    csmEnabled,
    detailTileCache,
    terrainDetailNormalArray,
    forceDetail,
    atmosphereRuntimePromise,
    wireframeMode,
    wireFill,
    targetFps,
    renderOnDemand,
    netDrainHz,
    nullRender,
    singleDriverOn,
    syncPhysicsTick,
    syncTickDiag,
    diagMode,
    audioConstructable,
    adaptiveGpuProbe,
    textureWarmupChoice: display.textureWarmup,
  };
}

export async function init3D(canvas, sessionHandle, wasmExports, preInitHandle) {
  // Both atlas staging and context recovery consult the main-thread DAT memo.
  initSurfacePlanes(wasmExports);
  // 2026-05-21 cold-boot Phase G — reuse the eager-init handle from
  // page-init when it was built ahead of time, otherwise build it
  // inline now (preserves the Phase 7.0 hello-cube capture path that
  // calls init3D(canvas, null, {}) directly).
  const pre = preInitHandle ?? (await preInit3D(canvas));
  const {
    cssW,
    cssH,
    layoutChromeH,
    layoutMarginW,
    _isAgentMode,
    renderer,
    scene,
    worldRoot,
    terrainGroup,
    buildingsGroup,
    staticsGroup,
    cellsGroup,
    entitiesGroup,
    cube,
    lighting,
    csmState,
    camera,
    quality,
    shadowsEnabled,
    csmEnabled,
    detailTileCache,
    terrainDetailNormalArray,
    forceDetail,
    atmosphereRuntimePromise,
    wireframeMode,
    wireFill,
    targetFps,
    renderOnDemand,
    netDrainHz,
    nullRender,
    singleDriverOn,
    syncPhysicsTick,
    syncTickDiag,
    diagMode: _diagMode,
    audioConstructable,
    adaptiveGpuProbe,
  } = pre;
  const { sun, ambient, lightsGroup } = lighting;

  // Phase F.C — runtime event log probe. Opt-in via `?eventLog=on` so
  // production users don't pay the cost; the F.D validator flips the
  // flag during its capture. When enabled, each audio/particle call
  // site appends an `EventRecord` (see docs/event-completeness-method.md).
  // Ring buffer at EVENT_LOG_CAP records; overflow count tracked
  // separately so the validator can detect a busy session that lost
  // history. `_pushEventRecord` is the shared push helper — wired
  // through `scene3dForBuilders` + `liveScene3d` so subsystems
  // (AmbientRuntime, EntityManager, ParticleManager-callers, SkyDome,
  // GameMessageSound recv arm in index.html) can append uniformly.
  // When disabled, `_pushEventRecord` is a no-op stub so the call-site
  // guard is just an unconditional function call.
  const EVENT_LOG_CAP = 50000;
  const eventLogEnabled = (() => {
    try {
      if (typeof window === "undefined" || !window.location?.search) return false;
      const p = new URLSearchParams(window.location.search);
      // 2026-05-23 — `?diag=1` implies `?eventLog=on` so the wave-1 diag
      // events surface (scene3d/diag/events.js) has a ring buffer to
      // read. Explicit ?eventLog=off can still suppress it.
      if (p.get("eventLog") === "off") return false;
      return p.get("eventLog") === "on" || p.get("diag") === "1";
    } catch (_) {
      return false;
    }
  })();
  /** @type {Array<object>} */
  const eventLog = [];
  let eventLogOverflow = 0;
  // Ring-buffer write index; only used in cap-reached mode.
  let eventLogRingHead = 0;
  const pushEventRecord = eventLogEnabled
    ? (record) => {
        if (!record) return;
        if (eventLog.length < EVENT_LOG_CAP) {
          eventLog.push(record);
          return;
        }
        // Ring-buffer overwrite of oldest.
        eventLog[eventLogRingHead] = record;
        eventLogRingHead = (eventLogRingHead + 1) % EVENT_LOG_CAP;
        eventLogOverflow += 1;
      }
    : (_record) => {};
  if (eventLogEnabled) {
    // eslint-disable-next-line no-console
    console.log(
      `[phase-f.c] eventLog probe ENABLED (cap=${EVENT_LOG_CAP}); ` +
        "validator can read via liveScene3d.snapshotEventLog()"
    );
  }

  // Sky-K.2 — atmosphere pipeline (constructed below after AtmosphereRuntime's
  // texture bake completes). Forward-declared so the
  // resize handler + render loop can null-check.
  let atmospherePipeline = null;

  // Keep the canvas + renderer in sync with viewport resizes (the
  // 2D path lives with the static 512×512 attribute size, but the 3D
  // path is set up to be a real game viewport). Debounce so resize-
  // drag doesn't thrash the WebGL framebuffer reallocation. Attached
  // AFTER `camera` is constructed so the closure access doesn't TDZ
  // when DevTools-open / window-resize fires during the long init3D
  // await chain below.
  let resizeDebounce = null;
  // Single debounced resize handler (#12). Folds in EVERYTHING the
  // viewport needs kept in sync: renderer size, the perspective AND the
  // ortho camera projections (so a `C`-toggle to top-down after a resize
  // still frames correctly), the atmosphere pipeline + its depth-texture
  // rewire, and the cloud overlay's internal RTs. `orthoCamera` is
  // declared with `const` further down in init3D's body but is always in
  // scope by the time a real resize event can fire the deferred callback.
  const handleResize = () => {
    if (resizeDebounce) clearTimeout(resizeDebounce);
    resizeDebounce = setTimeout(() => {
      const isFullscreen = typeof document !== "undefined" && !!document.fullscreenElement;
      const effectiveMarginW = (_isAgentMode || isFullscreen) ? 0 : layoutMarginW;
      const effectiveChromeH = (_isAgentMode || isFullscreen) ? 0 : layoutChromeH;
      const maxW = isFullscreen ? window.innerWidth : (_isAgentMode ? 4096 : 1920);
      const maxH = isFullscreen ? window.innerHeight : (_isAgentMode ? 2160 : 1080);
      const newW = Math.min(window.innerWidth - effectiveMarginW, maxW);
      const newH = Math.min(window.innerHeight - effectiveChromeH, maxH);
      if (!_isAgentMode) {
        canvas.style.width = `${newW}px`;
        canvas.style.height = `${newH}px`;
      }
      renderer.setSize(newW, newH, false);
      camera.aspect = newW / newH;
      // models-camera-2: retail re-derives fovY from the new aspect
      // (skipped under `?retailFov=off`; a refused value keeps the previous fov).
      if (RETAIL_FOV_ON) applyRetailFov(camera, _retailGameFovDeg);
      camera.updateProjectionMatrix();
      // Re-derive the ortho frustum width from the new aspect ratio.
      // Frustum height is fixed at construction (TOPDOWN_FRUSTUM_HEIGHT_M
      // in camera.js); width scales with aspect.
      if (orthoCamera) {
        const halfH = (orthoCamera.top - orthoCamera.bottom) / 2;
        const halfW = halfH * (newW / newH);
        orthoCamera.left = -halfW;
        orthoCamera.right = halfW;
        orthoCamera.updateProjectionMatrix();
      }
      resizeSceneTargets(liveScene3d, atmospherePipeline, newW, newH);
    }, 150);
  };
  window.addEventListener("resize", handleResize);
  if (typeof document !== "undefined") {
    document.addEventListener("fullscreenchange", handleResize);
  }

  // Phase 7.1 — build Holtburg 9-LB terrain when real wasmExports
  // are available. The Phase 7.0 capture still calls init3D with an
  // empty `{}` to exercise the renderer-only path; we gate on
  // `fetch_landblock_heightmaps` so that 7.0 path keeps working.
  // Phase 7.2 layers buildings + statics on top, gated on the
  // building-specific exports (`fetchBuildingPlacement` etc).
  let terrainSummary = null;
  let buildingsSummary = null;
  let staticsSummary = null;

  // Construct a stub scene3d shape early so the per-phase builders
  // can share state (`materialCache`, `buildingMap3d`).
  // Keep the post-opaque water pass opt-in. Terrain can compile before the
  // atmosphere is ready, and may outlive its composer across a context reset.
  const waterPassMask = waterPassEnabled() ? { value: 0 } : null;
  const scene3dForBuilders = {
    singleShadow: lighting.singleShadow,
    waterPassMask,
    // Render-completeness audit (2026-05-29): expose wasm exports on the
    // scene3d object so getOrCreateMaterialCache can hand the MaterialCache
    // the `fetchSurfaceAnimFrames` getter for animated-SurfaceTexture cycling.
    wasmExports,
    // Wire-agent flag — propagates into getOrCreateMaterialCache so
    // the MaterialCache returns wireframe MeshBasicMaterial bundles
    // instead of standard textured materials.
    wireframeMode,
    // Wire-agent solid-fill companion toggle (?wireFill=0 → off). Threaded
    // into getOrCreateMaterialCache so `addFillCompanions` can no-op the
    // whole second-draw pass. Default ON; only consulted under wireframeMode.
    wireFill,
    // Phase X.1 — resolved quality preset (`{ preset, flags, source }`)
    // mirrored onto every builder's scene3d arg so per-phase gates can
    // read `scene3d.quality.flags.<feature>` without re-parsing the URL.
    quality,
    // Phase 0.1 — `?shadows=on` URL toggle. Deliberately independent of
    // `quality`: the flags.shadows collapse was abandoned (2026-08-01) —
    // presets carried shadows:true at mid+ with no reader, and collapsing
    // would default plain shadow maps ON at mid+ unmeasured. CSM at high
    // tiers is the separate `csm` flag.
    shadowsEnabled,
    // Phase 3.3 — Cascaded Shadow Maps bundle. Null when CSM is gated
    // off (low/mid quality OR `?shadows=off` explicit). Builders pick
    // this up via `new MaterialCache({ csmState })` so receivers get
    // the cascade-sample shader patch automatically.
    csmEnabled,
    csmState,
    // Phase 0.2 — detail tile cache (Map<key, THREE.Texture>) +
    // forceDetail override. Each MaterialCache instance reads these
    // from scene3d at construction.
    detailTileCache,
    forceDetail,
    // === Wave 2.B — procedural normals (2026-05-28) ===
    // Phase 1.1 normal map gate. Sourced from `quality.flags.normalMaps`
    // (true on `high` + `ultra`, false on `low` + `mid` per the Wave 2.B
    // preset adjustment). Each MaterialCache reads this off scene3d and
    // gates the per-surface `mat.normalMap = normalTexture` wire-up.
    // Wasm-side normal_pixels bake still runs (cheap, ~one-shot per DID
    // at decode); the savings here are GPU texture memory + sampler
    // bandwidth + fragment-shader normal-mapping cost on weaker tiers.
    normalMapsEnabled: !!quality?.flags?.normalMaps,
    // Visual-fidelity Phase 3.1 — POM gate, sourced from
    // `quality.flags.pom` (high/ultra). Each MaterialCache reads this
    // and installs the parallax shader patch on Stone/Brick/Tile
    // surfaces. `?forcePom=on` URL override bypasses the category gate
    // for visual smoke testing on real Holtburg surfaces.
    pomEnabled: !!quality?.flags?.pom,
    forcePom: (() => {
      try {
        if (typeof window === "undefined" || !window.location?.search) return false;
        const params = new URLSearchParams(window.location.search);
        return params.get("forcePom") === "on";
      } catch (_) {
        return false;
      }
    })(),
    // Phase 1.2 — terrain detail-normal array (DataArrayTexture,
    // depth=5). Null when `quality.flags.terrainDetailNormal` is off
    // OR the load failed. The terrain ShaderMaterial reads this off
    // scene3d directly in `buildHoltburgTerrain`.
    terrainDetailNormalArray,
    terrainGroup,
    // Phase 2.2 — terrain ShaderMaterial registry (one entry per LB),
    // populated by bakeTerrainForLandblock. Eagerly initialised here so
    // the same array reference threads through scene3dForBuilders →
    // liveScene3d → window.liveScene3d before any LB bakes run. Without
    // this, terrain.js's lazy `scene3d.terrainMaterials = []` creates
    // an array that liveScene3d never sees (the `?? []` below would
    // have already minted a separate empty array), silently breaking
    // cloud_volume.js's _pushCloudShadowsToTerrain → cloud shadows
    // never reached terrain in-game.
    terrainMaterials: [],
    buildingsGroup,
    staticsGroup,
    cellsGroup,
    entitiesGroup,
    // Phase 7.3 — populated by `buildEnvCellsForLandblock`. Initialise
    // here so capture scripts and the loop tick can reference it from
    // the moment init3D resolves (even if no EnvCells loaded).
    cellContainers3d: new Map(),
    envCellLoadedLbs: new Set(),
    // Phase 7.6.1 (follow-on #1) — per-SetupModel point/spot lights.
    // Populated by `attachSetupModelLights` after the per-phase
    // builders finish. The per-rAF `tickLightingForCellState` caps
    // `.visible = true` on the closest MAX_ACTIVE_LIGHTS (32) and
    // flips the rest off.
    activeLights: [],
    // Phase F.C — runtime event log probe. Shared push helper +
    // gating flag exposed on scene3dForBuilders so subsystems built
    // BEFORE liveScene3d exists (EntityManager) can append uniformly.
    // Aliased onto liveScene3d below; the function identity is shared
    // so both refs point at the same closure over `eventLog`.
    eventLogEnabled,
    _pushEventRecord: pushEventRecord,
  };
  // World-expand step 1 Objective 8 (2026-05-14) — record the ring's
  // centre + spawn LB on scene3d so Objective 7's
  // `pickSubdivLevelForLb` can compute Chebyshev distance correctly at
  // bake time. `initialCentreLbKey` is the ring centre (Holtburg);
  // `playerLbKey` starts equal to it (spawn = centre) and is updated
  // by Objective 6's `handlePositionUpdate` lazy hook as the player
  // walks. Both are packed `((lbX << 24) | (lbY << 16)) >>> 0` per
  // the docs/world-expand-step-1-handoff.md §Sketch — distance-keyed
  // LOD shape.
  // Spawn-driven boot: no hardcoded ring centre. These are set from the
  // player's real spawn LB on the first streamed terrain load
  // (loadTerrainForLandblock below), and updated live by the terrain LOD
  // reconcile + the live rig position. Readers null-guard (LRU getCurrentLbId,
  // terrain reconcile `if (playerLb != null)`, the camera fallback).
  scene3dForBuilders.initialCentreLbKey = null;
  scene3dForBuilders.playerLbKey = null;
  // Spawn-driven boot: the eager Holtburg terrain ring + camera retarget +
  // hello-cube reposition are retired. Terrain streams around the player's real
  // spawn LB via world_stream.js#onPositionUpdate -> loadTerrainForLandblock,
  // and tickPvsLoadExpansion fills the horizon as the player roams. The camera
  // tracks the live player rig once a Spawn lands. `terrainSummary` stays null.

  // `envCellsLoaded` is the load-result bundle for the eager Phase
  // 7.3 dungeons (Mite Maze + Holtburg Dungeon), populated by the
  // parallel envCells runner below. Hoisted out of the `if` block so
  // the liveScene3d build at the bottom of init3D can reference it
  // regardless of which gate branch ran.
  let envCellsLoaded = null;

  // Phase 7.2 + 7.3 — buildings, statics, and known dungeon EnvCells
  // baked in parallel. Cold-boot Phase C (2026-05-21) flipped this
  // from a sequential await chain (buildings → statics → mite maze →
  // holt dungeon, each blocking the next) into a single `Promise.all`
  // over three independent runners.
  //
  // Why this is safe:
  //   - Each baker owns its own THREE.Group (`buildingsGroup`,
  //     `staticsGroup`, `cellsGroup`) so there's no scene-graph race.
  //   - The shared `MaterialCache` already implements per-DID
  //     `pendingFetches` dedup in `materials.js:1227` so concurrent
  //     `preload(...)` callers across bakers latch on a single
  //     in-flight wasm fetch per surface DID.
  //   - The wasm side caches its own DAT shard reads, so cross-baker
  //     fetches for the same shard hit the wasm cache after the first.
  //
  // The one ordering constraint the previous serial chain hid:
  // `cells.js:90` throws if `scene3d.materialCache` is undefined.
  // `bakeBuildingsRing` used to be the first await and its inner
  // `resolveBuildingsOpts` stamped the cache before its `Promise.all`
  // resolved. With parallel runners we install the cache synchronously
  // BEFORE any await fires, so the cells runner can launch from frame
  // zero without losing the race.
  //
  // Capture-script contract: the three `[phase7.2 buildings]`,
  // `[phase7.2 statics]`, `[phase7.3 envCells]` log strings are
  // preserved verbatim — they're emitted by each runner the moment
  // ITS internal Promise.all resolves, not after the outer
  // `Promise.all` does. Capture scripts that grep for these strings
  // see the same ordering they always did (any of the three may
  // arrive first; previously buildings was always first because it
  // blocked the others).
  if (
    wasmExports &&
    typeof wasmExports.fetch_landblock_objects === "function" &&
    typeof wasmExports.fetchBuildingPlacement === "function" &&
    typeof wasmExports.fetch_surfaces_pixels === "function"
  ) {
    // 2026-05-22 — wire-agent per-DID dominant-colour manifest.
    // `apps/holtburger-tools surface-colors` produced
    // `data/surface-colors.json` from the retail portal DAT — one RGB
    // triple per surface DID, computed as the centroid of the most-
    // populated 16×16×16 quantised bin of the alpha≥128 pixels of the
    // highest-res Texture. ~180 KB JSON for ~6147 surfaces. When
    // installed, MaterialCache._wireframeMaterialFor mints per-DID
    // material pairs (wire = brightened HSL of dominant, fill =
    // dominant) instead of the 32-bucket HSL hash so trees look brown,
    // grass green, stone grey, etc. Fetch is fire-and-forget if it
    // fails (file not present in non-wire builds, network error,
    // etc.); the bucket-hash fallback path stays intact.
    if (scene3dForBuilders.wireframeMode) {
      try {
        const r = await fetch("./data/surface-colors.json", { cache: "force-cache" });
        if (r.ok) {
          const json = await r.json();
          const map = new Map();
          for (const [k, v] of Object.entries(json)) {
            const did = parseInt(k, 16) >>> 0;
            if (Number.isFinite(did) && Array.isArray(v) && v.length === 3) {
              map.set(did, [v[0] & 0xff, v[1] & 0xff, v[2] & 0xff]);
            }
          }
          scene3dForBuilders.surfaceColors = map;
          // eslint-disable-next-line no-console
          console.log(`[wire-fill] surface-colours manifest loaded: ${map.size} DIDs`);
        }
      } catch (e) {
        // Manifest missing → silent fallback to HSL-bucket hashes.
        // eslint-disable-next-line no-console
        console.log("[wire-fill] surface-colours manifest unavailable; using HSL-hash fallback");
      }
    }

    // Pre-install the MaterialCache BEFORE any await. Both the statics
    // runner (`getOrCreateMaterialCache` at statics.js:1178) and the
    // cells runner (cells.js:90 guard) read this off scene3d
    // synchronously at entry. Idempotent — subsequent
    // `getOrCreateMaterialCache` / `resolveBuildingsOpts` calls
    // observe the existing instance and return it as-is.
    getOrCreateMaterialCache(scene3dForBuilders);

    // Spawn-driven boot: the eager Holtburg buildings + statics rings are
    // retired. Buildings and statics now stream around the player's real spawn
    // LB via world_stream.js#onPositionUpdate -> loadBuildingsForLandblock /
    // loadStaticsForLandblock, with tickPvsLoadExpansion filling the horizon.
    // This also collapses the two static ParticleManagers (the abandoned
    // scene3dForBuilders bake manager is gone) to the single streaming one.
    const runEnvCells = async () => {
      // Mite Maze (0x01F80000) + Holtburg Dungeon (0x01F60000) — known
      // dungeon EnvCells eager-loaded for capture-script verification.
      // Real-world flow loads on landblock-change events; for now
      // these two are the only ones the boot-time pipeline pulls.
      if (
        typeof wasmExports.fetchEnvCellsInLandblock !== "function" ||
        typeof wasmExports.fetch_surfaces_pixels !== "function"
      ) {
        return null;
      }
      // 2026-05-21 — default skip for the two known dungeon EnvCells
      // (Mite Maze 0x01F80000 + Holt Dungeon 0x01F60000). These were
      // eager-loaded historically for capture-script verification, but
      // ~10s of phase7 wall-clock for content the player only ever
      // sees inside the specific dungeon LB is a poor default trade.
      // index.html:4784 already wires `handlePositionUpdate` to call
      // `liveScene3d.loadEnvCellsForLandblock(lbId)` on every LB the
      // player enters — so walking into a dungeon still triggers the
      // load on demand, with no observable latency penalty (the player
      // can't see inside the dungeon until they're at the portal).
      // Opt-in via `?eagerDungeons=on` for capture-script paths that
      // assert the meshes exist immediately at boot. Holtburg's local
      // cottage/shop envcells (the visible-from-spawn interior cells)
      // load via the same handlePositionUpdate hook on the spawn LB
      // — those are NOT in this block and are unaffected.
      try {
        if (typeof window !== "undefined") {
          const ps = new URLSearchParams(window.location.search);
          const eagerOptIn = ps.get("eagerDungeons") === "on";
          if (!eagerOptIn) {
            // eslint-disable-next-line no-console
            console.log(
              "[phase7.3] envCells: dungeon eager-load deferred to handlePositionUpdate " +
              "(opt in via ?eagerDungeons=on for capture scripts)"
            );
            return { miteMaze: null, holtDungeon: null, deferred: true };
          }
        }
      } catch (_) { /* fallthrough to normal load */ }
      try {
        // Inner parallelism: the two LB loads are independent (different
        // `envCellLoadedLbs` keys, separate `cellContainers3d` entries)
        // so they can race too.
        const [miteMaze, holtDungeon] = await Promise.all([
          buildEnvCellsForLandblock(scene3dForBuilders, 0x01f80000, wasmExports),
          buildEnvCellsForLandblock(scene3dForBuilders, 0x01f60000, wasmExports),
        ]);
        const result = { miteMaze, holtDungeon };
        // eslint-disable-next-line no-console
        console.log("[phase7.3] envCells:", result);
        return result;
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn("[phase7.3] EnvCell load failed:", e);
        return null;
      }
    };

    // Only the (default-deferred) EnvCell dungeon eager-load runs at boot now;
    // buildings/statics stream per-LB. buildingsSummary/staticsSummary stay null
    // (consumed via `?.` downstream).
    envCellsLoaded = await runEnvCells();

    // 2026-05-22 — wire-agent: walk the just-baked buildings + statics +
    // cells groups and attach solid-fill companion meshes for every
    // wire-bucket-materialed Mesh/InstancedMesh. The companions share
    // geometry with their wire source so the only GPU cost is one extra
    // draw call per source mesh. Result: trees, doors, signs, building
    // walls, EnvCell interiors all render with the per-bucket HSL fill
    // colour visible BETWEEN the wire lines, instead of empty
    // transparency. The lazy LB-entry hooks
    // (`liveScene3d.loadBuildingsForLandblock` etc.) also call this on
    // their respective groups so newly-loaded LBs pick up companions.
    if (wireframeMode && scene3dForBuilders.materialCache) {
      const mc = scene3dForBuilders.materialCache;
      let total = 0;
      if (scene3dForBuilders.buildingsGroup) {
        total += mc.addFillCompanions(scene3dForBuilders.buildingsGroup);
      }
      if (scene3dForBuilders.staticsGroup) {
        total += mc.addFillCompanions(scene3dForBuilders.staticsGroup);
      }
      if (scene3dForBuilders.cellsGroup) {
        total += mc.addFillCompanions(scene3dForBuilders.cellsGroup);
        // Phase 5 PView render-order fix (2026-05-25): keep cellsGroup
        // (companion meshes included) on layer 1 so the depth-clear split
        // in atmosphere_pipeline.js renders cottage interiors after the
        // terrain depth clear.
        scene3dForBuilders.cellsGroup.traverse((o) => o.layers.set(1));
      }
      // eslint-disable-next-line no-console
      console.log(`[wire-fill] attached ${total} solid-fill companion meshes`);
    }
  }

  // Phase 7.6.1 (3D port follow-on #1) — per-SetupModel point/spot
  // lights. Walks the post-build scene graph (buildings + statics +
  // entity rigs) to collect every unique setup_id in use, then calls
  // `wasmExports.fetchSetupModelLights(setupId)` for each and attaches
  // a PointLight (cone_angle == 0) or SpotLight (cone_angle > 0) per
  // returned `SetupLight` under the matching part Object3D. The per-
  // rAF tick (`tickLightingForCellState`) caps active lights at 32 via
  // distance-sort + .visible toggle.
  //
  // Most Holtburg buildings have no light descriptors (they're raw
  // 0x01 GfxObjs with no Setup), so a typical Holtburg load returns
  // `lightCount == 0` and `noLightModels == modelsScanned`. That's
  // grounded reality — capture script asserts "≥ 0" without expecting
  // a specific positive count. The cap-enforcement logic is exercised
  // unconditionally; even with 0 real lights a synthetic 100-light
  // stress test verifies the cap works.
  function _buildSetupLightScanView(s3d, dirtyLbs) {
    const carriersByLb = s3d._setupLightCarriersByLb;
    if (!dirtyLbs) {
      if (!(carriersByLb instanceof Map) || carriersByLb.size === 0) return s3d;
      const bChildren = Array.isArray(s3d.buildingsGroup?.children) ? [...s3d.buildingsGroup.children] : [];
      const sChildren = [];
      if (Array.isArray(s3d.staticsGroup?.children)) {
        for (const c of s3d.staticsGroup.children) {
          const lbk = c?.userData?.landblockId != null ? ((c.userData.landblockId >>> 0) & 0xffff0000) >>> 0 : null;
          if (lbk !== null && carriersByLb.has(lbk)) continue;
          sChildren.push(c);
        }
      }
      for (const bucket of carriersByLb.values()) {
        for (const b of bucket.buildings) bChildren.push(b);
        for (const st of bucket.statics) sChildren.push(st);
      }
      return Object.create(s3d, {
        buildingsGroup: { value: { children: bChildren }, enumerable: true },
        staticsGroup: { value: { children: sChildren }, enumerable: true },
      });
    }
    const bChildren = [];
    const sChildren = [];
    const cChildren = [];
    for (const lbk of dirtyLbs) {
      const bucket = carriersByLb instanceof Map ? carriersByLb.get(lbk) : null;
      if (bucket) {
        for (const b of bucket.buildings) bChildren.push(b);
        for (const st of bucket.statics) sChildren.push(st);
      }
    }
    if (Array.isArray(s3d.buildingsGroup?.children)) {
      for (const c of s3d.buildingsGroup.children) {
        if (!c?.userData?.modelId) continue;
        const lbk = ((c.userData.landblockId >>> 0) & 0xffff0000) >>> 0;
        if (dirtyLbs.has(lbk)) bChildren.push(c);
      }
    }
    if (Array.isArray(s3d.staticsGroup?.children)) {
      for (const c of s3d.staticsGroup.children) {
        if (!c?.userData?.modelId) continue;
        const lbk = ((c.userData.landblockId >>> 0) & 0xffff0000) >>> 0;
        if (dirtyLbs.has(lbk) && !(carriersByLb instanceof Map && carriersByLb.has(lbk))) {
          sChildren.push(c);
        }
      }
    }
    if (Array.isArray(s3d.cellsGroup?.children)) {
      for (const cc of s3d.cellsGroup.children) {
        const cid = cc?.userData?.cellId >>> 0;
        if (cid && dirtyLbs.has((cid & 0xffff0000) >>> 0)) cChildren.push(cc);
      }
    }
    return Object.create(s3d, {
      buildingsGroup: { value: { children: bChildren }, enumerable: true },
      staticsGroup: { value: { children: sChildren }, enumerable: true },
      cellsGroup: { value: { children: cChildren }, enumerable: true },
      entityManager: { value: null, enumerable: true },
    });
  }

  let setupLightsSummary = null;
  if (
    !wireframeMode &&
    wasmExports &&
    typeof wasmExports.fetchSetupModelLights === "function"
  ) {
    try {
      setupLightsSummary = await attachSetupModelLights(
        _buildSetupLightScanView(scene3dForBuilders, null),
        wasmExports
      );
      // eslint-disable-next-line no-console
      console.log("[phase7.6.1] setupModelLights:", setupLightsSummary);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[phase7.6.1] attachSetupModelLights failed:", e);
    }
  } else {
    // eslint-disable-next-line no-console
    console.log(
      "[phase7.6.1] fetchSetupModelLights wasm export not in wasmExports — skipping per-SetupModel lights"
    );
  }
  scene3dForBuilders.setupLightsSummary = setupLightsSummary;

  // Phase 7.5 — top-down OrthographicCamera, built alongside the
  // PerspectiveCamera so the CameraSwitcher (constructed below) can
  // hot-swap between them on `C` keypress. The ortho's frustum +
  // initial framing are set by `createOrthoCamera`; per-tick framing
  // (recentering on the player) is the switcher's job.
  const orthoCamera = createOrthoCamera(canvas);

  // #12 (2026-06-07): the immediate `onResize` handler that previously
  // lived + registered here was COLLAPSED into the single debounced
  // resize handler above (declared right after `camera`). It now folds
  // in the ortho-frustum update + cloud RT resize too, so a drag-resize
  // triggers exactly ONE deferred GL realloc instead of a synchronous
  // realloc per event on top of the debounced one.

  // Un-claim helper for every path that stops the 3D cadence (stop(),
  // onPause, mirrored by the index.html heartbeat watchdog): release the
  // claim only. Post-2D-retire we deliberately do NOT resume the old 2D
  // rAF driver — it was net-only and could not drive PVS/scenery
  // streaming (tickPvsLoadExpansion runs only in the 3D loop), so on a
  // context-loss pause resuming it collapsed the world to the narrow
  // neighborhood. The 3D loop is the sole streaming driver; onResume
  // re-claims and revives it. Idempotent — only acts on a held claim, so
  // flag-off paths are byte-identical no-ops.
  function _releaseFrameDriverClaim() {
    if (typeof window === "undefined") return;
    if (window.__scene3dFrameDriverActive) {
      window.__scene3dFrameDriverActive = false;
    }
  }

  // Render loop. Phase 7.0 was a thin rAF wrapper; Phase 7.3 wires
  // `tickPerFrame` from `./loop.js` so cell-visibility flips happen
  // every frame. Later phases append entity mixers / camera ticks /
  // lighting updates inside the same `tickPerFrame`.
  let running = true;
  let lastFrameTs = null;
  // A3 (2026-05-18) — dt-recovery after tab unfocus. Raw dt after a
  // 5 s alt-tab is ~5000 ms; the Math.min(..., 0.1) cap below clamps
  // it to 100 ms, but feeding a 100 ms step into physics/animation
  // still snaps the world forward visibly. When we detect a large
  // raw dt, we enter a recovery window and force `dt = 0` for the
  // next N frames so simulation stays frozen while the camera and
  // render path keep ticking normally. Option (a) — skip simulation
  // — was chosen over the ramp variant because it's simpler and
  // strictly conservative: nothing advances during recovery, so we
  // can't introduce stutter from a partially-correct dt ramp.
  // decision record: docs/2026-06-11-unification-survey/DECISIONS-A1-O5-constants.md (b)
  const DT_RECOVERY_RAW_THRESHOLD_S = 0.5; // ~5+ frames of lost time
  const DT_RECOVERY_FRAMES = 10;
  let dtRecoveryFramesRemaining = 0;
  // ?dtNoFreeze (2026-10-24, DEFAULT ON; `=off` restores the band above) —
  // the A3 premise "simulation stays frozen" stopped being true when movement
  // moved into wasm: the Rust spine measures its own dt (tick_spine.rs) and
  // keeps moving the local body and every remote through the band, so the
  // 10 dt=0 frames only froze the PLAYHEADS — runners glided ~3 m at 18 m/s
  // with frozen legs after every >0.5 s hitch (live research 2026-10-24,
  // ANIM-5 / CAMERA-3 / LOCALSIM-4). Retail has no band: one quantum moves the
  // body and the part array together (CPhysicsObj::update_object,
  // acclient.c:323081). With this on, a long gap is just the 0.1 s clamp.
  const DT_NO_FREEZE = (() => {
    try {
      const v = new URLSearchParams(globalThis.location?.search ?? "").get("dtNoFreeze")?.toLowerCase();
      return !(v === "off" || v === "0" || v === "false");
    } catch (_) {
      return true;
    }
  })();
  // `liveScene3d` is referenced inside tick before it's constructed
  // below, so we forward-declare and patch the reference after
  // construction. The session handle attached to `liveScene3d` is the
  // one passed into `init3D`; capture scripts can stub it post-init
  // by setting `window.liveScene3d.sessionHandle = mock`.
  let liveScene3dRef = null;
  const fallbackTint = new THREE.Color();
  const fallbackExposure = sceneExposure(globalThis.location?.search, 3.5);
  const skyFallback = createSkyFallback((stage) => {
    if (!liveScene3dRef || typeof window === "undefined" || window.liveScene3d !== liveScene3dRef) return;
    if (window.__bootState === "error") return;
    liveScene3dRef.skyFallback = stage;
    try {
      window.__setBootState?.("ready", `scene ready with fallback lighting (${stage})`);
    } catch (_) { /* optional boot observer */ }
  }, nullRender);
  // 2026-05-23 — render-cadence scheduler. Replaces bare rAF re-arms
  // so the loop honours ?targetFps=N (pace) and ?renderOnDemand=1
  // (idle until window.__renderOnce()). On targetFps, we measure the
  // wall-clock at scheduleNext time and setTimeout the difference up
  // to the per-frame budget; on render-on-demand we no-op (the caller
  // drives via __renderOnce). Bare rAF stays the default. `let`: the
  // frame cap below (window.__setFrameCap) re-paces it at runtime.
  let _frameIntervalMs = targetFps > 0 ? 1000 / targetFps : 0;
  // A runtime cap paces through the timeline gate (createSoftCapGate, one per
  // loop: the measured refresh period outlives a cap change); the URL cap stays
  // exact. `window.__softCapGateState()` → { periodMs, lockN, due, intervalMs }.
  let _frameCapSoft = false;
  const _softCapGate = createSoftCapGate();
  if (typeof window !== "undefined") window.__softCapGateState = () => _softCapGate.state();
  // #14 (2026-06-07): the dt-recovery freeze must scale with the loop's
  // cadence, otherwise a slow paced loop (e.g. ?targetFps=1 → 1000 ms
  // raw dt EVERY frame) permanently trips the >0.5 s recovery arm and
  // freezes sim forever. Gate on the larger of the fixed 0.5 s floor and
  // 1.5× the configured frame interval. ?renderOnDemand=1 advances by
  // hand at arbitrary spacing (a screenshot loop may pause seconds
  // between __renderOnce()), so disable recovery entirely (Infinity) and
  // rely on the existing min(rawDt, 0.1) clamp. Default bare-rAF
  // (_frameIntervalMs===0, not renderOnDemand) → max(0.5, 0) === 0.5,
  // byte-identical to the pre-fix threshold.
  const _dtRecoveryThresholdS = renderOnDemand
    ? Infinity
    : Math.max(DT_RECOVERY_RAW_THRESHOLD_S, (_frameIntervalMs / 1000) * 1.5);
  // VTank Display options (2026-10-19, plugins/rynth-vt/display.js via
  // scene3d/frame_cap.js): the cap is runtime-settable.
  // `window.__setFrameCap(fps)` paces the loop as ?targetFps=N would (0 =
  // bare rAF) → true; `window.__frameCapState()` reads it back. ?targetFps
  // wins — the URL cap is fixed for the page and the setter refuses (→ false),
  // as it does under ?renderOnDemand (no pace to set). fps is clamped to
  // [FRAME_CAP_MIN_FPS, 240]: down to 4 fps (250 ms) the dt-recovery threshold
  // above keeps its 0.5 s floor (1.5 × 0.25 s < 0.5 s), so that const stays
  // exact; the portal-space pace (scheduleNext) and the frame-work reference
  // period (_postRenderStreamSlot) read _frameIntervalMs per frame. A cap
  // change applies at the next refresh (the gate's rAF re-reads the interval
  // every vsync, 2026-10-20). The adaptive render-scale
  // controller is not misled by a cap: it times its OWN rAF chain
  // (adaptive_render_scale.js start()), which keeps the display rate between
  // capped frames, and its GPU fence is read one rendered frame later — a cap
  // only shortens its samples and gives the GPU more slack, so a cap can let
  // it raise the scale, never lower it.
  const FRAME_CAP_MIN_FPS = 4;
  if (typeof window !== "undefined") {
    window.__setFrameCap = (fps) => {
      if (targetFps > 0 || renderOnDemand) return false;
      const n = Number(fps);
      if (!Number.isFinite(n) || n < 0) {
        // eslint-disable-next-line no-console
        console.warn(`[render-cadence] invalid frame cap ${fps}; expected fps >= 0 (0 = uncapped)`);
        return false;
      }
      _frameIntervalMs = n > 0 ? 1000 / Math.min(240, Math.max(FRAME_CAP_MIN_FPS, n)) : 0;
      _frameCapSoft = _frameIntervalMs > 0; // the timeline gate: never halves a cap at the display's rate
      return true;
    };
    window.__frameCapState = () => ({
      fps: _frameIntervalMs > 0 ? Math.round(100000 / _frameIntervalMs) / 100 : 0,
      intervalMs: _frameIntervalMs,
      urlFps: targetFps,
      renderOnDemand,
      soft: _frameCapSoft,
    });
  }
  // sched-timers (2026-06-07): track the in-flight scheduler handles so
  // stop()/onPause()/onResume() can cancel a pending re-arm. Without
  // this, a paused/restored loop (context-loss recovery, hot-swap stop)
  // can leave an orphaned setTimeout/rAF that fires an extra tick — on
  // ?targetFps=N a mid-interval pause→resume could double the cadence.
  let _schedTimeoutId = null;
  let _schedRafId = null;
  // F4 one-shot warn flag for the direct (non-composer) render path.
  let _directRenderWarned = false;
  // ST8 stage A — ?frameWork (default on). Memoized for the loop's lifetime
  // (session-stable flag; the per-frame path must not re-parse the URL).
  const _frameWorkOn = frameWorkEnabled();
  const textureWarmup = _frameWorkOn && !renderOnDemand && !wireframeMode && !nullRender &&
    textureWarmupEnabled(
      pre.textureWarmupChoice,
      quality.preset, bc7Available(), window.navigator?.deviceMemory,
    )
    ? createTextureWarmup(renderer, { staticsGroup, buildingsGroup, cellsGroup, entitiesGroup }, {
        arraysForMaterial: staticArraysForMaterial,
        canSlice: bc7LayerStagingSafe,
      })
    : null;

  function warmIdleTextures() {
    const live = liveScene3dRef;
    const cameraNow = live?.cameraSwitcher?.activeCamera ?? camera;
    const scheduler = getFrameWorkScheduler();
    const eligible = window.__sceneReadyEverFired && !document.hidden &&
      !live?.film && !live?._slotGridContextLoss && !live?._slotGridCtl?.ladder?.rung &&
      scheduler.mode === "NORMAL" && !portalSpaceOwnsFrame();
    const spare = eligible && lastFrameTs && textureSlotFree(scheduler, performance.now() - lastFrameTs);
    textureWarmup.tick(cameraNow, !!eligible, spare ? 0.6 : 0);
  }

  let _frameWorkWarned = false;
  // P4 STREAM SLOT (pass-08 S1: post-render, inside the same rAF task). Every
  // render-path exit calls this before scheduleNext(). Flag OFF: only the
  // ?framePhase marks run (no-ops when that flag is off too) — task placement
  // is byte-identical. Flag ON: the FrameWorkScheduler serves W1..W6 under the
  // global budget; granted W6 chunk continuations execute in this task's
  // microtask drain, so p4 is stamped after a one-microtask hop to include
  // them in the measured slot.
  function _postRenderStreamSlot() {
    // Film mode (2026-10-13, ?filmMode=on, DEFAULT OFF): every render-path exit
    // reaches this slot right after the frame's final draw, in the same task —
    // where the film recorder grabs the canvas (a WebCodecs VideoFrame; the
    // drawing buffer is not preserved) and the stepped film clock resolves its
    // post-render promise. Flag off: `film` is never set — one property read,
    // no call. A throwing hook never skips the scheduleNext() that follows.
    try {
      liveScene3dRef?.liveApiCapture?.(canvas);
      liveScene3dRef?.film?.postRender?.();
    } catch (e) {
      if (liveScene3dRef && !liveScene3dRef._filmPostRenderWarned) {
        liveScene3dRef._filmPostRenderWarned = true;
        // eslint-disable-next-line no-console
        console.warn("[film] postRender threw (loop unaffected):", e);
      }
    }
    framePhaseCut(3);
    if (!_frameWorkOn) {
      framePhaseCut(4);
      framePhaseCommit();
      return;
    }
    try {
      // ST9 stage B: the pool stream's P4 half runs FIRST in the slot — it
      // opens the registry's frame (the anti-churn counter's edge) and posts
      // at most one bake dispatch; the scheduler below serves the W1..W4 items
      // it enqueued. No-op unless the pooled world is armed.
      poolTickP4();
    } catch (_) { /* fail-soft; the loop never dies for a stream slot */ }
    try {
      frameWorkP4({
        frameStartMs: lastFrameTs,
        // Shrink-rule reference period: the configured pacer interval, else
        // the 60 Hz frame [A].
        targetPeriodMs: _frameIntervalMs > 0 ? _frameIntervalMs : 1000 / 60,
      });
    } catch (e) {
      if (!_frameWorkWarned) {
        _frameWorkWarned = true;
        // eslint-disable-next-line no-console
        console.warn("[frameWork] P4 slot threw (loop unaffected):", e);
      }
    }
    if (textureWarmup) warmIdleTextures();
    Promise.resolve().then(() => {
      framePhaseCut(4);
      framePhaseCommit();
    });
  }
  function _cancelSchedule() {
    if (_schedTimeoutId !== null) {
      clearTimeout(_schedTimeoutId);
      _schedTimeoutId = null;
    }
    if (_schedRafId !== null) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(_schedRafId);
      _schedRafId = null;
    }
  }
  function scheduleNext() {
    // Every tick exit runs through here after its GL submission, which is
    // where the adaptive-res fence belongs (null unless the controller runs).
    adaptiveGpuProbe?.frameEnd();
    // Film mode (2026-10-13, ?filmMode=on, DEFAULT OFF): `film.holdLoop` (set by film_clock.js for a
    // stepped take) parks the loop exactly as renderOnDemand does — frames then come only from
    // __renderOnce(tsMs). A re-arm already pending when it is set is cancelled by the first
    // `__renderOnce(tsMs)` (else it runs once and parks here). Clearing it does not re-arm by itself:
    // film_clock.js end() re-arms with one bare `__renderOnce()` (whose exit lands back here) ONLY a
    // dead chain (a step rendered, or a realtime tick parked here during the hold); a pre-hold re-arm
    // still pending resumes the loop on its own. Flag off: `film` is never set.
    if (renderOnDemand || liveScene3dRef?.film?.holdLoop) return;
    // ?portalSpaceFps (2026-10-09, default 30): while the portal tunnel owns
    // the frame (login or teleport) the loop paces to max(?targetFps interval,
    // 1000/N); tickPerFrame (net pump, cell visibility/PVS, interior builds)
    // keeps running at that rate, the freed main thread goes to the loads.
    // Returns _frameIntervalMs unchanged otherwise (and for `=off`).
    const _ivl = portalSpaceFrameIntervalMs(_frameIntervalMs);
    if (_ivl > 0) {
      // A runtime cap (2026-10-20): rAF every refresh through the timeline
      // gate (softCapTick below); the exact sleep is the URL cap's.
      if (_frameCapSoft) {
        _schedRafId = requestAnimationFrame(softCapTick);
        return;
      }
      const now = (typeof performance !== "undefined" && performance.now)
        ? performance.now() : Date.now();
      // F3: budget charged against THIS frame's start (`lastFrameTs`, stamped
      // at the top of tick), so period → _frameIntervalMs exactly. Charging it
      // against the previous scheduleNext double-counted the sleep.
      const delay = pacerDelayMs(_ivl, lastFrameTs, now);
      if (delay > 0) {
        _schedTimeoutId = setTimeout(() => {
          _schedTimeoutId = null;
          _schedRafId = requestAnimationFrame(tick);
        }, delay);
      } else {
        _schedRafId = requestAnimationFrame(tick);
      }
      return;
    }
    _schedRafId = requestAnimationFrame(tick);
  }
  // The runtime cap's per-refresh gate (2026-10-20, createSoftCapGate): a
  // refresh the gate skips re-arms the rAF and does no frame work; one it lets
  // through runs tick() with that rAF time. The interval is read per call, so a
  // cap change or the portal pace applies at the next refresh, and a released
  // cap renders at once. _schedRafId always holds the pending callback, so
  // _cancelSchedule (stop / onPause / film __renderOnce) cancels the chain.
  function softCapTick(nowTs) {
    _schedRafId = null;
    if (!running) return;
    const ivl = _frameCapSoft ? portalSpaceFrameIntervalMs(_frameIntervalMs) : 0;
    const ts = typeof nowTs === "number" ? nowTs : performance.now();
    if (ivl > 0 && !_softCapGate.shouldRender(ts, ivl)) {
      _schedRafId = requestAnimationFrame(softCapTick);
      return;
    }
    tick(nowTs);
  }
  // A1-O3 phase #0 — shared by tick() and the ?netDrainHz interval. The
  // enqueue + one-microtask hop described at the syncPhysicsTick parse
  // above. Stamps `__syncTickLastEnqueueMs` for the index.html 2D-loop
  // recency watchdog (250 ms; if the 3D driver stalls — hidden tab,
  // renderOnDemand idle without netDrainHz — the legacy enqueue
  // re-engages automatically; degraded mode IS the pre-O3 behavior).
  async function syncTickHop() {
    const handle = liveScene3dRef?.sessionHandle;
    if (!handle) return;
    let prePose = null;
    if (syncTickDiag) {
      window.__syncTickDiag.enqueued += 1;
      try {
        const pp = handle.getLocalPlayerPose();
        if (pp) {
          // WASM-BOX LIFETIME (camera.js _integratorWorldPose): snapshot the
          // fields into a plain object and release the box before the await.
          prePose = { x: pp.x, y: pp.y, z: pp.z, heading: pp.heading };
          pp.free?.();
        }
      } catch (_) {}
    }
    // Vehicles (?vehicles=on): a bail hand-off's seat lock must not outlive a
    // teleport destination the recv loop applied since the last frame — the
    // movement tick below would snap the body back onto it (vehicle/index.js
    // beforeMovement). One property read with the flag off; never fatal.
    try { liveScene3dRef?.vehicles?.beforeMovement?.(); } catch (_) {}
    try {
      handle.tickMovement();
      window.__syncTickLastEnqueueMs = performance.now();
      // recv-loop poll (microtask) runs before this resumes
      await Promise.resolve();
    } catch (_) {
      return;
    }
    if (syncTickDiag) {
      window.__syncTickDiag.hopCompleted += 1;
      try {
        const post = handle.getLocalPlayerPose();
        if (prePose && post && (
          post.x !== prePose.x || post.y !== prePose.y ||
          post.z !== prePose.z || post.heading !== prePose.heading
        )) {
          window.__syncTickDiag.poseChangedSameFrame += 1;
        }
        // WASM-BOX LIFETIME: release after the comparison reads.
        post?.free?.();
      } catch (_) {}
    }
  }
  // NOTE (A1-O3): `tick` is async. Flag OFF: no await executes on the
  // path, so the function completes synchronously through its return —
  // ordering byte-identical to the pre-O3 sync function (the rAF
  // dispatcher ignores the returned promise). Flag ON: exceptions thrown
  // after the hop surface as unhandled rejections instead of sync throws
  // into the rAF dispatcher (observability only — risky callees inside
  // are already try/catch-wrapped). Re-entrancy is safe by construction:
  // the loop only re-arms via scheduleNext() at the END of tick, so no
  // second rAF can start while the hop is pending.
  async function tick(nowTs) {
    if (!running) return;
    const ts = typeof nowTs === "number" ? nowTs : performance.now();
    // ?framePhase census (pass-08 S7): P0 SIM opens here (dt clamp + hop).
    framePhaseBegin(ts);
    // Raw dt (no cap) so we can detect post-unfocus recovery; the
    // Math.min(..., 0.1) cap below is the per-frame safety net and
    // stays in place. See A3 comment above the tick fn.
    // decision record: DECISIONS-A1-O5-constants.md (b) — this clamp is JS-only
    // (the Rust spine self-measures dt; independent clocks).
    const rawDt = lastFrameTs === null ? 0.016 : (ts - lastFrameTs) / 1000;
    let dt;
    if (lastFrameTs === null) {
      dt = 0.016;
    } else if (DT_NO_FREEZE) {
      dt = Math.min(rawDt, 0.1);
    } else if (rawDt > _dtRecoveryThresholdS) {
      // First frame after a long gap — arm recovery and freeze sim.
      // Threshold scales with cadence (#14) so paced loops don't
      // self-freeze; Infinity under renderOnDemand disables this arm.
      dtRecoveryFramesRemaining = DT_RECOVERY_FRAMES;
      dt = 0;
    } else if (dtRecoveryFramesRemaining > 0) {
      // Mid-recovery — keep sim frozen for the remaining frames.
      dtRecoveryFramesRemaining -= 1;
      dt = 0;
    } else {
      dt = Math.min(rawDt, 0.1);
    }
    lastFrameTs = ts;
    // A1-O3 phase #0: enqueue the physics tick and hop one microtask so
    // the wasm TickMovement arm (integration + post-tick pose publish)
    // completes BEFORE this frame's pose reads + render below.
    if (syncPhysicsTick && liveScene3dRef?.sessionHandle) {
      await syncTickHop();
      if (!running) return; // stop() may have raced the hop
    }
    // ?framePhase — close P0 SIM; P2 WORLD TICKS opens (tickPerFrame + moons
    // + audio; the census taxonomy is pass-08 S1's, applied to today's order).
    framePhaseCut(0);
    if (liveScene3dRef) {
      // Single per-frame wall-clock snapshot. Consumers that need
      // tsSec / dt read from here instead of calling performance.now()
      // themselves — see scene3d/loop.js tickTerrainUTime and the
      // "three time sources" hazard in INTERACTING_LAYERS_ANALYSIS.md.
      // AC game time (Date.now() + 11.34× compression) stays in
      // atmosphere_sky.js — that's the world clock, separate axis.
      liveScene3dRef.frameTime = {
        tsMs: ts,
        tsSec: ts * 0.001,
        dt,
      };
      // Film mode (2026-10-13, ?filmMode=on, DEFAULT OFF): the film camera
      // owner (scene3d/film/runtime/camera_owner.js) poses the camera for THIS
      // frame here, before tickPerFrame's cell visibility / viewer cell /
      // frustum cull / CSM / sky read it (they run ahead of the camera tick).
      // `film` is only ever set by installFilmMode, so with the flag off this
      // is one property read and no call. A throwing hook never kills the loop.
      try {
        liveScene3dRef?.film?.preFrame?.(ts, dt);
      } catch (e) {
        if (!liveScene3dRef._filmPreFrameWarned) {
          liveScene3dRef._filmPreFrameWarned = true;
          // eslint-disable-next-line no-console
          console.warn("[film] preFrame threw (frame continues):", e);
        }
      }
      try {
        tickPerFrame(liveScene3dRef, liveScene3dRef.sessionHandle, dt);
        // Vehicles (2026-11-01, ?vehicles=on, DEFAULT OFF): `vehicles` is only
        // ever set by installVehicles (scene3d/vehicle/index.js), so with the
        // flag off this is one property read and no call. It runs AFTER the
        // entity tick so the predicted vehicle / pilot transforms it writes
        // are the last word before render.
        liveScene3dRef.vehicles?.afterTick?.(ts, dt);
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn("[scene3d.loop] tickPerFrame threw:", e);
      }
      // AC moons — advance orbital positions for this frame. The
      // tick() guards itself if textures haven't finished loading.
      try { liveScene3dRef.acMoons?.tick(ts); } catch (_) {}
    }
    // H3 (2026-05-12): per-tick audio listener sync. PannerNode HRTF
    // panning uses the listener's world-space position + forward/up
    // to pan each in-flight source. We anchor the listener at the
    // active camera so audio swings naturally when the player turns.
    if (liveScene3dRef?.audioManager) {
      const cam = liveScene3dRef.cameraSwitcher?.activeCamera ?? camera;
      try {
        liveScene3dRef.audioManager.setListener(
          { x: cam.position.x, y: cam.position.y, z: cam.position.z },
          {
            w: cam.quaternion.w,
            x: cam.quaternion.x,
            y: cam.quaternion.y,
            z: cam.quaternion.z,
          }
        );
        // Wave 3 / A4 fix (2026-05-28) — also update follow-mode panner
        // positions so HRTF tracks moving NPCs / projectiles instead of
        // locking to spawn-time pose. Callers opt in via
        // `audioMgr.play(..., { followGuid: g })`; ambient sounds and
        // pure UI sounds skip this path naturally (no followGuid).
        const emap = liveScene3dRef?.entityManager?.entityMap;
        if (emap) {
          liveScene3dRef.audioManager.updateFollowingPositions((guid) => {
            // D4-NEW-1 (2026-06-05) — listener/emitter coordinate-frame
            // parity. The listener is set above from `cam.position`, which
            // is a three.js-frame vector. `inst.root.position` is the LOCAL
            // (AC-frame) entity position; the worldRoot.rotation.x=-π/2 that
            // would rotate it into three.js space lives on the parent group
            // and NEVER reaches the AudioContext (panners have no scene
            // graph). Passing AC coords verbatim scrambles HRTF DIRECTION
            // (AC-north (0,+10,0) → panner overhead instead of three.js -Z
            // forward); distance is preserved but bearing is permuted. Apply
            // `acToThree` so the moving emitter shares the listener's frame.
            // Retail keeps emitter+listener in one shared AC Position frame
            // (acclient.c:383163-383164). (audio-fidelity-deep
            // D4-NEW-1-verification.md, verdict PARTIAL/HIGH.)
            // audio-2 (2026-10-08): `emitterPosThree` does that, and gives a
            // wielded item (hand-local root) its WORLD position.
            return emitterPosThree(emap.get(guid >>> 0), emap);
          });
        }
      } catch (_) {
        // Don't let a listener-sync failure kill the frame.
      }
    }
    // ?framePhase — close P2 (first span); P1 RESIDENCY-class work opens
    // (the LRU/eviction/reaper block below is today's closest analog of the
    // pass-08 P1 phase; the grid replaces it at ST7).
    framePhaseCut(2);
    // Landblock LRU eviction tick. Per-frame so the always-resident
    // 3×3 ring around the player gets its lastTouchMs refreshed and
    // eviction candidates (LBs beyond `maxResident`) are released
    // promptly. No-op when `?lbCap=N` is at or above the resident
    // count (default 169 = today's 13×13 ring).
    if (liveScene3dRef?.landblockLru) {
      try {
        const lru = liveScene3dRef.landblockLru;
        const currentLbKey = lru.getCurrentLbId();
        // P4/R-10 — teleport spawn-flush: on a local-player LB discontinuity
        // drop queued deferred spawns for the departed area (A03-F3). Cheap
        // per-frame no-op while walking (one key compare inside).
        noteLocalPlayerLandblockForSpawnFlush(currentLbKey);
        // Step 1c (2026-07-08) — sealed-dungeon residency purge. When
        // `tickCellVisibility3D` flags a fully-enclosed dungeon it publishes
        // the dungeon's LB key here (0 otherwise); tickEviction then evicts
        // every OTHER resident LB, reclaiming the surrounding outdoor
        // terrain/statics that pegged the main thread at hub dungeons.
        const sealedKeepLbKey = liveScene3dRef._sealedEvictLbKey || 0;
        // ST8 stage A — the previously UN-budgeted inline eviction tick
        // registers as a W6 client (SPEC §3 T21): flag ON, the call is
        // coalesced (latest args win) and runs inside the P4 stream slot
        // under the global budget, its elapsed measured against the cap;
        // tickEviction's own internal budgets (SEALED_STEADY/PARK_DISPOSE
        // 6 ms) are untouched. Flag OFF: today's inline call, unchanged.
        // frameWorkNoteLbKey feeds the TELEPORT-mode discontinuity detector
        // from the one site that already holds the fresh LB key.
        if (_frameWorkOn) {
          frameWorkNoteLbKey(currentLbKey);
          // Perf T4 — tagged RELEASE: in a TELEPORT burst it gets only the
          // share the destination reserve leaves, and its loops stop on an
          // exhausted slot (landblock_lru.js frameWorkSlotRemainingMs).
          frameWorkW6Run("lruEviction", () => lru.tickEviction(currentLbKey, sealedKeepLbKey), { release: true });
        } else {
          lru.tickEviction(currentLbKey, sealedKeepLbKey);
        }
        // ST7 (`?slotGrid`, T20 — SPEC §1.4): the slot grid's residency
        // tick (grid update → adapter drains → promotions → pressure →
        // 1 Hz ladder/census) runs at this same P1 RESIDENCY-class site,
        // as a coalesced W6 client under ?frameWork (the T21 lruEviction
        // pattern; the W4/W5 class relocation is T22's stage-B work). On
        // this arm the LRU call above ran ASSERT-ONLY (victims diffed
        // against grid state, acted on never — gridLruDivergence). OFF
        // arm: `_slotGridCtl` is undefined and this is one property read.
        if (liveScene3dRef._slotGridCtl) {
          const sg = liveScene3dRef._slotGridCtl;
          if (_frameWorkOn) {
            frameWorkW1Run("slotGridResidency", () => sg.tick(currentLbKey, sealedKeepLbKey));
          } else {
            sg.tick(currentLbKey, sealedKeepLbKey);
          }
        }
        // F12-6 — per-LB subdiv LOD re-bake on approach. Shares the LRU's
        // current-LB read; no-op unless ?lodRebake=on. Detects the LB change,
        // re-points the LOD reference, and drains one queued re-bake/frame.
        tickTerrainLodRebake(liveScene3dRef, currentLbKey);
        // ?objWindowRig (DEFAULT ON, cells.js objectWindowCentres): tick the object
        // window from the rig's landblock every frame — tickPvsLoadExpansion only
        // reaches it while the wasm render set is non-empty, and in flight the
        // render set stops following the aircraft. Cheap: returns at once unless
        // the centre changed.
        if (OBJ_WINDOW_RIG_ON) {
          try {
            const oc = objectWindowCentres(liveScene3dRef, null);
            if (oc.size > 0) tickObjectRadius(liveScene3dRef, oc); // rig unknown (pre-spawn): leave the window alone
          } catch (_) { /* fail-soft */ }
        }
        // ?flightView (flight experience Phases 3-4, DEV opt-in): the altitude
        // policy — world tier, fog band, far plane, haze, cloud height — from
        // the camera's height above ground (altitude_policy.js). On foot: inert.
        if (FLIGHT_VIEW_ON) {
          try {
            const cam = liveScene3dRef.camera;
            const shG = typeof window !== "undefined" ? window.__sessionHandle : null;
            // the player's own position (AC metres: entities live under the AC-frame worldRoot) decides "high"
            // without an aircraft (a bail-out fall); the parked debug free camera counts its own height
            const pg = typeof window !== "undefined" ? window.getLocalPlayerGuid?.() : null;
            const pr = pg != null ? liveScene3dRef.entityManager?.entityMap?.get(pg >>> 0)?.root?.position : null;
            tickAltitudePolicy(liveScene3dRef, cam, {
              nowMs: (typeof performance !== "undefined") ? performance.now() : Date.now(),
              groundAt: shG && typeof shG.terrainHeightAt === "function" ? (x, y) => shG.terrainHeightAt(x, y) : null,
              subject: pr ? { x: pr.x, y: pr.y, z: pr.z } : null,
              freeCam: typeof window !== "undefined" && !!window.__cam?.parked,
            });
            if (typeof window !== "undefined" && !window.__flightView) window.__flightView = () => flightViewDiag();
          } catch (e) {
            if (!liveScene3dRef._flightViewWarned) {
              liveScene3dRef._flightViewWarned = true;
              // eslint-disable-next-line no-console
              console.warn("[flightView] tick threw:", e);
            }
          }
        }
        // ?lbFade (flight experience Phase 1, DEV opt-in): the per-landblock
        // presence field (scene3d/lb_presence.js). Targets come from the same
        // authoritative state the residency log samples; values fade toward them
        // and the texture every faded material + the far ring read is flushed
        // once per frame. The object window's hides are deferred until their
        // fade-out completes (object_radius.js objRadiusCommitHide).
        if (lbFadeOn()) {
          try {
            const s3 = liveScene3dRef;
            if (!s3._lbPresenceWired) {
              s3._lbPresenceWired = true;
              // the deferred hide means something when object materials fade (?objFade) OR when the far-forest
              // impostors fade in under the window edge (they need the near trees to stay until they are in)
              const ffOn = farForestEnabled();
              setObjRadiusFadeDeferred(objFadeOn() || ffOn);
              rlogSetObjFadeActive(objFadeOn() || ffOn);
              getLbPresence().onFadeOutDone((k, ch) => { if (ch === CH_OBJ) objRadiusCommitHide(s3, k); });
              rlogSetPresenceProbe((k) => getLbPresence().value(k, CH_OBJ));
              if (typeof window !== "undefined") window.__lbPresence = () => lbPresenceDiag();
            }
            const lruP = s3.landblockLru;
            const parkedP = (k) => { try { return !!lruP?.isParked?.(k); } catch (_) { return false; } };
            const nowP = (typeof performance !== "undefined") ? performance.now() : Date.now();
            tickLbPresence({
              centreLb: currentLbKey,
              nowMs: nowP,
              objWanted: (k) => objectsAttached(s3, k, nowP) && !parkedP(k) && !objectRadiusWantsHidden(s3, k),
              terDrawn: (k) => (s3.terrainBakedLbs?.has?.(k) || s3._lodRebakeInFlight?.has?.(k)) && !parkedP(k),
            });
            flushLbPresence();
            updateFarCoverage();
          } catch (e) {
            if (!liveScene3dRef._lbPresenceWarned) {
              liveScene3dRef._lbPresenceWarned = true;
              // eslint-disable-next-line no-console
              console.warn("[lbFade] presence tick threw (fades idle this frame):", e);
            }
          }
        }
        // ?residencyLog (default OFF): sample every landblock's drawn state
        // around the aircraft / player and log the changes (residency_log.js).
        if (residencyLogEnabled()) {
          try {
            installResidencyLogProbe();
            const g = typeof window !== "undefined" ? window.getLocalPlayerGuid?.() : null;
            const rp = g != null ? liveScene3dRef.entityManager?.entityMap?.get(g >>> 0)?.root?.position : null;
            const sh = typeof window !== "undefined" ? window.__sessionHandle : null;
            tickResidencyLog(liveScene3dRef, {
              centreLb: currentLbKey,
              pose: rp ? { x: rp.x, y: rp.y, z: rp.z } : null,
              groundZ: sh && typeof sh.terrainHeightAt === "function" ? (x, y) => sh.terrainHeightAt(x, y) : null,
              objRadiusLb: objRadiusSetting() ?? (liveScene3dRef.pvsRingRadius ?? 5),
            });
          } catch (_) { /* instrumentation never breaks a frame */ }
        }
        // Bug 5 (2026-10-07) — 1 Hz terrain self-heal (retail LScape rescans
        // every grid slot): re-request any landblock in the draw ring that is
        // parked, unbaked-and-idle, or marked baked with no mesh.
        // `?terrainAudit=off` escapes.
        // 2026-10-07 — counts/logs GENUINE holes only: the ring-sweep backlog
        // after a crossing is `pending`, not a hole, and is left to the
        // sweep (terrain_hole_audit.js header). `_terrainAuditStats` is the
        // live-check surface (cumulative genuine holes since boot).
        if (TERRAIN_AUDIT_ON) {
          const nowA = (typeof performance !== "undefined") ? performance.now() : Date.now();
          const a = auditTerrainRing(liveScene3dRef, currentLbKey, nowA);
          if (a) {
            const holes = a.parked + a.unbaked + a.markNoMesh;
            const stA = liveScene3dRef._terrainAuditStats
              || (liveScene3dRef._terrainAuditStats = { runs: 0, genuine: 0, lastPending: 0 });
            stA.runs += 1;
            stA.genuine += holes;
            stA.lastPending = a.pending;
            if (holes > 0 && nowA - (liveScene3dRef._terrainAuditLogMs || -1e9) > 5000) {
              liveScene3dRef._terrainAuditLogMs = nowA;
              console.info(
                `[terrain-audit] holes=${holes} ` +
                `r=${liveScene3dRef._pvsEffectiveRingRadius ?? "?"} center=0x${(currentLbKey >>> 0).toString(16)} ` +
                `parked=${a.parked} unbaked=${a.unbaked} markNoMesh=${a.markNoMesh} pending=${a.pending} → re-requested`,
              );
            }
          }
        }
        // Grace-aware stale-entity reaper (2026-06-15). Shares the LRU's
        // current-LB read; self-throttled. Culls entities whose landblock the
        // player left longer ago than ACE's 25 s ObjMaint grace (so ACE
        // re-sends on re-entry) — the SAFE in-session cleanup that replaces
        // the reverted evict() cull. See EntityManager.reapStaleEntities.
        liveScene3dRef.entityManager?.reapStaleEntities?.(currentLbKey);
      } catch (e) {
        // eslint-disable-next-line no-console
        if (!liveScene3dRef._lbLruTickWarned) {
          liveScene3dRef._lbLruTickWarned = true;
          console.warn("[lbLru] tickEviction threw:", e);
        }
      }
    }
    // ?framePhase — close P1; P2 re-opens for the ambient roller (segments
    // accumulate, so p2 sums both spans).
    framePhaseCut(1);
    // Task D (ambient-sounds-chain, 2026-05-12): per-tick ambient
    // roller. Drives the Region.SoundDesc-keyed ambient chain
    // (terrain code → SceneType → AmbientSTB → SoundTable → Wave).
    // Wrapped in try/catch + one-shot warn so a thrown tick never
    // kills the frame. Indoor short-circuit + region-pending no-op
    // are handled inside the runtime; we just drive the timer.
    if (liveScene3dRef?.ambientRuntime) {
      try {
        liveScene3dRef.ambientRuntime.tick(dt);
      } catch (e) {
        // eslint-disable-next-line no-console
        if (!liveScene3dRef._ambientTickWarned) {
          liveScene3dRef._ambientTickWarned = true;
          console.warn("[task-d/ambient] ambientRuntime.tick threw:", e);
        }
      }
    }
    // ?framePhase — close P2 (ambient span); P3 RENDER opens.
    framePhaseCut(2);
    // Phase 7.5 — render with the camera switcher's active camera so
    // toggling C between follow/orbit/topDown flips the render target.
    // Pre-7.5 (or if the switcher hasn't constructed yet) we fall back
    // to the original perspective camera so the Phase 7.0 hello-cube
    // capture path keeps working.
    const activeCam = liveScene3dRef?.cameraSwitcher?.activeCamera ?? camera;
    // ?vfxGauge=on (build-spec §11.7) — open the T_cpu/T_gpu window around the
    // render submission below. No-op (returns on line 1) when the flag is off,
    // so the render path stays byte-identical. Both the composer and the direct
    // path converge on recordRenderDiag(), which closes the window.
    // ?batchMatVariant (batched_material_variant.js): bucket variants are
    // shape-identical clones of their member materials — bring them up to the
    // member (fades, re-seated maps, needsUpdate) before anything draws.
    try { syncBatchMatVariants(); } catch (_) { /* never break the frame */ }
    vfxGaugeBeginFrame(renderer);
    // Portal space (retail gmSmartBoxUI, acclient.c:262445-262449): while the
    // tunnel owns the screen the WORLD IS NOT DRAWN (SmartBox::Hide) — the
    // portal viewport is cleared black and only the tunnel object renders.
    // Sim / drain / streaming above and the P4 slot below still run, so the
    // destination keeps loading behind it. A throw inside still returns true
    // (black frame), never a half-hidden world.
    if (!nullRender && portalSpaceOwnsFrame() && renderPortalSpaceFrame(renderer, activeCam)) {
      recordRenderDiag(renderer, scene);
      _postRenderStreamSlot();
      scheduleNext();
      return;
    }
    // Workstream Sky-I-C (2026-05-11) — render the sky pass FIRST,
    // then the world OVER it. The sky pass clears the framebuffer
    // (color+depth) and paints the dome + celestials. We then clear
    // ONLY depth (preserving sky color) and render the world with
    // `autoClear=false` so its color paint is additive on top of the
    // sky. World geometry naturally overpaints the sky wherever
    // depth-test wins.
    //
    // Sky-I-B's original "world first, then sky" attempt had a
    // load-bearing bug: after the world render, the depth buffer
    // held world depths; the sky pass cleared depth and rendered
    // the dome with `depthTest=false`, which OVERPAINTED every
    // world pixel because the dome is drawn at every fragment.
    // Reversing the call order is the cleanest minimal fix — no
    // shader depth gymnastics, no per-material depthTest mutations,
    // and the celestial bodies sit naturally "behind" the world
    // like the rest of the sky.
    // Sky-K.2 path: atmosphere composer owns sky + world + AerialPerspective
    // + Dithering. Cloud overlay's pre/render hooks run AROUND composer.render
    // (depth-unaware-cloud limitation — addressed in a follow-on cleanup).
    if (atmospherePipeline) {
      if (!nullRender) {
        try {
          atmospherePipeline.preFrameSkySync(
            liveScene3dRef?.skyDome,
            activeCam,
            liveScene3dRef?.atmosphereSky,
            liveScene3dRef?._flightFogOverride
          );
          const cloudOverlay = liveScene3dRef?.cloudOverlay;
          const cloudActive =
            cloudOverlay &&
            !liveScene3dRef?.skyDome?._lastIsIndoor;
          if (cloudActive) {
            cloudOverlay.preRender(renderer, dt, activeCam);
          }
          atmospherePipeline.render(activeCam, dt);
          if (cloudActive) {
            cloudOverlay.renderOverlay(renderer);
          }
          // WORLD_FADEIN: one black reveal frame under the default
          // ?portalFovFade zoom (DEFAULT ON 2026-10-19), the black fade with
          // ?portalFovFade=off; a no-op otherwise.
          renderPortalSpaceOverlay(renderer);
          recordRenderDiag(renderer, scene);
          if (skyFallback.pending) skyFallback.presented();
        } catch (e) {
          // eslint-disable-next-line no-console
          if (!liveScene3dRef._atmRenderWarned) {
            liveScene3dRef._atmRenderWarned = true;
            console.warn("[sky-k.2] atmospherePipeline.render threw:", e);
          }
        }
      }
      // P4 STREAM SLOT (ST8 stage A) — composer-path exit.
      _postRenderStreamSlot();
      scheduleNext();
      return;
    }

    // Direct render path. Reachable in three cases:
    //   1. Pre-bake window — atmosphereRuntime.whenReady() takes
    //      ~8 s on a real-GPU GTX 1070, ~43 s on the R9 290 per the
    //      2026-05-18 cloudflare-tunnel session. atmospherePipeline
    //      is null during that window so this branch renders.
    //   2. Wireframe mode skips the atmosphere entirely.
    //   3. Atmosphere init failure — defensive fallback.
    // Cloud occlusion is depth-correct here too: the cloud overlay
    // quad is attached to skyDome.skyScene by setCloudOverlay() (see
    // sky_dome.js), so renderSkyPass paints sky+cloud color into
    // the framebuffer; then renderer.clearDepth() + renderer.render
    // overpaints world geometry at world pixels (same render-order
    // logic as the atmosphere composer's clear=false/clearDepth=true).
    if (nullRender) {
      // ?nullRender=1 — pure-protocol bot mode. Sim + drain + scene-
      // graph mutation all ran above; we just skip the GPU submission.
      // Canvas stays at last paint (boot-time content). Combined with
      // ?renderOnDemand=1 + ?netDrainHz=N this is a zero-GPU agent.
      // P4 STREAM SLOT (ST8 stage A) — nullRender exit (pass-08 S1: bot
      // drivers run P0–P2 + P4, skip P3; p3 reads ~0 here by construction).
      _postRenderStreamSlot();
      scheduleNext();
      return;
    }
    // ?canvasDepth=off: the canvas has no depth buffer, so this path draws into
    // canvas_depth.js's offscreen stand-in (null — the canvas — otherwise) and
    // presents it before the portal fade below. The two seal calls that drew to
    // the canvas (`null`) take `directTarget` instead.
    // The composer normally applies exposure and output encoding. Only
    // replace it on failure, leaving startup and wireframe captures alone.
    const directExposure = !wireframeMode && (skyFallback.pending || liveScene3dRef?.skyFallback)
      ? fallbackExposure : 0;
    const directTarget = screenTarget(renderer, directExposure > 0);
    if (directTarget) renderer.setRenderTarget(directTarget);
    let skyRendered = false;
    if (liveScene3dRef?.skyDome) {
      try {
        if (directExposure) {
          renderFallbackSky(liveScene3dRef.skyDome, renderer, activeCam, dt,
            liveScene3dRef.skyLightingController?._lastState, fallbackTint);
        } else {
          liveScene3dRef.skyDome.renderSkyPass(renderer, activeCam, dt);
        }
        skyRendered = liveScene3dRef.skyDome.wasSkyRenderedLastFrame();
      } catch (e) {
        // eslint-disable-next-line no-console
        if (!liveScene3dRef._skyPassRenderWarned) {
          liveScene3dRef._skyPassRenderWarned = true;
          console.warn("[sky-i-b] skyDome.renderSkyPass threw:", e);
        }
      }
    }
    // 2026-05-30 see-through rectification (fallback render path).
    // Mirrors the composer fix (a575df28 / atmosphere_pipeline
    // .preFrameSkySync): DROP the indoor depth-clear split that wiped
    // terrain depth and redrew layer 1 (EnvCells + entities) on top.
    // That split painted Holtburg building interiors/basements and
    // down-hill cottages THROUGH the terrain whenever the current cell
    // classified indoor — and Holtburg plots/basements ARE EnvCells, so
    // it fired even standing "outside". Render BOTH layers in ONE
    // shared-depth pass so the GPU depth buffer occludes cells behind/
    // below terrain — its actual job. This fallback is the path wire
    // mode, the ~8s atmosphere bake window, and ?atmosphere=off all use,
    // so the earlier composer-only fix never reached it (still the
    // see-through the user saw). Trade-off given back: the cottage-floor-
    // vs-terrain Z-fight the clear masked — to be fixed with a targeted
    // cell-floor polygonOffset if it resurfaces, never a global wipe.
    const camLayersBefore = activeCam.layers.mask;
    const prevAutoClear = renderer.autoClear;
    activeCam.layers.mask = (1 << 0) | (1 << 1); // both layers, shared depth
    // ?indoorDepthSplit (2026-08-04 round 3) — FALLBACK-PATH PARITY.
    //
    // THIS is why rounds 1-2 measured "armed, re-layered, room still gone".
    // The armed split lived ONLY in atmosphere_pipeline.preFrameSkySync, but
    // the comment above this block spells out that `?wireframe=1`, the ~8 s
    // atmosphere-bake window and `?atmosphere=off` ALL render here instead —
    // the composer never runs, so `preFrameSkySync` never runs, so the split
    // never happened. cells.js still re-layered buildings/statics to layer 1
    // (hoisted:39 in the probe), which this path's `(1<<0)|(1<<1)` mask still
    // draws — hence "arms correctly, changes nothing". A SwiftShader bot is
    // exactly the configuration that lands here.
    //
    // `_indoorSplitPath` below reports which renderer actually drove the frame
    // so this can never again be diagnosed by screenshot alone.
    const splitArmed = !!liveScene3dRef?._indoorSplitArmed;
    if (liveScene3dRef) liveScene3dRef._indoorSplitPath = "direct";
    // Stamp the SAME field the composer writes so one read is authoritative
    // (last writer per frame wins): `liveScene3d.skyDome._indoorSplitPath`.
    if (liveScene3dRef?.skyDome) liveScene3dRef.skyDome._indoorSplitPath = "direct";
    // F4 (2026-08-03) — this path (pre-atmosphere-bake window, ?wireframe=1,
    // ?atmosphere=off) was the ONE render submission with no guard: a throw
    // skipped the mask/autoClear restores AND `scheduleNext()`, so the frame
    // pump never re-armed. `tick` is async, so it surfaced only as a silent
    // unhandled rejection with `running` still true — the world froze and
    // streaming stopped with no console signal. INVARIANT: every exit restores
    // renderer + camera state and re-arms the loop.
    const outdoorFog = directExposure && skyRendered ? scene.fog : null;
    let originalFogColor = null;
    try {
      if (outdoorFog) {
        originalFogColor = matchFallbackFog(outdoorFog, liveScene3dRef.skyDome, fallbackTint);
      }
      if (splitArmed) {
        // Retail `PView::DrawCells` (acclient.c:461450) in the direct path:
        // (1) landscape, (2) depth wipe, (3) everything else.
        if (skyRendered) {
          renderer.autoClear = false;
          renderer.clearDepth();
        }
        activeCam.layers.mask = 1 << 0; // terrain (+ other LBs, still layer 0)
        renderer.render(scene, activeCam);
        // (1b) SEAL round 3 — the outdoor remainder (player-landblock shells /
        // statics relayered onto layer 1, outdoor entities) drawn NOW, against
        // the terrain depth, before the wipe: retail LScape::draw depth-tests
        // all outdoor content together before Clear(4) (acclient.c:461480-
        // 461484). Same call the composer's SealRemainderPass makes; restores
        // the camera mask / view / viewport itself. No-op unless the seal is
        // live with apertures.
        {
          const sealPassPre = liveScene3dRef?._directPortalSealPass;
          if (sealPassPre && sealPassPre.wantsRemainder) {
            try {
              sealPassPre.drawOutdoorRemainder(renderer, activeCam, directTarget);
            } catch (e) {
              sealPassPre._errored = true;
            }
            activeCam.layers.mask = 1 << 0;
          }
        }
        // (2) depth-only wipe, colour kept — retail's `Clear(4, …, 1.0f)`.
        renderer.autoClear = false;
        renderer.clearDepth();
        // (2b) PORTAL SEAL — retail's step 3 between the Z wipe and the cell
        // draws (`DrawPortalPolyInternal(portal, zClear=0)`, acclient.c:461536):
        // re-stamp each outdoor-facing aperture at its TRUE depth so the cells
        // pass cannot overpaint the world-pass colour (terrain AND the layer-0
        // outdoor particles drawn with it) that is legitimately visible through
        // the doorway. The composer route gets this from its `portalSealPass`
        // slot, sequenced AFTER depthClearPass and BEFORE the cells mask/render
        // pair (atmosphere_pipeline.js:753-795); this is the same pass object,
        // the same apertures (cells.js `tickPortalSeal` feeds whichever one is
        // live), in the same slot — the direct path just sequences it by hand.
        //
        // Render target `null` = the canvas, which is what this path draws to:
        // the pass saves/restores `getRenderTarget()` and skips its scissor
        // bound when there is no input buffer, so it stamps depth into the same
        // buffer the two submissions either side of it use. The aperture mesh
        // sits on layer 0, so this must run while the mask is still layer 0 —
        // i.e. here, before the layer-1 switch below.
        const sealPass = liveScene3dRef?._directPortalSealPass;
        if (sealPass && !sealPass._errored && sealPass.hasApertures) {
          sealPass.camera = activeCam;
          sealPass.render(renderer, directTarget);
        }
        // (3) the room shell + props + EnvCells + entities, fresh depth.
        //
        // `scene.background` MUST be nulled around this second submission.
        // three's WebGLBackground.render() repaints the background on EVERY
        // renderer.render() — and force-clears when it is a Color, even with
        // autoClear off — so leaving it set would wipe the terrain paint the
        // first submission just made and leave the frame on the clear colour.
        // (`scene.background` is set at index.js:1295/1297; wireframe mode is
        // one of the configurations that reaches this very path.) The composer
        // route gets this for free from pmndrs RenderPass's own
        // `ignoreBackground` handling, which is why only the direct path needs
        // it spelled out.
        const bgSaved = scene.background;
        scene.background = null;
        activeCam.layers.mask = 1 << 1;
        try {
          renderer.render(scene, activeCam);
        } finally {
          scene.background = bgSaved;
        }
      } else if (skyRendered) {
        // Preserve the sky's color paint; reset ONLY depth so the world
        // depth-test starts fresh against a clean buffer.
        renderer.autoClear = false;
        renderer.clearDepth();
        renderer.render(scene, activeCam);
      } else {
        // No sky pass (pre-bake / pre-construction) — autoClear writes
        // color + depth from the clear color in a single shared-depth pass.
        renderer.render(scene, activeCam);
      }
      if (liveScene3dRef?.underwaterSubmersion) {
        liveScene3dRef.underwaterSubmersion.render(
          renderer,
          directTarget || null,
          directTarget?.depthTexture || null,
          activeCam,
          (typeof performance !== "undefined" ? performance.now() : 0) * 0.001,
        );
      }
      if (directTarget) presentScreenTarget(renderer, directTarget, directExposure);
      // WORLD_FADEIN: one black reveal frame under the default ?portalFovFade
      // zoom (DEFAULT ON 2026-10-19), the black fade with ?portalFovFade=off;
      // a no-op otherwise.
      renderPortalSpaceOverlay(renderer);
      recordRenderDiag(renderer, scene);
      if (skyFallback.pending) skyFallback.presented();
    } catch (e) {
      // One-shot, on a closure flag rather than `liveScene3dRef` — this path
      // also runs on the capture route where that ref is null.
      if (!_directRenderWarned) {
        _directRenderWarned = true;
        // eslint-disable-next-line no-console
        console.warn("[scene3d] direct-path renderer.render threw (loop re-armed):", e);
      }
    } finally {
      if (originalFogColor) outdoorFog.color = originalFogColor;
      renderer.autoClear = prevAutoClear;
      if (directTarget && renderer.getRenderTarget() === directTarget) renderer.setRenderTarget(null);
      // Restore the camera's layer mask so downstream consumers
      // (raycasters, CSM matrices) observe the outdoor-equivalent state.
      activeCam.layers.mask = camLayersBefore;
      // P4 STREAM SLOT (ST8 stage A) — direct-path exit (inside the F4
      // restore-and-re-arm finally, so a render throw still runs the slot).
      _postRenderStreamSlot();
      scheduleNext();
    }
  }
  // A1-O3: declare 3D-driver ownership of the tickMovement enqueue so
  // the index.html 2D loop's legacy enqueue (its sole `tickMovement()`
  // call) skips while our phase #0 stamp stays fresh (<250 ms). This
  // module IS the 3D driver — it only runs under renderer=3d.
  if (syncPhysicsTick && typeof window !== "undefined") {
    window.__syncTickOwned = true;
  }
  // Initial kickoff is always a bare rAF — even in render-on-demand
  // mode we want one paint so the canvas isn't blank at boot. After
  // that first frame, scheduleNext() honours the cadence flags.
  requestAnimationFrame(tick);

  // Expose __renderOnce so test harnesses can drive the render loop
  // imperatively when ?renderOnDemand=1 is set. Each call advances
  // exactly one tick (sim + render). Safe to call from outside as
  // tick is closed over the local `running` flag.
  // A1-O3: under `?syncPhysicsTick=on`, tick is async — __renderOnce
  // returns `true` BEFORE the frame completes (the post-hop continuation
  // runs in a trailing microtask). Callers must allow a microtask before
  // sampling; existing capture scripts already sleep between calls.
  // Film mode (2026-10-13, ?filmMode=on, DEFAULT OFF): an optional explicit
  // frame timestamp `tsMs` (ms, the performance.now()/rAF time base) for the
  // stepped film clock; omitted or non-finite → performance.now(), exactly as
  // before. tick() derives dt from consecutive timestamps as min(raw, 0.1) s,
  // so a strictly increasing `base + k·1000/fps` at fps ≥ 10 gives dt = 1/fps
  // exactly (fps < 10 clamps to 0.1). The >0.5 s recovery freeze (dt = 0 for
  // 10 frames) is off under renderOnDemand; otherwise it trips only on a gap
  // from the LAST frame's timestamp (liveScene3d.frameTime.tsMs), so start a
  // take's base from that timestamp rather than from a wall clock that ran on
  // while the loop was held. A timestamp below the last one yields a negative
  // dt (not clamped — unchanged behaviour), so timestamps must keep
  // increasing, and the realtime loop may resume only once performance.now()
  // is past the last one. While `film.holdLoop` is set, an explicit-timestamp
  // call also cancels a loop re-arm still pending from before the hold (one
  // rAF / pacer timeout), so no wall-clock tick lands between film steps.
  if (typeof window !== "undefined") {
    window.__renderOnce = (tsMs) => {
      try {
        const explicitTs = Number.isFinite(tsMs);
        if (explicitTs && liveScene3dRef?.film?.holdLoop) _cancelSchedule();
        tick(explicitTs ? tsMs : (typeof performance !== "undefined" && performance.now
          ? performance.now() : Date.now()));
        return true;
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn("[render-cadence] __renderOnce threw:", e);
        return false;
      }
    };
  }

  // 2026-05-23 — Tier-3 network-drain decouple. When `?netDrainHz=N` is
  // set (typically paired with `?renderOnDemand=1`), start an interval
  // that calls `tickPerFrame` independently of rAF. Keeps JS-side wasm
  // event drain + cell visibility + PVS + local-player pose current
  // while rendering is paused. tickPerFrame is already idempotent under
  // re-entry (pollEntityUpdates uses std::mem::take, setPose is sync-
  // atomic; spawn/setMotion defer scene-graph mutations to microtasks).
  // The interval is cleared on `window.beforeunload` so playwright
  // contexts don't leak it across navigation.
  let netDrainInterval = null;
  let netDrainLastTs = null;
  if (netDrainHz > 0 && typeof setInterval === "function") {
    const periodMs = 1000 / netDrainHz;
    netDrainInterval = setInterval(async () => {
      if (!liveScene3dRef) return;
      const now = (typeof performance !== "undefined" && performance.now)
        ? performance.now() : Date.now();
      const dt = netDrainLastTs === null ? 1 / netDrainHz : Math.min((now - netDrainLastTs) / 1000, 0.1);
      netDrainLastTs = now;
      // A1-O3 phase #0 — keep the renderOnDemand/wire-agent path on the
      // same same-frame contract AND keep the 2D-loop watchdog stamp
      // fresh while rAF idles (renderOnDemand without __renderOnce).
      if (syncPhysicsTick && liveScene3dRef?.sessionHandle) {
        await syncTickHop();
        if (!liveScene3dRef) return;
      }
      try {
        tickPerFrame(liveScene3dRef, liveScene3dRef.sessionHandle, dt);
        // Vehicles (2026-11-01, ?vehicles=on, DEFAULT OFF): `vehicles` is only
        // ever set by installVehicles (scene3d/vehicle/index.js), so with the
        // flag off this is one property read and no call. It runs AFTER the
        // entity tick so the predicted vehicle / pilot transforms it writes
        // are the last word before render.
        liveScene3dRef.vehicles?.afterTick?.(now, dt);
      } catch (e) {
        // eslint-disable-next-line no-console
        if (!liveScene3dRef._netDrainTickWarned) {
          liveScene3dRef._netDrainTickWarned = true;
          console.warn("[net-drain] tickPerFrame threw:", e);
        }
      }
      // ST8 stage A — alternate drivers run P4 too (pass-08 S1). No
      // frameStartMs (no shrink; there is no render to protect on this
      // driver); the mode budget still applies.
      if (_frameWorkOn) {
        try {
          poolTickP4();
        } catch (_) { /* fail-soft */ }
        try {
          frameWorkP4({});
        } catch (_) { /* fail-soft; one-shot warned in the rAF path */ }
      }
    }, periodMs);
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("beforeunload", () => {
        if (netDrainInterval !== null) {
          clearInterval(netDrainInterval);
          netDrainInterval = null;
        }
      });
      // Expose for capture-script teardown + test inspection.
      window.__netDrainInterval = netDrainInterval;
      window.__stopNetDrain = () => {
        if (netDrainInterval !== null) {
          clearInterval(netDrainInterval);
          netDrainInterval = null;
          window.__netDrainInterval = null;
        }
      };
    }
  }

  // O4-d (2026-07-04) — net-drain watchdog (default-ON safety net).
  // Under `?singleDriver` the SOLE rAF loop drives the network drain via
  // `window.__netFramePump` (loop.js phase #0). When Chrome clamps rAF
  // (occluded/backgrounded tab, heavy throttle) that pump — and thus the
  // net drain — stops entirely, so world updates stall and the server
  // used to drop the session. The O4-c watchdog (index.html ~9062) only
  // HOLDS the claim on a >4 s stall; post-2D-retire it deliberately does
  // NOT re-drive the pump (there is no 2D driver to resume). This gap is
  // what this fills: a low-frequency (500 ms) interval that, when the
  // pump heartbeat (`window.__lastPumpMs`, stamped by pumpNetFrame) is
  // stale >1 s, calls `window.__netFramePump()` directly — the SAME net
  // drain the rAF loop and the `?netDrainHz` interval run, NOT the full
  // render `tickPerFrame`. Complements the wasm-level 2.5 s keepalive
  // (index.html `__hbKeepaliveInterval`): the keepalive keeps the socket
  // up, this keeps actual message DRAIN alive. ALL added work is gated
  // behind the >1 s staleness check, so a healthy rAF cadence sees zero
  // behaviour change (one clock read + subtraction per 500 ms tick) and
  // it stays quiet while the `?netDrainHz` interval keeps the heartbeat
  // fresh. `__netFramePump()` re-stamps `__lastPumpMs`, so it goes quiet
  // again the instant the rAF loop recovers. Escape hatch:
  // `?netWatchdog=off`. Single-instance guarded (safe across
  // reconnect/re-init); cleared on `beforeunload`.
  //
  // app-loop-4 (2026-10-13): a hidden tab's main-thread timers drop to ~1
  // wake-up per MINUTE after ~5 min, so this interval alone left the
  // movement tick with a ~60 s dt that the Rust spine drops (> HUGE_QUANTUM
  // 2.0, retail CPhysicsObj::update_object) — autorun/MoveTo froze. The same
  // gate now also runs on the keepalive worker's 250 ms beat (not
  // throttled), with `document.hidden ? 200 : 1000` ms — rynth/webhost.js's
  // PUMP_STALE_MS / PUMP_STALE_VISIBLE_MS. Both heartbeats gate on
  // `__lastPumpMs`, which the pump re-stamps (scene3d/net_pump_gate.js), so
  // neither they nor a bot's own worker heartbeat ever double-pump.
  // `?netWatchdog=off` disables both; `?keepaliveWorker=0` leaves only the
  // interval.
  const netWatchdogOn = (() => {
    try {
      if (typeof window === "undefined") return false;
      return (new URLSearchParams(window.location.search).get("netWatchdog") ?? "") !== "off";
    } catch (_) { return true; }
  })();
  if (
    netWatchdogOn &&
    typeof setInterval === "function" &&
    typeof window !== "undefined" &&
    !window.__netWatchdogInterval
  ) {
    // One body for both heartbeats. `fromBeat` = the worker beat, which
    // honours the hidden threshold; the 500 ms interval keeps its 1 s gate.
    const netPumpIfStale = (fromBeat) => {
      try {
        const now = (typeof performance !== "undefined" && performance.now)
          ? performance.now() : Date.now();
        const hidden = fromBeat && typeof document !== "undefined" && document.hidden === true;
        // Staleness gate — the SINGLE condition that arms every line
        // below. A no-op before the pump (and thus the session handle)
        // exists — pumpNetFrame is exposed as window.__netFramePump only
        // once the boot flow reaches it in index.html. While rAF pumps at
        // cadence __lastPumpMs is fresh and the watchdog does nothing.
        if (!pumpIfStale(window, { now, hidden })) return;
        if (!window.__netWatchdogFiredWarned) {
          window.__netWatchdogFiredWarned = true;
          // eslint-disable-next-line no-console
          console.log(`[net-watchdog] rAF pump stalled >${hidden ? PUMP_STALE_HIDDEN_MS : PUMP_STALE_VISIBLE_MS} ms — draining net directly (${fromBeat ? "worker beat" : "interval"}; backgrounded/throttled tab)`);
        }
      } catch (e) {
        if (!window.__netWatchdogWarned) {
          window.__netWatchdogWarned = true;
          // eslint-disable-next-line no-console
          console.warn("[net-watchdog] drain threw:", e);
        }
      }
    };
    const netWatchdogInterval = setInterval(() => netPumpIfStale(false), 500);
    window.__netWatchdogInterval = netWatchdogInterval;
    // Single subscriber; delivered only while the keepalive worker runs.
    const offNetWatchdogBeat = onKeepaliveBeat(() => netPumpIfStale(true));
    if (typeof window.addEventListener === "function") {
      window.addEventListener("beforeunload", () => {
        offNetWatchdogBeat();
        if (window.__netWatchdogInterval) {
          clearInterval(window.__netWatchdogInterval);
          window.__netWatchdogInterval = null;
        }
      });
    }
    // Expose for capture-script teardown + test inspection.
    window.__stopNetWatchdog = () => {
      offNetWatchdogBeat();
      if (window.__netWatchdogInterval) {
        clearInterval(window.__netWatchdogInterval);
        window.__netWatchdogInterval = null;
      }
    };
  }

  // Follow-on #10 (3D port state doc) — DOM-projected nameplate overlay.
  // PIXI v8 stays in the page for any 2D filtering needs DOM/CSS can't
  // handle (chat is DOM and unaffected), but the nameplate layer is a
  // pure DOM div tree: one `<div>` per entity, positioned per frame
  // via `Vector3.project(camera)`. Stashed on scene3dForBuilders
  // BEFORE EntityManager so spawn-time `setNameplate` calls can find
  // it via `scene3d.nameplateLayer?.setNameplate(guid, name, root)`.
  //
  // Capture-script standalone path (no canvas.parentElement) returns
  // null from createNameplateOverlay; downstream `?.setNameplate` /
  // `?.tick` calls degrade to no-ops via optional chaining. The mode-1
  // capture verifies this explicitly via window.liveScene3d.nameplateLayer.
  // 2026-05-23 — skip the DOM nameplate overlay entirely under ?hud=none.
  // The per-frame .tick(camera) projection is HUD-coupled visual work
  // (one Vector3.project + DOM transform per visible entity); skipping
  // construction means `scene3d.nameplateLayer` is null and the
  // existing `?.setNameplate` / `?.tick` optional-chaining call sites
  // become no-ops naturally. Pairs with the sprite-nameplate gate in
  // nameplate_sprite.js::ensureNameplateForEntity.
  const _hudDisabled = (() => {
    try {
      if (typeof window === "undefined") return false;
      return new URLSearchParams(window.location.search).get("hud") === "none";
    } catch (_) { return false; }
  })();
  // 2026-07-06 user directive — the DOM-projected nameplate overlay (this
  // NameplateLayer, `#nameplate-layer-3d`) is the SECOND nameplate system,
  // distinct from the THREE.Sprite overhead names in nameplate_sprite.js
  // (`?nameplates`, already default-OFF). It shipped always-on (only `?hud=none`
  // skipped it). Now DEFAULT-OFF: overhead names off unless opted in with
  // `?nameplateDom=on`. Null layer → the `?.setNameplate` / `?.tick` call sites
  // no-op via optional chaining. `?hud=none` still forces off.
  const _nameplateDomEnabled = (() => {
    try {
      if (typeof window === "undefined") return false;
      return new URLSearchParams(window.location.search).get("nameplateDom") === "on";
    } catch (_) { return false; }
  })();
  let nameplateLayer = null;
  if (!_hudDisabled && _nameplateDomEnabled) {
    try {
      const overlay = createNameplateOverlay(canvas);
      if (overlay) {
        nameplateLayer = overlay.layer;
        // ?hudDiet=overlays (R3-2): no per-frame clientWidth read in its tick.
        if (hudDietOn("overlays")) nameplateLayer._size = makeCanvasCssSize(canvas);
        // eslint-disable-next-line no-console
        console.log("[scene3d] nameplate overlay attached:", overlay.domRoot.id);
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[scene3d] createNameplateOverlay failed:", e);
    }
  }
  scene3dForBuilders.nameplateLayer = nameplateLayer;

  // === Retail target indicator (2026-08-02, `?selectionIndicator`) ========
  // The four red corner brackets retail draws around the selected object's
  // projected selection sphere (`VividTargetIndicator::OnDraw`
  // acclient.c:289744, fed by `SmartBox::GetObjectBoundingBox` :144083). A
  // DOM overlay like the nameplate layer — same construction contract, so a
  // capture harness with no `canvas.parentElement` gets null and every call
  // site no-ops through optional chaining. `?hud=none` and
  // `?selectionIndicator=ring|none` skip construction entirely; with no layer
  // the EntityManager falls back to the legacy torus only when the mode
  // actually asks for it.
  let selectionBracketLayer = null;
  if (!_hudDisabled) {
    const mode = readSelectionIndicatorMode();
    if (mode === "brackets" || mode === "both") {
      try {
        const overlay = createSelectionBracketOverlay(canvas);
        if (overlay) {
          selectionBracketLayer = overlay.layer;
          // eslint-disable-next-line no-console
          console.log("[selection] retail bracket overlay attached:", overlay.domRoot.id);
        }
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn("[selection] createSelectionBracketOverlay failed:", e);
      }
    }
  }
  scene3dForBuilders.selectionBracketLayer = selectionBracketLayer;

  // Phase 7.4b — entity manager wires up here so the rAF tick can call
  // tickPerFrame → mixer.update(dt). Constructed BEFORE the liveScene3d
  // object so the wired-into-scene3d field can include it. The
  // shared-drain hook is then installed (window.__scene3dEntityHook)
  // so the 2D drainEvents loop can forward entity events into this
  // manager when ?renderer=3d is active. Phase 7.5 will fully gate
  // the 2D drainEvents off the 3D path; for now we coexist via the
  // hook.
  // FU-1 (2026-06-11): wieldHandAttach — DEFAULT-ON (`!== "off"` reader;
  // `=off` restores the legacy gate) — fixes
  // the in-session-equipped weapon/ammo "drops at the wielder's feet"
  // bug. When ON, flushWieldedDirty (below) admits MissileAmmo through
  // the held-item gate and maps it to Quiver(5)/RightHand(1) when the
  // item carries no ParentLocation, and attachChildToParent retries the
  // holding-location resolve with Quiver(5)→RightHand(1) for an ammo
  // child whose ParentEvent location was 0. `?wieldHandAttach=off` restores
  // the legacy gate / heuristic / root-origin fallback. The EntityManager
  // constructor parses both this and `?wieldedSpawn` (same `!== "off"`
  // default-ON readers); this scope reuses the manager's parsed value.
  const entityManager = new EntityManager(scene3dForBuilders, wasmExports);
  if (!wireframeMode && !entityManager._entityBatch) entityManager._rigPalette = installRigPalette(renderer, scene);
  const wieldHandAttach = entityManager._wieldHandAttach;
  // held-6 (2026-10-08): `?heldMountStrict` (DEFAULT ON), parsed by the
  // EntityManager (entities.js readHeldMountStrictFlag) — see flushWieldedDirty.
  const heldMountStrict = entityManager._heldMountStrict !== false;

  // Wielded-children pass for the local player rig in the world scene
  // + ALL remote players. The recv loop emits kind=47 EntityDetached
  // and kind=49 EntityAttached for every Wielder property transition;
  // we coalesce these per rAF so a bulk equip/dual-wield swap causes
  // ONE attach batch instead of N. The actual attach path lives in
  // EntityManager.attachChildToParent (also used by remote ParentEvent
  // 0xF749 flow); this hook drives it from the property-delta side.
  // Local player and remote players use the same code path.
  let wieldedDirty = new Set();
  let wieldedFlushRaf = 0;
  // FU-2 (2026-08-02) — FIRST-ATTACH RACE. `markWielderDirty` was a one-shot
  // rAF nudge fired from the KIND_SPAWN arm. On login the local player's
  // ObjectCreate lands BEFORE the equipment ObjectCreates that populate the
  // wasm `wielder_index` (lib.rs `apply_inventory_object_create` /
  // `upsert_wielder_index`), so `entityWieldedItems(guid)` is very often an
  // empty Vec at that exact rAF — and nothing ever retried. Result: the
  // wielder shows no weapon until some unrelated later event (a live equip,
  // a PVS respawn) happened to re-mark it.
  //
  // Two-pronged fix, both inert when the entity genuinely wields nothing:
  //   (a) a bounded retry ladder, armed ONLY for wielder-capable spawns
  //       (ItemType::Creature 0x10 or ObjectDescriptionFlag::Player 0x08 —
  //       see target_cycle.js ITEM_TYPE_CREATURE / ODF_PLAYER), and dropped
  //       the instant the wasm reports ANY wielded item;
  //   (b) an event-driven kick off the wasm's own "inventory data became
  //       ready" signal — ClientEvent kind=11 INVENTORY_UPDATED (lib.rs
  //       CLIENT_EVENT_KIND_INVENTORY_UPDATED, published right after
  //       `publish_player_inventory_snapshot` on the same drain pass that
  //       ran `upsert_wielder_index`), which index.html already re-emits on
  //       the plugin bus as `playerInventoryChanged`. That normally resolves
  //       the local player on the very next packet batch; the ladder is the
  //       safety net for remote wielders (whose equipment ObjectCreates are
  //       not part of the local inventory snapshot).
  // Geometric rung delays. Two budgets share one ladder:
  //  * NO-DATA rungs (`WIELD_RUNGS_NO_DATA`) — the wasm `wielder_index` is
  //    still empty for this guid. 5 rungs ≈ 5.7 s; past that the entity
  //    genuinely wields nothing and further polling is waste.
  //    EQUIP-3 (2026-08-02): the NO-DATA budget is now spent ONLY on the
  //    LOCAL player. See `WIELD_NO_DATA_LOCAL_ONLY` below for the wire
  //    evidence — a REMOTE wielder never needs it, and burning it was the
  //    whole of the vis-test's "40 armed / 40 exhausted / 0 resolvedFirst".
  //  * PENDING-MOUNT rungs (the full array) — the snapshot DOES list held
  //    items but their child rigs are not mounted yet. Measured live
  //    2026-08-02 (fresh tailnet1 login, nullRender): the held "Acid Sabra"'s
  //    own rig did not exist until ~20 s after `__bootState==='in-world'`,
  //    because the spawn pump is time-sliced (`?spawnDispatchPerTick`, 6 per
  //    frame) across a full PVS set. A 5.7 s budget retired before it, so the
  //    weapon only landed via the pre-existing preCreate park/drain — which is
  //    exactly the path that silently loses the request when the wielder rig
  //    also isn't built (entities.js:6072-6075). ≈23.7 s covers it with room.
  const WIELD_RETRY_DELAYS_MS = [180, 420, 900, 1600, 2600, 4000, 6000, 8000];
  const WIELD_RUNGS_NO_DATA = 5;
  // EQUIP-3 (2026-08-02) — spend the NO-DATA budget on the LOCAL player only.
  // `?wieldNoDataLadder=all` restores the pre-fix behaviour (every
  // wielder-capable spawn burns 5 rungs while its snapshot is empty).
  //
  // WHY a remote wielder never needs it (measured headless 2026-08-02,
  // Holtburg, probe account, `?nullRender=1`): a remote creature's held item
  // arrives as its OWN `ObjectCreate` carrying `PhysicsDesc.Parent`
  // (ACE `WorldObject_Networking.cs:358-362`, gated by
  // `Player_Tracking.cs:116 TrackEquippedObject`). The wasm turns that single
  // message into BOTH a `KIND_SPAWN` and the `kind=7` ATTACH
  // (`src/lib.rs` `wielded_spawn_on && data.parent_id`), mirroring retail's
  // `unpack_physics_desc` → `set_parent` (acclient.c:322346 / :330260).
  // `attachChildToParent` parks that request in `_pendingAttach` until both
  // rigs exist and `_flushPendingAttach` lands it on the spawn commit — no
  // polling involved. Live trace of every held child in view (own char,
  // "+Tester2", and NPC "Rand, Game Hunter"): wire kinds `1:<setup>:<lb>` +
  // `7:<wielder>:0`, all ending `_attachedParentGuid === wielder`, with
  // `resolvedFirst 0 / resolvedRetry 3` (the 3 were local). Meanwhile the
  // NO-DATA ladder scored `armed 30 / exhausted 27` — 27 ladders × 5 rungs of
  // pure waste (154 timer wakeups + rAF flushes) on one town login.
  //
  // The LOCAL player keeps the budget: its equipment `ObjectCreate`s feed the
  // inventory snapshot on a different pass, and the `playerInventoryChanged`
  // kick below needs a LIVE ladder to have anything to re-mark.
  const WIELD_NO_DATA_LOCAL_ONLY = (() => {
    try {
      return new URLSearchParams(window.location.search)
        .get("wieldNoDataLadder")?.toLowerCase() !== "all";
    } catch (_) { return true; }
  })();
  const wieldedRetry = new Map(); // guid → next index into WIELD_RETRY_DELAYS_MS
  const wieldRetryStats = {
    armed: 0,        // spawns that opened a retry ladder
    fired: 0,        // timer-driven re-flushes
    // 2026-08-02: `resolvedFirst`/`resolvedRetry` are now discriminated by the
    // LADDER RUNG at resolve time, not by whether a ladder existed — see the
    // note at the resolve site. Before that they partitioned the wrong thing
    // and `resolvedFirst` could never be non-zero.
    resolvedFirst: 0, // all held items mounted at rung 0 (no retry timer spent)
    resolvedRetry: 0, // mounted only after >= 1 retry rung / inventory kick
    exhausted: 0,    // ladders that ran out (entity wields nothing — benign)
    invKicks: 0,     // playerInventoryChanged re-marks
    noDataRetired: 0, // EQUIP-3: remote ladders retired at rung 0 (no snapshot)
  };
  /** EQUIP-3 — is `guid` the local player rig? (defensive; 0 when unknown). */
  function _isLocalWielder(guid) {
    try {
      const lpg = (entityManager._localPlayerGuid?.() >>> 0) || 0;
      return lpg !== 0 && lpg === (guid >>> 0);
    } catch (_) { return false; }
  }
  function _armWieldRetry(guid) {
    const g = guid >>> 0;
    if (!g || wieldedRetry.has(g)) return;
    wieldedRetry.set(g, 0);
    wieldRetryStats.armed++;
  }
  function _stepWieldRetry(guid, maxRungs) {
    const g = guid >>> 0;
    const step = wieldedRetry.get(g);
    if (step === undefined) return;
    const cap = Math.min(maxRungs ?? WIELD_RETRY_DELAYS_MS.length,
                         WIELD_RETRY_DELAYS_MS.length);
    if (step >= cap) {
      wieldedRetry.delete(g);
      wieldRetryStats.exhausted++;
      return;
    }
    wieldedRetry.set(g, step + 1);
    setTimeout(() => {
      // The ladder may have been cleared (items resolved) while the timer
      // was in flight — `wieldedRetry.has` is the liveness check.
      if (!wieldedRetry.has(g)) return;
      wieldRetryStats.fired++;
      markWielderDirty(g);
    }, WIELD_RETRY_DELAYS_MS[step]);
  }
  function flushWieldedDirty() {
    wieldedFlushRaf = 0;
    const handle = window.__sessionHandle;
    if (!handle || typeof handle.entityWieldedItems !== "function") return;
    const pending = wieldedDirty;
    wieldedDirty = new Set();
    for (const wielderGuid of pending) {
      let items;
      try { items = handle.entityWieldedItems(wielderGuid >>> 0); }
      catch (_) { continue; }
      if (!Array.isArray(items)) continue;
      // FU-2 (2026-08-02): retry-ladder bookkeeping is done AFTER the attach
      // pass below, keyed on whether every held item actually ENDED UP
      // attached — not merely on the snapshot being non-empty. Measured
      // live 2026-08-02 (fresh login, tailnet1): the snapshot resolved on the
      // very first rAF with 12 entries, so a "snapshot non-empty ⇒ done"
      // ladder retired immediately — yet the held "Acid Sabra" was still
      // unparented at its world spawn pose 8 s later, because at that first
      // flush NEITHER rig existed and the parked request was consumed
      // without landing (`attachChildToParent`'s post-await liveness
      // re-check, entities.js:6072-6075, silently returns when either rig
      // isn't built yet). Re-issuing the attach on each ladder step is what
      // actually closes the race; calling it again once the child is already
      // mounted is a no-op, so this is safe to repeat.
      let heldSeen = 0;
      let heldAttached = 0;
      for (const it of items) {
        const childGuid = it?.guid >>> 0;
        if (childGuid === 0) continue;
        // Held items only (Selectable mask) — armor goes via ObjDesc.
        // FU-1 (2026-06-11): the held-item gate. Default mask 0x3700000 =
        // Melee|Shield|Missile|Caster|TwoHanded. Behind ?wieldHandAttach=on
        // widen to 0x3F00000 (+0x800000 MISSILE_AMMO) so the quarrel/arrow
        // is no longer dropped from the attach pass.
        const heldMask = wieldHandAttach ? 0x3F00000 : 0x3700000;
        if (((it.equipMask >>> 0) & heldMask) === 0) continue;
        // FU-2: is this held child ALREADY mounted on this wielder? That, not
        // the snapshot's length, is what "resolved" means.
        heldSeen++;
        let mounted = false;
        let leftWorld = false;
        try {
          const ci = entityManager.entityMap?.get(childGuid);
          mounted = !!ci && (ci._attachedParentGuid >>> 0) === (wielderGuid >>> 0);
          leftWorld = !!ci?._leftWorld;
        } catch (_) {}
        // held-4 (2026-10-08): a PickupEvent took this item out of the world
        // (held ammo between shots); only its next ParentEvent shows it again.
        // Nothing for this pass to do.
        if (mounted || leftWorld) { heldAttached++; continue; }
        let loc = (it.parentLocation >>> 0) || 0;
        let place = (it.placement >>> 0) || 0;
        if (loc === 0 && heldMountStrict) {
          // held-6 (2026-10-08, `?heldMountStrict`): no authoritative
          // ParentLocation yet — use ACE's own GetPlacementLocation mapping
          // (location AND placement; scene3d/held_location.js), or wait for
          // the server attach when the snapshot cannot decide (MissileWeapon:
          // bow/crossbow vs thrown hangs on a combat style it does not carry).
          const h = heuristicParentLocation(it.equipMask, it.itemType, {
            ammoQuiver: wieldHandAttach,
          });
          if (!h) continue;
          loc = h.loc;
          if (place === 0) place = h.place;
        } else if (loc === 0) {
          // FU-1 (2026-06-11): ACE usually omits PropertyInt::ParentLocation
          // (52) on wielded items, so `parent_location` falls through to 0.
          // With loc=0 the holding-location lookup misses and the weapon mounts
          // at the wielder's ROOT origin — i.e. it "drops" at the feet instead
          // of appearing in the hand on login. Implement the equip_mask
          // heuristic the lib.rs comment promised: Shield→Shield(3); every
          // main-hand weapon/caster (Melee|Missile|Held|TwoHanded)→RightHand(1).
          // (`?heldMountStrict=off` only — the non-retail pre-held-6 guess.)
          const em = it.equipMask >>> 0;
          if (em & 0x00200000) loc = 3;
          else if (em & 0x03500000) loc = 1;
          // FU-1 (2026-06-11): behind ?wieldHandAttach=on, map MissileAmmo
          // (0x00800000) → Quiver(5). attachChildToParent falls back to
          // RightHand(1) when the wielder SetupModel has no Quiver frame.
          else if (wieldHandAttach && (em & 0x00800000)) loc = 5;
        }
        try {
          entityManager.attachChildToParent(childGuid, wielderGuid >>> 0, loc, place);
        } catch (_) {}
      }
      // FU-2: ladder step / retire. Retire when there is nothing held to
      // attach (armour-only wielder, or a genuinely empty snapshot after the
      // budget) or when every held item is mounted. `attachChildToParent` is
      // async, so a request issued THIS pass lands before the next rung.
      if (wieldedRetry.has(wielderGuid >>> 0)) {
        if (items.length > 0 && heldSeen === 0) {
          // Snapshot is populated and this wielder carries nothing HELD
          // (armour/jewellery only — those go through ObjDesc, not the
          // attach pass). Nothing to wait for.
          wieldedRetry.delete(wielderGuid >>> 0);
        } else if (heldSeen > 0 && heldAttached === heldSeen) {
          // 2026-08-02 — `resolvedFirst` used to live in the `else` arm below
          // (the "no ladder armed" branch) and was therefore STRUCTURALLY
          // always 0: `markWielderDirty({retry:true})` arms the ladder on the
          // KIND_SPAWN *before* `flushWieldedDirty` ever runs, so a spawning
          // wielder ALWAYS has `wieldedRetry.has(guid)` true on its first pass
          // and could only ever be counted as `resolvedRetry`. Live captures
          // read `armed 30 / exhausted 27 / resolvedFirst 0` and
          // `40 / 40 / 0` — the zero was the stat, not the world.
          //
          // The rung IS the discriminator: `_armWieldRetry` seeds 0 and
          // `_stepWieldRetry` increments before it schedules the timer, so
          // rung 0 means no retry has been spent yet — i.e. this resolved on
          // the original rAF pass. Anything above 0 cost at least one timer.
          const _rung = wieldedRetry.get(wielderGuid >>> 0) | 0;
          wieldedRetry.delete(wielderGuid >>> 0);
          if (_rung === 0) wieldRetryStats.resolvedFirst++;
          else wieldRetryStats.resolvedRetry++;
        } else if (
          items.length === 0 &&
          WIELD_NO_DATA_LOCAL_ONLY &&
          !_isLocalWielder(wielderGuid)
        ) {
          // EQUIP-3 (2026-08-02): a REMOTE wielder with an empty snapshot has
          // nothing to poll for — its held items ride their own ObjectCreate's
          // PhysicsDesc parent (KIND_SPAWN + kind=7 ATTACH → `_pendingAttach`
          // → `_flushPendingAttach` on the spawn commit), which needs no
          // ladder. Retire at rung 0 instead of burning 5 rungs. See the
          // `WIELD_NO_DATA_LOCAL_ONLY` block for the live wire trace.
          wieldedRetry.delete(wielderGuid >>> 0);
          wieldRetryStats.noDataRetired++;
        } else {
          // Empty snapshot ⇒ short NO-DATA budget; held-but-unmounted ⇒ the
          // full budget (the child rig can be tens of seconds behind).
          _stepWieldRetry(wielderGuid >>> 0,
            items.length === 0 ? WIELD_RUNGS_NO_DATA : undefined);
        }
      } else if (heldSeen > 0 && heldAttached === heldSeen) {
        // No ladder was ever armed for this wielder — a live equip transition
        // (kind=49/47), which `markWielderDirty` deliberately does not arm.
        // Zero rungs by construction, so it belongs in `resolvedFirst` too.
        wieldRetryStats.resolvedFirst++;
      }
    }
  }
  function markWielderDirty(wielderGuid, opts) {
    if (!wielderGuid) return;
    // FU-2 (2026-08-02): `opts.retry` is set ONLY by the KIND_SPAWN arm in
    // loop.js, and only for a wielder-capable meta (creature/player). Live
    // equip transitions (kind=49/47) already imply the index is populated,
    // so they never arm a ladder.
    if (opts && opts.retry) {
      _armWieldRetry(wielderGuid >>> 0);
    } else if (opts && opts.spawn) {
      // Belt-and-braces: the local player's own spawn meta occasionally
      // arrives before the ObjectDescription bits are folded in, so the
      // ItemType/ODF classification in loop.js can read 0. The local guid is
      // always wielder-capable.
      let lpg = 0;
      try { lpg = (entityManager._localPlayerGuid?.() >>> 0) || 0; } catch (_) {}
      if (lpg !== 0 && lpg === (wielderGuid >>> 0)) _armWieldRetry(lpg);
    }
    wieldedDirty.add(wielderGuid >>> 0);
    if (wieldedFlushRaf === 0) {
      wieldedFlushRaf = requestAnimationFrame(flushWieldedDirty);
    }
  }
  // FU-1 (2026-06-11): expose for loop.js's KIND_SPAWN hook — login-time
  // wields have no kind=49 transition event, so the spawn arm nudges the
  // re-sync directly (gated on _wieldHandAttach there).
  entityManager._markWielderDirty = markWielderDirty;
  // FU-2 (2026-08-02): observable retry ledger for headless probes.
  entityManager._wieldRetryStats = wieldRetryStats;
  entityManager._wieldRetryPending = wieldedRetry;
  try {
    window.__diag = window.__diag || {};
    window.__diag.wieldRetry = {
      stats: wieldRetryStats,
      pending: () => Array.from(wieldedRetry.keys()),
    };
  } catch (_) {}
  try {
    const client = window.__pluginClient;
    if (client?.events?.on) {
      // FU-2 (2026-08-02): the wasm-side "inventory data became ready"
      // signal. index.html's kind===11 arm (CLIENT_EVENT_KIND_INVENTORY_
      // UPDATED) re-emits this after the same drain pass that folded the
      // equipment ObjectCreates into `wielder_index`, so re-flushing every
      // wielder with a live retry ladder resolves the local player's login
      // wield on the first packet batch instead of waiting out the ladder.
      client.events.on("playerInventoryChanged", () => {
        if (wieldedRetry.size === 0) return;
        wieldRetryStats.invKicks++;
        for (const g of Array.from(wieldedRetry.keys())) markWielderDirty(g);
      });
      // Plugin facade wraps the ClientEvent payload in CustomEvent.detail.
      // Field names are camelCase (u32Payload, u32Payload2) per the
      // wasm-side ClientEvent struct + index.html drainEvents shape —
      // NOT snake-case. Earlier wave passed snake-case which collapsed
      // to 0, so markWielderDirty(0) silently did nothing.
      const readPayload = (evt) => evt?.detail ?? evt ?? {};
      client.events.on("kind:49", (evt) => {
        // u32Payload2 = new wielder guid; that's the rig that needs a
        // re-sync of its attached children.
        const p = readPayload(evt);
        const w = (p.u32Payload2 >>> 0) || 0;
        markWielderDirty(w);
      });
      client.events.on("kind:47", (evt) => {
        // Prior wielder needs its attached-children set re-synced too
        // (one of its kids just left). attachChildToParent reconciles
        // by diffing entityWieldedItems against _attachedChildren.
        const p = readPayload(evt);
        const w = (p.u32Payload2 >>> 0) || 0;
        markWielderDirty(w);
        // Also instruct the detach side immediately so the mesh
        // unparents from the wielder's hand even before the rAF
        // coalesce runs.
        const child = (p.u32Payload >>> 0) || 0;
        if (child) {
          try { entityManager.attachChildToParent(child, 0, 0, 0); }
          catch (_) {}
        }
      });
    }
  } catch (_) { /* event bus may not be initialized yet */ }

  scene3dForBuilders.entityManager = entityManager;

  // Phase 7.5 — camera switcher. Owns the WASD + mouse-look listeners,
  // the three controllers (PointerLockControls for follow,
  // OrbitControls for orbit, ortho framing for topDown), and the
  // per-frame call into `sessionHandle.setMovementInput(forward,
  // strafe, turn, run)` with camera-relative directions. Constructed
  // AFTER the EntityManager so `getPlayerWorldPos` can resolve the
  // local-player rig once the wire stream lands a Spawn event for the
  // local player. Pre-spawn, the resolver returns null and the
  // switcher falls back to the Holtburg LB centre so the camera has
  // sensible initial framing.
  const cameraSwitcher = new CameraSwitcher({
    scene3d: scene3dForBuilders,
    perspectiveCamera: camera,
    orthoCamera,
    domElement: canvas,
    // Lazy resolver — init3D fires BEFORE the login form completes so
    // the `sessionHandle` argument here is typically `undefined`. Read
    // window.__sessionHandle on each tick instead. The 2D bootstrap
    // sets it from the login handler.
    sessionHandle: () => sessionHandle ?? window.__sessionHandle,
    getPlayerWorldPos: () => {
      // EntityManager exposes the local player's world pos once a
      // Spawn lands for the GUID setLocalPlayerGuid recorded (see the
      // 2D drainEvents loop at index.html:5733).
      const p = entityManager.getLocalPlayerWorldPos?.();
      if (p) return p;
      // Pre-spawn fallback (no rig yet): the recorded spawn/centre LB if known,
      // else a neutral origin. Holtburg is no longer special; the live player
      // pos (above) wins the instant a Spawn lands.
      const k = scene3dForBuilders.playerLbKey ?? scene3dForBuilders.initialCentreLbKey;
      if (typeof k === "number") {
        return {
          x: ((k >>> 24) & 0xff) * METERS_PER_LANDBLOCK + METERS_PER_LANDBLOCK / 2,
          y: ((k >>> 16) & 0xff) * METERS_PER_LANDBLOCK + METERS_PER_LANDBLOCK / 2,
          z: 80,
        };
      }
      return { x: 0, y: 0, z: 80 };
    },
    // Follow-on #2 (2026-05-10) — local player heading in the
    // followYaw convention (CW from +Y north). Used by the
    // turn-to-align math in `computeMovementFromKeys`. Falls back to
    // 0 (north-facing) before the first spawn lands; that matches the
    // default followYaw=0 so the heading error is 0 pre-spawn and the
    // auto-turn doesn't fire prematurely.
    getPlayerHeading: () => entityManager.getLocalPlayerHeading?.() ?? 0,
  });
  scene3dForBuilders.cameraSwitcher = cameraSwitcher;

  const liveScene3d = {
    singleShadow: lighting.singleShadow,
    waterPassMask,
    // Phase X.1 — resolved quality preset. `{ preset, flags, source }`.
    // Each visual-fidelity phase reads its gate from `quality.flags.<flag>`.
    quality,
    // Phase 0.1 — `?shadows=on` URL toggle. See scene3dForBuilders comment.
    shadowsEnabled,
    // Phase 3.3 — Cascaded Shadow Maps. `csmState` is null when CSM
    // is gated off (low/mid quality OR `?shadows=off`). Capture scripts
    // probe `liveScene3d.csmState?.lights.length === 3` to confirm
    // 3-cascade setup.
    csmEnabled,
    csmState,
    renderer,
    scene,
    worldRoot,
    camera,
    orthoCamera,
    cameraSwitcher,
    lightsGroup,
    // Phase 7.6 — `lighting` is the canonical handle bundle from
    // `setupSceneLighting`: `{ sun, ambient, hemisphere, lightsGroup,
    // dispose }`. `tickLightingForCellState` reads through this.
    lighting,
    terrainGroup,
    buildingsGroup,
    staticsGroup,
    cellsGroup,
    entitiesGroup,
    entityManager,
    // Phase 7.0 hello-cube — kept addressable so capture scripts can
    // sanity-check `liveScene3d.scene.children.length > 0` without
    // racing the tick loop.
    helloCube: cube,
    // Phase 7.1 terrain summary — null when init3D is called without
    // real wasm exports (e.g. the 7.0 hello-cube capture path). When
    // populated, carries the shared atlas/road textures + lb count
    // for the 7.1 capture's assertions.
    terrain: terrainSummary,
    // Phase 2.2 — terrain ShaderMaterial registry (one entry per LB).
    // `loop.js::tickPerFrame` iterates this each rAF and pushes the
    // shared `uTime` uniform for the water/lava displacement animation.
    // Surfaced on liveScene3d so capture scripts can probe per-LB
    // uniform state without walking `terrainGroup.children`. Initialized
    // eagerly on scene3dForBuilders above so this reference is the same
    // array that terrain.js pushes into — see the eager init comment.
    terrainMaterials: scene3dForBuilders.terrainMaterials,
    // Phase 7.2 — buildings + statics summaries (null when the Phase
    // 7.2 wasm exports aren't supplied).
    buildings: buildingsSummary,
    statics: staticsSummary,
    // Shared MaterialCache (built lazily by buildings + statics).
    materialCache: scene3dForBuilders.materialCache ?? null,
    // Phase 0.2 — detail tile cache + forceDetail flag, surfaced on
    // liveScene3d so capture scripts can introspect tile-load state.
    detailTileCache: scene3dForBuilders.detailTileCache ?? null,
    forceDetail: !!scene3dForBuilders.forceDetail,
    // Phase 1.2 — terrain detail-normal array (DataArrayTexture, depth=5).
    // Surfaced on liveScene3d so capture scripts can verify load + slice
    // count + the per-LB material has the wired uniform.
    terrainDetailNormalArray:
      scene3dForBuilders.terrainDetailNormalArray ?? null,
    buildingMap3d: scene3dForBuilders.buildingMap3d ?? null,
    buildingBakeCache: scene3dForBuilders.buildingBakeCache ?? null,
    // Phase 7.3 — EnvCell registry + per-LB load summaries. The Map
    // shape (cellId → Group) mirrors the 2D path's `cellContainers`.
    // `envCellsLoaded` is the load-result bundle for the eager Phase
    // 7.3 dungeons (Mite Maze + Holtburg Dungeon). Null when the
    // EnvCell exports / materialCache weren't available.
    cellContainers3d: scene3dForBuilders.cellContainers3d,
    envCellLoadedLbs: scene3dForBuilders.envCellLoadedLbs,
    envCellsLoaded,
    // World-expand step 1 follow-on (2026-05-14): alias the per-LB
    // baker idempotency Sets + once-per-ring opts bags from the build
    // stub onto the live object so `liveScene3d.loadTerrainForLandblock`
    // / `loadBuildingsForLandblock` / `loadStaticsForLandblock` can
    // read both (Set membership for short-circuit, opts for the wasm-
    // export wiring). Objective 10's capture (commit 81482de) surfaced
    // that without the aliasing `this.terrainOpts` was undefined inside
    // the load* hooks → bakeTerrainForLandblock threw. Mirrors the
    // existing cellContainers3d/envCellLoadedLbs aliasing pattern above.
    terrainBakedLbs: scene3dForBuilders.terrainBakedLbs,
    buildingsBakedLbs: scene3dForBuilders.buildingsBakedLbs,
    staticsBakedLbs: scene3dForBuilders.staticsBakedLbs,
    terrainOpts: scene3dForBuilders.terrainOpts,
    buildingsOpts: scene3dForBuilders.buildingsOpts,
    staticsOpts: scene3dForBuilders.staticsOpts,
    // 2026-06-20 barren-wilderness fix: player-centered PVS-expansion ring
    // radius read by loop.js's `tickPvsLoadExpansion` (cells.js). Default 5
    // (11×11 ≈ 960 m), `?pvsRingRadius=N` overrides; see PVS_RING_RADIUS above.
    pvsRingRadius: PVS_RING_RADIUS,
    // Wire-agent — without this alias, loadTerrainForLandblock /
    // loadBuildingsForLandblock / loadStaticsForLandblock (called from
    // handlePositionUpdate when player crosses an LB) pass `this =
    // liveScene3d` to the bakers, where `scene3d.wireframeMode` is
    // undefined → falsy → bakeTerrainForLandblock takes the
    // ShaderMaterial branch even in wire mode. Surfaced 2026-05-21 by
    // the docs/wiretree tour: outer-ring LBs reached via @teleloc were
    // textured while the initial-ring LBs (baked via scene3dForBuilders)
    // were wire. Mirrors the terrainOpts/etc aliasing precedent above.
    wireframeMode: !!scene3dForBuilders.wireframeMode,
    // 2026-08-03 LOAD FIX — loop.js::sampleHorizonSkyRadiance calls
    // renderer.render directly (outside the tick's render step), so it needs
    // the flag on the live bag to honour ?nullRender=1's no-GPU contract.
    nullRender: !!nullRender,
    // Phase 7.6.1 (follow-on #1) — per-SetupModel light registry +
    // summary. `activeLights` is the Array<THREE.PointLight |
    // THREE.SpotLight> that `tickLightingForCellState` sorts by
    // distance and caps at MAX_ACTIVE_LIGHTS (32). Empty when the
    // wasm export is missing or every Setup returned 0 lights.
    activeLights: scene3dForBuilders.activeLights,
    setupLightsSummary,
    // Follow-on #10 — DOM-projected nameplate overlay layer. Null when
    // canvas has no parentElement (some capture standalone paths).
    // Capture scripts read .lastTickVisibleCount + .nodes.size to
    // verify per-frame projection produced live pixel coords.
    nameplateLayer,
    selectionBracketLayer,
    // Workstream Sky-C — dynamic sky lighting / fog controller, wired
    // below after liveScene3d is constructed so its `liveScene3dRef`
    // points at the final object (the controller publishes
    // `skyBackgroundColor` onto it for Sky-D's sky-dome to consume).
    // Null when THREE.DirectionalLight + THREE.AmbientLight aren't
    // available (i.e. when setupSceneLighting was skipped).
    skyLightingController: null,
    // Workstream Sky-C — `skyBackgroundColor` sink for Sky-D's dome.
    // ARGB u32 (0xAARRGGBB). Initialised to the Sky-C fallback fog
    // colour and updated each tick once the wasm SkyState lands.
    skyBackgroundColor: 0xff9cb3d9,
    // Workstream Sky-D — sky-dome + celestial body renderer. Null
    // when THREE / scene aren't available; instantiated below after
    // liveScene3d is constructed so the lazy `liveScene3dRef`
    // captures the final object (Sky-D reads `skyBackgroundColor`
    // and `skyLightingController._lastState.ambColorArgb` through
    // this ref).
    skyDome: null,
    // Clouds-D — volumetric cloud overlay (opt-in via ?clouds=on).
    // Owns the takram CloudsEffect + fullscreen composite quad.
    // null unless the URL flag is set; see CloudOverlay construction
    // block after SkyDome init below.
    cloudOverlay: null,
    weatherSystem: null,
    underwaterSubmersion: null,
    // Workstream Sky-E — resolved SkyObject bakes (Map<id, bake>).
    // Populated by `resolveSkyAssets` kicked off below once Sky-B's
    // populateSkyDescFromRegion lands. Sky-D reads through this when
    // populating celestial bodies.
    skyAssets: null,
    // Task D (ambient-sounds-chain, 2026-05-12) — per-tick ambient
    // roller. Constructed below; `null` here so capture scripts can
    // sanity-check `liveScene3d.ambientRuntime` exists as a field
    // before the construction block runs.
    ambientRuntime: null,
    // Phase F.C — runtime event log probe. The validator in F.D
    // reads via `snapshotEventLog()`. When `?eventLog=on` is absent,
    // `eventLogEnabled` is false and `_pushEventRecord` is a no-op
    // (every wire-in point still calls it; the if-guard is cheap).
    // Cap defends a long session from unbounded memory growth — once
    // EVENT_LOG_CAP records are present, the buffer ring-overwrites
    // and bumps `eventLogOverflow` so the validator knows history was
    // truncated.
    eventLogEnabled,
    eventLog,
    get eventLogOverflow() { return eventLogOverflow; },
    snapshotEventLog() {
      // Defensive copy so the validator can iterate without races
      // against ongoing rAF appends. Records themselves are plain
      // POJOs (no wasm-bindgen handles); JSON-stringifiable.
      return {
        records: eventLog.slice(),
        overflow: eventLogOverflow,
        capped_at: EVENT_LOG_CAP,
      };
    },
    _pushEventRecord: pushEventRecord,
    // Stop hook — future phases use this for renderer hot-swap.
    // sched-timers (2026-06-07): cancel any pending re-arm so a stopped
    // loop leaves no orphaned setTimeout/rAF that could fire one more tick.
    // A1-O4: a stopped 3D loop must hand the frame pump back to the 2D
    // driver (un-claim + queued resume) or chat/net would freeze until
    // the heartbeat watchdog fires (~4 s).
    stop() { running = false; _cancelSchedule(); _releaseFrameDriverClaim(); removeFrameMeter(); },
    // Render-completeness audit (2026-05-29) — GAP 2: re-attach SetupModel
    // lights for geometry that streamed in after the initial boot scan
    // (interior cell lanterns via GAP 1, plus newly-baked buildings/statics).
    // `attachSetupModelLights` is idempotent (per-object `__setupLightScanned`
    // tag), so each re-run only processes fresh geometry. Serialize re-runs
    // onto one chain so two concurrent LB streams can't race the tags.
    _rescanSetupLights(lbKeyOpt) {
      if (!this.wasmExports) return Promise.resolve(null);
      if (Number.isFinite(lbKeyOpt)) {
        if (!this._setupLightsDirtyLbs) this._setupLightsDirtyLbs = new Set();
        this._setupLightsDirtyLbs.add(((lbKeyOpt >>> 0) & 0xffff0000) >>> 0);
      } else {
        this._setupLightsScanAll = true;
      }
      if (this._setupLightsRescanQueued) return this._setupLightsRescanChain;
      this._setupLightsRescanQueued = true;
      const self = this;
      this._setupLightsRescanChain = Promise.resolve(this._setupLightsRescanChain)
        .catch(() => {})
        .then(() => {
          self._setupLightsRescanQueued = false;
          const scanAll = !!self._setupLightsScanAll;
          self._setupLightsScanAll = false;
          let dirty = null;
          if (!scanAll && self._setupLightsDirtyLbs && self._setupLightsDirtyLbs.size > 0) {
            dirty = new Set(self._setupLightsDirtyLbs);
          }
          if (self._setupLightsDirtyLbs) self._setupLightsDirtyLbs.clear();
          return attachSetupModelLights(_buildSetupLightScanView(self, dirty), self.wasmExports);
        })
        .then((summary) => {
          // C3 #6 — fan the per-lb-key light buckets into the LRU so
          // eviction can splice/detach/dispose each LB's SetupModel
          // lights synchronously (lighting.js#releaseLight equivalent,
          // inlined in evict() step 5b). track() is back-compatible —
          // it appends `options.lights` to the existing disposables.
          try {
            const byKey = summary?.lightsByLbKey;
            if (byKey && typeof byKey.forEach === "function" && self.landblockLru) {
              byKey.forEach((lights, lbKey) => {
                if (Array.isArray(lights) && lights.length > 0) {
                  self.landblockLru.track(lbKey, { lights });
                }
              });
            }
          } catch (_) { /* fail-soft */ }
          return summary;
        })
        .catch((e) => {
          // eslint-disable-next-line no-console
          console.warn("[lighting] _rescanSetupLights failed:", e);
          return null;
        });
      return this._setupLightsRescanChain;
    },
    loadEnvCellsForLandblock(landblockId) {
      // ?flightLight (residency.js): no building interiors for an airborne aircraft — the next position update on
      // the ground loads them (world_stream calls this on every update; the build is idempotent per landblock)
      if (flightLightActive()) return Promise.resolve({ skipped: "flightLight" });
      const p = buildEnvCellsForLandblock(this, landblockId, this.wasmExports);
      const lbKeyForLru = (landblockId & 0xffff_0000) >>> 0;
      const self = this;
      // 2026-05-22 — wire-agent: walk the cellsGroup after the bake to
      // pick up the newly-attached EnvCell meshes and add their fill
      // companions. addFillCompanions is idempotent (per-mesh
      // `__wireFillCompanion` tag), so existing companions aren't
      // double-added.
      return Promise.resolve(p).then((r) => {
        // Evicted mid-build: the build already threw its cells away and the
        // LRU entry is gone. Tracking here would re-create it as a phantom
        // resident LB with no content (taking an LRU slot from a real one),
        // and there are no new cells to light or fill.
        if (r?.evictedDuringBuild) return r;
        // LRU wave H4 — pull per-LB disposables off the bake summary so
        // eviction can dispose() per-cell + cell-static BufferGeometries
        // (the biggest GPU-VBO release win at Academy: 568 cells per LB).
        try {
          const dispos = r?.disposables;
          if (dispos && (dispos.geometries?.length || dispos.materials?.length || dispos.textures?.length)) {
            self.landblockLru?.track(lbKeyForLru, dispos);
          } else {
            self.landblockLru?.track(lbKeyForLru);
          }
        } catch (_) {}
        // Render-completeness audit (2026-05-29) GAP 1+2 — light the interior
        // cell props (lanterns/braziers) that just streamed in for this LB.
        // Perf 2026-10-06: NOT for an idempotent / in-flight no-op —
        // world_stream fires this loader on every position update, and the
        // rescan walks statics + buildings + cells + entities: measured 201
        // rescans per 10 s on a settled 1070 session, every one a no-op.
        if (!(r && (r.idempotent || r.inFlight))) self._rescanSetupLights(lbKeyForLru);
        if (self.wireframeMode && self.materialCache && self.cellsGroup) {
          self.materialCache.addFillCompanions(self.cellsGroup);
          // Phase 5 PView render-order fix (2026-05-25): re-stamp layer 1
          // across cellsGroup after fill companions land. addFillCompanions
          // creates new Mesh siblings that default to layer 0; without this
          // sweep they'd ghost-render in the indoor world pass (layer 0) and
          // miss the post-clearDepth cells pass.
          self.cellsGroup.traverse((o) => o.layers.set(1));
        }
        return r;
      });
    },
    // === World-expand step 1 — Objective 5 — per-LB lazy 3D loaders ===
    // Sibling hooks to `loadEnvCellsForLandblock` for the three other
    // 3D layers (terrain / buildings / statics). The Objective 6 lazy
    // `handlePositionUpdate` hook in `index.html` reads these three
    // symbols off `window.liveScene3d` and fires them when the player
    // crosses an LB boundary. Each delegates to the same per-LB baker
    // the ring driver uses, so the lazy-walk path and the initial-bake
    // path share the same code-path (matching the cells.js pattern).
    //
    // Idempotency lives in the baker (`scene3d.{terrain,buildings,
    // statics}BakedLbs: Set<u32>`); a second call for an already-baked
    // LB short-circuits with `null` (mirrors `loadEnvCellsForLandblock`
    // which returns `idempotent:true` for already-loaded LBs).
    //
    // `this.{terrain,buildings,statics}Opts` is set by the
    // corresponding ring driver (`bakeTerrainRing`, `bakeBuildingsRing`,
    // `bakeStaticsRing`) on first call — see commits 7145f11 / 9ea1601
    // / 11eb8f6 (terrain stashes via `scene3d.terrainOpts = opts`;
    // buildings + statics stash via the small follow-ons in this same
    // commit). The lazy hook is fail-soft when the field is missing
    // (init3D failed early or wasm exports are absent) because the
    // bakers raise an explicit error if `opts` is required but unset.
    // 2026-06-09 — guard a per-LB streaming baker (`run` returns the bake
    // promise) against the OOM-crash failure mode (see stream_bake_guard.js):
    // in-flight dedup + post-failure cooldown, never rejects.
    _guardedStreamBake(kind, lbKey, run, opts) {
      if (!this._streamGuardState) {
        this._streamGuardState = createStreamGuardState();
        // Session 7 (1114 §3) — teleport-window starvation surface:
        // window.__diag.bakeWait() summarizes per-(kind,LB) guard waits
        // (pre-admission skips/cap vs in-run duration, urgent-lane
        // engagement). Read-only, on-demand; installed with the state bag
        // so it exists from the first guarded bake.
        try {
          if (typeof window !== "undefined") {
            if (!window.__diag) window.__diag = {};
            const state = this._streamGuardState;
            window.__diag.bakeWait = (opts2) => summarizeStreamBakeWait(state, opts2);
          }
        } catch (_) { /* fail-soft */ }
      }
      return guardedStreamBake(this._streamGuardState, kind, lbKey, run, opts);
    },
    // `prefetchedMesh` (3rd arg, A4 2026-07-11 s13 — loadTerrainRing only):
    // a base heightmap mesh the ring facade batch-fetched. The CALLER owns
    // freeing it — this loader threads it into bakeTerrainForLandblock's
    // `opts.prefetchedMesh` (which skips its own single-element fetch AND
    // never frees a prefetched mesh, terrain.js:3738), and the already-baked
    // fast-path / guard-skip below also never free it. runTerrainRingBatch
    // frees every prefetched mesh after the whole ring settles.
    loadTerrainForLandblock(lbX, lbY, prefetchedMesh) {
      const lbKeyForLru = lbKeyFromXY(lbX, lbY);
      // streamFix (2026-07-02): already-baked fast-path BEFORE the guard's
      // synchronous in-flight claim — an idempotent re-fire (position-update
      // 3×3 ring, PVS re-sweep) must not consume one of the 6 global bake
      // slots for a task-long no-op, or same-frame statics/buildings fires
      // and the PVS stream queue read a full budget and skip (see the
      // STREAM_FIX_ENABLED note at the top of this file). touch() keeps the
      // LRU recency the old track()-on-null path provided.
      if (
        STREAM_FIX_ENABLED &&
        this.terrainBakedLbs instanceof Set &&
        this.terrainBakedLbs.has(lbKeyForLru)
      ) {
        // Phase 9a warm-park: marks stay set while parked, so this
        // fast-path IS the unpark seam — re-attach instead of re-bake.
        try {
          if (this.landblockLru?.isParked?.(lbKeyForLru)) this.landblockLru.unpark(lbKeyForLru);
        } catch (_) {}
        try { this.landblockLru?.touch?.(lbKeyForLru); } catch (_) {}
        return Promise.resolve(null);
      }
      const self = this;
      // streamFix (2026-07-02): player-blocking (current-LB/3×3) bakes are
      // exempt from the guard's global in-flight cap so a fresh town can
      // start painting while stale far-ring bakes drain. false when
      // ?streamFix=off (helper reads the flag).
      const _urgentSlot = { urgent: isNearPlayerLb(this, lbKeyForLru) };
      return this._guardedStreamBake("terrain", lbKeyForLru, async () => {
        // A1-part2 (permanent-barren belt-and-suspenders): if the
        // once-per-ring opts bag is missing (init3D's bakeTerrainRing
        // threw early so `scene3d.terrainOpts` was never stashed), lazily
        // resolve it here centred on the ring centre LB rather than
        // letting `bakeTerrainForLandblock` throw "opts missing" and
        // permanently strip terrain for this LB. Guarded so a resolve
        // throw is non-fatal (we still hand the baker the unset opts and
        // let its own explicit error surface).
        if (!self.terrainOpts) {
          try {
            // Spawn-driven boot: the retired Holtburg ring no longer stashes
            // terrainOpts, so this lazy resolve is now the PRIMARY path. Centre
            // the ring opts on the LB being loaded (the spawn LB on the first
            // call) and record it as the scene's centre/player LB for terrain
            // LOD + LRU + the camera fallback — replacing the old hardcoded
            // Holtburg centre. Set on both facades (this loader's `self` is the
            // liveScene3d facade; readers also hit `scene3dForBuilders`).
            if (typeof self.initialCentreLbKey !== "number") {
              self.initialCentreLbKey = lbKeyForLru;
              self.playerLbKey = lbKeyForLru;
              scene3dForBuilders.initialCentreLbKey = lbKeyForLru;
              scene3dForBuilders.playerLbKey = lbKeyForLru;
            }
            self.terrainOpts = await resolveTerrainRingOpts(
              self,
              self.wasmExports,
              lbX,
              lbY,
              self
            );
          } catch (_) {
            /* resolve best-effort; baker raises its own opts error */
          }
        }
        // Terrain bake handles its own wire-fill companion (second mesh
        // per LB sharing geometry, added directly to terrainGroup by
        // `bakeTerrainForLandblock` — see scene3d/terrain.js:1335ish).
        // No post-bake walk needed.
        // A4: when the ring facade handed us a batched base mesh, pass it
        // through as opts.prefetchedMesh so the baker skips its single-element
        // fetch_landblock_heightmaps. Shallow-spread so the once-per-ring
        // terrainOpts stay shared by reference (matches bakeTerrainRing's
        // per-LB perLbOpts). No prefetch → the original terrainOpts (solo).
        const bakeOpts = prefetchedMesh
          ? { ...self.terrainOpts, prefetchedMesh }
          : self.terrainOpts;
        const lbMesh = await bakeTerrainForLandblock(
          self,
          lbX,
          lbY,
          bakeOpts,
          self.wasmExports
        );
        const lru = self.landblockLru;
        if (lru) {
          // `lbMesh` is null on idempotent re-call (already baked). Track
          // unconditionally so re-entries refresh lastTouchMs; only stash
          // disposables when the bake produced a fresh per-LB Mesh.
          try {
            if (lbMesh?.geometry && lbMesh?.material) {
              const disposables = {
                geometries: [lbMesh.geometry],
                // Skip the shared `_wireTerrainMaterial` / `_wireTerrainFillMaterial`
                // (wire mode uses two cache-owned MeshBasicMaterials); the per-LB
                // ShaderMaterial is the textured-mode case.
                materials: lbMesh.material?.userData?.__cacheOwned ? [] : [lbMesh.material],
                // #23 — vertexTypesTexture + (optional) TexMerge
                // mergeDataTexture are both per-LB DataTextures.
                // `.filter(Boolean)` drops the null mergeDataTexture on the
                // off path (`?texMerge` not set / no merge data).
                textures: [
                  lbMesh.userData?.vertexTypesTexture,
                  lbMesh.userData?.mergeDataTexture,
                ].filter(Boolean),
              };
              lru.track(lbKeyForLru, disposables);
            } else {
              lru.track(lbKeyForLru);
            }
          } catch (_) {}
        }
        // Terrain-VFX ATTACH seam (Wave 0B, plan §2.2.1). There is NO event on
        // `terrainGroup.add` and we deliberately do not monkey-patch it, so
        // this is the hook: `lbMesh` is the freshly-baked mesh (null on an
        // idempotent re-call, which the spine ignores). Fail-soft — terrain
        // must never depend on a VFX module.
        try { terrainVfxNoteLandblockMesh(self, lbMesh); } catch (_) {}
        return lbMesh;
      }, _urgentSlot);
    },
    // A4 (2026-07-11 s13) — batched 3×3 terrain-ring facade. Replaces the
    // 9-solo loadTerrainForLandblock loop (each a single-element
    // fetch_landblock_heightmaps N+1) that world_stream + the legacy
    // index.html block fired per position update. Batch-fetches the ring's
    // not-yet-baked heightmaps in ONE wasm call, then fans out through the
    // SAME guarded loadTerrainForLandblock path (guard + LRU + warm-park +
    // subdiv) passing each prefetched base mesh, so per-LB behavior is
    // byte-identical to solo. Do NOT route through bakeTerrainRing — it lacks
    // that machinery (docs/1120-appendix.md Conflict C2). ?terrainRingBatch=off
    // → pure solo loop. All ownership + all-or-nothing-fallback (F1) logic
    // lives in runTerrainRingBatch (terrain_ring.js).
    loadTerrainRing(cx, cy) {
      // S15b ?fixedGrid (docs/PLAN-fixed-slot-grid-residency-2026-07-11.md §2):
      // route the two position-update ring drivers (world_stream.js + the legacy
      // index.html A15-Q4-SYNC block — this facade is their shared terrain
      // call-site, so BOTH are routed here with zero driver edits) through the
      // player-centered slot grid. The grid decides WHAT terrain should be
      // resident (shift-in-place; interior untouched; steady-state = no work;
      // teleport = whole-grid invalidate == today) and calls BACK into
      // `_runTerrainRingBatch` for the FETCH, so the HOW stays byte-identical to
      // the flag-off path below. DEFAULT-ON since the S16 flip (2026-07-11);
      // `?fixedGrid=off` short-circuits the `&&` on the false const before any
      // grid access, leaving the flag-off path byte-identical to the pre-S15
      // ring driver (the escape / ship gate).
      if (FIXED_GRID_ENABLED && this._fixedGrid) {
        // B1 sealed-aware gate: while inside a sealed dungeon the outdoor ring is
        // culled + LRU-reclaimed, so shifting/re-fetching it is pure waste —
        // FREEZE the grid (no update/fetch/assert). On the sealed→outdoor
        // transition force a full re-seed: the sealed-evict LRU reclaimed our
        // terrain while frozen, so the grid's residency record is stale and a
        // plain shift would leave interior holes.
        if (FIXED_GRID_SEALED_FREEZE && (this._sealedEvictLbKey || 0) !== 0) {
          this._fixedGridSealedFrozen = true;
          return;
        }
        if (this._fixedGridSealedFrozen) {
          this._fixedGrid.center = null; // next update() takes the seed path (whole-ring re-fetch)
          this._fixedGridSealedFrozen = false;
        }
        const res = this._fixedGrid.update(cx, cy);
        // S15c vacated-edge → whole-LB park (docs/PLAN §5.4). The grid's
        // releaseEdge seam already fed `res.vacated` to the scheduler's
        // onVacated INSIDE update() (see the grid construction wiring). Here we
        // close the lifecycle:
        //   - teleport/seed → reset(): drop pending; the whole-grid-invalidate
        //     path stays owned by the LRU's evict-on-teleport reclaim (the grid
        //     never fires releaseEdge on a teleport either) — constraint #3.
        //   - shift → onResident(res.incoming): a re-entering edge cancels its
        //     scheduled park (the anti zig-zag-storm guard, s11 failure class).
        //   - drain() EVERY tick (incl. no-move) issues parks for keys that have
        //     stayed continuously vacated ≥ hysteresis — so a walk-then-stand
        //     still parks the trailing edge once it ages out.
        const sched = this._edgeParkScheduler;
        if (sched) {
          try {
            if (res.seed || res.teleport) sched.reset();
            else if (res.moved) sched.onResident(res.incoming);
            sched.drain();
          } catch (_) { /* park scheduling is best-effort — never break streaming */ }
        }
        // Steady tick under ?diag=1: assert the grid's resident record against
        // the real bake state. The post-crossing grace (FIXED_GRID_DIAG_GRACE_MS)
        // classifies the async bake-window `unbacked` as transient so a full diag
        // battery gates on "0 non-transient warns"; real/persistent divergence
        // still warns loudly with the diff.
        if (FIXED_GRID_DIAG && !res.moved) {
          try {
            this._fixedGrid.assertResidency({
              baked: this.terrainBakedLbs instanceof Set ? this.terrainBakedLbs : new Set(),
              inFlight: terrainInFlightLbKeys(this._streamGuardState),
              graceMs: FIXED_GRID_DIAG_GRACE_MS,
            });
          } catch (_) { /* diag is best-effort */ }
        }
        return;
      }
      return this._runTerrainRingBatch(cx, cy);
    },
    // The batched-fetch dispatch, factored out of loadTerrainRing so the
    // fixedGrid driver (above) and the flag-off path share ONE fetch path
    // (grid decides WHAT, this decides HOW). A4 (2026-07-11 s13) — batched 3×3
    // terrain-ring facade: replaces the 9-solo loadTerrainForLandblock loop
    // (each a single-element fetch_landblock_heightmaps N+1). Batch-fetches the
    // ring's not-yet-baked heightmaps in ONE wasm call, then fans out through
    // the SAME guarded loadTerrainForLandblock path (guard + LRU + warm-park +
    // subdiv) passing each prefetched base mesh, so per-LB behavior is
    // byte-identical to solo. Do NOT route through bakeTerrainRing — it lacks
    // that machinery (docs/1120-appendix.md Conflict C2). ?terrainRingBatch=off
    // → pure solo loop. All ownership + all-or-nothing-fallback (F1) logic lives
    // in runTerrainRingBatch (terrain_ring.js).
    _runTerrainRingBatch(cx, cy) {
      return runTerrainRingBatch({
        cx,
        cy,
        ringBatchEnabled: TERRAIN_RING_BATCH_ENABLED,
        wasmExports: this.wasmExports,
        terrainBakedLbs: this.terrainBakedLbs,
        isNearPlayerLb,
        scene3d: this,
        lbKeyFromXY,
        loadTerrainForLandblock: (lbX, lbY, pm) =>
          this.loadTerrainForLandblock(lbX, lbY, pm),
      });
    },
    // 2026-10-09 — character-select warm-up (app/spawn_preview.js): stream the
    // world around where the selected character last stood BEFORE it enters,
    // through the loaders the position stream uses (world_stream.js): the
    // fixed-grid terrain ring and the 3×3's buildings + statics outdoors, the
    // landblock's EnvCells indoors; and frame the spot with the camera. A
    // player already in the world wins (nothing happens). Pre-spawn the LRU
    // evicts nothing (tickEviction bails without a current landblock) and the
    // terrain LOD re-centres on the first real landblock change, so a wrong
    // guess only costs the download. Returns what it started (diag), or null.
    previewSpawnArea(loc) {
      const cell = (Number(loc?.cell) >>> 0) || 0;
      if (!cell) return null;
      try {
        const pose = window.__sessionHandle?.getLocalPlayerPose?.();
        if (pose) {
          try { pose.free?.(); } catch (_) {}
          return null;
        }
      } catch (_) {}
      const lbId = ((cell >>> 16) << 16) >>> 0;
      const cx = (lbId >>> 24) & 0xff;
      const cy = (lbId >>> 16) & 0xff;
      const indoor = (cell & 0x7fff) >= 0x100;
      const x = Number.isFinite(+loc.x) ? +loc.x : 96;
      const y = Number.isFinite(+loc.y) ? +loc.y : 96;
      const z = Number.isFinite(+loc.z) ? +loc.z : 80;
      try { this.cameraSwitcher?.setPreviewTarget?.({ x: cx * 192 + x, y: cy * 192 + y, z }); } catch (_) {}
      if (indoor) {
        this.loadEnvCellsForLandblock?.(lbId);
      } else {
        this.loadTerrainRing?.(cx, cy);
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || nx > 0xff || ny < 0 || ny > 0xff) continue;
            this.loadBuildingsForLandblock?.(nx, ny);
            this.loadStaticsForLandblock?.(nx, ny);
          }
        }
      }
      this._spawnPreview = { cell, indoor, startedMs: performance.now() };
      return this._spawnPreview;
    },
    /** Drop the preview camera target (the select screen closed). */
    clearSpawnPreview() {
      try { this.cameraSwitcher?.setPreviewTarget?.(null); } catch (_) {}
    },
    // 2026-10-09 — the location-independent half of the warm-up: the terrain
    // setup chain every first outdoor landblock awaits (BC7 atlas, road tile,
    // detail textures, alpha masks, …). Its fetches and atlases are memoised
    // on the scene, so the real ring resolve later reuses them; the returned
    // ring-opts bag is discarded (terrainOpts and the LOD centre are left to
    // the real spawn). Once per session.
    warmTerrainAssets() {
      if (!this._terrainWarm) {
        this._terrainWarm = resolveTerrainRingOpts(this, this.wasmExports, 0, 0, this)
          .then(() => true, () => false);
      }
      return this._terrainWarm;
    },
    loadBuildingsForLandblock(lbX, lbY) {
      const lbKeyForLru = lbKeyFromXY(lbX, lbY);
      // streamFix (2026-07-02): already-baked fast-path before the guard
      // slot claim — see loadTerrainForLandblock + STREAM_FIX_ENABLED.
      if (
        STREAM_FIX_ENABLED &&
        this.buildingsBakedLbs instanceof Set &&
        this.buildingsBakedLbs.has(lbKeyForLru)
      ) {
        // Phase 9a warm-park: see loadTerrainForLandblock.
        try {
          if (this.landblockLru?.isParked?.(lbKeyForLru)) this.landblockLru.unpark(lbKeyForLru);
        } catch (_) {}
        try { this.landblockLru?.touch?.(lbKeyForLru); } catch (_) {}
        return Promise.resolve(null);
      }
      const self = this;
      // streamFix (2026-07-02): see loadTerrainForLandblock.
      const _urgentSlot = { urgent: isNearPlayerLb(this, lbKeyForLru) };
      return this._guardedStreamBake("buildings", lbKeyForLru, async () => {
        const r = await bakeBuildingsForLandblock(
          self,
          lbX,
          lbY,
          self.buildingsOpts,
          self.wasmExports
        );
        // LRU wave H4 — buildings have zero per-LB disposables (every
        // geometry+material is cache-shared cross-LB); track() with empty
        // disposables registers the lbKey so eviction can still remove
        // the per-placement Groups from `buildingsGroup` + drop their
        // `buildingMap3d` entries.
        try {
          const dispos = r?.disposables;
          if (dispos && (dispos.geometries?.length || dispos.materials?.length || dispos.textures?.length)) {
            self.landblockLru?.track(lbKeyForLru, dispos);
          } else {
            self.landblockLru?.track(lbKeyForLru);
          }
        } catch (_) {}
        // ?objRadius (perf T7, default off ⇒ no-op): a bake landing outside
        // the near radius is hidden on arrival.
        afterObjectBake(self, lbKeyForLru);
        // flight experience (lb_presence.js objectsAttached): `buildingsBakedLbs`
        // is set BEFORE the fetch + attach; this is the moment the nodes exist.
        noteObjectsAttached(self, lbKeyForLru, "b");
        // GAP 2 (2026-05-29) — light newly-streamed building geometry.
        if ((r?.placementCount ?? 0) > 0 && !flightLightActive()) self._rescanSetupLights(lbKeyForLru);
        if (self.wireframeMode && self.materialCache && self.buildingsGroup) {
          self.materialCache.addFillCompanions(self.buildingsGroup);
        }
        return r;
      }, _urgentSlot);
    },
    loadStaticsForLandblock(lbX, lbY) {
      const lbKeyForLru = lbKeyFromXY(lbX, lbY);
      // sealedStaticsSkip (2026-07-11, see statics.js SEALED_STATICS_SKIP_ON):
      // inside a sealed dungeon every outdoor statics build is invisible
      // (sealedCull) and unreachable on foot (no mouth) — skip the build
      // BEFORE the fetch/guard-slot claim. Not marked baked, so the
      // per-position-packet re-fires stay a cheap boolean and any future
      // non-sealed approach builds normally. Measured at Town Network:
      // removes a ~2,500-child mountain-wall scenery build + script-anchor
      // attach landing exactly in the player's first-input window.
      if (SEALED_STATICS_SKIP_ON && this._sealedEvictLbKey) {
        return Promise.resolve(null);
      }
      // streamFix (2026-07-02): already-baked fast-path before the guard
      // slot claim — see loadTerrainForLandblock + STREAM_FIX_ENABLED.
      if (
        STREAM_FIX_ENABLED &&
        this.staticsBakedLbs instanceof Set &&
        this.staticsBakedLbs.has(lbKeyForLru)
      ) {
        // Phase 9a warm-park: see loadTerrainForLandblock.
        try {
          if (this.landblockLru?.isParked?.(lbKeyForLru)) this.landblockLru.unpark(lbKeyForLru);
        } catch (_) {}
        try { this.landblockLru?.touch?.(lbKeyForLru); } catch (_) {}
        return Promise.resolve(null);
      }
      const self = this;
      // streamFix (2026-07-02): see loadTerrainForLandblock.
      const _urgentSlot = { urgent: isNearPlayerLb(this, lbKeyForLru) };
      return this._guardedStreamBake("statics", lbKeyForLru, async () => {
        const r = await bakeStaticsForLandblock(
          self,
          lbX,
          lbY,
          self.staticsOpts,
          self.wasmExports
        );
        // LRU wave H4 — per-LB owned BufferGeometries (one per unique
        // modelId, plus per-modelId degraded LOD geom). Materials are
        // cache-shared. `r` is null on idempotent re-call — track without
        // disposables in that case to refresh lastTouchMs.
        try {
          const dispos = r?.disposables;
          if (dispos && (dispos.geometries?.length || dispos.materials?.length || dispos.textures?.length)) {
            self.landblockLru?.track(lbKeyForLru, dispos);
          } else {
            self.landblockLru?.track(lbKeyForLru);
          }
        } catch (_) {}
        // ?objRadius (perf T7, default off ⇒ no-op): see the buildings loader.
        afterObjectBake(self, lbKeyForLru);
        // flight experience: statics (= all procedural scenery, the trees) attached now
        // (`staticsBakedLbs` is set before the fetch + attach, statics.js).
        noteObjectsAttached(self, lbKeyForLru, "s");
        // GAP 2 (2026-05-29) — light newly-streamed static geometry.
        if ((r?.placementCount ?? 0) > 0 && !flightLightActive()) self._rescanSetupLights(lbKeyForLru);
        if (self.wireframeMode && self.materialCache && self.staticsGroup) {
          self.materialCache.addFillCompanions(self.staticsGroup);
        }
        return r;
      }, _urgentSlot);
    },
    // === Phase D.1 — per-LB lazy ACE spawn injector ===
    // Third placement stream (per `docs/hypotheticalmethod.md`'s
    // three-stream merge contract). Fetches pre-staged JSONL from
    // `/dist/spawns/<lb_hex>.spawns.jsonl` via `fetch_landblock_spawns`,
    // resolves each record's wcid to a SetupModel DID via the staged
    // `wcid_to_setup.json` lookup, and replays each through
    // `window.__scene3dEntityHook` (the SAME entry point a live ACE
    // would use). Idempotent — re-firing for an already-injected LB
    // is a no-op. See `scene3d/spawns.js` for the full contract.
    //
    // Called by the lazy LB-entry hook in `index.html`
    // (`handlePositionUpdate`) sitting alongside loadTerrain /
    // loadBuildings / loadStatics. No ring-bake equivalent: ACE
    // spawns are intentionally lazy (the wire's KIND_SPAWN on a live
    // server arrives per-LB-radius, not in bulk at boot).
    loadSpawnsForLandblock(lbX, lbY) {
      return ensureSpawnsForLandblock(lbX, lbY, this, this.wasmExports);
    },
    // Reference back to the wasm exports the caller passed in. Phases
    // 7.1+ pull from this rather than re-importing.
    wasmExports,
    sessionHandle,
  };
  // Streaming creates the active placement map on the live scene after
  // login. The builder passed to the constructor can still have a null
  // buildingMap3d, even though the entity manager is already shared.
  cameraSwitcher.scene3d = liveScene3d;
  window.liveScene3d = liveScene3d;
  // ── Dismemberment (Phase 3, ?dismember=off escape) ───────────────────
  // DEFAULT-ON since the 2026-08-02 owner flip: the reader is `!== "off"`, so
  // an ABSENT param resolves ON and the module + vendored three-pinata slicer
  // DO load on the default arm. Only `?dismember=off` skips the import.
  // (This note previously claimed a strict `=on` opt-in — audit 2026-08-02.)
  // Diag-driven
  // for now (window.__diag.dismember); death-event automation is queued in
  // DISMEMBERMENT_HANDOFF.md pending the owner's 1070 eye session.
  if (new URLSearchParams(window.location.search).get("dismember") !== "off") {
    import("./dismember.js")
      .then((m) => m.installDismemberDiag())
      .catch((err) => console.warn("[dismember] failed to load:", err));
  }
  // ── Carnage automation (Phase 5, ?carnage=off escape) ────────────────
  // DEFAULT-ON since 2026-08-02 (reader is `!== "off"`; absent ⇒ ON).
  // Hits accumulate per limb from broadcast splatter events → limp → sever →
  // death finisher (entities.js reaches it via window.__carnageOnDeath).
  // Wants ?limbDamage=on alongside for the limp to render, and pairs with
  // ?ragdoll=on for the full effect; sever works standalone.
  if (new URLSearchParams(window.location.search).get("carnage") !== "off") {
    import("./carnage.js")
      .then((m) => m.installCarnage())
      .catch((err) => console.warn("[carnage] failed to load:", err));
  }
  // ── Kill-direction resolver (rides ?ragdoll) ─────────────────────────
  // Subscribes damageDealt/damageTaken to learn WHERE a killing blow came
  // from, so death ragdolls topple away from the attacker instead of always
  // toward model +X. Splatter quadrants are fed from play_effect_vfx.js and
  // projectile impacts from entities.js `setVelocity`; this gate only wires
  // the bus listeners + `window.__diag.killImpulse`.
  if (new URLSearchParams(window.location.search).get("ragdoll") !== "off") {
    import("./kill_impulse.js")
      .then((m) => m.installKillImpulse())
      .catch((err) => console.warn("[kill-impulse] failed to load:", err));
  }
  // ── Blood decals (Phase 6, ?blood=off escape) ────────────────────────
  // DEFAULT-ON since 2026-08-02 (reader is `!== "off"`; absent ⇒ ON).
  // Persistent liquid stains on dungeon walls/floors/ceilings, terrain and
  // tree trunks from combat splatter; pools under settled bodies/pieces via
  // window.__bloodPools. One InstancedMesh, shader-side aging — additive
  // only, never touches world meshes/materials.
  if (new URLSearchParams(window.location.search).get("blood") !== "off") {
    import("./blood_decals.js")
      .then((m) => m.installBloodDecals())
      .catch((err) => console.warn("[blood] failed to load:", err));
  }
  // ── Film mode (2026-10-13, ?filmMode=on, DEFAULT OFF) ─────────────────
  // Agentic cinematography (scene3d/film/SPEC.md). An exact-match opt-in:
  // only `?filmMode=on` loads the film runtime; absent, `=1`, `=true` and
  // `=ON` load nothing. The module is reached ONLY through this dynamic
  // import (never statically), so the boot graph and the modulepreload block
  // are unchanged. Its dependencies are injected (film page modules never
  // import stateful scene3d modules); it installs `window.__film`. The
  // particle cull seams come from the SAME particle_manager.js instance that
  // entities.js / statics.js load (also only here, under the flag): takes run
  // the RP6 cull every tick and the particle query sees every manager.
  if (new URLSearchParams(window.location.search).get("filmMode") === "on") {
    Promise.all([import("./film/index.js"), import("./particles/particle_manager.js")])
      .then(([m, pm]) => m.installFilmMode({
        liveScene3d,
        THREE,
        sessionHandle: liveScene3d.sessionHandle,
        wasmExports: liveScene3d.wasmExports,
        particleCull: {
          setParticleCullConfig: pm.setParticleCullConfig,
          allParticleManagers: pm.allParticleManagers,
        },
      }))
      .catch((err) => console.warn("[film] failed to load:", err));
  }
  // ── Vehicles (2026-11-01, ?vehicles=on, DEFAULT OFF) ───────────────────
  // holtburger vehicles (docs/vehicles-2026-11-01/DESIGN.md): an exact-match
  // opt-in, reached ONLY through this dynamic import, so the boot graph is
  // unchanged and a session without the flag never announces the vehicle
  // capability (the server then never sends it a vehicle message). Installs
  // `window.__vehicles` and `liveScene3d.vehicles.afterTick`.
  if (new URLSearchParams(window.location.search).get("vehicles") === "on") {
    import("./vehicle/index.js")
      .then((m) => m.installVehicles({ liveScene3d, THREE, window }))
      .catch((err) => console.warn("[vehicles] failed to load:", err));
  }
  // ── Terrain-VFX spine (Wave 0B, plan §2.2) ────────────────────────────
  // Constructed HERE, immediately after `window.liveScene3d` is set, because
  // (a) its facade-hook install must reach `window.liveScene3d` (the
  // dual-facade footgun `terrain_batch.js:548` documents) and (b) its flag
  // readers fall back to `liveScene3d.quality.flags` for their preset default.
  // THREE and the renderer are INJECTED — the module imports no three, which
  // is what keeps `test_terrain_vfx_lifecycle.mjs` a pure-node test. Parented
  // as a SIBLING of terrainGroup under worldRoot (identical transform, AC
  // space) so the LRU's `terrainGroup.children` park/evict scans and the LOD
  // rebake's dispose loop never see VFX objects.
  // Hard no-op under `?terrainVfx=off` and `?wireframe=1` (plan §8 risk 8 —
  // the guard lives once inside the spine, not per family), and inert until a
  // Wave-1+ family provider registers. Exposes `window.__terrainVfx`.
  try {
    initTerrainVfx({
      THREE,
      scene3d: liveScene3d,
      parent: worldRoot,
      renderer,
    });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[terrainVfx] initTerrainVfx threw (terrain VFX disabled):", e);
  }
  // Item 12 (Fix 12B) — Underwater monster submersion renderer (DEFAULT ON;
  // `?underwaterSubmersion=off` escape).
  try {
    liveScene3d.underwaterSubmersion = createUnderwaterSubmersionRenderer({
      renderer,
      scene3d: liveScene3d,
    });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[underwaterSubmersion] init failed:", e);
    liveScene3d.underwaterSubmersion = null;
  }
  // ── FAR COMPOSITE RING (2026-08-02) ───────────────────────────────────
  // Same parenting rationale as the VFX spine: a SIBLING of terrainGroup under
  // worldRoot, so it inherits the AC-space transform while the terrain LRU's
  // park/evict scans, the LOD-rebake dispose walker and cullTerrainGroup —
  // all of which walk `terrainGroup.children` — never see a far patch.
  // Installs `window.__farTerrainState()` unconditionally (the fog stage
  // reports through it too); allocates nothing unless `?farRing=on`.
  try {
    initFarTerrain(liveScene3d, { parent: worldRoot, renderer });
    // ?worldTier (flight experience Phase 4, DEV opt-in; ?flightView turns it on when flying): the whole map +
    // ocean as a CDLOD tier under the far ring. No-op (nothing allocated or fetched) when off.
    try {
      if (flightViewEnabled()) {
        initWorldTerrain(liveScene3d, { parent: worldRoot });
        initDericostWorld(liveScene3d, { parent: worldRoot });
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[world_terrain] init failed (the tier stays off):", e);
    }
    // ?farForest (flight experience Phase 2; implied by ?flightView): retail trees past the object window as
    // impostors. Nothing is fetched or baked until the flight view asks for it.
    try {
      if (farForestEnabled()) initFarForest(liveScene3d, { parent: worldRoot, renderer });
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[far_forest] init failed (the tier stays off):", e);
    }
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[far_terrain] initFarTerrain threw (far ring disabled):", e);
  }
  // ── Terrain-VFX family: GRASS (Wave 1A, plan §3.1) ────────────────────
  // Ship-OFF behind `?terrainGrass=on`; a no-op (no provider, no allocation)
  // otherwise and under `?wireframe=1`. Camera-scoped, so it needs no landblock
  // wiring at all — just THREE and worldRoot (the frame terrainGroup lives in,
  // i.e. AC space) for its one InstancedMesh. Readback: `window.__terrainGrass`.
  try {
    initTerrainGrass({
      THREE,
      scene3d: liveScene3d,
      parent: worldRoot,
    });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[terrainGrass] initTerrainGrass threw (grass disabled):", e);
  }
  // ── Tier-2 `?fxFields` (2026-10-10): fireflies, dungeon dust, pollen, leaves,
  // snow, ash, embers — wrapped round the camera, placed in the vertex stage.
  // Readback: `window.__fxFields`.
  try {
    initFxFields();
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[fxFields] initFxFields threw (fields disabled):", e);
  }
  // ── Terrain SAND family (Wave 1B, plan §3.2) ──────────────────────────
  // Registers the two providers (camera-scoped streamers, landblock-scoped
  // dust devils) with the spine above; the third sand effect, the grain
  // sparkle, lives in the terrain fragment shader and needs no wiring here.
  // Returns null — registering nothing, allocating nothing — unless
  // `?terrainSand=on` (the family master ships OFF on every tier, plan §5.9),
  // so a bare-default boot is byte-identical. THREE, the shared VFX uniforms
  // (uTime/uWindDir, BY REFERENCE) and the env producer are INJECTED so
  // `scene3d/terrain_sand.js` imports no three and `test_terrain_sand.mjs`
  // stays a pure-node test.
  try {
    const sandSurface = initTerrainSand({
      THREE,
      scene3d: liveScene3d,
      parent: worldRoot,
      globals: VFX_GLOBALS,
      readEnv: readParticleEnv,
    });
    if (sandSurface && typeof window !== "undefined") window.__terrainSand = sandSurface;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[terrainSand] initTerrainSand threw (sand VFX disabled):", e);
  }
  // ── Terrain SNOW / ICE family (Wave 2A, plan §3.4) ────────────────────
  // Registers up to two camera-scoped providers (slope-biased spindrift
  // ribbons; the footprint stamp + the per-frame trail-uniform push onto
  // scene3d.terrainMaterials). The other two effects — the crystal sparkle and
  // the codes-2/27 ice material treatment — are terrain fragment-shader terms
  // baked into the material by `resolveTerrainRingOpts`, so they need no wiring
  // here at all. Returns null — registering nothing, allocating nothing —
  // unless `?terrainSnow=on` or `?terrainIce=on` (both ship OFF on every tier,
  // plan §5.9), so a bare-default boot is byte-identical.
  try {
    const snowSurface = initTerrainSnow({
      THREE,
      scene3d: liveScene3d,
      parent: worldRoot,
      globals: VFX_GLOBALS,
      readEnv: readParticleEnv,
    });
    if (snowSurface && typeof window !== "undefined") window.__terrainSnow = snowSurface;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[terrainSnow] initTerrainSnow threw (snow/ice VFX disabled):", e);
  }
  // ── Terrain VOLCANO/OBSIDIAN family (Wave 2B, plan §3.6) ──────────────
  // Registers the two landblock-scoped providers (heat-haze state over the
  // resident volcanic ring, ember vents) with the spine above, and registers
  // the crack glow's breathing oscillator in the shared `vfx/oscillators.js`
  // tick. The other two volcano effects need no wiring here: the heat-shimmer
  // Effect is constructed inside `atmosphere_pipeline.js` (into the EXISTING
  // EffectPass), and the crack glow + obsidian specular live in the terrain
  // fragment shader. Returns null — registering nothing, allocating nothing —
  // unless `?terrainVolcano=on` (the family master ships OFF on every tier,
  // plan §5.9), so a bare-default boot is byte-identical.
  try {
    const volcanoSurface = initTerrainVolcano({
      THREE,
      scene3d: liveScene3d,
      readEnv: readParticleEnv,
    });
    if (volcanoSurface && typeof window !== "undefined") window.__terrainVolcano = volcanoSurface;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[terrainVolcano] initTerrainVolcano threw (volcano VFX disabled):", e);
  }
  // ── Terrain OBSIDIAN family (2026-10-23, the volcano split) ──────────────
  // Code 6 glass: glints + purple sheen in the terrain fragment shader (gated
  // by `uObsidianEnabled` from the same reader). Null — nothing registered —
  // unless `?terrainObsidian=on` (ships OFF on every tier).
  try {
    const obsidianSurface = initTerrainObsidian({ scene3d: liveScene3d });
    if (obsidianSurface && typeof window !== "undefined") window.__terrainObsidian = obsidianSurface;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[terrainObsidian] initTerrainObsidian threw (obsidian VFX disabled):", e);
  }
  // 2026-10-23 — the DESERT arm of the heat shimmer + mirage
  // (`terrain_desert_haze.js`): the ground over hot sand shimmers with distance
  // and the far dunes show the sky (inferior mirage). Its own master with the
  // volcano disc: `heatHazeEnabled()` (tier high/ultra, `?terrainHaze=off`).
  try {
    const desertHaze = initDesertHaze({ scene3d: liveScene3d, readEnv: readParticleEnv });
    if (desertHaze && typeof window !== "undefined") window.__terrainDesertHaze = desertHaze;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[desertHaze] initDesertHaze threw (desert mirage disabled):", e);
  }
  // Site-driven 1,800 m 3D waterfall curtains, Marae Lassel reservoir cascades,
  // lip foam & plunge-pool mist/boil (`?terrainWaterfalls`, ON at mid/high/ultra).
  try {
    const waterfallsSurface = initWaterfallsVfx({ THREE, scene3d: liveScene3d });
    if (waterfallsSurface && typeof window !== "undefined") window.__terrainWaterfalls = waterfallsSurface;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[terrainWaterfalls] initWaterfallsVfx threw (waterfalls VFX disabled):", e);
  }
  // Grounded world-space Shadow Spire dark-violet miasma & obsidian void-shard wisps
  // (`?terrainSpires`, ON at mid/high/ultra; zero screen-space distortion).
  try {
    const spiresSurface = initSpiresVfx({ THREE, scene3d: liveScene3d });
    if (spiresSurface && typeof window !== "undefined") window.__terrainSpires = spiresSurface;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[terrainSpires] initSpiresVfx threw (spires VFX disabled):", e);
  }
  // ── Terrain DIRT/MUD family (Wave 3B, plan §3.7) ──────────────────────
  // Registers up to four camera-scoped providers (the shared per-frame state
  // read; the footfall puff ring buffer; the mud-print stamp + the per-frame
  // trail/wetness uniform push onto scene3d.terrainMaterials; the dry-dust-haze
  // scatter field) and installs `onTerrainFootfall` on every facade so the
  // existing footstep-audio hook in `entities.js` can throw a puff. The mud dent
  // + darkening and the wet-mud sheen are terrain fragment-shader terms baked
  // into the material by `resolveTerrainRingOpts`, so they need no wiring here.
  // Returns null — registering nothing, allocating nothing, installing no facade
  // property — unless `?terrainDirt=on` (the family master ships OFF on every
  // tier, plan §5.9), so a bare-default boot is byte-identical.
  try {
    const dirtSurface = initTerrainDirt({
      THREE,
      scene3d: liveScene3d,
      parent: worldRoot,
      globals: VFX_GLOBALS,
      readEnv: readParticleEnv,
    });
    if (dirtSurface && typeof window !== "undefined") window.__terrainDirt = dirtSurface;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[terrainDirt] initTerrainDirt threw (dirt/mud VFX disabled):", e);
  }
  // ── Terrain SWAMP/MARSH family (Wave 3A, plan §3.5) ───────────────────
  // Registers up to four providers: the camera-scoped SHARED ground fog
  // (`scene3d/ground_fog.js` — snow and volcano compose the same module later,
  // which is why the flag is `?terrainGroundFog` and not `?terrainSwampFog`),
  // and three landblock-scoped emitter providers (marsh-gas vents plus the
  // GROUND anchor sources for the existing firefly and pollen components —
  // plan §3.5 item 1: re-anchor, never a second firefly system). No terrain
  // fragment-shader work in this family, so nothing else needs wiring. Returns
  // null — registering nothing, allocating nothing — unless `?terrainSwamp=on`
  // (the family master ships OFF on every tier, plan §5.9), so a bare-default
  // boot is byte-identical.
  try {
    const swampSurface = initTerrainSwamp({
      THREE,
      scene3d: liveScene3d,
      parent: worldRoot,
      readEnv: readParticleEnv,
    });
    if (swampSurface && typeof window !== "undefined") window.__terrainSwamp = swampSurface;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[terrainSwamp] initTerrainSwamp threw (swamp VFX disabled):", e);
  }
  // ── Terrain ROCK/BARREN family (Wave 4A, plan §3.3) ───────────────────
  // Registers up to two camera-scoped providers: the instanced pebble/rubble
  // field (OPAQUE and LIT — the only scatter field here that is not additive,
  // so it takes the AC sun/ambient off `skyLightingController._lastState` on
  // the retail 15 s light tick, adding NO light object) and the grey grit
  // streamers. Plan §3.3's third item, footfall dust puffs, is the wave-3B
  // DIRT mechanism and is not re-implemented here. No terrain fragment-shader
  // work in this family, so nothing else needs wiring. The family master is
  // DEFAULT ON at high / ultra since 2026-10-19 (`TERRAIN_VFX_PROMOTED.rock`,
  // ahead of its 1070 eye test); at low / mid, or under `?terrainRock=off`, it
  // returns null — registering nothing, allocating nothing — so those boots
  // are byte-identical.
  try {
    const rockSurface = initTerrainRock({
      THREE,
      scene3d: liveScene3d,
      parent: worldRoot,
      globals: VFX_GLOBALS,
    });
    if (rockSurface && typeof window !== "undefined") window.__terrainRock = rockSurface;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[terrainRock] initTerrainRock threw (rock VFX disabled):", e);
  }
  try {
    const shoreSurface = initShoreScatter({
      THREE,
      scene3d: liveScene3d,
      parent: worldRoot,
      globals: VFX_GLOBALS,
    });
    if (shoreSurface && typeof window !== "undefined") window.__terrainShore = shoreSurface;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[terrainShore] initShoreScatter threw (shore scatter disabled):", e);
  }
  // Patch the forward-declared ref now that liveScene3d exists. The
  // tick loop reads through this so the per-frame call always sees
  // the latest fields (sessionHandle, cellContainers3d) — capture
  // scripts can replace these post-init without restarting init3D.
  liveScene3dRef = liveScene3d;

  // P3.8 eye-test enabler — read-only window.__diag.particles() snapshot bridge
  // (agent 11; adapted for BOTH the static + world ParticleManagers + the shared
  // owner registry). On-demand only (no per-frame cost). The PASS gates read
  // liveEmitters; without this the 1070 probe can only see meshNodes deltas.
  if (typeof window !== "undefined" && window.__diag) {
    window.__diag.particles = () => {
      // Read the canonical builder object: the statics bake stamps
      // _staticParticleManager on scene3dForBuilders (statics.js:3220), and
      // entityManager lives there too — liveScene3dRef is a different facade that
      // only carries entityManager (hence the static count read 0 via it).
      const s = scene3dForBuilders;
      const sm = s && s._staticParticleManager;
      const wm = s && s.entityManager && s.entityManager._worldParticleManager;
      const staticEmitters = (sm && sm.particleTable && sm.particleTable.size) || 0;
      const worldEmitters = (wm && wm.particleTable && wm.particleTable.size) || 0;
      const byOwner = {};
      let owners = 0;
      try {
        owners = particleOwnerRegistry.ownerCount;
        for (const k of particleOwnerRegistry.ownerKeys()) {
          byOwner[String(k)] = particleOwnerRegistry.emitterCountForOwner(k);
        }
      } catch (_) { /* registry not ready */ }
      return { liveEmitters: staticEmitters + worldEmitters, staticEmitters, worldEmitters, owners, byOwner };
    };

    // HANDOFF Bug-3 probe (2026-06-24): for the VISIBLE particle nearest the
    // active camera, report everything needed to explain "live + ticked + real
    // material + correct position but draws no pixels". Read-only, on-demand.
    // Verdict guide:
    //   faceAngleDeg ≈ 90 (faceDot ≈ 0) → the flat quad is EDGE-ON (the original
    //     symptom; fixed by billboard:true) — the handoff's NDC-only probe would
    //     MISS this, reporting onScreen+nonzero-scale and falsely blaming blend.
    //   onScreen:false                   → anchor/position bug.
    //   projHalfWidthPx < ~1             → per-particle scale too small.
    //   onScreen + face-on + sized but invisible → blend/opacity/depth.
    // (THREE.blending: 1=Normal 2=Additive 5=Custom.)
    window.__diag.probeNearestParticle = () => {
      const s = scene3dForBuilders;
      const cam = s && (s.cameraSwitcher?.activeCamera ?? s.camera);
      if (!cam) return { ok: false, reason: "no camera" };
      cam.updateMatrixWorld?.();
      const camPos = new THREE.Vector3();
      cam.getWorldPosition(camPos);
      const camDir = new THREE.Vector3();
      if (cam.getWorldDirection) cam.getWorldDirection(camDir);

      const sm = s && s._staticParticleManager;
      const wm = s && s.entityManager && s.entityManager._worldParticleManager;
      const managers = [];
      if (sm) managers.push(["static", sm]);
      if (wm) managers.push(["world", wm]);

      const meshWorld = new THREE.Vector3();
      let best = null, bestDistSq = Infinity, bestSrc = null, bestEid = null, bestBb = false;
      let liveCount = 0;
      for (const [src, mgr] of managers) {
        if (!mgr.particleTable) continue;
        for (const [eid, emitter] of mgr.particleTable) {
          const parts = emitter.parts;
          if (!parts) continue;
          for (let i = 0; i < parts.length; i++) {
            const m = parts[i];
            if (!m || !m.visible) continue;
            liveCount++;
            m.updateMatrixWorld?.();
            m.getWorldPosition(meshWorld);
            const dsq = meshWorld.distanceToSquared(camPos);
            if (dsq < bestDistSq) {
              bestDistSq = dsq; best = m; bestSrc = src; bestEid = eid;
              bestBb = !!(emitter.info && emitter.info.billboard);
            }
          }
        }
      }
      if (!best) return { ok: false, reason: "no visible particle", liveCount: 0 };

      best.updateMatrixWorld?.();
      const pos = new THREE.Vector3(), quat = new THREE.Quaternion(), scl = new THREE.Vector3();
      best.matrixWorld.decompose(pos, quat, scl);
      const ndc = pos.clone().project(cam);
      // `?reversedZ=on`: the visible NDC z range is [0, 1] (cam.reversedDepth).
      const onScreen = Math.abs(ndc.x) <= 1 && Math.abs(ndc.y) <= 1 && ndc.z >= (cam.reversedDepth === true ? 0 : -1) && ndc.z <= 1;

      // Edge-on test: |world quad-normal · camera view dir|. ~1 face-on, ~0 edge-on.
      let faceDot = null, faceAngleDeg = null;
      const geom = best.geometry;
      const pa = geom && geom.getAttribute && geom.getAttribute("position");
      if (pa && pa.count >= 3 && camDir.lengthSq() > 0.5) {
        const a = new THREE.Vector3().fromBufferAttribute(pa, 0);
        const b = new THREE.Vector3().fromBufferAttribute(pa, 1);
        const c = new THREE.Vector3().fromBufferAttribute(pa, 2);
        const nLocal = new THREE.Vector3().crossVectors(b.sub(a), c.sub(a));
        if (nLocal.lengthSq() > 1e-12) {
          const nWorld = nLocal.normalize().applyQuaternion(quat).normalize();
          faceDot = +Math.abs(nWorld.dot(camDir)).toFixed(3);
          faceAngleDeg = +(Math.acos(Math.min(1, faceDot)) * 180 / Math.PI).toFixed(1);
        }
      }

      // Approx projected half-width in px (native quad span × worldScale).
      let projHalfWidthPx = null;
      if (geom) {
        if (!geom.boundingBox && geom.computeBoundingBox) geom.computeBoundingBox();
        const bb = geom.boundingBox;
        if (bb) {
          const span = Math.max(bb.max.x - bb.min.x, bb.max.y - bb.min.y, bb.max.z - bb.min.z);
          const worldR = 0.5 * span * Math.max(scl.x, scl.y, scl.z);
          const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0).normalize();
          const p0 = pos.clone().project(cam);
          const p1 = pos.clone().addScaledVector(right, worldR).project(cam);
          const vpW = (typeof window !== "undefined" && window.innerWidth) || 1920;
          projHalfWidthPx = +(Math.abs(p1.x - p0.x) * 0.5 * vpW).toFixed(1);
        }
      }

      const mat = best.material || {};
      return {
        ok: true, src: bestSrc, emitterId: bestEid, billboard: bestBb, liveCount,
        distance: +Math.sqrt(bestDistSq).toFixed(2),
        worldPos: [+pos.x.toFixed(1), +pos.y.toFixed(1), +pos.z.toFixed(1)],
        worldScale: [+scl.x.toFixed(3), +scl.y.toFixed(3), +scl.z.toFixed(3)],
        ndc: [+ndc.x.toFixed(3), +ndc.y.toFixed(3), +ndc.z.toFixed(3)], onScreen,
        faceDot, faceAngleDeg, projHalfWidthPx,
        material: {
          blending: mat.blending, opacity: mat.opacity, transparent: mat.transparent,
          depthTest: mat.depthTest, depthWrite: mat.depthWrite, colorWrite: mat.colorWrite,
          hasMap: !!mat.map, name: mat.name,
        },
      };
    };

    // HANDOFF Bug-3 A/B probe: aggregate face-on stats over ONLY the BILLBOARD
    // (synthesized sprite, e.g. gemSparkle) particles — the ones the fix targets.
    // With billboarding ON every live billboard quad faces the camera ⇒ faceAngleDeg
    // ≈ 0 across the board; with ?particleBillboard=off they keep a fixed authored
    // orientation ⇒ faceAngleDeg scattered (many near 90 = edge-on). Returns the
    // distribution + the nearest billboard particle's worldPos (to frame a shot).
    window.__diag.probeBillboardParticles = () => {
      const s = scene3dForBuilders;
      const cam = s && (s.cameraSwitcher?.activeCamera ?? s.camera);
      if (!cam) return { ok: false, reason: "no camera" };
      cam.updateMatrixWorld?.();
      const camPos = new THREE.Vector3(); cam.getWorldPosition(camPos);
      const camDir = new THREE.Vector3(); if (cam.getWorldDirection) cam.getWorldDirection(camDir);
      const sm = s && s._staticParticleManager;
      const wm = s && s.entityManager && s.entityManager._worldParticleManager;
      const mgrs = []; if (sm) mgrs.push(sm); if (wm) mgrs.push(wm);
      const angles = []; const mw = new THREE.Vector3();
      let emitters = 0, nearest = null, nearDsq = Infinity, sampleMat = null;
      // Diagnostic: histogram of ALL emitters' hwGfxObjId (is the sparkleStar
      // 0x010010F9 / softGlowDot 0x01001062 even present?) + total + billboard-prop count.
      let allEmitters = 0, hasBillboardProp = 0, sparkleSprites = 0; const hwHist = {};
      for (const mgr of mgrs) {
        if (!mgr.particleTable) continue;
        for (const [, em] of mgr.particleTable) {
          allEmitters++;
          const info = em.info || {};
          if ("billboard" in info) hasBillboardProp++;
          const hw = (info.hwGfxObjId >>> 0); hwHist[hw] = (hwHist[hw] || 0) + 1;
          if (hw === 0x010010F9 || hw === 0x01001062) sparkleSprites++;
        }
      }
      const hwHistTop = Object.entries(hwHist).sort((a, b) => b[1] - a[1]).slice(0, 12)
        .map(([k, v]) => "0x" + (+k).toString(16) + ":" + v);
      const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3();
      const toCam = new THREE.Vector3();
      for (const mgr of mgrs) {
        if (!mgr.particleTable) continue;
        for (const [, em] of mgr.particleTable) {
          if (!em.info || !em.info.billboard) continue;
          emitters++;
          const parts = em.parts; if (!parts) continue;
          for (const m of parts) {
            if (!m || !m.visible) continue;
            m.updateMatrixWorld?.();
            const pa = m.geometry && m.geometry.getAttribute && m.geometry.getAttribute("position");
            if (pa && pa.count >= 3) {
              a.fromBufferAttribute(pa, 0); b.fromBufferAttribute(pa, 1); c.fromBufferAttribute(pa, 2);
              n.crossVectors(b.sub(a), c.sub(a));
              if (n.lengthSq() > 1e-12) {
                const q = new THREE.Quaternion(); m.getWorldQuaternion(q);
                n.normalize().applyQuaternion(q).normalize();
                // CORRECT billboard metric: angle between the quad world-normal and
                // the per-particle direction TO THE CAMERA POSITION (not camera
                // forward). A working billboard ⇒ normal points at the camera ⇒ ~0
                // for EVERY particle regardless of where it sits in the view. Fixed
                // orientation (billboard off) ⇒ scattered. (Matches the node harness.)
                m.getWorldPosition(toCam); toCam.subVectors(camPos, toCam);
                if (toCam.lengthSq() > 1e-9) {
                  toCam.normalize();
                  const dot = Math.min(1, Math.abs(n.dot(toCam)));
                  angles.push(+(Math.acos(dot) * 180 / Math.PI).toFixed(1));
                }
              }
            }
            m.getWorldPosition(mw);
            const dsq = mw.distanceToSquared(camPos);
            if (dsq < nearDsq) { nearDsq = dsq; nearest = [+mw.x.toFixed(1), +mw.y.toFixed(1), +mw.z.toFixed(1)]; sampleMat = m.material; }
          }
        }
      }
      angles.sort((x, y) => x - y);
      const q = (p) => angles.length ? angles[Math.min(angles.length - 1, Math.floor(p * angles.length))] : null;
      const mat = sampleMat || {};
      return {
        ok: angles.length > 0, billboardEmitters: emitters, billboardParticles: angles.length,
        faceAngleDeg: { min: angles[0] ?? null, median: q(0.5), p90: q(0.9), max: angles[angles.length - 1] ?? null },
        nearestWorldPos: nearest, nearestDist: nearest ? +Math.sqrt(nearDsq).toFixed(2) : null,
        sampleMaterial: { blending: mat.blending, depthWrite: mat.depthWrite, hasMap: !!mat.map, name: mat.name },
        diag: { allEmitters, hasBillboardProp, sparkleSprites, hwHistTop },
      };
    };

    // ── __diag.portalEmitterState() (2026-08-04) ─────────────────────────
    // ONE paste that convicts ONE branch of "emitters are live but
    // `probeNearestParticle()` says liveCount:0".
    //
    // Read the two existing probes correctly first: `__diag.particles()`
    // reports `particleTable.size` per manager (emitters, NOT particles) and
    // `byOwner` from the owner REGISTRY, which is a different bookkeeping set —
    // a registry entry whose manager is not the one hanging off
    // `scene3dForBuilders` still counts there while reporting 0 here.
    // `probeNearestParticle().liveCount` counts meshes that are BOTH
    // `parts[i] != null` AND `mesh.visible` — so it reads 0 for BOTH "never
    // birthed" and "birthed then hidden", which is exactly the ambiguity this
    // resolves.
    //
    // The load-bearing field is `mgr._rp6Frame`: `ParticleManager.tick()`
    // increments it on entry (particles/particle_manager.js), so it is a free
    // tick counter. The world manager ticks from the TAIL of
    // `entityManager.tick(dt)` (entities.js — `if (particleClockMode() ===
    // "off") this.tickParticlesAndScripts()`), so ANY throw earlier in that
    // tick starves the whole particle runtime silently. Sampling the counter
    // across ~500 ms separates "not ticking at all" from "ticking but not
    // birthing" before any per-emitter field matters.
    //
    // Usage (DevTools console, top-level await):
    //     await window.__diag.portalEmitterState()
    window.__diag.portalEmitterState = async () => {
      const out = { ok: true };
      try {
        const s = scene3dForBuilders;
        const sm = s && s._staticParticleManager;
        const wm = s && s.entityManager && s.entityManager._worldParticleManager;
        const mgrs = [];
        if (sm) mgrs.push(["static", sm]);
        if (wm) mgrs.push(["world", wm]);
        out.managersFound = mgrs.map(([n]) => n);
        // Facade cross-check: `__diag.particles()` reads scene3dForBuilders;
        // if the manager actually lives on the window facade instead, that
        // alone explains a 0 count with a populated owner registry.
        out.facade = {
          staticOnBuilders: !!(s && s._staticParticleManager),
          staticOnWindow: !!(typeof window !== "undefined" && window.liveScene3d?._staticParticleManager),
          sameSceneObject: (typeof window !== "undefined") && window.liveScene3d === s,
        };
        if (!mgrs.length) { out.ok = false; out.reason = "no particle manager"; return out; }

        // ── tick liveness ──────────────────────────────────────────────
        const frame0 = mgrs.map(([, m]) => m._rp6Frame | 0);
        const t0 = currentTime();
        await new Promise((r) => setTimeout(r, 500));
        const frame1 = mgrs.map(([, m]) => m._rp6Frame | 0);
        const t1 = currentTime();
        out.clock = {
          mode: particleClockMode(),
          currentTimeS: +t1.toFixed(3),
          advancedS: +(t1 - t0).toFixed(3), // ~0.5 ⇒ the emitters' clock is live
        };
        out.tick = mgrs.map(([n], i) => ({
          manager: n, frames: frame1[i] - frame0[i],
          ticking: frame1[i] !== frame0[i],
        }));

        // ── RP6 camera, as RP6 itself resolves it ──────────────────────
        const ls = typeof window !== "undefined" ? window.liveScene3d : null;
        const rp6Cam = ls ? (ls.cameraSwitcher?.activeCamera ?? ls.camera ?? null) : null;
        const camPos = new THREE.Vector3();
        if (rp6Cam) {
          rp6Cam.updateMatrixWorld?.();
          rp6Cam.getWorldPosition(camPos);
        }
        out.rp6Camera = rp6Cam
          ? {
              resolved: true,
              // RP6's distance gate reads `camera.position` directly; report BOTH
              // so a parented/stale camera shows up as a mismatch.
              position: rp6Cam.position.toArray().map((v) => +v.toFixed(1)),
              worldPosition: camPos.toArray().map((v) => +v.toFixed(1)),
              isActiveCamera: !!(ls && ls.cameraSwitcher && rp6Cam === ls.cameraSwitcher.activeCamera),
            }
          : { resolved: false }; // ⇒ RP6 bails open and culls NOTHING

        // ── frustum, rebuilt EXACTLY as _rp6PrepareFrustum does ────────
        // (particles/particle_manager.js: mvp = projection · matrixWorldInverse
        // after camera.updateMatrixWorld(), then Frustum.setFromProjectionMatrix)
        // so `inFrustum` below is the same predicate RP6 applied, not a proxy.
        const mvp = new THREE.Matrix4();
        const frustum = new THREE.Frustum();
        const camFwd = new THREE.Vector3();
        let halfFovDeg = null;
        if (rp6Cam) {
          rp6Cam.updateMatrixWorld();
          mvp.multiplyMatrices(rp6Cam.projectionMatrix, rp6Cam.matrixWorldInverse);
          frustum.setFromProjectionMatrix(mvp, rp6Cam.coordinateSystem, rp6Cam.reversedDepth === true);
          rp6Cam.getWorldDirection(camFwd);
          if (Number.isFinite(rp6Cam.fov)) {
            // Diagonal half-angle ≈ the widest in-view angle, so a point inside
            // the frustum always has angleDeg <= this. Anything culled with a
            // SMALLER angle is a false cull.
            const vHalf = (rp6Cam.fov / 2) * Math.PI / 180;
            const hHalf = Math.atan(Math.tan(vHalf) * (rp6Cam.aspect || 1));
            halfFovDeg = +(Math.atan(Math.hypot(Math.tan(vHalf), Math.tan(hHalf))) * 180 / Math.PI).toFixed(1);
          }
          out.rp6Camera.forward = camFwd.toArray().map((v) => +v.toFixed(3));
          out.rp6Camera.fov = rp6Cam.fov ?? null;
          out.rp6Camera.aspect = rp6Cam.aspect ? +rp6Cam.aspect.toFixed(3) : null;
          out.rp6Camera.near = rp6Cam.near ?? null;
          out.rp6Camera.far = rp6Cam.far ?? null;
          out.rp6Camera.halfFovDiagDeg = halfFovDeg;
          // Staleness self-test: force a full matrix rebuild and see whether the
          // frustum planes actually move. If they do, RP6's non-forced
          // updateMatrixWorld() was reading stale matrices — which would be the
          // "culled while looking right at it" bug. Non-zero ⇒ stale.
          const before = frustum.planes.map((p) => p.constant);
          rp6Cam.updateMatrixWorld(true);
          const mvp2 = new THREE.Matrix4().multiplyMatrices(rp6Cam.projectionMatrix, rp6Cam.matrixWorldInverse);
          const f2 = new THREE.Frustum().setFromProjectionMatrix(mvp2, rp6Cam.coordinateSystem, rp6Cam.reversedDepth === true);
          out.rp6Camera.staleMatrixDelta = +Math.max(
            ...f2.planes.map((p, i) => Math.abs(p.constant - before[i]))
          ).toFixed(6);
        }

        // ── per-emitter birth state ────────────────────────────────────
        const now = currentTime();
        const anchor = new THREE.Vector3();
        // The cull's own sphere (particle_manager.js rp6CullSphere: the part
        // frame + sprite reach under ?rp6TrueSphere); the inline rebuild below
        // stays as the fallback for an older module.
        let cullSphere = null;
        try { cullSphere = (await import("./particles/particle_manager.js")).rp6CullSphere || null; } catch (_) { cullSphere = null; }
        const rows = [];
        const verdicts = {};
        let falseCullSuspects = 0;
        for (const [mgrName, mgr] of mgrs) {
          if (!mgr.particleTable) continue;
          for (const [eid, em] of mgr.particleTable) {
            const info = em.info || {};
            const parts = em.parts || [];
            const store = em.partStorage || [];
            let partsLive = 0, partsVisible = 0, storeBuilt = 0, maskSample = null;
            for (let i = 0; i < parts.length; i++) {
              if (parts[i]) { partsLive++; if (parts[i].visible) partsVisible++; }
            }
            for (let i = 0; i < store.length; i++) {
              if (store[i]) { storeBuilt++; if (maskSample === null) maskSample = store[i].layers.mask; }
            }
            // Distance exactly as _rp6ShouldCull measures it.
            let dist = null;
            const p = em.parent;
            if (p) {
              if (typeof p.getWorldPosition === "function") p.getWorldPosition(anchor);
              else if (p.position) anchor.set(p.position.x || 0, p.position.y || 0, p.position.z || 0);
              if (rp6Cam) dist = +anchor.distanceTo(camPos).toFixed(1);
            }
            // Frustum inputs EXACTLY as _rp6ShouldCull assembles them.
            let radius = em.info?.sortingSphere?.radius ?? 0;
            const poff = em.parentOffset?.position;
            if (poff && typeof poff.length === "function") radius += poff.length();
            if (cullSphere) {
              const r = cullSphere(em, anchor);
              if (r >= 0) {
                radius = r;
                if (rp6Cam) dist = +anchor.distanceTo(camPos).toFixed(1);
              }
            }
            let inFrustum = null, angleDeg = null, rejectPlane = null;
            if (rp6Cam && p) {
              const sph = new THREE.Sphere(anchor.clone(), radius);
              inFrustum = frustum.intersectsSphere(sph);
              if (!inFrustum) {
                for (let pi = 0; pi < frustum.planes.length; pi++) {
                  const d = frustum.planes[pi].distanceToPoint(sph.center);
                  if (d < -sph.radius) { rejectPlane = { plane: pi, dist: +d.toFixed(2) }; break; }
                }
              }
              const toAnchor = anchor.clone().sub(camPos);
              if (toAnchor.lengthSq() > 1e-9) {
                angleDeg = +(toAnchor.normalize().angleTo(camFwd) * 180 / Math.PI).toFixed(1);
              }
            }
            // THE discriminator: culled while WITHIN the camera's view cone is a
            // false cull (real bug). Culled with a larger angle is correct
            // behaviour — the player simply was not looking at it.
            const falseCull = em._rp6Culled === true && angleDeg !== null
              && halfFovDeg !== null && angleDeg < halfFovDeg;
            if (falseCull) falseCullSuspects += 1;

            const sinceEmit = +(now - (em.lastEmitTime ?? 0)).toFixed(3);
            const birthrate = +(info.birthrate ?? 0);
            // Mirrors ParticleEmitterInfo.shouldEmitParticle's three gates.
            const dueByClock = sinceEmit > birthrate;
            const underMax = (em.numParticles | 0) < (info.maxParticles | 0);
            const underTotal = !(info.totalParticles > 0) || (em.totalEmitted | 0) < info.totalParticles;

            let verdict;
            if (partsVisible > 0) verdict = "OK_VISIBLE";
            else if (partsLive > 0) verdict = em._rp6Culled === true ? "HIDDEN_BY_RP6" : "HIDDEN_OTHER";
            else if (em.stopped) verdict = "STOPPED";
            else if (em._rp6Culled === true) verdict = "CULLED_NO_BIRTH";
            else if (storeBuilt === 0) verdict = "NO_SLOT_MESHES";
            else if (!underMax) verdict = "AT_MAX_BUT_NO_PARTS"; // bookkeeping desync
            else if (!underTotal) verdict = "TOTAL_REACHED";
            else if (!dueByClock) verdict = "CLOCK_NOT_DUE";
            else verdict = "EMIT_BLOCKED"; // due + room + slots, still nothing
            verdicts[verdict] = (verdicts[verdict] || 0) + 1;

            rows.push({
              mgr: mgrName,
              eid: typeof eid === "number" ? "0x" + (eid >>> 0).toString(16) : String(eid),
              info: "0x" + ((info.id >>> 0) || 0).toString(16),
              hw: "0x" + ((info.hwGfxObjId >>> 0) || 0).toString(16),
              type: info.particleType,
              verdict,
              num: em.numParticles | 0,
              max: info.maxParticles | 0,
              emitted: em.totalEmitted | 0,
              slots: `${storeBuilt}/${em._createdSlots | 0}/${parts.length}`, // built/created/max
              partsLive,
              partsVisible,
              sinceEmit,
              birthrate,
              dueByClock,
              stopped: !!em.stopped,
              rp6Culled: em._rp6Culled === true,
              degradeDist: Number.isFinite(em.degradeDistance) ? em.degradeDistance : "Inf",
              dist,
              // RP6 frustum inputs (2026-08-04) — proves/disproves false culling.
              sphere: anchor.toArray().map((v) => +v.toFixed(1)),
              radius: +radius.toFixed(2),
              angleDeg,      // angle off camera forward
              inFrustum,     // the same predicate RP6 used
              rejectPlane,   // which plane rejected it, and by how far
              falseCull,     // culled DESPITE being inside the view cone ⇒ bug
              parentAttached: !!(em.parent && em.parent.parent),
              layer: em.renderLayer | 0,
              meshMask: maskSample,
            });
          }
        }
        rows.sort((a, b) => (a.dist ?? 1e9) - (b.dist ?? 1e9));
        out.summary = {
          emitters: rows.length,
          verdicts,
          totalLiveParts: rows.reduce((n, r) => n + r.partsLive, 0),
          totalVisibleParts: rows.reduce((n, r) => n + r.partsVisible, 0),
          // >0 ⇒ RP6 culled something inside the view cone: a REAL cull bug.
          // 0 with many culled emitters ⇒ culling is correct and the camera
          // simply was not pointed at them when the snapshot was taken.
          falseCullSuspects,
          inFrustumCulled: rows.filter((r) => r.rp6Culled && r.inFrustum === true).length,
        };
        out.nearest = rows.slice(0, 10);
      } catch (e) {
        out.ok = false;
        out.error = String(e && e.message ? e.message : e);
      }
      return out;
    };

    // A07 §3.6 (P2 negcache hardening, 2026-07-10) — dat-decode failure
    // counters + negative-cache state from BOTH wasm instances (the bake
    // worker's tier was previously invisible from the main thread), plus
    // the JS `MaterialCache.missingSurfaces` twin. On-demand, read-only;
    // each half degrades to null on a stale pkg / inactive worker.
    window.__diag.datDecode = async () => {
      const parse = (s) => {
        try { return s ? JSON.parse(s) : null; } catch (_) { return null; }
      };
      let main = null;
      try {
        main = typeof wasmExports.dat_decode_diag === "function"
          ? parse(wasmExports.dat_decode_diag())
          : null;
      } catch (_) { /* diagnostic only — never throw */ }
      const worker = parse(await getBakeWorkerClient().datDecodeDiag());
      const mc = scene3dForBuilders && scene3dForBuilders.materialCache;
      const jsMissing = [...(mc?.missingSurfaces ?? [])].map(
        (d) => "0x" + (d >>> 0).toString(16).padStart(8, "0").toUpperCase(),
      );
      return { main, worker, jsMissing };
    };

    // 2026-08-05 (renderer-OOM attribution) — where BOTH wasm instances' linear
    // memory went. The 08-05 handoff §3 left the OOM unattributed: the tab dies
    // at Chrome's 4,192 MB renderer cap with `__hbWasmMemory` at ~700 MB, and
    // `WebAssembly.Memory` never shrinks, but nothing said which bytes those are.
    //
    // Reading the result: `src/lib.rs`'s `hb_mem_census` header (what the
    // three totals mean and which fix each shape implies) and
    // `scene3d/mem_census.js` (why the two instances sum, and why a half that
    // cannot answer is UNKNOWN rather than zero). `verdict` is a one-line
    // pointer, not a proof — a single poll cannot see a trend.
    window.__diag.wasmMem = async () => {
      const parse = (s) => {
        try { return s ? JSON.parse(s) : null; } catch (_) { return null; }
      };
      let main = null;
      try {
        main = typeof wasmExports.hb_mem_census === "function"
          ? parse(wasmExports.hb_mem_census())
          : null;
      } catch (_) { /* diagnostic only — never throw */ }
      const worker = parse(await getBakeWorkerClient().wasmMemCensus());
      const { page, missing } = summarizeMemCensus(main, worker);
      return { main, worker, page, missing, verdict: memCensusVerdict(page) };
    };

    window.__diag.textureWarmup = () => textureWarmup ? { ...textureWarmup.stats } : null;

    // 2026-08-05 — the JS-heap half of the OOM. `__diag.wasmMem` accounts for
    // wasm linear memory (630 MB, attributed, not the crash); this accounts for
    // the 2.5 GB the tab actually dies of.
    //
    // READ THE HEADER of `texture_census.js` before trusting any number here.
    // In short: `renderer.info.memory.textures` minus scene-reachable proves
    // "never disposed", NOT "still alive" — three holds textures in WeakMaps and
    // only decrements that counter on `dispose()`. The same confusion produced
    // the retracted "702 MB of leaked geometry". `orphanedAliveBytes` is the
    // honest number: bytes held by textures that survived a GC while nothing in
    // the scene points at them any more.
    //
    // FORCE A GC FIRST or everything dead reads as alive — there is no in-page
    // way to do it, so the driver sends CDP `HeapProfiler.collectGarbage`.
    // Returns null (never throws) unless `?texCensus=on` armed the tracer.
    window.__diag.textures = () => {
      if (!texCensusEnabled()) return null;
      try {
        // Owner probes, registered on first use. "Evicted", "disposed", "GC'd"
        // and "bytes returned" are FOUR different states here
        // (materials.js:3062-3075 evicts without disposing when the DID was
        // handed out), so an orphan's retainer has to be named or the next fix
        // gets aimed at the wrong one.
        if (!window.__diag.__texProbesInstalled) {
          window.__diag.__texProbesInstalled = true;
          const mc = () => scene3dForBuilders?.materialCache ?? null;
          const inAnyMap = (t, names) => {
            const c = mc();
            if (!c) return false;
            for (const n of names) {
              const m = c[n];
              if (m && typeof m.values === "function") {
                for (const v of m.values()) if (v === t) return true;
              }
            }
            return false;
          };
          registerTextureOwnerProbe("matCache.perDid", (t) =>
            inAnyMap(t, ["textures", "normalTextures", "heightTextures"]));
          registerTextureOwnerProbe("matCache.paletted", (t) =>
            inAnyMap(t, ["palettedTextures"]));
          registerTextureOwnerProbe("matCache.texchan", (t) => {
            const c = mc();
            if (!c?._texchanTextures) return false;
            for (const arr of c._texchanTextures.values()) {
              if (Array.isArray(arr) && arr.includes(t)) return true;
            }
            return false;
          });
          registerTextureOwnerProbe("matCache.animFrames", (t) => {
            const c = mc();
            if (!c?._animatedMaterials) return false;
            for (const e of c._animatedMaterials.values()) {
              if (Array.isArray(e?.frames) && e.frames.includes(t)) return true;
            }
            return false;
          });
          // Tag-based fallbacks — the codebase already labels ownership, so an
          // orphan can be attributed even when the holding map is out of reach.
          registerTextureOwnerProbe("tagged.__cacheOwned", (t) => t.userData?.__cacheOwned === true);
          registerTextureOwnerProbe("tagged.__rp4Pooled", (t) => t.userData?.__rp4Pooled === true);
        }
        // `scene` (destructured from the preInit handle above), NOT
        // `window.liveScene3d` — that global is a one-time init snapshot, and a
        // reachability set built from a null scene would report every live
        // texture as an orphan.
        // `renderer` too: without it the reachability walk cannot see uniforms
        // injected through `onBeforeCompile` closures, and the statics atlas
        // (its 32 MB arrays ride exactly that route) reads as a 451 MB orphan.
        const out = textureCensus(scene, renderer);
        // Not a texture, but the same question one layer down: the BC7 record
        // source's parsed-payload caches are unbounded and hold their bytes
        // INDEPENDENTLY of any texture built from them, so textures dying does
        // not free them. Reported alongside so the two are never confused.
        // Sharing the census's buffer set makes this the cache's INDEPENDENT
        // hold — payload no live texture is already charged for.
        try { out.bc7Records = bc7RecordCacheBytes(out.__seenBuffers); } catch (_) { out.bc7Records = null; }
        delete out.__seenBuffers;
        return out;
      } catch (e) {
        return { error: String(e && e.message ? e.message : e) };
      }
    };

    // PAL-01 (2026-07-27) — pinned (un-evictable) residency on the wasm
    // surface cache. `ByteBudgetLru::insert` (src/lib.rs) deliberately runs
    // OVER budget rather than break a live `Arc` holder, so
    // `surfaceCacheBytes` above `?surfaceBudgetMB=` is LEGAL and cannot
    // discriminate a leaked pinned handle from healthy pressure. An entry is
    // pinned when the eviction predicate `Arc::strong_count(v) == 1` fails.
    //
    // Reading: a cache hit is designed to be a TRANSIENT clone-out that JS
    // frees, so `entries` must fall back to ~0 once the scene is idle — a
    // nonzero steady state is a leaked handle, not pressure. `peakEntries`
    // is monotonic since page load, so a pressure window that no poll landed
    // in is still recorded. Sums both wasm instances (main + bake worker); a
    // half whose pkg/ predates PAL-01 contributes nothing and is named in
    // `missing`, so a stale build reads as UNKNOWN rather than as zero.
    window.__diag.surfacePinned = async () => {
      try {
        const d = await window.__diag.datDecode();
        const out = {
          entries: 0, bytes: 0, palEntries: 0, palBytes: 0,
          peakEntries: 0, peakBytes: 0, missing: [], per: {},
        };
        for (const name of ["main", "worker"]) {
          const m = d && d[name];
          if (!m || typeof m.surfaceCachePinnedEntries !== "number") {
            out.missing.push(name);
            continue;
          }
          const half = {
            entries: m.surfaceCachePinnedEntries,
            bytes: m.surfaceCachePinnedBytes,
            palEntries: m.surfaceCachePalPinnedEntries,
            palBytes: m.surfaceCachePalPinnedBytes,
            peakEntries: m.surfaceCachePinnedPeakEntries,
            peakBytes: m.surfaceCachePinnedPeakBytes,
            cacheEntries: m.surfaceCacheEntries,
            cacheBytes: m.surfaceCacheBytes,
            cacheBudget: m.surfaceCacheBudget,
          };
          out.per[name] = half;
          out.entries += half.entries;
          out.bytes += half.bytes;
          out.palEntries += half.palEntries;
          out.palBytes += half.palBytes;
          out.peakEntries += half.peakEntries;
          out.peakBytes += half.peakBytes;
        }
        return out;
      } catch (_) {
        return null; /* diagnostic only — never throw */
      }
    };

    // `?matBudgetMB=N` residency view (2026-07-25, RESULTS-validation-battery
    // next-move 1). The battery relay already samples
    // `liveScene3d.materialCache.materials.size` per stop as `mats`/`texs` —
    // the discriminator that CONFIRMED this cache as the 3.6 GB late-session
    // retainer (armLong: 6 → 479 → 1,117 → 1,777 → 1,802, heap step to
    // 3,586 MB). Those two columns cannot see the budget, the estimated
    // bytes, or whether eviction fired, so the falsifier rerun ("31+ bucket
    // stops capping", "mats bounded at cap") reads them from here instead.
    // Synchronous, read-only, allocation-light; null before the first bake
    // installs the cache and on any legacy page whose cache predates
    // `materialCacheStats`.
    window.__diag.materialCache = () => {
      try {
        const mc2 = scene3dForBuilders && scene3dForBuilders.materialCache;
        if (!mc2 || typeof mc2.materialCacheStats !== "function") return null;
        return mc2.materialCacheStats();
      } catch (_) {
        return null; /* diagnostic only — never throw */
      }
    };
    // Batched-material variants synced every frame (`live`), the batches
    // holding them, and how many were dropped when their last batch went.
    // `live` should track resident buckets, not every surface ever batched.
    window.__diag.batchMatVariants = () => {
      try { return batchMatVariantStats(); } catch (_) { return null; }
    };

    // `entMB` — the entity-owned recolored-texture pool (2026-07-26,
    // RESULTS-matcache-falsifier-2026-07-26.md next-move 1). Sibling to
    // `__diag.materialCache()` above and the DISCRIMINATOR against it: the
    // `?matBudgetMB=64` intervention pinned the four bounded cache maps at
    // 64 MB and the 3.6 GB heap step fired anyway, at the same POI (Swank,
    // an item museum). The remaining route-cumulative suspect is this pool —
    // per-WEARER recolored textures registered via `registerOwnedTexture` /
    // `registerOwnedMaterial`, outside every bounded map and, until now,
    // uncounted by `matMB`.
    //
    // Reading: `entMB` stepping at Swank while `matMB` stays flat CONFIRMS
    // the pool. `entMB` returning to baseline while the heap stays at
    // 3,586 MB REFUTES the live pool and moves the hunt to post-dispose
    // reachability (`dispose()` frees GPU handles only).
    //
    // Synchronous, allocation-light, O(1) — the tally is charged at
    // registration time, so this never walks the entity map. Also carries
    // `recolorEnabled` so a relay row is self-describing about which arm of
    // the `?recolor` A/B produced it.
    window.__diag.entityOwned = () => {
      try {
        return { ...entityOwnedTally.snapshot(), recolorEnabled: RECOLOR_ON };
      } catch (_) {
        return null; /* diagnostic only — never throw */
      }
    };

    // `palMB` — the paletted (recolored) surface cache (2026-07-26). Sibling
    // to `__diag.materialCache()` and the pool `matBudgetMB` structurally
    // CANNOT bound: `_matLru` charges only the four per-DID maps, while
    // `palettedMaterials` / `palettedTextures` are keyed by outfit SIGNATURE.
    // Since 2026-07-26 this pool has its OWN byte budget, `?palBudgetMB=N`
    // (default 64 MiB); `?palBudgetMB=off` restores the old
    // `PALETTED_CACHE_CAP = 256` COUNT cap, under which the cache thrashed
    // (evicting on signature count while the bytes were still small) and the
    // "shared" recolor degenerated into per-wearer duplication — the lead
    // suspect for the Swank step. Read `budgetMode`/`cap` to see which
    // instrument is armed.
    // See `MaterialCache.palettedCacheStats()` for the full reading guide.
    window.__diag.palettedCache = () => {
      try {
        const mc3 = scene3dForBuilders && scene3dForBuilders.materialCache;
        if (!mc3 || typeof mc3.palettedCacheStats !== "function") return null;
        return mc3.palettedCacheStats();
      } catch (_) {
        return null; /* diagnostic only — never throw */
      }
    };

    // P0.3 / LIVE-03 — is the follow camera's horizontal basis usable?
    // PHY-07-LIVE-RUN-2026-07-26 spent a whole run with a camera whose
    // forward had horizontal components exactly (0, 0), which silently froze
    // the turn loop at a constant heading error. `degenerateFrames > 0` means
    // camera.js had to synthesise a heading, so ANY heading a harness reads
    // off the camera matrix is suspect — read the wasm pose instead.
    window.__diag.cameraBasis = () => {
      try {
        const cs = scene3dForBuilders && scene3dForBuilders.cameraSwitcher;
        if (!cs || typeof cs.cameraBasisGuard !== "function") return null;
        return cs.cameraBasisGuard();
      } catch (_) {
        return null; /* diagnostic only — never throw */
      }
    };

    // P0.4 / LEAK-03 — the UI icon cache (`ui/ac_icon_cache.js`). `iconMB` is
    // the fourth byte-sum tally alongside `matMB` / `palMB` / `entMB`; it also
    // answers wave3-G open question 3 ("does the lazy path ever get near the
    // 30 MB ceiling?"). `negative` counts TRANSIENT failures now held in a
    // TTL'd side map instead of being latched into the cache forever (RQ-32).
    window.__diag.iconCache = () => {
      try {
        return iconCacheStats();
      } catch (_) {
        return null; /* diagnostic only — never throw */
      }
    };
  }

  // A11-S3 =sim: ONE clock for mixers + particles + script queues. Retail
  // runs every manager off the single Timer::cur_time static
  // (acclient.c:46992; UpdateScripts read at :329201; AddScriptInternal seed
  // :329093-329096). Ours previously mixed clamped-dt mixers with wall-clock
  // particles. Install the loop-owned clock into the shared time hook
  // (time_rng.js — covers emitters, RNG-paused CallPES scheduling, and
  // script-queue next_hook_time); seeded from wall now so pre-existing
  // absolute timestamps stay monotonic. The loop's manager phase (loop.js)
  // advances _particleSimNowS by the CLAMPED dt, bounded by wall time —
  // during DT_RECOVERY freeze frames particles/script hooks freeze WITH the
  // mixers instead of jumping on wall time.
  if (particleClockMode() === "sim") {
    liveScene3d._particleSimNowS = performance.now() / 1000;
    setCurrentTime(() => liveScene3d._particleSimNowS);
  }

  // WebGL context loss/restore recovery. Without preventDefault on the
  // canvas `webglcontextlost` event, Three's renderer fails permanently
  // when the browser revokes the context under VRAM pressure (observed
  // 7× on 1070 with ultra+clouds+CSM during vendor/wield/motion bursts).
  // The recovery module pauses the rAF tick on loss + rebuilds composer
  // RTs + invalidates the CSM skip-cache on restore, then resumes.
  // `liveScene3d.atmospherePipeline`/`cloudOverlay` are attached later
  // (lines ~2454/~2614) so the restore path looks them up lazily via
  // `getLiveScene3d`. Exposes `window.__loseContext()` /
  // `window.__restoreContext()` for verification.
  installWebglContextRecovery({
    renderer,
    canvas,
    getLiveScene3d: () => liveScene3d,
    // A1-O4 / C2: context-loss pause releases the frame-pump claim. Post-
    // 2D-retire we no longer resume the old net-only 2D driver here (it
    // can't stream PVS/scenery — see _releaseFrameDriverClaim); the sim
    // simply pauses until onResume re-claims and revives the sole 3D loop.
    onPause: () => {
      running = false;
      removeFrameMeter();
      _cancelSchedule();
      invalidateFullTierUploads();
      _releaseFrameDriverClaim();
    },
    onResume: () => {
      running = true;
      if (singleDriverOn && liveScene3d?.singleDriverOn && typeof window !== "undefined") {
        window.__scene3dFrameDriverActive = true;
      }
      // Reset the dt baseline so the first frame post-restore doesn't
      // trip the recovery-freeze path and stall sim for 10 frames.
      lastFrameTs = null;
      // C2: clear the PVS ring-fire signature (cells.js `_pvsLastFireSig`)
      // so the first post-resume tickPvsLoadExpansion does a full ring
      // re-sweep instead of short-circuiting on a stale match — revives
      // wide streaming that the now-removed 2D-driver resume used to fake.
      try {
        if (liveScene3d) liveScene3d._pvsLastFireSig = null;
      } catch (_) { /* best-effort */ }
      // sched-timers: cancel any handle the pause left in flight before
      // re-arming, so context loss/restore mid-interval doesn't double
      // the cadence (two ticks racing per frame interval).
      _cancelSchedule();
      scheduleNext();
    },
    pushEventRecord: (rec) => {
      try { pushEventRecord(rec); } catch (_) { /* eventLog full / not ready */ }
    },
  });

  // Workstream Sky-C — instantiate the dynamic sky-lighting controller.
  // Takes over the existing Phase 7.6 sun + ambient handles + assigns
  // `scene.fog`. The per-tick path in `loop.js` calls
  // `skyLightingController.tick(dt)` AFTER `tickLightingForCellState`
  // so Phase 7.6's indoor-toggle (sun.visible flip) lands before
  // Sky-C's color / position override — composes cleanly because
  // Sky-C writes only color/intensity/position, never .visible.
  //
  // Session-handle accessor: lazy via `() => window.__sessionHandle ??
  // sessionHandle`. The login form sets `window.__sessionHandle` after
  // SelectCharacter completes; the init3D-time `sessionHandle`
  // argument is typically null when init3D fires (same pattern as
  // CameraSwitcher). The lazy accessor means the controller starts
  // returning real SkyState the moment populateSkyDescFromRegion
  // resolves (post-EnteredWorld), without the controller needing a
  // post-hoc update path.
  // Sky-K.6 cleanup (2026-05-18): SkyLightingController used to drive
  // DirectionalLight/AmbientLight/Fog from per-frame SkyState. With
  // atmosphere mode the sole runtime path, the controller is now
  // just a SkyState cache — atmosphere_lights.tick + atmosphere_sky.tick
  // read its _lastState as the canonical SkyState snapshot for the
  // frame. Constructor no longer needs sun/ambient/scene args.
  // Wire-agent: SkyLightingController is a SkyState cache consumed by
  // atmosphereLights / atmosphereSky / aurora / skyDome — all stripped
  // in wire. tick() never writes to scene.fog, lights, or anything
  // visual (per its source: only updates `this._lastState` via wasm
  // session.getSkyState). Skipping construction has zero visual effect
  // and saves the per-rAF wasm round-trip + decode. loop.js already
  // null-guards `scene3d.skyLightingController?.tick(dt)`.
  if (!wireframeMode) try {
    const skyLightingController = new SkyLightingController({
      sessionHandleAccessor: () =>
        // eslint-disable-next-line no-undef
        (typeof window !== "undefined" ? window.__sessionHandle : null) ??
        sessionHandle ??
        null,
    });
    liveScene3d.skyLightingController = skyLightingController;
    // eslint-disable-next-line no-console
    console.log("[sky-c] SkyLightingController attached as SkyState cache.");
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[sky-c] SkyLightingController init failed:", e);
  }

  // Workstream Sky-D — sky dome geometry + celestial body rendering.
  // Instantiated synchronously here; celestial bodies are populated
  // lazily by an async resolveSkyAssets call below once Sky-B's
  // populateSkyDescFromRegion lands. Pre-population the dome reads as
  // a fallback-color gradient; bullet 11 (sky_dome group present)
  // passes immediately, bullet 12 (celestial children present)
  // passes after the async populate completes.
  //
  // Session-handle accessor: lazy via `() => window.__sessionHandle
  // ?? sessionHandle`. Same lazy pattern as SkyLightingController —
  // the init3D `sessionHandle` arg is null at construction; the real
  // handle lands on window post-SelectCharacter.
  // Forward-declared at outer scope so downstream references (aurora,
  // atmospherePipeline construction, cloud-overlay wiring) can read
  // `skyDome?.skyScene` without ReferenceError when the construct
  // block below is skipped (wireframe mode).
  let skyDome = null;
  if (wireframeMode) {
    // Wire-agent: skip the SkyDome construction entirely. Downstream
    // `skyDome?.skyScene` reads return undefined cleanly via optional
    // chaining, and the direct-render fallback at L1218 paints
    // scene.background instead.
    // eslint-disable-next-line no-console
    console.log("[wire-agent] skipping SkyDome construction");
  } else try {
    skyDome = new SkyDome({
      scene,
      sessionHandleAccessor: () =>
        // eslint-disable-next-line no-undef
        (typeof window !== "undefined" ? window.__sessionHandle : null) ??
        sessionHandle ??
        null,
      liveScene3dRef: liveScene3d,
      // Sky-J P5: hand wasmExports to SkyDome for the PhysicsScript
      // chain walker (fetchPhysicsScript / fetchParticleEmitter /
      // fetchBuildingPlacement). When null/missing, the chain walker
      // no-ops and 0x02 SetupModel skyobjects render as nothing (same
      // as pre-P5 behavior).
      wasmExports: wasmExports || null,
    });
    liveScene3d.skyDome = skyDome;
    // eslint-disable-next-line no-console
    console.log(
      "[sky-d] SkyDome attached; horizon←skyBackgroundColor, " +
        "zenith←skyLightingController._lastState.ambColorArgb"
    );

    // 2026-05-18 — Asheron's Call canon: two moons in the night sky.
    // Alb'arel (light) + Rez'arel (red). Attached to the MAIN scene
    // (not skyDome.skyScene): the moon positions are updated each
    // frame to `camera.position + sky-direction * SKY_RADIUS` so the
    // moons appear at fixed angular positions regardless of the
    // player's world position. Putting them in skyScene with absolute
    // world coords doesn't work because the sky pass renders with
    // skyCamera positioned at the player's world location — and for a
    // player far from origin (Holtburg ~32k units east), a moon at
    // sky-shell coord (~2000) is 45 km away and past the 5000-unit
    // far plane.
    try {
      const acMoons = new ACMoons();
      liveScene3d.acMoons = acMoons;
      // 2026-10-09 — a low-bandwidth session fetches the two 1024² moon PNGs
      // (3.5 MB) only once the ground is drawn (bandwidth_tier.holdForGround).
      holdForGround().then(() => acMoons.load()).then(() => {
        acMoons.attachToSkyScene(skyDome.skyScene);
        // eslint-disable-next-line no-console
        console.log(
          `[ac-moons] Alb'arel + Rez'arel attached to sky scene ` +
            `(speedMul=${acMoons._speedMul}). Tweak motion via ` +
            `?moonSpeed=N URL param.`
        );
      }).catch((e) => {
        // eslint-disable-next-line no-console
        console.warn("[ac-moons] texture load failed:", e);
      });
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[ac-moons] init failed:", e);
    }

    // Clouds-D — opt-in volumetric clouds via `?clouds=on`. Default
    // off so the existing parametric skybox is the baseline. When on,
    // construct a CloudOverlay that wraps `CloudsEffect` + the
    // fullscreen overlay scene, and hand it to SkyDome for per-frame
    // tick + render integration.
    //
    // Visible clouds need a real GPU — headless swiftshader silently
    // zero-bakes the 3D textures the cloud raymarch samples (see
    // project_holtburger_clouds_d_mini_done_2026-05-15). Plumbing is
    // testable in CI; visual output requires hardware.
    try {
      // eslint-disable-next-line no-undef
      // `?clouds` DEFAULT ON since 2026-10-17 (owner: the human-play settings
      // default on) on the high/ultra tiers only — the raymarch needs a real GPU
      // (above), and the GPU probe never resolves SwiftShader/llvmpipe to those
      // tiers. `=off` (or 0/false/no) opts out; `=on` forces them on any tier, as
      // before. Bots running `?nullRender=1` never get the default.
      const params = new URLSearchParams(window.location.search);
      const cloudsFlag = params.get("clouds");
      const cloudsOff = cloudsFlag === "off" || cloudsFlag === "0" || cloudsFlag === "false" || cloudsFlag === "no";
      const cloudsBot = params.get("nullRender") === "1";
      const qualityClouds = (typeof window !== "undefined") ? window.__quality?.flags?.clouds : null;
      const cloudsTier = ["high", "ultra"].includes(globalThis.window?.__quality?.preset) && !cloudsBot;
      const cloudsEffective = qualityClouds != null ? !!qualityClouds : (cloudsTier && !cloudsOff);
      if ((cloudsFlag === "on" || cloudsEffective) && !cloudsOff && !wireframeMode) {
        // Optional URL knobs for the eye-test on real GPU. Allow the
        // user to crank coverage / quality without reloading + opening
        // dev console.
        const coverageParam = parseFloat(params.get("cloudCoverage") ?? "");
        const qualityParam = params.get("cloudQuality"); // 'low'|'medium'|'high'|'ultra'
        // Noise source: prebaked .bin/.png assets by default (skips the ~tens-
        // of-seconds boot-time GPU noise-bake shader compile — Lever A).
        // `?cloudProcedural=on` opts back into generating the noise on the GPU.
        const cloudProcedural = params.get("cloudProcedural") === "on";

        const cloudOverlay = new CloudOverlay({
          camera,
          sessionHandleAccessor: () =>
            // eslint-disable-next-line no-undef
            (typeof window !== "undefined" ? window.__sessionHandle : null) ??
            sessionHandle ??
            null,
          // sceneAccessor is stored but currently unused: the cloud
          // composer's RenderPass draws an EMPTY scene (no second main-scene
          // render). Clouds stay off land + player by draw order — the
          // overlay quad lives in the sky scene, drawn before the world pass.
          sceneAccessor: () => scene,
          proceduralTextures: cloudProcedural,
        });

        // Apply URL knobs post-construction so the CloudOverlay's
        // default-defaults are in place first.
        const effect = cloudOverlay.volume.effect;
        if (Number.isFinite(coverageParam)) {
          // Coverage is a TOP-LEVEL CloudsEffect property; `effect.clouds`
          // is the material-uniform proxy and has NO `coverage` key (see
          // cloud_volume.js `_applyWeatherToCloudLayers` — verified
          // in-browser 2026-07-06, re-hit 2026-08-01: this knob wrote the
          // dead path and `?cloudCoverage=` never applied).
          // SKY-4 remainder (2026-10-18 follow-up): written through the look
          // module, which marks coverage as the knob's, so the storm/fair look
          // never writes it again — even when it equals the look's 0.5 / 0.55.
          setCloudCoverageKnob(effect, coverageParam);
        }
        if (qualityParam && ["low", "medium", "high", "ultra"].includes(qualityParam)) {
          effect.qualityPreset = qualityParam;
        }
        // ?cloudResScale=N (2026-10-19, absent = takram's 1): the clouds' render
        // resolution (cloud_res_scale.js). After the preset — a preset assigns
        // resolutionScale 1 back.
        const cloudResScale = parseCloudResScale(window.location.search);
        if (cloudResScale !== null) applyCloudResScale(effect, cloudResScale);
        // takram's native crepuscular rays — physically driven by the
        // existing cascaded cloud-shadow maps, routed through
        // AerialPerspective. Cheaper and more correct than a separate
        // pmndrs GodRaysEffect because it reuses passes the cloud volume
        // already runs; the only cost is the extra shadowLength buffer.
        effect.lightShafts = !!quality.flags.lightShafts;

        // Clouds-L URL knobs (cloud shadows on terrain):
        //  ?cloudShadow=off       — disable terrain cloud shadowing
        //  ?cloudShadowStrength=N — extinction multiplier (default 2.0)
        //  ?cloudShadowRes=N      — cascade map size 128/256/512/1024
        // takram's cascaded shadow buffer + matrices are pushed to each
        // terrain ShaderMaterial by cloud_volume._pushCloudShadowsToTerrain
        // per frame; the disabled flag and strength override land on
        // liveScene3d for that pusher to read.
        const cloudShadowFlag = params.get("cloudShadow");
        const cloudShadowDisabled = cloudShadowFlag === "off";
        liveScene3d.__cloudShadowDisabled = cloudShadowDisabled;
        const cloudShadowStrengthRaw = parseFloat(
          params.get("cloudShadowStrength") ?? ""
        );
        if (Number.isFinite(cloudShadowStrengthRaw)) {
          liveScene3d.__cloudShadowStrength = Math.max(
            0,
            Math.min(10, cloudShadowStrengthRaw)
          );
        }
        const cloudShadowResRaw = parseInt(
          params.get("cloudShadowRes") ?? "",
          10
        );
        if (Number.isFinite(cloudShadowResRaw) && cloudShadowResRaw > 0) {
          const res = Math.max(64, Math.min(2048, cloudShadowResRaw));
          try {
            effect.shadow.mapSize.set(res, res);
          } catch (_) {
            // Older takram builds may not expose `shadow.mapSize` directly.
          }
        }

        skyDome.setCloudOverlay(cloudOverlay);
        liveScene3d.cloudOverlay = cloudOverlay;

        // Sky-K.6 cleanup (2026-05-18): the parametric SkyObjects
        // (cloud bands, moon mesh, weather streaks) and the
        // `?retroSky=on` opt-in were removed alongside sky_assets.js.

        // Runtime ergonomics — let the user tweak from devtools without
        // re-navigating. Mirrors Sky-K's `__setSkyOpacity` pattern.
        // eslint-disable-next-line no-undef
        if (typeof window !== "undefined") {
          // eslint-disable-next-line no-undef
          window.__cloudOverlay = cloudOverlay;
          // Read-only cloud-state snapshot for the per-session bright/dark sky
          // A/B (cloud_overlay.js cloudStateSnapshot): noise source + bound
          // texture identities, uniform digest, linked programs, raw march
          // probe, LUT source, look, boot timeline.
          // eslint-disable-next-line no-undef
          window.__cloudStateDiag = (o) => cloudOverlay.diagSnapshot(renderer, {
            // eslint-disable-next-line no-undef
            atmosphereRuntime: window.__atmosphereRuntime ?? null,
            ...(o || {}),
          });
          // Top-level property — `effect.clouds.coverage` is a dead knob
          // (no such uniform key; see cloud_volume.js coverage note).
          // Clamped to [0, 1] and marked as the knob's (SKY-4 remainder).
          // eslint-disable-next-line no-undef
          window.__setCloudCoverage = (v) => setCloudCoverageKnob(effect, v);
          // eslint-disable-next-line no-undef
          window.__setCloudQuality = (p) => {
            if (["low", "medium", "high", "ultra"].includes(p)) {
              effect.qualityPreset = p;
              // The preset reset resolutionScale to 1; keep the URL's scale.
              if (cloudResScale !== null) applyCloudResScale(effect, cloudResScale);
              return p;
            }
            return null;
          };
          // eslint-disable-next-line no-undef
          window.__setCloudResScale = (n) => applyCloudResScale(effect, n);
          // eslint-disable-next-line no-undef
          window.__setLightShafts = (on) => {
            effect.lightShafts = !!on;
            return effect.lightShafts;
          };
        }

        // eslint-disable-next-line no-console
        console.log(
          "[clouds-d] CloudOverlay wired into SkyDome (?clouds=on). " +
            `noise=${cloudProcedural ? "procedural" : "prebaked"} ` +
            `coverage=${effect.coverage} qualityPreset=${effect.qualityPreset ?? "default"}. ` +
            `cloudShadow=${cloudShadowDisabled ? "off" : "on"} ` +
            `strength=${liveScene3d.__cloudShadowStrength ?? "default"} ` +
            `shadowMapSize=${effect.shadow?.mapSize?.x ?? "?"}. ` +
            "Visible clouds require a real GPU — swiftshader output is uniform. " +
            "Live tweak: __setCloudCoverage, __setCloudQuality, __setCloudShadowStrength, __setCloudShadowEnabled."
        );
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[clouds-d] CloudOverlay init failed:", e);
    }

    try {
      liveScene3d.weatherSystem = createWeatherSystem({
        scene,
        scene3d: liveScene3d,
        camera,
        qualityPreset: quality?.preset ?? "high",
        audioManager: liveScene3d.audioManager ?? null,
        sessionHandleAccessor: () =>
          // eslint-disable-next-line no-undef
          (typeof window !== "undefined" ? window.__sessionHandle : null) ??
          liveScene3d.sessionHandle ??
          null,
      });
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[weather] createWeatherSystem failed:", e);
    }

    // Sky-K.1 + K.2 — opt-in atmosphere stack via `?atmosphere=on`.
    //
    // K.1: bake the Bruneton precomputed-scattering lookup tables.
    //      ~8s one-shot on a real GPU (per 2026-05-16 GTX 1070 smoke).
    //      `liveScene3d.atmosphereRuntime.ready` flips true when done.
    //      swiftshader silently zero-bakes 3D textures — validation
    //      requires real hardware.
    //
    // K.2: once the bake completes, stand up `atmospherePipeline` — a
    //      pmndrs EffectComposer wrapping sky pass + world pass +
    //      EffectPass(AerialPerspectiveEffect, DitheringEffect). The
    //      per-frame render loop below picks this up automatically
    //      once it's non-null; until then, the direct render path is
    //      used (no atmosphere; same look as `?atmosphere=off`).
    try {
      // Sky-K.6 cleanup (2026-05-18): atmosphere is unconditional now.
      // The `?atmosphere=off` opt-out was removed alongside the legacy
      // parametric sky path (sky_assets.js + parametric celestials in
      // sky_dome.js). Bare scope kept so the brace pair below balances
      // without a costly re-indent.
      {
        // 2026-05-21 Phase A/D follow-on — the LUT load was kicked off
        // at the renderer-construction site (~L212) so it ran
        // concurrently with phase7 streaming. We just await the
        // pre-warmed instance here; `whenReady()` below resolves
        // immediately on the EXR-load fast path, since the bake/load
        // completed during the ~36s phase7 window.
        const atmosphereRuntime = await atmosphereRuntimePromise;
        liveScene3d.atmosphereRuntime = atmosphereRuntime;
        // eslint-disable-next-line no-undef
        if (typeof window !== "undefined") {
          // eslint-disable-next-line no-undef
          window.__atmosphereRuntime = atmosphereRuntime;
        }
        if (!atmosphereRuntime) {
          // Wire-agent path — atmosphereRuntimePromise resolved to null
          // because ?wireframe=1 set wireframeMode in preInit3D.
          // Composer/pipeline construction is skipped; the render loop
          // falls back to direct renderer.render at L1218.
          // eslint-disable-next-line no-console
          console.log("[wire-agent] atmosphereRuntime null — skipping composer construction");
          // Terminal boot signal for agent harnesses — the autoLogin
          // state machine in index.html waits for `ready` (would
          // otherwise time out at 90s with the atmosphere never
          // signalling). Fire it ourselves; the scene is already
          // visually settled (terrain + buildings + entities present)
          // by the time atmosphereRuntimePromise resolves.
          try {
            // eslint-disable-next-line no-undef
            window.__setBootState?.(
              "ready",
              "scene fully loaded (wire-agent; atmosphere skipped)"
            );
          } catch {}
        } else atmosphereRuntime.whenReady().then(async () => {
          try {
            // 2026-05-21 cold-boot Phase G follow-on — parallel imports
            // for the three atmosphere modules. Index.html's Phase E
            // eager-import block (around line ~924) already warmed
            // these on page-init via `Promise.all([... 5 imports ...])`,
            // so the dynamic import calls below hit the ES-module cache
            // and resolve synchronously. The Promise.all here saves the
            // 3 sequential awaits that were stretching the post-bake
            // chain even when warm (microtask scheduling) and reads as
            // a single "load + construct" beat.
            //
            // 2026-05-21 hoist attempt: moving these to preInit3D
            // (atmosphereModulesPromise on the handle) saved 14s on
            // chain wall-clock BUT broke `renderer.compile(scene, camera)`
            // pre-warm (programs=14 instead of programs=36+) because the
            // chain then fired before entity replay populated the scene
            // — reintroducing the first-frame texture/shader stutter the
            // 2026-05-21 stutter-fix shipped. Reverted; the implicit 14s
            // here is load-bearing for "scene fully populated" timing.
            // See project_holtburger_stutter_fixes_2026-05-21 for the
            // pre-warm contract that needs to be preserved.
            const [
              { createAtmospherePipeline, aerialBlendOpacity },
              { AtmosphereLights },
              { AtmosphereSky },
            // 2026-05-21 cold-boot win: prefer the eager-imported
            // modules stashed on window.__eagerAtmosphere by index.html's
            // Phase E block. Empirically the dynamic-import here misses
            // the ES module cache and re-fetches the full takram CDN
            // graph (~14s wall-clock) even though the same modules were
            // eagerly imported at T+1.6s; reusing the cached namespace
            // objects directly skips that. Falls back to dynamic import
            // if the eager block didn't run (e.g. Phase 7.0 capture path
            // with no `?renderer=3d`).
            ] = window.__eagerAtmosphere ?? await Promise.all([
              import("./atmosphere_pipeline.js"),
              import("./atmosphere_lights.js"),
              import("./atmosphere_sky.js"),
            ]);
            // Pipeline first — it owns the EffectComposer + cloud
            // depth-texture coupling that the overlay wiring below
            // reads. AtmosphereLights and AtmosphereSky are
            // construction-only operations on independent scenes
            // (Lights writes to `scene`; Sky writes to
            // `skyDome.skyScene`) and so are safe to construct in
            // parallel afterwards.
            atmospherePipeline = createAtmospherePipeline(renderer, scene, camera, {
              // ?cloudsMainPass: hand the overlay over directly instead of
              // relying on the window.liveScene3d lookup.
              cloudOverlay: liveScene3d?.cloudOverlay ?? null,
              underwaterSubmersion: liveScene3d?.underwaterSubmersion ?? null,
              waterPass: !!waterPassMask,
              waterPassMask,
              waterTerrain: liveScene3d.terrainGroup,
              envCubeSource: () => liveScene3d.iblEnvironment?.envCubeTexture,
              waterReflectSource: () => liveScene3d.terrainOpts?.waterReflect,
              skyScene: skyDome?.skyScene,
              skyCamera: skyDome?.skyCamera,
              atmosphereRuntime,
              bloom: !!quality.flags.bloom,
              vignette: !!quality.flags.vignette,
              // 2026-10-07 — screen-space AO (ssao.js); `?ssao=on|off` rides
              // quality.js BOOL_FLAGS, so the preset value already folds it in.
              ssao: !!quality.flags.ssao,
              gtao: quality.flags.gtao,
              sscs: quality.flags.sscs,
              // 2026-08-05 — MSAA on the composer RTs (see `msaaSampleCount`).
              // Preset-gated: `low` sets antialias false and gets 0 samples.
              msaa: quality.flags.antialias ? msaaSampleCount() : 0,
              // 2026-05-21 stutter fix — lensFlare default OFF (see
              // atmosphere_pipeline.js). Opt in via `?lensFlare=on`.
              lensFlare: !!quality.flags.lensFlare,
              // Portal-stencil cell renderer (?portalStencil, default OFF) —
              // retail-faithful building-interior visibility through door/window
              // apertures. See portal_stencil.js.
              portalStencil:
                new URLSearchParams(window.location.search).get("portalStencil") === "on",
              // Portal-punch cell renderer (DEFAULT-ON since 2026-08-04; ?portalPunch=off
              // to disable — see the reader below).
              // Retail per-aperture depth punch so building/cave interiors show
              // through door/window/cave-mouth apertures from an outdoor camera — this
              // is what stops terrain covering env-cell entrances. Fixed 2026-07-05 to
              // actually execute (was a no-op: stored its camera on the empty pmndrs
              // `mainCamera` setter). 2026-07-06: enabling it surfaced a real bug on
              // real GPUs — `get_visible_portal_apertures` emits RAW world-space
              // aperture polygons with NO near-plane/sidedness clip (unlike retail's
              // `ConstructView` sidedness + `DrawPortalPolyInternal` `polyClipFinish`,
              // and unlike our near-plane-clipped `getRenderSetWithPView`). The punch
              // (`depthFunc=Always`, `frustumCulled=false`, no occlusion test) stamps
              // far-Z over any aperture that straddles the near plane OR sits behind a
              // hill in the frustum → terrain/statics lose the depth test and the whole
              // world can vanish (R9 290; SwiftShader clipped the degenerate poly and
              // hid it). `nearPlaneCullApertures` (cells.js) only drops near-plane
              // straddlers, not occluded-but-in-front apertures. 2026-08-04: the punch
              // was rebuilt with retail clip gates (near-plane Sutherland-Hodgman, area
              // clamp, straddle drop, terrain-LOS cache, scissor bound) and passed the
              // real-GPU eye-test at Yaraq — DEFAULT-ON with `=off` escape. The r5
              // sidedness gate stays behind `?punchSidedness=on` (see cells.js).
              portalPunch:
                new URLSearchParams(window.location.search).get("portalPunch")?.toLowerCase() !== "off", // DEFAULT-ON 2026-08-04
              // ?punchOcclusion=on (2026-08-14, LANE A) — DEFAULT OFF. Arms the
              // portal punch's retail-reachability occlusion gate: the composer
              // gets a stencil attachment (and, with it, the packed
              // DepthStencilFormat depth texture) and PortalPunchPass MARKs the
              // depth-visible aperture pixels before confining its far-Z punch
              // to them, so a doorway behind a wall is no longer punched and
              // drawn through it. Until today this could only be reached via
              // `?portalStencil=on`, which ALSO instantiates the retired
              // PortalStencilPass — and that scaffold parks every interior cell
              // on layer 2, emptying the layer-1 cells pass the punch feeds, so
              // the gate could never actually be exercised (HANDOFF-2026-08-13
              // O-P1's "reachable but does nothing"). Absent this flag NOTHING
              // is allocated: no stencil attachment, plain DepthFormat, the
              // legacy unconditional punch — byte-identical to the pre-gate
              // pipeline. The 2026-08-13 distant-town blackout was measured
              // against the *allocation*, which is why it stays opt-in until
              // the offending depth consumer is identified.
              punchOcclusion:
                new URLSearchParams(window.location.search).get("punchOcclusion")?.toLowerCase() === "on",
              // ?punchRetail (2026-10-05, DEFAULT-ON; `=off` escape restores the
              // world/cells split) — retail DRAW ORDER for the outdoor doorway
              // punch: terrain → punch → shells/statics/cells/entities in ONE
              // world pass (no split, no scissor, no stencil). See
              // atmosphere_pipeline.js `punchPhaseOpaqueSort`.
              punchRetail:
                new URLSearchParams(window.location.search).get("punchRetail")?.toLowerCase() !== "off",
            });
            liveScene3d.atmospherePipeline = atmospherePipeline;
            // Expose the portal-stencil pass (null when the flag is off) so
            // cells.js tickPortalStencil can feed it; null → that tick no-ops.
            liveScene3d._portalStencilPass = atmospherePipeline.portalStencilPass ?? null;
            // Expose the portal-punch pass (null when the flag is off) so
            // cells.js tickPortalPunch can feed it apertures; null → tick no-ops.
            liveScene3d._portalPunchPass = atmospherePipeline.portalPunchPass ?? null;
            // eslint-disable-next-line no-undef
            if (typeof window !== "undefined") {
              // eslint-disable-next-line no-undef
              window.__atmospherePipeline = atmospherePipeline;
            }

            // 2026-05-16 cloud z-order fix -- plumb the composer's
            // depth texture into the cloud overlay so its fragment
            // shader can discard cloud pixels behind world geometry.
            // Without this, clouds paint over buildings/NPCs in front
            // of the sky (documented "follow-on cleanup" in the
            // atmosphere_pipeline.js header). The setSize hook in the
            // pipeline rebuilds the depth texture on resize -- we
            // re-wire it in the resize handler below as well so the
            // overlay never holds a stale (disposed) reference.
            try {
              if (
                liveScene3d?.cloudOverlay &&
                typeof liveScene3d.cloudOverlay.setSceneDepthTexture === "function" &&
                typeof atmospherePipeline.getSceneDepthTexture === "function"
              ) {
                liveScene3d.cloudOverlay.setSceneDepthTexture(
                  atmospherePipeline.getSceneDepthTexture()
                );
              }
            } catch (e) {
              // eslint-disable-next-line no-console
              console.warn("[sky-k.2/clouds] depth-texture wire failed:", e);
            }

            // Sky-K.3 + K.4 — construct Lights and Sky in parallel.
            // AtmosphereLights writes to `scene` (adds DirectionalLight
            // + LightProbe). AtmosphereSky writes to `skyDome.skyScene`
            // (adds SkyMaterial mesh + stars Points). Both read the
            // SAME `atmosphereRuntime.textures` bundle but only sample
            // it (no GPU state contention). The stars.bin fetch inside
            // AtmosphereSky is async and resolves whenever it lands —
            // independent of Lights init.
            let atmosphereLights;
            let atmosphereSky = null;
            const lightsPromise = (async () => new AtmosphereLights({
              scene,
              atmosphereRuntime,
            }))();
            const skyPromise = skyDome?.skyScene
              ? (async () => new AtmosphereSky({
                  skyScene: skyDome.skyScene,
                  skyDome,
                  atmosphereRuntime,
                }))()
              : Promise.resolve(null);
            [atmosphereLights, atmosphereSky] = await Promise.all([
              lightsPromise,
              skyPromise,
            ]);
            liveScene3d.atmosphereLights = atmosphereLights;
            // T3 (?ibl=on) — sky IBL. Constructed only when the atmosphere
            // stack is live (it renders skyDome.skyScene into scene.environment
            // + the terrain env cube). First refresh happens on the first
            // loop tick; failure leaves scene.environment null (retail look).
            if (readIblFlag() && skyDome?.skyScene && atmosphereLights) {
              try {
                liveScene3d.iblEnvironment = new IblEnvironment({
                  renderer,
                  scene,
                  skyScene: skyDome.skyScene,
                  atmosphereLights,
                  refreshMs: readIblRefreshMs(),
                  // 2026-10-08 — render the sky products from the viewer, and
                  // composite the volumetric clouds into the terrain cube
                  // (?waterClouds) when they run in this composer.
                  camera: liveScene3d.camera,
                  getCloudsBuffer: () => (liveScene3d.atmospherePipeline?.cloudsMainPass
                    ? (liveScene3d.cloudOverlay?.volume?.effect?.cloudsPass?.outputBuffer ?? null)
                    : null),
                });
                // eslint-disable-next-line no-console
                console.log(
                  `[t3-ibl] IBL live: PMREM scene.environment + 128px terrain env cube, ` +
                    `refresh every ${liveScene3d.iblEnvironment.refreshMs}ms; ` +
                    "SkyLightProbe diffuse handed off to environmentIntensity"
                );
              } catch (e) {
                // eslint-disable-next-line no-console
                console.warn("[t3-ibl] init failed (retail lighting kept):", e);
              }
            }
            // World-light calibration default (2026-06-27) — tame the
            // exposure=5 / AGX surface wash so buildings + terrain show their
            // texture albedo (retail-leaning) instead of blowing toward white.
            // Scales ONLY the scene sun + sky probe; the takram sky raymarch,
            // sun disc, and clouds read the Bruneton tables directly and are
            // untouched. `?worldLightScale=1` restores the original HDR look;
            // live-tune via __setWorldLightScale(v). EYE-TEST CONSTANT — dial
            // on the 1070 and bake the preferred value here.
            const WORLD_LIGHT_SCALE_DEFAULT = 0.4;
            if (atmosphereLights) {
              let wls = WORLD_LIGHT_SCALE_DEFAULT;
              try {
                if (typeof window !== "undefined" && window.location?.search) {
                  const raw = new URLSearchParams(window.location.search).get("worldLightScale");
                  if (raw != null && raw !== "" && Number.isFinite(+raw)) wls = +raw;
                }
              } catch (_) { /* keep default */ }
              atmosphereLights.worldLightScale = wls;
            }
            // eslint-disable-next-line no-undef
            if (typeof window !== "undefined") {
              // eslint-disable-next-line no-undef
              window.__atmosphereLights = atmosphereLights;
            }
            if (atmosphereSky) {
              liveScene3d.atmosphereSky = atmosphereSky;
              // eslint-disable-next-line no-undef
              if (typeof window !== "undefined") {
                // eslint-disable-next-line no-undef
                window.__atmosphereSky = atmosphereSky;
                // eslint-disable-next-line no-undef
                window.__setSunSize = (radians) => {
                  atmosphereSky.setSunAngularRadius(radians);
                };
                // eslint-disable-next-line no-undef
                window.__setMoonSize = (radians) => {
                  atmosphereSky.setMoonAngularRadius(radians);
                };
              }
            }

            // Sky-K.6 cleanup (2026-05-18): SkyLightingController no
            // longer writes to parametric lights — the setAtmosphereMode
            // handshake is gone. Phase 7.6's sun/ambient handles still
            // exist on the scene from setupSceneLighting; zero their
            // intensity so any leftover construction-time values don't
            // double-up with atmosphere_lights' physical sun + sky probe.
            if (liveScene3d.lighting?.sun) {
              liveScene3d.lighting.sun.intensity = 0;
            }
            if (liveScene3d.lighting?.ambient) {
              liveScene3d.lighting.ambient.intensity = 0;
            }
            // Sky-K.6: by default the takram AerialPerspectiveEffect IS
            // the distance fog, so the parametric `scene.fog` is nulled
            // (the FogExp2 fallback from L578 would otherwise double up
            // with — and crush — the physical scattering). DEFAULT-OFF
            // path: byte-identical to the shipped pure-Bruneton look.
            //
            // Wave R1.C (2026-05-28) — `?fogLerp=on` escalation: instead
            // of nulling, swap `scene.fog` for a LINEAR THREE.Fog whose
            // near/far come straight from AC's authored fogMin/fogMax and
            // whose color is the acclient-faithful time-of-day fog tint.
            // loop.js::tickDistanceFogColor drives color + near/far per
            // frame from the SkyState snapshot; the seed values here are
            // placeholders until the first snapshot lands. This tints the
            // WORLD render pass; aerial perspective then adds physical
            // scattering on top of the tinted color.
            // Wave R1.C (2026-05-28) — opt-in AC distance fog via
            // `?fogLerp=on`. MUST be read here in init3D's scope: the
            // atmosphere gate below runs in this function (preInit3D is a
            // separate function, so a reader there is out of scope here).
            // Default OFF (absent / any non-"on" value) → the else branch
            // nulls `scene.fog` EXACTLY as the shipped pure-Bruneton path.
            //
            // 2026-08-02 FAR-TERRAIN S1 — PROMOTED TO DEFAULT-ON. The AC fog
            // band is the retail horizon mechanism (SkyDesc::GetWorldFog,
            // acclient.c:301602), it is already ported into wasm as
            // SkyState.fogMin/fogMax/fogColorArgbLerp, and loop.js has driven
            // scene.fog from it all along — it just had nothing to act on,
            // because the terrain ShaderMaterial had no fog code. That hole is
            // now closed (terrain_shared_glsl.js), so the fog is turned on.
            // Escapes, widest first: ?farTerrain=off, ?terrainFog=off,
            // ?fogLerp=off. MUST be read here in init3D's scope.
            // 2026-08-03 — resolver hoisted to module scope (acFogLerpEnabled)
            // so scene construction in preInit3D creates the SAME fog this
            // gate drives; see the LOAD FIX comment on the helper.
            const fogLerpEnabled = acFogLerpEnabled();
            // 2026-08-02 FAR-TERRAIN S1 — the guard used to be a bare
            // `if (scene.fog)`, which meant `?fogLerp` only did anything when
            // SOMETHING ELSE had already created a fog. On the shipped 3D path
            // nothing does (the FogExp2 at L1319 is wireframe-only), so the
            // flag was a no-op on exactly the path it was written for. Enter
            // the block when fogLerp is on regardless, and seed the colour from
            // whatever fog exists (or AC's own clear-day tint, 0xC3C8DC —
            // parsed straight out of client_portal.dat's SkyTimeOfDay).
            if (scene.fog || fogLerpEnabled) {
              if (fogLerpEnabled) {
                // Seed color = current FogExp2 horizon tint (replaced on
                // the first tickDistanceFogColor); seed near/far = AC's
                // default fog band. THREE.Fog is linear (matches AC's
                // near/far fog model better than FogExp2's exponential).
                const seedColor = scene.fog?.color
                  ? scene.fog.color.clone()
                  : new THREE.Color(0xc3c8dc);
                // AC default fog band (fogMax ~2500); camera far is 5000
                // so geometry past fogMax fully fogs to the AC color.
                // 2026-08-03 LOAD FIX — construction already made this exact
                // linear Fog (preInit3D, acFogLerpEnabled agreement), so
                // RE-POINT it (uniform-only) rather than replacing the
                // instance; only create when construction didn't (e.g. a
                // wireframe boot that still reaches this gate).
                if (scene.fog?.isFog) {
                  scene.fog.color.copy(seedColor);
                  scene.fog.near = 200;
                  scene.fog.far = 2500;
                } else {
                  scene.fog = new THREE.Fog(seedColor, 200, 2500);
                }
                // === Wave R1.C double-fog balance knob ===
                // `scene.fog` tints the world pass AND the aerial
                // perspective scatters on top → without rebalancing the
                // distance haze reads twice as thick ("double-fogged /
                // washed-out"). Knock the aerial perspective's blend
                // opacity down so the two layers sum to roughly the
                // single-layer density. EYE-TEST CONSTANT — tune on the
                // 1070. 1.0 = no rebalance (full double-fog); lower =
                // lean more on the AC tint. Only touched when fogLerp is
                // ON, so the default render's aerial perspective is
                // untouched (guardrail).
                // 2026-08-02 — exposed as `?aerialOpacity=N` (0..1) so the
                // validator can sweep the authored-fog / physical-scattering
                // balance without a rebuild. The takram AP is real but WEAK
                // (measured whole-band MAD 1.8-3.3 on terrain rows, 0.09-0.17
                // on sky rows) — true Rayleigh over 1 km at ground level is
                // nearly nothing — so 0.6 is a mild knock, not a suppression.
                // 2026-10-07 — 1.0 when the clouds composite INSIDE this effect
                // (cloudsMainPass), else 0.6; `?aerialOpacity=N` still pins it,
                // `?cloudsFullOpacity=off` restores the 0.6 knock. Rationale:
                // atmosphere_pipeline.js `aerialBlendOpacity`.
                const FOGLERP_AERIAL_OPACITY = typeof aerialBlendOpacity === "function"
                  ? aerialBlendOpacity(!!atmospherePipeline?.cloudsMainPass)
                  : 0.6;
                try {
                  const ap = atmospherePipeline?.aerialPerspective;
                  if (ap?.blendMode?.opacity != null) {
                    // pmndrs blendMode.opacity is a Uniform { value }.
                    if (typeof ap.blendMode.opacity === "object" &&
                        "value" in ap.blendMode.opacity) {
                      ap.blendMode.opacity.value = FOGLERP_AERIAL_OPACITY;
                    } else {
                      ap.blendMode.opacity = FOGLERP_AERIAL_OPACITY;
                    }
                  }
                } catch (e) {
                  // eslint-disable-next-line no-console
                  console.warn("[wave-r1.c] aerial opacity rebalance failed:", e);
                }
                // eslint-disable-next-line no-console
                console.log(
                  "[far-terrain S1] AC distance fog ALIVE (retail SkyDesc::GetWorldFog band, " +
                  "terrain + statics + models) alongside aerial perspective " +
                  `(aerial blend opacity → ${FOGLERP_AERIAL_OPACITY}). Escape: ?terrainFog=off.`
                );
              } else {
                scene.fog = null;
              }
            }

            // Tone mapping: takram lights emit physical radiance in
            // W/m²/sr — orders of magnitude over the [0,1] display
            // range. NoToneMapping on the renderer (the composer's
            // ToneMappingEffect does it) + bumped exposure makes the
            // raw values land in AGX's input range.
            renderer.toneMapping = THREE.NoToneMapping;
            // `?exposure=N` (2026-08-02, visual-quality wave) — numeric pin for
            // the composer exposure so a look A/B is reproducible from the URL
            // instead of only through the live `__setExposure(v)` handle.
            // Absent / non-numeric ⇒ 5, the calibrated default. Bounded [0.1,20]
            // so a typo can't black or blow the frame.
            renderer.toneMappingExposure = sceneExposure(globalThis.location?.search);

            // Sky-K.6 follow-on — bind real Bruneton tables on the
            // cloud material. Replaces the 5 DayGroup uniforms with
            // proper scattering/transmittance/irradiance lookups so
            // clouds and atmosphere see the same physics model.
            if (liveScene3d.cloudOverlay?.volume?.attachAtmosphere) {
              const ok = liveScene3d.cloudOverlay.volume.attachAtmosphere(atmosphereRuntime);
              if (ok) {
                // eslint-disable-next-line no-console
                console.log("[sky-k.6] CloudVolume.attachAtmosphere wired Bruneton tables onto the cloud material.");
              }
            }

            // 2026-05-21 stutter fix — pre-warm shaders + texture
            // uploads. Walks the scene graph, compiles every program
            // variant, uploads every texture synchronously HERE so the
            // first user-visible frames don't HITCH compiling on demand
            // (the WebGL "Tex image TEXTURE_2D level 0 is incurring
            // lazy initialization" warnings). Cost paid once up front
            // (~200-500 ms typically).
            //
            // 2026-05-21 cold-boot win — split into two compile passes:
            //   • Pass 1 (immediate): catches phase7 world materials
            //     that are in scene by chain-end (terrain + buildings
            //     + statics + envcells + atmosphere). ~14 programs.
            //   • Pass 2 (deferred): catches entity materials that
            //     stream in over the next several seconds via
            //     workstream-E replay. ~25-30 more programs.
            // Ready fires after pass 1 so the user gets a usable scene
            // ~14s sooner; pass 2 runs in background per the
            // stutter-fix memo's contract ("Entity meshes added later
            // still compile on demand, but per-mesh cost is small —
            // one variant at a time, not the whole world"). The
            // up-front world pre-warm still kills the bulk-hitch
            // pattern; entity-only lazy compiles are bounded + cheap.
            const doCompile = (label) => {
              try {
                const t = performance.now();
                // ?shaderPrewarm=on: compile with the HalfFloat warm target
                // bound so these passes warm the composer-path program
                // variant the world renders with (shader_prewarm.js). Use
                // `compileAsync` so `KHR_parallel_shader_compile` links
                // off-thread without blocking on `getProgramParameter(LINK_STATUS)`.
                if (typeof renderer.compileAsync === "function" && typeof renderer.compile === "function") {
                  const p = guardedCompileAsync(renderer, scene, camera);
                  Promise.resolve(p)
                    .then(() => {
                      // eslint-disable-next-line no-console
                      console.log(
                        `[sky-k.3] guardedCompileAsync ${label} ` +
                          `${(performance.now() - t).toFixed(1)}ms ` +
                          `(programs=${renderer.info.programs?.length ?? "?"}, ` +
                          `textures=${renderer.info.memory.textures}, ` +
                          `geometries=${renderer.info.memory.geometries})`
                      );
                    })
                    .catch((eCompile) => {
                      // eslint-disable-next-line no-console
                      console.warn(`[sky-k.3] guardedCompileAsync ${label} failed:`, eCompile);
                    });
                } else {
                  withWarmTarget(renderer, () => renderer.compile(scene, camera));
                  // eslint-disable-next-line no-console
                  console.log(
                    `[sky-k.3] renderer.compile ${label} ` +
                      `${(performance.now() - t).toFixed(1)}ms ` +
                      `(programs=${renderer.info.programs?.length ?? "?"}, ` +
                      `textures=${renderer.info.memory.textures}, ` +
                      `geometries=${renderer.info.memory.geometries})`
                  );
                }
              } catch (eCompile) {
                // eslint-disable-next-line no-console
                console.warn(`[sky-k.3] renderer.compile ${label} failed:`, eCompile);
              }
            };
            doCompile("(pass 1: world)");

            // eslint-disable-next-line no-console
            {
              const src = atmosphereRuntime.source;
              const ms = src === 'load'
                ? atmosphereRuntime.loadMs?.toFixed?.(1)
                : atmosphereRuntime.bakeMs?.toFixed?.(1);
              const tag = src === 'load' ? 'load' : 'bake';
              console.log(
                `[sky-k.3] AtmosphereRuntime ready (${tag} ${ms}ms, plan ${atmosphereRuntime.plan ?? "?"}` +
                  `${atmosphereRuntime.loadTimedOut ? ", download timed out" : ""}). ` +
                  "AerialPerspective + ToneMapping(AGX) + Dithering composer wired. " +
                  "SunDirectionalLight + SkyLightProbe added; parametric lights silenced. " +
                  "toneMappingExposure=5 — tune via __setExposure(v). " +
                  `worldLightScale=${atmosphereLights?.worldLightScale ?? 1} — tune via __setWorldLightScale(v) / ?worldLightScale=.`
              );
              // 2026-05-21 — terminal boot signal for agents. Pass 1
              // pre-warmed world + atmosphere; entity-only lazy
              // compiles are bounded by `pass 2` below.
              try {
                window.__setBootState?.(
                  "ready",
                  `scene fully loaded (atmosphere ${tag} ${ms}ms)`,
                );
              } catch {}
              // Background pass 2: defer until entity replay has had
              // time to load most models. 4s after ready gives a typical
              // 200-400 entity backlog plenty of time without gating the
              // user. Uses raf-driven poll so a stalled main thread
              // doesn't lose the deferral; falls back to setTimeout for
              // headless / `?renderer=3d` capture contexts where rAF
              // throttles.
              const PASS2_DELAY_MS = 4000;
              const scheduledFrom = performance.now();
              const tryPass2 = () => {
                if (performance.now() - scheduledFrom >= PASS2_DELAY_MS) {
                  doCompile("(pass 2: entities + lazy)");
                  return;
                }
                if (typeof requestAnimationFrame === "function") {
                  requestAnimationFrame(tryPass2);
                } else {
                  setTimeout(tryPass2, 100);
                }
              };
              if (typeof requestAnimationFrame === "function") {
                requestAnimationFrame(tryPass2);
              } else {
                setTimeout(tryPass2, PASS2_DELAY_MS);
              }
            }
            // eslint-disable-next-line no-undef
            if (typeof window !== "undefined") {
              // eslint-disable-next-line no-undef
              window.__setExposure = (v) => {
                renderer.toneMappingExposure = +v;
                return renderer.toneMappingExposure;
              };
              // World-light scale live tweak (2026-06-27) — scales ONLY the
              // scene sun + sky probe so lit surfaces stop washing toward white
              // at AGX exposure=5; the sky raymarch / sun disc / clouds are
              // untouched. Takes effect on the next atmosphere tick. Returns
              // null if the atmosphere lights aren't up yet. 1.0 = original.
              // eslint-disable-next-line no-undef
              window.__setWorldLightScale = (v) => {
                if (!liveScene3d.atmosphereLights) return null;
                liveScene3d.atmosphereLights.worldLightScale = +v;
                return liveScene3d.atmosphereLights.worldLightScale;
              };
              // Bloom / Vignette live tweaks. Each effect is null when its
              // preset flag is off; setters return null in that case so the
              // caller knows the pipeline was built without them and a page
              // reload with `?bloom=on` or `?vignette=on` is required.
              // eslint-disable-next-line no-undef
              window.__setBloomIntensity = (v) => {
                if (!atmospherePipeline?.bloom) return null;
                atmospherePipeline.bloom.intensity = +v;
                return atmospherePipeline.bloom.intensity;
              };
              // eslint-disable-next-line no-undef
              window.__setBloomThreshold = (v) => {
                const b = atmospherePipeline?.bloom;
                if (!b?.luminanceMaterial) return null;
                b.luminanceMaterial.threshold = +v;
                return b.luminanceMaterial.threshold;
              };
              // eslint-disable-next-line no-undef
              window.__setVignetteDarkness = (v) => {
                if (!atmospherePipeline?.vignette) return null;
                atmospherePipeline.vignette.darkness = +v;
                return atmospherePipeline.vignette.darkness;
              };
              // eslint-disable-next-line no-undef
              window.__setVignetteOffset = (v) => {
                if (!atmospherePipeline?.vignette) return null;
                atmospherePipeline.vignette.offset = +v;
                return atmospherePipeline.vignette.offset;
              };
            }
          } catch (e2) {
            // eslint-disable-next-line no-console
            console.warn("[sky-k.2/k.3] atmospherePipeline/lights init failed:", e2);
            skyFallback.failed("pipeline");
          }
        }, (error) => {
          console.warn("[sky-k.1] Atmosphere tables failed:", error);
          skyFallback.failed("tables");
        });
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[sky-k.1] AtmosphereRuntime init failed:", e);
      skyFallback.failed("atmosphere");
    }

  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[sky-d] SkyDome init failed:", e);
    skyFallback.failed("dome");
  }

  // H3 (2026-05-12): AudioManager. AudioContext creation is deferred
  // to the first user gesture (browser autoplay policy); we hook
  // window-level pointerdown/keydown to call notifyUserGesture once.
  // play() is a no-op until then. Per-tick listener sync happens in
  // the rAF tick below.
  let audioManager = null;
  // audio-1 (2026-10-13): the AudioManager fetches a wave only to play it,
  // so it rides the wasm urgent lane (`fetchWave(did, true)`) instead of
  // queueing behind the ring bakers. A pkg built before audio-1 ignores the
  // extra argument. `?audioUrgentFetch=off` restores the normal lane.
  const audioUrgentFetch = audioUrgentFetchEnabled();
  if (audioConstructable && wasmExports && typeof wasmExports.fetchWave === "function") {
    try {
      audioManager = new AudioManager({
        fetchWave: audioUrgentFetch
          ? (did) => wasmExports.fetchWave(did, true)
          : (did) => wasmExports.fetchWave(did),
        masterGain: 1.0,
      });
      liveScene3d.audioManager = audioManager;
      // Also stash on scene3dForBuilders so subsystems constructed
      // earlier (e.g. EntityManager) can read it lazily via
      // `this.scene3d.audioManager` once it lands.
      scene3dForBuilders.audioManager = audioManager;
      // eslint-disable-next-line no-undef
      if (typeof window !== "undefined") {
        const gestureHandler = () => {
          audioManager.notifyUserGesture();
          window.removeEventListener("pointerdown", gestureHandler);
          window.removeEventListener("keydown", gestureHandler);
        };
        window.addEventListener("pointerdown", gestureHandler);
        window.addEventListener("keydown", gestureHandler);
        // Console test hook — `window.__playWave(0x0A000002)` plays a
        // sound at the camera's current position. Useful for verifying
        // the audio path lit up before any hook integration lands.
        window.__playWave = (did, x, y, z) => {
          const pos = { x: x ?? 0, y: y ?? 0, z: z ?? 0 };
          // Phase F.C — log OneOff plays so the F.D capture can drive
          // the validator's synthetic sound injection through the same
          // log path as the genuine sources. No-op when probe is off.
          pushEventRecord({
            type: "sound",
            wave_did: (did >>> 0),
            parent_entity_guid: null,
            world_pos: [+pos.x, +pos.y, +pos.z],
            t_wall_ms: typeof performance !== "undefined" ? performance.now() : 0,
            source: "OneOff",
            source_meta: { via: "window.__playWave" },
          });
          return audioManager.play(did >>> 0, pos);
        };
        // Task B (ambient-sounds-chain): console test hook for
        // SoundTable resolution. `await window.__fetchSoundTable(0x20000081)`
        // returns a SoundTableJs whose `entriesForSound(0x46)` resolves
        // Sound.Ambient1 → Wave-DID rows. Useful for ear-checking the
        // Region-attached ambient STB chain before Task C's cache /
        // Task D's roller / Task E's entity hooks land.
        if (typeof wasmExports.fetchSoundTable === "function") {
          window.__fetchSoundTable = (did) =>
            wasmExports.fetchSoundTable(did >>> 0);
        }
      }
      // eslint-disable-next-line no-console
      console.log(
        "[H3/audio] AudioManager attached; waiting for first user " +
          "gesture to unlock the AudioContext"
      );
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[H3/audio] AudioManager init failed:", e);
    }
  }

  // Landblock LRU — bounds the resident set so long-play tours across
  // continents don't leak the 13×13 ring (169 LBs of geometry +
  // materials + textures) accumulated per zone change. Default cap is
  // 169 (today's ring size, so no eviction happens by default). Lower
  // via `?lbCap=N` for soak testing. `?lbLruDebug=1` logs each
  // eviction. Never evicts the player's current LB or its 3×3 ring
  // (the always-resident floor) — even at `?lbCap=1` the LRU keeps
  // those 9 LBs.
  try {
    // F2 (2026-06-01): the default was a hardcoded 169 (the full 13×13 ring), so
    // eviction NEVER fired under agentic=low (3×3 ring) — the scene grew
    // monotonically (the stutter diagnostic measured meshes 390→5746 over a
    // ~4-LB roam with no plateau). Derive the default from the ACTIVE bake ring
    // instead: a full ring still resolves to 169 (unchanged), while a reduced
    // ring (agentic=low → radius 1) gets a generous floor of 32 — comfortably
    // above the live PVS working set (3×3 bake ≈9 + PVS expansion ≲25) so growth
    // is bounded WITHOUT evict↔re-bake thrash. The 3×3 always-resident floor in
    // LandblockLRU.tickEviction is the hard thrash guard regardless of this cap.
    // 2026-08-03 residency #9 — same expression as before, now computed once in
    // residency.js: `max(?staticsRadius, ?buildingsRadius, PVS_RING_RADIUS)`.
    // Defaults to base+1 = 6, so a big `?pvsRingRadius=N` still lifts the cap
    // with it (that max() is load-bearing, not decoration).
    const ringMax = LRU_SIZING_RADIUS;
    // Goal-1 (2026-06-22): the floor is the ring AREA plus a perimeter of
    // headroom. The old floor was the bare ring area ((2N+1)²), which a
    // one-LB roam transiently exceeds — the shifted ring + the trailing edge
    // are both resident before eviction runs, so LBs still inside the ring get
    // evicted and immediately re-baked (evict↔re-bake thrash; pvsRingRadius=6
    // hit this exactly and needed a manual `?lbCap=225`). Adding ~2·(2N+1)
    // (the LBs that enter on a diagonal shift) + a small margin for in-flight
    // bakes lets the cap self-size with the ring at any radius. `?lbCap=N`
    // still overrides (below). At the default ring this floor sits above the
    // working set so eviction effectively never fires (unchanged behavior).
    const span = 2 * ringMax + 1;
    let lbCap = Math.max(span * span + 2 * span + 8, 32);
    let lbLruDebug = false;
    // ?lbRingFloor=N|ringMax — reclaim-exclusion radius around the player
    // (LandblockLRU ringFloor). Default 1 (the 3×3). The 2026-07-10 battery
    // A/B'd ringMax as a hard edit and got a NEGATIVE result (stale reclaim
    // center — see the construction note below); the param exists so the
    // re-A/B AFTER the ?reclaimGate center-freshness fix is a query arm,
    // not a source edit.
    let lbRingFloor = 1;
    if (typeof window !== "undefined" && window.location?.search) {
      const ps = new URLSearchParams(window.location.search);
      const v = parseInt(ps.get("lbCap") ?? "", 10);
      if (Number.isFinite(v) && v > 0) lbCap = v;
      lbLruDebug = ps.get("lbLruDebug") === "1";
      const rf = ps.get("lbRingFloor");
      if (rf === "ringMax") lbRingFloor = ringMax;
      else {
        const n = parseInt(rf ?? "", 10);
        if (Number.isFinite(n) && n >= 1) lbRingFloor = n;
      }
    }
    // ?statAtlas — deterministically wire the cross-LB atlas eviction hook onto the
    // object the LRU reads (liveScene3d), independent of feed timing. evictStaticAtlasForLb
    // is module-stateful and a no-op for an LB with no atlas membership, so this is safe
    // even with ?statAtlas=off (nothing was ever fed → nothing to excise).
    liveScene3d._evictStaticAtlasForLb = evictStaticAtlasForLb;
    // Phase 9a warm-park: hide/show seam for parked LBs' atlas instances
    // (setVisibleAt; membership retained — see static_atlas.js).
    liveScene3d._parkStaticAtlasForLb = parkStaticAtlasForLb;
    liveScene3d._unparkStaticAtlasForLb = unparkStaticAtlasForLb;
    // ?statBatchCrossLb — same deterministic wiring for the cross-LB per-material
    // ?staticBatch buckets. evictStaticBatchXForLb is module-stateful and a no-op
    // for an LB with no membership, so this is safe with the flag off (default —
    // nothing was ever fed → nothing to excise).
    liveScene3d._evictStaticBatchXForLb = evictStaticBatchXForLb;
    // Warm-park hide/show seam for the same buckets (setVisibleAt; membership
    // retained — see static_batch_x.js parkStaticBatchXForLb).
    liveScene3d._parkStaticBatchXForLb = parkStaticBatchXForLb;
    liveScene3d._unparkStaticBatchXForLb = unparkStaticBatchXForLb;
    // 2026-10-07 — the per-LB scenery + spawn record caches in wasm were
    // released only by the ?slotGrid dev arm (`evictLbCaches` below), so on
    // the default path they grew with every landblock visited (~3.7 KB of
    // scenery records each, in wasm memory, which never shrinks). They go
    // with the landblock now; a re-entry re-fetches (shard cache warm).
    liveScene3d._evictLbWorldCaches = (lbKey) => {
      try { wasmExports?.hb_evict_lb_world_caches?.(lbKey >>> 0); } catch (_) { /* fail-soft */ }
    };
    // ?objRadius (perf T7): unpark re-shows bucket/atlas instances; this
    // re-hides them for a landblock still outside the near radius (no-op off).
    liveScene3d._objRadiusAfterUnpark = (lbKey) => objRadiusAfterUnpark(liveScene3d, lbKey);
    // Must this landblock's objects be hidden right now (parked, or outside
    // ?objRadius)? Consulted by late shared-buffer feeds (atlas re-home) that
    // land after the park/hide already ran.
    liveScene3d._lbObjectsHidden = (lbKey) => {
      try { if (liveScene3d.landblockLru?.isParked?.(lbKey)) return true; } catch (_) {}
      return objectRadiusHides(liveScene3d, lbKey);
    };
    if (typeof window !== "undefined") window.__objRadius = () => getObjectRadiusStats(liveScene3d);
    // ?statGeomCache (default-OFF, perf T3) — the shared statics geometry's two
    // LRU seams: release an evicted LB's lease, and trim the unowned set (to
    // its budget, or harder while the live-geometry governor is engaged).
    // Flag off ⇒ getStaticGeomCache() is null ⇒ neither facade exists and the
    // LRU's typeof guards make both call sites no-ops.
    {
      const geomCache = getStaticGeomCache();
      if (geomCache) {
        liveScene3d._releaseStaticGeomForLb = (lbKey) => geomCache.releaseLb(lbKey);
        liveScene3d._staticGeomCacheTrim = (pressure) => geomCache.trim({ pressure: !!pressure });
        if (typeof window !== "undefined") window.__staticGeomCache = () => geomCache.getStats();
      }
    }
    const landblockLru = new LandblockLRU({
      scene3d: liveScene3d,
      maxResident: lbCap,
      // ringFloor defaults to 1 (?lbRingFloor overrides — see above). The
      // full-telepoi battery (2026-07-10) A/B'd ringFloor=ringMax and it
      // made the at-cap reclaim churn WORSE (park ops 4144→8515, saturated
      // settle 13.2→16.0 s): right after a teleport the reclaim center can
      // be STALE (pose.landblockId freeze), so a big floor protects the OLD
      // ring while the arriving ring's bakes get reclaimed. The
      // ?reclaimGate center-freshness hold (landblock_lru.js, default ON)
      // addresses the stale window; re-A/B the floor against it.
      ringFloor: lbRingFloor,
      // Phase 6 collision-leak fix (2026-05-29): on evict, enqueue a wasm-side
      // purge of this LB's SpatialScene collision (cell/building AABBs +
      // physics triangles + portal graph) so a re-entry re-bake REPLACES
      // rather than appends. Fail-soft (`?.`) if the export is absent on a
      // stale wasm bundle.
      onEvictLandblock: (lbKey) => {
        const lb = lbKey >>> 0;
        try { wasmExports.enqueueClearLandblockCollision?.(lb); } catch (_) {}
        // Phase 6 re-entry fix (2026-06-30): the wasm purge above drops this
        // LB's collision and the LRU clears its own 3D bake-dedup, but the
        // index.html-side COLLISION/cell populate-dedup sets live in another
        // module and were add-only — so a revisit would SKIP re-baking
        // collision (walk-through walls + lost cell collision). Notify
        // index.html to clear them so the next entry re-populates.
        try { window.__onLandblockEvicted?.(lb); } catch (_) {}
      },
      // Resolve the player's current LB from the integrator-driven rig
      // position. `applyLocalPlayerPoseFromIntegrator` writes the rig
      // position each rAF tick; reading it here is one frame stale at
      // worst (acceptable for an eviction cadence). Falls back to the
      // initial centre LB pre-spawn.
      getCurrentLbId: () => {
        try {
          const fn = typeof window !== "undefined"
            ? window.getLocalPlayerGuid
            : null;
          if (typeof fn === "function") {
            const guid = fn();
            if (guid != null) {
              const inst = liveScene3d?.entityManager?.entityMap?.get(guid >>> 0);
              const p = inst?.root?.position;
              if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
                // The rig lives inside worldRoot in AC coords (setPose
                // writes root.position = AC x/y/z verbatim); the -π/2
                // worldRoot rotation is a parent transform, not baked into
                // these local coords. So AC north is p.y directly.
                const acX = p.x;
                const acY = p.y;
                const lbX = Math.floor(acX / 192) & 0xff;
                const lbY = Math.floor(acY / 192) & 0xff;
                return lbKeyFromXY(lbX, lbY);
              }
            }
          }
        } catch (_) {}
        return scene3dForBuilders.playerLbKey ?? scene3dForBuilders.initialCentreLbKey ?? null;
      },
      debug: lbLruDebug,
    });
    liveScene3d.landblockLru = landblockLru;
    scene3dForBuilders.landblockLru = landblockLru;
    if (typeof window !== "undefined") {
      window.__landblockLru = landblockLru;
      // 2026-08-03 residency #11 (?sealedPark) — sealed round-trip warm-return
      // probe. Sibling of `window.__fixedGridPark`: a live session reads it
      // before/after a meeting-hall or Town Network hop to see the reserve
      // work. Expected shape entering a sealed hub: `pinned` climbs to the
      // return core (≤48 LBs / ≤ budgetBytes) and `pinHolds` climbs every
      // pressure tick (the retention proof — those are pool-dispose passes the
      // reserve blocked). On the way out: `warmUnparked` counts the re-adopts
      // (each one a re-attach, no decode/bake) and `pinned` falls back to 0.
      // `releasedAway` > 0 means the player teleported out of the area while
      // inside (reserve released, ordinary pressure owns it); `fallbackPurged`
      // > 0 means something disposed a pinned slot anyway. Same object as
      // `__landblockLru.getStats().sealedPark`.
      window.__sealedPark = () => landblockLru.sealedParkStats();
    }
    // S15b ?fixedGrid (docs/PLAN-fixed-slot-grid-residency-2026-07-11.md §2,
    // §5.3): construct the player-centered TERRAIN slot grid ONLY when the flag
    // is on — flag-off leaves `_fixedGrid` undefined so loadTerrainRing's
    // `FIXED_GRID_ENABLED && this._fixedGrid` guard short-circuits with zero new
    // work (the ship gate). The grid drives WHAT terrain is resident; the
    // injected deps keep the HOW on the existing guarded path:
    //   - fetchEdge → `_runTerrainRingBatch` on the new centre (the SAME batched
    //     call the flag-off facade makes; its already-baked pre-filter narrows
    //     the wasm fetch to exactly the incoming edge).
    //   - releaseEdge → S15c (docs/PLAN §5.4): the exact vacated set flows through
    //     this seam into the EdgeParkScheduler, which — after a hysteresis dwell
    //     (anti zig-zag-storm; the LRU's positional eviction no longer needs to
    //     reclaim the trailing edge) — issues `landblockLru.park(key)`. park()
    //     detaches the WHOLE LB (terrain + buildings + statics + outdoor scenery
    //     [animated_scenery nodes are staticsGroup children tagged by
    //     userData.landblockId] + EnvCells), kept re-adoptable behind the S15a
    //     30 s UseTime floor (a walk-back within the floor = pointer re-adopt,
    //     zero decode). Teleport does NOT fire releaseEdge (grid) and the facade
    //     reset()s the scheduler, so the whole-grid-invalidate stays owned by the
    //     LRU's evict-on-teleport reclaim (constraint #3). `?fixedGridPark=off`
    //     restores the S15b no-op release (LRU positional eviction owns the edge).
    // ST7 (`?slotGrid`, T20 — SPEC §1.4 / pass 6): armed only when BOTH
    // flags are authored (?slotGrid=on requires ?packSource=on, D-12.4 —
    // the grid's producer reads go through CompositeSource). Read here,
    // ahead of the fixed-grid construction, because the S15c EdgeParkScheduler
    // must NOT be constructed on the grid arm: the slot grid owns the
    // vacated-edge park at the full 11×11 ring, and the radius-1 terrain
    // grid's own park (trailing edge ~2 LBs behind the player) would fight
    // it — parking LBs the slot grid still holds LIVE. The fixed grid's
    // terrain FETCH role is kept (proven, idempotent; subsumed at ST10).
    const __slotGridArmed = (() => {
      try {
        // pipeline_flags.js decides (shared default + cascade + ring veto);
        // only a contradictory `?slotGrid=on` without packSource is reported.
        if (pipelinePrereqConflicts("slotGrid").length > 0) {
          console.error(
            "[slotGrid] ?slotGrid=on requires ?packSource (SPEC D-12.4) — grid DISARMED, legacy residency in charge"
          );
          return false;
        }
        const armed = pipelineStageEnabled("slotGrid");
        if (!armed && pipelineFlagIsOn(new URLSearchParams(window.location?.search || "").get("slotGrid"))) {
          // The only remaining cut is the ring veto (pipeline_flags.js PIPELINE_VETO).
          console.warn(
            "[slotGrid] ?slotGrid=on ignored: the grid's fixed R=5 ring does not match this page's ?pvsRingRadius / ?agentic — legacy residency in charge"
          );
        }
        return armed;
      } catch (_) {
        return false;
      }
    })();
    if (FIXED_GRID_ENABLED) {
      const gridNow = () => {
        try {
          if (typeof performance !== "undefined" && performance.now) return performance.now();
        } catch (_) {}
        return Date.now();
      };
      let edgeParkScheduler = null;
      if (FIXED_GRID_PARK_ENABLED && !__slotGridArmed) {
        edgeParkScheduler = new EdgeParkScheduler({
          // park() returns true only when the key was in `entries` (resident);
          // false (already parked / evicted) is counted, not an error.
          park: (lbKey) => liveScene3d.landblockLru?.park?.(lbKey) === true,
          hysteresisMs: FIXED_GRID_PARK_HYSTERESIS_MS,
          now: gridNow,
        });
        liveScene3d._edgeParkScheduler = edgeParkScheduler;
        scene3dForBuilders._edgeParkScheduler = edgeParkScheduler;
        if (typeof window !== "undefined") {
          window.__fixedGridPark = edgeParkScheduler;
        }
      }
      liveScene3d._fixedGrid = new FixedSlotGrid({
        radius: FIXED_GRID_TERRAIN_RADIUS,
        lbKeyFromXY,
        fetchEdge: (_edgeKeys, cx, cy) => liveScene3d._runTerrainRingBatch(cx, cy),
        // The seam: the vacated set schedules a hysteresis-gated whole-LB park.
        // No-op (S15b behavior) when the park sub-escape is off.
        releaseEdge: (vacatedKeys) => { if (edgeParkScheduler) edgeParkScheduler.onVacated(vacatedKeys); },
        // Merge the scheduler counters into __fixedGrid.getStats() so the
        // wave-2D probe reads ONE object (parksIssued / parkSkippedInEntriesMiss
        // / pending / reAdoptCancels). Null when park is off.
        parkStatsProvider: edgeParkScheduler ? () => edgeParkScheduler.getStats() : null,
        now: gridNow, // diag-grace clock
      });
      scene3dForBuilders._fixedGrid = liveScene3d._fixedGrid;
      if (typeof window !== "undefined") {
        window.__fixedGrid = liveScene3d._fixedGrid;
      }
    }
    // ST7 (`?slotGrid`, T20 — SPEC §1.4 / pass 6): construct the slot grid
    // as the residency AUTHORITY. Dynamic imports keep the OFF arm free of
    // even the module loads (the index.html ?packSource discipline). While
    // armed: the legacy LRU runs ASSERT-ONLY (gridLruDivergence — GATE-GRID),
    // the tickPvsLoadExpansion outdoor ring goes event-driven
    // (_slotGridDrivesRing), grid slot events drive the same per-LB feeds
    // through CompositeSource reads, packs pin/unpin in the wasm PackStore,
    // and the pressure ladder replaces the deleted geometry-count governor.
    // Fail-soft at every seam: an arming error logs and leaves legacy
    // residency in charge.
    // ST9 (`?drawPools`, T22 + T22-PRODUCER) — arm the pooled world BEFORE the
    // slot grid, so the grid's event hooks find a live registry on their first
    // fire. `initPoolWorld` checks the full F-11.3 chain itself (slotGrid +
    // packSource + geomBundles + texCompressedOnly) and returns null with every
    // unmet flag NAMED; with it null every producer's `poolWorldActive()` gate
    // reads false and the legacy stack is untouched.
    try {
      initPoolWorld({
        THREE,
        group: liveScene3d.staticsGroup,
        csmState: liveScene3d.csmState ?? csmState,
      });
      // 2026-10-25: object_radius.js hides/shows a landblock's objects; pooled
      // members follow through the registry's sticky per-landblock hide.
      liveScene3d._poolHideLb = (lb) => { const r = getPoolRegistry(); return r ? r.hideLb(lb) : 0; };
      liveScene3d._poolShowLb = (lb) => { const r = getPoolRegistry(); return r ? r.showLb(lb) : 0; };
      liveScene3d._unparkPoolEnvCellsForLb = (lbKey) => reofferParkedCellsIfReleased(liveScene3d, lbKey);
      liveScene3d._evictPoolEnvCellsForLb = (lbKey) => releasePooledCellsForLb(lbKey);
      // ENVCELL-POOL-SWAP: interiors pool into the CELLS group on
      // RENDER_LAYER_INDOOR, never the layer-0 statics group — atmosphere_
      // pipeline renders layer 0, CLEARS DEPTH, then renders layer 1, and an
      // envcell pool drawn before that clear loses the isolation the split
      // exists for (the cottage-floor z-fight / see-through pair). three layer
      // masks are per-OBJECT, so the registry stamps the pool mesh itself.
      armEnvCellPoolGroups({
        staticsGroup: liveScene3d.staticsGroup,
        cellsGroup: liveScene3d.cellsGroup,
        // RENDER_LAYER_INDOOR = 1 (declared in preInit3D's scope, not this
        // one) — the same constant cellsGroup and every cell container use.
        indoorLayer: 1,
      });
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error("[drawPools] arming threw; legacy producers stay in charge:", e);
    }
    if (typeof window !== "undefined") {
      try {
        window.__diag = window.__diag || {};
        // The producer census SUPERSEDES the bare registry census installed by
        // initDrawPools: same name, strictly more rows (class pages, refusals,
        // producer counters, the stream controller) — plus the envcell
        // producer's own ledger, which lives in its own module.
        window.__diag.pools = () => {
          const c = poolWorldCensus();
          if (c && c.enabled) {
            try { c.envcells = envCellPoolCensus(); } catch (_) { /* fail-soft */ }
          }
          return c;
        };
      } catch (_) { /* fail-soft */ }
    }
    if (__slotGridArmed) {
      (async () => {
        try {
          const [rg, pf] = await Promise.all([
            import("./residency_grid.js"),
            import("./pack_fetch_controller.js"),
          ]);
          rlogSetGridModule(rg); // ?residencyLog: tile states (no-op when the log is off)
          const now = () => {
            try {
              if (typeof performance !== "undefined" && performance.now) return performance.now();
            } catch (_) {}
            return Date.now();
          };
          const ctl = pf.getPackFetchController();
          const packsArmed = !!(ctl && ctl.armed && ctl.index);
          const tileKeyStr = (tile) => `${(tile >> 8) & 0xff},${tile & 0xff}`;
          // Every pack ordinal a tile slot pins: its tile pack, its LBs'
          // interior packs, and its supergrid's META/ENV/PVW regionals —
          // the PVW pin rule (D-06.5.1) falls out of per-slot refcounts:
          // the regional PVW pack stays pinned while ANY slot of its
          // region is FETCHING/STAGED/LIVE/PARKED.
          const tilePackOrds = (tile) => {
            const idx = ctl.index;
            const tx = (tile >> 8) & 0xff;
            const ty = tile & 0xff;
            const ords = [];
            const tOrd = pf.tilePackOrd(idx, tx, ty);
            if (tOrd >= 0) ords.push(tOrd);
            for (const [ilb, iord] of idx.interiors) {
              if ((((ilb >> 8) & 0xff) >> 1) === tx && ((ilb & 0xff) >> 1) === ty) ords.push(iord);
            }
            const sg = ((tx * 2) >> 5) * 8 + ((ty * 2) >> 5);
            for (const s of idx.shared) {
              if (
                s.ord === sg &&
                (s.kind === pf.SHARED_KIND.META_REGIONAL ||
                  s.kind === pf.SHARED_KIND.ENV_REGIONAL ||
                  s.kind === pf.SHARED_KIND.PVW_REGIONAL)
              ) {
                ords.push(s.packOrd);
              }
            }
            return ords;
          };
          // T22-PRODUCER: the grid's event hooks, wired. `onSlotState` is the
          // ONE choke point every S2 transition passes through, so the pool
          // half of residency (park / pointer re-adopt / release) is complete
          // by construction rather than by enumerating call sites; `onTeleport`
          // drains the vacated set; `onSeed`/`onShift` record the F-11.19 bake
          // dispatch items. All four are no-ops unless the pooled world armed.
          const grid = new rg.SlotGrid({
            now,
            onSlotState: (ev) => poolOnSlotState(ev),
            onTeleport: (ev) => poolOnTeleport(ev),
            onSeed: (ev) => poolOnAdmit(ev.tiles, grid.playerTile),
            onShift: (ev) => poolOnAdmit(ev.admitted, grid.playerTile),
          });
          const packs = packsArmed
            ? {
                fetchTile: (tile) => {
                  const ords = tilePackOrds(tile);
                  if (ords.length === 0) return Promise.resolve(null); // empty tile — stages bare
                  const lane = grid.playerTile === tile ? "U" : "R";
                  return Promise.all(
                    ords.map((o) => ctl.needPack(o, { lane, tileKey: tileKeyStr(tile) }))
                  );
                },
                tileHashes: (tile) => tilePackOrds(tile).map((o) => ctl.index.packs[o].hash),
                isQuarantined: (tile) => {
                  try {
                    return ctl.diag.quarantined.includes(tileKeyStr(tile));
                  } catch (_) {
                    return false;
                  }
                },
                pin: (h) => {
                  try { wasmExports.pack_source_pin?.(h); } catch (_) {}
                },
                unpin: (h) => {
                  try { wasmExports.pack_source_unpin?.(h, now()); } catch (_) {}
                },
              }
            : null; // legacy-lane fetch arm (no world_index): grid still owns residency
          // The player's landblock as the grid last saw it (sgCtl.tick sets it
          // before every update), for the object gate below. Under
          // ?flightResidency this is the flight-biased residency centre.
          let gridPlayerLbKey = null;
          let gridFrozenLbKey = null; // ?flightView: the grid's centre while frozen high up (altitude_policy.js)
          const flightResidencyOn = flightResidencyEnabled();
          const feeds = {
            fireLb: (lbX, lbY) => {
              // The tickPvsLoadExpansion fireOne population, event-driven
              // (idempotent per domain via baked-Sets + the stream guard).
              // 2026-10-25: objects obey ?objRadius exactly as cells.js fireOne
              // does — terrain fills the whole window, buildings out to
              // bldRadiusSetting (d<=5), statics within objRadiusSetting (d<=4).
              const lbKey = (((lbX & 0xff) << 24) | ((lbY & 0xff) << 16)) >>> 0;
              const objOk = gridPlayerLbKey == null || objectBakeAllowed([gridPlayerLbKey], lbKey);
              const bldOk = gridPlayerLbKey == null || buildingBakeAllowed([gridPlayerLbKey], lbKey);
              try { liveScene3d.loadTerrainForLandblock(lbX, lbY); } catch (_) {}
              if (bldOk) {
                try { liveScene3d.loadBuildingsForLandblock(lbX, lbY); } catch (_) {}
              }
              if (objOk) {
                try { liveScene3d.loadStaticsForLandblock(lbX, lbY); } catch (_) {}
              }
            },
            fireFastLb: (lbX, lbY) => {
              const lbKey = (((lbX & 0xff) << 24) | ((lbY & 0xff) << 16)) >>> 0;
              const bldOk = gridPlayerLbKey == null || buildingBakeAllowed([gridPlayerLbKey], lbKey);
              try { liveScene3d.loadTerrainForLandblock(lbX, lbY); } catch (_) {}
              if (bldOk) {
                try { liveScene3d.loadBuildingsForLandblock(lbX, lbY); } catch (_) {}
              }
            },
            fireStaticsLb: (lbX, lbY) => {
              const lbKey = (((lbX & 0xff) << 24) | ((lbY & 0xff) << 16)) >>> 0;
              const objOk = gridPlayerLbKey == null || objectBakeAllowed([gridPlayerLbKey], lbKey);
              if (objOk) {
                try { liveScene3d.loadStaticsForLandblock(lbX, lbY); } catch (_) {}
              }
            },
          };
          // ?objRefire (2026-11-01, DEFAULT ON after the 1070 A/B, `=off` escapes; scene3d/object_refire.js). The grid
          // re-fires a LIVE tile's objects only on a crossing (refireWindowFeeds)
          // and the 250 ms retry covers STAGED tiles alone, so a statics bake the
          // stream guard's skip-cap dropped waited for the next crossing (tens of
          // seconds on foot; at flight speed the window ahead stayed bare). ON:
          // every 250 ms, after the staged refire, re-fire the object window's
          // unbaked statics/buildings, ahead-of-travel first. Same guard and cap.
          // Loaded only when asked for (not in the static boot graph, so the
          // modulepreload block is unchanged); grammar = object_refire.js.
          let orf = null;
          try {
            const v = (new URLSearchParams(window.location.search).get("objRefire") || "").trim().toLowerCase();
            if (!(v === "off" || v === "0" || v === "false" || v === "no")) orf = await import("./object_refire.js");
          } catch (_) {
            orf = null;
          }
          const objRefire = orf && orf.objRefireEnabled()
            ? orf.createObjectRefire({
                fireLb: (x, y) => feeds.fireLb(x, y),
                needs: (lbKey) => {
                  try { if (landblockLru.isParked(lbKey)) return false; } catch (_) {}
                  const objOk = gridPlayerLbKey == null || objectBakeAllowed([gridPlayerLbKey], lbKey);
                  const bldOk = gridPlayerLbKey == null || buildingBakeAllowed([gridPlayerLbKey], lbKey);
                  const s = liveScene3d.staticsBakedLbs;
                  const b = liveScene3d.buildingsBakedLbs;
                  const needS = objOk && !(s instanceof Set && s.has(lbKey));
                  const needB = bldOk && !(b instanceof Set && b.has(lbKey));
                  return needS || needB;
                },
                radius: () => Math.max(objRadiusSetting(), bldRadiusSetting()),
                fallbackRadius: rg.R_LB,
                liveStates: new Set([rg.SLOT_STATE.LIVE, rg.SLOT_STATE.STAGED]),
                tileLbKeys: rg.tileLbKeys,
              })
            : null;
          if (typeof window !== "undefined") {
            window.__objRefire = () => (objRefire ? { enabled: true, ...objRefire.stats } : { enabled: false });
          }
          const lruDeps = {
            parkLb: (lb) => landblockLru.park(lb) === true,
            unparkLb: (lb) => landblockLru.unpark(lb) === true,
            disposeLb: (lb) => {
              if (landblockLru.isParked(lb)) return landblockLru.disposeParked(lb) === true;
              const key = (lb & 0xffff_0000) >>> 0;
              if (landblockLru.entries.has(key)) return landblockLru.evict(lb) === true;
              return false;
            },
            isParkedLb: (lb) => landblockLru.isParked(lb),
            lbBytes: (lb) => landblockLru.parkPool.get((lb & 0xffff_0000) >>> 0)?.bytes || 0,
          };
          const adapter = new rg.GridResidencyAdapter({
            grid,
            feeds,
            lru: lruDeps,
            packs,
            evictLbCaches: (lb) => {
              try { wasmExports.hb_evict_lb_world_caches?.(lb >>> 0); } catch (_) {}
            },
            bakedPredicate: (tile) => {
              const t = liveScene3d.terrainBakedLbs;
              if (!(t instanceof Set)) return false;
              return rg.tileLbKeys(tile).every((lb) => t.has(lb));
            },
            now,
          });
          // Session pins (D-06.5.1): CORE + the three commons packs.
          // bootCommons may still be in flight, so pins retry in the 1 Hz
          // slice until each sticks.
          const sessionPins = [];
          if (packsArmed) {
            for (const s of ctl.index.shared) {
              if (
                s.ord === 0 &&
                (s.kind === pf.SHARED_KIND.CORE ||
                  s.kind === pf.SHARED_KIND.META_COMMONS ||
                  s.kind === pf.SHARED_KIND.ENV_COMMONS ||
                  s.kind === pf.SHARED_KIND.PVW_COMMONS)
              ) {
                sessionPins.push({ hash: ctl.index.packs[s.packOrd].hash, done: false });
              }
            }
          }
          // Ladder sample inputs: JS heap + the SUMMED wasm instances
          // (main sync; bake/net workers via their census relays, cached —
          // F-11.12's every-existing-instance rule).
          const wasmCensus = { main: 0, worker: 0, net: 0, lastMs: -Infinity };
          const wasmPressure = { main: 0, worker: 0, net: 0 };
          const recordWasm = (instance, json) => rg.recordWasmUsage(wasmCensus, wasmPressure, instance, json);
          const wasmPressureBytes = () => wasmPressure.main + wasmPressure.worker + wasmPressure.net;
          const refreshWasmCensus = () => {
            try { recordWasm("main", wasmExports.hb_mem_census()); } catch (_) {}
            try {
              const client = getBakeWorkerClient();
              if (client?.active) {
                client.wasmMemCensus().then((s) => recordWasm("worker", s)).catch(() => {});
              }
            } catch (_) {}
            import("./net_worker_client.js").then((nwc) => {
              nwc.netWorkerMemCensus?.(1500).then((s) => recordWasm("net", s)).catch(() => {});
            }).catch(() => {});
          };
          // Context-loss feeds the ladder trigger (S4.3).
          try {
            const cv = liveScene3d.renderer?.domElement;
            cv?.addEventListener("webglcontextlost", () => { liveScene3d._slotGridContextLoss = true; });
            cv?.addEventListener("webglcontextrestored", () => { liveScene3d._slotGridContextLoss = false; });
          } catch (_) {}
          const ladder = new rg.PressureLadder({
            now,
            sample: () => ({
              heapBytes: (typeof performance !== "undefined" && performance.memory?.usedJSHeapSize) || 0,
              wasmBytes: wasmPressureBytes(),
              contextLoss: liveScene3d._slotGridContextLoss === true,
            }),
            onRung: (rung, engaged) => {
              if (rung === 1) {
                // R1 texture-demote SEAM: the demote-to-preview primitive
                // lands at ST5 (T15); engagement is counted either way and
                // the hook fires once a producer installs it.
                if (engaged) { try { liveScene3d._texDemoteToPreview?.(); } catch (_) {} }
              } else if (rung === 2) {
                adapter.parkBudgetScale = engaged ? 0.5 : 1; // R2: park budget halves
              } else if (rung === 3) {
                try {
                  wasmExports.pack_source_set_budgets?.(
                    engaged ? 48 * 1048576 : 96 * 1048576,
                    engaged ? 16 * 1048576 : 32 * 1048576
                  );
                } catch (_) {}
              } else if (rung === 4) {
                // R4: floors LOWER to 5 s (never 0 — Rust clamps too),
                // and the frame scheduler enters EMERGENCY.
                adapter.parkFloorMs = engaged ? rg.PARK_FLOOR_EMERGENCY_MS : rg.PARK_FLOOR_MS;
                try {
                  wasmExports.pack_source_set_floor_ms?.(
                    engaged ? rg.PARK_FLOOR_EMERGENCY_MS : rg.PARK_FLOOR_MS
                  );
                } catch (_) {}
                try { getFrameWorkScheduler().setEmergency(engaged); } catch (_) {}
              }
            },
          });
          // The legacy LRU flips to ASSERT-ONLY: victims diffed against the
          // grid's window claim, acted on never (SPEC §1.4).
          landblockLru.setGridAssertProvider((lbKey) => {
            const tile = rg.tileOfLb((lbKey >>> 24) & 0xff, (lbKey >>> 16) & 0xff);
            if (!grid.windowTiles.has(tile)) return false;
            const st = grid.stateOf(tile);
            return st === "LIVE" || st === "STAGED" || st === "FETCHING";
          });
          // The PVS sweep's outdoor ring goes event-driven (cells.js seam).
          liveScene3d._slotGridDrivesRing = true;
          scene3dForBuilders._slotGridDrivesRing = true;
          const sgCtl = {
            grid,
            adapter,
            ladder,
            _lastSliceMs: -Infinity,
            _lastRefireMs: -Infinity,
            _warned: false,
            tick(currentLbKey, sealedKeepLbKey) {
              try {
                if (sealedKeepLbKey) {
                  // Sealed: freeze + amortized park drain + pinned return
                  // core (D-06.10). update() is not called while frozen.
                  adapter.sealedEnter(sealedKeepLbKey >>> 0);
                  adapter.tickSealedDrain();
                  ladder.tick();
                  return;
                }
                if (adapter.sealed) {
                  adapter.sealedExit();
                  grid.anchor = null; // re-seed at the exit position
                }
                if (currentLbKey != null) {
                  const plbx = (currentLbKey >>> 24) & 0xff;
                  const plby = (currentLbKey >>> 16) & 0xff;
                  const playerLbOnly = ((plbx << 24) | (plby << 16)) >>> 0;
                  // ?flightResidency (flight experience Phase 1): while flying, the grid AND the object
                  // window centre lead the aircraft along its velocity (residency.js residencyCentreLbKey);
                  // the rig's own landblock stays the player landblock for everything else.
                  let lbOnly = flightResidencyOn ? residencyCentreLbKey(playerLbOnly) : playerLbOnly;
                  // ?flightView: high above the ground the grid stays where it is (altitude_policy.js
                  // altitudeGridFreeze — the world tier draws the ground below; no tile re-bakes at 5 km)
                  if (FLIGHT_VIEW_ON && altitudeGridFreeze()) {
                    if (gridFrozenLbKey == null) gridFrozenLbKey = gridPlayerLbKey ?? lbOnly;
                    lbOnly = gridFrozenLbKey;
                  } else gridFrozenLbKey = null;
                  const lbx = (lbOnly >>> 24) & 0xff;
                  const lby = (lbOnly >>> 16) & 0xff;
                  const crossed = gridPlayerLbKey !== null && gridPlayerLbKey !== lbOnly;
                  gridPlayerLbKey = lbOnly;
                  if (objRefire) objRefire.notePlayer(playerLbOnly, now());
                  const res = grid.update(lbx, lby);
                  adapter.onUpdate(res);
                  // A crossing moves the ?objRadius window even when no tile
                  // shifts (the feeds gate objects by distance).
                  if (crossed) adapter.refireWindowFeeds();
                  if ((res.moved || crossed) && packsArmed) {
                    // Keep the controller's ring/lookahead in lockstep with
                    // grid crossings (idempotent; the index.html 2 s pose
                    // poll remains the fallback driver until ST10).
                    try { ctl.notePlayerLandblock(lbOnly >>> 0); } catch (_) {}
                  }
                }
                adapter.tickTeleportDrain();
                adapter.tickPromotions();
                adapter.tickPressure(ladder.rung >= 4);
                ladder.tick();
                const t = now();
                // T20 live-arm fix (2026-08-09): the stream-bake guard is a
                // skip-cap semaphore, not a queue — a seed/teleport admit
                // burst admits ~6 LB bakes and DROPS the rest, stranding
                // slots in STAGED (35/36 on the first live arm). Re-fire
                // feeds for STAGED tiles at 250 ms, nearest-first, through
                // the same guard (idempotent; see refireStagedFeeds).
                if (t - this._lastRefireMs >= 250) {
                  this._lastRefireMs = t;
                  adapter.refireStagedFeeds();
                }
                // ?objRefire: self-throttled to 250 ms; after the staged refire
                // so terrain for STAGED tiles keeps first claim on free slots.
                if (objRefire) objRefire.tick(grid, gridPlayerLbKey, t);
                if (t - this._lastSliceMs >= 1000) {
                  this._lastSliceMs = t;
                  for (const p of sessionPins) {
                    if (!p.done) {
                      try { p.done = wasmExports.pack_source_pin?.(p.hash) === true; } catch (_) {}
                    }
                  }
                  try { wasmExports.pack_source_enforce?.(t); } catch (_) {}
                  // T20 live-arm fix (2026-08-09): the retry actor for
                  // transiently-failed in-window tiles (FETCHING→EMPTY is
                  // the designed transient path; without this, "a later
                  // admit retries" never happens for a tile already in
                  // window — 24/36 slots stranded EMPTY on the first arm).
                  adapter.readmitEmptyTiles();
                  adapter.auditPins();
                  grid.audit();
                  refreshWasmCensus();
                  // ST9 (D-07.9): the class set CLOSES at boot. "Boot" is the
                  // boot ring having SETTLED — no tile still FETCHING or
                  // STAGED and at least one LIVE — which is the same condition
                  // the prewarm's own precondition names. Warm the closed class
                  // population once, then seal: every class minted after this
                  // is a class-key bug and `classesCreatedPostBoot` counts it.
                  if (poolWorldActive() && !this._poolSealed) {
                    const gc = grid.counts();
                    const reg = getPoolRegistry();
                    if (gc.fetching === 0 && gc.staged === 0 && gc.live > 0 && reg && reg.pools.size > 0) {
                      this._poolSealed = true;
                      try {
                        const pw = initPoolPrewarm({
                          renderer: liveScene3d.renderer,
                          camera: liveScene3d.camera,
                          cascades: () => (liveScene3d.csm?.cascades | 0) || undefined,
                        });
                        Promise.resolve(pw.run(prewarmWorkList(reg)))
                          .then(() => { try { reg.sealClassSet(); } catch (_) {} })
                          .catch(() => { try { reg.sealClassSet(); } catch (_) {} });
                      } catch (_) {
                        try { reg.sealClassSet(); } catch (__) { /* fail-soft */ }
                      }
                    }
                  }
                }
              } catch (e) {
                if (!this._warned) {
                  this._warned = true;
                  // eslint-disable-next-line no-console
                  console.warn("[slotGrid] tick threw:", e);
                }
              }
            },
          };
          liveScene3d._slotGridCtl = sgCtl;
          scene3dForBuilders._slotGridCtl = sgCtl;
          // `__diag.residency()` — the pass-6 D-06.9.4 aggregate (successor
          // of __landblockLru.getStats; landed current at ST7).
          if (typeof window !== "undefined") {
            if (!window.__diag) window.__diag = {};
            window.__diag.residency = () => {
              const g = grid.getStats();
              const a = adapter.getStats();
              const l = ladder.getStats();
              const counts = grid.counts();
              const lru = landblockLru.getStats();
              let packSourceStats = null;
              try { packSourceStats = JSON.parse(wasmExports.pack_source_stats?.() || "null"); } catch (_) {}
              return {
                grid: {
                  W: g.W,
                  anchor: g.anchor,
                  slots: {
                    live: counts.live,
                    parked: counts.parked,
                    fetching: counts.fetching,
                    staged: counts.staged,
                    quarantined: counts.quarantined,
                  },
                  shifts: g.shifts,
                  teleports: g.teleports,
                  shiftMismatches: g.shiftMismatches,
                  slotDesyncs: g.slotDesyncs,
                },
                park: {
                  tiles: a.parkPoolTiles,
                  bytes: a.parkPoolBytes,
                  usedBytes: a.parkPoolBytes,
                  floorMs: a.parkFloorMs,
                  deferredCount: a.parkDeferredCount,
                  deferredBytes: a.parkDeferredBytes,
                  reAdoptCancels: a.park?.reAdoptCancels ?? 0,
                },
                ladder: {
                  rung: l.rung,
                  r4Engagements: l.r4Engagements,
                  floorLowerings: l.floorLowerings,
                },
                wasm: {
                  perInstance: { ...wasmCensus },
                  summedBytes: wasmCensus.main + wasmCensus.worker + wasmCensus.net,
                  pressureBytes: wasmPressureBytes(),
                  pressurePerInstance: { ...wasmPressure },
                  instancesSummed:
                    1 + (wasmCensus.worker > 0 ? 1 : 0) + (wasmCensus.net > 0 ? 1 : 0),
                },
                tex: null, // __texStats lands at ST5 (T15)
                heap: {
                  usedJSHeapSize:
                    (typeof performance !== "undefined" && performance.memory?.usedJSHeapSize) || 0,
                },
                pinLeaks: a.pinLeaks,
                leaseBytesPeak: 0, // worker leases deferred to T13+ (see T20 report D1)
                gridLruDivergence: lru.gridLruDivergence,
                packSource: packSourceStats,
                adapter: a,
              };
            };
          }
          console.log(
            `[slotGrid] ARMED (W=6, 36 slots) — packs ${packsArmed ? "armed" : "legacy-lane"}; ` +
              "legacy LRU assert-only; PVS ring event-driven"
          );
        } catch (e) {
          // eslint-disable-next-line no-console
          console.error("[slotGrid] arming failed (non-fatal — legacy residency):", e);
        }
      })();
    }
    // Bulk-track the initial ring (terrain ring 13×13 + buildings/statics
    // ring 5×5 already baked above). Walk terrainGroup.children once to
    // collect per-LB disposables (ShaderMaterial + BufferGeometry +
    // vertexTypesTexture). Buildings/statics LBs ride along — their
    // children's userData.landblockId is what the eviction walker reads;
    // a track() with no disposables registers the lbKey so LRU sizing
    // accounts for them.
    try {
      const seen = new Set();
      if (liveScene3d.terrainGroup?.children) {
        for (const c of liveScene3d.terrainGroup.children) {
          const ud = c.userData;
          if (ud?.lbX == null || ud?.lbY == null) continue;
          const key = lbKeyFromXY(ud.lbX, ud.lbY);
          if (seen.has(key)) continue;
          seen.add(key);
          const disposables = {
            geometries: c.geometry ? [c.geometry] : [],
            materials: (c.material && !c.material.userData?.__cacheOwned)
              ? [c.material]
              : [],
            // #23 — vertexTypesTexture + (optional) mergeDataTexture, both
            // per-LB DataTextures. `.filter(Boolean)` drops the null
            // mergeDataTexture when TexMerge is off.
            textures: [ud.vertexTypesTexture, ud.mergeDataTexture].filter(Boolean),
          };
          landblockLru.track(key, disposables);
        }
      }
      // Pick up buildings/statics LBs not already covered by terrain.
      const trackByLandblockUd = (children) => {
        if (!children) return;
        for (const c of children) {
          const lb = c.userData?.landblockId;
          if (lb == null) continue;
          const key = (lb & 0xffff_0000) >>> 0;
          if (seen.has(key)) continue;
          seen.add(key);
          landblockLru.track(key);
        }
      };
      trackByLandblockUd(liveScene3d.buildingsGroup?.children);
      trackByLandblockUd(liveScene3d.staticsGroup?.children);
      // C3 #7 — the cross-LB statics InstancedMesh / LOD nodes carry NO
      // `userData.landblockId` (they batch placements across the whole
      // ring), so `trackByLandblockUd` above skips them. Fan each node into
      // the LRU under EVERY lb-key it covers (`userData.coversLbKeys`) so
      // eviction refcounts it: the node's geometry is freed only when the
      // last covered LB evicts. track()'s instancedNodes append dedups, so
      // listing a node under multiple keys is safe. This must run even for
      // keys already in `seen` (a terrain-tracked LB may ALSO be covered by
      // an instanced node and needs the node registered for refcounting).
      const staticsInstancedNodes = staticsSummary?.instancedNodes;
      if (Array.isArray(staticsInstancedNodes)) {
        for (const node of staticsInstancedNodes) {
          const covers = node?.userData?.coversLbKeys;
          if (!(covers instanceof Set)) continue;
          for (const coveredKey of covers) {
            landblockLru.track(coveredKey, { instancedNodes: [node] });
          }
        }
      }
      // C3 #6 — the boot-time `attachSetupModelLights` (line ~1338) ran
      // BEFORE this LRU existed, so its lights couldn't be tracked then.
      // Fan its `lightsByLbKey` buckets in now so the initial ring's
      // SetupModel lights are spliced/disposed on eviction. (Per-LB
      // re-scans after streaming use `_rescanSetupLights`, which fans
      // its own summary.)
      const bootByKey = scene3dForBuilders.setupLightsSummary?.lightsByLbKey;
      if (bootByKey && typeof bootByKey.forEach === "function") {
        bootByKey.forEach((lights, lbKey) => {
          if (Array.isArray(lights) && lights.length > 0) {
            landblockLru.track(lbKey, { lights });
          }
        });
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[lbLru] initial-ring bulk-track failed:", e);
    }
    // eslint-disable-next-line no-console
    console.log(
      `[lbLru] LandblockLRU attached: maxResident=${lbCap}` +
      ` initialResident=${landblockLru.getStats().resident}` +
      (lbLruDebug ? " debug=on" : "")
    );
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[lbLru] LandblockLRU init failed:", e);
  }

  // Task C (ambient-sounds-chain, 2026-05-12) — SoundTableCache.
  // Sits alongside AudioManager and shares the same wasm-exports gate.
  // Tasks D/E/F will read this via liveScene3d.soundTableCache (or
  // scene3dForBuilders.soundTableCache for subsystems built earlier).
  let soundTableCache = null;
  if (audioConstructable && wasmExports && typeof wasmExports.fetchSoundTable === "function") {
    try {
      // audio-1 part 2: retail CreateSound analogue. OPT-IN `?wavePrefetch=on`
      // (null otherwise). Each newly cached table's waves are fetched as
      // bytes on the normal lane once the scene is ready, at most 2 at a
      // time and 8 MiB per session (scene3d/audio/wave_prefetch.js).
      const wavePrefetch = audioManager && typeof wasmExports.fetchWave === "function"
        ? createWavePrefetch({
          search: typeof window !== "undefined" ? window.location?.search : "",
          fetchWave: (did) => wasmExports.fetchWave(did),
        })
        : null;
      soundTableCache = new SoundTableCache({
        // audio-1: `urgent` is true only for a resolveSound (play-path) miss.
        // The spawn prewarm keeps the single-argument normal-lane call.
        fetchSoundTable: (did, urgent) => (urgent === true
          ? wasmExports.fetchSoundTable(did, true)
          : wasmExports.fetchSoundTable(did)),
        urgentPlayFetch: audioUrgentFetch,
        onInstall: wavePrefetch ? (_did, stb) => wavePrefetch.enqueueTable(stb) : null,
      });
      if (wavePrefetch && typeof window !== "undefined") window.__wavePrefetch = wavePrefetch;
      liveScene3d.soundTableCache = soundTableCache;
      scene3dForBuilders.soundTableCache = soundTableCache;
      // eslint-disable-next-line no-undef
      if (typeof window !== "undefined") {
        // Capture-script hook — mirrors `window.__playWave` /
        // `window.__fetchSoundTable`. Playwright captures inspect
        // cache state via `await window.__soundTableCache.get(did)`,
        // `window.__soundTableCache.stats()`, etc.
        window.__soundTableCache = soundTableCache;
        // F.D-fu1 (2026-05-20) — synthetic GameMessageSound (0xF750)
        // injection helper for validator probes. Mirrors the SAME
        // resolution chain as the live recv-loop arm in
        // index.html:6968-7137 (KIND_SOUND_TRIGGERED handler):
        //
        //   1. Look up `entityManager.entityMap.get(guid)`.
        //   2. Read `inst.soundTableDid`; bail soft if zero.
        //   3. `soundTableCache.resolveSound(stbDid, soundEnum)` →
        //      probability-weighted SoundEntry pick.
        //   4. Push event-log record with source="GameMessageSound"
        //      + source_meta `{server_object_guid, sound_enum,
        //      stb_did, scale, gain, synthetic_probe: true}`.
        //   5. `audioManager.play(waveDid, pos, { gain })`.
        //
        // Returns a Promise that resolves with one of:
        //   { ok: true, waveDid, gain }   — full chain landed
        //   { ok: false, reason: "..." }  — soft-skip case
        //
        // The `synthetic_probe: true` flag in source_meta lets the
        // F.D validator distinguish synth fires from real ACE
        // pushes during cross-source diffing.
        //
        // Usage from a validator:
        //   await window.__synthGameMessageSound(guid, 0x46, 1.0);
        //   await window.__synthGameMessageSound(guid, 0x51);  // scale=1
        window.__synthGameMessageSound = async (guid, soundEnum, scale) => {
          const safeScale = (typeof scale === "number" && scale > 0) ? +scale : 1.0;
          // Wave C / PR10 (2026-06-06): symmetric echo-suppress for the
          // synthetic-injection path so validator probes exercise the
          // same recent-fire ring check as the live kind=16 consumer.
          // No-op when audio_optimistic.js hasn't been imported yet.
          try {
            if (window.__audioOptimistic?.shouldSuppressEcho?.((soundEnum >>> 0), (guid >>> 0))) {
              return { ok: false, reason: "suppressed_by_optimistic_ring", guid: (guid >>> 0), soundEnum: (soundEnum >>> 0) };
            }
          } catch (_) {}
          const result = {
            ok: false,
            reason: null,
            guid: (guid >>> 0),
            soundEnum: (soundEnum >>> 0),
            scale: safeScale,
          };
          const live = window.liveScene3d;
          if (!live) {
            result.reason = "no_liveScene3d";
            return result;
          }
          const emgr = live.entityManager;
          const cache = live.soundTableCache;
          const audioMgr = live.audioManager;
          const pushRec = live._pushEventRecord;
          if (!emgr || !cache || !audioMgr) {
            result.reason = "subsystems_not_ready";
            return result;
          }
          const inst = emgr.entityMap?.get(guid >>> 0);
          if (!inst) {
            result.reason = "entity_not_in_registry";
            return result;
          }
          const stbDid = (inst.soundTableDid >>> 0);
          if (!stbDid) {
            result.reason = "entity_no_sound_table";
            return result;
          }
          let entry;
          try {
            entry = await cache.resolveSound(stbDid, soundEnum >>> 0);
          } catch (e) {
            result.reason = `resolveSound_threw:${String(e?.message ?? e)}`;
            return result;
          }
          if (!entry) {
            result.reason = "enum_not_in_sound_table";
            return result;
          }
          // P2 (2026-06-05) — PlayProbability gate. Retail
          // `GameMessageSound` playback (PlaySoundA path) rolls the
          // resolved row's `probability_` before emitting; the
          // AnimationHook (entities.js ~:7536) and PhysicsScript paths
          // already gate this way, but this 0xF750 path played
          // unconditionally. Mirror the same gate so a prob<1 SoundEntry
          // is suppressed at its true rate. No-op on the prob=1 tables
          // observed; matches retail on prob<1 tables. Use the cache rng
          // for test determinism, falling back to Math.random.
          // (audio-fidelity-deep AUDIO-EVIDENCE.md P2 / NEW-3-verify.md.)
          if (entry.probability != null && entry.probability < 1.0) {
            const r = (typeof cache?._rng === "function") ? cache._rng() : Math.random();
            if (r >= entry.probability) {
              result.reason = "probability_gate_suppressed";
              result.probability = +entry.probability;
              return result;
            }
          }
          const pos = inst.root?.position;
          if (!pos) {
            result.reason = "entity_no_position";
            return result;
          }
          const baseVol = entry.volume > 0 ? entry.volume : 1.0;
          const gain = baseVol * safeScale;
          if (typeof pushRec === "function") {
            pushRec({
              type: "sound",
              wave_did: (entry.waveDid >>> 0),
              parent_entity_guid: (guid >>> 0),
              world_pos: [+pos.x, +pos.y, +pos.z],
              t_wall_ms: typeof performance !== "undefined" ? performance.now() : 0,
              source: "GameMessageSound",
              source_meta: {
                server_object_guid: (guid >>> 0),
                sound_enum: (soundEnum >>> 0),
                stb_did: stbDid,
                scale: safeScale,
                gain,
                synthetic_probe: true,
              },
            });
          }
          // D4-NEW-1 (2026-06-05) — transform the AC-frame entity position
          // into the three.js listener frame before handing it to the
          // panner. `pos` is `inst.root.position` (LOCAL/AC coords); the
          // worldRoot -π/2 rotation never reaches the AudioContext, so
          // without this the HRTF bearing is permuted (north → overhead).
          // The event-log `world_pos` above stays AC-frame for cross-source
          // diffing; only the panner value is transformed so emitter and
          // listener share one frame (acclient.c:383163-383164). (audio-
          // fidelity-deep D4-NEW-1-verification.md, verdict PARTIAL/HIGH.)
          const [panX, panY, panZ] = acToThree(pos.x, pos.y, pos.z);
          try {
            await audioMgr.play(
              entry.waveDid >>> 0,
              { x: panX, y: panY, z: panZ },
              { gain }
            );
          } catch (e) {
            // Play failure is non-fatal — the record is in the log,
            // which is what the validator asserts on. AudioContext
            // gating can fail under headless without a user gesture
            // even with `--autoplay-policy=no-user-gesture-required`.
            result.playError = String(e?.message ?? e);
          }
          result.ok = true;
          result.waveDid = (entry.waveDid >>> 0);
          result.gain = gain;
          return result;
        };
      }
      // eslint-disable-next-line no-console
      console.log(
        "[H3/sound-cache] SoundTableCache attached; ready for Task D " +
          "ambient roller + Task E animation hooks"
      );
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[H3/sound-cache] SoundTableCache init failed:", e);
    }
  }

  // Task D (ambient-sounds-chain, 2026-05-12) — AmbientRuntime.
  // Drives per-tick Region-attached ambient sound playback. Needs:
  //
  //   - SoundTableCache (Task C) for resolving (stb_id, sType) → Wave.
  //   - AudioManager (H3-D) for playing the resolved Wave.
  //   - fetchRegion wasm export for the Region 0x13000000 → terrain
  //     → STB chain.
  //
  // The Region is fetched lazily on the first AmbientRuntime tick
  // (`getRegion` returns a Promise the runtime awaits once). Until
  // it resolves, ticks no-op via `skippedNoRegion`. Same fail-soft
  // pattern as SoundTableCache: if any of the prerequisites are
  // missing, the runtime simply isn't constructed and `tick(dt)` is
  // never called.
  let ambientRuntime = null;
  let _regionFetchPromise = null;
  if (
    audioManager &&
    soundTableCache &&
    wasmExports &&
    typeof wasmExports.fetchRegion === "function"
  ) {
    try {
      // Baked-events ambient source (2026-06-23). `?ambientBaked=off`
      // reverts to the live wasm Region chain (scenePick=0). Default
      // ON: the baked feed (`dist/events/*.events.jsonl`, from
      // `holtburger-event-bake/ambient.rs`) is scene_type-accurate
      // per vertex, whereas the live chain can't compute the
      // un-decompiled scene-selection hash. Fail-soft — a 404/parse
      // error caches empty (silence), never throws.
      const ambientBakedEnabled = (() => {
        try {
          if (typeof window === "undefined") return true;
          const v = new URLSearchParams(window.location.search).get(
            "ambientBaked"
          );
          if (v === "off") return false;
          if (v === "on") return true;
          return true; // default ON
        } catch (_) {
          return true;
        }
      })();
      const bakedAmbientSource = ambientBakedEnabled
        ? new BakedAmbientSource()
        : null;
      if (typeof window !== "undefined") {
        // eslint-disable-next-line no-undef
        window.__bakedAmbientSource = bakedAmbientSource;
      }
      ambientRuntime = new AmbientRuntime({
        soundTableCache,
        audioManager,
        // When the baked source is active it fully replaces the live
        // Region chain; when off, this stays null and the runtime walks
        // `getRegion`'s `ambientStbForTerrainCode` as before.
        getBakedAmbientTriggers: bakedAmbientSource
          ? (lbX, lbY) => bakedAmbientSource.getTriggersForLb(lbX, lbY)
          : undefined,
        getPlayerPos: () => {
          // Mirror the cameraSwitcher's resolver — prefer the
          // EntityManager local-player rig (kind=1 spawn lands it),
          // fall back to null pre-spawn.
          const p = entityManager.getLocalPlayerWorldPos?.();
          return p || null;
        },
        getRegion: () => {
          // Lazy fetch of Region 0x13000000. Cache the in-flight
          // Promise so subsequent ticks don't refire the fetch while
          // the first attempt is still pending.
          if (!_regionFetchPromise) {
            _regionFetchPromise = wasmExports
              .fetchRegion(0x13000000)
              .catch((e) => {
                // eslint-disable-next-line no-console
                console.warn(
                  "[task-d/ambient] fetchRegion(0x13000000) failed:",
                  e
                );
                // Reset so the runtime can retry on a future tick.
                _regionFetchPromise = null;
                return null;
              });
          }
          return _regionFetchPromise;
        },
        isCurrentCellIndoor: () => {
          // eslint-disable-next-line no-undef
          const handle =
            (typeof window !== "undefined" ? window.__sessionHandle : null) ??
            sessionHandle ??
            null;
          if (!handle || typeof handle.isCurrentCellIndoor !== "function") {
            return false;
          }
          try {
            return !!handle.isCurrentCellIndoor();
          } catch (_) {
            return false;
          }
        },
        // Phase 4 (2026-06-04) — sibling provider for the ENVCELL_FLAG_SEEN_OUTSIDE
        // bit (0x01, env_cell.rs:32). Retail feeds outdoor ambient into a cell
        // when (outdoor-cell OR seen_outside) — acclient.c:146721/146746. Mirrors
        // the isCurrentCellIndoor closure above: same handle lookup, typeof-guard,
        // try/catch → false on any miss. Reads the new wasm getter
        // handle.isCurrentCellSeenOutside() (js_name `isCurrentCellSeenOutside`).
        isCurrentCellSeenOutside: () => {
          // eslint-disable-next-line no-undef
          const handle =
            (typeof window !== "undefined" ? window.__sessionHandle : null) ??
            sessionHandle ??
            null;
          if (
            !handle ||
            typeof handle.isCurrentCellSeenOutside !== "function"
          ) {
            return false;
          }
          try {
            return !!handle.isCurrentCellSeenOutside();
          } catch (_) {
            return false;
          }
        },
        // Terrain-mesh source: walk the scene3d terrainGroup. Each
        // child Mesh has `userData.terrainCodes` (Uint8Array, 81
        // entries, column-major) — see terrain.js for the stash and
        // adapter.js::buildVertexTypesDataTexture for the layout.
        getTerrainMeshes: () => terrainGroup.children,
        // Phase F.C — runtime event log probe. The runtime appends one
        // record per `audioManager.play` it fires (continuous + prob);
        // the F.D validator diffs against the F.B-baked manifest. The
        // helper is the same `pushEventRecord` closure shared by every
        // source — a no-op when `?eventLog=on` is absent.
        pushEventRecord,
      });
      liveScene3d.ambientRuntime = ambientRuntime;
      scene3dForBuilders.ambientRuntime = ambientRuntime;
      // eslint-disable-next-line no-undef
      if (typeof window !== "undefined") {
        window.__ambientRuntime = ambientRuntime;
      }
      // eslint-disable-next-line no-console
      console.log(
        bakedAmbientSource
          ? "[task-d/ambient] AmbientRuntime attached; source=BAKED " +
              "(dist/events/*.events.jsonl, per-LB lazy fetch). " +
              "?ambientBaked=off → live Region chain."
          : "[task-d/ambient] AmbientRuntime attached; source=LIVE " +
              "(Region 0x13000000, fetched lazily on first tick)."
      );
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[task-d/ambient] AmbientRuntime init failed:", e);
    }
  } else if (audioManager && soundTableCache && wasmExports) {
    // eslint-disable-next-line no-console
    console.log(
      "[task-d/ambient] fetchRegion wasm export missing — " +
        "skipping AmbientRuntime construction"
    );
  }

  // Sky-K.6 cleanup (2026-05-18): the Sky-E/Sky-D resolveSkyAssets +
  // populateCelestialBodies bridge that fetched the 7 retail SkyObject
  // GfxObj/SetupModel meshes (sun, moon, cloud bands, stars, etc.) and
  // populated them under skyDome.skyCell is gone — the atmosphere stack
  // (takram SkyMaterial + stars + ac_moons + volumetric clouds) renders
  // those celestial elements physically, so the parametric DAT-driven
  // meshes are no longer instantiated. liveScene3d.skyAssets stays as
  // a stub on the live object for any external consumer that probes
  // for its presence.

  // Phase 7.4b — install the shared-drain hook last so the
  // window-level hook references the final EntityManager instance.
  // The 2D drainEvents at index.html:5723 can call
  // window.__scene3dEntityHook(upd) for each EntityUpdate to forward
  // it into the 3D path.
  installSharedDrainHook(liveScene3d);

  // A1-O4 claim point: immediately AFTER installSharedDrainHook — the
  // entity hook is live before the 2D loop parks, so no update is
  // dropped during the handoff. `liveScene3d.singleDriverOn` arms
  // tickPerFrame's CRITICAL phase #0 (loop.js); the window flag is what
  // the 2D drainEvents wrapper claim-checks every frame.
  if (singleDriverOn) {
    liveScene3d.singleDriverOn = true;
    if (typeof window !== "undefined") {
      window.__scene3dFrameDriverActive = true;
    }
  }

  // 2026-05-21 wire-agent — camera alignment helper. Driver scripts
  // touring landblocks via @teleloc need the camera to point in the
  // player's facing direction so the screenshot shows what's IN FRONT
  // of the character, not the side. cameraSwitcher's `followYaw`
  // doesn't auto-track player heading (the mouse drag does normally);
  // this helper snaps yaw to current heading + resets pitch/distance
  // to defaults. One-shot — call before each screenshot.
  // eslint-disable-next-line no-undef
  if (typeof window !== "undefined") {
    // eslint-disable-next-line no-undef
    window.__wireCameraAlignBehindPlayer = function () {
      const cs = liveScene3d?.cameraSwitcher;
      // eslint-disable-next-line no-undef
      const handle = window.__sessionHandle;
      if (!cs || !handle || typeof handle.getLocalPlayerPose !== "function") {
        return { ok: false, reason: "no-camera-or-session" };
      }
      const p = handle.getLocalPlayerPose();
      if (!p || typeof p.heading !== "number") {
        try { p?.free?.(); } catch (_) {}
        return { ok: false, reason: "no-heading-yet" };
      }
      // WASM-BOX LIFETIME (camera.js _integratorWorldPose): copy, then free.
      const heading = p.heading;
      const px = p.x;
      const py = p.y;
      const pz = p.z;
      try { p.free?.(); } catch (_) {}
      cs.followYaw = heading;
      cs.followPitch = 0.3;
      cs.followDistance = 6.0;
      return { ok: true, heading: +heading.toFixed(3), pose: { x: +px.toFixed(2), y: +py.toFixed(2), z: +pz.toFixed(2) } };
    };
  }

  skyFallback.initialized();

  // 2026-05-21 wire-agent — fire the terminal `ready` boot-state
  // signal. The normal path fires it inside the atmosphereRuntime
  // .whenReady() callback (~L2111), but that whole atmosphere/sky/
  // composer block sits inside an `else try { ... }` that wireframe
  // mode skips. We've now completed every wireframe-relevant init
  // (terrain + buildings + statics + entities) and the render loop
  // is rAF-driven; signal ready so the autoLogin state machine in
  // index.html doesn't time out at 90s.
  if (wireframeMode) {
    try {
      // eslint-disable-next-line no-undef
      window.__setBootState?.(
        "ready",
        "wire-agent scene ready (atmosphere/composer/clouds/skydome/CSM skipped)"
      );
    } catch {}
  }

  // Wave 15 — opt-in bulk icon preload (`?preloadIcons=1`). Default
  // OFF; user opts in when they want offline-test or screenshot-capture
  // sessions where the first inventory open should show real icons
  // instantly instead of TYPE_COLOR fallbacks. The preload runs AFTER
  // the scene is structurally ready (this point) and AFTER a 2s grace
  // window so the first paint + atmosphere bake + initial LB load all
  // settle before the wasm fetcher gets hit with 4,000+ surface
  // requests. Progress logs to the console; the cache it populates
  // (`ui/ac_icon_cache.js`) is the same one the plugin lazy fetches
  // read from. See `docs/wave-15-icon-preload-2026-05-26.md`.
  const preloadIconsEnabled = (() => {
    try {
      if (typeof window === "undefined") return false;
      return new URLSearchParams(window.location.search).get("preloadIcons") === "1";
    } catch (_) { return false; }
  })();
  if (preloadIconsEnabled) {
    // eslint-disable-next-line no-console
    console.log("[wave15] ?preloadIcons=1 — scheduling bulk icon preload (deferred 2s after scene ready)");
    setTimeout(() => {
      preloadAllIconsShared({
        batchSize: 32,
        onProgress: ({ loaded, failed, total }) => {
          // Log every ~10% so the console isn't spammed.
          const step = Math.max(1, Math.floor(total / 10));
          const seen = loaded + failed;
          if (seen % step < 32 || seen === total) {
            // eslint-disable-next-line no-console
            console.log(`[wave15] icon preload: ${seen}/${total} (loaded=${loaded}, failed=${failed})`);
          }
        },
      })
        .then((r) => {
          // eslint-disable-next-line no-console
          console.log(`[wave15] icon preload complete: ${r.loaded}/${r.total} loaded, ${r.failed} failed in ${r.durationMs} ms`);
        })
        .catch((e) => console.warn("[wave15] icon preload failed:", e));
    }, 2000);
  }

  return liveScene3d;
}
