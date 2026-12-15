// Workstream Sky-J P4 (2026-05-12) — JS port of ACE's
// `external/ACE/Source/ACE.Server/Physics/Particles/ParticleManager.cs`.
//
// Top-level coordinator: owns a Map<id, ParticleEmitter>, dispatches
// per-tick updates, and provides the public `addEmitter()` API that
// P5 (sky_dome integration) will call when walking the PhysicsScript's
// CreateParticleHook entries.
//
// **Mesh construction.** P4 doesn't fetch any DAT data itself. Callers
// pass two factory callbacks at construction:
//   geometryFactory(hwGfxObjId): Promise<THREE.BufferGeometry>
//   materialFactory(hwGfxObjId): Promise<THREE.Material>
// Per emitter, the manager calls each factory ONCE (the geometry +
// material are shared across all max-particle slots — though each slot
// gets its OWN material clone so per-particle opacity lerps don't
// stomp each other).

import * as THREE from "three";

import { ParticleEmitter, particleFrozenPartFastEnabled, RUST_SHELL_SLOT_FACTORY } from "./particle_emitter.js";
import { ParticleEmitterInfo } from "./particle_emitter_info.js";
// Same mockable physics clock the emitters age on (seconds) — used by the
// culled count-bounded stop bound below so tests can drive it deterministically.
import { currentTime, holdTimeLatch, releaseTimeLatch } from "./time_rng.js";
// 2026-10-07 `?skyGlow` — the moon SkyObject's nebula sheets (sky_dome.js sky
// chain) render as far-depth, unfogged, edge-windowed sky glows. See sky_glow.js.
import { applySkyGlowMaterial } from "../sky_glow.js";
// 2026-10-07 `?additiveFogBlack` (DEFAULT ON) — additive particles are drawn
// unfogged, as retail does (D3DPolyRender::SetSurface turns D3DRS_FOGENABLE off
// for the Additive bit, acclient.c:454551). See additive_fog.js.
import {
  additiveFogMode,
  additiveFogStateOf,
  applyAdditiveParticleFog,
  isAdditiveParticleMaterial,
  setAdditiveFogMode,
} from "./additive_fog.js";
// 2026-10-07 `?particlesOverClouds` (DEFAULT ON) — the composer draws these
// objects AFTER the cloud + aerial composite. See particles_over_clouds.js and
// `collectParticlesOverClouds` at the end of this file.
import { registerLateFxSource, registerFxGlowProvider } from "../particles_over_clouds.js";
// 2026-10-09 `?particleFx` (DEFAULT ON) — the per-emitter visual upgrade on the
// instanced bucket path. See particle_fx.js.
import {
  applyParticleFxMaterial,
  particleFxAge,
  particleFxEnabled,
  particleFxFrame,
  particleFxLive,
  particleFxPacked,
  particleFxRowFor,
  particleFxSeed,
  particleFxTier1,
  particleFxTier2,
  particleFxMotionOn,
  particleFxSlotVelocity,
  makeParticleFxGlowMaterial,
  setParticleFxGlowFrame,
} from "./particle_fx.js";
// 2026-10-10 tier 1 (scene3d/vfx/fx_tier1.js): GPU children, emitter lights,
// distortion sources — all driven by the emitter's own profile row.
import { ParticleFxKids } from "./particle_fx_kids.js";
import { fxTier1Enabled } from "../vfx/fx_tier1.js";
import { bindEmitterFxLight, releaseFxLight } from "../vfx/fx_lights.js";
import { addFxDistortSource, releaseFxDistortSource } from "../vfx/fx_distort.js";
// 2026-10-26 `?rustParticles` (DEFAULT OFF, `=on` opts in) — instanced emitters
// simulated and packed by the Rust kernel (crates/holtburger-scene particles;
// docs/2026-10-26-rust-particles.md). The bridge owns the wasm instance.
import { createRustParticles, rustMotionOn, rustParticlesPending, rustParticlesEnabled } from "../rust/particles.js";
// 2026-10-30 `?gpuParticles` (round 3 R3-7a, DEFAULT OFF, `=on` opts in) —
// particle motion evaluated in the bucket vertex shader (gpu_particles.js).
// Every hook below sits behind ONE memoised `_gpOn()` per tick, typeof-guarded
// (test_particles.mjs concatenates the particle modules and strips imports).
import {
  GpParticleEmitter,
  applyGpParticleMaterial,
  gpBeginTick,
  gpReleaseManager,
  gpConvertToMesh,
  gpEligible,
  gpEndTick,
  gpPrepareAppend,
  gpSlotTrans,
  gpTwinPos,
  gpuParticlesEnabled,
} from "./gpu_particles.js";

/** `?gpuParticles` (DEFAULT OFF): read once per tick / addEmitter call. */
function _gpOn() {
  return typeof gpuParticlesEnabled === "function" && gpuParticlesEnabled();
}

// 2026-06-20 white-box guard. When a particle's gfxobj resolves to NO
// surface, `materialFactory` returns null. The pre-fix meshFactory then did
// `new THREE.Mesh(geometry, null)`, and THREE substitutes its DEFAULT white
// `MeshBasicMaterial` — that is the "white box instead of a particle effect"
// symptom (the per-vertex scenery anchor setups + any emitter whose gfxobj
// carries geometry but no Surface; particle texture/color lives on the
// gfxobj surface, NOT the 0x32 emitter info, which has no texture field).
// A surface-less particle has nothing to draw, so render NOTHING rather than
// a white box: a shared `colorWrite:false`/`depthWrite:false` material. Shared
// singleton, tagged `__cacheOwned` so per-slot dispose never frees it.
let _noSurfaceParticleMat = null;
function noSurfaceParticleMaterial() {
  if (!_noSurfaceParticleMat) {
    _noSurfaceParticleMat = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: false,
      transparent: true,
      opacity: 0,
    });
    _noSurfaceParticleMat.name = "particle-no-surface-invisible";
    _noSurfaceParticleMat.userData = { __cacheOwned: true };
  }
  return _noSurfaceParticleMat;
}

// Perf E5 (2026-05-18) — URL escape hatch `?particleSortObjects=off`.
// Read once at module-load; stash on `window.__particleSortObjects` so the
// scene-construction site (scene3d/index.js:301, `new THREE.Scene()`) can
// pick it up and set `scene.sortObjects = false`. Default ON (existing
// behaviour). This is intentionally a window-globals handoff: this file
// has no reference to the THREE.Scene root (we only see `opts.scene` per
// emitter, which is typically a child Group like worldRoot, not the root).
//
// TODO(E5): scene3d/index.js (where `new THREE.Scene()` lives) should
// honour `window.__particleSortObjects === false` immediately after
// constructing the Scene. One-line wiring:
//   if (window.__particleSortObjects === false) scene.sortObjects = false;
{
  let sortObjects = true;
  try {
    if (typeof window !== "undefined" && window.location) {
      const params = new URLSearchParams(window.location.search);
      const v = params.get("particleSortObjects");
      if (v != null && v.toLowerCase() === "off") {
        sortObjects = false;
      }
    }
  } catch (_) {
    // SSR / non-browser context (tests): leave default ON.
  }
  if (typeof window !== "undefined") {
    window.__particleSortObjects = sortObjects;
  }
}

// Perf E3 (2026-05-18) — dispose helper for `destroyParticleEmitter` to
// free per-slot cloned materials. Mirrors the `__disposable` /
// `__cacheOwned` tag convention introduced by B3 in entities.js (commit
// 5f4b8a6); duplicated locally to keep particle_manager self-contained.
// Only materials carrying `userData.__disposable === true` are freed —
// cache-owned references (e.g. anything returned by the shared
// MaterialCache) are skipped to avoid crashing other renderers that
// still hold the same GPU resource.
const _doubleTagWarned = new Set();

// 2026-07-26 — rate-limit set for the null-geometry emitter skip in
// `addEmitter` (one warn per `<emitterDid>|<gfxObjDid>` pair). See the long
// note at the guard itself for the trace of why the geometry resolves null.
const _nullGeometryWarned = new Set();

// =====================================================================
// RP6 (2026-06-08) — off-screen emitter culling.
// =====================================================================
// ParticleManager.tick() updated EVERY emitter EVERY frame with no
// frustum/distance gate (the biggest particle-runtime cost in dense
// combat / multi-PhysicsScript scenes). RP6 adds a per-emitter cull
// check, re-evaluated every N frames, that SKIPS the expensive
// updateParticles() walk for emitters whose whole sortingSphere is
// outside the camera frustum OR beyond a hard distance cap.
//
// Camera is read from the SAME global the E6 quality cap already uses
// (`window.liveScene3d`) — NO camera argument is threaded through
// tick() (that would force an edit to the entities.js:7530 call site,
// which is NOT this track's file). Resolution order mirrors the
// entity tick-gate (entities.js:7062) and lighting.js: prefer the
// camera switcher's active camera, fall back to `.camera`.
//
// HARD GUARDRAILS (see RP6 task):
//   - Only cull when the WHOLE sortingSphere is out — projectile-class
//     emitters whose particles spawn off-screen but travel on-screen
//     stay live (the sortingSphere radius bounds the particle travel,
//     so a sphere-vs-frustum test on it is conservative-correct).
//   - A culled emitter is NOT dropped and never stops aging: while
//     culled we still run a lightweight stop/drain check so a
//     time/count-bounded emitter eventually returns false and is
//     removed by the normal auto-finish path. It is re-enabled (full
//     updateParticles()) the moment it re-enters the frustum/range.
//   - Bail OPEN (cull nothing) whenever the camera can't be resolved
//     (pre-init frames) — never silently freeze every emitter.
const _RP6 = {
  // Re-evaluate the cull set every N ticks. Between re-checks an
  // emitter keeps its prior cull decision, so a fast pan doesn't pay
  // the frustum build every frame. 6 ticks ≈ 100ms at 60fps — small
  // enough that re-entry latency is imperceptible, large enough to
  // amortize the matrix/frustum rebuild over many emitters.
  recheckInterval: 6,
  // Hard distance cap (THREE world units). Beyond this an emitter is
  // culled regardless of frustum — covers the case of a wide FOV /
  // ortho camera where the frustum is huge but distant particles are
  // sub-pixel. 220m comfortably exceeds the entity tick radius so we
  // never cull an emitter on an entity that is still animating.
  maxDistance: 220,
  // 2026-08-03 — off-screen dwell (SECONDS, physics clock) after which a
  // COUNT-bounded emitter is force-stopped so the culled drain can run. See
  // the long note at the cull branch in tick(): `stopEmitter()` flips
  // `stopped` on `totalSeconds` (wall-clock, keeps ticking while culled) or on
  // `totalEmitted >= totalParticles` — and `totalEmitted` is FROZEN while
  // culled because updateParticles() is skipped. So a `totalParticles > 0 &&
  // totalSeconds === 0` emitter culled mid-emission can never satisfy either
  // condition and never reaches the `stopped && numParticles === 0` removal
  // predicate. 30 s is deliberately conservative: far longer than any
  // pan-away/pan-back, and persistent (0/0) emitters are excluded outright, so
  // this can only ever reap an emitter that was already going to finish.
  // PLIFECYCLE-2 (`?particleCullFreeze`): culled finite emitters now emit
  // virtually, so `totalEmitted` advances; this stays as the backstop for the
  // ones that still cannot finish (a stationary BirthratePerMeter emitter).
  culledStopSeconds: 30,
};
const _RP6_MAX_DIST_SQ = _RP6.maxDistance * _RP6.maxDistance;

// ?particleTickOnce (2026-10-17, DEFAULT ON; `=off` escape) — the static
// manager is ticked AT MOST ONCE per animation frame.
//
// THE DOUBLE TICK. statics.js was loaded as TWO module instances on the
// unbundled page until 2026-10-18 (STREAM-STATICS-3 made it one): scene3d/
// index.js imported `./statics.js?v=phase7-par` and loop.js / cells.js import
// `./statics.js` (a different specifier = a second module;
// impl/task-T11-report.md D5). Each instance armed its own `_spLoop`
// self-rAF, and both reach the ONE static ParticleManager (the shared
// `scene3d._staticParticleManager`), so every frame paid two full ticks.
// Measured on the 1070 (LB 0xE632, 2026-10-17 profile): `_spLoop statics.js`
// 196 ms + `_spLoop statics.js?v=phase7-par` 143 ms of a 7.25 s profile — the
// whole "static particle loop 1.55 ms/frame" was 2 x ~0.78 ms; live probe:
// 14 manager ticks in 7 rAF frames.
//
// WHY THE SECOND TICK DREW NOTHING NEW. The two loops run back to back in the
// same frame (rAF callbacks keep their registration order), ~0.2 ms apart, so
// the second tick's latched clock is barely past the first: no emitter's
// birthrate elapses in it (one emission per update at most — retail
// ShouldEmitParticle), the particle ages move by that sliver, and the
// instanced buckets are rebuilt from scratch identically. The one thing it DID
// change is RP6's cadence: `recheckInterval` counts TICKS, so two ticks a
// frame re-evaluated the cull set every 3 frames, not 6. `tickFrame` keeps
// that cadence: once it has seen a second driver in a frame it re-checks
// every `round(interval / 2)` of its (now single) ticks — the same frames as
// before. `tick()` itself is unchanged (entity managers, tests, the
// `?particleClock=loop|sim` main-loop driver all call it directly).
let _TICK_ONCE_ON = null;
export function particleTickOnceEnabled() {
  if (_TICK_ONCE_ON === null) {
    try {
      const v = (new URLSearchParams(location.search).get("particleTickOnce") || "").toLowerCase();
      _TICK_ONCE_ON = !(v === "off" || v === "0" || v === "false" || v === "no");
    } catch (_) {
      _TICK_ONCE_ON = true;
    }
  }
  return _TICK_ONCE_ON;
}
/** Test/A-B seam (`null` re-reads the URL on next use). */
export function setParticleTickOnceFlag(on) { _TICK_ONCE_ON = on == null ? null : !!on; }

// ?particleCulledLean (2026-10-17, DEFAULT ON; `=off` escape) — a culled
// INSTANCED emitter skips the per-tick `_setPartsVisible(false)` re-assert:
// its slot meshes are scene-detached carriers, so the flag they carry is never
// drawn (see the culled branch in `_tickLatched`). Per-mesh emitters, whose
// slot meshes ARE the draw, are unchanged.
let _CULLED_LEAN_ON = null;
export function particleCulledLeanEnabled() {
  if (_CULLED_LEAN_ON === null) {
    try {
      const v = (new URLSearchParams(location.search).get("particleCulledLean") || "").toLowerCase();
      _CULLED_LEAN_ON = !(v === "off" || v === "0" || v === "false" || v === "no");
    } catch (_) {
      _CULLED_LEAN_ON = true;
    }
  }
  return _CULLED_LEAN_ON;
}
/** Test/A-B seam (`null` re-reads the URL on next use). */
export function setParticleCulledLeanFlag(on) { _CULLED_LEAN_ON = on == null ? null : !!on; }

/** Diagnostic counters for the RP6 cull path (read by probes/tests). */
export const PARTICLE_RP6_STATS = {
  // Count-bounded emitters force-stopped after `culledStopSeconds` off-screen.
  culledForceStopped: 0,
  // `?particleCellGate` (default ON, render-only): cumulative emitter·ticks / live
  // particle·ticks whose draw was withheld because the anchor's EnvCell was
  // not drawn. The simulation still ran for every one of them.
  cellHiddenEmitterTicks: 0,
  cellHiddenParticleTicks: 0,
};

// PLIFECYCLE-2 (2026-10-08) — `?particleCullFreeze` (DEFAULT ON;
// `=off`/`0`/`false` restores the plain skip). Retail never frustum-culls
// particle simulation; its only cull is the distance degrade inside
// `ParticleEmitter::UpdateParticles` (acclient.c:331097-331239), which:
//   - PERSISTENT (total_particles == 0 && total_seconds == 0): stamps every
//     slot's `birthtime = curr_time` each degraded update. Particle::Update's
//     persistent path uses birthtime as its last-update stamp
//     (`lifetime += curr - birthtime`, :330395-330401), so ages FREEZE with no
//     catch-up and the emitter is full again the moment it is back in range.
//   - FINITE: keeps aging/killing by birthtime AND runs
//     `if (ShouldEmitParticle) RecordParticleEmission; StopEmitter`, so
//     total_emitted / last_emit_time advance on schedule and the emitter stops
//     on time even while degraded.
// RP6 skipped updateParticles() outright. A persistent emitter's particles then
// kept their pre-cull `lastUpdateTime`, so the first update after re-entry
// added the whole off-screen interval and killed them all: look away from
// chimney smoke or fountain mist for longer than one lifespan and it came back
// EMPTY and refilled at one emit per tick. A count-bounded emitter froze its
// `totalEmitted`, so a one-shot culled mid-emission resumed late on re-entry
// (or hit the `culledStopSeconds` force-stop). OpenAC mirrors retail
// (ParticleSystem.AdvanceDegradedEmitter: FrozenTime for infinite emitters,
// virtual emission for finite ones). Mirrored here at zero per-particle cost:
//   (a) persistent: stamp `_rp6FrozenAt` on the cull transition and shift the
//       live particles' `lastUpdateTime` by the culled interval on re-entry
//       (`_rp6Thaw`). Deliberate deviation: a persistent emitter STOPPED while
//       culled is thawed once and then drains on the existing culled drain
//       path (retail would hold it frozen until it is back in range; our
//       frustum cull is far more frequent than retail's distance degrade, so
//       the drain keeps freeing its slots, the same reason that path exists).
//   (b) finite, not stopped: retail's virtual emission (`_rp6VirtualEmit`):
//       totalEmitted / lastEmitOffset / lastEmitTime advance without a slot or
//       a numParticles bump, so stopEmitter() fires on the retail schedule and
//       the culled drain removes it. `culledStopSeconds` stays as the backstop
//       (a stationary BirthratePerMeter count-bounded emitter never finishes).
let _CULL_FREEZE_ON = null;
export function particleCullFreezeEnabled() {
  if (_CULL_FREEZE_ON === null) {
    try {
      const v = (new URLSearchParams(location.search).get("particleCullFreeze") || "").toLowerCase();
      _CULL_FREEZE_ON = !(v === "off" || v === "0" || v === "false" || v === "no");
    } catch (_) {
      _CULL_FREEZE_ON = true;
    }
  }
  return _CULL_FREEZE_ON;
}
/** Test/A-B seam: force the flag (`null` re-reads the URL on next use). */
export function setParticleCullFreezeFlag(on) { _CULL_FREEZE_ON = on == null ? null : !!on; }

/** Retail's persistent/standing emitter test (`!total_particles && total_seconds == 0`). */
export function _isPersistentEmitter(emitter) {
  const info = emitter?.info;
  return !!info && info.totalParticles === 0 && info.totalSeconds === 0;
}

/**
 * PLIFECYCLE-2 (a) — un-freeze a persistent emitter: shift each LIVE
 * particle's `lastUpdateTime` past the interval it spent culled, so the next
 * update ages it by one frame instead of the whole off-screen dwell. Clears
 * the stamp, so a second call (re-entry after a culled drain) is a no-op and
 * time is never counted twice. Returns the seconds skipped (0 when not frozen).
 */
export function _rp6Thaw(emitter, now) {
  const at = emitter._rp6FrozenAt;
  emitter._rp6FrozenAt = undefined;
  if (typeof at !== "number") return 0;
  const dt = now - at;
  if (!(dt > 0)) return 0;
  const parts = emitter.parts || [];
  const particles = emitter.particles || [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] !== null && parts[i] !== undefined && particles[i]) {
      particles[i].lastUpdateTime += dt;
    }
  }
  // ?gpuParticles (DEFAULT OFF): the shader ages from the spawn record, so the
  // effective birth of every live record moves with the shift (gpu emitters only).
  if (emitter._gp === true) emitter._gpRetime();
  return dt;
}

/**
 * PLIFECYCLE-2 (b) — retail's degraded-branch emission for a FINITE emitter
 * (`if (ShouldEmitParticle) RecordParticleEmission`): advance totalEmitted, the
 * per-metre baseline and the emit clock, but claim no slot and leave
 * numParticles alone (retail's num_particles++ there is an inflation nothing
 * ever decrements, since no particle exists to kill). Returns true on an emit.
 */
export function _rp6VirtualEmit(emitter, now) {
  if (typeof emitter.shouldEmitParticle !== "function" || !emitter.shouldEmitParticle()) return false;
  emitter.totalEmitted += 1;
  if (typeof emitter._emitterOrigin === "function") emitter._emitterOrigin(emitter.lastEmitOffset);
  emitter.lastEmitTime = now;
  return true;
}

// particles-scripts-3 (2026-10-13) — `?particleCellGate` (DEFAULT ON since
// 2026-10-19, flipped ahead of its 1070 eye test; `=off`/`0`/`false`/`no`
// escape; RENDER-ONLY). Interior (EnvCell) static default_script emitters are
// anchored in `staticsGroup`, not in their cell container, so they kept
// writing instances / showing slot meshes while cells.js had HIDDEN their cell
// (outside the PVS/BFS render set, or rejected by ?occlusionCull) — through a
// portal-punch gap they could even draw. Retail only draws the objects of the
// cells it draws, but it never stops SIMULATING an indoor emitter for that:
// ShouldDrawParticles (acclient.c:317184-317199) tests `cell->IsInView()`, and
// CObjCell::IsInView is a 6-byte `return 1` (PDB acclient.txt, S_GPROC32
// Cb 6, folded at VA 0x005269F0) that only CLandCell overrides
// (acclient.c:354835 `return this->in_view`); CEnvCell does not. So unlike
// the RP6 cull path (freeze + virtual emission) this gate keeps
// updateParticles() running and withholds only the draw: the instanced path
// skips `_appendInstances`, the per-mesh path hides the occupied slots
// (re-asserted every tick; the next live update's setTranslucency re-shows
// them once the cell is drawn again). The anchor carries `userData.cellId`
// (statics.js attachStaticDefaultScriptsWorld) and the container is looked up
// by cellId on EVERY check through the manager's injected `cellLookup` — a
// Map get, never a cached ref, because an LRU re-bake / warm-park swaps
// containers. An unresolved cellId draws (bail open). WebAC gates its static
// emitters the same visibility-only way (StaticScriptDriver.ts).
let _CELL_GATE_ON = null;
/** `?particleCellGate` — DEFAULT ON (2026-10-19); `off`/`0`/`false`/`no`
 *  (trimmed, any case) turn it off; absent or any other value (`=on` too) is ON. */
export function readParticleCellGateFlag(search) {
  try {
    const s =
      typeof search === "string"
        ? search
        : typeof window !== "undefined" && window.location
        ? window.location.search
        : typeof location !== "undefined" && location
        ? location.search
        : "";
    const v = (new URLSearchParams(s || "").get("particleCellGate") || "").trim().toLowerCase();
    return !(v === "off" || v === "0" || v === "false" || v === "no");
  } catch (_) {
    return true;
  }
}
/** Cached flag accessor (parse once per page load). */
export function particleCellGateEnabled() {
  if (_CELL_GATE_ON === null) _CELL_GATE_ON = readParticleCellGateFlag();
  return _CELL_GATE_ON;
}
/** Test/A-B seam: force the flag (`null` re-reads the URL on next use). */
export function setParticleCellGateFlag(on) { _CELL_GATE_ON = on == null ? null : !!on; }

/**
 * Is this emitter's anchor in an EnvCell that is NOT drawn this frame? True
 * only when the anchor carries `userData.cellId` AND `lookup(cellId)` resolves
 * a container that is hidden (`visible === false`) or detached (no parent).
 * Anything unresolvable answers false (draw).
 */
export function _emitterCellHidden(emitter, lookup) {
  if (!emitter) return false;
  const parent = emitter.parent;
  const ud = parent ? parent.userData : null;
  let ownerInst = (ud && ud.__entityInst) || emitter._ownerInst || null;
  if (!ownerInst && parent) {
    for (let o = parent.parent, d = 0; o && d < 4; o = o.parent, d++) {
      if (o.userData && o.userData.__entityInst) {
        ownerInst = o.userData.__entityInst;
        break;
      }
    }
  }
  if (ownerInst) {
    if (
      ownerInst._disposed === true ||
      ownerInst._stateVisible === false ||
      ownerInst._culledByCell === true ||
      ownerInst._noDrawWeenie === true
    ) {
      return true;
    }
  }
  let cid = ud ? ud.cellId : undefined;
  if ((cid === undefined || cid === null) && ownerInst) {
    const ec = ((ownerInst._wireCellId ?? ownerInst._spawnCellId ?? ownerInst.meta?.landblockId ?? 0) >>> 0);
    if ((ec & 0xffff) >= 0x0100) cid = ec;
  }
  if (cid === undefined || cid === null) return false;
  if (typeof lookup !== "function") return false;
  let c;
  try { c = lookup(cid >>> 0); } catch (_) { return false; }
  if (!c) return false;
  return c.visible === false || !c.parent;
}

// Every manager given a `cellLookup`; `window.__particleCellGateDiag()` sums them.
const _cellGateManagers = new Set();
function _installCellGateDiag() {
  if (typeof window === "undefined") return;
  const diag = () => {
    let hiddenLastTick = 0;
    for (const m of _cellGateManagers) hiddenLastTick += m.cellHiddenLastTick | 0;
    return {
      on: particleCellGateEnabled(),
      managers: _cellGateManagers.size,
      hiddenLastTick,
      emitterTicks: PARTICLE_RP6_STATS.cellHiddenEmitterTicks,
      particleTicks: PARTICLE_RP6_STATS.cellHiddenParticleTicks,
    };
  };
  window.__particleCellGateDiag = diag;
  // Runtime A/B on one page load: `__setParticleCellGate(true|false)`. Turning
  // it off needs no restore — the next live update re-shows per-mesh slots.
  window.__setParticleCellGate = (on) => { setParticleCellGateFlag(on); return diag(); };
}

// ── Particle instancing (2026-07-14, `?particleInstancing=on`, default OFF) ──
//
// Measured at Cragstone on the 1070: static default_script particle billboards
// (fountains/braziers/torches) cost ~627 of 808 draws/frame — ONE draw per live
// particle, because each particle is its own THREE.Mesh under `staticsGroup`
// (emitParticle → `_scene.add(mesh)`) and RP6 only culls whole emitters, so
// every particle of an on-screen emitter submits. This collapses all live
// particles sharing a gfxobj into ONE InstancedMesh → 1 draw per gfxobj,
// town-wide (see the bucket note below for why per-gfxobj, not per-emitter).
//
// ADDITIVE-ONLY, and that restriction is load-bearing. Additive blending is
// (srcAlpha, ONE), so a particle contributes `rgb * a`. The per-slot material
// clone exists solely to carry per-particle `opacity` (particle.js:107,111),
// and for additive we can fold that opacity into a per-instance COLOR scale:
//   before: (color*tex.rgb) * (tex.a * opacity)
//   after:  (color*tex.rgb * opacity) * (tex.a * 1)
// — algebraically identical, no custom shader, no per-instance
// customProgramCacheKey (the known #1 cold-load cost). For NormalBlending the
// alpha is the blend WEIGHT, so this identity does NOT hold and those emitters
// keep the per-mesh path untouched (measured: only 12 of 700 at Cragstone).
//
// The per-slot meshes are still built and still driven by particle.js — they
// are kept OUT of the scene graph (onMeshActive/onMeshFree noops) and used
// purely as transform+opacity carriers we read back each tick. Since
// 2026-10-13 they no longer carry a cloned material either (see the slot
// carrier note below): the opacity rides `mesh.userData.__op`.
// DEFAULT ON since 2026-10-06 (1070, Holtburg orbit, one page load, 4x6 s
// interleaved: 28.1 -> 29.7 fps, 1,294 -> 1,154 draws, with the alpha half
// below; chimney smoke / fountain puffs eye-checked side by side). Explicit
// off-forms (`?particleInstancing=off|0|false|no`) keep the per-mesh path.
let _INST_ON = null;
function particleInstancingEnabled() {
  if (_INST_ON === null) {
    try {
      const v = (new URLSearchParams(location.search).get("particleInstancing") || "").toLowerCase();
      _INST_ON = !(v === "off" || v === "0" || v === "false" || v === "no");
    } catch (_) {
      _INST_ON = true;
    }
  }
  return _INST_ON;
}
// Every manager that opted in (statics + world/entity); the A/B seam drives all.
const _instManagers = new Set();

// three's color_fragment only applies vColor under USE_COLOR (`vertexColors`),
// and USE_COLOR with NO `color` attribute reads the default generic attribute
// (0,0,0,1) → black particles. So the instanced geometry is a one-time clone of
// the shared (cache-owned, never-mutated) source geometry carrying a unit
// `color` attribute; then vColor == instanceColor exactly. Cached per source
// geometry so emitters sharing a gfxobj share one clone.
const _instGeomCache = new Map();
function _instGeometryFor(geometry) {
  if (!geometry) return null;
  const hit = _instGeomCache.get(geometry.uuid);
  if (hit) return hit;
  const n = geometry.attributes?.position?.count ?? 0;
  if (!n) return null;
  const g = geometry.clone();
  g.setAttribute("color", new THREE.BufferAttribute(new Float32Array(n * 3).fill(1), 3));
  _instGeomCache.set(geometry.uuid, g);
  // OWNERSHIP: the clone is ours, the SOURCE is cache-owned. Nothing else can
  // tell us when that source dies (LB evict / geometry-cache trim), so ride its
  // own dispose event — otherwise every particle gfxobj ever seen leaves a
  // permanently-resident clone in this module-level Map. `once`-style:
  // unregister inside the handler so a re-disposed source can't double-free.
  if (typeof geometry.addEventListener === "function") {
    const onSourceDispose = () => {
      try { geometry.removeEventListener("dispose", onSourceDispose); } catch (_) {}
      if (_instGeomCache.get(geometry.uuid) === g) {
        _instGeomCache.delete(geometry.uuid);
        try { g.dispose?.(); } catch (_) {}
      }
    };
    geometry.addEventListener("dispose", onSourceDispose);
  }
  return g;
}

/** ?rustParticles: will `_instGeometryFor(geometry)` return a geometry? (no side effect) */
function _instGeometryPredict(geometry) {
  if (!geometry) return false;
  if (_instGeomCache.has(geometry.uuid)) return true;
  return (geometry.attributes?.position?.count ?? 0) > 0;
}

const _instColor = new THREE.Color();

// InstancedMesh.setMatrixAt calls the slot matrix's toArray for every
// visible particle. The general Matrix4 writer also serves ordinary arrays,
// uniform uploads and many other callers. Keep these high-volume Float32
// copies together, with the usual Matrix4 semantics for other destinations.
// Only the private, detached slot matrices use this writer.
function particleMatrixToArray(array, offset = 0) {
  if (array instanceof Float32Array && offset >= 0 && offset + 16 <= array.length) {
    array.set(this.elements, offset);
    return array;
  }
  return THREE.Matrix4.prototype.toArray.call(this, array, offset);
}
// Tier 2 `?fxMotion`: per-particle velocity scratch (particleFxSlotVelocity).
const _fxVelOut = [0, 0, 0];
// ?gpuParticles (DEFAULT OFF): the f64 twin position + the kid push's matrix-shaped
// scratch, made at the first gpu append (no flag-off allocation).
let _gpTw = null;
let _gpKidE = null;
/** ?gpuParticles test seam: does the append scratch exist (F1: not with the flag off)? */
export function __gpAppendScratchForTest() { return _gpTw !== null || _gpKidE !== null; }

// Shared seam noops — identity-comparable, so a runtime toggle can tell "we
// installed these" from "the caller supplied their own onMeshActive".
const _NOOP = () => {};

// ── Slot carriers (2026-10-13, `?particleSlotCarrier`) ──────────────────────
//
// An instanced emitter's slot meshes never render: they stay off the scene
// graph and `_appendInstances` reads back only their transform and opacity, and
// the bucket draws with its own material (from `_instBaseMat`). Each slot still
// got its own `baseMaterial.clone()` (or a pooled one) just to hold that one
// opacity float — a Material constructor + copy() + userData JSON round-trip per
// slot, on every emitter build, for tens of thousands of slots at a town (the
// particle_emitter.js census: 3,873 static emitters at Holtburg). Now the slots
// share ONE dummy carrier material and particle.js setTranslucency writes the
// opacity to `mesh.userData.__op`, which `_appendInstances` reads. The real
// clone is made only when an instanced emitter goes (back) to the per-mesh path:
// the bucket-attach failure in addEmitter and the runtime toggle OFF
// (`_materializeSlotMaterials`). The instance buffers are unchanged (same matrix,
// same opacity), so the drawn frame is too. `?particleInstancing=off` never
// uses carriers. `?particleSlotCarrier=off|0|false|no` restores a clone per slot
// on the instanced path. (WebAC keeps per-particle state in typed arrays with no
// per-particle Material — packages/renderer/src/effects/ParticleSystem.ts; only
// that idea is taken, not its one-InstancedMesh-per-system layout.)
let _SLOT_CARRIER_ON = null;
export function particleSlotCarrierEnabled() {
  if (_SLOT_CARRIER_ON === null) {
    try {
      const v = (new URLSearchParams(location.search).get("particleSlotCarrier") || "").toLowerCase();
      _SLOT_CARRIER_ON = !(v === "off" || v === "0" || v === "false" || v === "no");
    } catch (_) {
      _SLOT_CARRIER_ON = true;
    }
  }
  return _SLOT_CARRIER_ON;
}
/** Test seam / runtime A/B: `null` re-reads the URL on next use. Affects new slots only. */
export function setParticleSlotCarrierFlag(on) { _SLOT_CARRIER_ON = on == null ? null : !!on; }

// The one carrier material. Never rendered and never disposed: `visible: false`
// makes three skip a carrier mesh that ever reaches the scene graph (draws
// nothing, never a white box), and the teardown / pool / fog walks skip it.
let _slotCarrierMat = null;
function _slotCarrierMaterial() {
  if (!_slotCarrierMat) {
    _slotCarrierMat = new THREE.MeshBasicMaterial({ visible: false });
    _slotCarrierMat.name = "particle-slot-carrier";
    _slotCarrierMat.userData = { __slotCarrier: true, __cacheOwned: true };
  }
  return _slotCarrierMat;
}
/** True for the shared slot carrier material (see the note above). */
export function _isSlotCarrier(mat) {
  return !!mat && !!mat.userData && mat.userData.__slotCarrier === true;
}

/**
 * Runtime flip of the module gate (diagnostic; see `window.__setParticleInstancing`).
 * Exists because a cross-page-load A/B here is NOT reproducible: two runs with the
 * same pinned pose, same flags, both properly settled still differ ~25% (draws
 * 1590.3 vs 1996) — the emitter plateau is stochastic (2451/2502/2505/2579 from a
 * constant 138 anchors) and emission is RNG-driven. Measuring BOTH arms in ONE
 * settled page load is the only way to hold the scene identical by construction.
 */
export function setParticleInstancingFlag(on) { _INST_ON = !!on; }

// ── Alpha (NormalBlending) instancing (2026-10-06, `?particleInstancingAlpha`) ──
//
// The additive-only rule above holds for the colour-fold trick, not for
// instancing as such. An alpha particle's per-slot clone also exists only to
// carry `opacity`, and for NormalBlending that opacity is the ALPHA, so the
// bucket material carries it there instead: instanceColor = (op, op, op) and
// the bucket's ONE shader patch replaces <color_fragment> with
// `diffuseColor.a *= vColor.r` (rgb untouched). Per-mesh, three computes
// alpha = material.opacity * tex.a and alpha-tests it; here alpha =
// 1 * tex.a * op, alpha-tested by the same <alphatest_fragment> that follows,
// with the same alphaTest 0.1 / depthWrite true of the per-mesh alpha branch.
// One constant customProgramCacheKey ⇒ one program for every alpha bucket.
// Draw ORDER is the only thing per-mesh rendering had that a bucket loses:
// three sorted each particle mesh back-to-front; `_finalizeInstBuckets` now
// sorts every alpha bucket's instances back-to-front against the camera each
// tick. (OpenAC batches its billboards the same way — one instanced draw per
// blend key, distance-sorted: ParticleRenderer.Rhi.cs.) Measured reason: at
// Holtburg ~200 alpha chimney/fountain particles were ~200 draws and ~200
// material switches per frame on the 1070. DEFAULT ON with instancing;
// `?particleInstancingAlpha=off` keeps alpha emitters on the per-mesh path.
let _INST_ALPHA_ON = null;
function particleInstancingAlphaEnabled() {
  if (_INST_ALPHA_ON === null) {
    try {
      const v = (new URLSearchParams(location.search).get("particleInstancingAlpha") || "").toLowerCase();
      _INST_ALPHA_ON = !(v === "off" || v === "0" || v === "false" || v === "no");
    } catch (_) {
      _INST_ALPHA_ON = true;
    }
  }
  return _INST_ALPHA_ON;
}
export function setParticleInstancingAlphaFlag(on) { _INST_ALPHA_ON = !!on; }

// ── Shared alpha buckets across managers (2026-10-06, `?particleSharedAlpha`) ──
//
// The static and the world/entity ParticleManager each kept their OWN alpha bucket per
// (gfxobj, layer). Every bucket sits at the identity origin, so three ordered the two
// managers' buckets by that origin, not by their content: where a chimney plume of one
// manager overlapped a plume of the other on screen, whichever drew second could be cut by
// the first one's alphaTest depth writes (1070 session 2 note, 2026-10-06: Holtburg's
// 0x1000fbf smoke lives in both managers). With this flag every manager whose scene has the
// same world transform, and whose particles use an equivalent material, appends its alpha
// instances to ONE bucket in a module-level registry, so one back-to-front sort covers both.
//
// Frame protocol. The static manager ticks in its own rAF callback and the world manager
// inside the main loop's entity tick, in no guaranteed order but both before the frame's
// render. The frame id is `document.timeline.currentTime` (one value per frame for every
// rAF callback). The first append of a frame resets the bucket; EVERY manager's finalize
// re-sorts and republishes it (so the last one, with every instance, wins); a frame without
// appends parks it dark; `_INST_BUCKET_IDLE_TICKS` idle frames reap it.
// DEFAULT ON (2026-10-19, flipped ahead of its §0 1070 look check, which is still owed);
// `?particleSharedAlpha=off` (or `0`/`false`/`no`, any case) keeps each manager's own alpha
// buckets. Absent or any other value (`=on` too) is ON.
let _SHARED_ALPHA_ON = null;
export function particleSharedAlphaEnabled() {
  if (_SHARED_ALPHA_ON === null) {
    try {
      const v = (new URLSearchParams(location.search).get("particleSharedAlpha") || "").trim().toLowerCase();
      _SHARED_ALPHA_ON = !(v === "off" || v === "0" || v === "false" || v === "no");
    } catch (_) {
      _SHARED_ALPHA_ON = true;
    }
  }
  return _SHARED_ALPHA_ON;
}
/** Test/A-B seam: force the flag (`null` re-reads the URL on next use). */
export function setParticleSharedAlphaFlag(on) { _SHARED_ALPHA_ON = on == null ? null : !!on; }
let _sharedFrameFallback = 0;
const _defaultFrameId = () => {
  try {
    const t = document.timeline.currentTime;
    if (typeof t === "number") return t;
  } catch (_) { /* no document (node) */ }
  return _sharedFrameFallback;
};
let _sharedFrameId = _defaultFrameId;
/** Test seam: frame-id source for the shared alpha buckets. */
export function __setSharedAlphaFrameSource(fn) { _sharedFrameId = typeof fn === "function" ? fn : _defaultFrameId; }
// ── ?particleFar30Hz: stride emitters beyond 35m at 30 Hz (DEFAULT ON) ──
let _FAR_30HZ_ON = null;
export function particleFar30HzEnabled(search) {
  if (_FAR_30HZ_ON === null) {
    try {
      const s = typeof search === "string"
        ? search
        : typeof window !== "undefined" && window.location
        ? window.location.search
        : typeof location !== "undefined" && location
        ? location.search
        : "";
      const v = (new URLSearchParams(s).get("particleFar30Hz") || "").trim().toLowerCase();
      _FAR_30HZ_ON = !(v === "off" || v === "0" || v === "false" || v === "no");
    } catch (_) {
      _FAR_30HZ_ON = true;
    }
  }
  return _FAR_30HZ_ON;
}
export function setParticleFar30HzFlag(on) {
  _FAR_30HZ_ON = on == null ? null : !!on;
}

/** Material equivalence for sharing one bucket: same texture and the state the bucket keeps. Memoized on mat.__alphaSig. */
export function _alphaMatSig(mat) {
  if (!mat) return "";
  if (mat.__alphaSig) return mat.__alphaSig;
  const sig = [mat.type, mat.map ? mat.map.uuid : "-", mat.side, mat.fog ? 1 : 0, mat.toneMapped ? 1 : 0,
    mat.color && mat.color.getHex ? mat.color.getHex() : "-", mat.alphaTest, mat.depthTest ? 1 : 0].join("|");
  mat.__alphaSig = sig;
  return sig;
}
function _sameWorld(a, b) {
  if (a === b) return true;
  const x = a && a.matrixWorld && a.matrixWorld.elements, y = b && b.matrixWorld && b.matrixWorld.elements;
  if (!x || !y) return false;
  for (let i = 0; i < 16; i++) if (Math.abs(x[i] - y[i]) > 1e-6) return false;
  return true;
}
const _sharedCamLocal = new THREE.Vector3();
export class SharedAlphaBuckets {
  constructor() {
    /** key -> { im, n, alpha, shared, frame, idle, idleFrame, scene, sig } */
    this.buckets = new Map();
    this.stats = { created: 0, reaped: 0, rejectedScene: 0, rejectedMat: 0, finalizes: 0 };
  }
  /**
   * The shared bucket for `key`, or null when this caller cannot share it (different scene
   * transform or material). Creates it through `makeIm()` (parented to `scene`) on first use.
   */
  acquire(key, scene, sig, makeIm, frameId) {
    let b = this.buckets.get(key);
    if (!b) {
      const im = makeIm();
      if (!im) return null;
      scene.add(im);
      b = { im, n: 0, alpha: true, shared: true, frame: frameId, idle: 0, idleFrame: -1, scene, sig };
      this.buckets.set(key, b);
      this.stats.created++;
    } else if (!_sameWorld(b.scene, scene)) {
      this.stats.rejectedScene++;
      return null;
    } else if (b.sig !== sig) {
      this.stats.rejectedMat++;
      return null;
    }
    if (b.frame !== frameId) { b.n = 0; b.frame = frameId; }
    b.idle = 0;
    return b;
  }
  /** Publish every shared bucket for this frame (see the protocol note above). */
  finalize(frameId, camWorld, sortFn, gpOn) {
    this.stats.finalizes++;
    for (const [key, b] of this.buckets) {
      const im = b.im;
      if (b.frame !== frameId || b.n === 0) {
        if (b.idleFrame !== frameId) { b.idleFrame = frameId; b.idle++; }
        // ?particleUploadRange: park = count 0 only (no upload of nothing).
        // ?gpuParticles: a gpu bucket's instance matrix is never re-uploaded.
        if (gpOn === true && b.gp === true) { if (im.count !== 0) im.count = 0; } else _parkBucket(im);
        if (b.idle >= _INST_BUCKET_IDLE_TICKS) {
          disposeBucket(im);
          this.buckets.delete(key);
          this.stats.reaped++;
        }
        continue;
      }
      if (gpOn === true && b.gp === true) {
        // ?gpuParticles: the same sort on the f64 twin positions (rounded to f32
        // as the instance matrix was), then only the record indices go up.
        if (camWorld) {
          _sharedCamLocal.copy(camWorld);
          try { b.scene.worldToLocal(_sharedCamLocal); } catch (_) {}
          _sortGpBucketBackToFront(im, b.n, _sharedCamLocal, b.gpPos);
        }
        _publishGpBucket(im, b.n);
        continue;
      }
      if (camWorld && typeof sortFn === "function") {
        _sharedCamLocal.copy(camWorld);
        try { b.scene.worldToLocal(_sharedCamLocal); } catch (_) {}
        sortFn(im, b.n, _sharedCamLocal);
      }
      // ?particleUploadRange: count = n and upload only [0, n) (every manager's
      // finalize re-clears the range, so the last one — with every instance — wins).
      _publishBucket(im, b.n);
    }
  }
}
/** The registry every ParticleManager shares (`?particleSharedAlpha`, default ON; `=off` escape). */
export const sharedAlphaBuckets = new SharedAlphaBuckets();

// Texture streaming can replace and dispose a preview while a particle
// bucket, its glow pass or a pooled slot still holds the clone's old map.
// Follow the cache-owned source at draw time, even if glow renders first.
// No reverse references from the cache to retired emitters or their slots.
function syncParticleMap() {
  const map = this._particleMapSource.map;
  if (map === this.map) return;
  if (!map || !this.map || map.channel !== this.map.channel) this.needsUpdate = true;
  if (this.emissiveMap && this.emissiveMap === this.map) this.emissiveMap = map;
  this.map = map;
}

function followParticleMap(mat, base) {
  if (!base?.map || !mat) return;
  mat._particleMapSource = base._particleMapSource || base;
  mat.onBeforeRender = syncParticleMap;
}

// ── ?particleAlphaRetail (2026-10-19, DEFAULT ON — owner: default-on; `=off` escape) ──
// Retail draws an Alpha (0x100) particle surface blended with NO alpha test and
// NO depth write: D3DPolyRender::SetSurface (acclient.c:454385) leaves alpha
// test off for a non-clipmap surface and passes `singlePassDetailing || !blend`
// = false as SetDepthBufferMode's `_DepthWriteEnable` (acclient.c:460185), and
// sorts every blended poly back to front. Our alpha particles (the shared alpha
// bucket a static waterfall sheet draws through, and the per-mesh clone) keep
// alphaTest 0.1 + depthWrite, and three orders the identity-placed buckets by
// creation id, so a sheet bucket can cut the additive mist/spray behind it with
// hard 10%-alpha edges, or paint over mist in front of it. ON: alpha particle
// materials take alphaTest 1/255 (the USE_ALPHATEST program variant is kept, so
// no new program) and depthWrite false, and alpha buckets/slot meshes take
// renderOrder −1 so they draw before the additive ones (and the children, 1).
// renderOrder also reorders them against other renderOrder-0 transparents when
// particles draw in the world pass (`?particlesOverClouds/Haze=off`).
// Escape: `off`/`0`/`false`/`no` restores alphaTest 0.1 + depthWrite. Known
// trade-off (owed the 1070 eye test): with no depth write, two overlapping
// alpha BUCKETS (different textures/emitters) draw in creation order, not back
// to front (three sorts identity-placed buckets by renderOrder then id), so a
// far smoke bucket can paint over a near one; inside a bucket the instances
// stay sorted back to front.
export const PARTICLE_ALPHA_RETAIL_TEST = 1 / 255;
export const PARTICLE_ALPHA_RETAIL_ORDER = -1;
let _ALPHA_RETAIL_ON = null;
export function readParticleAlphaRetailFlag(search) {
  try {
    const s = typeof search === "string" ? search : (typeof location !== "undefined" && location ? location.search : "");
    const v = (new URLSearchParams(s || "").get("particleAlphaRetail") || "").trim().toLowerCase();
    return !(v === "off" || v === "0" || v === "false" || v === "no");
  } catch (_) {
    return true;
  }
}
export function particleAlphaRetailEnabled() {
  if (_ALPHA_RETAIL_ON === null) _ALPHA_RETAIL_ON = readParticleAlphaRetailFlag();
  return _ALPHA_RETAIL_ON;
}
/** Test/A-B seam (`null` re-reads the URL on next use). */
export function setParticleAlphaRetailFlag(on) { _ALPHA_RETAIL_ON = on == null ? null : !!on; }

/** Turn a cloned slot material into the shared ALPHA bucket material. */
export function _configureAlphaBucketMaterial(mat) {
  mat.transparent = true;
  mat.blending = THREE.NormalBlending;
  // ?particleAlphaRetail: retail's blended alpha state (no z-write, ~no alpha test).
  const retail = particleAlphaRetailEnabled();
  mat.alphaTest = retail ? PARTICLE_ALPHA_RETAIL_TEST : 0.1;
  mat.depthWrite = !retail;
  mat.opacity = 1; // carried per instance in instanceColor.r
  mat.vertexColors = true;
  mat.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <color_fragment>",
      "#if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA ) || defined( USE_INSTANCING_COLOR )\n\tdiffuseColor.a *= vColor.r;\n#endif",
    );
  };
  mat.customProgramCacheKey = () => "hbParticleInstAlpha";
  mat.needsUpdate = true;
  return mat;
}

const _sortCam = new THREE.Vector3();
const _sortCamWorld = new THREE.Vector3();
let _sortIdx = new Uint32Array(256);
let _sortKey = new Float32Array(256);
let _sortMat = new Float32Array(256 * 16);
let _sortCol = new Float32Array(256 * 3);
/** Back-to-front sort of a bucket's first n instances against a local-space camera. */
export function _sortBucketBackToFront(im, n, cam) {
  if (n < 2) return;
  if (_sortIdx.length < n) {
    const c = 1 << Math.ceil(Math.log2(n));
    _sortIdx = new Uint32Array(c); _sortKey = new Float32Array(c);
    _sortMat = new Float32Array(c * 16); _sortCol = new Float32Array(c * 3);
  }
  const m = im.instanceMatrix.array;
  const col = im.instanceColor ? im.instanceColor.array : null;
  for (let i = 0; i < n; i++) {
    const dx = m[i * 16 + 12] - cam.x, dy = m[i * 16 + 13] - cam.y, dz = m[i * 16 + 14] - cam.z;
    _sortKey[i] = dx * dx + dy * dy + dz * dz;
    _sortIdx[i] = i;
  }
  const idx = _sortIdx.subarray(0, n);
  idx.sort((a, b) => _sortKey[b] - _sortKey[a]); // far first
  _sortMat.set(m.subarray(0, n * 16));
  if (col) _sortCol.set(col.subarray(0, n * 3));
  for (let i = 0; i < n; i++) {
    const j = idx[i];
    if (j === i) continue;
    m.set(_sortMat.subarray(j * 16, j * 16 + 16), i * 16);
    if (col) col.set(_sortCol.subarray(j * 3, j * 3 + 3), i * 3);
  }
}

// ?gpuParticles (DEFAULT OFF): scratch for the gpu bucket sort, made on first use.
let _gpSortIdx = null, _gpSortKey = null, _gpSortCol = null, _gpSortPos = null;
/**
 * `_sortBucketBackToFront` for a gpu bucket: the keys come from `pos` (the f64
 * twin positions, rounded to f32 exactly as the instance matrix translation
 * was), so the permutation is today's; the record indices (instanceColor) and
 * `pos` itself are permuted (a shared bucket is re-sorted by every finalize).
 */
function _sortGpBucketBackToFront(im, n, cam, pos) {
  if (n < 2 || !pos) return;
  if (_gpSortIdx === null || _gpSortIdx.length < n) {
    const c = 1 << Math.ceil(Math.log2(Math.max(n, 256)));
    _gpSortIdx = new Uint32Array(c); _gpSortKey = new Float32Array(c);
    _gpSortCol = new Float32Array(c * 3); _gpSortPos = new Float32Array(c * 3);
  }
  const col = im.instanceColor.array;
  for (let i = 0; i < n; i++) {
    const dx = pos[i * 3] - cam.x, dy = pos[i * 3 + 1] - cam.y, dz = pos[i * 3 + 2] - cam.z;
    _gpSortKey[i] = dx * dx + dy * dy + dz * dz;
    _gpSortIdx[i] = i;
  }
  const idx = _gpSortIdx.subarray(0, n);
  const key = _gpSortKey;
  idx.sort((a, b) => key[b] - key[a]); // far first
  _gpSortCol.set(col.subarray(0, n * 3));
  _gpSortPos.set(pos.subarray(0, n * 3));
  for (let i = 0; i < n; i++) {
    const j = idx[i];
    if (j === i) continue;
    col.set(_gpSortCol.subarray(j * 3, j * 3 + 3), i * 3);
    pos.set(_gpSortPos.subarray(j * 3, j * 3 + 3), i * 3);
  }
}

/** ?gpuParticles: publish a gpu bucket — count + the record-index upload only (the matrix is a dummy). */
function _publishGpBucket(im, n) {
  im.count = n;
  const c = im.instanceColor;
  if (particleUploadRangeEnabled()) { c.clearUpdateRanges(); c.addUpdateRange(0, n * c.itemSize); }
  c.needsUpdate = true;
}

// Buckets are keyed by gfxobj (⇒ shared geometry + texture), NOT by emitter.
// Measured at Cragstone: 2182 live static emitters holding 8492 particles —
// ~4 particles each. A per-EMITTER bucket therefore collapses only ~4 draws
// into 1 and still pays one draw per on-screen emitter (measured: 808 → 476).
// Bucketing by gfxobj instead lets every torch/brazier in the town share ONE
// draw. Each tick the manager rewrites every bucket from scratch (reset →
// append live particles of every non-culled emitter → finalize), which also
// makes RP6 culling free: a culled emitter simply contributes no instances,
// so no per-bucket visibility bookkeeping is needed.
const _INST_BUCKET_MIN_CAP = 256;
// Consecutive empty ticks before an idle bucket is reaped. A bucket that
// `_growBucket` doubled to thousands of slots keeps those matrix/colour buffers
// forever once its last emitter despawns, and `_finalizeInstBuckets`' old
// `count === 0 && n === 0 → continue` never removed it. ~3 s @60fps — long
// enough that a briefly-empty emitter set doesn't thrash the realloc.
const _INST_BUCKET_IDLE_TICKS = 180;

// ?particleUploadRange (2026-10-20, improvement hunt main-thread-3 / gl-driver-4 /
// entities-fx-4; DEFAULT ON, `=off`/`0`/`false`/`no` escape) — upload only the
// DRAWN span of a bucket's instance buffers.
// Both finalize paths (SharedAlphaBuckets.finalize, _finalizeInstBuckets) set
// instanceMatrix/instanceColor.needsUpdate with no update range, and three r184
// WebGLAttributes.updateBuffer then sends `gl.bufferSubData(target, 0, array)` —
// the WHOLE capacity (≥ `_INST_BUCKET_MIN_CAP` = 256 slots × 76 B = 19.5 KB per
// bucket per frame; `_growBucket` doubles and never shrinks while the bucket
// lives) even when n = 4. A parked bucket (count → 0) also flagged one more
// full upload just to draw nothing. ON: before each needsUpdate the range is
// re-set to `[0, n × itemSize)` (three clears ranges after every ranged upload,
// so they are re-added each tick, and clearUpdateRanges first so the shared
// buckets' several finalizes per frame don't stack them), the park sets
// count = 0 only, and fresh bucket buffers get the DynamicDraw usage hint the
// sibling FX buffers carry (particle_fx_kids.js, fx_ribbons.js, fx_showcase.js,
// animated_scenery.js). Pixel-identical: drawElementsInstanced(count) never
// reads an instance at or past count, every write (setMatrixAt/setColorAt, the
// ?fxMotion bottom row, the back-to-front sort) stays inside [0, n), and every
// upload therefore covers what is drawn when it happens. A fresh buffer (new
// bucket, `_growBucket`'s replacement, a context restore) still gets its full
// initial `gl.bufferData` — three's createBuffer ignores update ranges. The
// fx glow twins share these attribute objects (fx_glow_effect.js _twin), so
// they ride the same one upload. `=off` restores the old GL call stream exactly
// (full uploads, park upload, STATIC_DRAW). Read once (memoised).
let _UPLOAD_RANGE_ON = null;
export function particleUploadRangeEnabled() {
  if (_UPLOAD_RANGE_ON === null) {
    try {
      const v = (new URLSearchParams(location.search).get("particleUploadRange") || "").trim().toLowerCase();
      _UPLOAD_RANGE_ON = !(v === "off" || v === "0" || v === "false" || v === "no");
    } catch (_) {
      _UPLOAD_RANGE_ON = true;
    }
  }
  return _UPLOAD_RANGE_ON;
}
/** Test/A-B seam (`null` re-reads the URL on next use). */
export function setParticleUploadRangeFlag(on) { _UPLOAD_RANGE_ON = on == null ? null : !!on; }

/** Publish a bucket's first `n` (> 0) instances: count + this tick's upload. */
function _publishBucket(im, n) {
  im.count = n;
  const m = im.instanceMatrix, c = im.instanceColor;
  if (particleUploadRangeEnabled()) {
    m.clearUpdateRanges();
    m.addUpdateRange(0, n * m.itemSize);
    if (c) { c.clearUpdateRanges(); c.addUpdateRange(0, n * c.itemSize); }
  }
  m.needsUpdate = true;
  if (c) c.needsUpdate = true;
}
/** Park a bucket dark (a stale count would keep drawing last tick's instances). */
function _parkBucket(im) {
  if (im.count === 0) return;
  im.count = 0;
  // ?particleUploadRange: nothing is drawn, so nothing needs uploading; the next
  // publish re-uploads [0, n) of whatever it then draws.
  if (!particleUploadRangeEnabled()) im.instanceMatrix.needsUpdate = true;
}
/** ?particleUploadRange: DynamicDraw hint on a FRESH bucket's buffers (before their first upload). */
function _markBucketDynamic(im) {
  if (!particleUploadRangeEnabled()) return;
  im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  if (im.instanceColor) im.instanceColor.setUsage(THREE.DynamicDrawUsage);
}

/** Grow a bucket's InstancedMesh in place (double until it fits). */
function _growBucket(bucket, need, scene) {
  let cap = bucket.im.instanceMatrix.count;
  while (cap < need) cap *= 2;
  const old = bucket.im;
  const im = new THREE.InstancedMesh(old.geometry, old.material, cap);
  im.count = 0;
  im.name = old.name;
  im.frustumCulled = false;
  im.matrixAutoUpdate = false;
  im.updateMatrix();
  im.userData = old.userData;
  // Interior particle layering (2026-08-04): the replacement is a FRESH
  // Object3D, so it starts on the default layer 0. Carrying `userData` over is
  // not enough — the mask is what the render pass reads. Without this an
  // indoor bucket silently fell back to the world layer the first time it
  // outgrew `_INST_BUCKET_MIN_CAP`, i.e. exactly when the effect got busy.
  im.layers.mask = old.layers.mask;
  // Same for the draw order (`?particleAlphaRetail` stamps the alpha buckets).
  im.renderOrder = old.renderOrder;
  im.setColorAt(0, _instColor.setRGB(1, 1, 1));
  _markBucketDynamic(im); // ?particleUploadRange (its first upload is the full bufferData)
  // CRITICAL: growth happens MID-TICK, after earlier emitters already wrote
  // `bucket.n` instances into the old buffer. `bucket.n` survives the swap, so
  // without carrying those writes over, slots [0, n) would render whatever the
  // fresh Float32Array holds. Mirrors animated_scenery.js:523.
  im.instanceMatrix.array.set(old.instanceMatrix.array);
  if (old.instanceColor && im.instanceColor) {
    im.instanceColor.array.set(old.instanceColor.array);
  }
  scene.add(im);
  try { old.parent?.remove(old); } catch (_) {}
  // Material + geometry are shared with the replacement — dispose ONLY the
  // old instance buffers.
  try { old.dispose?.(); } catch (_) {}
  bucket.im = im;
}

// =====================================================================
// A11-S4 (2026-06-12; DEFAULT ON since 2026-10-19, flipped ahead of its 1070
// eye test; `?particleDegrade=off` escape) — authored degrade
// radii folded into the RP6 predicate as an OR-term.
// =====================================================================
// Survey: docs/2026-06-11-unification-survey/agents/
// A11-particles-physics-scripts.md §3 row 7 (DIFF-ALGO) + §4 Stage S4;
// W5-REMAINDER row A11-S4 (class B — the wasm getter rides manifest v4).
//
// Retail: `ParticleEmitter::InitEnd` stamps `degrade_distance =
// CPhysicsPart::GetMaxDegradeDistance(part_storage[0])` (the part built
// from the emitter's hw GfxObj; 100.0 default when the GfxObj has no
// 0x11 degrade chain, acclient.c:331265+/:314372-314383), then
// `UpdateParticles` checks `ShouldDrawParticles(degrade_distance)` —
// camera distance beyond the radius → `SetNoDraw(1)` + freeze
// (timestamps only), auto-recover on re-entry
// (acclient.c:331097-331139, :317184-317199). Ours ported the fields
// but left them dead (`degradeDistance = Infinity`,
// particle_emitter.js ctor); RP6's frustum/220 m cap replaced the
// predicate wholesale, ignoring authored per-GfxObj radii.
//
// Stage S4 keeps RP6 as the perf SUPERSET and adds the authored radius
// as an OR-term in `_rp6ShouldCull`: the existing culled-path contract
// (visibility flip + lightweight stop/drain + full restore on
// re-entry) is observably the retail SetNoDraw+freeze+auto-recover.
//
//   - `=off`/`0`/`false`/`no` (the escape): `degradeDistance` stays
//     Infinity and the OR-term is gated out — byte-identical pre-flip
//     RP6 behavior.
//   - ON (the default; absent or any non-off value, incl. the old
//     `=retail`): `addEmitter` fire-and-forgets the wasm
//     `fetch_particle_degrade_distance(hwGfxObjId)` (ADDITIVE export,
//     rides manifest v4; typeof-guarded — a stale pkg/ soft-degrades
//     to RP6-only culling) and stamps the resolved meters onto
//     `emitter.degradeDistance` (the InitEnd analog). Values cached
//     per hwGfxObjId. The sky chain (`skyGlow`: the moon nebula sheets
//     and the storm lightning box on sky_dome.js's camera-following
//     anchor, ~40 m above the eye) is never stamped — same `skyGlow`
//     predicate that keeps it out of the shared alpha buckets — so a
//     small authored radius can never hide the sky.
//   - Retail compares the object's camera distance (CYpt) DIRECTLY to
//     the radius (no bounding-sphere slack, acclient.c:317195) — the
//     OR-term mirrors that on the anchor distance already computed for
//     the RP6 cap.

let _particleDegradeRetail = null;

/** Read `?particleDegrade` — DEFAULT ON (2026-10-19, ahead of its 1070 eye
 *  test); `off`/`0`/`false`/`no` (trimmed, any case) is the escape; absent or
 *  any other value (the old enable token `retail`, `on`) reads ON. Defensive —
 *  never throws; an unreadable URL resolves the default (ON). */
export function readParticleDegradeFlag(search) {
  try {
    const s =
      typeof search === "string"
        ? search
        : typeof window !== "undefined" && window.location
        ? window.location.search
        : "";
    const v = (new URLSearchParams(s).get("particleDegrade") || "").trim().toLowerCase();
    return !(v === "off" || v === "0" || v === "false" || v === "no");
  } catch (_) {
    return true;
  }
}

/** Cached flag accessor (parse once per page load). */
export function particleDegradeRetailOn() {
  if (_particleDegradeRetail === null) {
    _particleDegradeRetail = readParticleDegradeFlag();
  }
  return _particleDegradeRetail;
}

/** hwGfxObjId → meters (or in-flight Promise). Module-shared across
 *  both managers (world + statics) — the radius is a pure DAT fact. */
const _degradeDistanceCache = new Map();

let _degradeResolver = null;

/** Test seam / explicit wiring: install a `(hwGfxObjId) => Promise<number>`
 *  resolver. Absent, the default reads the curated
 *  `window.__hbWasm.fetch_particle_degrade_distance` surface. */
export function setParticleDegradeResolver(fn) {
  _degradeResolver = typeof fn === "function" ? fn : null;
}

/** Test seam — reset the cached flag + cache + resolver. */
export function _resetParticleDegradeForTest() {
  _particleDegradeRetail = null;
  _degradeResolver = null;
  _degradeDistanceCache.clear();
}

/**
 * Resolve (and cache) the authored degrade radius for one hw GfxObj.
 * Returns meters, or null when unresolvable (stale pkg / fetch error /
 * non-finite) — null means "leave `degradeDistance` at Infinity".
 */
async function _degradeDistanceFor(hwGfxObjId) {
  const key = hwGfxObjId >>> 0;
  if (key === 0) return null;
  if (_degradeDistanceCache.has(key)) {
    // Number or in-flight Promise — both await to the value.
    return _degradeDistanceCache.get(key);
  }
  const fn =
    _degradeResolver ??
    (typeof window !== "undefined"
      ? window.__hbWasm?.fetch_particle_degrade_distance
      : null);
  if (typeof fn !== "function") return null; // stale pkg — soft-degrade
  const inflight = (async () => {
    try {
      const v = Number(await fn(key));
      return Number.isFinite(v) && v > 0 ? v : null;
    } catch (_) {
      return null;
    }
  })();
  _degradeDistanceCache.set(key, inflight);
  const v = await inflight;
  _degradeDistanceCache.set(key, v);
  return v;
}
// Module scratches — never escape _rp6ShouldCull(). Mirrors the
// `_scratch*` allocation-avoidance convention used across scene3d.
const _rp6Mvp = new THREE.Matrix4();
const _rp6Frustum = new THREE.Frustum();
const _rp6Sphere = new THREE.Sphere();
const _rp6WorldPos = new THREE.Vector3();

/**
 * Set `visible` on an emitter's OCCUPIED slot meshes (`parts[i]` non-null);
 * free slots are already invisible and must stay so. Reads before writing, so
 * re-asserting an unchanged state costs a compare and dirties nothing.
 * The one place RP6's cull decision reaches the meshes — see tick().
 */
function _setPartsVisible(emitter, visible) {
  const parts = emitter.parts;
  if (!parts || !parts.length) return;
  for (let i = 0; i < parts.length; i++) {
    const m = parts[i];
    if (m && m.visible !== visible) m.visible = visible;
  }
}

/** Resolve the active camera off the existing liveScene3d global. */
function _rp6ResolveCamera() {
  if (typeof window === "undefined") return null;
  const ls = window.liveScene3d;
  if (!ls) return null;
  return ls.cameraSwitcher?.activeCamera ?? ls.camera ?? null;
}

/**
 * Build the frustum from the active camera into the module scratch.
 * Returns the camera (for the distance test) or null when no camera /
 * the camera lacks the matrices we need (bail-open → cull nothing).
 */
function _rp6PrepareFrustum() {
  const camera = _rp6ResolveCamera();
  if (
    !camera ||
    !camera.projectionMatrix ||
    !camera.matrixWorldInverse ||
    !camera.position
  ) {
    return null;
  }
  // RP6 (2026-06-08): refresh the camera's world matrices BEFORE reading
  // matrixWorldInverse. The particle tick runs in entityManager.tick(),
  // which fires AFTER cameraSwitcher.tick() (which only sets
  // camera.position + lookAt → local matrix/quaternion) but BEFORE
  // renderer.render() (which is what normally recomputes matrixWorld /
  // matrixWorldInverse). Without this refresh the frustum ORIENTATION
  // would reflect LAST frame's render pose, so a fast camera rotation
  // could transiently cull an emitter that is actually on-screen for up
  // to ~recheckInterval frames. (The distance gate is unaffected — it
  // reads camera.position directly, which is already current.) This is
  // the same convention csm.js:294 uses when reading camera matrices
  // outside the render phase. Camera.updateMatrixWorld() refreshes both
  // matrixWorld and matrixWorldInverse from the now-current local matrix.
  if (typeof camera.updateMatrixWorld === "function") {
    camera.updateMatrixWorld();
  }
  // MVP = projection · viewInverse. Same composition cells.js:759 uses.
  _rp6Mvp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  // `?reversedZ=on`: reversed projection ⇒ swapped near/far plane extraction
  // (camera.reversedDepth is false on the log buffer — identical call).
  _rp6Frustum.setFromProjectionMatrix(_rp6Mvp, camera.coordinateSystem, camera.reversedDepth === true);
  return camera;
}

// =====================================================================
// Camera-facing billboard (2026-06-24) — Visual-Behavior Suite Phase 3.
// =====================================================================
// Synthesized sprite emitters (emitterInfo.billboard === true) render FLAT
// planar quad GfxObjs — sparkleStar 0x010010F9 etc. are zero-thickness ~0.29 m
// quads (DAT-confirmed via obj-export). A fixed-orientation Still/LocalVelocity
// particle shows such a quad EDGE-ON (≈0 projected pixels) from perpendicular
// camera azimuths — the "particles attach + tick but draw no pixels" symptom
// (HANDOFF-phase3-particle-render Bug 3). After each on-screen emitter's
// updateParticles(), face every live part toward the active camera.
//
// CORRECTION (2026-07-28): this block used to claim "retail does NOT
// billboard". That is FALSE — retail's face-camera path just lives in the
// PART DRAW pipeline, not the particle system. Every CPhysicsPart consults
// its GfxObj's 0x11 GfxObjDegradeInfo chain each frame:
//   CPhysicsPart::UpdateViewerDistance (acclient.c:315097) computes
//   `viewer_heading` (viewer → part line, normalized) and calls
//   GfxObjDegradeInfo::get_degrade (acclient.c:332356), which yields the
//   distance band's `degrade_mode`; CPhysicsPart::calc_draw_frame
//   (acclient.c:315066) then rewrites ONLY the draw frame:
//     mode 1 → draw_pos = pos (no reorientation)
//     mode 2 → Frame::set_vector_heading(draw frame, viewer_heading)
//              (acclient.c:357668: yaw+pitch aim local +Y along the
//              viewer line, roll pinned to 0 — full billboard)
//     mode 3/4/5 → Frame::rotate_around_axis_to_vector(axis 0/1/2)
//              (acclient.c:357520: keep local X/Y/Z, rotate about it so
//              the retail prev[] axis — Z/X/Y respectively — points
//              down the viewer line — axis-constrained billboard)
// DAT survey (2026-07-28, all 2051 ParticleEmitters in client_portal.dat →
// 341 unique hw GfxObjs → 238 with a degrade chain): band-0 modes are
// 154x mode 2, 21x mode 5, 63x mode 1. The Sho lantern / torch glow
// (0x32000829 → hw 0x010016FD → 0x11000126) is mode 2; the wall-torch flame
// tongue (0x3200002F → 0x01001689 → 0x11000127) and the water-golem spray
// (0x3200048E/F → 0x01001BBE → 0x11000985) are mode 5 — the 2026-07-28 live
// check used the lantern and the golem. (This note used to call 0x32000829
// and 0x3200002F the "Nanto waterfall sheet" and "its base mist";
// data/particle-fx-catalog.json files them as a torch/candle glow and a wall
// torch.) The waterfalls themselves — Nanto's Blue Ghost Falls (LB 0xE43D)
// and Cragstone Falls (0xB6A3) spouts 0x32000031, the Cataracts of Sabella /
// Timaru spouts 0x320004A4, the tall falls 0x320004A2 + streaks 0x320004A3,
// the pool mist curtains 0x3200000C — draw their sheets on hw 0x0100109E
// (→ 0x11000400) and their streaks/mist on 0x0100141C (→ 0x110003B0): both
// band-0 mode 2, max degrade distance 392 m. All these quads
// are authored in the local X–Z plane (normal −Y), so without the
// reorientation they render EDGE-ON from perpendicular azimuths — the
// system-wide "particles look flat from the side" defect (waterfalls,
// water golems, flames — the url-flags.md "retail flame 0x32 slivers"
// follow-up is this same root cause). `_billboardEmitterRetail` below
// applies modes 2-5 to DAT-replay emitters whose hw GfxObj carries a
// degrade chain (resolved once per gfxobj via `_billboardModeFor`); the
// POJO `billboard === true` synthesized path is unchanged. Both write
// ONLY the render transform (mesh.quaternion) — VFX invariant respected.
// `?particleBillboard=off` disables BOTH paths for an A/B eye-test.
const BILLBOARD_DISABLED = (() => {
  try {
    if (typeof window === "undefined" || !window.location) return false;
    return new URLSearchParams(window.location.search)
      .get("particleBillboard")?.toLowerCase() === "off";
  } catch (_) {
    return false;
  }
})();

// Module scratches — never escape _billboardEmitter() / _billboardLocalNormal().
const _bbCamWorld = new THREE.Vector3();
const _bbMeshWorld = new THREE.Vector3();
const _bbDir = new THREE.Vector3();
const _bbParentQuat = new THREE.Quaternion();
const _bbNormal = new THREE.Vector3();
const _bbVa = new THREE.Vector3();
const _bbVb = new THREE.Vector3();
const _bbVc = new THREE.Vector3();
const _bbAB = new THREE.Vector3();
const _bbAC = new THREE.Vector3();

/**
 * Local-space face normal of a (flat) particle quad, computed once from the
 * first non-degenerate triangle and cached on geometry.userData. Robust against
 * a missing/zeroed normal attribute (we derive it from positions). Returns a
 * unit Vector3 (the cached instance — treat read-only) or null if the geometry
 * has fewer than 3 usable vertices.
 */
function _billboardLocalNormal(geometry) {
  if (!geometry) return null;
  const ud = geometry.userData || (geometry.userData = {});
  if (ud.__bbNormal !== undefined) return ud.__bbNormal;
  const pos = geometry.getAttribute && geometry.getAttribute("position");
  if (!pos || pos.count < 3) { ud.__bbNormal = null; return null; }
  for (let i = 0; i + 2 < pos.count; i++) {
    _bbVa.fromBufferAttribute(pos, i);
    _bbVb.fromBufferAttribute(pos, i + 1);
    _bbVc.fromBufferAttribute(pos, i + 2);
    _bbAB.subVectors(_bbVb, _bbVa);
    _bbAC.subVectors(_bbVc, _bbVa);
    const n = new THREE.Vector3().crossVectors(_bbAB, _bbAC);
    if (n.lengthSq() > 1e-12) {
      n.normalize();
      ud.__bbNormal = n;
      return n;
    }
  }
  ud.__bbNormal = null;
  return null;
}

/**
 * Orient every live part of a billboard emitter so its quad faces the camera.
 * Aligns the quad's local face normal to the per-part→camera direction,
 * expressed in the part's PARENT space (the meshes live under worldRoot's
 * -π/2-about-X group, so the world direction is mapped back through the
 * parent's world quaternion). Roll is left free (shortest-arc) — fine for the
 * radially-symmetric sprites this serves; materials are DoubleSide so the normal
 * sign is irrelevant. Camera world position is read off `camera.position`, which
 * cameraSwitcher.tick() has already made current this frame (same convention as
 * RP6's distance gate).
 */
export function _billboardEmitter(emitter, camera, scene) {
  const parts = emitter.parts;
  if (!parts || !parts.length || !camera || !camera.position) return;
  _bbCamWorld.copy(camera.position);
  const sc = scene || emitter._scene || null;
  if (sc && sc.matrixWorld) {
    _bbSceneInv.copy(sc.matrixWorld).invert();
    _bbCamLocal.copy(camera.position).applyMatrix4(_bbSceneInv);
  } else {
    // Fallback if no scene: convert Three Y-up to AC Z-up (x_ac = x_three, y_ac = -z_three, z_ac = y_three)
    _bbCamLocal.set(camera.position.x, -camera.position.z, camera.position.y);
  }
  for (let i = 0; i < parts.length; i++) {
    const mesh = parts[i];
    if (!mesh || !mesh.visible) continue;
    const nLocal = _billboardLocalNormal(mesh.geometry);
    if (!nLocal) continue;
    const parent = mesh.parent;
    if (parent && parent.matrixWorld) {
      _bbMeshWorld.copy(mesh.position).applyMatrix4(parent.matrixWorld);
      _bbDir.subVectors(_bbCamWorld, _bbMeshWorld);
      if (_bbDir.lengthSq() < 1e-10) continue;
      _bbDir.normalize();
      if (parent && parent.getWorldQuaternion) {
        parent.getWorldQuaternion(_bbParentQuat).invert();
        _bbDir.applyQuaternion(_bbParentQuat).normalize();
      }
    } else {
      // Scene-detached carrier mesh (instanced path): mesh.position is in scene-local (AC Z-up) space.
      // Subvectors camera in scene-local space and mesh.position so billboard is oriented correctly, not sideways.
      if ((typeof globalThis !== "undefined" && globalThis.__hbRustParityHarness) ||
          (typeof rustParticlesEnabled === "function" && rustParticlesEnabled())) {
        _bbMeshWorld.copy(mesh.position);
        _bbDir.subVectors(_bbCamWorld, _bbMeshWorld);
      } else {
        _bbDir.subVectors(_bbCamLocal, mesh.position);
      }
      if (_bbDir.lengthSq() < 1e-10) continue;
      _bbDir.normalize();
    }
    _bbNormal.copy(nLocal);
    mesh.quaternion.setFromUnitVectors(_bbNormal, _bbDir);
  }
}

// Retail deg_mode facing (2026-07-28) — see the header block above for the
// decomp trail and DAT survey. Module-level scratches + a per-gfxobj mode
// cache shared by both managers (statics + entities); the mode is DAT data
// keyed by hw GfxObj id, so cross-manager sharing is byte-safe.
const _bbSceneInv = new THREE.Matrix4();
const _bbBasis = new THREE.Matrix4();
const _bbCamLocal = new THREE.Vector3();
const _bbKeep = new THREE.Vector3();
const _bbAim = new THREE.Vector3();
const _bbThird = new THREE.Vector3();

/** hwGfxObjId → band-0 degrade_mode (0 = none/mode-1). Value may transiently
 *  be the in-flight Promise, mirroring `_degradeDistanceCache`. */
const _billboardModeCache = new Map();

/** Test seam. */
export function _resetParticleBillboardModeForTest() {
  _billboardModeCache.clear();
}

/**
 * Resolve (and cache) the retail facing mode for one hw GfxObj: walk
 * GfxObj.did_degrade (supplied by the manager's `degradeInfoFactory`, which
 * wraps the byte-level `wasmExports.fetchModelDidDegrades` — NOT the
 * fetchBuildingPlacement ModelMesh `.didDegrade` getter, which is not
 * populated on that path) → `window.__hbWasm.fetch_gfx_obj_degrade_info`
 * (0x11 record JSON) →
 * band-0 `degrade_mode`. Returns 2-5, or 0 for "leave orientation alone"
 * (no chain / mode 1 / stale pkg / any failure — all soft-off). Retail picks
 * the band by camera distance, but for particle gfxobjs every band past 0 is
 * `gfxobj_id 0` + mode 1 (= draw nothing; distance culling is RP6 +
 * ?particleDegrade's job), so band 0 IS the facing authority.
 */
async function _billboardModeFor(hwGfxObjId, degradeInfoFactory) {
  const key = hwGfxObjId >>> 0;
  if (_billboardModeCache.has(key)) {
    // May be a resolved number OR an in-flight Promise — await handles both.
    return _billboardModeCache.get(key);
  }
  const inflight = (async () => {
    const did = ((await degradeInfoFactory(key)) ?? 0) >>> 0;
    if (!did) return 0;
    const fn =
      typeof window !== "undefined"
        ? window.__hbWasm?.fetch_gfx_obj_degrade_info
        : undefined;
    if (typeof fn !== "function") return 0; // stale pkg — soft-off
    const parsed = JSON.parse(await fn(did));
    const m = (parsed?.degrades?.[0]?.degrade_mode ?? 0) | 0;
    return m >= 2 && m <= 5 ? m : 0;
  })().catch(() => 0);
  _billboardModeCache.set(key, inflight);
  const v = await inflight;
  _billboardModeCache.set(key, v);
  return v;
}

/**
 * Retail CPhysicsPart::calc_draw_frame (acclient.c:315066) for one emitter's
 * live parts. All math runs in `scene`-local space (`_scene` = the AC-axes
 * Z-up group both the attached per-mesh path and the detached instanced-path
 * carrier meshes position in — see `_appendInstances`), which is exactly
 * retail's world frame, so world-up is (0,0,1) as in the decomp.
 *
 * dir = normalize(part − viewer): retail's `viewer_heading` points down the
 * viewer→part line (Position::get_offset(&Render::viewer_pos, …, &pos) in
 * UpdateViewerDistance). Mode 2 aims local +Y along it with roll 0
 * (Frame::set_vector_heading), which turns the authored −Y front face of the
 * X–Z-plane quads toward the camera. Modes 3/4/5 keep the part's local X/Y/Z
 * and rotate about it so the retail prev[] axis (Z/X/Y) chases the viewer
 * line (Frame::rotate_around_axis_to_vector). Degenerate projections skip
 * the part (retail's normalize_check_small fallback keeps the prior axis —
 * same visual result: orientation unchanged this frame).
 *
 * Writes mesh.quaternion ONLY (render transform; picked up by both the
 * per-mesh path and `_appendInstances`' `m.updateMatrix()` read-back).
 */
function _billboardEmitterRetail(emitter, camera, mode, scene) {
  const parts = emitter.parts;
  if (!parts || !parts.length || !camera || !camera.position) return;
  if (scene && scene.matrixWorld) {
    _bbSceneInv.copy(scene.matrixWorld).invert();
    _bbCamLocal.copy(camera.position).applyMatrix4(_bbSceneInv);
  } else {
    _bbCamLocal.copy(camera.position);
  }
  for (let i = 0; i < parts.length; i++) {
    const mesh = parts[i];
    if (!mesh || !mesh.visible) continue;
    _bbDir.subVectors(mesh.position, _bbCamLocal);
    if (_bbDir.lengthSq() < 1e-10) continue;
    _bbDir.normalize();
    if (mode === 2) {
      // Full billboard: aim +Y = dir, roll 0 (local Z stays closest to up).
      _bbAim.set(0, 0, 1).addScaledVector(_bbDir, -_bbDir.z); // up ⊥ dir
      if (_bbAim.lengthSq() < 1e-10) continue; // viewer line ∥ up
      _bbAim.normalize(); // local Z
      _bbThird.crossVectors(_bbDir, _bbAim); // X = Y × Z
      _bbBasis.makeBasis(_bbThird, _bbDir, _bbAim);
      mesh.quaternion.setFromRotationMatrix(_bbBasis);
      continue;
    }
    // Modes 3/4/5: keep the CURRENT local X/Y/Z axis, aim prev[] axis.
    // (Mode 5's kept Z never changes across our own writes, so reading the
    // axis back from mesh.quaternion is stable frame-over-frame.)
    if (mode === 5) _bbKeep.set(0, 0, 1);
    else if (mode === 4) _bbKeep.set(0, 1, 0);
    else _bbKeep.set(1, 0, 0);
    _bbKeep.applyQuaternion(mesh.quaternion).normalize();
    _bbAim.copy(_bbDir).addScaledVector(_bbKeep, -_bbDir.dot(_bbKeep));
    if (_bbAim.lengthSq() < 1e-10) continue; // viewer line ∥ kept axis
    _bbAim.normalize();
    _bbThird.crossVectors(_bbAim, _bbKeep);
    if (mode === 5) {
      // keep Z, aim Y; X = Y × Z
      _bbBasis.makeBasis(_bbThird, _bbAim, _bbKeep);
    } else if (mode === 4) {
      // keep Y, aim X; Z = X × Y
      _bbBasis.makeBasis(_bbAim, _bbKeep, _bbThird);
    } else {
      // mode 3: keep X, aim Z; Y = Z × X
      _bbBasis.makeBasis(_bbKeep, _bbThird, _bbAim);
    }
    mesh.quaternion.setFromRotationMatrix(_bbBasis);
  }
}

/**
 * Should this emitter be culled (skip the expensive updateParticles())
 * for the current camera? Conservative: only true when the WHOLE
 * sortingSphere is outside the frustum AND/OR beyond the distance cap.
 *
 * @param {import("./particle_emitter.js").ParticleEmitter} emitter
 * @param {THREE.Object3D|{position:THREE.Vector3}} camera prepared via _rp6PrepareFrustum
 * @returns {boolean}
 */
function _rp6ShouldCull(emitter, camera) {
  const radius = rp6CullSphere(emitter, _rp6WorldPos);
  if (radius < 0) return false; // no anchor / no position → don't cull (bail open)

  // Distance cap — measured anchor-to-camera, slackened by the sphere
  // radius so a large-radius emitter near the cap edge isn't culled
  // while part of its reach is still in range. ?rp6DegradeCap: the cap is
  // the emitter's own authored degrade distance when that is further than
  // `_RP6.maxDistance` (rp6DistanceCap; the OR-term below still culls at it).
  const dx = _rp6WorldPos.x - camera.position.x;
  const dy = _rp6WorldPos.y - camera.position.y;
  const dz = _rp6WorldPos.z - camera.position.z;
  const distSq = dx * dx + dy * dy + dz * dz;
  emitter._camDistSq = distSq;
  const slack = rp6DistanceCap(emitter) + radius;
  if (distSq > slack * slack) return true;

  // A11-S4 (?particleDegrade, default ON; `=off` escape) — authored per-GfxObj degrade
  // OR-term: retail ShouldDrawParticles culls when the object's camera
  // distance exceeds `degrade_distance` (direct compare, no sphere
  // slack — acclient.c:317195 `CYpt > i_fDegradeDistance`); the culled
  // path's freeze + visibility flip + re-entry restore is the
  // SetNoDraw/degraded_out contract (acclient.c:331097-331139). Gated
  // on the flag AND a finite stamp so `=off` (ctor Infinity) is
  // inert; RP6 frustum/cap above stays the superset.
  if (
    (particleDegradeRetailOn() || emitter._forceDegrade === true) &&
    Number.isFinite(emitter.degradeDistance) &&
    distSq > emitter.degradeDistance * emitter.degradeDistance
  ) {
    return true;
  }

  // Frustum test on the bounding sphere. intersectsSphere is true when
  // ANY part of the sphere is inside → we cull only when it is FALSE
  // (the whole sphere is outside every plane).
  _rp6Sphere.center.copy(_rp6WorldPos);
  _rp6Sphere.radius = radius;
  return !_rp6Frustum.intersectsSphere(_rp6Sphere);
}

// ?rp6TrueSphere (2026-10-16, DEFAULT ON; `=off` escape) — the cull sphere
// bounds what the emitter DRAWS. It was centred on the rig/anchor ORIGIN with
// the particles' travel radius plus the static hook offset, so a part-anchored
// emitter's own part frame (the "dynamic per-part offset … not composed here")
// and the sprites' size were both outside it. That is most of a portal: the
// purple swirl rides part 0 posed 1.4 m up in 5x-scaled 1.4 m layers, and a
// destroyed portal's sputters ride parts up to 3 m up behind a 0.9 m sphere on
// the ground — so whenever the portal's foot left the frame (walking up to it,
// the camera pitching) its swirl was culled and popped back as the foot came
// back. ON: the centre is the part frame the emitter rides (`partFrames`,
// entity rigs and the static anchors alike) and the radius adds the reach of
// one sprite — the GfxObj's bounding radius times the largest scale a particle
// takes (retail clamps to [0.1, 10]). Only ever widens the sphere: an emitter
// can only stay live longer, never be culled where it was not before.
let _RP6_TRUE_SPHERE_ON = null;
export function rp6TrueSphereEnabled() {
  if (_RP6_TRUE_SPHERE_ON === null) {
    try {
      const v = (new URLSearchParams(location.search).get("rp6TrueSphere") || "").toLowerCase();
      _RP6_TRUE_SPHERE_ON = !(v === "off" || v === "0" || v === "false" || v === "no");
    } catch (_) {
      _RP6_TRUE_SPHERE_ON = true;
    }
  }
  return _RP6_TRUE_SPHERE_ON;
}
/** Test/A-B seam (`null` re-reads the URL on next use). */
export function setRp6TrueSphereFlag(on) { _RP6_TRUE_SPHERE_ON = on == null ? null : !!on; }

// ?rp6TravelReach (2026-10-19, DEFAULT ON; `=off`/`0`/`false`/`no` escape) — the
// cull sphere covers how far the particles actually TRAVEL. Its travel term was
// the retail sorting radius, max(maxOffset, maxA·lifespan), where maxA is only
// A's random multiplier and gravity B never enters, so a waterfall spout's
// sheets — thrown 20-37 m out and falling 25-90 m — sat outside a 12-18 m
// sphere round the lip: look at the falling water or the pool without the lip
// in frame and RP6 hid AND froze the whole fall (a node probe with the real
// manager and the six retail waterfall emitters: hidden in 17-31% of close
// views with water on screen). ON: the travel term is the larger of the
// sorting radius and `info.cullReach` (particle_emitter_info.js
// `particleTravelBound`: the per-ParticleType bound from particle.js's own
// motion terms), a parentOffset that an Implode multiplies by C is scaled by
// `info.cullOffsetGain`, and the sprite reach is measured from the PARTICLE
// ORIGIN (`_gfxOriginRadius`) instead of the quad's own centre — the streak and
// mist quads (0x0100141C) hang 0..2 m above their origin, ×10 scale. Only ever
// widens the sphere. Retail has no emitter frustum cull at all
// (ParticleEmitter::UpdateParticles, acclient.c:331097).
let _RP6_TRAVEL_REACH_ON = null;
export function rp6TravelReachEnabled() {
  if (_RP6_TRAVEL_REACH_ON === null) {
    try {
      const v = (new URLSearchParams(location.search).get("rp6TravelReach") || "").trim().toLowerCase();
      _RP6_TRAVEL_REACH_ON = !(v === "off" || v === "0" || v === "false" || v === "no");
    } catch (_) {
      _RP6_TRAVEL_REACH_ON = true;
    }
  }
  return _RP6_TRAVEL_REACH_ON;
}
/** Test/A-B seam (`null` re-reads the URL on next use). */
export function setRp6TravelReachFlag(on) { _RP6_TRAVEL_REACH_ON = on == null ? null : !!on; }

// ?rp6DegradeCap (2026-10-19, DEFAULT ON; `=off`/`0`/`false`/`no` escape) — an
// emitter whose stamped degrade distance (`?particleDegrade`, the hw GfxObj's
// GetMaxDegradeDistance) is beyond the 220 m RP6 cap draws out to that distance,
// as retail does (CPhysicsObj::ShouldDrawParticles, acclient.c:317184, compares
// the camera distance with it and nothing else). Every waterfall GfxObj
// (sheets 0x0100109E, streaks/mist 0x0100141C) carries 392 m, so beyond ~234 m
// the falls drew nothing — at the Cataracts of Sabella portal drop 30 of the 65
// spouts within 392 m. Emitters at or under 220 m are untouched; `=off` keeps
// the flat cap.
let _RP6_DEGRADE_CAP_ON = null;
export function rp6DegradeCapEnabled() {
  if (_RP6_DEGRADE_CAP_ON === null) {
    try {
      const v = (new URLSearchParams(location.search).get("rp6DegradeCap") || "").trim().toLowerCase();
      _RP6_DEGRADE_CAP_ON = !(v === "off" || v === "0" || v === "false" || v === "no");
    } catch (_) {
      _RP6_DEGRADE_CAP_ON = true;
    }
  }
  return _RP6_DEGRADE_CAP_ON;
}
/** Test/A-B seam (`null` re-reads the URL on next use). */
export function setRp6DegradeCapFlag(on) { _RP6_DEGRADE_CAP_ON = on == null ? null : !!on; }

// ?rp6Stagger (2026-10-20, improvement hunt entities-fx-2; DEFAULT ON;
// `=off`/`0`/`false`/`no` escape) — spread the RP6 re-check over the interval.
// Every emitter in a manager was re-checked on the SAME tick
// (`_rp6Frame % interval === 0`), and the statics live in one manager: ~5,000
// part-anchored drizzle emitters at Linvak Tukal landed one 6-8 ms lump on
// every 6th frame (laptop node bench). ON: emitter `id` re-checks when
// `(_rp6Frame + id) % interval === 0`, so each tick carries ~1/interval of
// them. Each emitter still re-checks exactly once per interval, so the
// re-entry/cull latency window (0..interval-1 ticks) is unchanged; what moves
// is WHICH tick inside it a given emitter's cull flip lands on. The frustum is
// then built every tick (one matrix multiply + six planes). Under
// ?particleTickOnce's halved interval (a deduplicated second driver) the phase
// is `id >> 1`, so the re-check lands on the same FRAME the double tick's
// `(_rp6Frame + id)` phase did (tests/particle_tick_once.test.mjs lock 3).
let _RP6_STAGGER_ON = null;
export function rp6StaggerEnabled() {
  if (_RP6_STAGGER_ON === null) {
    try {
      const v = (new URLSearchParams(location.search).get("rp6Stagger") || "").trim().toLowerCase();
      _RP6_STAGGER_ON = !(v === "off" || v === "0" || v === "false" || v === "no");
    } catch (_) {
      _RP6_STAGGER_ON = true;
    }
  }
  return _RP6_STAGGER_ON;
}
/** Test/A-B seam (`null` re-reads the URL on next use). */
export function setRp6StaggerFlag(on) { _RP6_STAGGER_ON = on == null ? null : !!on; }

/**
 * The RP6 distance cap for one emitter: `_RP6.maxDistance`, raised to the
 * emitter's own finite degrade distance under `?rp6DegradeCap` when that is
 * further (and the degrade term is live for it — `?particleDegrade` or a
 * `_forceDegrade` stamp, the same gate as the OR-term in `_rp6ShouldCull`).
 */
export function rp6DistanceCap(emitter) {
  const cap = _RP6.maxDistance;
  if (!rp6DegradeCapEnabled() || !emitter) return cap;
  const d = emitter.degradeDistance;
  if (!Number.isFinite(d) || !(d > cap)) return cap;
  if (!(particleDegradeRetailOn() || emitter._forceDegrade === true)) return cap;
  return d;
}

/**
 * The largest distance a drawn sprite reaches from its particle's centre:
 * the emitter GfxObj's bounding radius (stamped by addEmitter as
 * `_gfxRadius`) times the largest scale over its life — start/final scale
 * plus the random spread, clamped like retail (0.1..10). Cached on the
 * emitter; 0 when the geometry is unknown. `?rp6TravelReach`: measured from the
 * particle ORIGIN (`_gfxOriginRadius` = |bounding centre| + bounding radius),
 * which is where the particle position — and so the sphere's travel term — is.
 */
export function rp6SpriteReach(emitter) {
  if (typeof emitter._rp6Reach === "number") return emitter._rp6Reach;
  const r = rp6TravelReachEnabled() && Number.isFinite(emitter._gfxOriginRadius)
    ? emitter._gfxOriginRadius
    : emitter._gfxRadius;
  const info = emitter.info;
  let reach = 0;
  if (Number.isFinite(r) && r > 0 && info) {
    const rand = Math.abs(+info.scaleRand || 0);
    const clampScale = (v) => Math.min(10, Math.max(0.1, (Number.isFinite(v) ? v : 1) + rand));
    reach = r * Math.max(clampScale(info.startScale), clampScale(info.finalScale));
  }
  emitter._rp6Reach = reach;
  return reach;
}

/**
 * RP6's culling sphere for one emitter: writes the WORLD centre into `out`
 * and returns the radius (or -1 when the emitter has no usable anchor, which
 * the caller reads as "do not cull"). Shared with `__diag.portalEmitterState`
 * so the diagnostic tests the very sphere the cull used.
 */
export function rp6CullSphere(emitter, out) {
  const parent = emitter.parent;
  if (!parent) return -1;
  // PROJ-VIS (2026-10-05): never cull an emitter riding a ballistic projectile
  // (entities.js stamps `root.userData.__ballistic` at the flight seed). Its
  // anchor crosses the frustum in a fraction of a second while the cull flag
  // is only re-evaluated every `recheckInterval` ticks, and a culled emitter
  // emits NOTHING — for a world-space trail (is_parent_local=false) those
  // skipped births are permanent gaps in the trail. Projectile emitters are few
  // and short-lived, so the exemption costs ~nothing.
  if (parent.userData && parent.userData.__ballistic === true) return -1;

  const trueSphere = rp6TrueSphereEnabled();
  // World-space emitter origin. Entity rigs live under worldRoot
  // (rotated -π/2 about X), so the LOCAL parent.position is NOT in the
  // camera's space; compose up via getWorldPosition when available
  // (matches the entity tick-gate at entities.js:7073). Plain-POJO
  // parents (tests) fall back to their raw position. ?rp6TrueSphere: a
  // part-anchored emitter is centred on its PART (partFrames[i] is WORLD).
  const pi = emitter.partIndex;
  // ?frozenPartFast (2026-10-20, improvement hunt entities-fx-2; DEFAULT ON,
  // `=off` escape — reader in particle_emitter.js, documented in setup_rig.js).
  // The bf474c67 frozen-anchor read below is an else-if AFTER the
  // ?rp6TrueSphere part-frame branch, and every Setup static anchor carries
  // part frames (statics.js attachStaticPartFrames), so for the part-anchored
  // statics — 6,860 of 7,579 default-script hooks, all of Linvak's drizzle on
  // part 0 — it never fired: each recheck went through the partFrames proxy
  // (three updateWorldMatrix walks up to the Scene before setup_rig's frozen
  // read). A frozen anchor never moves (its subtree stopped auto-updating), so
  // its centre — part frame or matrixWorld, whichever branch picks it — is
  // computed once per emitter and copied after that. Keyed on the anchor, the
  // part index, the ?rp6TrueSphere branch and the anchor's `__scriptEpoch`
  // (statics.js bumps it on every park / teardown / rebuild claim; those
  // rebuild the emitters anyway, so a per-emitter cache dies with them).
  // Bit-identical: the cached value is the very float the branch computed.
  const pud = parent.userData;
  const frozenFast = !!pud && pud.__anchorFrozen === true && particleFrozenPartFastEnabled();
  const travelOn = rp6TravelReachEnabled();
  const fc = frozenFast ? emitter._rp6FrozenCentre : null;
  if (fc && fc.parent === parent && fc.pi === pi && fc.trueSphere === trueSphere
      && fc.travelOn === travelOn && fc.epoch === (pud.__scriptEpoch | 0)) {
    out.copy(fc.v);
    return fc.r;
  } else {
    const partFrame =
      trueSphere && pi !== -1 && (pi >>> 0) !== 0xffffffff && parent.partFrames
        ? parent.partFrames[pi]
        : null;
    if (partFrame && partFrame.position) {
      out.copy(partFrame.position);
    } else if (parent.userData && parent.userData.__anchorFrozen === true && parent.matrixWorld) {
      // ?staticAnchorFreeze (statics.js): a frozen static anchor's matrixWorld is
      // exact and constant; getWorldPosition would recompose its parent chain on
      // every call (3.6% of the main thread at Linvak Tukal, ~10k emitters).
      out.setFromMatrixPosition(parent.matrixWorld);
    } else if (typeof parent.getWorldPosition === "function") {
      parent.getWorldPosition(out);
    } else if (parent.position) {
      out.set(parent.position.x ?? 0, parent.position.y ?? 0, parent.position.z ?? 0);
    } else {
      return -1; // no position → bail open
    }
  }

  // The particles' travel from the anchor. Adding it to the frustum-test
  // radius is what keeps projectile-trajectory emitters live: a burst that
  // spawns at the anchor and flies outward stays "in" until its WHOLE
  // reachable sphere clears the frustum. The retail sorting radius
  // (InitEnd: max(maxOffset, maxA·lifespan)) under-reads it badly for
  // anything with gravity; ?rp6TravelReach takes the larger of it and the
  // per-type travel bound `info.cullReach` (particle_emitter_info.js).
  const info = emitter.info;
  let radius = info?.sortingSphere?.radius ?? 0;
  if (travelOn && Number.isFinite(info?.cullReach) && info.cullReach > radius) {
    radius = info.cullReach;
  }

  // RP6 (2026-06-08): a part-anchored emitter (isParentLocal / partIndex
  // >= 0) and any emitter with a non-zero parentOffset emits at a point
  // OFFSET from the sphere centre — a weapon tip, a far attachment on a large
  // rig. Inflate the test radius by the static offset magnitude so the sphere
  // conservatively covers the real anchor (only ever MORE conservative).
  // ?rp6TravelReach: an Implode multiplies that offset by C (cullOffsetGain).
  const off = emitter.parentOffset?.position;
  if (off && typeof off.length === "function") {
    const gain = travelOn && Number.isFinite(info?.cullOffsetGain) ? Math.max(1, info.cullOffsetGain) : 1;
    radius += off.length() * gain;
  }
  if (trueSphere) radius += rp6SpriteReach(emitter);
  if (frozenFast) {
    const c = fc || (emitter._rp6FrozenCentre = { v: new THREE.Vector3(), parent: null, pi: 0, trueSphere: false, travelOn: false, epoch: 0, r: 0 });
    c.v.copy(out);
    c.parent = parent;
    c.pi = pi;
    c.trueSphere = trueSphere;
    c.travelOn = travelOn;
    c.epoch = pud.__scriptEpoch | 0;
    c.r = radius;
  }
  return radius;
}

// ── ?additiveFogBlack live switch (2026-10-07) ────────────────────────────────
// Every manager (the instancing seam's `_instManagers` holds only opted-in ones).
// The walk covers each material an additive particle can render with: the
// per-slot clones (`partStorage`, drawn on the per-mesh path), this manager's
// instanced buckets, and the parked pool (re-applied anyway when a slot reuses
// it). The shared slot carrier (instanced slots) never renders and is skipped.
// Shared alpha buckets are never additive. Diagnostic only: new materials take
// the current mode in addEmitter.
const _allManagers = new Set();

// ── Film mode (2026-10-13, ?filmMode=on, DEFAULT OFF) ─────────────────────────
// Read-only enumeration + a take-scoped RP6 retune for scene3d/film/ (particle
// queries, safety). Nothing in the client calls either with the flag off.

/** Every live ParticleManager — a COPY of the module-private registry (the
 *  world manager from entities.js and the static one(s) from statics.js). */
export function allParticleManagers() {
  return [..._allManagers];
}

/**
 * Retune the RP6 cull that every manager reads live: `maxDistance` (metres,
 * > 0; the 220 m cap — `Infinity` drops the distance term) and
 * `recheckInterval` (ticks, an integer ≥ 1; 1 re-evaluates every tick, so no
 * emitter stays frozen after a cut). An omitted / null field is left as is;
 * an invalid value throws a RangeError and changes nothing. Returns the
 * PREVIOUS `{maxDistance, recheckInterval}` so the caller can restore it.
 */
export function setParticleCullConfig({ maxDistance, recheckInterval } = {}) {
  const prev = { maxDistance: _RP6.maxDistance, recheckInterval: _RP6.recheckInterval };
  const setDist = maxDistance !== undefined && maxDistance !== null;
  const setRecheck = recheckInterval !== undefined && recheckInterval !== null;
  if (setDist && !(typeof maxDistance === "number" && maxDistance > 0)) {
    throw new RangeError(`setParticleCullConfig: maxDistance must be a number > 0 (got ${maxDistance})`);
  }
  if (setRecheck && !(Number.isInteger(recheckInterval) && recheckInterval >= 1)) {
    throw new RangeError(`setParticleCullConfig: recheckInterval must be an integer >= 1 (got ${recheckInterval})`);
  }
  if (setDist) _RP6.maxDistance = maxDistance;
  if (setRecheck) _RP6.recheckInterval = recheckInterval;
  return prev;
}

function _forEachParticleMaterial(fn) {
  const seen = new Set();
  const visit = (mat, isBucket) => {
    if (!mat || seen.has(mat) || _isSlotCarrier(mat)) return;
    seen.add(mat);
    fn(mat, isBucket);
  };
  for (const mgr of _allManagers) {
    for (const [, e] of mgr.particleTable) {
      if (e._rustShell) continue; // ?rustParticles: no slot materials
      for (const m of (e.partStorage || [])) if (m) visit(m.material, false);
    }
    for (const b of mgr._instBuckets.values()) visit(b.im?.material, true);
    for (const pool of mgr._materialPool.values()) for (const mat of pool) visit(mat, false);
  }
}

/** Counts for the live check (`window.__additiveFogBlack()`). */
export function additiveFogDiag() {
  const out = {
    mode: additiveFogMode(), managers: _allManagers.size,
    materials: 0, unfogged: 0, fade: 0, stockFogged: 0,
    buckets: 0, bucketsUnfogged: 0, bucketsFade: 0, bucketsStockFogged: 0,
  };
  _forEachParticleMaterial((mat, isBucket) => {
    if (!isAdditiveParticleMaterial(mat)) return;
    const k = mat.fog !== true ? "unfogged" : additiveFogStateOf(mat) === "fade" ? "fade" : "stockFogged";
    out.materials++;
    out[k]++;
    if (isBucket) {
      out.buckets++;
      out[`buckets${k[0].toUpperCase()}${k.slice(1)}`]++;
    }
  });
  return out;
}

/** Switch every live additive particle material to `mode` in place (no reload). */
export function setAdditiveFogBlack(mode) {
  const m = setAdditiveFogMode(mode);
  _forEachParticleMaterial((mat) => { applyAdditiveParticleFog(mat, m); });
  return additiveFogDiag();
}

function _disposeMaterialIfOwned(mat) {
  if (!mat) return;
  const ud = mat.userData;
  if (!ud) return;
  if (ud.__cacheOwned === true && ud.__disposable === true) {
    // Programmer error: a cache material was tagged disposable at some
    // clone site that should have stayed cache-owned. Disposing would
    // free the shared GPU resource other emitters still reference.
    // Rate-limit to one log per material name — emitters cycle many
    // times per second and the spam swamps the console otherwise.
    const key = mat.name || "<unnamed>";
    if (!_doubleTagWarned.has(key)) {
      _doubleTagWarned.add(key);
      // eslint-disable-next-line no-console
      console.error(
        "[particle_manager/E3] _disposeMaterialIfOwned: material is BOTH __cacheOwned and __disposable —" +
          " refusing to dispose. Audit the clone site that produced it. (further occurrences for this name silenced)",
        { name: mat.name, userData: ud }
      );
    }
    return;
  }
  if (ud.__disposable !== true) return;
  try {
    mat.dispose();
  } catch (_) {}
}

// An instance bucket owns its instance attributes and material clones.
// Its geometry follows the lifetime of the source model (see _instGeometryFor).
function disposeBucket(im) {
  try { im.parent?.remove(im); } catch (_) {}
  try { im.material?.dispose?.(); } catch (_) {}
  try { im.userData?.__fxGlowMat?.dispose?.(); } catch (_) {}
  try { im.dispose?.(); } catch (_) {}
}

export class ParticleManager {
  /**
   * @param {object} opts
   * @param {() => void} [opts.disposeModels] Release geometry owned by the factories.
   * @param {THREE.Object3D} opts.scene Where active particle meshes are added.
   * @param {(hwGfxObjId:number) => Promise<THREE.BufferGeometry>|THREE.BufferGeometry} opts.geometryFactory
   * @param {(hwGfxObjId:number) => Promise<THREE.Material>|THREE.Material} opts.materialFactory
   */
  constructor(opts) {
    this._disposed = false;
    this._disposeModels = opts.disposeModels;
    this.nextEmitterId = 1;
    /** @type {Map<number, ParticleEmitter>} */
    this.particleTable = new Map();
    // PLIFECYCLE-3 (2026-10-08) — `(id, manager) => void`, called once per
    // emitter tick() removes because it FINISHED (stopped && no particles;
    // retail ParticleManager::UpdateParticles drops it from the per-object
    // table, acclient.c:329516-329520). owner_registry.js installs it so a
    // scoped handle unbinds and the owner's id map stops growing. Explicit
    // destroyParticleEmitter() does NOT fire it: those callers already clean
    // their own bookkeeping, and they call in while iterating it.
    this.onEmitterRemoved = null;
    this._scene = opts.scene;
    this._geometryFactory = opts.geometryFactory;
    this._materialFactory = opts.materialFactory;
    // Retail deg_mode facing (2026-07-28) — optional. Resolves a hw GfxObj id
    // to its `did_degrade` chain DID (0 = none). Callers read it off the same
    // wasm ModelMesh bundle the geometry factory decodes (`.didDegrade`), so
    // a stale pkg without the getter yields undefined → 0 → facing soft-off.
    this._degradeInfoFactory =
      typeof opts.degradeInfoFactory === "function" ? opts.degradeInfoFactory : null;
    // `?particleCellGate` (default ON, render-only) — optional `(cellId) => container`
    // into the EnvCell registry (statics.js passes `scene3d.cellContainers3d`).
    // Inert under `?particleCellGate=off`; a manager without a lookup is never gated.
    this._cellLookup = null;
    this.cellHiddenLastTick = 0;
    if (typeof opts.cellLookup === "function") this.setCellLookup(opts.cellLookup);
    // Opt-in per manager (see `particleInstancingEnabled`); still gated by the
    // URL flag, so a manager that opts in stays byte-identical until asked.
    this._instancing = opts.instancing === true;
    /** @type {Map<number, {im: THREE.InstancedMesh, n: number}>} gfxobj → bucket */
    this._instBuckets = new Map();
    // ?particleSharedAlpha: this tick's camera in WORLD space (shared buckets sort in their
    // own host scene's space).
    this._instSortCamWorld = null;
    // Diagnostic seam for the runtime A/B (see setParticleInstancingFlag). Only
    // the opted-in manager installs it, and it mutates nothing until called —
    // the URL flag still decides the initial state.
    if (this._instancing) _instManagers.add(this);
    // ?additiveFogBlack live switch: `window.__additiveFogBlack()` = counts,
    // `("retail" | "fade" | "off")` re-applies every manager's materials.
    _allManagers.add(this);
    if (typeof window !== "undefined") {
      window.__additiveFogBlack = (mode) => (mode === undefined ? additiveFogDiag() : setAdditiveFogBlack(mode));
    }
    if (this._instancing && typeof window !== "undefined") {
      const sum = (rs) => rs.reduce((a, r) => {
        for (const [k, v] of Object.entries(r)) a[k] = typeof v === "number" ? (a[k] || 0) + v : v;
        return a;
      }, { managers: rs.length });
      window.__setParticleInstancing = (on) => {
        setParticleInstancingFlag(on);   // future addEmitter calls follow suit
        return sum([..._instManagers].map((m) => m.setInstancing(on))); // existing emitters re-point now
      };
      window.__particleInstancingDiag = () => sum([..._instManagers].map((m) => m.instancingDiag()));
    }
    // RP6 (2026-06-08) — off-screen emitter culling. `_rp6Frame`
    // counts ticks so the frustum/distance set is only re-evaluated
    // every `_RP6.recheckInterval` ticks; between re-checks each
    // emitter keeps its cached `_rp6Culled` decision.
    this._rp6Frame = 0;
    // ?particleTickOnce — the rAF timestamp of the last `tickFrame` that
    // ticked, and whether a second driver was ever seen in one frame (see
    // the flag note: it halves the RP6 recheck interval to keep its cadence).
    this._frameTs = -1;
    this._frameDupDrivers = false;
    // Perf (2026-06-27) — per-slot material POOL. Each emitter slot needs its
    // OWN material instance (per-particle opacity lerps must not stomp
    // neighbours), so addEmitter() `baseMaterial.clone()`d up to maxParticles
    // materials PER emitter (1024 at high / 2048 at ultra) and dispose()'d
    // every one on teardown — ~0.5-2 MB of allocate/free churn per spell cast,
    // the GC source behind the sustained-combat cast stutter. Recycle them
    // instead: teardown parks disposable clones here keyed by gfxobj+blend
    // branch; addEmitter pops a free one before cloning. Safe because the
    // branch state (transparent/blending/depthWrite/alphaTest) and the
    // __cacheOwned/__disposable/__poolKey tags are FULLY re-applied on reuse,
    // and per-particle opacity is overwritten every frame — a recycled
    // material is indistinguishable from a fresh clone. Bounded per key so a
    // one-off oversized emitter can't pin GPU memory forever (overflow falls
    // through to the original dispose()).
    /** @type {Map<string, import('three').Material[]>} */
    this._materialPool = new Map();
    this._MATERIAL_POOL_MAX_PER_KEY = 512;
    // Tier 1 `?fxKids` — this manager's GPU children (created on first use) and
    // the per-tick switch (read once per tick, not per emitter).
    /** @type {ParticleFxKids|null} */
    this._kids = null;
    this._kidsOn = false;
    // ?rustParticles (default OFF): the Rust kernel for this manager's
    // instanced emitters, created on the first one (null = the JS path).
    // `_jsTable` then holds the emitters the JS loop still walks (per-mesh),
    // in table order; `_rustSeq` orders removals across both.
    this._rust = null;
    this._rustTried = false;
    this._jsTable = null;
    this._rustSeq = 0;
    // Test seam (tools/rust_parity/gen_particles.mjs): called with the tick
    // context right before the emitter loop. null = never.
    this._rustTickTap = null;
    this._rustSort = (im, n, cam) => this._rust.sortBucket(im, n, cam);
  }

  /** ?rustParticles: this manager's kernel bridge, created on first use (or null). */
  _rustBridge() {
    if (!this._rustTried) {
      this._rustTried = true;
      // `typeof`: test_particles.mjs concatenates the particle modules and
      // strips their imports, so the bridge may not exist (= the JS path).
      if (this._instancing && particleInstancingEnabled() && typeof createRustParticles === "function") {
        this._rust = createRustParticles(this, this._rustDeps());
        if (this._rust !== null) this._jsTable = new Map(this.particleTable);
        // Asked before boot published the wasm: try again next time (the
        // emitters added meanwhile stay on the JS loop via _jsTable).
        else if (typeof rustParticlesPending === "function" && rustParticlesPending()) this._rustTried = false;
      }
    }
    return this._rust;
  }

  /** The particle_manager internals the bridge drives (see scene3d/rust/particles.js). */
  _rustDeps() {
    return {
      rp6ShouldCull: _rp6ShouldCull,
      rp6CullSphere,
      emitterCellHidden: _emitterCellHidden,
      alphaMatSig: _alphaMatSig,
      sameWorld: _sameWorld,
      sharedAlphaBuckets,
      sharedFrameId: () => _sharedFrameId(),
      growBucket: _growBucket,
      ParticleFxKids,
      billboardLocalNormal: _billboardLocalNormal,
      rp6Stats: PARTICLE_RP6_STATS,
      rp6FlagSig: () => `${rp6TrueSphereEnabled() ? 1 : 0}${rp6TravelReachEnabled() ? 1 : 0}`,
      buildSlotMesh: (shell) => this._buildRustSlotMesh(shell),
    };
  }

  /**
   * ?rustParticles: a carrier-shaped slot mesh for a Rust-owned emitter — the
   * meshFactory's instanced-slot build, synchronously (film / diag readers of
   * `parts`, and the runtime toggle OFF that hands the emitter back to JS).
   */
  _buildRustSlotMesh(shell) {
    const mesh = new THREE.Mesh(shell._rustGeometry, _slotCarrierMaterial());
    mesh.frustumCulled = false;
    mesh.visible = false;
    mesh.userData.__particle = true;
    const layer = shell.renderLayer | 0;
    if (layer > 0) mesh.layers.set(layer);
    if (shell._baseIsAdditive !== true && particleAlphaRetailEnabled()) mesh.renderOrder = PARTICLE_ALPHA_RETAIL_ORDER;
    return mesh;
  }

  /**
   * ?rustParticles: the first kernel-registered shell after table key `id`
   * (in table order), or null — where a newcomer that took an orphan's table
   * position goes in the kernel's tick order.
   */
  _rustShellAfter(id) {
    let seen = false;
    for (const [k, e] of this.particleTable) {
      if (seen) {
        if (e._rustShell === true && e._rustHandle >= 0) return e;
      } else if (k === id) {
        seen = true;
      }
    }
    return null;
  }

  /** ?rustParticles: `_jsTable` = the non-Rust emitters, in table order. */
  _rebuildJsTable() {
    if (this._jsTable === null) return;
    this._jsTable.clear();
    for (const [id, e] of this.particleTable) if (!e._rustShell) this._jsTable.set(id, e);
  }

  /** ?rustParticles: JS + kernel removals in table order (by insertion sequence). */
  _mergeRustRemovals(jsIds, shells) {
    const out = [];
    let i = 0, j = 0;
    const seqOf = (id) => (this.particleTable.get(id)?._rustSeqNo | 0);
    while (i < jsIds.length || j < shells.length) {
      if (j >= shells.length || (i < jsIds.length && seqOf(jsIds[i]) <= (shells[j]._rustSeqNo | 0))) out.push(jsIds[i++]);
      else out.push(shells[j++].id);
    }
    return out;
  }

  /**
   * `?particleCellGate` (default ON): install (or with a non-function, remove) the
   * `(cellId) => container` lookup the render-only cell gate resolves an
   * anchor's `userData.cellId` through. See `_emitterCellHidden`.
   */
  setCellLookup(fn) {
    if (typeof fn === "function") {
      this._cellLookup = fn;
      _cellGateManagers.add(this);
      _installCellGateDiag();
    } else {
      this._cellLookup = null;
      this.cellHiddenLastTick = 0;
      _cellGateManagers.delete(this);
    }
  }

  /**
   * Tier 1: bind the emitter's own light (`?fxLights`) and distortion source
   * (`?fxDistort`) from its profile row. Positions resolve live from the
   * emitter origin (`_scene`-local) through `_scene` to THREE world space.
   * @private
   */
  _bindTier1(emitter) {
    const row = emitter._fxRow | 0;
    if (!row || !this._scene || !particleFxEnabled()) return;
    const t1 = particleFxTier1(row);
    if (!(t1.light > 0) && !(t1.distort > 0)) return;
    const scene = this._scene;
    const info = emitter.info;
    const finite = !!info && ((info.totalParticles | 0) > 0 || (info.totalSeconds || 0) > 0);
    const resolve = (out) => {
      try {
        emitter._emitterOrigin(out);
        scene.localToWorld(out);
      } catch (_) { return false; }
      return Number.isFinite(out.x) && Number.isFinite(out.y) && Number.isFinite(out.z);
    };
    if (t1.light > 0 && fxTier1Enabled("fxLights")) {
      // Interior static chains carry their EnvCell (`isCellStaticScriptAnchor`).
      // Indoor/dungeon entity emitters (`(cellId & 0xffff) >= 0x0100`) also stamp
      // their indoor cellId + ownerInst so underground/closed-room portals never
      // bleed outdoors, while OUTDOOR entities (`!cellId || (cellId & 0xffff) < 0x0100`)
      // leave `userData.__cellId === undefined`.
      const pud = emitter.parent ? emitter.parent.userData : null;
      let ownerInst = (pud && pud.__entityInst) || null;
      let anchorSetupId = (pud && pud.modelId) ? (pud.modelId >>> 0) : 0;
      for (let o = emitter.parent ? emitter.parent.parent : null, d = 0; o && d < 4; o = o.parent, d++) {
        const oud = o.userData;
        if (!ownerInst && oud && oud.__entityInst) ownerInst = oud.__entityInst;
        if (!anchorSetupId && oud && oud.modelId) anchorSetupId = oud.modelId >>> 0;
      }
      if (!anchorSetupId && ownerInst && ownerInst.meta) {
        anchorSetupId = ((ownerInst.meta.modelId ?? ownerInst.meta.setupId ?? 0) >>> 0);
      }
      if (ownerInst) emitter._ownerInst = ownerInst;
      let resolvedCellId = null;
      if (pud && pud.isCellStaticScriptAnchor && pud.cellId != null) {
        resolvedCellId = pud.cellId >>> 0;
      } else if (ownerInst) {
        const ec = ((ownerInst._wireCellId ?? ownerInst._spawnCellId ?? ownerInst.meta?.landblockId ?? 0) >>> 0);
        if ((ec & 0xffff) >= 0x0100) resolvedCellId = ec;
      }
      emitter._fxLight = bindEmitterFxLight({
        emitter, resolvePosition: resolve, intensity: t1.light, range: t1.lightRange, color: t1.lightColor,
        flicker: t1.flicker, flickerHz: t1.flickerHz, pulse: t1.pulse, pulseHz: t1.pulseHz, transient: finite,
        // layer 0 = an outdoor static chain (entities and interiors ride layer 1)
        outdoor: (emitter.renderLayer | 0) === 0,
        cellId: resolvedCellId,
        ownerInst,
        anchorSetupId,
        emitterDid: ((row && row.id) ?? emitter.emitterInfoId ?? 0) >>> 0,
      });
    }
    if (t1.distort > 0 && fxTier1Enabled("fxDistort")) {
      emitter._fxDistort = addFxDistortSource({
        emitter,
        resolvePosition: resolve,
        kind: t1.distortKind,
        strength: t1.distort,
        radius: t1.distortRadius,
        emitterDid: ((row && row.id) ?? emitter.emitterInfoId ?? 0) >>> 0,
      });
    }
  }

  /** Tier 1: drop the emitter's light + distortion source. @private */
  _releaseTier1(emitter) {
    if (!emitter) return;
    if (emitter._fxLight) { releaseFxLight(emitter._fxLight); emitter._fxLight = null; }
    if (emitter._fxDistort) { releaseFxDistortSource(emitter._fxDistort); emitter._fxDistort = null; }
  }

  /**
   * Perf (2026-06-27) — pop a recycled per-slot material for `key`, or null if
   * the pool is empty (caller clones fresh). State + tags are re-applied by the
   * meshFactory after this returns, so no reset is needed here.
   * @private
   */
  _takePooledMaterial(key) {
    if (key == null) return null;
    const pool = this._materialPool.get(key);
    return pool && pool.length ? pool.pop() : null;
  }

  /**
   * Perf (2026-06-27) — reclaim a per-slot material at emitter teardown. A
   * disposable, pool-keyed clone is parked back in its pool (bounded) for
   * reuse instead of being dispose()'d on every cast; everything else
   * (cache-owned base, the no-surface singleton, untagged) falls through to
   * the original _disposeMaterialIfOwned guard unchanged. Replaces the two
   * teardown-site dispose calls (tick() auto-finish + destroyParticleEmitter).
   * @private
   */
  _reclaimSlotMaterial(mat) {
    const ud = mat && mat.userData;
    // The shared slot carrier belongs to no emitter: never pooled, never disposed.
    if (ud && ud.__slotCarrier === true) return;
    if (ud && ud.__disposable === true && ud.__cacheOwned !== true && ud.__poolKey != null) {
      let pool = this._materialPool.get(ud.__poolKey);
      if (!pool) { pool = []; this._materialPool.set(ud.__poolKey, pool); }
      if (pool.length < this._MATERIAL_POOL_MAX_PER_KEY) {
        pool.push(mat);
        return;
      }
    }
    _disposeMaterialIfOwned(mat);
  }

  /**
   * One per-slot material for the PER-MESH path (addEmitter's meshFactory, and
   * `_materializeSlotMaterials` when an instanced emitter's carrier slots go
   * back to the per-mesh path). Instanced slots take the shared carrier instead.
   * @private
   */
  _makeSlotMaterial(baseMaterial, baseIsAdditive, hwGfxObjId, skyGlow) {
    // Per-slot mesh: shared geometry, cloned material so per-particle
    // opacity lerps don't stomp neighbors. Perf (2026-06-27): reuse a
    // recycled clone from the per-slot material pool when available
    // (keyed by gfxobj + blend branch — both constant for this emitter),
    // falling back to a fresh clone. Cuts the allocate/free churn that
    // drove the sustained-combat cast stutter.
    // `|sky` keeps patched sky-glow clones out of a world emitter's pool.
    const poolKey = `${(hwGfxObjId >>> 0)}|${baseIsAdditive ? 1 : 0}|${baseMaterial.uuid}${skyGlow ? "|sky" : ""}`;
    const mat = this._takePooledMaterial(poolKey) || baseMaterial.clone();
    followParticleMap(mat, baseMaterial);
    // Perf FU4 (2026-05-18) — per-emitter Additive vs Alpha branch.
    // E5 (e1339af) shipped a single conservative middle ground for
    // ALL particles because the wasm `ParticleEmitterJs` getter
    // (src/lib.rs:18315) and `holtburger_dat::ParticleEmitter` (the
    // DAT struct) don't expose a blend-mode field. FU4 lifts that
    // limit by reading the signal off the GfxObj's surface
    // material, which IS available here via `baseMaterial`. See
    // the `baseIsAdditive` probe in addEmitter for the decision path.
    if (baseIsAdditive) {
      // Additive blend (flames, sparks, the moon's crimson-star
      // particle). depthWrite=false so additive sprites don't
      // occlude later-drawn additive sprites — that's the visual
      // bug E5's "alpha for everything" path produced. No
      // alphaTest: additive sprites legitimately have low-alpha
      // halo pixels that contribute energy and must not be culled.
      mat.transparent = true;
      mat.blending = THREE.AdditiveBlending;
      mat.depthWrite = false;
    } else {
      mat.blending = THREE.NormalBlending;
      // Alpha path — keep E5's conservative middle ground. The
      // alphaTest catches near-zero alpha and enables depth-write
      // for those pixels, which is most of the depth-write win
      // even on soft-edged sprites.
      // ?particleAlphaRetail (default on): retail's state instead — see
      // `particleAlphaRetailEnabled`.
      const retail = particleAlphaRetailEnabled();
      mat.transparent = true;
      mat.alphaTest = retail ? PARTICLE_ALPHA_RETAIL_TEST : 0.1;
      mat.depthWrite = !retail;
    }
    // Perf (2026-07-15) — THE second draw call per particle. three r184
    // submits a material TWICE, BackSide then FrontSide with a
    // `needsUpdate` program re-resolve between them, when
    // `transparent && side === DoubleSide && !forceSinglePass`
    // (three.module.js:18065, renderObject). BOTH branches above set
    // `transparent = true` and the base surface material is DoubleSide
    // (materials.js), so every particle cost two draws: measured 2.01
    // draws per visible particle at a settled Holtburg on the 1070
    // (A/B/A within ONE page load, 0.1% drift — particle-k-probe.mjs).
    //
    // Safe here because a particle is a FLAT QUAD (census: 222/222 live
    // meshes, 6 vertices): back and front never overlap, so one of the two
    // passes is entirely face-culled and emits no fragments — it is a draw
    // call that draws nothing. Verified, not assumed: two renders in one
    // synchronous moment with identical scene state differ by EXACTLY 0
    // pixels (forcesinglepass-parity.mjs). Retail agrees — it draws a
    // two-sided surface ONCE with CULLMODE_NONE (acclient.h:5296 via
    // RenderDeviceD3D::SetCullMode); the back-then-front two-pass is a
    // three-ism with no retail counterpart.
    //
    // Do NOT lift this to non-particle transparent DoubleSide materials
    // (there are 451 live at Holtburg): the same probe measured 5,245 px
    // (1.0%, max delta 113) of change scene-wide, because world/entity
    // surfaces are closed geometry where back-then-front ordering is real.
    mat.forceSinglePass = true;
    // Perf E3 (2026-05-18): tag the clone so destroyParticleEmitter()
    // can dispose it. The base material from materialFactory may be
    // cache-owned — only the per-slot CLONE is owned by this emitter.
    // THREE.Material.clone() deep-copies userData, so the clone inherits
    // a `__cacheOwned: true` tag when the base was a cache material;
    // clear it here so the clone is unambiguously disposable. Without
    // this, _disposeMaterialIfOwned() sees BOTH flags, trips the E3
    // guard, and refuses to free the clone → per-slot material leak on
    // landblock eviction while moving.
    mat.userData.__cacheOwned = false;
    mat.userData.__disposable = true;
    // Perf (2026-06-27): tag the pool key so _reclaimSlotMaterial() can
    // park this clone back in the right pool at teardown.
    mat.userData.__poolKey = poolKey;
    // 2026-10-07 `?skyGlow` (per-mesh path, e.g. ?particleInstancing=off).
    if (skyGlow) applySkyGlowMaterial(mat);
    // 2026-10-07 `?additiveFogBlack`: retail draws Additive surfaces with
    // D3D fog OFF (acclient.c:454551); three's mix toward fogColor turned
    // every distant glow into a pale quad. After the sky glow (which it
    // skips) and on EVERY slot build, so a pooled clone re-takes the
    // current mode (a no-op when it already has it).
    if (baseIsAdditive) applyAdditiveParticleFog(mat);
    return mat;
  }

  /**
   * Slot carriers → real per-slot clones, for an instanced emitter that goes
   * (back) to the per-mesh path: the bucket-attach failure in addEmitter and the
   * runtime toggle OFF. Must run BEFORE the slot meshes can rejoin the scene.
   * Each clone takes its slot's current opacity (`userData.__op`, written by
   * particle.js setTranslucency — the carrier never held it), so a live
   * particle keeps drawing at the alpha the bucket gave it. Clears
   * `_slotCarrier`, so later lazy grows clone too.
   * @private
   */
  _materializeSlotMaterials(emitter) {
    emitter._slotCarrier = false;
    const base = emitter._baseMat;
    if (!base) return;
    const additive = emitter._baseIsAdditive === true;
    const gfx = emitter.info ? emitter.info.hwGfxObjId : 0;
    const sky = emitter.skyGlow === true;
    for (const m of (emitter.partStorage || [])) {
      if (!m || !_isSlotCarrier(m.material)) continue;
      const mat = this._makeSlotMaterial(base, additive, gfx, sky);
      const op = m.userData ? m.userData.__op : undefined;
      if (typeof op === "number") mat.opacity = op;
      m.material = mat;
    }
  }

  /**
   * The reverse, for the runtime toggle ON: park this emitter's per-slot clones
   * back in the pool and give its slots the shared carrier (the bucket draws
   * them now). Only our own disposable clones are swapped. Sets `_slotCarrier`
   * so later lazy grows take the carrier as well.
   * @private
   */
  _carrySlotMaterials(emitter) {
    emitter._slotCarrier = true;
    for (const m of (emitter.partStorage || [])) {
      if (!m) continue;
      const old = m.material;
      if (!old || _isSlotCarrier(old) || old.userData?.__disposable !== true) continue;
      m.material = _slotCarrierMaterial();
      this._reclaimSlotMaterial(old);
    }
  }

  /** ACE `GetNumEmitters()` (ParticleManager.cs:47-50). */
  getNumEmitters() {
    return this.particleTable.size;
  }

  /**
   * Public API: install an emitter from a parsed ParticleEmitterJs.
   *
   * @param {object} req
   * @param {object} req.emitterInfo Wasm ParticleEmitterJs OR a POJO with
   *        the same camelCase fields (tests use the POJO form).
   * @param {{position: THREE.Vector3, quaternion: THREE.Quaternion, partFrames?: object[]}} req.parent
   *        PhysicsObj-like anchor (e.g. the sky-cell's moon SetupModel).
   * @param {number} [req.partIndex] -1 (default) for whole-object, else
   *        index into parent.partFrames.
   * @param {{position: THREE.Vector3, quaternion: THREE.Quaternion}} [req.parentOffset]
   *        Optional offset frame (default origin + identity rotation).
   * @param {number} [req.emitterId] Caller-supplied ID. If 0/undefined,
   *        the manager assigns one from `nextEmitterId`.
   * @param {boolean} [req.blocking] Retail `CreateBlockingParticleEmitter`
   *        semantics (acclient.c:329528-329565): if `emitterId` is already
   *        live, return 0 and DO NOT replace — the opposite of the
   *        non-blocking replace path. Default false (non-blocking). Gated by
   *        the caller behind `?blockingParticleParity=on`; with the flag off
   *        callers pass `blocking:false` and the legacy replace path runs.
   * @returns {Promise<number>} The emitter ID. 0 on failure (hwGfxObjId==0)
   *        or, when `blocking`, when the id is already live.
   */
  async addEmitter(req) {
    if (this._disposed) return 0;
    const {
      emitterInfo,
      parent,
      partIndex = -1,
      parentOffset = null,
      emitterId = 0,
      blocking = false,
      renderLayer = 0,
      // 2026-10-07 `?skyGlow`: true only for the sky_dome.js sky chain (derived
      // from its anchor in statics.js). Its slot + bucket materials become sky
      // glows (sky_glow.js applySkyGlowMaterial); every other caller: false.
      skyGlow = false,
    } = req;
    // Interior particle layering (2026-08-04) — see `_PARTICLE_RENDER_LAYER`
    // note above `_appendInstances`. 0 = leave on the world layer (every
    // caller's default, byte-identical); 1 = the INDOOR layer the cells pass
    // draws after the portal punch stamps far-Z in the aperture.
    const layer = Number.isFinite(renderLayer) ? (renderLayer | 0) : 0;

    // Retail `CreateBlockingParticleEmitter` (acclient.c:329528-329565):
    // a blocking create over an already-live emitter id returns 0 and
    // leaves the existing emitter running — the opposite of the
    // non-blocking replace path below. Check BEFORE any await so we never
    // build geometry/materials we're about to throw away.
    if (blocking && emitterId !== 0 && this.particleTable.has(emitterId)) {
      return 0;
    }

    // C5 (async liveness): snapshot the offset frame BY VALUE at entry,
    // BEFORE any await below. `parentOffset` is often a shared/scratch
    // frame the caller may mutate (e.g. overlapping CreateParticle
    // chains reusing one entity frame) while geometryFactory /
    // materialFactory / setInfo are still pending; a late read would
    // parent this emitter to whatever the offset became by resolve time.
    // Accept THREE instances (clone) AND plain {x,y,z}/{w,x,y,z} POJOs.
    const offsetFrame = {
      position: parentOffset
        ? (parentOffset.position?.clone?.()
            ?? new THREE.Vector3(
              parentOffset.position?.x ?? 0,
              parentOffset.position?.y ?? 0,
              parentOffset.position?.z ?? 0,
            ))
        : new THREE.Vector3(0, 0, 0),
      quaternion: parentOffset
        ? (parentOffset.quaternion?.clone?.()
            ?? new THREE.Quaternion(
              parentOffset.quaternion?.x ?? 0,
              parentOffset.quaternion?.y ?? 0,
              parentOffset.quaternion?.z ?? 0,
              parentOffset.quaternion?.w ?? 1,
            ))
        : new THREE.Quaternion(),
    };

    // ACE / retail `CreateParticleEmitter` (acclient.c:329383-329393): if
    // emitterID is non-zero and already in the table, the OLD emitter is
    // both REMOVED and DESTRUCTED (parts pulled from the scene, per-slot
    // cloned materials freed) before the new one is built. A bare
    // `particleTable.delete()` dropped only the tracking entry, orphaning
    // the old emitter's slot meshes in the scene and leaking its per-slot
    // cloned materials (survey A11 §3 row 5). Route through
    // destroyParticleEmitter so the replace path matches the natural-
    // teardown path (this.destroyParticleEmitter :601-631). Pure leak fix,
    // no behavior change for the surviving (new) emitter — unflagged.
    if (emitterId !== 0 && this.particleTable.has(emitterId)) {
      this.destroyParticleEmitter(emitterId);
    }

    let info = (emitterInfo instanceof ParticleEmitterInfo)
      ? emitterInfo
      : new ParticleEmitterInfo(emitterInfo);

    // hwGfxObjId == 0 is ACE's "destroy this emitter" sentinel — `setInfo`
    // already returns false for it and this method already documents a 0
    // return. Hoisted ABOVE the factories (2026-07-26) so it stays distinct
    // from the null-geometry guard below: without this, a 0 id would fall
    // through to that guard and emit its warn on the entities path, which
    // deliberately went silent for id 0 on 2026-06-29 (`fetchBuildingPlacement`
    // (0x0) always fails wasm-side and spammed the console). Also saves two
    // pointless wasm round-trips on the statics path. Return value unchanged.
    if ((info.hwGfxObjId >>> 0) === 0) {
      return 0;
    }

    // Build the shared geometry + per-slot material clones.
    const geometry = await this._geometryFactory(info.hwGfxObjId);
    if (this._disposed) return 0;

    // 2026-07-26 null-geometry guard — the TWIN of the 2026-06-20 white-box
    // null-MATERIAL guard at the top of this file, and the fix for the
    // `[particle-owner] addEmitter failed: TypeError … reading
    // 'morphAttributes' of null` ×4 seen in the remote-play session.
    //
    // `new THREE.Mesh(null, mat)` is an unconditional throw: the Mesh
    // constructor calls `updateMorphTargets()`, which reads
    // `this.geometry.morphAttributes` (three.module.js, Mesh) — so a null
    // geometry has NEVER been survivable, it just failed loudly one frame
    // later inside the per-slot meshFactory instead of here. Unlike a null
    // material (which has a meaningful "render nothing" substitute), a null
    // geometry means we literally have no particle to draw, so the whole
    // emitter is skipped: return 0, the documented failure code that every
    // caller already handles (owner_registry.js prunes its pending token,
    // statics.js `_runStaticParticleChain` skips the `attached += 1`).
    //
    // WHY it resolves null (traced 2026-07-26): both production factories
    // (particleModels in model_cache.js) can fail at four stages:
    //   1. `wasmExports.fetchBuildingPlacement(did)` throws — logged upstream.
    //   2. `bundle.partCount === 0` — the SetupModel/GfxObj decoded to no parts.
    //   3. `takePartMeshes()[0]` is absent.
    //   4. `meshToGeometryGroups(wasmMesh)` returns zero groups, which
    //      adapter.js does for `triCount === 0` AND for a wasm wrapper whose
    //      Rust pointer is already null.
    // Cases 2-4 collapse into the SAME wasm behaviour: `fetch_building_placement`
    // (src/lib.rs) never errors on a bad part — it "preserves the slot as an
    // empty mesh (triCount == 0)" so part indices stay stable for door lookups,
    // after ONE prefetch retry. So the null carries two populations, and the
    // statics bake already names them (`statics.js` fetchPrimaryGeometries →
    // `[geom-audit] statics: N/M models dropped from bake`):
    //   - `decode-starved` (wasm reported record misses even after ITS retry) —
    //     transient fetch saturation. Not repairable here: a JS-side retry would
    //     re-run the very walk that already retried.
    //   - `zero-tri` with ZERO misses — the record decoded perfectly and is
    //     GENUINELY EMPTY. This is the dominant class and it is DATA. Probed
    //     2026-07-26 on a live boot's three drops: e.g. Setup 0x02000363 →
    //     part[0] GfxObj 0x010008A8, whose ONLY polygon is
    //     `stippling = NoPos, sidesType = Landblock, negSurface = -1`. The
    //     triangulator skips NoPos polys (lib.rs `if (poly.stippling & NO_POS)
    //     { continue; }`) and only emits a back face for `sides_type == 0x2`,
    //     so the model correctly yields zero triangles. These are pure LIGHT /
    //     EMITTER ANCHOR objects (0x02000363 also carries a `lights` entry and
    //     nothing else) — retail never draws them either. Same family as the
    //     "per-vertex scenery anchor setups" the 2026-06-20 null-MATERIAL guard
    //     at the top of this file already had to absorb.
    // Neither population is fixable upstream in JS, so the guard IS the fix.
    // The warn is the diagnostic: it names the GfxObj DID so a repeat offender
    // can be probed against the DATs, and a wasm-side `[geom-audit] …
    // fetchBuildingPlacement … decode INCOMPLETE after retry` for the same DID
    // is what distinguishes the starved case from the genuinely-empty one.
    //
    // Rate-limited to one warn per (emitter DID, gfxobj DID) pair — emitters
    // re-attach on every landblock (re)bake and the spam would swamp the
    // console, exactly as for `_doubleTagWarned` above.
    if (!geometry) {
      const key = `${(info.id >>> 0)}|${(info.hwGfxObjId >>> 0)}`;
      if (!_nullGeometryWarned.has(key)) {
        _nullGeometryWarned.add(key);
        // eslint-disable-next-line no-console
        console.warn(
          `[particle_manager] skipping emitter id=0x${(info.id >>> 0).toString(16)}` +
            ` hwGfxObjId=0x${(info.hwGfxObjId >>> 0).toString(16)}` +
            ` — geometryFactory returned null (GfxObj missing or decoded to 0 triangles);` +
            ` the effect will not render. (further occurrences for this pair silenced)`,
        );
      }
      return 0;
    }

    const baseMaterial = await this._materialFactory(info.hwGfxObjId);
    if (this._disposed) return 0;

    // Perf FU4 (2026-05-18) — classify additive-vs-alpha BEFORE the
    // per-slot clone loop so all slots of one emitter take the same
    // branch. The signal lives on the upstream baseMaterial produced by
    // MaterialCache._materialFromFlags (scene3d/materials.js:960), which
    // decodes AC's `Surface.surface_type` bitfield:
    //   - Bit 0x10000 (Additive) → `material.blending = AdditiveBlending`
    //     + `transparent=true` + `depthWrite=false` (materials.js:998-1003)
    //   - All other paths leave `material.blending` at the default
    //     (`THREE.NormalBlending`).
    // `.clone()` preserves `material.blending`, so the primary probe is
    // simply `baseMaterial.blending === THREE.AdditiveBlending`. We also
    // accept the fallback path of reading `userData.surfaceTypeFlags`
    // (tagged on every cache material at materials.js:1191-1201 and
    // :1550 and :1610) and AND-ing the Additive bit — this catches the
    // hypothetical case where a clone upstream of us reset `blending`
    // but preserved userData. Either signal flips the branch.
    let baseIsAdditive = false;
    if (baseMaterial) {
      if (baseMaterial.blending === THREE.AdditiveBlending) {
        baseIsAdditive = true;
      } else {
        const flags = (baseMaterial.userData?.surfaceTypeFlags ?? 0) >>> 0;
        // SURFACE_TYPE.Additive = 0x10000 (scene3d/materials.js:65).
        if ((flags & 0x10000) !== 0) {
          baseIsAdditive = true;
        }
      }
    }

    // The pool mist expands to 20 m across. At Cragstone more than 140
    // overlapping additive sprites clipped the entire plunge pool to white.
    // The overlapping blue sheets also need headroom over the terrain foam.
    // The fast streaks at Ithaenc share the mist GfxObj but stay additive.
    // JS slots and the Rust kernel both read these endpoints. Copy the
    // descriptor so creating a second emitter doesn't scale opacity again.
    const poolMist = info.id === 0x3200000c && info.hwGfxObjId === 0x0100141c;
    const streak = info.id === 0x320004a3 && info.hwGfxObjId === 0x0100141c;
    const sheet = (info.id === 0x32000031 || info.id === 0x320004a2 || info.id === 0x320004a4)
      && info.hwGfxObjId === 0x0100109e;
    if (poolMist || sheet || streak) {
      const opacity = poolMist || streak ? 0.16 : 0.21;
      if (poolMist) baseIsAdditive = false;
      info = Object.assign(Object.create(Object.getPrototypeOf(info)), info, {
        startTrans: 1 - (1 - info.startTrans) * opacity,
        finalTrans: 1 - (1 - info.finalTrans) * opacity,
      });
    }

    // Instanced path decision — additive-only (see the header note); every
    // other emitter keeps the per-mesh path verbatim.
    const useInst =
      this._instancing &&
      particleInstancingEnabled() &&
      (baseIsAdditive || particleInstancingAlphaEnabled()) &&
      !!geometry &&
      !!baseMaterial &&
      !!this._scene;

    // ?rustParticles (default OFF): an instanced emitter becomes a "shell" the
    // Rust kernel simulates and packs (no slot meshes / Particles; see
    // scene3d/rust/particles.js). Only when its bucket attach below cannot
    // fail (`_instGeometryFor`'s null cases), since a shell has no per-mesh
    // fallback.
    // ?gpuParticles (DEFAULT OFF): an eligible instanced emitter is simulated by
    // its bucket's vertex shader (gpu_particles.js). The flag supersedes
    // ?rustParticles: with it on, the Rust bridge is never asked. Off: the same
    // `rustShell` evaluation (and side effects) as before.
    const gpOn = _gpOn();
    const gp = gpOn && useInst && gpEligible(info, skyGlow, this, baseMaterial);
    const rustShell = !gpOn && useInst && this._rustBridge() !== null && _instGeometryPredict(geometry);

    const emitter = new (gp ? GpParticleEmitter : ParticleEmitter)({
      parent,
      scene: this._scene,
      // Instanced: keep slot meshes OUT of the scene graph (they stay pure
      // transform/opacity carriers that _appendInstances reads back).
      onMeshActive: useInst ? _NOOP : undefined,
      onMeshFree: useInst ? _NOOP : undefined,
      rustShell,
      meshFactory: async (_slotIdx) => {
        // Slot carriers (2026-10-13): an instanced slot never renders, so it
        // takes the ONE shared carrier instead of a clone (see the note at
        // `_slotCarrierMaterial`). Read off the emitter, not `useInst`: once a
        // bucket-attach failure or the runtime toggle has put the emitter on
        // the per-mesh path (`_materializeSlotMaterials`), a lazy grow clones.
        // Per-mesh path: a pooled or fresh per-slot clone (`_makeSlotMaterial`).
        const mat = emitter._slotCarrier === true
          ? _slotCarrierMaterial()
          : (baseMaterial
            ? this._makeSlotMaterial(baseMaterial, baseIsAdditive, info.hwGfxObjId, skyGlow)
            : null);
        // NOTE: `geometry` is shared across all slots and originates from
        // the caller-supplied `geometryFactory` (typically a DAT-backed
        // cache, e.g. the sky-cell hwGfxObjId lookup). Per the B3
        // convention, cache-owned geometries are NOT disposed by us; we
        // leave them alone and let the cache outlive the emitter.
        //
        // 2026-07-26 defence in depth: `addEmitter` already refuses to build
        // an emitter whose geometry resolved null (see the guard there), so
        // this branch is unreachable on the production paths. Kept because
        // `new THREE.Mesh(null, …)` throws inside `updateMorphTargets()`, and
        // a null slot mesh is a case `_createSlots` / `onMeshActive` already
        // tolerate (`if (mesh) …`) — a silently absent slot beats a throw that
        // takes the whole emitter (and, pre-2026-07-07, the whole static
        // particle chain) down with it. No warn here: the one at the
        // `addEmitter` guard is the diagnostic, and this factory runs once per
        // slot (up to 2048×) so warning here would be the spam that guard
        // exists to avoid.
        if (!geometry) return null;
        // 2026-06-20 white-box guard: `mat` is null when the particle gfxobj
        // has no Surface (materialFactory → null). Do NOT pass null — THREE
        // would substitute its default white MeshBasicMaterial (the white
        // box). Render nothing instead via the shared invisible material.
        const mesh = new THREE.Mesh(geometry, mat || noSurfaceParticleMaterial());
        if (useInst && mesh.matrix?.isMatrix4) mesh.matrix.toArray = particleMatrixToArray;
        // RP6 culls per EMITTER (see tick()), so three's per-object frustum test
        // is redundant here. (The old comment said "sky-cell particles always
        // render" — misleading: this factory serves BOTH world-anchored static
        // default_script emitters AND the camera-following sky chain
        // (statics.js attachSkyParticleChain), which share this one manager.)
        mesh.frustumCulled = false;
        mesh.visible = false;
        // Diagnostic stamp (2026-07-14): the ONE creation point for every
        // particle mesh, so census/probes can tell particles from statics.
        // A particle billboard is a textured quad, so it passes every
        // "atlas-batchable static" gate (uv + map + image.data + not-LOD/
        // deformed/__staticBatch) — that miscount is what manufactured the
        // phantom "statics atlas-starvation" lead (refuted in 9baa72b2).
        // Must be an EXPLICIT stamp: the tempting inferred test
        // (frustumCulled===false && material.depthWrite===false) matches only
        // ADDITIVE particles — the alpha branch of `_makeSlotMaterial` sets
        // depthWrite=true, so it silently misses them (measured: 12 of 700 at
        // Cragstone).
        mesh.userData.__particle = true;
        // Interior particle layering (2026-08-04). THE singleton choke point:
        // every slot mesh is built here exactly once and then reused across
        // spawn/kill cycles, and a three.js layer mask is mesh state that
        // survives add/remove — so stamping at CREATION covers every later
        // activation without touching `_onMeshActive`, which is NOT available
        // as a seam (particle_manager uses `_NOOP` identity on that hook as the
        // instanced-vs-singleton sentinel — see `_applyInstancing`). Nothing
        // else rewrites these masks: cells.js `_stampSplitLayers` only walks
        // children that pass `nodeInLandblock`, and a particle mesh carries
        // neither `landblockId` nor `coversLbKeys`, so it is always skipped.
        if (layer > 0) mesh.layers.set(layer);
        // ?particleAlphaRetail (default on): an alpha slot mesh draws before
        // the additive ones, as the alpha buckets do (see `_makeBucketIm`).
        if (!baseIsAdditive && particleAlphaRetailEnabled()) mesh.renderOrder = PARTICLE_ALPHA_RETAIL_ORDER;
        return mesh;
      },
    });
    if (rustShell) {
      // The shell's setInfo awaits a no-op factory; the real one is kept for
      // the runtime toggle OFF (RustParticles.convertToJs → lazy grows).
      emitter._rustMeshFactory = emitter._meshFactory;
      emitter._meshFactory = RUST_SHELL_SLOT_FACTORY;
    }
    // ?gpuParticles: its manager (row slot + epoch) — before initEnd's burst writes records.
    if (gp) emitter._gpMgr = this;
    // Carried on the emitter for the instanced path (bucket keying) + diag.
    emitter.renderLayer = layer;
    // ?rp6TrueSphere: one sprite's bounding radius (the shared GfxObj quad).
    // ?rp6TravelReach: and its reach from the particle ORIGIN (an off-centre
    // quad such as the streak/mist 0x0100141C, 0..2 m above its origin).
    try {
      if (geometry && !geometry.boundingSphere && typeof geometry.computeBoundingSphere === "function") {
        geometry.computeBoundingSphere();
      }
      const bs = geometry?.boundingSphere;
      const gr = bs?.radius;
      emitter._gfxRadius = Number.isFinite(gr) ? gr : 0;
      const gc = bs?.center ? bs.center.length() : 0;
      emitter._gfxOriginRadius = Number.isFinite(gr) && Number.isFinite(gc) ? gr + gc : emitter._gfxRadius;
    } catch (_) {
      emitter._gfxRadius = 0;
      emitter._gfxOriginRadius = 0;
    }
    // `?particleFx`: this emitter's profile row (synthesized `fxProfile` name,
    // else the retail 0x32 DID, else the neutral row 0). Resolved once.
    emitter._fxRow = particleFxRowFor(info);
    // 2026-10-07 `?skyGlow`: keys its own instanced bucket (see _appendInstances).
    emitter.skyGlow = skyGlow === true;
    // Slot carriers (2026-10-13): set BEFORE setInfo builds the first slots
    // (meshFactory reads it). The base material + blend class ride along for
    // the per-mesh clones made later (`_materializeSlotMaterials`) and for the
    // runtime toggle (`_applyInstancing`) — a carrier slot holds neither.
    emitter._slotCarrier = useInst && particleSlotCarrierEnabled();
    emitter._baseMat = baseMaterial || null;
    emitter._baseIsAdditive = baseIsAdditive;

    const ok = await emitter.setInfo(info);
    if (this._disposed) {
      // setInfo may have allocated slots over several microtasks, but
      // initEnd has not registered a GPU row or activated any of them yet.
      for (const slot of emitter.partStorage || []) _disposeMaterialIfOwned(slot?.material);
      return 0;
    }
    if (!ok) {
      return 0;
    }
    if (!emitter.setParenting(partIndex, offsetFrame)) {
      return 0;
    }
    // ?rustParticles: a shell's initEnd burst runs in the kernel at registration.
    if (!rustShell) emitter.initEnd();

    // Attach this emitter to its gfxobj bucket (created lazily on first tick).
    // Fail-soft: on ANY miss we must ALSO restore the per-mesh path, because
    // the seams above already detached the slot meshes from the scene — an
    // emitter with no bucket and no scene.add would render nothing.
    if (useInst) {
      try {
        const instGeom = _instGeometryFor(geometry);
        if (!instGeom) throw new Error("no instanced geometry");
        emitter._instKey = info.hwGfxObjId >>> 0;
        emitter._instGeom = instGeom;
        emitter._instBaseMat = baseMaterial;
        emitter._instAlpha = !baseIsAdditive;
      } catch (e) {
        if (emitter._rustShell) {
          // Unreachable (`_instGeometryPredict`): a shell has no slots to fall back on.
          // eslint-disable-next-line no-console
          console.warn("[particles/instancing] bucket attach failed for a Rust emitter; skipped:", String(e?.message ?? e));
          return 0;
        }
        emitter._instKey = null;
        emitter._onMeshActive = null;
        emitter._onMeshFree = null;
        // ?gpuParticles: no bucket, no shader — back to today's per-slot update.
        if (emitter._gp === true) gpConvertToMesh(emitter);
        // Slot carriers: the per-mesh path DRAWS the slot meshes, so they need
        // their real per-slot clones now (carrying each slot's opacity).
        this._materializeSlotMaterials(emitter);
        // eslint-disable-next-line no-console
        console.warn("[particles/instancing] bucket attach failed; per-mesh fallback:", String(e?.message ?? e));
      }
    }

    const id = (emitterId !== 0) ? emitterId : this.nextEmitterId++;
    emitter.id = id;
    // ?rustParticles: an in-place overwrite — two same-id creates that both
    // passed the replace check above before awaiting (`?particleOwner=off`
    // callers pass explicit ids) — orphans the previous entry: the JS loop
    // never walks it again. Read it first, to mirror that in the kernel.
    const prevEntry = this._rust !== null ? this.particleTable.get(id) : undefined;
    if (gpOn) {
      // ?gpuParticles: the overwritten entry is never walked again — free its records + row.
      const prevGp = this.particleTable.get(id);
      if (prevGp !== undefined && prevGp !== emitter && prevGp._gp === true) prevGp._gpRelease();
    }
    this.particleTable.set(id, emitter);
    if (this._rust !== null) {
      const orphan = prevEntry !== undefined && prevEntry !== emitter ? prevEntry : null;
      // removal order across the JS loop and the kernel (the newcomer keeps the
      // orphan's table position)
      emitter._rustSeqNo = orphan !== null ? orphan._rustSeqNo : ++this._rustSeq;
      if (emitter._rustShell) {
        emitter._rustGeometry = geometry;
        try {
          // the newcomer takes the orphan's place in the kernel's tick order
          this._rust.register(emitter, currentTime(), orphan !== null ? this._rustShellAfter(id) : null);
        } catch (e) {
          if (orphan !== null) this.particleTable.set(id, orphan);
          else this.particleTable.delete(id);
          // eslint-disable-next-line no-console
          console.warn("[rust/particles] register failed; emitter skipped:", String(e?.message ?? e));
          return 0;
        }
      } else {
        this._jsTable.set(id, emitter);
      }
      if (orphan !== null) {
        // the orphan leaves the kernel (no more draws, and its finish can no
        // longer remove the newcomer's entry by id) / the JS loop
        if (orphan._rustShell === true) this._rust.remove(orphan);
        if (emitter._rustShell) this._jsTable.delete(id);
        else if (orphan._rustShell === true) this._rebuildJsTable();
      }
    }
    // Tier 1 (2026-10-10): the emitter's light + distortion source. Never on the
    // sky chain (owner rule: the sky's gaseous sheets stay as authored).
    if (!skyGlow) this._bindTier1(emitter);

    // Retail deg_mode facing (2026-07-28) — stamp the DAT-authored billboard
    // mode (2-5, from the hw GfxObj's 0x11 degrade chain) onto DAT-replay
    // emitters. Fire-and-forget like the degradeDistance stamp below: parts
    // keep their fixed orientation until the cached resolve lands (typically
    // one tick for a warm cache). POJO sprite emitters (`info.billboard`)
    // keep their own path in tick(). See `_billboardEmitterRetail`.
    emitter._bbMode = 0;
    if (this._degradeInfoFactory && !info.billboard) {
      _billboardModeFor(info.hwGfxObjId, this._degradeInfoFactory)
        .then((mode) => {
          if (mode && this.particleTable.get(id) === emitter) {
            emitter._bbMode = mode;
          }
        })
        .catch(() => {});
    }

    // Foliage distance draw-cull (2026-07-04) — synthesized foliage ambient
    // emitters (pollen/fireflies/leaves) carry an authored `degradeDistanceMeters`
    // on their emitterInfo POJO. Stamp it onto the emitter with `_forceDegrade`
    // so the RP6/degrade cull honours the radius INDEPENDENTLY of
    // ?particleDegrade (a separate, retail-fidelity knob: default ON since
    // 2026-10-19, `=off` escape).
    // Skips update+draw beyond the radius, restores on approach — canopy motes
    // never render across the 1.15 km ring. 0/absent ⇒ no cull (unchanged).
    {
      const rM = emitterInfo && typeof emitterInfo === "object" ? emitterInfo.degradeDistanceMeters : 0;
      if (Number.isFinite(rM) && rM > 0) {
        emitter.degradeDistance = rM;
        emitter._forceDegrade = true;
      }
    }

    // A11-S4 (?particleDegrade, default ON; `=off` escape) — the InitEnd
    // analog: stamp the authored degrade radius (retail `degrade_distance =
    // GetMaxDegradeDistance(part_storage[0])`, acclient.c:331265+;
    // part_storage[0] is built from this emitter's hw GfxObj).
    // Fire-and-forget: the field stays at the ctor Infinity (=never
    // degrade-culled) until the cached wasm fetch resolves; a despawned
    // or replaced emitter is skipped via the table identity check.
    // Sky chain exempt (2026-10-19, with the default-ON flip): the
    // `?skyGlow` moon nebula and the storm lightning box ride sky_dome.js's
    // camera-following anchor ~40 m above the eye (`?skyBirdAlt`), so a
    // hw GfxObj radius under that would hide the sky on a bare page. Same
    // `emitter.skyGlow` predicate `_appendInstances` uses to keep the sky
    // chain out of the shared alpha buckets; it stays at the ctor Infinity
    // (the RP6 frustum/cap still applies).
    if (particleDegradeRetailOn() && !emitter._forceDegrade && emitter.skyGlow !== true) {
      _degradeDistanceFor(info.hwGfxObjId)
        .then((meters) => {
          if (meters != null && this.particleTable.get(id) === emitter) {
            emitter.degradeDistance = meters;
          }
        })
        .catch(() => {});
    }
    return id;
  }

  /** ACE `UpdateParticles()` (ParticleManager.cs:52-64). Per-frame. */
  tick() {
    if (this._disposed) return;
    holdTimeLatch();
    try {
      return this._tickLatched();
    } finally {
      releaseTimeLatch();
    }
  }

  /**
   * Self-rAF driver entry (statics.js `_spLoop`): `tick()` at most once per
   * animation frame. `ts` is the rAF callback timestamp — identical for every
   * callback of one frame — so a second driver in the same frame is a no-op
   * (see `?particleTickOnce`). A non-number `ts` (no rAF) or the flag off ticks
   * unconditionally, exactly as before. Returns true when it ticked.
   */
  tickFrame(ts) {
    if (typeof ts === "number" && particleTickOnceEnabled()) {
      if (ts === this._frameTs) {
        this._frameDupDrivers = true;
        return false;
      }
      this._frameTs = ts;
    }
    this.tick();
    return true;
  }

  _tickLatched() {
    const removeIds = [];
    // ?gpuParticles (DEFAULT OFF): read once per tick; false short-circuits every hook below.
    const gpOn = _gpOn();
    // `?particleFx`: shared time + scene-light uniforms (idempotent per frame).
    if (this._instancing) particleFxFrame();

    // RP6 (2026-06-08) — re-evaluate the off-screen cull set every
    // `_RP6.recheckInterval` ticks. `recheck === false` means "reuse
    // each emitter's cached `_rp6Culled` flag this tick". On a recheck
    // tick we build the frustum once (amortized over all emitters);
    // `camera === null` means we couldn't resolve a camera → bail open
    // (treat every emitter as visible this tick).
    // ?particleTickOnce: a manager whose duplicate driver is now suppressed
    // ticks half as often, so it re-checks every half-interval of ticks —
    // the same frames the double tick re-checked on.
    this._rp6Frame = (this._rp6Frame + 1) >>> 0;
    const interval = this._frameDupDrivers
      ? Math.max(1, Math.round(_RP6.recheckInterval / 2))
      : _RP6.recheckInterval;
    const recheck = (this._rp6Frame % interval) === 0;
    // ?rp6Stagger: each emitter re-checks on its own phase of the interval
    // (`(_rp6Frame + id) % interval`, below), so some emitter may be due on
    // any tick — build the frustum every tick there is one to test.
    const stagger = rp6StaggerEnabled();
    const halfPhase = this._frameDupDrivers === true;
    const camera = (stagger ? this.particleTable.size > 0 : recheck) ? _rp6PrepareFrustum() : null;

    // Billboard (2026-06-24): the active camera, resolved EVERY tick (cheap —
    // a single global read), used to face synthesized sprite emitters' flat
    // quads toward the viewer after their per-particle walk. null when disabled
    // (?particleBillboard=off) or no camera is resolvable → leave orientations.
    const bbCamera = BILLBOARD_DISABLED ? null : _rp6ResolveCamera();
    this._foliage?.tick(bbCamera || camera || _rp6ResolveCamera());
    // ?gpuParticles: this manager's row (clock, dt, the billboard camera) — the
    // camera the CPU billboard pass would have used this tick.
    if (gpOn) gpBeginTick(this, currentTime(), bbCamera);

    // `?particleCellGate` (default ON) — resolved once per tick; false (`=off`,
    // or a manager without a lookup) leaves the loop below exactly as before the gate.
    const cellLookup = this._cellLookup;
    const cellGate = cellLookup !== null && particleCellGateEnabled();
    // ?particleCulledLean — read once per tick (see the culled branch).
    const leanCulled = particleCulledLeanEnabled();
    const far30Hz = particleFar30HzEnabled() && !(typeof rustParticlesEnabled === "function" && rustParticlesEnabled());
    const tickNow = currentTime();
    const camForDist = bbCamera || camera;
    let cellHidden = 0;

    // Instanced buckets are rebuilt from scratch every tick: reset the write
    // cursors here, append below, finalize after the loop. An emitter that is
    // RP6-culled / removed / stopped simply never appends, so its instances
    // vanish this frame with no per-emitter bookkeeping.
    if (this._instBuckets.size > 0) {
      for (const b of this._instBuckets.values()) b.n = 0;
    }
    // Tier 1 `?fxKids`: children are rebuilt with the buckets, from scratch.
    this._kidsOn = this._instancing && particleFxEnabled() && fxTier1Enabled("fxKids");
    if (this._kids) this._kids.begin();
    this._instSortCam = null;
    this._instSortCamWorld = null;
    if (bbCamera && this._scene && (this._instBuckets.size > 0 || sharedAlphaBuckets.buckets.size > 0)) {
      try {
        bbCamera.getWorldPosition(_sortCam);
        this._instSortCamWorld = _sortCamWorld.copy(_sortCam);
        this._instSortCam = this._scene.worldToLocal(_sortCam);
      } catch (_) { this._instSortCam = null; this._instSortCamWorld = null; }
    }

    // ?rustParticles (default OFF): ONE kernel call ticks every Rust-owned
    // (instanced) emitter — everything the loop below does for them, plus
    // their `_appendInstances` — before the loop, which then walks only the
    // JS emitters (`_jsTable`). Nothing in the loop reads what the kernel
    // writes (buckets / kids / FX seeds belong to instanced emitters only).
    const rust = this._rust;
    let rustOut = null;
    if (rust !== null || this._rustTickTap !== null) {
      const ctx = {
        now: currentTime(),
        frame: this._rp6Frame,
        interval,
        recheck,
        stagger,
        halfPhase,
        camera,
        frustum: _rp6Frustum,
        maxDistance: _RP6.maxDistance,
        culledStopSeconds: _RP6.culledStopSeconds,
        degradeOn: particleDegradeRetailOn(),
        degradeCapOn: rp6DegradeCapEnabled(),
        cullFreeze: particleCullFreezeEnabled(),
        leanCulled,
        cellGate,
        cellLookup,
        bbCamera,
        scene: this._scene,
        sortCam: this._instSortCam,
        fxEnabled: particleFxEnabled(),
        fxLive: particleFxLive(),
        kidsOn: this._kidsOn,
        motionOn: rustMotionOn(),
        sharedOn: particleSharedAlphaEnabled(),
        fxSeed: 0,
      };
      if (this._rustTickTap !== null) this._rustTickTap(ctx);
      if (rust !== null) rustOut = rust.tick(ctx);
    }

    const cullFreeze = particleCullFreezeEnabled();
    const protoStop = ParticleEmitter.prototype.stopEmitter;
    for (const [id, emitter] of (rust !== null ? this._jsTable : this.particleTable)) {
      // ?rp6Stagger: this emitter's own re-check phase (ids are the manager's
      // integer counter or the caller's emitter id; anything else → phase 0).
      const due = stagger
        ? ((this._rp6Frame + (halfPhase ? ((id >>> 0) >>> 1) : (id >>> 0))) % interval) === 0
        : recheck;
      if (due) {
        // Bail open when no camera (camera===null) — never cull on a
        // frame where we can't see the camera.
        const wasCulled = emitter._rp6Culled === true;
        const nowCulled = camera ? _rp6ShouldCull(emitter, camera) : false;
        emitter._rp6Culled = nowCulled;
        if (nowCulled !== wasCulled && !nowCulled) {
          // RE-ENTRY only (culled → visible): restore the currently-ACTIVE
          // part meshes. Only touch occupied slots (`emitter.parts[i]`
          // non-null) — free slots are already invisible and must stay so.
          // The normal emit/kill path keeps it consistent afterward. Pure
          // visibility flip — no reparent, no geometry/material churn.
          //
          // The culled direction is NOT handled here any more: hiding on the
          // TRANSITION only was the RP6 visibility leak (2026-07-15). A
          // transition fires once and then trusts the meshes to stay hidden,
          // which is not a property this manager owns — `mesh.visible` is
          // plain shared state on an object parented into staticsGroup, and
          // any per-frame writer (statics.js cullStaticsGroup did exactly
          // this) silently wins against a write that happens every
          // `_RP6.recheckInterval` ticks. Enforcing "culled ⇒ hidden" EVERY
          // tick below makes the cull authoritative instead of hoping.
          //
          // Re-entry also clears the off-screen dwell stamp: the count-bounded
          // force-stop bound below measures CONTINUOUS time culled only.
          emitter._rp6CulledSinceSec = undefined;
          // PLIFECYCLE-2 (a): a frozen persistent emitter resumes at the age it
          // was culled at (no-op unless `_rp6FrozenAt` was stamped below).
          _rp6Thaw(emitter, currentTime());
          _setPartsVisible(emitter, true);
        } else if (nowCulled && !wasCulled && emitter.stopped !== true
                   && _isPersistentEmitter(emitter) && cullFreeze) {
          // PLIFECYCLE-2 (a): freeze a running persistent emitter's ages for
          // as long as it stays culled (retail degraded birthtime reset).
          emitter._rp6FrozenAt = currentTime();
        }
      }

      if (emitter._rp6Culled === true) {
        if (emitter.stopped !== true && _isPersistentEmitter(emitter) && emitter.stopEmitter === protoStop) {
          if (!(leanCulled && emitter._instKey !== null && emitter._instKey !== undefined)) {
            _setPartsVisible(emitter, false);
          }
          continue;
        }
        // Off-screen: SKIP the expensive per-particle work ONLY while the
        // emitter is still actively emitting. Advance its stop bound so a
        // time/count-limited emitter flips `stopped`.
        //
        // CRITICAL (RP6 fix, 2026-06-08): once an emitter is `stopped` we
        // must NOT keep skipping updateParticles(), because killParticle()
        // — the SOLE place `numParticles` decrements — only ever runs
        // inside updateParticles(). If we `continue`d here for a stopped
        // emitter, a time-bounded emitter that was culled while it still
        // held live particles would flip `stopped=true` (wall-clock) but
        // its `numParticles` would stay pinned > 0 forever (its particle
        // lifetimes are also frozen because Particle.update only runs in
        // updateParticles()), so the `stopped && numParticles===0` removal
        // predicate would NEVER be satisfied while off-screen → the
        // emitter (plus its per-slot meshes + cloned materials) leaks in
        // particleTable until the player happens to look back at it.
        //
        // updateParticles() is CHEAP for a stopped emitter: the `if
        // (!this.stopped)` emit branch is skipped, so it does only the
        // kill-walk (particle.update + killParticle over the active
        // slots), which is exactly what we need to age the frozen
        // particles out and drain numParticles to 0. When it returns
        // false (no particles left AND stopped) we remove it — the normal
        // auto-finish path, now actually reachable while culled.
        //
        // Persistent (totalParticles==0 && totalSeconds==0) emitters never
        // stop here — they're MEANT to run forever and simply resume on
        // re-entry (the intended perf win), so we keep skipping their
        // walk entirely (PLIFECYCLE-2: with their ages frozen, see
        // `_rp6Thaw`). One-shot PlayEffect emitters additionally carry a
        // reaper on the spawning side (play_effect_vfx ONE_SHOT_LIFETIME_MS:
        // stop-then-reap for persistent ones, a far backstop for finite ones).
        //
        // PLIFECYCLE-2 (b): a FINITE emitter keeps emitting VIRTUALLY on the
        // retail schedule while culled, so the stopEmitter() below flips on
        // its count as well as its clock.
        if (emitter.stopped !== true && emitter.info && !_isPersistentEmitter(emitter)
            && cullFreeze) {
          try { _rp6VirtualEmit(emitter, currentTime()); } catch (_) {}
        }
        try {
          if (typeof emitter.stopEmitter === "function") emitter.stopEmitter();
        } catch (_) {}
        // 2026-08-03 — the paragraph above is only true for TIME-bounded
        // emitters. `stopEmitter()` (particle_emitter.js:318-330) has exactly
        // two stop conditions: `totalSeconds > 0` elapsed (wall-clock — still
        // advances while culled, fine) and `totalEmitted >= totalParticles`
        // (frozen while culled, since only updateParticles() emits). A
        // COUNT-bounded emitter (totalParticles > 0, totalSeconds === 0) culled
        // before it finished emitting therefore never flips `stopped`, never
        // drains, and stays pinned in particleTable holding its partStorage
        // meshes + cloned materials — the exact leak this branch's comment
        // claims to have closed. Force the stop after a conservative
        // continuous off-screen dwell so the normal drain + auto-remove path
        // becomes reachable. Persistent (0/0) emitters are excluded, so they
        // still "run forever and resume on re-entry" as intended.
        if (emitter.stopped !== true && (emitter.info?.totalParticles | 0) > 0) {
          const nowSec = currentTime();
          if (emitter._rp6CulledSinceSec === undefined) {
            emitter._rp6CulledSinceSec = nowSec;
          } else if (nowSec - emitter._rp6CulledSinceSec >= _RP6.culledStopSeconds) {
            emitter.stopped = true;
            PARTICLE_RP6_STATS.culledForceStopped += 1;
          }
        }
        let drained = false;
        if (emitter.stopped === true) {
          // Drain the stopped emitter's remaining particles instead of
          // waiting for numParticles to reach 0 organically (it can't,
          // while the full walk is skipped). updateParticles() does no
          // emission when stopped — just the kill-walk.
          // PLIFECYCLE-2 (a): a persistent emitter stopped while frozen drops
          // its frozen interval ONCE here (the stamp is cleared), then ages
          // normally on this drain; re-entry finds no stamp, so no time is
          // counted twice.
          _rp6Thaw(emitter, currentTime());
          drained = !emitter.updateParticles();
          if (drained) removeIds.push(id);
        }
        // AUTHORITATIVE (2026-07-15): culled ⇒ hidden, re-asserted EVERY tick
        // for EVERY culled emitter — not once on the transition, and not only
        // on the stopped-drain path (which is where this used to live: its
        // comment already named the reason, that the kill-walk's
        // particle.update() flips a still-living slot back to visible via
        // particle.js setTranslucency, but scoped the cure to the drain
        // window). Any writer of `mesh.visible` that runs per-frame beats a
        // per-transition write; re-asserting per tick is what actually holds
        // the cull's GPU-submission savings. Free slots are already invisible;
        // `_setPartsVisible` reads before it writes, so the steady state is a
        // compare per occupied slot and no property churn.
        // ?particleCulledLean: an INSTANCED emitter's slot meshes are never in
        // the scene graph (addEmitter / _applyInstancing detach them — they are
        // transform+opacity carriers read by _appendInstances), so their
        // `visible` draws nothing either way; a culled instanced emitter
        // vanishes because it does not append. The walk was 27% of the static
        // tick (1070 profile, `_setPartsVisible` 82.6 ms of 302 ms; every
        // static emitter was instanced and persistent in the live probe).
        // Per-mesh emitters keep the per-tick re-assert above.
        if (!drained && !(leanCulled && emitter._instKey !== null && emitter._instKey !== undefined)) {
          _setPartsVisible(emitter, false);
        }
        emitter._emitterCellHidden = cellGate ? _emitterCellHidden(emitter, cellLookup) : false;
        continue;
      }

      let alive = true;
      let distSq = emitter._camDistSq;
      if (distSq === undefined && camForDist && camForDist.position) {
        if (rp6CullSphere(emitter, _rp6WorldPos) >= 0) {
          const dx = _rp6WorldPos.x - camForDist.position.x;
          const dy = _rp6WorldPos.y - camForDist.position.y;
          const dz = _rp6WorldPos.z - camForDist.position.z;
          distSq = dx * dx + dy * dy + dz * dz;
          emitter._camDistSq = distSq;
        }
      }
      const isFar = far30Hz && distSq !== undefined && distSq > 1225;
      if (isFar && emitter._lastFarTick !== undefined && (tickNow - emitter._lastFarTick) < 0.032 && !(emitter.stopped && emitter.numParticles === 0)) {
        // 30 Hz stride for far emitters (>35m): skip updateParticles simulation this frame
      } else {
        if (isFar) emitter._lastFarTick = tickNow;
        alive = emitter.updateParticles();
      }

      if (!alive) {
        emitter._emitterCellHidden = false;
        removeIds.push(id);
      } else if (emitter.filmHidden === true) {
        // Film mode (2026-10-13, ?filmMode=on, DEFAULT OFF): render-only lens
        // hide (film/runtime/safety.js — a cloud on the lens). Same shape as
        // the cell gate below: the simulation above already ran; instanced =
        // no append (its instances vanish with this tick's bucket reset),
        // per-mesh = occupied slots hidden, re-asserted every tick. Clearing
        // the flag restores both next tick (the append resumes; updateParticles
        // re-shows live slots). Only the film runtime sets the flag.
        emitter._emitterCellHidden = false;
        if (emitter._instKey === null || emitter._instKey === undefined) {
          _setPartsVisible(emitter, false);
        }
      } else if (cellGate && _emitterCellHidden(emitter, cellLookup)) {
        // `?particleCellGate` (default ON): the anchor's EnvCell is not drawn this frame.
        // The simulation above already ran (retail CObjCell::IsInView == 1 —
        // see the flag note); withhold only the draw. Instanced: no append, so
        // its instances vanish with this tick's bucket reset. Per-mesh: hide
        // the occupied slots, re-asserted every tick like the RP6 cull. The
        // billboard pass only orients the draw frame, so it is skipped too.
        emitter._emitterCellHidden = true;
        if (emitter._instKey === null || emitter._instKey === undefined) {
          _setPartsVisible(emitter, false);
        }
        cellHidden += 1;
        PARTICLE_RP6_STATS.cellHiddenEmitterTicks += 1;
        PARTICLE_RP6_STATS.cellHiddenParticleTicks += emitter.numParticles | 0;
      } else if (gpOn && emitter._gp === true) {
        // ?gpuParticles: the shader faces and places the particles; the CPU
        // appends record indices (same membership and order as below).
        emitter._emitterCellHidden = false;
        this._gpAppend(emitter);
      } else {
        emitter._emitterCellHidden = false;
        if (bbCamera && emitter.info) {
          if (emitter.info.billboard) {
            // On-screen, still live, opted-in: face its flat sprite quads at
            // the camera so they aren't edge-on invisible (HANDOFF Bug 3).
            _billboardEmitter(emitter, bbCamera, this._scene);
          } else if (emitter._bbMode) {
            // Retail deg_mode 2-5 facing for DAT-replay emitters (waterfall
            // sheets, golem spray, flames) — calc_draw_frame parity. See the
            // billboard header block for the decomp trail.
            _billboardEmitterRetail(emitter, bbCamera, emitter._bbMode, this._scene);
          }
        }
        // AFTER the billboard pass — transforms are final for this frame.
        if (emitter._instKey !== null && emitter._instKey !== undefined) {
          this._appendInstances(emitter);
        }
      }
    }
    this._finalizeInstBuckets(gpOn);
    // ?gpuParticles: this tick's record / row writes → one range per touched texture row.
    if (gpOn) gpEndTick(this);
    this.cellHiddenLastTick = rustOut !== null ? cellHidden + rustOut.cellHidden : cellHidden;
    const removals = rustOut !== null && rustOut.finished.length > 0
      ? this._mergeRustRemovals(removeIds, rustOut.finished)
      : removeIds;
    for (const id of removals) {
      const e = this.particleTable.get(id);
      // Free remaining meshes from the scene (the slot loop in
      // updateParticles already removed the active ones; PartStorage may
      // still hold mesh refs that were never claimed).
      if (e && e.parts) {
        for (let i = 0; i < e.parts.length; i++) {
          const m = e.parts[i];
          if (m && m.parent) m.parent.remove(m);
        }
      }
      // Wave 3 / L1 fix (2026-05-28) — closes the TODO(E3) below in
      // destroyParticleEmitter. Walk partStorage to free per-slot cloned
      // materials on auto-finish; same disposal pattern destroyParticleEmitter
      // applies on explicit teardown, but reachable here when an emitter
      // ages out naturally via updateParticles() returning false.
      if (e && e.partStorage) {
        for (let i = 0; i < e.partStorage.length; i++) {
          const slotMesh = e.partStorage[i];
          if (!slotMesh) continue;
          this._reclaimSlotMaterial(slotMesh.material);
        }
      }
      this._releaseTier1(e);
      // ?gpuParticles: zero + free its spawn records and its row.
      if (e && e._gp !== undefined) e._gpRelease();
      this.particleTable.delete(id);
      if (this._jsTable !== null) this._jsTable.delete(id);
      // PLIFECYCLE-3: tell the owner registry this emitter finished (see the
      // ctor note on `onEmitterRemoved`). Never let a listener break the tick.
      if (typeof this.onEmitterRemoved === "function") {
        try { this.onEmitterRemoved(id, this); } catch (_) {}
      }
    }
  }

  /**
   * Append one emitter's live particles to its (gfxobj, renderLayer) bucket
   * (created on first use). The slot meshes are scene-detached, so
   * `mesh.matrix` is already in `_scene`-local space — the same space the
   * bucket (identity, child of `_scene`) instances live in, so the matrix
   * copies straight across.
   *
   * BUCKET KEYING (2026-08-04): buckets were keyed by gfxobj alone. An
   * InstancedMesh is ONE scene object with ONE layer mask and three.js has no
   * per-instance layer, so a bucket holding both an indoor fountain and an
   * outdoor torch that share a gfxobj can only be given one answer, and either
   * choice is the bug: hoisting the whole bucket reintroduces exactly the
   * over-hoisting the retired `?indoorParticleLayer` sweep was rejected for
   * (outdoor particles drawing over the interior inside the punched doorway),
   * and leaving it on layer 0 loses the interior ones. So the key is now the
   * PAIR. Rejected alternatives: (a) hoist-if-any-member — the sweep's bug;
   * (b) force layered emitters onto the per-mesh path — silently forfeits the
   * draw-call collapse for precisely the dense interior fountains that motivate
   * instancing, and only when `?particleInstancing=on`, i.e. an invisible
   * asymmetry. Cost of the pair key is at most ONE extra bucket per gfxobj that
   * appears both indoors and outdoors (+1 draw call), against the 627→N
   * collapse instancing already buys.
   */
  _appendInstances(emitter) {
    const parts = emitter.parts;
    if (!parts || !parts.length) return;
    const gfx = emitter._instKey >>> 0;
    const layer = emitter.renderLayer | 0;
    const alpha = emitter._instAlpha === true;
    // 2026-10-07 `?skyGlow`: sky-chain emitters never share a bucket (or the
    // shared alpha bucket) with world emitters — their material is patched.
    const sky = emitter.skyGlow === true;
    let key = emitter._instBucketKey;
    if (!key || emitter._instBucketLayer !== layer || emitter._instBucketAlpha !== alpha || emitter._instBucketSky !== sky) {
      key = `${gfx}|${layer}${alpha ? "|a" : ""}${sky ? "|sky" : ""}`;
      emitter._instBucketKey = key;
      emitter._instBucketLayer = layer;
      emitter._instBucketAlpha = alpha;
      emitter._instBucketSky = sky;
    }
    let bucket = null;
    if (alpha && !sky && particleSharedAlphaEnabled()) {
      bucket = sharedAlphaBuckets.acquire(key, this._scene, _alphaMatSig(emitter._instBaseMat),
        () => { const im = this._makeBucketIm(emitter, gfx, layer, alpha); im.name += "-s"; return im; }, _sharedFrameId());
    }
    if (!bucket) bucket = this._instBuckets.get(key);
    if (!bucket) {
      const im = this._makeBucketIm(emitter, gfx, layer, alpha);
      this._scene.add(im);
      bucket = { im, n: 0, alpha };
      this._instBuckets.set(key, bucket);
    }
    // Grow before writing if this emitter could overflow the buffer.
    const need = bucket.n + emitter.numParticles;
    if (need > bucket.im.instanceMatrix.count) _growBucket(bucket, need, bucket.scene || this._scene);
    const im = bucket.im;
    const cap = im.instanceMatrix.count;
    let n = bucket.n;
    // `?particleFx` buckets read (opacity, age, row + seed) — see particle_fx.js.
    const fx = im.userData?.particleFx === true && im.instanceColor;
    const col = fx ? im.instanceColor.array : null;
    const row = emitter._fxRow | 0;
    const particles = emitter.particles;
    // Tier 1 `?fxKids`: this emitter's children ride the same walk.
    const kids = fx && this._kidsOn && row > 0 && particleFxTier1(row).kids > 0
      ? (this._kids || (this._kids = new ParticleFxKids(this._scene)))
      : null;
    // Tier 2 `?fxMotion`: a stretch row's velocity rides the instance matrix's
    // bottom row (the FX programs compiled with HB_FX_MOTION strip it again).
    const motion = fx && row > 0 && particleFxMotionOn() && particleFxTier2(row).stretch > 0;
    const mArr = motion ? im.instanceMatrix.array : null;
    const nowSec = (kids || motion) ? currentTime() : 0;
    for (let i = 0; i < parts.length && n < cap; i++) {
      const m = parts[i];
      if (!m || m.visible === false) continue;
      m.updateMatrix();
      im.setMatrixAt(n, m.matrix);
      // Per-particle opacity rides the instance color: folded into rgb for
      // additive (exact), read back as ALPHA by the alpha bucket's shader.
      // Slot carriers: setTranslucency's `userData.__op` (the shared carrier
      // material holds none); the material read is the pre-carrier fallback.
      const op = m.userData?.__op ?? m.material?.opacity ?? 1;
      if (fx) {
        const p = particles ? particles[i] : null;
        const o = n * 3;
        const age = particleFxAge(p);
        const seed = particleFxSeed(emitter, i, p ? p.lifetime : 0);
        col[o] = op;
        col[o + 1] = age;
        col[o + 2] = particleFxPacked(row, seed);
        if (kids) kids.pushParticle(emitter, i, m.matrix.elements, age, op, row, seed, nowSec);
        if (mArr) {
          const v = particleFxSlotVelocity(emitter, i, m.matrix.elements, seed, nowSec, _fxVelOut);
          const o16 = n * 16;
          mArr[o16 + 3] = v[0]; mArr[o16 + 7] = v[1]; mArr[o16 + 11] = v[2];
        }
      } else {
        _instColor.setRGB(op, op, op);
        im.setColorAt(n, _instColor);
      }
      n += 1;
    }
    bucket.n = n;
  }

  /**
   * `?gpuParticles` (DEFAULT OFF; gpu_particles.js): `_appendInstances` for a
   * gpu emitter. The same bucket (key + `|gp`, so a gpu emitter never shares
   * with a legacy one), the same growth, and the same membership and order —
   * live slots in slot order, skipping `trans >= 1` (today's `m.visible`
   * test, which setTranslucency set from the very same f64 expression). Per
   * particle it writes only the record index into `instanceColor.r`; an alpha
   * bucket also gets the f64 twin position (its back-to-front sort key) and a
   * kid row the twin for `pushParticle`. The shader does the rest.
   */
  _gpAppend(emitter) {
    const parts = emitter.parts;
    if (!parts || !parts.length) return;
    const gfx = emitter._instKey >>> 0;
    const layer = emitter.renderLayer | 0;
    const alpha = emitter._instAlpha === true;
    const key = `${gfx}|${layer}${alpha ? "|a" : ""}|gp`;
    let bucket = null;
    if (alpha && particleSharedAlphaEnabled()) {
      bucket = sharedAlphaBuckets.acquire(key, this._scene, _alphaMatSig(emitter._instBaseMat),
        () => { const im = this._makeBucketIm(emitter, gfx, layer, alpha); im.name += "-s"; return im; }, _sharedFrameId());
      if (bucket && bucket.gp !== true) bucket.gp = true;
    }
    if (!bucket) bucket = this._instBuckets.get(key);
    if (!bucket) {
      const im = this._makeBucketIm(emitter, gfx, layer, alpha);
      this._scene.add(im);
      bucket = { im, n: 0, alpha, gp: true };
      this._instBuckets.set(key, bucket);
    }
    const need = bucket.n + emitter.numParticles;
    if (need > bucket.im.instanceMatrix.count) _growBucket(bucket, need, bucket.scene || this._scene);
    const im = bucket.im;
    const cap = im.instanceMatrix.count;
    let pos = null;
    if (alpha) {
      pos = bucket.gpPos;
      if (!pos || pos.length < cap * 3) {
        const np = new Float32Array(cap * 3);
        if (pos) np.set(pos.subarray(0, Math.min(pos.length, np.length)));
        bucket.gpPos = pos = np;
      }
    }
    // the emitter row (billboard mode, a parent-local anchor + velocity)
    const plFrame = gpPrepareAppend(emitter, _billboardLocalNormal);
    const fx = im.userData?.particleFx === true;
    const row = emitter._fxRow | 0;
    const kids = fx && this._kidsOn && row > 0 && particleFxTier1(row).kids > 0
      ? (this._kids || (this._kids = new ParticleFxKids(this._scene)))
      : null;
    const nowSec = kids ? currentTime() : 0;
    const col = im.instanceColor.array;
    const recs = emitter._gpRec;
    const seeds = emitter._gpSeed;
    const particles = emitter.particles;
    const type = emitter.info.particleType;
    if (_gpTw === null) { _gpTw = [0, 0, 0]; _gpKidE = new Array(16).fill(0); }
    const tw = _gpTw;
    let n = bucket.n;
    for (let i = 0; i < parts.length && n < cap; i++) {
      if (parts[i] === null) continue;
      const p = particles[i];
      const trans = gpSlotTrans(p);
      if (trans >= 1.0) continue;
      col[n * 3] = recs !== null ? recs[i] : 0;
      if (pos !== null || kids !== null) {
        gpTwinPos(p, type, plFrame !== null ? plFrame : p.startFrame.position, tw);
        if (pos !== null) { const o = n * 3; pos[o] = tw[0]; pos[o + 1] = tw[1]; pos[o + 2] = tw[2]; }
        if (kids !== null) {
          const e = _gpKidE;
          e[12] = tw[0]; e[13] = tw[1]; e[14] = tw[2];
          kids.pushParticle(emitter, i, e, particleFxAge(p), Math.max(0.0, Math.min(1.0, 1.0 - trans)), row, seeds !== null ? seeds[i] : 0, nowSec);
        }
      }
      n += 1;
    }
    bucket.n = n;
  }

  /**
   * `?particlesOverClouds` source: push this manager's live draw objects —
   * its non-empty instanced buckets and the active slot meshes of per-mesh
   * emitters — minus the sky chain. Shared alpha buckets are pushed once by
   * `collectParticlesOverClouds`. Filtering (visibility, layers, lit
   * materials) is the collector's job (particles_over_clouds.js).
   * 2026-10-20 (streaming-hitch-1, `?lateFxWarm`): `all` (the program warm,
   * particles_over_clouds.js warmLateFx) also pushes the parked buckets
   * (count 0), every kids layer mesh and every claimed slot mesh, drawn or
   * not — still never the sky chain.
   */
  _collectParticlesOverClouds(out, all = false) {
    for (const b of this._instBuckets.values()) {
      const im = b.im;
      if (im && (all || im.count > 0) && im.userData?.skyChain !== true) out.push(im);
    }
    // Tier 1 `?fxKids`: the children draw with their parents (after the clouds).
    if (this._kids) {
      if (all) { for (const l of this._kids.layers.values()) if (l.mesh) out.push(l.mesh); }
      else this._kids.collect(out);
    }
    for (const e of this.particleTable.values()) {
      // Instanced emitters keep their slot meshes off the graph (_NOOP seams).
      if (e.skyGlow === true || e._onMeshActive === _NOOP) continue;
      const parts = e.parts;
      if (!parts) continue;
      for (let i = 0; i < parts.length; i++) {
        const m = parts[i];
        if (m && (all || (m.visible === true && m.parent))) out.push(m);
      }
    }
  }

  /** One bucket's InstancedMesh (not yet parented) for an emitter's (gfxobj, layer, blend). */
  _makeBucketIm(emitter, gfx, layer, alpha) {
    const mat = emitter._instBaseMat.clone();
    followParticleMap(mat, emitter._instBaseMat);
    if (alpha) {
      _configureAlphaBucketMaterial(mat);
    } else {
      mat.transparent = true;
      mat.blending = THREE.AdditiveBlending;
      mat.depthWrite = false;
      mat.opacity = 1; // folded into the per-instance color
      mat.vertexColors = true; // required for vColor (== instanceColor) to reach diffuse
    }
    // Same three r184 two-pass as the per-slot path above (see meshFactory):
    // transparent + DoubleSide submits the mesh twice. Cheaper here — it costs
    // 2 draws per BUCKET, not per particle — but it is the same flat-quad
    // geometry (`emitter._instGeom`), so the second pass is equally wasted and
    // equally pixel-identical to drop.
    mat.forceSinglePass = true;
    mat.userData.__cacheOwned = false;
    mat.userData.__disposable = true;
    // 2026-10-09 `?particleFx` — the per-emitter upgrade shader, on every bucket
    // except the sky chain (owner rule: the sky's gaseous sheets stay subtle).
    // After the blend config (it keeps blending/alphaTest/depthWrite), before
    // the additive fog (whose `fade` mode chains onto this hook).
    const fxMat = emitter.skyGlow !== true && particleFxEnabled() &&
      applyParticleFxMaterial(mat, { additive: !alpha });
    // 2026-10-07 `?skyGlow` — after the blend config above (it keeps it).
    const sky = emitter.skyGlow === true && applySkyGlowMaterial(mat);
    // 2026-10-30 `?gpuParticles` (DEFAULT OFF) — a gpu emitter's bucket evaluates
    // the motion in its vertex shader (gpu_particles.js). After the FX patch,
    // BEFORE the additive fog: the fog's live switch restores the hook it saved.
    const gpMat = emitter._gp === true && applyGpParticleMaterial(mat, { fx: fxMat === true });
    // 2026-10-07 `?additiveFogBlack` — the additive bucket (the path that draws
    // nearly every additive particle by default) gets the same retail no-fog as
    // the per-slot clones; one program for all of them. Sky glows are skipped.
    if (!alpha) applyAdditiveParticleFog(mat);
    const im = new THREE.InstancedMesh(emitter._instGeom, mat, _INST_BUCKET_MIN_CAP);
    im.count = 0;
    im.name = `particle-inst-0x${gfx.toString(16)}${layer ? `-L${layer}` : ""}${alpha ? "-a" : ""}${sky ? "-sky" : ""}`;
    // RP6 culls per emitter by contribution; three's per-object test would
    // measure the bucket's identity-placed bounds, not the particles'.
    im.frustumCulled = false;
    im.matrixAutoUpdate = false;
    im.updateMatrix();
    // `skyChain`: every sky-chain bucket, patched or not (the map-less storm
    // lightning box keeps `skyGlow: false`) — `?particlesOverClouds` leaves the
    // whole sky chain behind the clouds.
    im.userData = { isParticleInstanced: true, gfxObjId: gfx, renderLayer: layer, alpha, skyGlow: !!sky,
      skyChain: emitter.skyGlow === true, particleFx: fxMat === true };
    // ?gpuParticles: the glow provider wraps this bucket's glow twin material too.
    if (gpMat === true) im.userData.gp = true;
    // Same emission-time layer the singleton slot meshes get (meshFactory).
    if (layer > 0) im.layers.set(layer);
    // ?particleAlphaRetail (default on): with no depth write the alpha buckets
    // must draw BEFORE the additive ones (three sorts these identity-placed
    // buckets by renderOrder, then creation id) — additive adds on top in any
    // order, a later alpha bucket would paint over spray in front of it.
    if (alpha && particleAlphaRetailEnabled()) im.renderOrder = PARTICLE_ALPHA_RETAIL_ORDER;
    im.setColorAt(0, _instColor.setRGB(1, 1, 1));
    _markBucketDynamic(im); // ?particleUploadRange — before the first upload
    return im;
  }

  /**
   * Re-point ONE existing emitter at the instanced or the per-mesh path.
   * Diagnostic only (runtime A/B) — addEmitter already routes new emitters.
   *
   * Toggling ON needs the geometry + the base material and its blend class,
   * which addEmitter captured from locals long out of scope. Geometry is SHARED
   * across slots, so any partStorage slot mesh gives it. The base material and
   * blend class are stored on the emitter at creation (`_baseMat` /
   * `_baseIsAdditive`, slot carriers 2026-10-13): an instanced slot holds the
   * shared carrier, not a blend-configured clone, so it can no longer be probed
   * for them. An emitter built without them (not through addEmitter) still
   * falls back to probing its per-slot clone's blending.
   */
  _applyInstancing(emitter, on) {
    try {
      const wasOn = emitter._instKey !== null && emitter._instKey !== undefined;
      if (on === wasOn) return wasOn;
      // ?rustParticles: toggling a kernel-owned emitter OFF first hands it back
      // to JS with its exact state (then the OFF branch below runs on it).
      if (!on && emitter._rustShell) {
        if (!this._rust || !this._rust.convertToJs(emitter)) return wasOn;
        this._jsTableDirty = true; // setInstancing rebuilds `_jsTable` once
      }
      if (on) {
        const probe = (emitter.partStorage || []).find(Boolean);
        if (!probe || !probe.geometry || !probe.material) return false;
        const hasBase = emitter._baseMat !== undefined;
        const base = hasBase ? emitter._baseMat : probe.material;
        if (!base) return false;
        const alpha = hasBase
          ? emitter._baseIsAdditive !== true
          : probe.material.blending !== THREE.AdditiveBlending;
        if (alpha && !particleInstancingAlphaEnabled()) return false;
        emitter._instAlpha = alpha;
        const g = _instGeometryFor(probe.geometry);
        if (!g) return false;
        emitter._instKey = (emitter.info?.hwGfxObjId ?? 0) >>> 0;
        emitter._instGeom = g;
        emitter._instBaseMat = base;
        emitter._onMeshActive = _NOOP;
        emitter._onMeshFree = _NOOP;
        // The bucket represents these particles now — pull the meshes out of the
        // scene or they would draw TWICE (once per mesh, once per instance).
        for (const m of (emitter.parts || [])) { if (m && m.parent) m.parent.remove(m); }
        // Slot carriers: the off-graph slots give their clones back to the pool.
        if (hasBase && particleSlotCarrierEnabled()) this._carrySlotMaterials(emitter);
        return true;
      }
      // OFF: restore the per-mesh path. Only clear seams WE installed.
      // ?gpuParticles: the emitter goes back to today's per-slot update first.
      if (emitter._gp === true) gpConvertToMesh(emitter);
      emitter._instKey = null; emitter._instGeom = null; emitter._instBaseMat = null;
      if (emitter._onMeshActive === _NOOP) emitter._onMeshActive = null;
      if (emitter._onMeshFree === _NOOP) emitter._onMeshFree = null;
      // Slot carriers → real per-slot clones BEFORE the meshes rejoin the scene.
      this._materializeSlotMaterials(emitter);
      // Re-attach live particles; RP6 owns their visibility, so mirror its
      // current decision rather than forcing them visible.
      const vis = emitter._rp6Culled !== true;
      for (const m of (emitter.parts || [])) {
        if (!m) continue;
        if (!m.parent && this._scene) this._scene.add(m);
        m.visible = vis;
      }
      return false;
    } catch (_) { return false; }
  }

  /**
   * Flip every emitter of THIS manager between the instanced and per-mesh
   * paths, in place, without a reload. Returns a diag snapshot.
   */
  setInstancing(on) {
    const want = !!on && this._instancing;
    let flipped = 0;
    for (const [, e] of this.particleTable) {
      const before = e._instKey !== null && e._instKey !== undefined;
      const after = this._applyInstancing(e, want);
      if (before !== after) flipped++;
    }
    if (this._jsTableDirty === true) { this._jsTableDirty = false; this._rebuildJsTable(); }
    if (!want) {
      // Drop the buckets so nothing stale draws; they rebuild on the next tick
      // if we flip back.
      for (const b of this._instBuckets.values()) disposeBucket(b.im);
      this._instBuckets.clear();
    }
    return { on: want, flipped, ...this.instancingDiag() };
  }

  /** Diagnostic counters for the runtime A/B. */
  instancingDiag() {
    let instEmitters = 0, liveParticles = 0, meshesInScene = 0;
    // Slot carriers (2026-10-13): built slots holding the shared carrier vs a
    // per-slot material of their own (per-mesh emitters, `?particleSlotCarrier=off`).
    let slotCarriers = 0, slotMaterials = 0;
    // ?rustParticles: kernel-owned emitters and their created slots (no meshes).
    let rustEmitters = 0, rustSlots = 0;
    for (const [, e] of this.particleTable) {
      if (e._instKey !== null && e._instKey !== undefined) instEmitters++;
      liveParticles += e.numParticles | 0;
      if (e._rustShell) { rustEmitters++; rustSlots += e._createdSlots | 0; continue; }
      for (const m of (e.parts || [])) if (m && m.parent) meshesInScene++;
      for (const m of (e.partStorage || [])) {
        if (!m) continue;
        if (_isSlotCarrier(m.material)) slotCarriers++; else slotMaterials++;
      }
    }
    let buckets = 0, instances = 0;
    for (const b of this._instBuckets.values()) { buckets++; instances += b.im.count | 0; }
    return { emitters: this.particleTable.size, instEmitters, liveParticles, meshesInScene, buckets, instances,
      slotCarriers, slotMaterials, ...(this._rust !== null ? { rustEmitters, rustSlots } : {}),
      sharedAlphaBuckets: sharedAlphaBuckets.buckets.size, sharedAlpha: { ...sharedAlphaBuckets.stats } };
  }

  /** Publish this tick's instance counts + buffer uploads. */
  _finalizeInstBuckets(gpOn) {
    // Tier 1 `?fxKids`: publish this tick's children (and reap idle layers).
    if (this._kids) this._kids.finish();
    // ?particleSharedAlpha: every manager republishes the shared buckets (protocol note above).
    if (sharedAlphaBuckets.buckets.size > 0) {
      // ?rustParticles: the same V8-ordered sort, run by the kernel.
      sharedAlphaBuckets.finalize(_sharedFrameId(), this._instSortCamWorld,
        this._rust !== null ? this._rustSort : _sortBucketBackToFront, gpOn);
    }
    if (this._instBuckets.size === 0) return;
    // Map deletion during for..of is safe (visited entries only).
    for (const [key, b] of this._instBuckets) {
      const im = b.im;
      if (b.n === 0) {
        if (b._rustN !== undefined) b._rustN = undefined;
        // Idle: park it dark first (a stale `count` would keep drawing last
        // tick's instances), then reap once the idle window elapses so the
        // grown instance buffers are actually released. ?particleUploadRange:
        // the park sets count 0 only (no upload of nothing). ?gpuParticles: a
        // gpu bucket's (dummy) instance matrix is never re-uploaded.
        if (gpOn === true && b.gp === true) { if (im.count !== 0) im.count = 0; } else _parkBucket(im);
        b.idle = (b.idle | 0) + 1;
        if (b.idle >= _INST_BUCKET_IDLE_TICKS) {
          disposeBucket(im);
          this._instBuckets.delete(key);
        }
        continue;
      }
      b.idle = 0;
      if (gpOn === true && b.gp === true) {
        // ?gpuParticles: today's sort on the twin positions, then only the record
        // indices go up (the instance matrix is a dummy the shader replaces).
        if (b.alpha && this._instSortCam) _sortGpBucketBackToFront(im, b.n, this._instSortCam, b.gpPos);
        _publishGpBucket(im, b.n);
        continue;
      }
      // ?rustParticles: an own bucket filled only by the kernel this tick was
      // sorted there already (same sort, same camera).
      let rustSorted = false;
      if (b._rustN !== undefined) { rustSorted = b._rustN === b.n; b._rustN = undefined; }
      if (b.alpha && this._instSortCam && !rustSorted) _sortBucketBackToFront(im, b.n, this._instSortCam);
      // ?particleUploadRange: count = n and upload only [0, n), not the capacity.
      _publishBucket(im, b.n);
    }
  }

  // Whole scene only. Normal emitter removal keeps the pools for reuse.
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    _allManagers.delete(this);
    _instManagers.delete(this);
    this.setCellLookup(null);
    for (const id of this.particleTable.keys()) {
      this.destroyParticleEmitter(id);
      try { this.onEmitterRemoved?.(id, this); } catch (_) {}
    }
    this.onEmitterRemoved = null;
    for (const b of this._instBuckets.values()) disposeBucket(b.im);
    this._instBuckets.clear();

    // Other managers with the same transform can use buckets hosted
    // here. Drop only this scene's hosts. Live contributors rebuild in
    // their own group on the next tick.
    for (const [key, b] of sharedAlphaBuckets.buckets) {
      if (b.scene !== this._scene) continue;
      disposeBucket(b.im);
      sharedAlphaBuckets.buckets.delete(key);
    }
    for (const pool of this._materialPool.values()) {
      for (const mat of pool) _disposeMaterialIfOwned(mat);
    }
    this._materialPool.clear();
    this._kids?.dispose();
    this._kids = null;
    gpReleaseManager(this);
    this._rust?.sys.free?.();
    this._rust = null;
    this._disposeModels?.();
    this._disposeModels = null;
  }

  /** ACE `StopParticleEmitter()` (ParticleManager.cs:66-73). */
  stopParticleEmitter(emitterId) {
    if (emitterId === 0) return false;
    const e = this.particleTable.get(emitterId);
    if (!e) return false;
    e.stopped = true;
    return true;
  }

  /** ACE `DestroyParticleEmitter()` (ParticleManager.cs:75-81). */
  destroyParticleEmitter(emitterId) {
    if (emitterId === 0) return false;
    const e = this.particleTable.get(emitterId);
    if (!e) return false;
    // ?rustParticles: drop a kernel-owned emitter (its fields freeze to plain
    // values; it has no slot meshes or materials of its own).
    if (e._rustShell && this._rust !== null) this._rust.remove(e);
    if (this._jsTable !== null) this._jsTable.delete(emitterId);
    if (e.parts) {
      for (let i = 0; i < e.parts.length; i++) {
        const m = e.parts[i];
        if (m && m.parent) m.parent.remove(m);
      }
    }
    // Perf E3 (2026-05-18): dispose per-slot cloned materials before
    // dropping the emitter from tracking. We walk `partStorage` (every
    // allocated mesh) rather than `parts` (only currently-claimed slots,
    // which may have been nulled by killParticle()) so that materials
    // from never-emitted slots are also released. Geometry is shared
    // across slots and cache-owned by the geometryFactory — we do NOT
    // dispose it here.
    //
    // Wave 3 / L1 fix (2026-05-28) — `tick()`'s auto-removal branch now
    // mirrors this disposal walk, so naturally-finishing emitters no
    // longer leak per-slot materials.
    //
    // 2026-08-03 — route through `_reclaimSlotMaterial`, which is what its own
    // contract already claimed ("replaces the two teardown-site dispose calls").
    // Only the tick() site had been converted, so THIS path — the one every
    // PlayEffect one-shot reap, entity-remove reap, LB-evict reap and
    // addEmitter-replace takes — still dispose()'d each clone and left the
    // pool starved, re-paying the per-cast clone churn the pool exists to kill.
    // Non-poolable materials still fall through to _disposeMaterialIfOwned
    // inside the helper, so cache-owned / untagged handling is unchanged.
    if (e.partStorage) {
      for (let i = 0; i < e.partStorage.length; i++) {
        const slotMesh = e.partStorage[i];
        if (!slotMesh) continue;
        this._reclaimSlotMaterial(slotMesh.material);
      }
    }
    this._releaseTier1(e);
    // ?gpuParticles: zero + free its spawn records and its row.
    if (e._gp !== undefined) e._gpRelease();
    return this.particleTable.delete(emitterId);
  }
}

/**
 * `?particlesOverClouds` (2026-10-07) — every live particle draw object of
 * every manager, for the composer's late pass (drawn after the cloud +
 * aerial composite instead of under it). Registered once at module load;
 * the pipeline filters and hides what it takes. The sky chain is excluded.
 * `opts.all` (2026-10-20, the `?lateFxWarm` program warm): every bucket,
 * parked or not (see `_collectParticlesOverClouds`).
 */
export function collectParticlesOverClouds(out, opts) {
  const all = opts?.all === true;
  for (const m of _allManagers) m._collectParticlesOverClouds(out, all);
  for (const b of sharedAlphaBuckets.buckets.values()) {
    if (b.im && (all || b.im.count > 0) && b.im.userData?.skyChain !== true) out.push(b.im);
  }
}
registerLateFxSource(collectParticlesOverClouds);

/**
 * Tier 1 `?fxGlow` (2026-10-10): the composer's glow effect draws every
 * additive FX bucket again, into its glow buffer, through this provider (see
 * particles_over_clouds.js `registerFxGlowProvider`). Alpha buckets are matter,
 * not light, and the sky chain stays as authored. `opts.all` (2026-10-20, the
 * `?lateFxWarm` program warm): parked buckets too. Only EXISTING FX buckets —
 * their tier variants are latched already, so the glow material the warm asks
 * `materialFor` for latches nothing new (particle_fx.js `_tier1Variant`).
 */
registerFxGlowProvider({
  collect(out, opts) {
    const all = opts?.all === true;
    for (const m of _allManagers) {
      for (const b of m._instBuckets.values()) {
        const im = b.im;
        if (im && (all || im.count > 0) && !b.alpha && im.userData?.particleFx === true && im.userData?.skyChain !== true) out.push(im);
      }
    }
  },
  materialFor(im) {
    const ud = im.userData || (im.userData = {});
    if (ud.__fxGlowMat === undefined) {
      ud.__fxGlowMat = makeParticleFxGlowMaterial(im.material) || null;
      followParticleMap(ud.__fxGlowMat, im.material);
      // ?gpuParticles (DEFAULT OFF): the twin shares the bucket's record indices,
      // so its program needs the same vertex patch (first use only).
      if (ud.gp === true && ud.__fxGlowMat) applyGpParticleMaterial(ud.__fxGlowMat, { fx: true });
    }
    return ud.__fxGlowMat;
  },
  setFrame: setParticleFxGlowFrame,
});
