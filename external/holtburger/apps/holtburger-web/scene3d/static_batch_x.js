// scene3d/static_batch_x.js — ?statBatchChunk: spatially-chunked consolidation
// of the per-LB ?staticBatch BatchedMeshes (design v2, 2026-07-03).
//
// HISTORY: v1 (?statBatchCrossLb) consolidated per-(LB, surface) batches into
// ONE ring-spanning BatchedMesh per material. CLOSED-NEGATIVE on the 1070:
// ring-spanning nodes forfeit node-level frustum culling (the per-LB batches
// only draw the ~10% in view) and pay a per-frame CPU walk over ~36k instances
// to build multidraw ranges — moving A/B measured 22.5 vs ~29 fps. The fix
// that survives from v1: re-feed idempotence (re-bake REPLACES an LB's
// contribution) and the per-LB eviction hook machinery.
//
// v2: one BatchedMesh per (region, surface material). Chunks are
// spatially bounded, so frustumCulled=true works — off-screen regions cost
// zero draws AND zero per-instance range-building (three culls the node by
// its BatchedMesh-level boundingSphere before any instance work). In-frustum
// chunks still dedupe geometry cross-LB within the region and draw as one
// multidraw each. Bounds maintenance is lazy: membership changes null
// `bm.boundingSphere`; three recomputes it at the next cull
// (Frustum.intersectsObject: `if (object.boundingSphere === null)
// object.computeBoundingSphere()` — three.core.js r184 :25320).
//
// Eviction/growth/idempotence are v1 machinery unchanged: per-LB membership
// gid lists + deleteGeometry cascade via scene3d._evictStaticBatchXForLb
// (wired at LRU construction AND re-installed per feed), lazy optimize() off
// the ~10 Hz PVS tick, doubling growth, sources stay in the LB disposables.
//
// DEFAULT-ON (2026-07-03 1070 A/B: rest 24->66 fps / 1,057->223 calls; moving
// ~29->~47 fps). `?statBatchChunk=off` escapes to the per-LB legacy path.

import * as THREE from "three";
import { batchedMaterialFor, holdBatchedMaterial, releaseBatchedMaterial } from "./batched_material_variant.js";
import { wrapOnBeforeRenderPerCamera } from "./batched_indirect_per_camera.js";
import { markBatchedRuns } from "./batched_runs.js";
// ?rustCull (lane C): a re-derived `__deadBatch` must reach the Rust statics walk's registry.
import { markStaticsCullDirty } from "./rust/cull.js";

let _flag;
/** `?statBatchChunk=off` escapes region-chunked per-material consolidation of
 *  the ?staticBatch population. DEFAULT-ON (2026-07-03 1070 A/B: rest 24->66 fps
 *  / 1,057->223 calls; moving ~29->~47 fps / ~630->~270 calls). */
export function statBatchChunkEnabled() {
  if (_flag !== undefined) return _flag;
  let on = true; // DEFAULT-ON (2026-07-03, measured 2.7x rest / 1.7x moving); ?statBatchChunk=off escapes
  try {
    if (typeof globalThis !== "undefined" && globalThis.location?.search) {
      const v = (new URLSearchParams(globalThis.location.search).get("statBatchChunk") || "").toLowerCase();
      if (v) on = !(v === "off" || v === "0" || v === "false" || v === "no");
    }
  } catch (_) { on = true; }
  _flag = on;
  return on;
}
// Test seams.
export function __setStatBatchChunkForTest(v) { _flag = v; }
export function __resetStatBatchXForTest() {
  _buckets.clear();
  _valueBuckets.clear();
  _orphanedBuckets.clear();
  _lbMembership.clear();
  _dirtyBuckets.clear();
  _bucketSeq = 0;
  _stats.valueMerges = 0;
  _stats.valueKeyed = 0;
  _stats.valueUnmergeable = 0;
  _stats.valueRekeyed = 0;
  _stats.valueDiverged = 0;
  _dedupStats.hits = 0;
  _dedupStats.adds = 0;
  _dedupStats.keyed = 0;
  _stats.bucketsCreated = 0;
  _stats.windSingles = 0;
  _stats.bucketsReaped = 0;
  _stats.geometryResizes = 0;
  _stats.instanceResizes = 0;
  _stats.parkHidden = 0;
  _stats.unparkShown = 0;
  _stats.gidProbeFailures = 0;
  _stats.deadMarked = 0;
  _stats.deadUnmarked = 0;
  _stats.deadShadowSkipped = 0;
  for (const k of Object.keys(_mergeStats)) _mergeStats[k] = 0;
  for (const k of Object.keys(_memoStats)) _memoStats[k] = 0;
  for (const k of Object.keys(_sphereStats)) _sphereStats[k] = 0;
  for (const k of Object.keys(_runsStats)) _runsStats[k] = 0;
  for (const k of Object.keys(_earlyOutStats)) _earlyOutStats[k] = 0;
  _earlyOutCtl.off = false;
  _camPose.camera = null;
  _warned.clear();
}

// ---------------------------------------------------------------------------
// ?statGeomDedup — CONTENT-KEY geometry dedup inside a chunk bucket (2026-08-01)
//
// THE BUG THIS FIXES. The feed loop below dedups geometry by BufferGeometry
// OBJECT IDENTITY, scoped to ONE feed (`gidOf`, ~:234). Within one LB feed all
// placements of a model DO share one object (`fetchPrimaryGeometries` decodes
// once per unique modelId and `buildSingletonNode` hands the same `g.geometry`
// to every placement — statics.js :756/:2114), so per-feed identity is enough
// there. But buckets are PERSISTENT and span a region: the NEXT LB in
// the same region re-decodes the same tree/wall/rock into a FRESH
// BufferGeometry object, which the identity map cannot recognise, so its
// vertices are copied into the bucket AGAIN. Up to 9 copies of every shared
// model per region bucket, re-paid on every evict/re-approach cycle. The
// pinned-pose census (perf-synthesis §3, net-review/singleton-dedupe-probe.mjs)
// measured 17,774 batched instances over only 324 distinct geometries.
//
// THE KEY IS DECODE IDENTITY, NOT BYTES. A statics geometry is a pure function
// of (modelId, surfaceDid, doubleSided): `fetch_model_meshes` takes ONLY model
// ids (src/lib.rs :14331) and routes to the substitution-free
// `triangulate_model` (:8769), which is memoised by model_id in the shared
// MODEL_TRI_CACHE (:8813-8843) precisely BECAUSE it is deterministic against
// the immutable DAT; `pack_model_mesh` (:9229) assigns surface indices in
// insertion order, and `meshToGeometryGroups` (adapter.js :814) buckets tris by
// (surfaceIndex, sides) with no per-LB input. Statics never pass substitutions
// (those are character clothing/equipment) and never mutate a baked geometry.
// So the key carries (modelId, surfaceDid, doubleSided) PLUS vertex/index counts
// and a bounded FNV-1a fingerprint of the position buffer — the counts+
// fingerprint are what make a PARTIAL decode (`decodeMisses > 0`, accepted
// after STATICS_STARVED_RETRY_CAP) impossible to confuse with the complete one.
// A substituted or otherwise non-statics geometry simply carries no stamp and
// falls through to the legacy per-feed identity path.
//
// WHY IT IS BYTE-IDENTICAL UNDER THE FLAG. `BatchedMesh.addGeometry` COPIES the
// source attributes into the batch's own buffers (three r184
// BatchedMesh.js :694 → `setGeometryAt` :738-792) and returns an id; a draw is
// then (geometryId, per-instance matrix) via `addInstance` (:560-607), which
// allocates its OWN matrix slot and only STORES `geometryIndex`. Reusing an
// existing id for a placement therefore reads the same vertex bytes that a
// second `addGeometry` would have written, with that placement's own matrix
// untouched. Nothing about instance count, per-instance culling, or multiDraw
// range count changes — this is a memory/upload/bake-CPU win, NOT a draw-range
// win (the range-merge half stays gated on the §3 ceiling probe).
//
// EVICTION. Buckets are cross-LB, so a shared id must outlive the LB that
// first added it: entries are REFCOUNTED by lb-key, this LB's instances are
// removed individually with `deleteInstance` (:860), and `deleteGeometry`
// (whose documented side effect is deleting EVERY instance of the id, :834-844)
// only runs when the last referencing LB leaves. The map lives on the bucket
// (`userData.dedupGids`), so it can never outlive the BatchedMesh, and entries
// are removed at last-ref — bounded by the bucket's live geometry count.
//
// DEFAULT-OFF, exact-match opt-in (`?statGeomDedup=on`). Flag off = not one
// extra byte read on the feed path (no key is ever stamped, so `_contentKeyOf`
// short-circuits on an absent property) and eviction takes the identical
// legacy branch.
let _dedupFlag;
let _dedupArmed = false;
/** `?statGeomDedup=on` — content-key geometry dedup inside a chunk bucket.
 *  EXACT-match opt-in (url-flags.md header rule: never `!== "off"` for an
 *  opt-in); armed default-ON by live boot via `armStaticBatchXDefaults(true)`. */
export function statGeomDedupEnabled() {
  if (_dedupFlag !== undefined) return _dedupFlag;
  let on = false;
  if (_dedupArmed) on = true;
  try {
    if (typeof globalThis !== "undefined" && globalThis.location?.search) {
      const v = (new URLSearchParams(globalThis.location.search).get("statGeomDedup") || "").toLowerCase();
      if (v) on = v === "on" || (_dedupArmed && !(v === "off" || v === "0" || v === "false" || v === "no"));
    }
  } catch (_) { on = false; }
  _dedupFlag = on;
  return on;
}
// Test seam.
export function __setStatGeomDedupForTest(v) { _dedupFlag = v; if (v !== undefined) _dedupArmed = false; }

const _dedupStats = { hits: 0, adds: 0, keyed: 0 };

// Unconditional lifecycle counters (not flag-gated, not debug-gated). The
// 2026-08-03 leak was a bucket population that only ever grew, which is exactly
// what `bucketsCreated` vs `bucketsReaped` makes visible. `gidProbeFailures`
// tracks the three-internals probe below.
const _stats = {
  bucketsCreated: 0,
  windSingles: 0,
  bucketsReaped: 0,
  geometryResizes: 0,
  instanceResizes: 0,
  // Warm-park instance hides/shows (parkStaticBatchXForLb). Cumulative.
  parkHidden: 0,
  unparkShown: 0,
  gidProbeFailures: 0,
  // ?skipDeadBatch lifecycle: transitions, not a level. `deadUnmarked > 0` is
  // the interesting one — it means a bucket material stopped being provably
  // invisible after the bucket was built (the `_reseatSurfaceState` case), i.e.
  // proof that re-deriving on the tick is load-bearing and not paranoia.
  deadMarked: 0,
  deadUnmarked: 0,
  deadShadowSkipped: 0,
  // ?statBatchValueKey lifecycle. `valueMerges` is the headline — each one is a
  // bucket, a multidraw rebuild and a ~37.6 µs draw that did not happen.
  // `valueUnmergeable` is the honest denominator (materials the key refused to
  // compare); `valueRekeyed`/`valueDiverged` are the late-mutation guards
  // firing, and a steadily climbing `valueDiverged` means some material class
  // mutates after merge and should be excluded up front instead.
  valueMerges: 0,
  valueKeyed: 0,
  valueUnmergeable: 0,
  valueRekeyed: 0,
  valueDiverged: 0,
};

// ---------------------------------------------------------------------------
// ?statArrayMerge — ARRAY-TEXTURE MERGING of the region buckets (2026-08-06,
// DEFAULT-OFF, exact-match opt-in).
//
// THE MEASUREMENT. Buckets are keyed by the MATERIAL OBJECT, so every distinct
// surface in a region is its own BatchedMesh and its own draw. Merging them by
// (region, tile, state, format) collapses that at no fidelity cost.
//
// ⚠ SIZE CORRECTION (2026-08-06) — every earlier figure for this work, including
// docs/2026-08-06-statics-array-merge-design.md §0b's "127 drawn -> 54, +2.92 ms",
// counted a RESIDENT population, not a SUBMITTED one (`_projDrawn` tests
// `visible` + `instances > 0` and never the frustum, so "drawn" removed 4 buckets
// of 346). Re-measured with a real submitted-scale sampler
// (`__statMergeArmSubmitted`) on a settled Nanto session:
//
//     submitted BatchedMesh nodes: 128   (mergeable 60 + deformed 68)
//     MERGEABLE  60 -> regionStrict 35   = +1.00 ms   (image-preserving)
//     DEFORMED   68 -> regionStrict 43   = +1.00 ms
//     COMBINED  128 -> 78                = +2.00 ms
//
// **Do not quote 2.9 ms.** ~1.00 ms per half, and the DEFORMED half is the
// larger population (68 of 128) — it is admitted here, via the VFX set token in
// the pool key. See scene3d/static_array_pool.js's VFX-hook block.
//
// WHAT THIS MODULE DOES AND DOES NOT DO. It changes ONE thing: which bucket an
// already-batched material group lands in. The population split is untouched —
// `group.length < 2` still punts to the statAtlas seam, so the merged set is
// exactly the set measured above and the atlas is not starved. Geometry is still
// shared per MODEL (one addGeometry per distinct BufferGeometry, one addInstance
// per placement); routing this population through the atlas's per-NODE copier
// instead is the measured 89 ms / 4,576-draw wall and is not what happens here.
//
// THE ARRAY MACHINERY IS INJECTED, NEVER IMPORTED. This module is a deliberate
// THREE-only leaf (its headless test loads it by stripping the import lines
// outright, and `setDeadBatchPredicate` exists precisely so that stays true).
// The layer pools, the sampler2DArray material and the admission rules live in
// scene3d/static_array_pool.js and reach here as ONE injected provider object
// installed by statics.js. Never installed, or flag off ⇒ every branch below is
// dead and the feed path is byte-identical.
//
// THE TWO REFCOUNTS, AND WHY THEY ARE ONE RECORD. A pool is GLOBAL (region-
// scoped arrays measured 1,440.2 MB against 142.2 MB shared, 10.1x, on a page
// that OOMs near 2,800 MB), so a LAYER can outlive the landblock that first
// supplied it AND the region bucket that first indexed it. A GEOMETRY can be
// shared across landblocks (?statGeomDedup) and carries its layer index baked
// into a per-vertex `aLayer` attribute. If the layer were freed and recycled to
// another surface while a geometry still addressed it, that prop would render
// with another surface's pixels — the exact failure this design has to rule out.
//
// The rule that rules it out: **every membership record holds exactly one
// geometry reference and exactly one layer reference, taken together and
// released together.** A group takes ONE layer ref per feed and hands it to the
// FIRST membership record it produces; that record's eviction releases it in the
// same sweep that drops (or decrefs) the geometry. So while any geometry
// addressing layer L is live, at least one record holding a ref on L is live,
// and L cannot be recycled. Two independent refcounts would drift; one record
// cannot. If a group produces no record (every node failed), the ref is released
// on the spot.
//
// FAIL-SOFT EVERYWHERE. Admission rejection, layer-pool overflow, a failed layer
// write, a refused array allocation, an unexpected material shape — all fall
// through to today's per-material bucket. Nothing that cannot merge disappears.
// ---------------------------------------------------------------------------
let _arrayMerge = null;

/**
 * Install the array-merge provider (statics.js does this once at module load,
 * exactly as it installs `setDeadBatchPredicate`). The provider carries its OWN
 * flag gate, so `?statArrayMerge=off`/absent lands here as `admit()` returning
 * null rather than as a second gate in this module.
 */
export function setStatArrayMergeProvider(p) {
  _arrayMerge = (p && typeof p.admit === "function" && typeof p.acquire === "function") ? p : null;
}
/** Test seam. */
export function __getStatArrayMergeProviderForTest() { return _arrayMerge; }

// Merge census. `bucketsBefore`/`bucketsAfter` are derived live in
// `getStatBatchXStats` from each merged bucket's distinct SOURCE materials — the
// same before/after the 127 -> 54 projection reports, computed from the buckets
// that actually exist rather than from a model.
const _mergeStats = { mergedBuckets: 0, mergedReaped: 0, groupsMerged: 0, groupsLegacy: 0, layerRefsHeld: 0, layerRefsReleased: 0 };

// Geometry-level stamp read by `_contentKeyOf`.
// ---------------------------------------------------------------------------
// ?skipDeadBatch — hide a bucket whose material can never put a pixel on screen
// (2026-08-06). Measured at Nanto, quality `mid`: 4 buckets whose material is
// transparent / opacity-0 / NormalBlending / depthWrite-false, submitted every
// frame for nothing.
//
// ⚠ SIZE CORRECTION (2026-08-06): the task that commissioned this said those
// buckets held "~21,845 triangles". They hold **27**. The 21,845 was
// `position.count / 3` off a BatchedMesh — its ALLOCATED buffer, not its used
// extent (`_INIT_VERTS = 1 << 14`; 4 × 16384 / 3 = 21,845 exactly). Live
// `getStatBatchXStats().deadBatch.triangles` is the honest number. So this
// saves 4 draws and 27 triangles, which is below this workload's noise floor —
// it ships for correctness (a real decoder divergence left the permanence stamp
// missing) and not as a perf win. Never size a batch from its geometry
// attributes; ask the batch for its used extent.
//
// THE PREDICATE IS INJECTED, NOT IMPORTED. `materialRendersNothing` lives in
// materials.js (which pulls THREE + quality + suite_assets); this module is a
// deliberate THREE-only leaf and its headless test loads it by stripping the
// import lines outright. setup_rig.js already established the house answer —
// it takes `materialRendersNothing` as an ARGUMENT rather than importing it —
// so statics.js (which imports both) installs it here once at module load.
// Never installed ⇒ `_markDeadBatch` is a no-op and nothing is ever hidden.
let _rendersNothing = null;

/**
 * Install the shared invisible-material predicate. Expected to be handed
 * materials.js `materialRendersNothing` composed with `skipDeadBatchEnabled`
 * (statics.js does exactly that), so BOTH flags' escapes land here as a null
 * result from the predicate rather than as a second gate in this module.
 */
export function setDeadBatchPredicate(fn) {
  _rendersNothing = typeof fn === "function" ? fn : null;
}
/** Test seam. */
export function __getDeadBatchPredicateForTest() { return _rendersNothing; }

/**
 * Derive `visible` for one bucket from its material, and mark it so the
 * per-frame statics cull knows the hide was deliberate.
 *
 * WHY A MARKER AND NOT JUST `visible = false`. `cullStaticsGroup`
 * (statics.js) runs EVERY frame over `staticsGroup.children` and force-restores
 * `node.visible = true` for every BatchedMesh it finds — that line exists
 * because a bucket's origin-centred bounds made node-level culling hide the
 * whole batch (the 2026-07-02 vanished-forests bug). A bare `visible = false`
 * here would therefore survive exactly one frame. `userData.__deadBatch` makes
 * that pass the SINGLE per-frame writer of bucket visibility instead of a
 * competing one — the same "two writers of .visible is the bug" lesson the
 * particle/RP6 exemption in that function records.
 *
 * WHY EVERY MEMBER IS PROVABLY INVISIBLE. Buckets are keyed by the MATERIAL
 * OBJECT (`byMat` in the feed loop, `region.get(mat)` here) and that same
 * object is the BatchedMesh's `material`, which a BatchedMesh applies to EVERY
 * instance — so `m.material === bm.material` for every member by construction,
 * and a bucket cannot mix visible with invisible members. This is not a
 * property of the current population; it is what the bucket key IS.
 *
 * ?statBatchValueKey (2026-08-06) weakens `===` to equal-by-VALUE, and the
 * proof survives intact: every field `materialRendersNothing` reads —
 * `transparent`, `opacity`, `blending`, `depthWrite`, and
 * `userData.__baseTranslucency` — is in the merge key (the first four as own
 * material properties, the last inside the appended `userData`), so a merged
 * member cannot answer the predicate differently from `bm.material`. Adding a
 * clause to that predicate that reads something OUTSIDE the merge key would
 * break this; the key is a superset of the material's own state, so in practice
 * that means "do not make it read a side channel".
 *
 * SHADOWS. The colour-pass argument (opacity 0 under NormalBlending composites
 * to dst exactly) says nothing about the depth-only shadow pass, which ignores
 * opacity entirely — hiding a shadow-casting bucket would change the image. In
 * practice `castShadow` is always false here (statics set it from
 * `materialCanCastShadow`, which rejects the Translucent bit that a
 * `__baseTranslucency >= 1` material must carry), so the guard is provably
 * free; it is counted rather than silent so a future regime where it starts
 * biting shows up in `getStatBatchXStats` instead of quietly costing the win.
 */
function _markDeadBatch(bm) {
  if (!_rendersNothing) return false;
  let dead = false;
  try {
    dead = _rendersNothing(bm.material) === true;
    if (dead && bm.castShadow) { dead = false; _stats.deadShadowSkipped += 1; }
  } catch (_) { dead = false; /* fail-soft: keep rendering */ }
  const was = bm.userData.__deadBatch === true;
  if (dead !== was) {
    bm.userData.__deadBatch = dead;
    bm.visible = !dead;
    if (dead) _stats.deadMarked += 1; else _stats.deadUnmarked += 1;
    // ?rustCull: the walk reads this marker on every pass; its registry reads
    // it once per change (a no-op unless the bucket is a tracked child).
    if (typeof markStaticsCullDirty === "function") markStaticsCullDirty(bm);
  }
  return dead;
}

// ---------------------------------------------------------------------------
// THE PER-INSTANCE WALK — ?statBatchNoSort and ?statBatchMemo (2026-08-06)
//
// THE MEASUREMENT THESE TWO ANSWER (docs/2026-08-06-frame-cost-structure-
// measured.md §5a). `BatchedMesh.onBeforeRender` costs 5.72 ms/frame over 197
// rendered buckets, and the regression against instance count says
// `t = 5.9 us/bucket + 0.348 us/instance`, r2 = 0.876 — **80% of it is
// PER-INSTANCE**. That is why every bucket-COUNT change measured ~0:
// `?statArrayMerge` removed 23 draws/frame for 0.0 ms, and a region-width sweep
// removed 131 of 376 buckets for 0.00 ms. Both removed the 20% fixed part.
// Nothing has ever attacked the instance axis. These two do, from opposite ends:
// one makes each walked instance cheaper, the other stops walking at all.
//
// WHAT THREE ACTUALLY DOES (three.core.js r184 :27214-27368 — read it before
// believing any summary, including this one). `onBeforeRender` is NOT
// unconditional; its first statement is
//
//     if ( ! this._visibilityChanged && ! this.perObjectFrustumCulled && ! this.sortObjects ) return;
//
// so three already skips the rebuild for a settled bucket — but ONLY when
// per-instance culling AND sorting are both off. We set
// `perObjectFrustumCulled = true` on every bucket (:480) and
// `sortObjects = !!mat.transparent` (:479), so that early-out is unreachable
// here, for every bucket, on every frame.
//
// THIS EXPLAINS THE 0.40 ms. The `perObjectFrustumCulled = false` A/B (§3d)
// saved only 0.40 ms of 5.72 and cost +420k triangles. If that had let three
// early-out, essentially the whole 5.72 ms would have gone. It did not, because
// the early-out ALSO requires `!sortObjects` — so the buckets that kept paying
// are the TRANSPARENT ones, and those are where the statics instance mass lives
// (ClipMap foliage/fences: `applyClipMapRenderState` sets `transparent = true`,
// §5b). ⚠ This is an inference from three's source plus that one A/B, not a
// direct measurement of the split. `getStatBatchXStats().walk` reports the
// sorted/unsorted bucket AND instance-slot split precisely so the next 1070
// session can confirm or kill it in one read.
//
// --- ?statBatchNoSort: make the walked instance cheaper -------------------
//
// For a `sortObjects` bucket three takes the OTHER branch (:27266-27327): the
// same per-instance matrix fetch, sphere transform and frustum test, PLUS a
// `_renderList.push` per survivor, PLUS `list.sort()` — an n log n JS sort with
// a function-call comparator — PLUS a second pass to write the multidraw
// arrays. That machinery is a large fraction of the 0.348 us.
//
// It buys nothing when the material's blend does not depend on draw order, and
// a bucket is ONE material by construction (`byMat` in the feed loop), so the
// question is answerable per bucket:
//   - `depthWrite === true` — the z-buffer resolves overlap, so ordering the
//     ranges cannot change the result. This is the ClipMap population, and it
//     is the SAME argument §5b/§5e made for moving those materials to the
//     opaque pass — but strictly weaker and therefore safer: the pass, the
//     blending and the material are all untouched here, only the order of
//     ranges INSIDE one bucket of one material changes.
//   - `AdditiveBlending` — addition commutes. `dst + a + b == dst + b + a`.
// Everything else (true Translucent: transparent, depthWrite false, alpha
// blend) keeps the sort. Off = `!!mat.transparent`, exactly as before.
//
// --- ?statBatchMemo: stop walking a bucket that cannot have changed --------
//
// The multidraw arrays are a pure function of (instance set, instance matrices,
// geometry ranges, camera, this.matrixWorld, material.wireframe). Between two
// frames in which none of those changed, three rebuilds an identical answer.
// `=on` remembers the inputs and skips the rebuild when they are bit-identical:
// OUTPUT-IDENTICAL, and it recovers the WHOLE 5.72 ms whenever the camera is
// still. Its honest limit is equally plain — a moving camera changes the view
// matrix every frame, so `=on` is worth ~0 while walking. Do not sell it as a
// movement win.
//
// `=slack:<m>:<deg>` is the movement half. It rebuilds through a frustum
// DILATED by `trans + rot * r` (r = distance from the camera to the instance,
// i.e. an angular dilation), which makes the cached answer a provable SUPERSET
// of the exact one for any camera that has since translated <= `trans` and
// rotated <= `rot`. Nothing visible can be dropped; a few extra ranges are
// drawn. That trade is only sane because §1 measured this frame CPU-bound —
// 8.2x fewer pixels changed nothing, and the +420k triangles of §3d cost ~0 ms
// — so over-inclusion is paid at the draw side's 0.038 us/instance (§5a) rather
// than on the GPU. Slack rebuilds use our own loop (a transcription of three's
// non-sorted branch with the margin added), so it applies to `sortObjects ===
// false` buckets only; sorted buckets fall back to the exact tier. Combining it
// with `?statBatchNoSort=on` is what makes that population the majority.
//
// PRICING, STATED AS A RANGE AND EXPECTED TO BE OPTIMISTIC. On the §5a model
// (13,195 instances in rendered buckets x 0.348 us + 197 x 5.9 us): a hit frame
// costs ~48 float compares per bucket, call it 0.02 ms total, and saves up to
// 5.7 ms. `=on` therefore projects ~5.7 ms at rest and ~0 moving. `=slack`
// projects `(1 - h) * 5.72 * (1 + over) + h * 0.2` for hit rate h and
// over-inclusion fraction `over`; at h = 0.5 / over = 0.3 that is ~2 ms saved,
// at h = 0.8 ~4 ms. h is NOT predictable from here — it depends on how the
// camera actually moves — which is why `walk.hits*` / `walk.rebuilds` are
// counted per call rather than modelled.
//
// BOTH DEFAULT-OFF, exact-match opt-in. Off = not one extra property read on
// any path: no override is installed, `sortObjects` keeps its old expression,
// and `getStatBatchXStats().walk` reports `mode: "off"` with the census only.
// ---------------------------------------------------------------------------
const _MEMO_TRANS_DEFAULT_M = 8;    // world metres of camera translation slack
const _MEMO_ROT_DEFAULT_DEG = 3;    // degrees of camera rotation slack

let _noSortFlag;
let _noSortArmed = false;
/** `?statBatchNoSort=on` — drop the per-bucket instance depth sort for buckets
 *  whose material's blend is order-independent. EXACT-match opt-in (url-flags.md
 *  header rule: never `!== "off"` for an opt-in); armed default-ON by live boot. */
export function statBatchNoSortEnabled() {
  if (_noSortFlag !== undefined) return _noSortFlag;
  let on = false;
  if (_noSortArmed) on = true;
  try {
    if (typeof globalThis !== "undefined" && globalThis.location?.search) {
      const v = (new URLSearchParams(globalThis.location.search).get("statBatchNoSort") || "").toLowerCase();
      if (v) on = v === "on" || (_noSortArmed && !(v === "off" || v === "0" || v === "false" || v === "no"));
    }
  } catch (_) { on = false; }
  _noSortFlag = on;
  return on;
}
/** Test seam. */
export function __setStatBatchNoSortForTest(v) { _noSortFlag = v; if (v !== undefined) _noSortArmed = false; }

let _memoMode;                                  // "off" | "exact" | "slack"
let _memoTransM = _MEMO_TRANS_DEFAULT_M;
let _memoRotRad = (_MEMO_ROT_DEFAULT_DEG * Math.PI) / 180;
/**
 * `?statBatchMemo` — DEFAULT "slack" since 2026-08-06. `=off` escapes;
 * `=on`/`=exact` selects the output-identical tier; `=slack[:<m>[:<deg>]]`
 * re-selects the default with custom margins.
 *
 * WHY DEFAULT-ON, AND WHY THE SLACK TIER (measured on the 1070, quality `mid`,
 * settled Nanto, control repeated between EVERY arm across six boots):
 *
 *   PARKED  off [22.3, 20.9, 23.2]   slack [17.8, 18.3, 19.9]
 *           delta 4.00 ms, control spread 2.30 ms  -> usable
 *
 * 4.00 ms of a ~23 ms frame, the largest single win of the 2026-08-06
 * investigation. `errors` 0 in every run, and rebuilds fall from ~65,000 to
 * ~4,100. The superset the slack tier draws costs `ktris` 409 -> 439 (+7.3%),
 * nowhere near the +81% that made `perObjectFrustumCulled = false`
 * unshippable — and §1 measured this frame CPU-bound, so vertex work is the
 * cheap side of the trade. No eye-test is owed: a dilated frustum can only
 * ADD instances outside the view, never drop one that is inside it.
 *
 * ⚠ WHAT IS NOT MEASURED, stated plainly because it is the risk. The MOVING
 * case is unresolved. The rig that produced the parked numbers spun the camera
 * at ~54 deg/s, which makes every run stream and frustum-cull a different
 * amount, so the moving control alone ranged 27.0-33.6 ms — wider than the
 * effect, and the harness's own gate called it NOT USABLE. The only moving
 * evidence in hand is the EXACT tier's consistent **+0.5 ms regression**.
 * Slack exists precisely to cover camera motion (its cached answer stays a
 * provable superset while the camera translates <= `transM` / rotates <=
 * `rotDeg`), so it should behave better than exact there — but "should" is not
 * a measurement. If a moving regression is ever observed, `?statBatchMemo=off`
 * is the one-flag revert and this default should come back off.
 */
export function statBatchMemoMode() {
  if (_memoMode !== undefined) return _memoMode;
  let mode = "slack"; // DEFAULT-ON (2026-08-06, -4.00 ms parked); ?statBatchMemo=off escapes
  try {
    if (typeof globalThis !== "undefined" && globalThis.location?.search) {
      const raw = (new URLSearchParams(globalThis.location.search).get("statBatchMemo") || "").toLowerCase();
      if (raw) {
        const parts = raw.split(":");
        if (parts[0] === "off" || parts[0] === "0" || parts[0] === "false" || parts[0] === "no") mode = "off";
        else if (parts[0] === "on" || parts[0] === "exact") mode = "exact";
        else if (parts[0] === "slack") {
          mode = "slack";
          const t = Number(parts[1]);
          if (Number.isFinite(t) && t >= 0 && t <= 500) _memoTransM = t;
          const r = Number(parts[2]);
          if (Number.isFinite(r) && r >= 0 && r <= 45) _memoRotRad = (r * Math.PI) / 180;
        }
        // anything else: keep the default rather than silently disabling —
        // a typo must not cost 4 ms without saying so.
      }
    }
  } catch (_) { mode = "slack"; }
  _memoMode = mode;
  return mode;
}

// ---------------------------------------------------------------------------
// ?statBatchMemoSlots — ONE MEMO SLOT PER CAMERA (perf T2, OpenAC comparison
// 2026-10-04)
//
// The memo above is a single slot keyed on camera identity. `onBeforeShadow`
// (three.core.js r184 :27370) routes through `this.onBeforeRender` with the
// SHADOW camera, so with CSM on (quality `high`/`ultra`, `csm: true`) every
// shadow-casting bucket sees the colour camera and each cascade camera in turn
// every frame. Each one evicts the last, so the memo never hits for any of them:
// it is worth zero exactly on the presets that draw the most.
//
// `=N` (2..8) keeps up to N slots per bucket, keyed by camera object, LRU on
// use. Each slot keeps its own recorded inputs (the same list `_memoDecide`
// reads) and a COPY of the multidraw arrays it built, because the bucket has
// only one set of live arrays and the next camera overwrites them. A hit on a
// slot whose arrays are not the live ones copies them back (O(drawn) memcpy,
// plus the indirect-texture upload the single slot gets to skip); a hit on the
// live slot is the old zero-work hit.
//
// INVALIDATION stays shared. The epoch on `__memo` is the per-bucket write
// revision (OpenAC's per-record stamp) and every slot compares against it. The
// one input three tracks for us, `_visibilityChanged`, is CONSUMED by whichever
// camera rebuilds first, so with slots on a set flag also moves `visRev` on
// `__memo` before that rebuild — otherwise the other slots would never see it.
//
// DEFAULT-ON at 4 slots (2026-10-05): colour camera + the 3 CSM cascades. In-page
// A/B on one settled Holtburg scene (quality high, 4 reps, toggled via the test
// seams): walking the buckets for the main camera + 3 cascades cost 4.33 ms
// still / 4.61 ms moving per frame with one slot, 0.81 / 0.93 ms with four;
// main camera alone 0.37 -> 0.29 ms moving (noise band), so `mid` (no CSM)
// pays nothing for it. Shadow passes do re-render most frames at `high` even
// with the static-shadow gate, which is what makes the slots pay.
// `=off` / `=0` / `=1` / `=false` / `=no` escape to the single slot,
// byte-identical: `st` itself is the slot and no copy is ever taken.
// ---------------------------------------------------------------------------
const _MEMO_SLOTS_MAX = 8;
const _MEMO_SLOTS_DEFAULT = 4;
let _memoSlotsN;
/** `?statBatchMemoSlots=N` — 2..8 per-camera memo slots. DEFAULT 4 (absent or
 *  unparsed); `off`/`0`/`1`/`false`/`no` ⇒ 1 (the single slot). */
export function statBatchMemoSlots() {
  if (_memoSlotsN !== undefined) return _memoSlotsN;
  let n = _MEMO_SLOTS_DEFAULT;
  try {
    if (typeof globalThis !== "undefined" && globalThis.location?.search) {
      const raw = (new URLSearchParams(globalThis.location.search).get("statBatchMemoSlots") || "").toLowerCase();
      if (raw === "off" || raw === "0" || raw === "1" || raw === "false" || raw === "no") n = 1;
      else if (/^[0-9]+$/.test(raw)) {
        const v = Number(raw);
        if (v >= 2 && v <= _MEMO_SLOTS_MAX) n = v;
      }
    }
  } catch (_) { n = _MEMO_SLOTS_DEFAULT; }
  _memoSlotsN = n;
  return n;
}
/** Test seam. `undefined` re-reads the URL. */
export function __setStatBatchMemoSlotsForTest(n) { _memoSlotsN = n; }
// ---------------------------------------------------------------------------
// ?statBatchSphere — CACHE THE PER-INSTANCE BOUNDING SPHERE (2026-08-06)
//
// THE MEASUREMENT. `docs/2026-08-06-object-glue-census.md`. The 3.42 ms of
// `sceneSubmit` that is not the draw funnel is NOT per-object glue: three's own
// glue for a submitted object (`layers.test` + `onBeforeRender` + `modelView
// Matrix.multiplyMatrices` + `normalMatrix.getNormalMatrix` + `material.on
// BeforeRender` + `onAfterRender`, three.module.js r184 :18046-18085) benches at
// **70.7 ns**, so all ~470 submitted objects together are **0.03 ms**. The block
// is `BatchedMesh.prototype.onBeforeRender` — a PER-INSTANCE population of
// ~13,000, not a per-object one of 470 — which lands inside `sceneSubmit`
// because three calls it from `renderObject`. Pricing it per submitted object
// was a scale error of the same family as `_projDrawn`.
//
// WHAT THE LOOP ACTUALLY SPENDS. Per instance three does (three.core.js
// :27331-27360) `getMatrixAt(i, m)` — 16 reads out of the matrices TEXTURE plus
// a Matrix4 write — then `getBoundingSphereAt(gid, s).applyMatrix4(m)`, whose
// `Sphere.applyMatrix4` calls `Matrix4.getMaxScaleOnAxis` (3 squared lengths and
// a `Math.sqrt`), and only then the 6 plane dots that are the actual question.
// **The sphere is recomputed every frame from inputs that never change.** A
// static placement's local-frame world sphere is a pure function of its instance
// matrix and its geometry's bounds; the camera enters only through the frustum,
// which three already composes ONCE per bucket per call (:27251-27262) in the
// mesh's local frame. So the per-instance work is cacheable in full.
//
// MEASURED, against the real r0.184.0 build, node 22, this laptop
// (`docs/2026-08-06-object-glue-census.md` §3 — the bench is in the doc):
//
//   three's unsorted branch          93-122 ns/instance
//   the same answer from a cache      15-19 ns/instance
//   => 5-7x, with the survivor sets and multidraw arrays BYTE-IDENTICAL
//
// Applied to the ~3.3 ms this block costs at Nanto that projects **~2.4-2.8 ms**,
// and — the part that matters — it holds WHILE THE CAMERA MOVES. `?statBatchMemo`
// is worth ~2-3 ms parked and **+0.5 ms WORSE moving**, because a moving camera
// invalidates it every frame; this cache is invalidated by PLACEMENT changes,
// which a moving camera does not cause. The two are complementary and compose:
// with both on, a memo miss rebuilds through the cache instead of three's loop.
//
// EXPECT THIS TO COME BACK SMALLER THAN 2.4 ms. Five estimates on this workload
// have collapsed by 2x or more under measurement. The two named reasons here:
// only `sortObjects === false` buckets are eligible (three's sorted branch needs
// its module-private `_renderList`, and `?statBatchNoSort=on` is what widens that
// population), and the node bench does not reproduce the cache-miss behaviour of
// ~200 live buckets. `getStatBatchXStats().walk.sphere` reports the eligible and
// skipped populations so the projection can be evaluated rather than believed.
//
// WHY IT IS SAFE. The cache is keyed on the SAME epoch `?statBatchMemo` uses —
// bumped by every membership change and by the feed's `setMatrixAt`, which three
// does NOT flag via `_visibilityChanged` (see `_memoInvalidate`). Values are
// `Float64Array` and computed by exactly three's own expression, so a cached
// sphere is bit-identical to the one three would have computed, not an
// approximation: `test_stat_batch_walk.mjs` §7 asserts the multidraw arrays match
// three's byte for byte across a rebuild, an invalidation and a growth. Every
// failure path falls back to `BatchedMesh.prototype.onBeforeRender` untouched.
//
// `=verify` recomputes each sphere the slow way and compares, counting
// `sphere.verifyFails`. It is a diagnostic tier and is SLOWER than off.
//
// DOES THE MOTION CLAIM ACTUALLY HOLD? (audited 2026-08-06, second pass)
// ---------------------------------------------------------------------
// The claim above — "invalidated by PLACEMENT changes, which a moving camera
// does not cause" — was checked against the code and by test rather than taken
// on report. Three findings, in descending order of how much they matter.
//
// 1. THE KEY IS CLEAN. `_sphereCacheEnsure` keys on `(st.epoch, _instanceInfo
//    .length)` and nothing else. `st.epoch` moves only through
//    `_memoInvalidate`, whose four callers are the cross-LB feed (:1794), the
//    per-LB evict (:1850/:1869), `optimize()` (:1929) and a `sortObjects` flip
//    (`_reseatBucketSort`). Not one of them reads a camera. The cached spheres
//    live in the MESH'S LOCAL FRAME, so they are additionally valid for ANY
//    camera — where `?statBatchMemo`'s single state slot thrashes between the
//    shadow cascade and the colour pass (see `_memoOnBeforeRender`'s note),
//    this cache serves both from one build. §17 pins that.
//
// 2. IT WAS INERT IN THE SHIPPED CONFIGURATION. See the long note at the
//    `_trySphereBuild` call inside `_memoOnBeforeRender`'s slack branch: with
//    `?statBatchMemo` defaulting to "slack", `?statBatchSphere=on` did zero
//    work until that fix. A motion claim cannot hold for a flag that never ran.
//
// 3. IT DEGRADES UNDER STREAMING, AND THE SCALE IS THE POINT. A rebuild is
//    O(`_instanceInfo.length`) — the WHOLE bucket — while an invalidation is
//    caused by as little as ONE landblock's feed. Buckets are region-scoped and
//    span many LBs, so a 1-LB feed into a 13,000-slot bucket costs a
//    13,000-slot rebuild, not a 200-slot one. That is the honest limit of the
//    "moving is fine" claim: camera motion does not invalidate, but the
//    STREAMING that accompanies camera motion does, and it invalidates at
//    bucket granularity. Break-even is roughly one rebuild per walk (a rebuild
//    costs about what three's own loop costs), so the flag PAYS when the epoch
//    is stable for more than ~1 frame and LOSES while a bucket is fed every
//    frame. `sphere.slotsWalked / sphere.slotsBuilt` is that ratio; read it
//    before quoting any ms figure, and use `harness/moving-bench.mjs`
//    `--mode=hop` (which streams on purpose) rather than an orbit to provoke
//    the bad case.
// ---------------------------------------------------------------------------
let _sphereMode;
let _sphereArmed = false;
/** `?statBatchSphere=on` (cache) or `=verify` (cache + per-instance recompute
 *  and compare); armed default-ON (`=off` escapes) by live boot. */
export function statBatchSphereMode() {
  if (_sphereMode !== undefined) return _sphereMode;
  let mode = _sphereArmed ? "on" : "off";
  try {
    if (typeof globalThis !== "undefined" && globalThis.location?.search) {
      const v = (new URLSearchParams(globalThis.location.search).get("statBatchSphere") || "").toLowerCase();
      if (v === "on") mode = "on";
      else if (v === "verify") mode = "verify";
      else if (v === "off" || v === "0" || v === "false" || v === "no") mode = "off";
    }
  } catch (_) { mode = _sphereArmed ? "on" : "off"; }
  _sphereMode = mode;
  return mode;
}
/** Test seam. */
export function __setStatBatchSphereForTest(mode) { _sphereMode = mode; if (mode !== undefined) _sphereArmed = false; }

/** Arm live-world defaults (`statGeomDedup`, `statBatchNoSort`, `statBatchSphere`) with `=off` URL escapes. */
export function armStaticBatchXDefaults(on = true) {
  const flag = !!on;
  _dedupArmed = flag;
  _noSortArmed = flag;
  _sphereArmed = flag;
  _dedupFlag = undefined;
  _noSortFlag = undefined;
  _sphereMode = undefined;
}

const _sphereStats = {
  calls: 0,          // onBeforeRender invocations that reached the cached path
                     // — SPHERE-ONLY override. 0 under `?statBatchMemo` != off,
                     // where the memo owns the seam; use `walks` for the rate.
  walks: 0,          // cached walks actually served, on ANY path (sphere-only
                     // override AND the memo's rebuilds). `slotsWalked/slotsBuilt`
                     // is the payback ratio; below ~1 the epoch is moving faster
                     // than the cache can pay for itself and the flag is a LOSS.
  builds: 0,         // full cache (re)builds — one per bucket per epoch
  slotsBuilt: 0,     // instance slots written by those builds (cumulative)
  slotsWalked: 0,    // instance slots read from the cache (cumulative)
  ineligible: 0,     // sorted / array-camera / malformed ⇒ three's own loop
  errors: 0,         // fail-soft fallbacks to three's own loop
  lateActivations: 0,// slots live at walk time but sentinel at build time —
                     // MUST stay 0; nonzero is a missing invalidation site
  verifyChecked: 0,  // =verify only
  verifyFails: 0,    // =verify only — MUST stay 0; nonzero is an image bug
  installed: 0,
  bytes: 0,          // live cache bytes across all buckets
};

/** Test seam. `slacks` = { transM, rotDeg } (optional). */
export function __setStatBatchMemoForTest(mode, slacks) {
  _memoMode = mode;
  if (slacks && Number.isFinite(slacks.transM)) _memoTransM = slacks.transM;
  if (slacks && Number.isFinite(slacks.rotDeg)) _memoRotRad = (slacks.rotDeg * Math.PI) / 180;
}

const _memoStats = {
  calls: 0,          // onBeforeRender invocations on memo-installed buckets
  hitsExact: 0,      // reuse under bit-identical camera + state
  hitsSlack: 0,      // reuse under the dilated-frustum validity region
  rebuilds: 0,       // full walks, three's loop
  rebuildsSlack: 0,  // full walks, OUR loop (dilated, or ?statBatchSphere's
                     // zero-margin cached build — both are `_memoBuildSlack`'s
                     // arithmetic, and zero margins are a legal degenerate)
  instancesWalked: 0,   // instance SLOTS visited by a rebuild (cumulative)
  instancesSkipped: 0,  // instance SLOTS a hit did not visit (cumulative)
  errors: 0,         // fail-soft fallbacks to three's own path
  installed: 0,
  slotRestores: 0,   // ?statBatchMemoSlots: hits that copied a slot's arrays back
  slotEvicts: 0,     // ?statBatchMemoSlots: LRU slot replacements (camera churn)
  slotBytes: 0,      // ?statBatchMemoSlots: live array-copy bytes across buckets
};

/**
 * Does this bucket's material make the intra-bucket depth sort load-bearing?
 *
 * `?statBatchNoSort` off ⇒ `!!mat.transparent`, byte-identical to the
 * expression this replaced. On ⇒ the two provable exemptions above.
 */
function _shouldSortBucket(mat) {
  if (!mat || !mat.transparent) return false;
  if (!statBatchNoSortEnabled()) return true;
  try {
    // Addition commutes — an additive bucket composites to the same pixel in
    // any order (this is the same reason `materialRendersNothing` must EXCLUDE
    // additive: the blend function, not the flag, is the predicate).
    if (mat.blending === THREE.AdditiveBlending) return false;
    // A depth-writing alpha-MASK (ClipMap: alphaTest 0.784, opacity 1) is
    // resolved by the z-buffer, so range order cannot change the image.
    // Never skip sort on true alpha-blended translucent surfaces (opacity < 1 without alphaTest).
    if (mat.depthWrite === true && (mat.alphaTest > 0 || !(mat.opacity < 1))) return false;
  } catch (_) { return true; /* fail-soft: keep the sort */ }
  return true;
}

/**
 * Re-derive `sortObjects` from the live material. Same lifecycle argument as
 * `_markDeadBatch`: `bm.material` never changes, but `_reseatSurfaceState`
 * (materials.js) rewrites `transparent`/`depthWrite`/`blending` in BOTH
 * directions when a real surface lands after a spawn-race fallback, so a
 * creation-time-only decision can go stale either way. Writes only on a
 * transition, and invalidates the memo when it flips (the cached arrays were
 * built by the other branch). `?staticEarlyOut=on`: a flip also moves the
 * bucket in or out of three's early-out (`applyStaticEarlyOut`) — a bucket that
 * starts sorting gets its per-instance cull (and memo override) back.
 */
function _reseatBucketSort(bm) {
  const want = _shouldSortBucket(bm.material);
  if (bm.sortObjects !== want) {
    bm.sortObjects = want;
    _memoInvalidate(bm);
    applyStaticEarlyOut(bm);
    return true;
  }
  return false;
}

// Scratch — module-level, never re-entrant (three calls onBeforeRender
// synchronously from the render loop, single-threaded).
const _memoM = new THREE.Matrix4();
const _memoInstM = new THREE.Matrix4();
const _memoFrustum = new THREE.Frustum();
const _memoSphere = new THREE.Sphere();
const _memoCamLocal = new THREE.Vector3();
const _memoPos = new THREE.Vector3();
const _memoQuat = new THREE.Quaternion();
const _memoScale = new THREE.Vector3();

// ONE camera decompose per frame, not one per bucket: 197 buckets share a
// camera, and `Matrix4.decompose` is not free. Keyed on the camera object plus
// the raw elements of its matrixWorld, so it is correct across any number of
// cameras (main pass, shadow cascades) at the cost of one 16-float compare.
const _camPose = { camera: null, el: new Float64Array(16), pos: new THREE.Vector3(), quat: new THREE.Quaternion() };
function _cameraPose(camera) {
  const e = camera.matrixWorld.elements;
  if (_camPose.camera !== camera || !_elemsEqual(_camPose.el, e)) {
    _camPose.camera = camera;
    for (let i = 0; i < 16; i++) _camPose.el[i] = e[i];
    camera.matrixWorld.decompose(_camPose.pos, _camPose.quat, _memoScale);
  }
  return _camPose;
}

function _elemsEqual(a, b) {
  for (let i = 0; i < 16; i++) if (a[i] !== b[i]) return false;
  return true;
}
function _elemsCopy(dst, src) {
  for (let i = 0; i < 16; i++) dst[i] = src[i];
}

function _memoStateFor() {
  return {
    valid: false,
    epoch: 0,        // bumped by every membership/matrix change (see _memoInvalidate)
    builtEpoch: -1,
    visRev: 0,       // ?statBatchMemoSlots: count of `_visibilityChanged` seen
    builtVis: -1,    // ?statBatchMemoSlots: `visRev` a slot was built at
    camera: null,
    material: null,
    camMw: new Float64Array(16),   // camera.matrixWorld at build (exact tier)
    proj: new Float64Array(16),    // camera.projectionMatrix at build
    mw: new Float64Array(16),      // this.matrixWorld at build
    camPos: new THREE.Vector3(),   // decomposed, for the slack validity region
    camQuat: new THREE.Quaternion(),
    sortObjects: null,
    pOFC: null,
    wireframe: null,
    idxBytes: -1,
    slackTrans: 0,   // world metres of translation the cached answer tolerates
    slackDotMin: 2,  // cos(rot/2); 2 = "no rotation tolerated" (|dot| <= 1)
    walked: 0,
    drawn: 0,
  };
}

/**
 * Membership / matrix / state change ⇒ the cached multidraw is stale.
 *
 * Called from every site that already nulls `boundingSphere` (those ARE the
 * membership-change sites) plus `optimize()` and a `sortObjects` flip. three's
 * own `_visibilityChanged` covers add/delete/optimize/setVisibleAt, but NOT a
 * bare `setMatrixAt` (three.core.js :26770 does not set the flag) — this epoch
 * is what closes that hole, and it is why the invalidation is ours rather than
 * a read of three's flag alone.
 */
function _memoInvalidate(bm) {
  const st = bm.userData && bm.userData.__memo;
  if (st) { st.epoch = (st.epoch + 1) | 0; }
}

/** Membership changed: bounds AND the cached multidraw are both stale. */
function _memoDirtyBounds(bm) {
  bm.boundingSphere = null;
  _memoInvalidate(bm);
}

/**
 * Is the cached multidraw still a valid answer for this call?
 *
 * Returns 0 (rebuild), 1 (exact hit) or 2 (slack hit). Everything the build
 * READ must be compared here — a field checked at build time and not here is a
 * silent image bug, so the list is deliberately exhaustive and mirrors
 * three.core.js :27214-27368 line for line.
 */
function _memoDecide(bm, st, camera, material, geometry, mode, epoch = st.epoch) {
  if (!st.valid) return 0;
  if (st.camera !== camera || st.material !== material) return 0;
  if (bm._visibilityChanged) return 0;
  if (st.builtEpoch !== epoch) return 0;
  if (st.sortObjects !== bm.sortObjects || st.pOFC !== bm.perObjectFrustumCulled) return 0;
  if (st.wireframe !== !!material.wireframe) return 0;
  const index = geometry.getIndex();
  if (st.idxBytes !== (index === null ? 0 : index.array.BYTES_PER_ELEMENT)) return 0;
  if (!_elemsEqual(st.proj, camera.projectionMatrix.elements)) return 0;
  if (!_elemsEqual(st.mw, bm.matrixWorld.elements)) return 0;
  // Exact tier: the camera has not moved AT ALL, so three would recompute the
  // identical arrays (including the sort order, which is why this tier is safe
  // for `sortObjects` buckets too).
  if (_elemsEqual(st.camMw, camera.matrixWorld.elements)) return 1;
  if (mode !== "slack" || st.slackTrans <= 0) return 0;
  // Slack tier: the build dilated the frustum by `trans + rot * r`, so the
  // cached set is a superset while the camera stays inside that region.
  const pose = _cameraPose(camera);
  if (pose.pos.distanceTo(st.camPos) > st.slackTrans) return 0;
  // |dot| >= cos(theta/2) <=> the quaternions are within theta of each other.
  if (Math.abs(pose.quat.dot(st.camQuat)) < st.slackDotMin) return 0;
  return 2;
}

/**
 * Our transcription of three's NON-SORTED branch (three.core.js :27329-27362)
 * with the dilation added. Byte-identical to three's output when both slacks
 * are 0 — `test_stat_batch_walk.mjs` asserts exactly that against the real
 * r184 build, which is the only reason this duplication is acceptable.
 *
 * The sorted branch is deliberately NOT transcribed: it needs three's
 * module-private `_renderList`, and a re-implementation would be a second
 * sort with its own tie-breaking. Sorted buckets get the exact tier only.
 */
function _memoBuildSlack(bm, camera, geometry, material, transLocal, rotSlack) {
  const index = geometry.getIndex();
  let bytesPerElement = index === null ? 1 : index.array.BYTES_PER_ELEMENT;
  let multiDrawMultiplier = 1;
  if (material.wireframe) {
    multiDrawMultiplier = 2;
    bytesPerElement = geometry.attributes.position.count > 65535 ? 4 : 2;
  }
  const instanceInfo = bm._instanceInfo;
  const geometryInfoList = bm._geometryInfo;
  const multiDrawStarts = bm._multiDrawStarts;
  const multiDrawCounts = bm._multiDrawCounts;
  const indirectTexture = bm._indirectTexture;
  const indirectArray = indirectTexture.image.data;

  // Frustum in the mesh's LOCAL frame — same composition three uses, so the
  // plane distances below are in local units and so is the margin.
  _memoM.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(bm.matrixWorld);
  _memoFrustum.setFromProjectionMatrix(_memoM, camera.coordinateSystem, camera.reversedDepth);
  // Camera position in the same local frame, for the distance-proportional
  // (i.e. ANGULAR) half of the margin.
  _memoM.copy(bm.matrixWorld).invert();
  _memoCamLocal.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(_memoM);

  const planes = _memoFrustum.planes;
  // The build margin has to cover the camera being at the EDGE of the validity
  // region when the cache is next read: a point r from the old camera position
  // can be up to r + transLocal from the new one, so the rotation term is taken
  // against (r + transLocal), not r. Without this the region leaks by
  // trans*rot local units and an instance could pop out.
  const rotTrans = rotSlack * transLocal;
  let multiDrawCount = 0;
  let walked = 0;
  for (let i = 0, l = instanceInfo.length; i < l; i++) {
    const inf = instanceInfo[i];
    if (!inf.visible || !inf.active) continue;
    walked++;
    const geometryId = inf.geometryIndex;
    bm.getMatrixAt(i, _memoInstM);
    const sph = bm.getBoundingSphereAt(geometryId, _memoSphere);
    if (sph === null) continue; // three does not guard this; a null here means
                                // a stale geometryIndex, and drawing it would
                                // read another geometry's range.
    sph.applyMatrix4(_memoInstM);
    const c = sph.center;
    let negRadius = -sph.radius;
    if (transLocal > 0 || rotSlack > 0) {
      const dx = c.x - _memoCamLocal.x, dy = c.y - _memoCamLocal.y, dz = c.z - _memoCamLocal.z;
      const r = Math.sqrt(dx * dx + dy * dy + dz * dz);
      negRadius -= transLocal + rotSlack * r + rotTrans;
    }
    let culled = false;
    for (let p = 0; p < 6; p++) {
      if (planes[p].distanceToPoint(c) < negRadius) { culled = true; break; }
    }
    if (!culled) {
      const geometryInfo = geometryInfoList[geometryId];
      multiDrawStarts[multiDrawCount] = geometryInfo.start * bytesPerElement * multiDrawMultiplier;
      multiDrawCounts[multiDrawCount] = geometryInfo.count * multiDrawMultiplier;
      indirectArray[multiDrawCount] = i;
      multiDrawCount++;
    }
  }
  indirectTexture.needsUpdate = true;
  bm._multiDrawCount = multiDrawCount;
  bm._visibilityChanged = false;
  return { walked, drawn: multiDrawCount };
}

// --- ?statBatchSphere: the cache and the loop that reads it ----------------

const _sphM = new THREE.Matrix4();
const _sphS = new THREE.Sphere();
const _sphVerify = new THREE.Sphere();

/**
 * The cached local-frame world sphere of every instance slot, as
 * `[cx, cy, cz, r]` quads in one `Float64Array`.
 *
 * `r < 0` is the SKIP sentinel and covers both cases the walk must not draw:
 * an inactive slot, and a slot whose `geometryIndex` no longer resolves (three's
 * own loop does not guard the latter; `_memoBuildSlack` does, and drawing it
 * would emit another geometry's byte range — so the sentinel preserves that
 * guard rather than dropping it).
 *
 * Rebuilt only when `st.epoch` moves — i.e. on a membership change, a feed's
 * `setMatrixAt`, an `optimize()` or a `sortObjects` flip. A camera moving does
 * NOT move the epoch, which is the whole reason this survives where the memo
 * does not. Returns null on anything malformed; the caller then runs three's
 * loop untouched.
 */
function _sphereCacheEnsure(bm, st) {
  const info = bm._instanceInfo;
  if (!Array.isArray(info)) return null;
  const n = info.length;
  const ud = bm.userData;
  let c = ud.__sphereCache;
  if (c && c.epoch === st.epoch && c.n === n) return c;
  if (!c || c.arr.length < n * 4) {
    // Slots only ever grow (`_instanceInfo.length` is a high-water mark), so
    // this reallocates at most log2(maxInst) times per bucket.
    const arr = new Float64Array(Math.max(16, n) * 4);
    if (c) _sphereStats.bytes -= c.arr.byteLength;
    c = { arr, epoch: -1, n: 0 };
    ud.__sphereCache = c;
    _sphereStats.bytes += arr.byteLength;
  }
  const arr = c.arr;
  let maxScale = 0;
  let safe = true;
  for (let i = 0; i < n; i++) {
    const inf = info[i];
    const b = i * 4;
    if (!inf || !inf.active) { arr[b + 3] = -1; continue; }
    bm.getMatrixAt(i, _sphM);
    const sph = bm.getBoundingSphereAt(inf.geometryIndex, _sphS);
    if (sph === null) { arr[b + 3] = -1; continue; }
    const scale = _sphM.getMaxScaleOnAxis();
    if (!_staticTRS(_sphM.elements, scale)) safe = false;
    maxScale = Math.max(maxScale, scale);
    sph.applyMatrix4(_sphM);
    arr[b] = sph.center.x;
    arr[b + 1] = sph.center.y;
    arr[b + 2] = sph.center.z;
    arr[b + 3] = sph.radius;
  }
  c.epoch = st.epoch;
  c.n = n;
  c.maxScale = maxScale;
  c.safe = safe;
  _sphereStats.builds += 1;
  _sphereStats.slotsBuilt += n;
  return c;
}

/**
 * `=verify` — recompute every cached sphere the slow way and compare.
 *
 * Exact equality, not an epsilon: the cache is built by three's own expression
 * on inputs that have not changed, so any difference at all is a stale entry,
 * which is precisely the bug worth catching. Diagnostic only — this pass costs
 * more than the walk it is checking.
 */
function _sphereVerifyCache(bm, cache) {
  const info = bm._instanceInfo;
  const arr = cache.arr;
  for (let i = 0, l = info.length; i < l; i++) {
    const inf = info[i];
    if (!inf || !inf.active || !inf.visible) continue;
    const b = i * 4;
    bm.getMatrixAt(i, _sphM);
    const sph = bm.getBoundingSphereAt(inf.geometryIndex, _sphVerify);
    if (sph === null) continue;
    sph.applyMatrix4(_sphM);
    _sphereStats.verifyChecked += 1;
    if (arr[b] !== sph.center.x || arr[b + 1] !== sph.center.y
      || arr[b + 2] !== sph.center.z || arr[b + 3] !== sph.radius) {
      _sphereStats.verifyFails += 1;
      if (_sphereStats.verifyFails === 1) {
        // eslint-disable-next-line no-console
        console.warn(`[statBatchSphere] STALE CACHE on ${bm.name} slot ${i}: `
          + `cached (${arr[b]},${arr[b + 1]},${arr[b + 2]},r${arr[b + 3]}) vs `
          + `live (${sph.center.x},${sph.center.y},${sph.center.z},r${sph.radius})`);
      }
    }
  }
}

/**
 * `_memoBuildSlack` with the per-instance sphere read from the cache instead of
 * recomputed. Same margin arithmetic, same output; with both margins at zero it
 * is byte-identical to three's own loop, which is what
 * `test_stat_batch_walk.mjs` §7 asserts against the real r0.184.0 build.
 *
 * The frustum planes are unpacked to scalars before the loop rather than read
 * through `planes[p].distanceToPoint(center)`. That is not micro-optimisation
 * for its own sake: it is what removes the last per-instance `Vector3` write,
 * and the bench in `docs/2026-08-06-object-glue-census.md` §3 measures the whole
 * body at 15-19 ns/instance against three's 93-122 ns.
 */
function _buildFromSphereCache(bm, camera, geometry, material, transLocal, rotSlack, cache) {
  const index = geometry.getIndex();
  let bytesPerElement = index === null ? 1 : index.array.BYTES_PER_ELEMENT;
  let multiDrawMultiplier = 1;
  if (material.wireframe) {
    multiDrawMultiplier = 2;
    bytesPerElement = geometry.attributes.position.count > 65535 ? 4 : 2;
  }
  const instanceInfo = bm._instanceInfo;
  const geometryInfoList = bm._geometryInfo;
  const multiDrawStarts = bm._multiDrawStarts;
  const multiDrawCounts = bm._multiDrawCounts;
  const indirectTexture = bm._indirectTexture;
  const indirectArray = indirectTexture.image.data;
  const arr = cache.arr;

  // Frustum in the mesh's LOCAL frame — the same composition three does at
  // :27251-27262, and the frame the cached spheres live in.
  _memoM.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(bm.matrixWorld);
  _memoFrustum.setFromProjectionMatrix(_memoM, camera.coordinateSystem, camera.reversedDepth);
  const dilate = transLocal > 0 || rotSlack > 0;
  let camX = 0, camY = 0, camZ = 0;
  if (dilate) {
    _memoM.copy(bm.matrixWorld).invert();
    _memoCamLocal.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(_memoM);
    camX = _memoCamLocal.x; camY = _memoCamLocal.y; camZ = _memoCamLocal.z;
  }
  const rotTrans = rotSlack * transLocal;

  const pl = _memoFrustum.planes;
  const n0 = pl[0].normal, n1 = pl[1].normal, n2 = pl[2].normal;
  const n3 = pl[3].normal, n4 = pl[4].normal, n5 = pl[5].normal;
  const a0 = n0.x, b0 = n0.y, c0 = n0.z, d0 = pl[0].constant;
  const a1 = n1.x, b1 = n1.y, c1 = n1.z, d1 = pl[1].constant;
  const a2 = n2.x, b2 = n2.y, c2 = n2.z, d2 = pl[2].constant;
  const a3 = n3.x, b3 = n3.y, c3 = n3.z, d3 = pl[3].constant;
  const a4 = n4.x, b4 = n4.y, c4 = n4.z, d4 = pl[4].constant;
  const a5 = n5.x, b5 = n5.y, c5 = n5.z, d5 = pl[5].constant;

  let multiDrawCount = 0;
  let walked = 0;
  for (let i = 0, l = instanceInfo.length; i < l; i++) {
    const inf = instanceInfo[i];
    if (!inf.visible || !inf.active) continue;
    const b = i * 4;
    let r = arr[b + 3];
    if (r < 0) {
      // The slot carries the skip sentinel but is live NOW, so it went active
      // without moving the epoch. That should be unreachable — every
      // `addInstance` path ends in `_memoDirtyBounds` — but the failure mode if
      // it ever is reachable is a SILENTLY DROPPED placement, which is the one
      // outcome worth spending a branch to make impossible. Heal the entry
      // in place and count it; a nonzero `lateActivations` is a missing
      // invalidation site, not a perf note.
      bm.getMatrixAt(i, _sphM);
      const s = bm.getBoundingSphereAt(inf.geometryIndex, _sphS);
      if (s === null) continue; // genuinely a stale gid — three's loop would
                                // draw another geometry's range here; we do not
      s.applyMatrix4(_sphM);
      arr[b] = s.center.x; arr[b + 1] = s.center.y; arr[b + 2] = s.center.z;
      r = arr[b + 3] = s.radius;
      cache.safe = false; // no bound on the new scale until the next rebuild
      _sphereStats.lateActivations += 1;
    }
    walked++;
    const cx = arr[b], cy = arr[b + 1], cz = arr[b + 2];
    let negRadius = -r;
    if (dilate) {
      const dx = cx - camX, dy = cy - camY, dz = cz - camZ;
      negRadius -= transLocal + rotSlack * Math.sqrt(dx * dx + dy * dy + dz * dz) + rotTrans;
    }
    if (a0 * cx + b0 * cy + c0 * cz + d0 < negRadius) continue;
    if (a1 * cx + b1 * cy + c1 * cz + d1 < negRadius) continue;
    if (a2 * cx + b2 * cy + c2 * cz + d2 < negRadius) continue;
    if (a3 * cx + b3 * cy + c3 * cz + d3 < negRadius) continue;
    if (a4 * cx + b4 * cy + c4 * cz + d4 < negRadius) continue;
    if (a5 * cx + b5 * cy + c5 * cz + d5 < negRadius) continue;
    const geometryInfo = geometryInfoList[inf.geometryIndex];
    multiDrawStarts[multiDrawCount] = geometryInfo.start * bytesPerElement * multiDrawMultiplier;
    multiDrawCounts[multiDrawCount] = geometryInfo.count * multiDrawMultiplier;
    indirectArray[multiDrawCount] = i;
    multiDrawCount++;
  }
  indirectTexture.needsUpdate = true;
  bm._multiDrawCount = multiDrawCount;
  bm._visibilityChanged = false;
  _sphereStats.slotsWalked += walked;
  _sphereStats.walks += 1;
  return { walked, drawn: multiDrawCount };
}

/**
 * Build this call's multidraw through the sphere cache, or return null to mean
 * "run three's own loop". Shared by the sphere-only override and by the memo's
 * rebuild path, so the two flags compose instead of racing for the seam.
 */
function _trySphereBuild(bm, camera, geometry, material, transLocal, rotSlack) {
  const st = bm.userData && bm.userData.__memo;
  const mode = statBatchSphereMode();
  if (!st || mode === "off") return null;
  if (!_slackEligible(bm, camera)) { _sphereStats.ineligible += 1; return null; }
  try {
    const cache = _sphereCacheEnsure(bm, st);
    if (cache === null) { _sphereStats.errors += 1; return null; }
    if (mode === "verify") _sphereVerifyCache(bm, cache);
    return _buildFromSphereCache(bm, camera, geometry, material, transLocal, rotSlack, cache);
  } catch (_) {
    _sphereStats.errors += 1;
    return null;
  }
}

/**
 * `onBeforeRender` override for `?statBatchSphere` with `?statBatchMemo=off`.
 *
 * Deliberately does NOT carry the memo's per-call bookkeeping (two 16-float
 * compares, a camera decompose, the state write-back). That bookkeeping is what
 * measured **+0.5 ms WORSE moving** for the memo, and this flag exists precisely
 * for the moving case — so it must not inherit the cost that broke it.
 */
function _sphereOnBeforeRender(renderer, scene, camera, geometry, material, group) {
  if (camera && material && geometry) {
    _sphereStats.calls += 1;
    if (_tryRunsBuild(this, camera, geometry, material, 0, 0) !== null) return undefined;
    if (_trySphereBuild(this, camera, geometry, material, 0, 0) !== null) return undefined;
  }
  return THREE.BatchedMesh.prototype.onBeforeRender.call(this, renderer, scene, camera, geometry, material, group);
}

// ---------------------------------------------------------------------------
// ?statBatchRuns — CELL-RUN SELECTION (perf T1, OpenAC comparison 2026-10-04)
//
// OpenAC's `FarLandscapeDrawCache` keeps each entry's draw commands as a block
// that does NOT depend on the camera ("every batch has a slot, visible or not")
// and per frame only picks RUNS of visible slots; that removed 22.5k per-frame
// command rebuilds (Sawato CPU p50 5.11 -> 4.42 ms). Here: the live slots of a
// bucket are grouped by a ~48 m cell, and each cell owns a contiguous run of
// prebuilt (start, count, instance id) triples plus the AABB of its members'
// local-frame spheres. A rebuild tests CELLS, not instances, and copies each
// visible cell's run with `TypedArray.set`: O(cells + drawn) instead of
// O(slots). It slots in AHEAD of the sphere-cache / slack loops in the memo's
// rebuild path, so it only works on memo MISSES — the moving camera, exactly
// where `?statBatchMemo` measured +0.5 ms worse.
//
// SAME SET AS THE SPHERE LOOP. A cell box encloses its members' spheres. A
// box outside a plane (p-vertex, with the dilation margin taken at the box
// centre distance + half its diagonal, which bounds every member's own
// distance) holds no member that could pass, so it is skipped whole. A box
// fully inside every plane (n-vertex) holds only members that pass, so its run
// is copied with no test. Only STRADDLING cells test their members, with the
// sphere loop's exact arithmetic. So the emitted instance set equals
// `_buildFromSphereCache`'s (three's, at zero margins) — no over-inclusion,
// unlike OpenAC's run granularity — and per-member work is limited to cells
// on the frustum boundary.
// Order inside the bucket changes to cell order; this tier is restricted to
// `sortObjects === false` buckets (`_slackEligible`), whose ranges are
// order-independent by construction (`_shouldSortBucket`).
//
// INVALIDATION is the sphere cache's (`st.epoch`, slot high-water mark) plus
// three's own `_visibilityChanged` — visibility is baked into the runs, and
// `setVisibleAt` moves only that flag. Like the sphere cache, a 1-LB feed
// rebuilds the whole bucket's runs (bucket-granular), so the payback reads
// `runs.slotsBuilt` against `runs.slotsCovered`.
//
// DEFAULT-OFF, exact-match opt-in (`on`, or `on:<cellMetres>`). Unmeasured on a
// GPU, and five estimates on this walk have collapsed under measurement.
// Node bench (test_stat_batch_runs.mjs §7, warmed, moving camera): 60 slots
// ~2.0 us vs sphere cache ~1.8 vs three ~7.4; 2,000 slots ~10 vs ~49 vs ~228.
// ---------------------------------------------------------------------------
let _runsMode;
let _runsCellM = 48;
/** `?statBatchRuns=on[:<cellMetres>]` — "on" or "off". */
export function statBatchRunsMode() {
  if (_runsMode !== undefined) return _runsMode;
  let mode = "off";
  try {
    if (typeof globalThis !== "undefined" && globalThis.location?.search) {
      const raw = (new URLSearchParams(globalThis.location.search).get("statBatchRuns") || "").toLowerCase();
      const parts = raw.split(":");
      if (parts[0] === "on") {
        mode = "on";
        const c = Number(parts[1]);
        if (Number.isFinite(c) && c >= 4 && c <= 1000) _runsCellM = c;
      }
    }
  } catch (_) { mode = "off"; }
  _runsMode = mode;
  return mode;
}
/** Test seam. */
export function __setStatBatchRunsForTest(mode, cellM) {
  _runsMode = mode;
  if (Number.isFinite(cellM)) _runsCellM = cellM;
}

const _runsStats = {
  walks: 0,          // rebuilds served from runs
  builds: 0,         // run-cache (re)builds — one per bucket per epoch/visibility change
  slotsBuilt: 0,     // slots scanned by those builds (cumulative)
  slotsCovered: 0,   // live slots the walks answered for without visiting (cumulative)
  cellsTested: 0,    // cumulative
  cellsDrawn: 0,     // cumulative (inside + straddling)
  cellsInside: 0,    // cumulative — copied whole, no per-member test
  membersTested: 0,  // cumulative — members of straddling cells tested exactly
  drawn: 0,          // instances emitted (cumulative) — compare with an off arm for over-inclusion
  ineligible: 0,
  errors: 0,
  bytes: 0,
};
const _runsKeyScratch = { keys: new Float64Array(0), order: [] };
const _runsPlanes = new Float64Array(24);

function _runsCacheEnsure(bm, st, bytesPerElement, multiplier) {
  const info = bm._instanceInfo;
  const n = info.length;
  const ud = bm.userData;
  const old = ud.__runsCache;
  if (old && old.epoch === st.epoch && old.n === n && !bm._visibilityChanged
    && old.bpe === bytesPerElement && old.mult === multiplier && old.cellM === _runsCellM) return old;
  const sph = _sphereCacheEnsure(bm, st); // shared spheres, same epoch key
  if (sph === null) return null;
  const arr = sph.arr;
  const geometryInfoList = bm._geometryInfo;
  const inv = 1 / _runsCellM;
  if (_runsKeyScratch.keys.length < n) _runsKeyScratch.keys = new Float64Array(Math.max(16, n));
  const keys = _runsKeyScratch.keys;
  const order = _runsKeyScratch.order;
  order.length = 0;
  for (let i = 0; i < n; i++) {
    const inf = info[i];
    if (!inf || !inf.active || !inf.visible) continue;
    const b = i * 4;
    if (arr[b + 3] < 0) continue; // stale geometryIndex — never drawn (sphere cache note)
    // 16 bits per axis, offset so negative cells stay positive; < 2^48 is exact.
    const kx = (Math.floor(arr[b] * inv) + 32768) & 0xffff;
    const ky = (Math.floor(arr[b + 1] * inv) + 32768) & 0xffff;
    const kz = (Math.floor(arr[b + 2] * inv) + 32768) & 0xffff;
    keys[i] = (kx * 65536 + ky) * 65536 + kz;
    order.push(i);
  }
  order.sort((a, c) => keys[a] - keys[c] || a - c);
  const m = order.length;
  const starts = new Int32Array(m);
  const counts = new Int32Array(m);
  const ids = new Uint32Array(m);
  let cellCount = 0;
  for (let j = 0; j < m; j++) if (j === 0 || keys[order[j]] !== keys[order[j - 1]]) cellCount++;
  const box = new Float64Array(cellCount * 6);
  const off = new Int32Array(cellCount);
  const len = new Int32Array(cellCount);
  let cell = -1;
  for (let j = 0; j < m; j++) {
    const i = order[j];
    if (j === 0 || keys[i] !== keys[order[j - 1]]) {
      cell++;
      off[cell] = j;
      const q = cell * 6;
      box[q] = box[q + 1] = box[q + 2] = Infinity;
      box[q + 3] = box[q + 4] = box[q + 5] = -Infinity;
    }
    len[cell]++;
    const b = i * 4;
    const r = arr[b + 3];
    const q = cell * 6;
    if (arr[b] - r < box[q]) box[q] = arr[b] - r;
    if (arr[b + 1] - r < box[q + 1]) box[q + 1] = arr[b + 1] - r;
    if (arr[b + 2] - r < box[q + 2]) box[q + 2] = arr[b + 2] - r;
    if (arr[b] + r > box[q + 3]) box[q + 3] = arr[b] + r;
    if (arr[b + 1] + r > box[q + 4]) box[q + 4] = arr[b + 1] + r;
    if (arr[b + 2] + r > box[q + 5]) box[q + 5] = arr[b + 2] + r;
    const gi = geometryInfoList[info[i].geometryIndex];
    starts[j] = gi.start * bytesPerElement * multiplier;
    counts[j] = gi.count * multiplier;
    ids[j] = i;
  }
  const c = { epoch: st.epoch, n, bpe: bytesPerElement, mult: multiplier, cellM: _runsCellM,
    starts, counts, ids, box, off, len, cells: cellCount, live: m, sph };
  if (old) _runsStats.bytes -= old.bytes;
  c.bytes = starts.byteLength + counts.byteLength + ids.byteLength + box.byteLength + off.byteLength + len.byteLength;
  _runsStats.bytes += c.bytes;
  ud.__runsCache = c;
  _runsStats.builds += 1;
  _runsStats.slotsBuilt += n;
  return c;
}

function _buildFromRuns(bm, camera, geometry, material, transLocal, rotSlack, st) {
  const index = geometry.getIndex();
  let bytesPerElement = index === null ? 1 : index.array.BYTES_PER_ELEMENT;
  let multiDrawMultiplier = 1;
  if (material.wireframe) {
    multiDrawMultiplier = 2;
    bytesPerElement = geometry.attributes.position.count > 65535 ? 4 : 2;
  }
  const c = _runsCacheEnsure(bm, st, bytesPerElement, multiDrawMultiplier);
  if (c === null) return null;
  const multiDrawStarts = bm._multiDrawStarts;
  const multiDrawCounts = bm._multiDrawCounts;
  const indirectTexture = bm._indirectTexture;
  const indirectArray = indirectTexture.image.data;

  _memoM.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(bm.matrixWorld);
  _memoFrustum.setFromProjectionMatrix(_memoM, camera.coordinateSystem, camera.reversedDepth);
  const dilate = transLocal > 0 || rotSlack > 0;
  let camX = 0, camY = 0, camZ = 0;
  if (dilate) {
    _memoM.copy(bm.matrixWorld).invert();
    _memoCamLocal.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(_memoM);
    camX = _memoCamLocal.x; camY = _memoCamLocal.y; camZ = _memoCamLocal.z;
  }
  const rotTrans = rotSlack * transLocal;
  const pl = _memoFrustum.planes;
  const P = _runsPlanes;
  for (let p = 0; p < 6; p++) {
    P[p * 4] = pl[p].normal.x; P[p * 4 + 1] = pl[p].normal.y;
    P[p * 4 + 2] = pl[p].normal.z; P[p * 4 + 3] = pl[p].constant;
  }
  const box = c.box;
  const starts = c.starts, counts = c.counts, ids = c.ids;
  const sa = c.sph.arr; // the sphere cache this run cache was built from
  let multiDrawCount = 0;
  let cellsDrawn = 0;
  let cellsInside = 0;
  let membersTested = 0;
  for (let k = 0; k < c.cells; k++) {
    const q = k * 6;
    const x0 = box[q], y0 = box[q + 1], z0 = box[q + 2];
    const x1 = box[q + 3], y1 = box[q + 4], z1 = box[q + 5];
    let negMargin = 0;
    if (dilate) {
      const hx = (x1 - x0) * 0.5, hy = (y1 - y0) * 0.5, hz = (z1 - z0) * 0.5;
      const dx = x0 + hx - camX, dy = y0 + hy - camY, dz = z0 + hz - camZ;
      const r = Math.sqrt(dx * dx + dy * dy + dz * dz) + Math.sqrt(hx * hx + hy * hy + hz * hz);
      negMargin = -(transLocal + rotSlack * r + rotTrans);
    }
    // p-vertex (farthest corner along the normal) decides OUTSIDE; n-vertex
    // (nearest corner) decides FULLY INSIDE. A box fully inside every plane
    // holds only spheres that pass every plane, so its run is copied with no
    // per-member test; a straddling box tests its members exactly.
    let culled = false;
    let inside = true;
    for (let p = 0; p < 24; p += 4) {
      const a = P[p], b = P[p + 1], cc = P[p + 2], d = P[p + 3];
      if (a * (a >= 0 ? x1 : x0) + b * (b >= 0 ? y1 : y0) + cc * (cc >= 0 ? z1 : z0) + d < negMargin) {
        culled = true;
        break;
      }
      if (inside && a * (a >= 0 ? x0 : x1) + b * (b >= 0 ? y0 : y1) + cc * (cc >= 0 ? z0 : z1) + d < 0) inside = false;
    }
    if (culled) continue;
    const o = c.off[k], end = o + c.len[k];
    if (inside) {
      // Plain copy: runs are short (tens of slots), and `subarray().set()`
      // would allocate three views per visible cell per call.
      for (let j = o; j < end; j++) {
        multiDrawStarts[multiDrawCount] = starts[j];
        multiDrawCounts[multiDrawCount] = counts[j];
        indirectArray[multiDrawCount] = ids[j];
        multiDrawCount++;
      }
      cellsInside++;
    } else {
      // The sphere loop's exact test (same arithmetic as
      // `_buildFromSphereCache`), on this cell's members only.
      for (let j = o; j < end; j++) {
        const sb = ids[j] * 4;
        const cx = sa[sb], cy = sa[sb + 1], cz = sa[sb + 2];
        let negRadius = -sa[sb + 3];
        if (dilate) {
          const dx = cx - camX, dy = cy - camY, dz = cz - camZ;
          negRadius -= transLocal + rotSlack * Math.sqrt(dx * dx + dy * dy + dz * dz) + rotTrans;
        }
        let out = false;
        for (let p = 0; p < 24; p += 4) {
          if (P[p] * cx + P[p + 1] * cy + P[p + 2] * cz + P[p + 3] < negRadius) { out = true; break; }
        }
        if (out) continue;
        multiDrawStarts[multiDrawCount] = starts[j];
        multiDrawCounts[multiDrawCount] = counts[j];
        indirectArray[multiDrawCount] = ids[j];
        multiDrawCount++;
      }
      membersTested += end - o;
    }
    cellsDrawn++;
  }
  indirectTexture.needsUpdate = true;
  bm._multiDrawCount = multiDrawCount;
  bm._visibilityChanged = false;
  _runsStats.walks += 1;
  _runsStats.slotsCovered += c.live;
  _runsStats.cellsTested += c.cells;
  _runsStats.cellsDrawn += cellsDrawn;
  _runsStats.cellsInside += cellsInside;
  _runsStats.membersTested += membersTested;
  _runsStats.drawn += multiDrawCount;
  return { walked: c.live, drawn: multiDrawCount };
}

/** Build through the cell runs, or null to fall through to the next tier. */
function _tryRunsBuild(bm, camera, geometry, material, transLocal, rotSlack) {
  if (statBatchRunsMode() === "off") return null;
  const st = bm.userData && bm.userData.__memo;
  if (!st) return null;
  if (!_slackEligible(bm, camera)) { _runsStats.ineligible += 1; return null; }
  try {
    return _buildFromRuns(bm, camera, geometry, material, transLocal, rotSlack, st);
  } catch (_) {
    _runsStats.errors += 1;
    return null;
  }
}

/** Can this call take the dilated path at all? (fail-soft ⇒ three's own loop) */
function _slackEligible(bm, camera) {
  return bm.sortObjects === false
    && bm.perObjectFrustumCulled === true
    && camera.isArrayCamera !== true
    && Array.isArray(bm._instanceInfo)
    && Array.isArray(bm._geometryInfo)
    && !!(bm._indirectTexture && bm._indirectTexture.image && bm._indirectTexture.image.data)
    && !!bm._multiDrawStarts && !!bm._multiDrawCounts;
}

/**
 * Per-bucket `onBeforeRender` override, installed as an OWN property so it
 * shadows `BatchedMesh.prototype.onBeforeRender` for this node only. Nothing
 * else in the tree is affected, and `?statBatchMemo=off` never installs it.
 *
 * NOTE `onBeforeShadow` (three.core.js :27370) routes through `this.
 * onBeforeRender` with the SHADOW camera, so it lands here too. The state is a
 * single slot, so a shadow pass and the colour pass alternating cameras simply
 * miss each other — correct, but worth zero. Shadows are off at quality `mid`
 * (quality.js `csm: false`, `?shadows` opt-in), which is where the 5.72 ms was
 * measured; a shadowed preset wants a per-camera slot, which is what
 * `?statBatchMemoSlots=N` (2026-10-04, opt-in) adds.
 */
// --- ?statBatchMemoSlots: per-camera slots --------------------------------

/** The slot recorded for `camera`, moved to the front (most recent), or null. */
function _memoSlotFind(st, camera) {
  const slots = st.slots;
  if (!slots) return null;
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    if (slot.camera !== camera) continue;
    if (i > 0) { slots.splice(i, 1); slots.unshift(slot); }
    return slot;
  }
  return null;
}

/** A slot to record `camera`'s rebuild into: its own, a new one, or the LRU one. */
function _memoSlotClaim(st, camera, n) {
  const found = _memoSlotFind(st, camera);
  if (found) return found;
  if (!st.slots) st.slots = [];
  const slots = st.slots;
  let slot;
  if (slots.length >= n) {
    slot = slots.pop();
    _memoStats.slotEvicts += 1;
    slot.valid = false;
  } else {
    slot = _memoStateFor();
    slot.snap = null;
  }
  slots.unshift(slot);
  return slot;
}

/** Copy the bucket's live multidraw arrays into `slot` (after a rebuild). */
function _memoSlotSave(bm, slot) {
  const n = bm._multiDrawCount | 0;
  const starts = bm._multiDrawStarts;
  const counts = bm._multiDrawCounts;
  const ids = bm._indirectTexture.image.data;
  let snap = slot.snap;
  if (!snap || snap.starts.length < n
    || snap.starts.constructor !== starts.constructor
    || snap.counts.constructor !== counts.constructor
    || snap.ids.constructor !== ids.constructor) {
    if (snap) _memoStats.slotBytes -= snap.bytes;
    const cap = Math.max(16, n + (n >> 1));
    const a = new starts.constructor(cap);
    const b = new counts.constructor(cap);
    const c = new ids.constructor(cap);
    snap = { starts: a, counts: b, ids: c, n: 0, bytes: a.byteLength + b.byteLength + c.byteLength };
    slot.snap = snap;
    _memoStats.slotBytes += snap.bytes;
  }
  snap.starts.set(starts.subarray(0, n));
  snap.counts.set(counts.subarray(0, n));
  snap.ids.set(ids.subarray(0, n));
  snap.n = n;
}

/**
 * Put `slot`'s arrays back into the bucket. False when they no longer fit (the
 * bucket's arrays were reallocated smaller than the answer), which the caller
 * treats as a miss — never draw a truncated answer.
 */
function _memoSlotRestore(bm, slot) {
  const snap = slot.snap;
  if (!snap) return false;
  const n = snap.n;
  const starts = bm._multiDrawStarts;
  const counts = bm._multiDrawCounts;
  const tex = bm._indirectTexture;
  const ids = tex && tex.image && tex.image.data;
  if (!starts || !counts || !ids) return false;
  if (starts.length < n || counts.length < n || ids.length < n) return false;
  starts.set(snap.starts.subarray(0, n));
  counts.set(snap.counts.subarray(0, n));
  ids.set(snap.ids.subarray(0, n));
  tex.needsUpdate = true;
  bm._multiDrawCount = n;
  return true;
}

/** Bucket reaped: release the slots' array copies from the byte count. */
function _memoSlotsRelease(st) {
  if (!st || !st.slots) return;
  for (const slot of st.slots) {
    if (slot.snap) _memoStats.slotBytes -= slot.snap.bytes;
    slot.snap = null;
  }
  st.slots = null;
  st.arrSlot = null;
}

function _memoOnBeforeRender(renderer, scene, camera, geometry, material, group) {
  const st = this.userData && this.userData.__memo;
  const mode = statBatchMemoMode();
  if (!st || mode === "off" || !camera || !material || !geometry) {
    return THREE.BatchedMesh.prototype.onBeforeRender.call(this, renderer, scene, camera, geometry, material, group);
  }
  _memoStats.calls += 1;
  // `rec` is the slot this call reads and records: `st` itself with one slot
  // (the shipped path, unchanged), else this camera's own slot.
  const nSlots = statBatchMemoSlots();
  let rec = st;
  let decision = 0;
  try {
    if (nSlots > 1) {
      // Three's flag is consumed by whichever camera rebuilds first; count it so
      // every OTHER slot sees it too. A revision of its own rather than an epoch
      // move, which would also throw away the sphere and run caches.
      if (this._visibilityChanged) st.visRev = (st.visRev + 1) | 0;
      rec = _memoSlotFind(st, camera);
      decision = rec && rec.builtVis === st.visRev
        ? _memoDecide(this, rec, camera, material, geometry, mode, st.epoch)
        : 0;
      if (decision !== 0 && st.arrSlot !== rec) {
        if (_memoSlotRestore(this, rec)) {
          st.arrSlot = rec;
          _memoStats.slotRestores += 1;
        } else {
          decision = 0;
        }
      }
    } else {
      decision = _memoDecide(this, st, camera, material, geometry, mode);
    }
  } catch (_) { decision = 0; _memoStats.errors += 1; }
  if (decision !== 0) {
    if (decision === 1) _memoStats.hitsExact += 1; else _memoStats.hitsSlack += 1;
    _memoStats.instancesSkipped += rec.walked;
    // Everything the renderer reads next — `_multiDrawStarts`, `_multiDrawCounts`,
    // `_multiDrawCount` and the indirect texture — still holds this bucket's
    // last answer, and `_visibilityChanged` is already false. Deliberately do
    // NOT touch `indirectTexture.needsUpdate`: skipping the re-upload is part
    // of the win.
    return undefined;
  }

  // ---- rebuild --------------------------------------------------------
  let walked = 0;
  let drawn = 0;
  let slackTrans = 0;
  let slackRot = 0;
  let built = false;
  // Zero margins are a legal degenerate: our loop then computes EXACTLY what
  // three computes, which is the identity `test_stat_batch_walk.mjs` asserts.
  if (mode === "slack") {
    try {
      if (_slackEligible(this, camera)) {
        // Margins are world metres; the frustum and spheres live in the mesh's
        // LOCAL frame, so convert by the node's scale. Buckets sit at the
        // staticsGroup origin unscaled, so this is normally exactly 1.
        const s = this.matrixWorld.getMaxScaleOnAxis();
        if (Number.isFinite(s) && s > 1e-6) {
          // ?statBatchSphere COMPOSES WITH THE SLACK TIER TOO (fixed 2026-08-06,
          // second pass). It did not, and the omission made the flag INERT in
          // the shipped configuration: `?statBatchMemo` defaults to "slack", so
          // every slack-eligible bucket rebuilt here through `_memoBuildSlack`
          // — which recomputes every sphere from scratch — and the sphere cache
          // was only reachable from the `!built` fallthrough below, which
          // `_trySphereBuild` then declined for exactly the same eligibility
          // reason that sent us down this branch. Measured with the test seams
          // over 10 moving frames on a 200-instance bucket:
          //     memo=slack  sphere{builds:0, slotsWalked:0, calls:0}   <- dead
          //     memo=exact  sphere{builds:1, slotsWalked:2000}
          //     memo=off    sphere{builds:1, slotsWalked:2000, calls:10}
          // i.e. the one flag whose whole purpose is the MOVING case did no work
          // at all unless you also turned off the 4.00 ms parked win. Both loops
          // carry the identical margin arithmetic and the cached spheres are
          // bit-identical to three's, so this changes what a rebuild COSTS and
          // never what it answers (§7/§17 assert that byte for byte).
          const r = _tryRunsBuild(this, camera, geometry, material, _memoTransM / s, _memoRotRad)
            || _trySphereBuild(this, camera, geometry, material, _memoTransM / s, _memoRotRad)
            || _memoBuildSlack(this, camera, geometry, material, _memoTransM / s, _memoRotRad);
          walked = r.walked; drawn = r.drawn;
          slackTrans = _memoTransM; slackRot = _memoRotRad;
          built = true;
          _memoStats.rebuildsSlack += 1;
        }
      }
    } catch (_) { built = false; _memoStats.errors += 1; }
  }
  if (!built && (statBatchSphereMode() !== "off" || statBatchRunsMode() !== "off")) {
    // ?statBatchSphere composes with the memo: a MISS rebuilds through the
    // cached spheres rather than three's loop. Zero margins ⇒ byte-identical to
    // three, so this changes only what the rebuild costs, never its answer.
    // ?statBatchRuns goes first when on — a cell-granular SUPERSET, so with it
    // the exact tier is no longer output-identical (see its header).
    const r = _tryRunsBuild(this, camera, geometry, material, 0, 0)
      || _trySphereBuild(this, camera, geometry, material, 0, 0);
    if (r !== null) {
      walked = r.walked; drawn = r.drawn;
      built = true;
      _memoStats.rebuildsSlack += 1;
    }
  }
  if (!built) {
    // Exact tier (and every fail-soft path): three's own loop, untouched.
    THREE.BatchedMesh.prototype.onBeforeRender.call(this, renderer, scene, camera, geometry, material, group);
    walked = Array.isArray(this._instanceInfo) ? this._instanceInfo.length : 0;
    drawn = this._multiDrawCount | 0;
    _memoStats.rebuilds += 1;
  }
  _memoStats.instancesWalked += walked;

  // ---- record the inputs this answer was built from --------------------
  // `out` is the slot: `st` itself with one slot, else this camera's own (its
  // own, a fresh one, or the least-recently-used camera's). The epoch stamped is
  // always the shared one on `__memo`.
  let out = st;
  try {
    if (nSlots > 1) {
      out = _memoSlotClaim(st, camera, nSlots);
      out.valid = false; // until the array copy below has landed
      st.arrSlot = out;
    }
  } catch (_) { st.arrSlot = null; _memoStats.errors += 1; return undefined; }
  try {
    const index = geometry.getIndex();
    out.camera = camera;
    out.material = material;
    _elemsCopy(out.camMw, camera.matrixWorld.elements);
    _elemsCopy(out.proj, camera.projectionMatrix.elements);
    _elemsCopy(out.mw, this.matrixWorld.elements);
    if (slackTrans > 0 || slackRot > 0) {
      const pose = _cameraPose(camera);
      out.camPos.copy(pose.pos);
      out.camQuat.copy(pose.quat);
    }
    out.slackTrans = slackTrans;
    // cos(theta/2) — compared against |dot(q0,q1)| in `_memoDecide`.
    out.slackDotMin = slackRot > 0 ? Math.cos(slackRot / 2) : 2;
    out.sortObjects = this.sortObjects;
    out.pOFC = this.perObjectFrustumCulled;
    out.wireframe = !!material.wireframe;
    out.idxBytes = index === null ? 0 : index.array.BYTES_PER_ELEMENT;
    out.walked = walked;
    out.drawn = drawn;
    if (out !== st) {
      _memoSlotSave(this, out);
      out.builtVis = st.visRev;
    }
    out.builtEpoch = st.epoch;
    out.valid = true;
  } catch (_) {
    out.valid = false; // never cache a state we could not fully capture
    _memoStats.errors += 1;
  }
  return undefined;
}

/**
 * Install the per-instance-walk override on a freshly created bucket. No-op
 * with `?statBatchMemo=off` AND `?statBatchSphere=off`, which is the default —
 * off is then not one extra property read on any path.
 *
 * ONE seam, two flags. Both want to shadow `BatchedMesh.prototype
 * .onBeforeRender` on the same node, so they share the `__memo` state (the
 * epoch is what invalidates both) and the memo's override wins when it is on,
 * routing its MISSES through the sphere cache. The sphere-only override is
 * separate rather than a mode inside the memo's because the memo's per-call
 * bookkeeping is exactly what regressed the moving case, and the sphere cache's
 * whole point is the moving case.
 *
 * ⚠ INTERACTION WITH `__statMergeArmSubmitted`. `armStatMergeSubmittedSampler`
 * (static_atlas.js) measures submitted scale by wrapping `onBeforeRender`, and
 * it deliberately SKIPS any node that already owns one (`hasOwnProperty`) so it
 * cannot double-wrap. With either flag on it therefore counts our buckets as
 * "armed" while never sampling them — the submitted-scale census reads 0 frames
 * for exactly the population it was built to size. Measure submitted scale with
 * both flags off, or read `getStatBatchXStats().walk.calls` /
 * `walk.sphere.calls` instead, which count the same thing and are always live.
 */
// The two own-property overrides, each wrapped ONCE (on first install) for
// ?bmIndirectPerCamera, so every bucket shares the same two function objects.
let _memoOnBeforeRenderPC = null;
let _sphereOnBeforeRenderPC = null;
function _installMemo(bm) {
  if (_memoOnBeforeRenderPC === null) {
    // `typeof` guard: the node suites eval this file with its imports stripped.
    const wrap = typeof wrapOnBeforeRenderPerCamera === "function" ? wrapOnBeforeRenderPerCamera : (f) => f;
    _memoOnBeforeRenderPC = wrap(_memoOnBeforeRender);
    _sphereOnBeforeRenderPC = wrap(_sphereOnBeforeRender);
  }
  const memo = statBatchMemoMode() !== "off";
  const sphere = statBatchSphereMode() !== "off";
  const runs = statBatchRunsMode() !== "off";
  if (!memo && !sphere && !runs) return;
  // The epoch lives on `__memo` and is bumped by `_memoInvalidate` regardless of
  // which flag is on, so the sphere cache needs this state even with memo off.
  bm.userData.__memo = _memoStateFor();
  if (sphere) bm.hbIntersectsFrustum = _hasStaticMemberInView;
  // ?staticEarlyOut=on: a bucket already on three's early-out (set just before
  // this call, `applyStaticEarlyOut`) gets NO own override — every tier below
  // would only add bookkeeping in front of three's immediate return (see the
  // ?staticEarlyOut header). The state above stays: a later sort flip that
  // takes the bucket off the early-out installs the override then.
  if (_onEarlyOut(bm)) return;
  // 2026-10-07 — through the ?bmIndirectPerCamera wrapper (one shared function
  // per path, not a closure per bucket): each camera draws from its own indirect
  // texture, so a slot hit no longer re-uploads ids the GPU already holds
  // (batched_indirect_per_camera.js). Identity when that flag is off.
  bm.onBeforeRender = memo ? _memoOnBeforeRenderPC : _sphereOnBeforeRenderPC;
  if (memo) _memoStats.installed += 1;
  if (sphere) _sphereStats.installed += 1;
}

// ---------------------------------------------------------------------------
// ?staticEarlyOut — THREE'S OWN EARLY-OUT FOR OPAQUE BUCKETS (handoff P2 / L0,
// 2026-10-22). DEFAULT OFF, exact-match opt-in (`on`/`1`/`true`/`yes`; absent or
// anything else = off). Applies to the chunk buckets here and to the
// ?buildingMatBatch buckets (buildings.js calls `applyStaticEarlyOut`).
//
// WHAT. three r184 `BatchedMesh.onBeforeRender` (src/objects/BatchedMesh.js
// :1518) opens with
//     if ( ! this._visibilityChanged && ! this.perObjectFrustumCulled && ! this.sortObjects ) return;
// Every bucket here is built with `perObjectFrustumCulled = true`, so that line
// never fires (THE PER-INSTANCE WALK above). Under the flag an UNSORTED bucket
// (`sortObjects === false`) whose material is not wireframe gets
// `perObjectFrustumCulled = false`: its multidraw list becomes "every visible,
// active instance", rebuilt only when three's `_visibilityChanged` is set, and
// on every other call — colour pass, each shadow camera — onBeforeRender
// returns at once. Sorted buckets (true translucent) keep today's settings and
// today's override, exactly (D-07.3).
//
// WHAT IS KEPT. Node-level culling: `frustumCulled` stays true, and three culls
// the node by `bm.boundingSphere` (Frustum.intersectsObject computes it lazily
// when null; BatchedMesh.computeBoundingSphere unions the sphere of every ACTIVE
// instance — visible or parked — under its instance matrix). three never nulls
// it itself (addInstance / setMatrixAt / deleteInstance / optimize leave it
// alone [D, BatchedMesh.js read 2026-10-22]); this file nulls it at every
// membership change (`_memoDirtyBounds`: the feed after its setMatrixAt, both
// evict paths, optimize), and a building bucket is never mutated after it is
// built. So the culling unit becomes the region or the
// landblock (building buckets) instead of the instance.
//
// WHY IT IS THE SAME PICTURE [D]. The extra instances drawn are the ones whose
// bounding sphere lies outside the frustum, so every one of their primitives is
// clipped and produces no fragment. The list order is instance order in both
// modes (three's unsorted branch), and batchedRuns regroups an unsorted bucket
// by geometry either way. Not proven on a GPU yet:
// harness/glsl_smoke/static_early_out_smoke.mjs is the pixel proof (not run).
//
// WHO FLIPS `_visibilityChanged` (each one defeats the early-out for that
// bucket for ONE call, the rebuild). Every writer in scene3d/ and three r184,
// read 2026-10-22:
//   three — addInstance, setGeometryAt (addGeometry), deleteGeometry,
//     deleteInstance, optimize, setVisibleAt (only on an actual change), and
//     the constructor (so a new bucket builds once). NOT setMatrixAt,
//     setColorAt, setInstanceCount, setGeometrySize.
//   this file — the per-LB feed (addInstance/addGeometry), both evict paths
//     (deleteInstance/deleteGeometry), the lazy optimize (~10 Hz PVS tick, dirty
//     buckets past _OPTIMIZE_FRAC only), park/unpark (`_setLbVisible`, called by
//     landblock_lru.js park / warm re-attach), and `applyStaticEarlyOut` itself
//     on a mode change (the live list was culled for whichever camera drew last;
//     the live seam, or a building bucket re-attached after a seam flip).
//   film/runtime/take_player.js — hideStatic / restoreStatic `setVisibleAt`
//     (take start / end only).
//   Event-driven, all of them: on a settled frame nothing writes, and while
//   walking only the buckets a streaming feed / evict / park touches rebuild.
//   NOT writers, checked: statics.js `tickStaticsBillboards` (it writes
//   `leaf.quaternion` / `.position` on the plain-Mesh leaves of THREE.LOD nodes;
//   LOD wrappers never enter a bucket — `consolidateStaticSingletonsCrossLb`
//   keeps them verbatim, as do buildings.js `_batchEligible` and the atlas),
//   LOD band switches (same population), `cullStaticsGroup` (node `visible`
//   only, which three's flag ignores), `_markDeadBatch` (node `visible`),
//   skip_empty_multidraw.js, batched_indirect_per_camera.js (passes the
//   early-out population straight through), batched_runs.js (reads only).
//
// THE MEMO FAMILY DOES NOT STEP ASIDE BY ITSELF — which is why it is not
// installed on these buckets. With the override in place and per-object culling
// off, `_slackEligible` (pOFC === true) declines the slack / runs / sphere
// builders, so every camera move lands on the "exact tier" fallback: three's
// onBeforeRender (which returns at once) PLUS the memo's record step — 48 floats
// copied and, with ?statBatchMemoSlots (default 4), `_memoSlotSave` copying the
// whole multidraw list (O(n)) — plus `instancesWalked` counting slots nobody
// walked. The own property would also keep ?batchedRunsStable (L1) from ever
// skipping the per-draw compare (`_stableObserve` poisons own overrides).
//
// SHRINKS [D]: renderer main thread inside `BatchedMesh.onBeforeRender` — the
// per-instance walk (August model: 0.348 us/instance + 5.9 us/bucket, frame-cost
// §5a [M, pre-memo]); what is left of it today is the MOVING rebuild of chunk
// buckets (the memo's parked hits already skip it) and the full three walk of
// every drawn building bucket (no memo there), per camera. With
// `&batchedRunsStable=on` the per-draw O(ranges) compare in batched_runs.js goes
// too (its epoch proof holds for prototype-routed buckets). COSTS: triangles
// and vertex work (`ktris`, GPU `statics` ms), and ANGLE ranges for buckets
// batchedRuns cannot regroup (`__batchedRuns.stats.noGain`: every visible
// instance becomes a range, not every in-frustum one) — read `issuedSubDraws`.
// The August "+81% triangles for 0.40 ms" verdict predates ?clipMapOpaque (F4):
// with it, ClipMap materials are `transparent = false` (materials.js
// applyClipMapRenderState) and `_shouldSortBucket` returns false for them, so
// the ClipMap mass sits in UNSORTED buckets — the population this reaches [D,
// confirm with `walk.slots.drawnSorted` vs `.drawn` in a town].
//
// Ships ON since 2026-10-23 (owner: on ahead of its 1070 arm; `=off` escape).
// Still owed: the owner eye check and P0-FLAGS arm5, now the =off arm (expect
// more triangles; revert on a GPU-bound regression in towns, or p99 worse than
// the off arm).
// Census: `__statBatchXStats().walk.earlyOut`; live in-session A/B seam
// `window.__staticEarlyOut.off = true|false` (re-applies every live bucket; a
// detached building bucket catches up when it is re-attached). A diag hook in
// the slot does not bend either arm (p2eo-1, `applyStaticEarlyOut`), but a
// flip does take the slot back from it: frame_split objHooks re-adopts on its
// next call, the submitted sampler stays off that bucket until re-armed.
// ---------------------------------------------------------------------------
let _earlyOutFlag;
/** `?staticEarlyOut` — opaque buckets ride three's BatchedMesh early-out.
 *  DEFAULT ON since 2026-10-23; escapes off/0/false/no (any case). */
export function staticEarlyOutEnabled() {
  if (_earlyOutFlag !== undefined) return _earlyOutFlag;
  let on = true;
  try {
    if (typeof globalThis !== "undefined" && globalThis.location?.search) {
      const v = (new URLSearchParams(globalThis.location.search).get("staticEarlyOut") || "").toLowerCase();
      on = !(v === "off" || v === "0" || v === "false" || v === "no");
    }
  } catch (_) { on = true; }
  _earlyOutFlag = on;
  return on;
}
/** Test seam: true/false forces the flag, undefined re-reads the URL. */
export function __setStaticEarlyOutForTest(v) { _earlyOutFlag = v; _earlyOutCtl.off = false; }

const _earlyOutCtl = { off: false }; // live A/B seam (`window.__staticEarlyOut.off`)
const _earlyOutStats = {
  applied: 0,   // buckets put ON the early-out (creation or a later flip)
  reverted: 0,  // buckets taken back OFF it (sort flip, wireframe, live seam)
  external: 0,  // of `applied`, buckets this file does not own (buildings.js)
};

// ── ?staticMatrixFreeze (2026-10-26, stage-2 S1a; DEFAULT ON since
// 2026-10-26, `=off`/0/false/no escape; read once) ──────────────────────────
// docs/2026-10-26-rust-residency-design.md §4 S1a; lane notes
// docs/2026-10-26-rust-cull.md. Lives here because statics.js, static_atlas.js
// and buildings.js all import this file and it imports none of them.
//
// Static draw nodes never move, yet each one composes its matrix
// (`updateMatrix`) and multiplies it by its parent's every frame in three's
// scene walk. Armed, a node attached to its group is QUEUED for freezing, and
// frozen (`matrixAutoUpdate` and `matrixWorldAutoUpdate` false) by
// `tickStaticMatrixFreeze` (statics.js `cullStaticsGroup`, once per frame) as
// soon as three's own walk has computed it: `matrixWorld` bit-equal to
// `parent.matrixWorld × matrix`, the product the walk would form again next
// frame. So freezing never changes a value anything reads. (Computing the
// matrices at attach instead — the cells.js pattern, FREEZE_STATIC_MATRIX /
// `_freezeCellSubtree` — is NOT pixel-identical here: until the first render
// after a bake, flag-off readers see a new node's identity matrixWorld, and
// the billboard tick faces a fresh billboard LOD's leaf from it for a frame;
// tests/static_matrix_freeze.test.mjs pins this.) A THREE.LOD's levels are
// queued with it, EXCEPT a billboard leaf (statics.js `tickStaticsBillboards`
// rewrites its quaternion / position every frame; it keeps composing and still
// multiplies against the frozen wrapper); each object freezes on its own first
// visible walk (a band never shown stays live). Applied to:
// static singletons, LOD wrappers, walk-in InstancedMeshes and per-LB batches
// (statics.js attach), chunk buckets (below), atlas buckets (static_atlas.js),
// building batches and flattened building loners (buildings.js). NOT to:
// pools (already frozen, pool_registry.js), animated scenery and wind trees
// (they animate), script anchors (their own freeze), whole building placement
// groups (the legacy path keeps its hinge wrappers live), particles. Nothing
// moves these nodes after attach (audit in the lane notes): park / unpark only
// detach and re-add them, LOD swaps only toggle level visibility, the pool /
// atlas re-offer recomposes `.matrix` from the same TRS. Children that arrive
// later (lights, wireframe fill companions) keep auto-updating and are forced
// through by the frozen parent exactly as before. A queued object that is no
// longer under a THREE.Scene when the tick checks it (parked / evicted before
// its first walk, or an LOD level whose wrapper was detached: its parent is
// still the wrapper) leaves the queue and stays live.
let _staticMatrixFreezeFlag;
export function staticMatrixFreezeEnabled() {
  if (_staticMatrixFreezeFlag !== undefined) return _staticMatrixFreezeFlag;
  // DEFAULT ON since 2026-10-26 (`=off|0|false|no` is the escape).
  let on = true;
  try {
    const v = (new URLSearchParams(globalThis.location?.search || "").get("staticMatrixFreeze") || "").trim().toLowerCase();
    if (v === "off" || v === "0" || v === "false" || v === "no") on = false;
  } catch (_) { on = true; }
  return (_staticMatrixFreezeFlag = on);
}
/** Test seam: true/false forces the flag, undefined re-reads the URL. */
export function __setStaticMatrixFreezeForTest(v) { _staticMatrixFreezeFlag = v; }

const _matrixFreezeStats = { queued: 0, frozen: 0, billboardLeavesKept: 0, droppedDetached: 0, droppedForeign: 0, ticks: 0 };
// Objects waiting for their first walk (insertion order; a not-yet-walked one
// is moved to the back so the per-tick budget rotates through the set).
const _pendingFreeze = new Set();
const MATRIX_FREEZE_CHECKS_PER_TICK = 512;
const _freezeProbe = new THREE.Matrix4();
/** Diag: what ?staticMatrixFreeze has queued / frozen so far. */
export function staticMatrixFreezeStats() {
  return { enabled: staticMatrixFreezeEnabled(), pending: _pendingFreeze.size, ..._matrixFreezeStats };
}

/** The level `tickStaticsBillboards` orients (statics.js `tagBillboardLod`), or null. */
function _billboardLeafOf(node) {
  if (!node.isLOD) return null;
  const ud = node.userData;
  if (!ud || (ud.billboardMode ?? 0) < 2) return null;
  const lvl = Array.isArray(node.levels) ? node.levels[ud.billboardLevel ?? 1] : null;
  return lvl && lvl.object ? lvl.object : null;
}

/**
 * ?staticMatrixFreeze — queue a static node that has just been attached (and,
 * for a THREE.LOD, its non-billboard levels) for freezing (see above). No-op
 * (false) with the flag off, for a non-Object3D, or for a node already queued.
 */
export function freezeStaticNodeMatrices(node) {
  if (!node || node.isObject3D !== true || !staticMatrixFreezeEnabled()) return false;
  const ud = node.userData || (node.userData = {});
  if (ud.__matrixFrozen === true) return false;
  ud.__matrixFrozen = true;
  _queueFreeze(node);
  if (node.isLOD && Array.isArray(node.levels)) {
    const leaf = _billboardLeafOf(node);
    for (const lvl of node.levels) {
      const o = lvl && lvl.object;
      if (!o) continue;
      if (o === leaf) { _matrixFreezeStats.billboardLeavesKept += 1; continue; }
      _queueFreeze(o);
    }
  }
  return true;
}

function _queueFreeze(o) {
  // A pivot (three r184 Object3D.pivot) folds into `matrix`; statics carry none.
  if (o.pivot != null) return;
  // Three's walk clears this flag when it computes the object's world matrix
  // (skip_hidden_matrix.js re-sets it on an object it skips as hidden): the
  // signal that the walk has been through the object since it was queued.
  // Setting it changes nothing the walk does: a newly attached child is
  // recomputed on its first walk regardless (its group composes every frame
  // and forces it; under ?freezeWorldRoots the add patch sets this very flag,
  // and the child's own updateMatrix() would set it too).
  o.matrixWorldNeedsUpdate = true;
  _pendingFreeze.add(o);
  _matrixFreezeStats.queued += 1;
}

function _sameElements(a, b) {
  for (let i = 0; i < 16; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

/** Does `o`'s parent chain end at a THREE.Scene (the graph a walk visits)? A
 *  chain longer than 64 (none in the app: level → wrapper → group → worldRoot
 *  → scene) counts as detached. */
function _underScene(o) {
  let r = o;
  for (let i = 0; i < 64 && r.parent; i++) r = r.parent;
  return r.parent === null && r.isScene === true;
}

/**
 * Is `o` exactly what three's walk leaves it as, so that freezing it now
 * changes no value: walked since queued, `matrix` = compose(position,
 * quaternion, scale) (nothing moved it since), `matrixWorld` = parent ×
 * matrix — all bit for bit.
 */
function _walkedUnder(o, parent) {
  if (o.matrixWorldNeedsUpdate !== false) return false;
  _freezeProbe.compose(o.position, o.quaternion, o.scale);
  if (!_sameElements(_freezeProbe.elements, o.matrix.elements)) return false;
  _freezeProbe.multiplyMatrices(parent.matrixWorld, o.matrix);
  return _sameElements(_freezeProbe.elements, o.matrixWorld.elements);
}

/**
 * ?staticMatrixFreeze — freeze the queued objects three's walk has computed
 * since they were attached. Once per frame, before the render (statics.js
 * `cullStaticsGroup`); checks at most MATRIX_FREEZE_CHECKS_PER_TICK objects.
 * Returns the number frozen.
 */
export function tickStaticMatrixFreeze() {
  if (_pendingFreeze.size === 0) return 0;
  _matrixFreezeStats.ticks += 1;
  let checks = 0;
  let frozen = 0;
  const notYet = [];
  for (const o of _pendingFreeze) {
    if (checks >= MATRIX_FREEZE_CHECKS_PER_TICK) break;
    checks += 1;
    const p = o.parent;
    if (!p || !_underScene(p)) {
      // No walk reaches it any more: parked / evicted (or a level removed)
      // before its first walk, or an LOD level whose wrapper was. It leaves
      // the queue and stays live (the flag-off state), and a queued wrapper
      // takes its levels with it (one wrapper, one mode). The chain matters
      // for a level: its parent is the wrapper, which park / evict detach
      // (and evict disposes) without touching it, so a band hidden before its
      // check (two walks a frame under the indoor split re-mark it via
      // skip_hidden_matrix.js; or a missed budget) used to be re-checked
      // forever after its frozen wrapper was evicted, pinning the subtree.
      _pendingFreeze.delete(o);
      _matrixFreezeStats.droppedDetached += 1;
      if (o.isLOD && Array.isArray(o.levels)) {
        for (const lvl of o.levels) if (lvl && lvl.object && _pendingFreeze.delete(lvl.object)) _matrixFreezeStats.droppedDetached += 1;
      }
      continue;
    }
    if (o.matrixAutoUpdate !== true || o.matrixWorldAutoUpdate !== true) {
      // Someone else manages its matrices now; leave it alone.
      _pendingFreeze.delete(o);
      _matrixFreezeStats.droppedForeign += 1;
      continue;
    }
    if (!_walkedUnder(o, p)) { notYet.push(o); continue; }
    o.matrixAutoUpdate = false;
    o.matrixWorldAutoUpdate = false;
    _pendingFreeze.delete(o);
    frozen += 1;
  }
  // Rotate: the ones still waiting go to the back of the queue.
  for (const o of notYet) { _pendingFreeze.delete(o); _pendingFreeze.add(o); }
  _matrixFreezeStats.frozen += frozen;
  return frozen;
}
/** Test seam: forget the queue. */
export function __resetStaticMatrixFreezeForTest() {
  _pendingFreeze.clear();
  for (const k of Object.keys(_matrixFreezeStats)) _matrixFreezeStats[k] = 0;
}

/** Is this bucket on three's early-out right now (the condition three tests,
 *  minus `_visibilityChanged`)? */
function _onEarlyOut(bm) {
  return bm.perObjectFrustumCulled === false && bm.sortObjects === false;
}

/** May this bucket take the early-out? Unsorted, one non-wireframe material.
 *  Wireframe is refused because three bakes `material.wireframe` into the list
 *  (multiDrawMultiplier) and a list built by one material is reused by the
 *  other passes' materials (the shadow depth material is never wireframe). */
function _earlyOutWanted(bm) {
  if (!staticEarlyOutEnabled() || _earlyOutCtl.off) return false;
  if (bm.sortObjects !== false) return false;
  const m = bm.material;
  return !!m && !Array.isArray(m) && m.wireframe !== true;
}

/**
 * Put `bm` on or off three's early-out to match the flag, its sort mode and
 * its material. Flag off: returns false and touches NOTHING (today's buckets,
 * byte for byte). Called at bucket creation (here and buildings.js), on a sort
 * flip (`_reseatBucketSort`), by the live seam and, for a bucket this file does
 * not own, on every re-attach (`_earlyOutOnAdded`). On a transition the list
 * is forced to rebuild once (`_visibilityChanged`): a list that was culled for
 * one camera must not be served to every camera. For a chunk bucket the
 * own-property memo/sphere override follows the mode: absent on the early-out,
 * present off it. Returns whether the bucket is on the early-out.
 */
export function applyStaticEarlyOut(bm) {
  if (!bm || bm.isBatchedMesh !== true) return false;
  if (!staticEarlyOutEnabled()) return false;
  const external = !(bm.userData && bm.userData.__staticBatchCrossLb);
  // 2026-10-23 review (p2eo-1): a bucket this file does not own (buildings.js)
  // is reached by the live seam only while it sits in `buildingsGroup`; one
  // detached at the flip (landblock_lru park, a `deferAttach` prewarm) came
  // back in the other arm's mode. three's Object3D.add dispatches `added` on
  // the child, so re-apply there: a no-op compare when the mode matches.
  // addEventListener dedups by identity (one shared function, no closure).
  if (external && typeof bm.addEventListener === "function") bm.addEventListener("added", _earlyOutOnAdded);
  const want = _earlyOutWanted(bm);
  const pofc = !want;
  const flipped = bm.perObjectFrustumCulled !== pofc;
  if (flipped) {
    bm.perObjectFrustumCulled = pofc;
    bm._visibilityChanged = true;
    _memoInvalidate(bm);
    if (want) {
      _earlyOutStats.applied += 1;
      if (external) _earlyOutStats.external += 1;
    } else {
      _earlyOutStats.reverted += 1;
    }
  }
  // The override exists only where `_installMemo` ran (chunk buckets with a
  // memo/sphere/runs flag on). Before that call there is no state yet, and
  // `_installMemo` itself skips the assignment for an early-out bucket.
  //
  // 2026-10-23 review (p2eo-1): the slot follows a MODE CHANGE and is judged by
  // IDENTITY. It used to test "any own onBeforeRender", but the diag samplers
  // install OWN wrappers too (frame_split objHooks, static_atlas
  // armStatMergeSubmittedSampler): seam OFF over one left the bucket culled
  // WITHOUT the memo (an OFF arm slower than the real default), and the diag's
  // disarm then deleted its wrapper, leaving no memo for the session. Now a
  // flip onto the early-out empties the slot whatever wraps it (a wrapper can
  // only be around our override or the prototype, and both owners restore by
  // identity, so their stale rows are skipped), and a flip off it installs our
  // override over anything that is not already ours. No flip, no write: a
  // wrapper on a bucket whose mode did not change is left alone.
  const st = bm.userData && bm.userData.__memo;
  if (flipped && st && _memoOnBeforeRenderPC !== null) {
    const cur = bm.onBeforeRender;
    if (want) {
      // Only after a runtime flip (sorted -> unsorted under ?statBatchNoSort,
      // or the live seam): a bucket built on the early-out never had one.
      // `delete` can leave this one node in V8 dictionary mode — accepted for
      // an event that needs two opt-in flags (or a diag toggle) to happen.
      if (Object.prototype.hasOwnProperty.call(bm, "onBeforeRender")) delete bm.onBeforeRender;
    } else if (cur !== _memoOnBeforeRenderPC && cur !== _sphereOnBeforeRenderPC) {
      bm.onBeforeRender = statBatchMemoMode() !== "off" ? _memoOnBeforeRenderPC : _sphereOnBeforeRenderPC;
    }
  }
  return want;
}

/** `added` listener on buckets this file does not own (see applyStaticEarlyOut). */
function _earlyOutOnAdded() { applyStaticEarlyOut(this); }

/** Live A/B: re-apply every chunk bucket plus the building buckets under
 *  `scene3d.buildingsGroup`. A detached building bucket (parked, or still
 *  held for a prewarm) catches up when it is re-attached (`_earlyOutOnAdded`). */
function _reapplyEarlyOutLive(scene3d) {
  let n = 0;
  for (const bm of _eachBucket()) { applyStaticEarlyOut(bm); n += 1; }
  const kids = scene3d && scene3d.buildingsGroup && scene3d.buildingsGroup.children;
  if (kids) {
    for (const c of kids) {
      if (c && c.isBatchedMesh === true && c.userData && c.userData.__buildingBatch === true) {
        applyStaticEarlyOut(c);
        n += 1;
      }
    }
  }
  return n;
}
/** Test seam for the live toggle (same path as the window seam). */
export function __setStaticEarlyOutOffForTest(v, scene3d) {
  _earlyOutCtl.off = !!v;
  return _reapplyEarlyOutLive(scene3d);
}

if (typeof window !== "undefined") {
  try {
    window.__staticEarlyOut = {
      get enabled() { return staticEarlyOutEnabled(); },
      stats: () => ({ ..._earlyOutStats, off: _earlyOutCtl.off }),
      get off() { return _earlyOutCtl.off; },
      // Flag-on sessions only (flag off: nothing to toggle). Re-applies now.
      set off(v) {
        _earlyOutCtl.off = !!v;
        try { _reapplyEarlyOutLive(window.liveScene3d); } catch (_) { /* diag seam only */ }
      },
    };
  } catch (_) { /* diag seam only */ }
}

const STAT_CONTENT_KEY = "__statContentKey";

// Float bit-pattern view for the fingerprint (avoids float→string formatting).
const _fpF32 = new Float32Array(1);
const _fpU32 = new Uint32Array(_fpF32.buffer);

/**
 * Bounded FNV-1a over the position buffer: <= 96 strided samples plus the
 * length, so the cost is O(1) per GEOMETRY (not per placement) regardless of
 * model size. This is the belt to the identity key's braces — it is what makes
 * a partial decode (fewer/other triangles for the same modelId) key
 * differently from the complete one.
 */
function _positionFingerprint(geom) {
  const pos = geom.attributes && geom.attributes.position;
  const a = pos && pos.array;
  if (!a || a.length === 0) return 0;
  const n = a.length;
  const stride = Math.max(1, (n / 96) | 0);
  let h = 0x811c9dc5;
  for (let i = 0; i < n; i += stride) {
    _fpF32[0] = a[i];
    h ^= _fpU32[0];
    h = Math.imul(h, 0x01000193);
  }
  h ^= n;
  h = Math.imul(h, 0x01000193);
  return h >>> 0;
}

/**
 * Stamp the content key on each `meshToGeometryGroups` output group of ONE
 * model. Called from statics.js `fetchPrimaryGeometries` (the single decode
 * seam both bakers share) where `modelId` is in scope and `doubleSided` has
 * not yet been dropped — the node's `userData` carries modelId + surfaceDid
 * but NOT `doubleSided`, and statics calls `materialCache.getCached(did)`
 * without the side argument, so two same-DID groups that differ ONLY in
 * sidedness land in the SAME bucket. Keying without `doubleSided` would fuse
 * them; this is the reason the stamp is made here and not derived downstream.
 *
 * No-op when the flag is off (nothing stamped ⇒ the feed path is untouched).
 * Returns the number of groups stamped (test/diag).
 */
export function stampStaticContentKeys(modelId, groups) {
  if (!statGeomDedupEnabled() || !groups) return 0;
  let stamped = 0;
  for (const g of groups) {
    const geom = g && g.geometry;
    if (!geom) continue;
    try {
      const pos = geom.attributes && geom.attributes.position;
      if (!pos) continue;
      const ud = geom.userData || (geom.userData = {});
      if (typeof ud[STAT_CONTENT_KEY] === "string") { stamped += 1; continue; }
      ud[STAT_CONTENT_KEY] =
        `${(modelId >>> 0).toString(16)}|${(g.surfaceDid >>> 0).toString(16)}` +
        `|${g.doubleSided ? 1 : 0}|${pos.count}|${geom.index ? geom.index.count : 0}` +
        `|${_positionFingerprint(geom).toString(16)}`;
      stamped += 1;
      _dedupStats.keyed += 1;
    } catch (_) { /* fail-soft: an unstamped geometry just takes the legacy path */ }
  }
  return stamped;
}

/** Read the stamp off a mesh's geometry; null ⇒ legacy per-feed identity. */
function _contentKeyOf(geom) {
  try {
    const k = geom && geom.userData && geom.userData[STAT_CONTENT_KEY];
    return typeof k === "string" ? k : null;
  } catch (_) { return null; }
}

/**
 * Is `gid` still a live geometry slot in this bucket? (stale-entry guard)
 *
 * ⚠ READS A THREE INTERNAL (`_geometryInfo`). If a three upgrade renames or
 * reshapes it this returns false for every live id, the caller treats every
 * dedup hit as stale, and `?statGeomDedup` silently becomes a no-op that copies
 * each geometry in again — the exact duplication the flag exists to remove,
 * while still reporting `enabled: true`. So the SHAPE probe is separated from
 * the answer and announced once: a degraded feature must say so.
 */
function _gidLive(bm, gid) {
  const info = bm._geometryInfo;
  if (!Array.isArray(info)) {
    _stats.gidProbeFailures += 1;
    _warnOnce(
      "statGeomDedup",
      "[static_batch_x] BatchedMesh._geometryInfo is not an array — this three " +
      "build does not expose the internal ?statGeomDedup relies on. Dedup is " +
      "INERT (geometry will be copied per landblock as if the flag were off).",
    );
    return false;
  }
  return !!info[gid] && info[gid].active !== false;
}

const _warned = new Set();
function _warnOnce(key, msg) {
  if (_warned.has(key)) return;
  _warned.add(key);
  // eslint-disable-next-line no-console
  console.warn(msg);
}

// ---------------------------------------------------------------------------
// ?statBatchValueKey — bucket by material VALUE, not material OBJECT (2026-08-06)
//
// ⚠ THIS IS NOT A PERF WIN. Measure it before you believe otherwise — the
// number that commissioned this change was wrong and the correction is the most
// useful thing in this comment.
//
// The premise was: the draw half of per-bucket cost is almost entirely FIXED
// (`docs/2026-08-06-frame-cost-structure-measured.md` §5a, regressed over 197
// live buckets: **37.6 µs/bucket, 0.038 µs/instance, r² = 0.014** — a draw costs
// the same whether its multidraw carries 5 or 500 instances), and the Nanto
// census showed the bucket count inflated by duplication (**396 buckets · 26,586
// instances · 95 distinct material OBJECTS · 76 distinct material VALUES · 7
// distinct render STATES**), so value-keying looked worth ~35 buckets ≈ 1.3 ms.
//
// **Bucket count and DRAWN bucket count are decoupled** — most buckets are
// frustum-culled and never submitted, which the whole-population census does not
// see. Two 1070 measurements (Nanto, 2026-08-06) settled it:
//   * A region-width sweep — the same mechanism making fewer, bigger buckets:
//     `regionDiv` 3 → 376 buckets / 452.2 draws / p50 23.4 ms; 6 → 245 / 438.3 /
//     23.4; 12 → 142 / 437.9 / **24.5**. Removing 131 buckets bought 14 draws
//     and 0.00 ms; removing 234 made the frame 1.1 ms WORSE.
//   * The ceiling recomputed over DRAWN buckets: 376 all / **129 drawn**; keyed
//     by (region, material VALUE) → **123**; keyed by (region, render STATE) →
//     **37**.
// So this flag removes ~6 drawn buckets ≈ **0.24 ms**, at or below this
// workload's noise floor. It ships because it removes genuine duplicate state
// (the consuming end of the duplication commit a02686b7 fixed at the minting
// end) and because the counter below finally answers whether the drawn set is
// fragmented by materials at all — it is NOT: 123 vs 37 says the fragmentation
// is TEXTURE identity, and the remaining value is on the array-texture axis.
// Do not quote a frame number for this flag.
//
// WHY THE KEY IS ENUMERATED, NOT ALLOW-LISTED. A `BatchedMesh` applies ONE
// material to EVERY instance, so a merge is only legal when the surviving
// material renders every member identically — the key has to be a SUPERSET of
// everything the GPU can distinguish, and an allow-list cannot be proven to be
// one (it can only be proven wrong, once, visually, on the 1070). The
// prototype key that produced the −35 figure in §5 was
// `type|map.uuid|transparent|alphaTest|depthWrite|blending|side|vertexColors|
// normalMap?|emissiveMap?|defines`. Checked against three r184 that list is NOT
// sufficient, in two separate ways:
//   * `WebGLState.setMaterial` (three.module.js :10383-10419) additionally binds
//     `blendSrc/Dst/Equation`, `blendSrcAlpha/DstAlpha/EquationAlpha`,
//     `blendColor/blendAlpha`, `premultipliedAlpha`, `depthFunc`, `depthTest`,
//     `colorWrite`, the seven `stencil*` fields, `polygonOffset{,Factor,Units}`
//     and `alphaToCoverage`. None were in the prototype key.
//   * `refreshMaterialUniforms` binds the per-material VALUES — `color`,
//     `opacity`, `emissive`, `emissiveIntensity`, `roughness`, `metalness`,
//     `normalScale`, `aoMapIntensity`, `envMapIntensity`, `bumpScale`, … — and
//     `getParameters` (:7431) keys the program on ~40 more. Two surfaces with
//     the same texture but a different `diffuse` tint (`_materialFromFlags`
//     writes `opts.color` for the 241 retail surfaces with d≠1) are equal under
//     the prototype key and render differently.
// So this key walks EVERY own enumerable property of the material object. That
// is sufficient by construction: three reads material state off the material,
// and a property three added in an upgrade lands in the key without anyone
// remembering to add it. Anything it cannot encode (an array, an unknown class
// instance, an unknown own function) returns null = UNMERGEABLE — the material
// keeps its own bucket, exactly as today.
//
// THREE THINGS THE PROPERTY WALK CANNOT SEE, and how each is covered:
//   1. **Our onBeforeCompile patch sets.** Every patch is a closure, so
//      identity comparison would refuse every merge. The tree already has the
//      right discriminator: `customProgramCacheKey()` — `_patchSetCacheKey`
//      (materials.js) exists precisely because "two materials that differ ONLY
//      in their patch composition collapse onto one program and render each
//      other's shader". Its string is appended to the key, which is the same
//      question three itself asks. This is what keeps a `floorBias` /
//      `staticBias` / `cellBaked` / VFX-variant CLONE out of its own base's
//      bucket: those clones share the base's `map` and differ ONLY in a patch
//      flag, so the prototype key would have FUSED them — merging a
//      depth-biased floor into an unbiased bucket is the z-fighting that
//      `applyFloorDepthBias` exists to prevent.
//
//      WHICH IS WHY THE REALIZED MERGE COUNT MAY BE ~0, AND WHY THAT IS THE
//      ANSWER RATHER THAN A DISAPPOINTMENT. Texture identity has to stay in the
//      key, and `MaterialCache` mints exactly one `DataTexture` per surface DID
//      through one write path (`_installCacheEntry`; a re-install after a
//      `?matBudgetMB` eviction re-decodes a FRESH texture object). So two
//      material objects can only share a `map` when they are the same DID and
//      the same install generation — i.e. a base and one of its derived clones,
//      which exist precisely BECAUSE they must render differently and are
//      refused above. A sound key therefore cannot merge across surfaces at all;
//      the buckets the prototype key collapsed were mostly clones being wrongly
//      fused. That is the real reading of the drawn-bucket ceiling (129 → 123 by
//      value vs 129 → 37 by render state): the drawn set is fragmented by
//      TEXTURE, not by material duplication, and only shared array textures can
//      touch it. `getStatBatchXStats().valueKey.merges` is the live check.
//   2. **Per-material resources bound by a patch's uniforms** (the POM height
//      plane, the detail tile) and the `_heightTexByMaterial` side channel —
//      none of them are material properties. They are all derived from ONE
//      surface DID, and `userData` (which carries `surfaceDid`, stamped in
//      `_installCacheEntry`) is appended to the key, so two materials only ever
//      merge when they name the same surface. That also makes the key immune to
//      any future userData-driven behaviour we forget about here.
//   3. **Identity/bookkeeping fields** — `uuid`, `name`, `version` (a compile
//      counter bumped by `needsUpdate`) and `_listeners` (the renderer's own
//      dispose hook, attached at first render) must be skipped or nothing would
//      ever compare equal. `id` is a non-enumerable defineProperty in r184 and
//      never reaches the walk.
//
// OWNERSHIP / DISPOSAL. The bucket still belongs to the FIRST material object
// that created it (`userData.material`; `bm.material` is that member's batched
// variant under ?batchMatVariant) — merging never re-points either, so the
// bucket's lifetime contract is byte-identical to the object-keyed one: a
// `__cacheOwned` cache material that no consumer disposes (landblock_lru skips
// `__cacheOwned`, `_reapBucketIfEmpty` explicitly never disposes it, and the
// `?matBudgetMB` LRU only disposes entries that were never handed out —
// a bucket material was handed out by definition — while handed-out evictions
// go to a WeakRef graveyard with no default caller). What merging DOES add is a
// strong reference to every joined material on `userData.mergedMaterials`, so a
// member material can never be finalised while the bucket rendering in its
// place is alive. That retention is free in bytes: map identity is IN the key,
// so a merged member shares the bucket material's textures — the retained
// object is a Material shell, not pixels.
//
// LATE MUTATION (the one way this can go wrong, and it is guarded twice).
// Materials in this tree are not strictly immutable: `tickAnimatedSurfaces`
// re-points a base material's `.map` every 250 ms, the BC7 upgrade re-points
// `map`/`emissiveMap` and DISPOSES the old texture, and `_reseatSurfaceState`
// rewrites a derived clone's render state when a real surface lands after a
// spawn-race fallback. A merge decided on stale equality would then render one
// member with another's state. Guard 1: a value-map HIT re-derives the resident
// bucket material's key before merging, so a bucket whose material has since
// mutated is re-keyed instead of joined. Guard 2: the ~10 Hz optimize tick
// re-derives keys for buckets that actually hold a merge (only those — an
// unmerged bucket cannot diverge from itself) and ORPHANS any bucket whose
// members stopped agreeing: it is removed from both lookup maps but keeps
// rendering and keeps draining, so the next feed builds a fresh bucket and the
// stale one reaps itself when its last LB evicts. Divergence is counted
// (`valueKey.diverged`), never silent.
//
// DEFAULT-ON with `?statBatchValueKey=off`. Off = byte-identical to the
// pre-2026-08-06 path: no key is ever built and `region.get(mat)` is the only
// lookup.
let _valueKeyFlag;
/** `?statBatchValueKey=off` escapes value-keyed bucket merging (restores pure
 *  material-OBJECT keying). DEFAULT-ON. */
export function statBatchValueKeyEnabled() {
  if (_valueKeyFlag !== undefined) return _valueKeyFlag;
  let on = true; // DEFAULT-ON; ?statBatchValueKey=off escapes
  try {
    if (typeof globalThis !== "undefined" && globalThis.location?.search) {
      const v = (new URLSearchParams(globalThis.location.search).get("statBatchValueKey") || "").toLowerCase();
      if (v) on = !(v === "off" || v === "0" || v === "false" || v === "no");
    }
  } catch (_) { on = true; }
  _valueKeyFlag = on;
  return on;
}
/** Test seam. */
export function __setStatBatchValueKeyForTest(v) { _valueKeyFlag = v; }

// Own enumerable properties that are IDENTITY or BOOKKEEPING, never render
// state. `userData` is handled separately (appended whole); `id` is
// non-enumerable in r184 and is listed only so a future three cannot surprise us.
const _VALUE_KEY_SKIP = new Set(["uuid", "id", "name", "version", "userData", "_listeners"]);
// Renderer BOOKKEEPING stamped onto whatever object is drawn — draw_sort_program.js
// (`__dspTok/__dspFrame/__dspKey`, `__dspFrame` moves every frame) and
// async_link_guard.js (`__hbLinkOk*`, `__hbLinkOkOwner` an object reference).
// These are per-object caches, not render state: batched_material_variant.js
// does not mirror them (`_skipKey`) and a variant renders exactly as its member.
// Keyed, they would make every drawn material unmergeable or unstable, and
// GUARD 2 would orphan a healthy merge within one tick.
function _valueKeySkips(k) {
  return _VALUE_KEY_SKIP.has(k) ||
    (k.charCodeAt(0) === 95 && k.charCodeAt(1) === 95 && (k.startsWith("__hb") || k.startsWith("__dsp")));
}
// Own FUNCTION properties whose effect is fully captured by the
// `customProgramCacheKey()` string appended below. Any OTHER own function on a
// material is something this module does not understand — the material is
// declared unmergeable rather than guessed at.
const _VALUE_KEY_FN_OK = new Set(["onBeforeCompile", "customProgramCacheKey"]);

/**
 * Stable encoding of a plain-data value (userData, `defines`). Returns null —
 * and null ONLY — when the value contains something this module cannot compare
 * (a function, a class instance, a cycle beyond the depth cap). A JS `null`
 * VALUE encodes as "~", so null-the-failure and null-the-value never collide.
 */
function _stablePlain(v, depth) {
  if (depth > 6) return null;
  if (v === null) return "~";
  const t = typeof v;
  if (t === "undefined") return "u";
  if (t === "boolean") return v ? "T" : "F";
  if (t === "number") return Number.isFinite(v) ? String(v) : `#${String(v)}`;
  if (t === "string") return JSON.stringify(v);
  if (t !== "object") return null; // function / symbol / bigint
  if (Array.isArray(v)) {
    const parts = [];
    for (const e of v) {
      const enc = _stablePlain(e, depth + 1);
      if (enc === null) return null;
      parts.push(enc);
    }
    return `[${parts.join(",")}]`;
  }
  if (Object.getPrototypeOf(v) !== Object.prototype) return null; // class instance
  const keys = Object.keys(v).sort();
  const parts = [];
  for (const k of keys) {
    const enc = _stablePlain(v[k], depth + 1);
    if (enc === null) return null;
    parts.push(`${JSON.stringify(k)}:${enc}`);
  }
  return `{${parts.join(",")}}`;
}

/**
 * Encode ONE own material property. Null = unmergeable (see `_stablePlain` for
 * why that cannot be confused with a null value).
 *
 * TEXTURES BY OBJECT IDENTITY. This is deliberate and is NOT the same change as
 * merging across textures (that needs shared array textures — the −78% lever in
 * §5, and someone else's piece of work). Identity is also strictly stronger
 * than comparing sampler settings: two materials holding the SAME texture object
 * cannot disagree about wrap/filter/anisotropy/colorSpace/uv-transform, now or
 * after a later mutation of that texture.
 */
function _encodeMatProp(v) {
  if (v === null || v === undefined) return v === null ? "~" : "u";
  const t = typeof v;
  if (t === "boolean") return v ? "T" : "F";
  if (t === "number") return Number.isFinite(v) ? String(v) : `#${String(v)}`;
  if (t === "string") return JSON.stringify(v);
  if (t !== "object") return null;
  if (v.isTexture === true) return `X${v.uuid}`;
  if (v.isColor === true) return `C${v.getHex()}`;
  if (v.isVector2 === true) return `V${v.x},${v.y}`;
  if (v.isVector3 === true) return `V${v.x},${v.y},${v.z}`;
  if (v.isVector4 === true) return `V${v.x},${v.y},${v.z},${v.w}`;
  if (v.isQuaternion === true) return `Q${v.x},${v.y},${v.z},${v.w}`;
  if (v.isEuler === true) return `E${v.x},${v.y},${v.z},${v.order}`;
  if (v.isMatrix3 === true || v.isMatrix4 === true) return `M${v.elements.join(",")}`;
  return _stablePlain(v, 0); // `defines` and friends; class instances → null
}

/**
 * The bucket-merge key for a material, or null when the material cannot be
 * proven equal to another by value (⇒ it keeps its own bucket, today's
 * behaviour). Cheap enough to build on demand: called once per (material,
 * region) group per LB feed — tens of times per bake, never per instance and
 * never per frame — so it is deliberately NOT memoised on the material, which
 * would go stale exactly on the late-mutation paths the guards above exist for.
 */
function _materialValueKey(mat) {
  if (!mat || typeof mat !== "object" || typeof mat.type !== "string") return null;
  let parts;
  try {
    const keys = Object.keys(mat).sort();
    parts = [];
    for (const k of keys) {
      if (_valueKeySkips(k)) continue;
      const v = mat[k];
      if (typeof v === "function") {
        // Captured by customProgramCacheKey() below; anything else = unknown.
        if (!_VALUE_KEY_FN_OK.has(k)) return null;
        continue;
      }
      const enc = _encodeMatProp(v);
      if (enc === null) return null;
      parts.push(k, enc);
    }
    let cpk = "";
    if (typeof mat.customProgramCacheKey === "function") {
      cpk = mat.customProgramCacheKey();
      if (typeof cpk !== "string") return null;
    }
    const ud = _stablePlain(mat.userData === undefined ? null : mat.userData, 0);
    if (ud === null) return null;
    return `${mat.type}${parts.join("")}cpk=${cpk}ud=${ud}`;
  } catch (_) {
    return null; // a throwing getter / cache-key hook ⇒ unmergeable, never a merge
  }
}
/** Test seam — the key is internal, but its sufficiency is the whole claim. */
export function __materialValueKeyForTest(mat) { return _materialValueKey(mat); }

const _INIT_VERTS = 1 << 14;      // 16,384 — ceiling for a NEW bucket's first allocation
const _MIN_INIT_VERTS = 128;
const _MIN_INIT_INST = 64;

// First allocation for a NEW bucket, sized from the group that creates it.
// Every bucket used to start at the 16,384-vert ceiling (+ 32,768 indices,
// ~0.5 MB) whatever it held: the 1070 census (PERF-LOG 2026-10-06 session 3)
// found 348 Holtburg buckets holding 3-14 instances each — 182 MB of mostly
// empty buffers, each uploaded WHOLE on its first draw (31.5 MB of first-sight
// uploads in one street sweep). With geometry sharing, neighbouring blocks
// usually reuse these vertices. Round the first group's unique geometry up
// once, then grow for new geometry as it arrives. See the scenery replay in
// docs/2026-12-13-field-notes.md.
function _initialBucketVerts(group) {
  let verts = 0;
  let indices = 0;
  const seen = new Set();
  for (const m of group) {
    const g = m && m.geometry;
    if (!g || seen.has(g)) continue;
    seen.add(g);
    verts += g.attributes?.position?.count || 0;
    indices += g.index ? g.index.count : g.attributes?.position?.count || 0;
  }
  // Buckets keep indices at 2x verts (see `_addGeometryGrow`).
  const need = Math.max(verts, Math.ceil(indices / 2));
  let size = _MIN_INIT_VERTS;
  while (size < need && size < _INIT_VERTS) size *= 2;
  return size;
}

// Neighbours add placements even when they reuse geometry. Leave room for
// four similar groups, capping speculative space at 256. Always fit the
// first group so a dense feed needn't replace the textures immediately.
function _initialBucketInstances(count) {
  const need = Math.max(count, Math.min(256, count * 4));
  let size = _MIN_INIT_INST;
  while (size < need) size *= 2;
  return size;
}
const _OPTIMIZE_FRAC = 0.30;      // compact a bucket once >30% of its used extent is dead
const _GROW_TRIES = 8;            // doubling attempts before a node falls through

// Lazy module state — only ever touched under ?statBatchCrossLb=on.
const _buckets = new Map();       // regionKey -> Map<material object, bucket { bm }>
// ?statBatchValueKey: regionKey -> Map<value key, bucket>. A SECOND index over
// the same buckets, never a second population — every entry here also has at
// least one `_buckets` entry, and `_reapBucketIfEmpty` clears both.
const _valueBuckets = new Map();
// ?statBatchValueKey: buckets dropped from both indexes by `_orphanBucket` but
// still resident in `staticsGroup` until their last LB evicts. Bounded by the
// divergence count (idles empty) and drained by `_reapBucketIfEmpty`.
const _orphanedBuckets = new Set();
const _lbMembership = new Map();  // lbKey -> Array<{ bm, gid }>
const _dirtyBuckets = new Set();  // buckets with freed geometry awaiting optimize()
let _bucketSeq = 0;

function _lbKeyOfId(id) {
  return (((id >>> 0) & 0xffff0000) >>> 0);
}

/**
 * Every live bucket, exactly once.
 *
 * ⚠ NOT `for (const region of _buckets.values()) for (const b of region.values())`.
 * Under ?statBatchValueKey a region map holds ONE ENTRY PER MATERIAL OBJECT, and
 * a merged bucket is reachable from several of them — that naive walk visits it
 * once per member and double-counts everything downstream (bucket census,
 * instance totals, the divergence check). `userData.material` is the object that
 * CREATED the bucket, so `region.get(mat) === that entry` picks the canonical
 * visit and is exact whether or not anything merged.
 */
function* _eachBucket() {
  for (const region of _buckets.values()) {
    for (const [mat, b] of region) {
      if (b.bm.userData.material !== mat) continue; // a merged alias — already visited
      yield b.bm;
    }
  }
  // Orphans (see `_orphanBucket`) are out of the lookup maps but still in the
  // scene and still drawing until their last LB evicts. A census that skipped
  // them would under-report live draws, which is exactly the kind of "0 means
  // not measured" trap `deadBatch.armed` exists to avoid.
  for (const bm of _orphanedBuckets) yield bm;
}

// Keep the instance texture in metres around a fixed region centre. Three
// combines the camera and the regional translation in double precision. The
// vertex shader then adds a small local offset, even near the map edges.
const REGION_WIDTH_LB = 8;
const FALLBACK_WIDTH_LB = 3;
const _regionLocal = new THREE.Matrix4();
const _localFloat = new Float32Array(1);
const _localBits = new Uint32Array(_localFloat.buffer);

// Wind and landblock fade reconstruct world XY on the GPU. Rounding both
// the local offset and the sum can put a coordinate on the wrong side of
// a float32 midpoint. In that case take one representable step toward the
// original offset. Keep it only if it recovers the original world float.
function _regionOffset(world, origin) {
  const offset = world - origin;
  const nearest = Math.fround(offset);
  const target = Math.fround(world);
  if (Math.fround(origin + nearest) === target || !Number.isFinite(nearest)) return nearest;
  _localFloat[0] = nearest;
  _localBits[0] += (offset > nearest) === (nearest > 0) ? 1 : -1;
  return Math.fround(origin + _localFloat[0]) === target ? _localFloat[0] : nearest;
}

function _regionOfId(id, span) {
  const rx = ((id >>> 24) / span) | 0;
  const ry = (((id >>> 16) & 0xff) / span) | 0;
  const width = span * 192;
  // On each axis leave the first region at zero. Moving its origin inland
  // would discard precision for geometry close to the map boundary.
  return {
    regionKey: span === FALLBACK_WIDTH_LB ? `${rx}x${ry}` : `${rx}x${ry}w${span}`,
    originX: rx ? (rx + 0.5) * width : 0,
    originY: ry ? (ry + 0.5) * width : 0,
  };
}

// The atlas cannot replay wind on a lone surface. Only reuse a bucket
// already drawing this material, without extending the value-merge rules.
// A failed geometry insertion still goes back to the regular singleton path.
function _windBucket(node, regionKey) {
  const mat = node.material;
  const key = mat.userData?.__vfxSetKey;
  if (typeof key !== "string" || !key.includes("deformation.windSwayGpu") ||
      mat.transparent || mat.depthWrite === false || mat.depthTest === false || mat.isShaderMaterial ||
      node.visible === false || node.frustumCulled === false || node.isBatchedMesh ||
      node.isSkinnedMesh || node.morphTargetInfluences ||
      node.customDepthMaterial || node.customDistanceMaterial || node.children?.length) return null;
  // A shared draw would lose callbacks and draw a partial surface in full.
  const hooks = THREE.Object3D.prototype;
  if (node.onBeforeRender !== hooks.onBeforeRender || node.onAfterRender !== hooks.onAfterRender ||
      node.onBeforeShadow !== hooks.onBeforeShadow || node.onAfterShadow !== hooks.onAfterShadow) return null;
  const range = node.geometry.drawRange;
  if (range && (range.start !== 0 || range.count !== Infinity)) return null;
  const bucket = _buckets.get(regionKey)?.get(mat);
  const bm = bucket?.bm;
  if (!bm || bm.userData.material !== mat || bm.userData.__statArrayMerged ||
      bm.castShadow !== !!node.castShadow || bm.receiveShadow !== !!node.receiveShadow ||
      bm.renderOrder !== node.renderOrder || bm.layers?.mask !== node.layers?.mask) return null;
  return bucket;
}

/**
 * `poolRef` (?statArrayMerge, else null) makes this a MERGED bucket: `mat` is
 * then the pool's ONE shared sampler2DArray material rather than a member's
 * material, and the region map keys on it exactly as it keys on any other
 * material object — two pools are two materials, and a pool material can never
 * collide with a member material. That is why merging needs no second bucket
 * map and no change to `_reapBucketIfEmpty`'s `ud.material` back-reference.
 *
 * Sharing ONE material across every region bucket of a class is better than
 * free: three sorts the opaque pass by `material.id`, so a class's region
 * buckets sort adjacent — and the frame-cost census measured 71% of draws
 * changing material against 79 distinct programs.
 */
function _getOrCreateBucket(mat, scene3d, group, { regionKey, originX, originY }, poolRef) {
  let region = _buckets.get(regionKey);
  if (!region) { region = new Map(); _buckets.set(regionKey, region); }
  let b = region.get(mat);
  if (b) return b;
  // ?statBatchValueKey — this material OBJECT is new to the region, but an
  // equal-by-VALUE one may already own a bucket here. See the block comment
  // above `statBatchValueKeyEnabled` for why the key is what it is.
  let vkey = null;
  let vmap = null;
  // Not for ?statArrayMerge pools: their material is already one shared pool
  // material per class, and value-merging two pools was never reasoned about.
  if (!poolRef && statBatchValueKeyEnabled()) {
    vkey = _materialValueKey(mat);
    if (vkey === null) {
      _stats.valueUnmergeable += 1;
    } else {
      _stats.valueKeyed += 1;
      vmap = _valueBuckets.get(regionKey);
      if (!vmap) { vmap = new Map(); _valueBuckets.set(regionKey, vmap); }
      const hit = vmap.get(vkey);
      if (hit) {
        // GUARD 1 (late mutation): the resident bucket's material may have been
        // re-pointed since it was indexed (animated-surface frame swap, BC7
        // upgrade, `_reseatSurfaceState`). Re-derive its key before trusting the
        // index — a stale entry is RE-KEYED, and this material falls through to
        // a bucket of its own rather than joining a bucket that no longer
        // renders what it advertises.
        // Keyed off the MEMBER (`userData.material`): `bm.material` is its
        // batched variant (batched_material_variant.js), a clone synced once a
        // frame that mirrors most but not all own keys.
        const live = _materialValueKey(hit.bm.userData.material);
        if (live === vkey) {
          // The bucket's shadow flags are NOT re-derived for the joiner, exactly
          // as they are not re-derived for a second LB feeding the same material
          // object today. `castShadow` comes from `materialCanCastShadow`, a pure
          // function of `userData.surfaceTypeFlags` — which is in the key, so a
          // merged member always answers it the same way. The bucket keeps
          // the preset's receiveShadow flag. The player's distance gate in
          // loop.js applies only to individual placements.
          region.set(mat, hit);                   // object fast path for later feeds
          hit.bm.userData.mergedMaterials.add(mat); // strong ref — see OWNERSHIP above
          _stats.valueMerges += 1;
          return hit;
        }
        vmap.delete(vkey);
        _stats.valueRekeyed += 1;
        if (live !== null) {
          hit.bm.userData.valueKey = live;
          vmap.set(live, hit);
        } else {
          hit.bm.userData.valueKey = null;
        }
      }
    }
  }
  // Only scan for unique geometry after both bucket lookups miss.
  const templateNode = group[0];
  const initVerts = _initialBucketVerts(group);
  const initInst = _initialBucketInstances(group.length);
  // The bucket draws through a variant of `mat` (batched_material_variant.js):
  // reads fall through to `mat`, but three caches the batched program apart so
  // plain-Mesh draws of `mat` stop flipping its program every frame. The
  // region map and `ud.material` stay keyed by the MEMBER `mat`.
  const bm = new THREE.BatchedMesh(initInst, initVerts, initVerts * 2,
    typeof batchedMaterialFor === "function" ? batchedMaterialFor(mat) : mat);
  bm.position.set(originX, originY, 0);
  bm.updateMatrix();
  globalThis.__hbRustWorld?.track(bm, "chunk"); // ?rustWorld shadow (scene3d/rust/world.js); off ⇒ nothing evaluated
  // Held until `_reapBucketIfEmpty`: the last release takes the variant out of
  // the per-frame sync set (and stops it pinning `mat`).
  if (typeof holdBatchedMaterial === "function") holdBatchedMaterial(bm);
  // ?batchedRuns: the bucket's materials use three's batching chunks, and a
  // feed adds every placement of a model under one geometry id, so its ranges
  // repeat — draw them as per-geometry instanced runs when unsorted.
  if (typeof markBatchedRuns === "function") markBatchedRuns(bm);
  // OPAQUE: skip the per-frame instance depth sort (CPU win; statAtlas
  // precedent). Transparent buckets keep the sort for blend order — unless
  // `?statBatchNoSort=on` proves this material's blend is order-independent
  // (see `_shouldSortBucket`). Flag off ⇒ exactly `!!mat.transparent`.
  bm.sortObjects = _shouldSortBucket(mat);
  bm.perObjectFrustumCulled = true; // per-instance sphere cull trims the multidraw
  bm.frustumCulled = true;          // the chunk is spatially bounded — cull the whole
                                    // node by its lazy boundingSphere (v2 core win)
  // Uniform per-surface shadow flags — the per-LB batch already flattens these
  // per (LB, surface); this widens the same documented trade to per-surface.
  bm.castShadow = !!templateNode.castShadow;
  bm.receiveShadow = !!templateNode.receiveShadow;
  const surf = (templateNode.userData?.surfaceDid >>> 0) || 0;
  // NO userData.landblockId (the LRU statics scan must skip this ring-spanning
  // node) and NO __staticBatch (that marks the per-LB batches).
  bm.userData = {
    __staticBatchCrossLb: true,
    // ?statArrayMerge: this bucket's members are MANY surfaces sharing one array
    // texture, so `surfaceDid` below names only the template's — it is kept for
    // the name/census shape and must not be read as "the bucket's surface".
    __statArrayMerged: !!poolRef,
    surfaceDid: surf,
    maxVerts: initVerts,
    maxInst: initInst,
    usedVerts: 0,        // used extent ever appended (delete does NOT compact;
                         //   only drops on optimize())
    deadVerts: 0,        // vertices in deleted geometries awaiting optimize()
    gidVerts: new Map(), // gid -> vertexCount (dead-space accounting on delete)
    instances: 0,        // live instance count (diag/census)
    // ?statGeomDedup only: contentKey -> { gid, refs:Set<lbKey> }. Created
    // lazily on first keyed feed and scoped to THIS bucket object, so it dies
    // with the BatchedMesh and can never key one bucket's ids into another.
    dedupGids: null,
    // ?statArrayMerge only. `pool` is the GLOBAL layer pool this bucket indexes
    // into (released back in `_reapBucketIfEmpty`); `mergedMats` is the set of
    // distinct SOURCE material objects that collapsed into it, i.e. the number
    // of buckets this one replaced — the live half of the 127 -> 54 headline.
    pool: poolRef ? poolRef.pool : null,
    mergedMats: poolRef ? new Set() : null,
  };
  bm.name = poolRef
    ? `static-batch-xa-r${regionKey}-p${String(poolRef.pool?.key ?? "").replace(/[^0-9a-zA-Z]+/g, "_").slice(0, 40)}-m${_bucketSeq++}`
    : `static-batch-c-r${regionKey}-s${surf.toString(16).padStart(8, "0")}-m${_bucketSeq++}`;
  // Back-references so an emptied bucket can find and remove itself (see
  // _reapBucketIfEmpty). Kept on userData rather than in a side map so they
  // cannot outlive the BatchedMesh.
  bm.userData.regionKey = regionKey;
  bm.userData.material = mat;
  // ?statBatchValueKey bookkeeping. `valueKey` is this bucket's entry in the
  // value index (null ⇒ unmergeable, never indexed). `mergedMaterials` holds a
  // STRONG reference to every material object that resolves to this bucket —
  // the creating one plus any that joined by value — and is what
  // `_reapBucketIfEmpty` walks so a reaped bucket cannot be handed back out
  // through a stale object-key entry.
  bm.userData.valueKey = vkey;
  bm.userData.mergedMaterials = new Set([mat]);
  b = { bm };
  region.set(mat, b);
  if (vkey !== null && vmap) vmap.set(vkey, b);
  _stats.bucketsCreated += 1;
  if (poolRef) {
    _mergeStats.mergedBuckets += 1;
    // Register with the GLOBAL pool so it can tell when its last region bucket
    // has gone and its arrays + program are dead weight.
    try { _arrayMerge?.attachBucket(poolRef.pool, bm); } catch (_) { /* fail-soft */ }
  }
  // ?skipDeadBatch — derive visibility from the material now that castShadow is
  // set. Re-derived on the optimize tick below; see `_markDeadBatch`.
  _markDeadBatch(bm);
  // ?staticEarlyOut (default ON since 2026-10-23; =off makes this a no-op) — an unsorted bucket drops the
  // per-instance cull and rides three's early-out. BEFORE `_installMemo`, which
  // reads the result and installs no override on an early-out bucket.
  applyStaticEarlyOut(bm);
  // ?statBatchMemo — install the per-bucket multidraw memo (no-op when off).
  _installMemo(bm);
  try { scene3d?.staticsGroup?.add(bm); } catch (_) { /* fail-soft */ }
  // The bucket keeps this regional translation for its entire lifetime.
  if (bm.parent) freezeStaticNodeMatrices(bm);
  return b;
}

/** Remove this bucket's entry from the region's value index (no-op when the
 *  entry has already been re-pointed at another bucket). */
function _unindexValueKey(bm) {
  const ud = bm.userData;
  if (!ud || ud.valueKey === null || ud.valueKey === undefined) return;
  const vmap = _valueBuckets.get(ud.regionKey);
  if (!vmap) return;
  if (vmap.get(ud.valueKey)?.bm === bm) vmap.delete(ud.valueKey);
  if (vmap.size === 0) _valueBuckets.delete(ud.regionKey);
  ud.valueKey = null;
}

/**
 * GUARD 2 — a merged bucket whose members stopped agreeing.
 *
 * Repair is deliberately NOT "re-point `bm.material`" (that would change what
 * every OTHER member renders, trading one wrong group for another) and not a
 * geometry re-shuffle (buckets carry no per-material membership, only per-LB).
 * It is an ORPHAN: drop the bucket out of both lookup maps while leaving it in
 * the scene. It keeps rendering and keeps draining through the normal per-LB
 * eviction path, the next feed of any of those materials builds a fresh bucket
 * against the current values, and `_reapBucketIfEmpty` collects the orphan when
 * its last LB leaves. Monotone, allocation-free, and self-healing on
 * re-approach — the cost of the stale frames is bounded by one LB re-feed.
 */
function _orphanBucket(bm) {
  const ud = bm.userData;
  const region = _buckets.get(ud.regionKey);
  if (region) {
    for (const m of (ud.mergedMaterials || [ud.material])) {
      if (region.get(m)?.bm === bm) region.delete(m);
    }
    if (region.size === 0) _buckets.delete(ud.regionKey);
  }
  _unindexValueKey(bm);
  ud.__mergeOrphaned = true;
  _orphanedBuckets.add(bm);
}

/**
 * Drop a bucket that no longer holds any geometry.
 *
 * WHY THIS EXISTS (2026-08-03). Buckets are keyed by (region, material)
 * and were deliberately PERSISTENT — but nothing ever removed one, so a bucket
 * survived in `staticsGroup` with its full GPU allocation for the whole session
 * even after every landblock in its region had been evicted. Each bucket costs
 * its vertex + index allocation (then a flat `_INIT_VERTS`, ~0.65 MB before any
 * growth; sized from the first feed since 2026-10-07) and its own
 * matrix/indirect textures, and the
 * region key space is 86x86 — so a cross-Dereth roam ratcheted VRAM and
 * `staticsGroup.children` monotonically with regions VISITED rather than
 * regions RESIDENT. `?statBatchChunk` is default-ON, so this was the shipped
 * path.
 *
 * `gidVerts.size === 0` is the exact emptiness signal: entries are added by
 * `_addGeometryGrow` and removed when `deleteGeometry` actually runs (per
 * record on the legacy path, at last reference on the dedup path).
 *
 * The material is SHARED cross-LB (MaterialCache) and is never disposed here —
 * only the bucket's own geometry buffers and BatchedMesh-internal textures, and
 * the bucket's hold on its batched variant (the last hold disposes the variant
 * alone; see batched_material_variant.js HOLDERS).
 */
function _reapBucketIfEmpty(bm) {
  const ud = bm.userData;
  if (!ud || ud.gidVerts.size > 0) return false;
  // EVERY object key that resolves here must go, not just the creating
  // material: under ?statBatchValueKey a bucket can be reachable from several
  // material objects, and a survivor would hand a disposed BatchedMesh back to
  // the next feed (statics silently invisible). The identity check keeps a
  // key that has since been re-pointed at a NEWER bucket — the orphan path in
  // `tickStatBatchXOptimize` can leave exactly that behind.
  const region = _buckets.get(ud.regionKey);
  if (region) {
    for (const m of (ud.mergedMaterials || [ud.material])) {
      if (region.get(m)?.bm === bm) region.delete(m);
    }
    if (region.get(ud.material)?.bm === bm) region.delete(ud.material);
    if (region.size === 0) _buckets.delete(ud.regionKey);
  }
  _unindexValueKey(bm);
  _orphanedBuckets.delete(bm);
  _dirtyBuckets.delete(bm);
  try { bm.parent?.remove(bm); } catch (_) { /* fail-soft */ }
  // BatchedMesh.dispose() releases the matrix/indirect/colour textures; the
  // big vertex+index buffers live on its own geometry.
  try { bm.dispose(); } catch (_) { /* fail-soft */ }
  try { bm.geometry?.dispose(); } catch (_) { /* fail-soft */ }
  if (typeof releaseBatchedMaterial === "function") releaseBatchedMaterial(bm);
  // ?statBatchSphere — drop the cache with the bucket, and take its bytes back
  // out of the census. Without this `walk.sphere.bytes` is a high-water mark
  // wearing a live-total name, which is the reporting bug this file has already
  // made once (`deadBatch.triangles` off an allocated vertex buffer).
  if (ud.__sphereCache) {
    _sphereStats.bytes -= ud.__sphereCache.arr.byteLength;
    ud.__sphereCache = null;
  }
  // ?statBatchMemoSlots — same for the per-camera array copies.
  _memoSlotsRelease(ud.__memo);
  _stats.bucketsReaped += 1;
  // ?statArrayMerge — hand the GLOBAL pool back its bucket reference. The pool
  // disposes its arrays + shared material only when it has neither a live layer
  // NOR a live bucket, so a layer that outlives this region (the whole point of
  // a global pool) keeps it alive, and a pool nothing indexes any more does not
  // linger. Note the ORDER this relies on in `evictStaticBatchXForLb`: every
  // layer ref is released first, buckets are reaped after — so the last reap of
  // a departed class is what actually frees the arrays.
  if (ud.pool) {
    _mergeStats.mergedReaped += 1;
    try { _arrayMerge?.detachBucket(ud.pool, bm); } catch (_) { /* fail-soft */ }
  }
  return true;
}

// Three fixes the index layout from the first geometry in a batch. Two
// placements of the same material can use different layouts. Give a flat
// triangle list the same vertex order with explicit indices so the order
// of landblock arrivals never decides which meshes can share the batch.
// addGeometry copies the data immediately, leaving the original untouched.
function _indexedGeometry(g) {
  if (g.index) return g;
  const count = g.attributes.position.count;
  const indices = count > 65535 ? new Uint32Array(count) : new Uint16Array(count);
  for (let i = 0; i < count; i++) indices[i] = i;
  const view = Object.create(g);
  view.index = new THREE.BufferAttribute(indices, 1);
  return view;
}

// addGeometry with vertex+index headroom growth (delete never reclaims space;
// optimize() does, lazily). Throws only if _GROW_TRIES doublings still can't
// fit — the caller fail-softs the node to the passthrough list.
function _addGeometryGrow(bm, g) {
  const ud = bm.userData;
  const vcount = g.attributes.position.count;
  const icount = g.index ? g.index.count : vcount;
  let tries = 0;
  while (bm.unusedVertexCount < vcount || bm.unusedIndexCount < icount) {
    // Check before allocating a larger GPU buffer for a geometry that
    // three would reject. Ordinary inserts already get this check there.
    for (const key in bm.geometry.attributes) {
      const dst = bm.geometry.attributes[key], src = g.attributes[key];
      if (!src || src.itemSize !== dst.itemSize || src.normalized !== dst.normalized) {
        throw new Error("static_batch_x: incompatible attribute " + key);
      }
    }
    if (++tries > _GROW_TRIES) throw new Error("static_batch_x: geometry budget growth exhausted");
    // The index buffer can fill first, even for a small vertex count.
    const newMax = Math.max(ud.maxVerts * 2, ud.maxVerts + Math.max(vcount, Math.ceil(icount / 2)));
    bm.setGeometrySize(newMax, newMax * 2);
    ud.maxVerts = newMax;
    _stats.geometryResizes++;
  }
  const gid = bm.addGeometry(_indexedGeometry(g));
  ud.gidVerts.set(gid, vcount);
  ud.usedVerts += vcount;
  return gid;
}

/**
 * ?statArrayMerge — `_addGeometryGrow` with the surface's array LAYER stamped
 * into a per-vertex `aLayer` attribute, which is what the pool material's
 * injected `sampler2DArray` reads (`static_atlas.js makeArrayMaterial`).
 *
 * WHY PER-VERTEX IS COMPATIBLE WITH SHARING THE GEOMETRY ACROSS PLACEMENTS, and
 * why the atlas never learned this: a statics geometry is a pure function of
 * (modelId, surfaceDid, doubleSided) — precisely the `?statGeomDedup` content
 * key — so it carries exactly ONE surface, hence one texture, hence one layer.
 * Every placement of a geometry wants the same `aLayer`. The atlas's population
 * is singletons BY DEFINITION, so sharing was structurally impossible there;
 * here it is the whole point.
 *
 * WHY THE SOURCE GEOMETRY IS NOT CLONED. `BatchedMesh.addGeometry` COPIES the
 * source attributes into the batch's own buffers (three r184
 * `_initializeGeometry` :26076 defines the layout from the FIRST geometry,
 * `setGeometryAt` copies per attribute), so the attribute only has to exist for
 * the duration of the call. Cloning instead would be ~324 geometry copies per
 * region and would re-introduce exactly the per-node copying that makes the
 * atlas the weaker merger on volume. The attribute is removed immediately after
 * so the shared BufferGeometry is left byte-identical for every other consumer
 * (the legacy per-LB batch, the atlas's `normalizeForMerge`, a passthrough
 * render) — this mutation is synchronous and single-threaded, so no other reader
 * can observe it.
 */
function _addGeometryGrowLayered(bm, g, layer) {
  const prev = g.getAttribute("aLayer");
  const cnt = g.attributes.position.count;
  g.setAttribute("aLayer", new THREE.BufferAttribute(new Float32Array(cnt).fill(layer), 1));
  try {
    return _addGeometryGrow(bm, g);
  } finally {
    if (prev) g.setAttribute("aLayer", prev); else g.deleteAttribute("aLayer");
  }
}

// Grow once for the incoming group. three's instanceCount already discounts
// free ids, so holes left by eviction can be reused before either texture grows.
function _reserveInstances(bm, count) {
  const ud = bm.userData;
  const need = bm.instanceCount + count;
  if (need <= ud.maxInst) return;
  let size = ud.maxInst * 2;
  while (size < need) size *= 2;
  bm.setInstanceCount(size);
  ud.maxInst = size;
  _stats.instanceResizes++;
}

/**
 * Cross-LB sibling of statics.js `consolidateStaticSingletons`: consume one
 * LB's repeated materials in persistent regional BatchedMeshes. Individual
 * wind surfaces can join existing groups. Other singletons, LOD wrappers
 * and nodes that fail to fit remain available to the downstream atlas.
 *
 * NEVER throws. Returns `{ out, bucketsTouched }`, or `null` when nothing was
 * consumed so the caller can run the
 * legacy per-LB consolidation with no double-render risk.
 */
export function consolidateStaticSingletonsCrossLb(nodes, scene3d, lbId) {
  try {
    const out = [];
    const byMat = new Map(); // material identity -> Mesh[] (same key as per-LB)
    for (const n of nodes) {
      // !isInstancedMesh (2026-07-15, ?walkInInstance): an InstancedMesh is
      // `isMesh === true`. Un-guarded, a walk-in instanced node would be
      // consumed here and re-added as a SINGLE instance (addGeometry once,
      // addInstance once, setMatrixAt(m.matrix) — the InstancedMesh's own
      // per-instance matrices are never read), silently deleting every
      // placement but one. This path had never seen an InstancedMesh before
      // that flag, which is exactly why the guard did not exist.
      if (n && n.isMesh && !n.isInstancedMesh && !n.isLOD && n.geometry && n.material && n.userData && n.userData.__poolHeldRs == null) {
        const key = n.material;
        let arr = byMat.get(key);
        if (!arr) { arr = []; byMat.set(key, arr); }
        arr.push(n);
      } else {
        out.push(n); // LOD wrappers / unexpected nodes — keep verbatim
      }
    }
    // Install the per-LB eviction hook (mirrors addSingletonsToCrossLbAtlas;
    // ALSO wired deterministically at LRU construction in index.js so an LB
    // can evict before its first feed with no orphan).
    if (scene3d && scene3d._evictStaticBatchXForLb !== evictStaticBatchXForLb) {
      scene3d._evictStaticBatchXForLb = evictStaticBatchXForLb;
    }
    if (scene3d && scene3d._parkStaticBatchXForLb !== parkStaticBatchXForLb) {
      scene3d._parkStaticBatchXForLb = parkStaticBatchXForLb;
      scene3d._unparkStaticBatchXForLb = unparkStaticBatchXForLb;
    }
    const lbKey = _lbKeyOfId(lbId);
    const localRegion = _regionOfId(lbId, FALLBACK_WIDTH_LB);
    const solidRegion = scene3d?.staticsGroup?.userData?.scenerySupportsInstancedRuns
      ? _regionOfId(lbId, REGION_WIDTH_LB) : localRegion;
    const touched = new Set();
    // RE-FEED IDEMPOTENCE (2026-07-03 fix): a re-bake of an already-fed LB
    // (LOD/facade re-bakes; any path that re-runs bakeStaticsForLandblock
    // without an LRU evict) used to APPEND duplicate geometry+instances —
    // measured live at 41k instances vs ~8k placements within minutes (6 fps,
    // ~4k calls). Legacy per-LB batches are REPLACED by re-bakes (their nodes
    // carry userData.landblockId, so the re-bake cleanup scan removes them);
    // persistent cross-LB buckets are invisible to that scan, so replacement
    // must be explicit: excise this LB's previous contribution, then feed
    // fresh (same-frame, matches legacy replace semantics).
    if (_lbMembership.has(lbKey)) evictStaticBatchXForLb(lbKey);
    // Normal mode: a material appearing once in THIS LB feed (group.length < 2)
    // punts to the downstream statAtlas seam, which absorbs it by baking its
    // texture into a shared atlas (static_atlas.js ~389 needs mat.map.image.data).
    // Wireframe mode has NO such atlas — the shared MeshBasicMaterial buckets
    // carry no `.map`, so a punted loner survives as a plain Mesh AND gains a
    // wireFill companion: the ~4,100-draw / tripled-node pile-up that pins
    // wireframe at 4.5 fps (normal ~703 statics draws vs wireframe ~4,708).
    // Buckets here are PERSISTENT and cross-LB (keyed by region + material
    // object), and wireframe materials are SHARED cross-LB (per-DID
    // `didMaterials` / 32-bucket hash in materials._wireframeMaterialFor), so
    // consuming loners collapses ~121 LBs' worth of them into one BatchedMesh
    // per (region, material) — reusing the exact machinery that already batches
    // the >=2 groups in wireframe, and BatchedMesh loses its fill companion
    // automatically (addFillCompanions skips isBatchedMesh, materials.js ~2213).
    // In normal mode the atlas rejects wind deformation. Those singletons
    // can join an existing group with the exact same material and flags.
    const wireframeMode = !!(scene3d && scene3d.wireframeMode);
    // ?statGeomDedup (default OFF) — read ONCE per feed, not per node.
    const dedupOn = statGeomDedupEnabled();
    let consumed = 0;
    let bucketsTouched = 0;
    for (const group of byMat.values()) {
      // RULED OUT (2026-08-06, ?statBatchValueKey): the >=2 test still counts
      // per material OBJECT, so two equal-by-VALUE materials with one node each
      // are both punted rather than paired into one bucket. Deliberate — the
      // punt hands them to the statAtlas seam, which merges them ACROSS textures
      // (the stronger axis: 129 drawn buckets → 37 by render state vs 123 by
      // material value), so grouping by value here would take work away from the
      // better merger to save a bucket the value key is already measured not to
      // be short of.
      // Keep the original sort boundaries for blended surfaces. Grouping
      // overlapping canopies across a wider area changes their draw order.
      const surface = group[0].material;
      const region = surface.transparent || surface.depthWrite === false || surface.depthTest === false
        ? localRegion : solidRegion;
      let bucket = null;
      if (group.length < 2 && !wireframeMode) {
        bucket = _windBucket(group[0], region.regionKey);
        if (!bucket) { out.push(...group); continue; }
      }
      // ?statArrayMerge (default-OFF) — try to seat this whole group in a SHARED
      // array-texture bucket first. The population split above is untouched, so
      // the merged set is exactly the >=2 groups that are batched today.
      //
      // One layer reference is taken HERE, per group per feed, and is handed to
      // the first membership record the group produces (see below) — one
      // acquire, one release, released in the same eviction sweep that drops the
      // geometry whose `aLayer` addresses it.
      let poolRef = null;
      if (!bucket && _arrayMerge) {
        try {
          const handle = _arrayMerge.admit(group[0].material, group[0]);
          const ref = handle ? _arrayMerge.acquire(handle) : null;
          if (ref) {
            try {
              bucket = _getOrCreateBucket(ref.material, scene3d, group, region, ref);
              poolRef = ref;
              _mergeStats.groupsMerged += 1;
              _mergeStats.layerRefsHeld += 1;
            } catch (_) {
              // Bucket creation failed — give the layer straight back, then take
              // today's per-material path below. Never leave a ref stranded.
              bucket = null;
              try { _arrayMerge.release(ref); _mergeStats.layerRefsReleased += 1; } catch (_2) {}
            }
          }
        } catch (_) { bucket = null; poolRef = null; /* fail-soft: legacy bucket */ }
      }
      if (!bucket) {
        try {
          bucket = _getOrCreateBucket(group[0].material, scene3d, group, region, null);
          _mergeStats.groupsLegacy += 1;
        } catch (_) {
          out.push(...group); // bucket creation failed — whole group stays unbatched
          continue;
        }
      }
      const bm = bucket.bm;
      const ud = bm.userData;
      // >= 0 ⇒ merged: every geometry added below is stamped with this layer.
      const mergeLayer = poolRef ? poolRef.layer : -1;
      // The group's single layer ref, until a membership record takes ownership.
      let layerHeld = poolRef !== null;
      if (poolRef && ud.mergedMats) ud.mergedMats.add(group[0].material.id);
      // Within one feed all placements of a model share ONE BufferGeometry
      // object — add it once, instance it per placement.
      const gidOf = new Map(); // BufferGeometry -> gid (this feed only)
      // gid -> this LB's membership record in THIS bucket, so the instance ids
      // a geometry receives from THIS feed are known per LB: ?statGeomDedup
      // evicts them without touching another LB's instances of a shared id,
      // and warm-park hides/shows them (parkStaticBatchXForLb) on every path.
      const recOf = new Map();
      let groupAdded = 0;
      for (const m of group) {
        try {
          m.updateMatrix();
          let gid = gidOf.get(m.geometry);
          let rec = null;
          if (gid === undefined) {
            // CONTENT-KEY LOOKUP (flag-gated). `shared` is the bucket-scoped
            // map; a hit reuses the id whose vertex bytes a second
            // addGeometry would have re-copied verbatim.
            const ckey = dedupOn ? _contentKeyOf(m.geometry) : null;
            let entry;
            if (ckey !== null) {
              const shared = ud.dedupGids || (ud.dedupGids = new Map());
              entry = shared.get(ckey);
              // Stale-entry guard: an id is removed from `shared` at last-ref
              // eviction, so this can only fire if some other path deleted it.
              if (entry !== undefined && !_gidLive(bm, entry.gid)) {
                shared.delete(ckey);
                entry = undefined;
              }
              if (entry !== undefined) {
                gid = entry.gid;
                _dedupStats.hits += 1;
              } else {
                gid = mergeLayer >= 0
                  ? _addGeometryGrowLayered(bm, m.geometry, mergeLayer)
                  : _addGeometryGrow(bm, m.geometry); // throws → catch → passthrough
                entry = { gid, refs: new Set() };
                shared.set(ckey, entry);
                _dedupStats.adds += 1;
              }
            } else {
              gid = mergeLayer >= 0
                ? _addGeometryGrowLayered(bm, m.geometry, mergeLayer)
                : _addGeometryGrow(bm, m.geometry); // throws → catch → passthrough
            }
            gidOf.set(m.geometry, gid);
            let list = _lbMembership.get(lbKey);
            if (!list) { list = []; _lbMembership.set(lbKey, list); }
            let pushed;
            if (entry !== undefined) {
              entry.refs.add(lbKey);
              rec = { bm, gid, key: ckey, entry, iids: [] };
              pushed = rec;
              recOf.set(gid, rec);
            } else {
              // legacy record: evict's deleteGeometry cascades; `iids` is only
              // for the park hide/show seam.
              rec = { bm, gid, iids: [] };
              pushed = rec;
              recOf.set(gid, rec);
            }
            // ?statArrayMerge — the ONE layer ref this group took rides on the
            // FIRST record it produces. That is what makes the two refcounts a
            // single record: this record's eviction releases the layer in the
            // same sweep that drops (dedup: decrefs) the geometry whose vertices
            // carry the layer index, so a layer can never be recycled to another
            // surface while a live geometry still addresses it.
            if (layerHeld) { pushed.poolRef = poolRef; layerHeld = false; }
            list.push(pushed);
          } else {
            rec = recOf.get(gid) || null;
          }
          if (!groupAdded) _reserveInstances(bm, group.length);
          // The input is a staticsGroup-relative TRS. Leave it untouched
          // for the singleton fallback and for subsequent feeds.
          _regionLocal.copy(m.matrix);
          _regionLocal.elements[12] = _regionOffset(m.matrix.elements[12], bm.position.x);
          _regionLocal.elements[13] = _regionOffset(m.matrix.elements[13], bm.position.y);
          const iid = bm.addInstance(gid);
          // Track BEFORE setMatrixAt so a throw there can't orphan an instance
          // that the dedup eviction path would then never reclaim.
          if (rec) rec.iids.push(iid);
          bm.setMatrixAt(iid, _regionLocal);
          if (rec) globalThis.__hbRustWorld?.attrLb(bm, iid, lbKey); // ?rustWorld: the membership the park seam walks
          ud.instances += 1;
          groupAdded += 1;
        } catch (_) {
          // Geometry didn't fit this bucket's layout / budget — keep it as a
          // standalone Mesh so nothing goes invisible (fail-soft).
          out.push(m);
        }
      }
      // The group produced no membership record at all (every node threw before
      // its geometry landed), so nothing will ever release the layer ref — do it
      // here. A leaked ref would pin a layer for the session and, worse, keep a
      // recycled index out of circulation, so this is not merely tidy.
      if (layerHeld && poolRef) {
        try { _arrayMerge?.release(poolRef); _mergeStats.layerRefsReleased += 1; } catch (_) {}
        layerHeld = false;
      }
      if (groupAdded > 0) {
        if (group.length === 1 && !wireframeMode) _stats.windSingles += 1;
        consumed += groupAdded;
        bucketsTouched += 1;
        touched.add(bm);
      }
    }
    // ?statArrayMerge — ONE `needsUpdate` per touched array per feed (the atlas's
    // touchedDiff/touchedNra pattern). `addLayerUpdate` already marked the
    // individual layers, so this uploads those and not the whole array.
    if (_arrayMerge) { try { _arrayMerge.flush(); } catch (_) { /* fail-soft */ } }
    // Membership changed — invalidate node bounds (three recomputes at the next
    // cull) AND the ?statBatchMemo cache: this feed ran `setMatrixAt`, which
    // three does NOT flag via `_visibilityChanged`.
    for (const bm of touched) _memoDirtyBounds(bm);
    if (consumed === 0) return null; // nothing landed — let the caller run the legacy path
    return { out, bucketsTouched };
  } catch (e) {
    // A throw before ANY consumption (grouping) is the only way here; after
    // consumption starts, all failure paths are per-node/per-group above.
    // eslint-disable-next-line no-console
    console.warn("[scene3d.statics/statBatchCrossLb] consolidation failed, falling back to per-LB batches:", String(e?.message ?? e));
    return null;
  }
}

/**
 * Per-LB eviction hook (installed as scene3d._evictStaticBatchXForLb; called
 * by landblock_lru.evict next to _evictStaticAtlasForLb). Excises every
 * geometry this LB contributed — deleteGeometry cascades the gid's instances
 * the same frame; other LBs' gids untouched. The bucket BatchedMesh itself is
 * never removed/disposed (it spans the ring). No-op for an unfed LB.
 */
export function evictStaticBatchXForLb(lbKey) {
  const key = _lbKeyOfId(lbKey);
  const list = _lbMembership.get(key);
  if (!list) return;
  // Buckets this eviction touched — checked for emptiness once at the end so a
  // multi-record LB does not re-scan the same bucket per record.
  const touched = new Set();
  for (const m of list) {
    const ud = m.bm.userData;
    // ?statArrayMerge — release the array LAYER reference this record carries,
    // BEFORE the branch below, so both the dedup and the legacy geometry path
    // drop it. This is the other half of "one record, both refcounts": the layer
    // and the geometry it is baked into are released in the same iteration, so
    // no ordering between them can leave a live geometry pointing at a recycled
    // layer. A record without `poolRef` is a legacy (unmerged) bucket member and
    // this is a no-op.
    if (m.poolRef) {
      try { _arrayMerge?.release(m.poolRef); _mergeStats.layerRefsReleased += 1; } catch (_) { /* fail-soft */ }
      m.poolRef = null;
    }
    // ?statGeomDedup record — the geometry id may be SHARED with other LBs in
    // this region, so `deleteGeometry` (which deletes every instance of the id,
    // three r184 BatchedMesh.js :834-844) is only safe at the last reference.
    // This LB's own instances go individually via `deleteInstance` (:860).
    if (m.entry) {
      let removed = 0;
      for (const iid of m.iids) {
        try { m.bm.deleteInstance(iid); removed += 1; } catch (_) { /* fail-soft */ }
      }
      if (removed > 0) ud.instances = Math.max(0, ud.instances - removed);
      m.entry.refs.delete(key);
      if (m.entry.refs.size === 0) {
        try { m.bm.deleteGeometry(m.gid); } catch (_) { /* fail-soft */ }
        try { if (ud.dedupGids) ud.dedupGids.delete(m.key); } catch (_) { /* fail-soft */ }
        const deadV = ud.gidVerts.get(m.gid);
        if (deadV) { ud.deadVerts += deadV; ud.gidVerts.delete(m.gid); }
      }
      _memoDirtyBounds(m.bm); // membership changed — lazy bounds + memo recompute
      _dirtyBuckets.add(m.bm);
      touched.add(m.bm);
      continue;
    }
    let removedInstances = 0;
    try {
      // count the gid's live instances before the cascade (diag/census only)
      const info = m.bm._instanceInfo;
      if (Array.isArray(info)) {
        for (const inst of info) {
          if (inst && inst.active && inst.geometryIndex === m.gid) removedInstances += 1;
        }
      }
    } catch (_) { /* diag only */ }
    try { m.bm.deleteGeometry(m.gid); } catch (_) { /* fail-soft */ }
    const dead = ud.gidVerts.get(m.gid);
    if (dead) { ud.deadVerts += dead; ud.gidVerts.delete(m.gid); }
    if (removedInstances > 0) ud.instances = Math.max(0, ud.instances - removedInstances);
    _memoDirtyBounds(m.bm); // membership changed — lazy bounds + memo recompute
    _dirtyBuckets.add(m.bm);
    touched.add(m.bm);
  }
  _lbMembership.delete(key);
  // A bucket whose last geometry just left is dead weight: it holds its whole
  // GPU allocation and a staticsGroup child for nothing. Reap it here rather
  // than on the optimize tick so the release is same-frame with the eviction
  // that caused it (and so it cannot be missed when the bucket never becomes
  // fragmented enough for optimize() to look at it).
  for (const bm of touched) _reapBucketIfEmpty(bm);
}

/**
 * Warm-park hook (installed as scene3d._parkStaticBatchXForLb; called by
 * landblock_lru.park next to _parkStaticAtlasForLb). Park detaches the LB's
 * per-LB nodes, but its consolidated members live in ring-spanning region
 * buckets the LRU scan skips (no userData.landblockId), so before this hook a
 * parked LB kept DRAWING from its chunk buckets for as long as it sat in the
 * pool (found by the 2026-10-04 T3 geometry census). Hides this LB's own
 * instances with `setVisibleAt(iid, false)`: membership, gids and dedup refs
 * are untouched, nothing is marked dirty, and three's `_visibilityChanged`
 * invalidates the multidraw memo. Records fed before iids were tracked on the
 * legacy path are skipped fail-soft (visible while parked, never the reverse).
 */
export function parkStaticBatchXForLb(lbKey) {
  return _setLbVisible(lbKey, false);
}

/** Warm-park re-attach: show a parked LB's bucket instances again. */
export function unparkStaticBatchXForLb(lbKey) {
  return _setLbVisible(lbKey, true);
}

/** Diag: [active, visible] bucket instances this landblock owns (ghost check). */
export function batchXInstancesForLb(lbKey) {
  const list = _lbMembership.get(_lbKeyOfId(lbKey));
  let active = 0, visible = 0;
  for (const m of list || []) {
    for (const iid of m.iids || []) {
      const inf = m.bm._instanceInfo?.[iid];
      if (!inf || !inf.active) continue;
      active += 1;
      if (inf.visible) visible += 1;
    }
  }
  return [active, visible];
}

function _setLbVisible(lbKey, visible) {
  globalThis.__hbRustWorld?.lbVis("chunk", _lbKeyOfId(lbKey), visible); // ?rustWorld: the kernel derives the same writes
  const list = _lbMembership.get(_lbKeyOfId(lbKey));
  if (!list) return 0;
  let n = 0;
  for (const m of list) {
    if (!m.iids) continue;
    for (const iid of m.iids) {
      try { m.bm.setVisibleAt(iid, visible); n += 1; } catch (_) { /* fail-soft: deleted id */ }
    }
  }
  if (visible) _stats.unparkShown += n; else _stats.parkHidden += n;
  return n;
}

/**
 * Reclaim freed buffer space in fragmented buckets (deleteGeometry does NOT
 * free space — addGeometry appends; optimize() compacts, preserving gids).
 * Driven LAZILY from the ~10 Hz PVS tick (loop.js), never per-frame eviction.
 */
export function tickStatBatchXOptimize() {
  // ?skipDeadBatch — RE-DERIVE bucket visibility from the live material, every
  // tick, over every bucket (not just the dirty ones).
  //
  // A bucket's `material` reference is immutable (assigned once at construction;
  // nothing reassigns `bm.material`), so membership churn — feed, evict,
  // deleteGeometry, optimize(), growth realloc, reap+recreate — can never change
  // the answer: whatever the material renders, every member renders. What CAN
  // change is the material's own render state: `_reseatSurfaceState`
  // (materials.js, 2026-08-03) rewrites `transparent`/`opacity`/`depthWrite`/
  // `blending` AND re-spreads the base's userData onto a derived variant clone
  // when the real surface lands after a spawn-race fallback — and statics DO
  // hold those clones (staticBias / floorBias / frontSide). That runs in BOTH
  // directions, so a creation-time-only decision would either miss a bucket that
  // became invisible or, worse, keep one hidden that became visible. Re-deriving
  // converges either way within one PVS tick (~100 ms). Cost is the bucket count
  // (tens) x six property reads at ~10 Hz, and `_markDeadBatch` only writes on a
  // transition, so a settled scene does no work beyond the read.
  if (_rendersNothing) {
    for (const bm of _eachBucket()) _markDeadBatch(bm);
  }
  // ?statBatchValueKey GUARD 2 — re-derive the value key of the buckets that
  // actually hold a merge and orphan any whose members stopped agreeing (see
  // `_orphanBucket`). Scoped to `mergedMaterials.size > 1`: an unmerged bucket
  // cannot diverge from itself (its single material IS `ud.material`), and with
  // the flag off there is no merged bucket at all, so this loop is a `Map`
  // walk over the region index with no key built. Collected first because
  // `_orphanBucket` mutates `_buckets` and we are iterating it.
  if (statBatchValueKeyEnabled()) {
    let diverged = null;
    for (const bm of _eachBucket()) {
      const ud = bm.userData;
      if (ud.__mergeOrphaned) continue; // already adjudicated; re-counting it every tick would be a lie
      if (!ud.mergedMaterials || ud.mergedMaterials.size < 2) continue;
      const live = _materialValueKey(ud.material); // the member, not its batched variant
      let ok = live !== null;
      if (ok) {
        for (const m of ud.mergedMaterials) {
          if (m === ud.material) continue;
          if (_materialValueKey(m) !== live) { ok = false; break; }
        }
      }
      if (!ok) (diverged || (diverged = [])).push(bm);
    }
    if (diverged) {
      for (const bm of diverged) { _orphanBucket(bm); _stats.valueDiverged += 1; }
    }
  }
  // ?statBatchNoSort — RE-DERIVE `sortObjects` for the same reason and on the
  // same tick: `_reseatSurfaceState` rewrites `transparent`/`depthWrite`/
  // `blending` in both directions after a spawn-race fallback, and those three
  // ARE the order-independence proof. Only runs under the flag (off ⇒ the
  // creation-time `!!mat.transparent` can never go stale in a way this would
  // notice, and the loop is skipped outright).
  if (statBatchNoSortEnabled()) {
    for (const bm of _eachBucket()) _reseatBucketSort(bm);
  }
  // ?statArrayMerge — the pool's own ~10 Hz pass. Its job is the state-DRIFT
  // detector: a pool material is minted once from the strict state key, so a
  // member reseated by `_reseatSurfaceState` after the fact is the one case
  // merging cannot track for free (today's bucket material IS a member
  // material). Counted, not silently fixed — see `tickStatArrayPool`.
  if (_arrayMerge) { try { _arrayMerge.tick(); } catch (_) { /* fail-soft */ } }
  if (_dirtyBuckets.size === 0) return;
  for (const bm of _dirtyBuckets) {
    const ud = bm.userData;
    if (ud.usedVerts > 0 && ud.deadVerts / ud.usedVerts > _OPTIMIZE_FRAC) {
      // optimize() rewrites every geometry's start/count, so the memoised
      // multidraw ranges are stale even though the instance SET did not change.
      try { bm.optimize(); ud.usedVerts -= ud.deadVerts; ud.deadVerts = 0; _memoDirtyBounds(bm); } catch (_) { /* fail-soft */ }
    }
  }
  _dirtyBuckets.clear();
}

// Read-only live census for external probes (house style: window.__dumpWindRig).
if (typeof window !== "undefined") {
  window.__statBatchXStats = () => { try { return getStatBatchXStats(); } catch (_) { return null; } };
}

/**
 * Is this bucket actually SUBMITTED? Visibility up the parent chain plus a live
 * instance — the same signal `projectStatMergeBuckets` uses, and for the same
 * reason: frustum culling happens inside `render()` and a census runs between
 * frames, so `visible` + a nonzero instance count is the honest available proxy.
 * Cross-check any quoted collapse against `renderer.info.render.calls`.
 */
function _bucketDrawn(bm) {
  if ((bm.userData?.instances | 0) <= 0) return false;
  for (let o = bm; o; o = o.parent) if (o.visible === false) return false;
  return true;
}

/** Diag/census: per-bucket + total live instance/vert counts. */
export function getStatBatchXStats() {
  const buckets = [];
  let instances = 0;
  let geometryBytes = 0;
  let instanceTextureBytes = 0;
  let deadBuckets = 0;
  let deadTris = 0;
  // ?statArrayMerge before/after. "Before" is what this population would have
  // occupied on today's (region, material OBJECT) key: a merged bucket stands in
  // for `mergedMats.size` of them, an unmerged bucket for itself. Reported over
  // BOTH populations because only the DRAWN one pays — the region-width sweep
  // measured 131 fewer RESIDENT buckets buying 14 fewer draws and 0.00 ms.
  let mergedBuckets = 0;
  let bucketsBefore = 0;
  let drawnBuckets = 0;
  let drawnBefore = 0;
  let drawnMerged = 0;
  // THE PER-INSTANCE WALK CENSUS (2026-08-06). `instanceSlots` is the number
  // three's `onBeforeRender` loop actually visits — `_instanceInfo.length`,
  // i.e. the high-water mark of allocated slots INCLUDING inactive ones, which
  // is NOT the same as `ud.instances` (live placements). If the two diverge on
  // a long roam, eviction churn is leaving dead slots that are re-tested every
  // frame forever. Split by `sortObjects` because that is the one bucket
  // property that decides which of three's two loops runs, and the sorted loop
  // is the expensive one (§5a + `?statBatchNoSort`).
  let instanceSlots = 0;
  let sortedBuckets = 0;
  let sortedSlots = 0;
  let drawnSlots = 0;
  let drawnSortedSlots = 0;
  // ?staticEarlyOut census (chunk buckets only; building buckets count in
  // `applied` / `external`). `gids` bounds the instanced runs batchedRuns can
  // issue for them; `drawnSlots` is what three's early-out list carries.
  let eoBuckets = 0;
  let eoSlots = 0;
  let eoGids = 0;
  let eoDrawnBuckets = 0;
  let eoDrawnSlots = 0;
  // ?statBatchValueKey census (named apart from ?statArrayMerge's `mergedBuckets`).
  let valueMergedBuckets = 0;
  let valueMergedMats = 0;
  for (const bm of _eachBucket()) {
    const ud = bm.userData;
    const slots = Array.isArray(bm._instanceInfo) ? bm._instanceInfo.length : 0;
    instanceSlots += slots;
    if (bm.sortObjects) { sortedBuckets += 1; sortedSlots += slots; }
    const eo = _onEarlyOut(bm);
    if (eo) { eoBuckets += 1; eoSlots += slots; eoGids += ud.gidVerts.size; }
    const before = ud.mergedMats ? Math.max(1, ud.mergedMats.size) : 1;
    bucketsBefore += before;
    if (ud.mergedMats) mergedBuckets += 1;
    if (_bucketDrawn(bm)) {
      drawnBuckets += 1;
      drawnBefore += before;
      drawnSlots += slots;
      if (bm.sortObjects) drawnSortedSlots += slots;
      if (ud.mergedMats) drawnMerged += 1;
      if (eo) { eoDrawnBuckets += 1; eoDrawnSlots += slots; }
    }
    // Account for actual typed array lengths, including texture padding.
    // This is base storage, excluding per-camera copies and GPU residency.
    for (const attr of Object.values(bm.geometry.attributes)) geometryBytes += attr.array.byteLength;
    geometryBytes += bm.geometry.index?.array.byteLength || 0;
    instanceTextureBytes += bm._matricesTexture?.image?.data?.byteLength || 0;
    instanceTextureBytes += bm._indirectTexture?.image?.data?.byteLength || 0;
    instanceTextureBytes += bm._colorsTexture?.image?.data?.byteLength || 0;
    if (ud.__deadBatch === true) {
      deadBuckets += 1;
      // Each distinct live geometry once. Indexed meshes can have many
      // more indices than vertices, and unused capacity draws nothing.
      for (const gid of ud.gidVerts.keys()) deadTris += bm.getGeometryRangeAt(gid).count / 3;
    }
    const mats = ud.mergedMaterials ? ud.mergedMaterials.size : 1;
    if (mats > 1) { valueMergedBuckets += 1; valueMergedMats += mats - 1; }
    buckets.push({
      name: bm.name,
      // ?skipDeadBatch — this bucket is provably invisible and is not submitted.
      dead: ud.__deadBatch === true,
      // ?statBatchValueKey — distinct material OBJECTS that resolve to this
      // bucket. 1 = keyed by object exactly as before; >1 = that many buckets
      // (and draws) collapsed into this one.
      mats,
      instances: ud.instances,
      usedVerts: ud.usedVerts,
      deadVerts: ud.deadVerts,
      maxVerts: ud.maxVerts,
      maxInst: ud.maxInst,
      // ?statGeomDedup: distinct content keys resident in this bucket. With the
      // flag off this is 0 and `gidVerts.size` is the copy count — the two
      // together ARE the duplication factor (`gidVerts.size / dedupGids`).
      dedupGids: ud.dedupGids ? ud.dedupGids.size : 0,
      gids: ud.gidVerts.size,
      // ?statArrayMerge: how many of today's (region, material) buckets this one
      // replaced. 0 ⇒ an ordinary per-material bucket.
      mergedMats: ud.mergedMats ? ud.mergedMats.size : 0,
      // The walk: slots three visits per frame (>= `instances`), and which of
      // three's two loops this bucket takes.
      slots,
      sorted: !!bm.sortObjects,
      // ?staticEarlyOut: on three's early-out (no per-instance walk at all).
      earlyOut: eo,
    });
    instances += ud.instances;
  }
  return {
    buckets: buckets.length,
    instances,
    detail: buckets,
    lbsFed: _lbMembership.size,
    // THE number this flag exists to move. `drawn.before -> drawn.after` is the
    // live form of the 127 -> 54 projection; `all.*` is the resident population,
    // which the region sweep proved is decoupled from frame cost. `pool` carries
    // the layer/byte census (the §2b global-vs-regional memory argument) and
    // every spill reason — a spilled surface kept its own bucket, it never
    // vanished, so `after` already includes it.
    arrayMerge: {
      armed: _arrayMerge !== null,
      all: { before: bucketsBefore, after: buckets.length, merged: mergedBuckets },
      drawn: { before: drawnBefore, after: drawnBuckets, merged: drawnMerged },
      groupsMerged: _mergeStats.groupsMerged,
      groupsLegacy: _mergeStats.groupsLegacy,
      bucketsCreated: _mergeStats.mergedBuckets,
      bucketsReaped: _mergeStats.mergedReaped,
      // MUST converge: every acquire is released exactly once, by the membership
      // record that carries it. `held - released` is the count of layer refs
      // currently owned by live records; it must equal the number of merged
      // membership records and must return to 0 once every LB has evicted.
      layerRefsHeld: _mergeStats.layerRefsHeld,
      layerRefsReleased: _mergeStats.layerRefsReleased,
      pool: (() => { try { return _arrayMerge ? _arrayMerge.stats() : null; } catch (_) { return null; } })(),
    },
    // Bucket lifecycle. `bucketsCreated - bucketsReaped` MUST equal `buckets`;
    // a `buckets` count that only ever climbs on a long roam is the 2026-08-03
    // leak returning. High churn (reaped ~= created on a short walk) would mean
    // the regional grouping is thrashing and wants a hysteresis pass.
    bucketsCreated: _stats.bucketsCreated,
    windSingles: _stats.windSingles,
    bucketsReaped: _stats.bucketsReaped,
    capacity: {
      bytes: geometryBytes + instanceTextureBytes,
      geometryBytes,
      instanceTextureBytes,
      geometryResizes: _stats.geometryResizes,
      instanceResizes: _stats.instanceResizes,
    },
    parkHidden: _stats.parkHidden,
    unparkShown: _stats.unparkShown,
    // ?skipDeadBatch census. `armed: false` means statics.js never installed the
    // predicate (both escapes off, or a non-statics harness) — a 0 here then
    // means "not measured", never "nothing to hide".
    deadBatch: {
      armed: _rendersNothing !== null,
      buckets: deadBuckets,
      triangles: deadTris,
      marked: _stats.deadMarked,
      unmarked: _stats.deadUnmarked,
      shadowSkipped: _stats.deadShadowSkipped,
    },
    // THE INSTANCE AXIS (?statBatchNoSort / ?statBatchMemo). Read this before
    // quoting any projection: `slots.drawn` is the population that actually
    // pays the 0.348 us/instance, and every earlier over-estimate in this file
    // came from pricing a RESIDENT count as if it were drawn.
    //
    //   hitRate = (hitsExact + hitsSlack) / calls   — the whole value of the memo
    //   avgWalk = instancesWalked / (rebuilds + rebuildsSlack)
    //
    // To turn these into MILLISECONDS (the only unit that has ever survived a
    // measurement here): sample the counters, wait N displayed frames, sample
    // again, and evaluate the §5a model on the DELTAS —
    //   saved_ms_per_frame = (d.hitsExact + d.hitsSlack) * 5.9e-3
    //                      + d.instancesSkipped * 0.348e-3, all divided by N.
    // Then check that against p50 frame time, and believe the frame time.
    //
    // `errors > 0` means the memo fell back to three's own loop — it is never
    // wrong, only worthless, but a nonzero count wants explaining.
    walk: {
      mode: statBatchMemoMode(),
      // ?statBatchRuns (perf T1). `cellsInside / cellsDrawn` is the share
      // copied without per-member tests; `membersTested / slotsCovered` is the
      // per-instance work left; `slotsCovered / slotsBuilt` is the payback.
      runs: { mode: statBatchRunsMode(), cellM: _runsCellM, ..._runsStats },
      noSort: statBatchNoSortEnabled(),
      installed: _memoStats.installed,
      calls: _memoStats.calls,
      hitsExact: _memoStats.hitsExact,
      hitsSlack: _memoStats.hitsSlack,
      rebuilds: _memoStats.rebuilds,
      rebuildsSlack: _memoStats.rebuildsSlack,
      instancesWalked: _memoStats.instancesWalked,
      instancesSkipped: _memoStats.instancesSkipped,
      errors: _memoStats.errors,
      // ?statBatchMemoSlots (perf T2). With shadows on, `slotRestores` climbing
      // while `rebuilds*` stay flat is the win; `slotEvicts` climbing every frame
      // means more cameras than slots (raise N).
      memoSlots: statBatchMemoSlots(),
      slotRestores: _memoStats.slotRestores,
      slotEvicts: _memoStats.slotEvicts,
      slotBytes: _memoStats.slotBytes,
      slackTransM: _memoTransM,
      slackRotDeg: (_memoRotRad * 180) / Math.PI,
      // Live population, split the way three's two loops split it.
      slots: { all: instanceSlots, sorted: sortedSlots, drawn: drawnSlots, drawnSorted: drawnSortedSlots },
      sortedBuckets,
      // ?staticEarlyOut (handoff P2 / L0). `drawnSlots` here is walked by
      // nobody on a settled frame; compare `ktris` and `__batchedRuns.frame()
      // .issued` against the off arm before quoting any saving.
      earlyOut: {
        enabled: staticEarlyOutEnabled(),
        off: _earlyOutCtl.off,
        buckets: eoBuckets,
        slots: eoSlots,
        gids: eoGids,
        drawnBuckets: eoDrawnBuckets,
        drawnSlots: eoDrawnSlots,
        applied: _earlyOutStats.applied,
        reverted: _earlyOutStats.reverted,
        external: _earlyOutStats.external,
      },
      // ?statBatchSphere. The number to watch is `slotsWalked` vs `slotsBuilt`:
      // walked is per FRAME and is what got 5-7x cheaper, built is per EPOCH and
      // is the price of that. A `slotsBuilt` that keeps pace with `slotsWalked`
      // means something is bumping the epoch every frame and the cache is worth
      // nothing — check `?statBatchChunk` feeds and eviction churn before
      // believing any ms figure. `verifyFails` MUST be 0 (`=verify` only);
      // nonzero is a stale sphere, i.e. an image bug, not a perf note.
      //
      // ⚠ `calls` counts the SPHERE-ONLY override and is therefore 0 whenever
      // `?statBatchMemo` is on (the default), because the memo owns the seam
      // and routes its rebuilds through the cache. Reading `calls === 0` as
      // "the cache never ran" is wrong in exactly the configuration that ships.
      // `walks` counts cached walks on BOTH paths — use it, and use
      // `slotsWalked / slotsBuilt` as the payback ratio (< ~1 ⇒ a net loss;
      // the epoch is moving faster than the cache can amortise, which under
      // motion means landblocks are streaming into these buckets).
      //
      // ms/frame saved, on the node bench's 93-122 -> 15-19 ns/instance:
      //   saved ~= d.slotsWalked * 0.080e-3 / N  -  d.slotsBuilt * 0.120e-3 / N
      // and, as ever, believe the p50 over the model.
      sphere: {
        mode: statBatchSphereMode(),
        installed: _sphereStats.installed,
        calls: _sphereStats.calls,
        walks: _sphereStats.walks,
        builds: _sphereStats.builds,
        slotsBuilt: _sphereStats.slotsBuilt,
        slotsWalked: _sphereStats.slotsWalked,
        ineligible: _sphereStats.ineligible,
        errors: _sphereStats.errors,
        lateActivations: _sphereStats.lateActivations,
        verifyChecked: _sphereStats.verifyChecked,
        verifyFails: _sphereStats.verifyFails,
        bytes: _sphereStats.bytes,
      },
    },
    // ?statBatchValueKey census. `merges` counts every join since page load;
    // `mergedBuckets`/`bucketsSaved` are the LIVE picture (`bucketsSaved` is
    // exactly the draw count this flag is removing right now — compare it
    // against the −35 the offline census predicted). `unmergeable` is materials
    // the key refused to compare, i.e. the head-room a wider key might reach.
    valueKey: {
      enabled: statBatchValueKeyEnabled(),
      merges: _stats.valueMerges,
      keyed: _stats.valueKeyed,
      unmergeable: _stats.valueUnmergeable,
      mergedBuckets: valueMergedBuckets,
      bucketsSaved: valueMergedMats,
      // Late-mutation guards. `rekeyed` = a stale index entry corrected at feed
      // time; `diverged` = a merged bucket orphaned because its members stopped
      // agreeing. Both should idle at 0; a climbing `diverged` names a material
      // class that must be excluded up front.
      rekeyed: _stats.valueRekeyed,
      diverged: _stats.valueDiverged,
    },
    dedup: {
      enabled: statGeomDedupEnabled(),
      // geometry copies AVOIDED / geometry copies MADE, since page load.
      hits: _dedupStats.hits,
      adds: _dedupStats.adds,
      keyed: _dedupStats.keyed,
      // Non-zero ⇒ the three-internals probe `_gidLive` depends on is gone and
      // dedup is INERT despite `enabled` above. Never expect a silent 0-hit
      // run to mean "nothing to dedup".
      probeFailures: _stats.gidProbeFailures,
      degraded: _stats.gidProbeFailures > 0,
    },
  };
}

// Three has already tested the sphere of the entire regional mesh. It can
// span hundreds of metres across gaps between trees. On the unsorted path
// one false hit sends every instance. Only reject when *all* member spheres
// miss this pass. The draw list stays valid across cameras, including CSM.
function _hasStaticMemberInView(frustum) {
  const st = this.userData.__memo;
  const material = this.material;
  if (!st || !_onEarlyOut(this) || !material || Array.isArray(material) || material.displacementMap) return true;
  let deformation = 0;
  const key = material.userData?.__vfxSetKey;
  if (key?.includes("deformation.")) {
    if (!key.includes("deformation.windSwayGpu") || key.indexOf("deformation.") !== key.lastIndexOf("deformation.")) return true;
    deformation = material.__windDisplacement;
    if (!Number.isFinite(deformation) || deformation < 0) return true;
  }
  const cache = _sphereCacheEnsure(this, st);
  if (!cache || !cache.safe) return true;
  const { arr, n, maxScale } = cache;
  const world = this.matrixWorld;
  const scale = world.getMaxScaleOnAxis();
  // The world parent only rotates AC into Three coordinates. Check for
  // shear and fall back if this or an instance has a non-TRS transform.
  if (!_staticTRS(world.elements, scale)) return true;
  const pad = 0.05 + deformation * maxScale * scale;
  if (!Number.isFinite(pad)) return true;
  const m = world.elements;
  const pl = frustum.planes;
  if (pl?.length !== 6) return true;
  const p0 = pl[0], p1 = pl[1], p2 = pl[2], p3 = pl[3], p4 = pl[4], p5 = pl[5];
  const n0 = p0.normal, n1 = p1.normal, n2 = p2.normal;
  const n3 = p3.normal, n4 = p4.normal, n5 = p5.normal;
  for (let i = 0; i < n; i++) {
    const b = i * 4;
    const radius = arr[b + 3];
    if (radius < 0) {
      if (this._instanceInfo[i]?.active) return true;
      continue;
    }
    const cx = arr[b], cy = arr[b + 1], cz = arr[b + 2];
    const x = m[0] * cx + m[4] * cy + m[8] * cz + m[12];
    const y = m[1] * cx + m[5] * cy + m[9] * cz + m[13];
    const z = m[2] * cx + m[6] * cy + m[10] * cz + m[14];
    const limit = -(radius * scale * 1.00001 + pad);
    // Strict negatives, so a tangent or invalid distance is not a rejection.
    if (n0.x*x + n0.y*y + n0.z*z + p0.constant < limit ||
        n1.x*x + n1.y*y + n1.z*z + p1.constant < limit ||
        n2.x*x + n2.y*y + n2.z*z + p2.constant < limit ||
        n3.x*x + n3.y*y + n3.z*z + p3.constant < limit ||
        n4.x*x + n4.y*y + n4.z*z + p4.constant < limit ||
        n5.x*x + n5.y*y + n5.z*z + p5.constant < limit) continue;
    return true;
  }
  return false;
}

// Sphere.applyMatrix4 scales by the largest column length. That bounds
// orthogonal axes. Allow Float32 rotation roundoff and pad the radii above.
function _staticTRS(m, scale) {
  const slack = scale * scale * 1e-6;
  return Number.isFinite(slack + m[12] + m[13] + m[14]) &&
    m[3] === 0 && m[7] === 0 && m[11] === 0 && m[15] === 1 &&
    Math.abs(m[0]*m[4] + m[1]*m[5] + m[2]*m[6]) <= slack &&
    Math.abs(m[0]*m[8] + m[1]*m[9] + m[2]*m[10]) <= slack &&
    Math.abs(m[4]*m[8] + m[5]*m[9] + m[6]*m[10]) <= slack;
}
