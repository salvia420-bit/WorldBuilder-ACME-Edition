// scene3d/occlusion_cull.js — GPU occlusion queries for outdoor-visible
// building interiors and entity rigs (`?occlusionCull`, DEFAULT ON, `=off`
// escape, `=rigs` rig proxies only — see below). Perf 2026-10-06.
//
// WHY. The frame on the 1070 is main-thread bound by draw submission (~10 µs
// per three.js draw, ~2,000 draws at Holtburg mid). From an outdoor camera the
// render set admits every frustum-visible SeenOutside interior cell (?stablist,
// retail CLandBlock::grab_visible_cells) UNCLIPPED, and every frustum-visible
// NPC rig (~40 part-surface draws per humanoid) — including the shopkeepers
// standing inside those interiors. Nearly all of it sits behind building walls.
// Measured upper bound (1070, Holtburg orbit, mid): interiors cut to doorway
// cells + indoor NPCs hidden = 1,973 -> 1,188 draws, 24.5 -> 30.5 fps.
//
// WHAT. Each candidate (an interior cell container, an entity rig) gets a proxy
// box drawn AFTER every opaque draw of the main world pass — colour and depth
// writes off, depth test on — wrapped in an ANY_SAMPLES_PASSED_CONSERVATIVE
// query. A proxy whose box put no sample on screen is occluded. This keeps
// retail's outcome (an interior shows through its doorway/window apertures and
// over open courtyard walls, retail's portal-clipped stablist) without the
// clip machinery: the depth buffer is the clip.
//
//   - Cell boxes are SHRUNK by CELL_SHRINK_M so a visible cell's own (double-
//     sided) walls can never occlude its own proxy; through an aperture the
//     inner box face still sits in front of the room's far wall.
//   - Entity boxes are PADDED (ENTITY_PAD_M) around the rig's bounds so the
//     rig never occludes its own proxy, and an attack swing stays inside.
//   - Query results land 1-2 frames late (WebGL never resolves a query inside
//     the frame that issued it). hidden -> visible flips on the FIRST visible
//     result; visible -> hidden needs HIDE_AFTER consecutive occluded results,
//     so a proxy grazing an edge cannot flicker.
//   - A camera inside (or within NEAR_GUARD_M of) a proxy box always counts as
//     visible — its faces would be near-clipped and read as occluded.
//   - Stable visible candidates stay drawn and get staggered tests. Stable
//     hidden candidates can share an instanced query while the view is still.
//     A miss cannot hide a visible object, and a hit reveals every member.
//   - Indoors only sealed dungeons with the landscape pass skipped can test
//     rigs. Their proxies share the cells pass. Rooms stay portal-controlled.
//   - A WebGL context restore keeps the same context object but kills every
//     query: a dead one answers null for QUERY_RESULT_AVAILABLE and never
//     resolves, freezing its proxy's last verdict (a rig hidden at loss time
//     stayed hidden in plain view). The restore drops every query and verdict.
//
// The proxies are ordinary three.js meshes in the main scene's TRANSPARENT list
// (after every opaque, whatever the opaque sort), on the tested layer, never shadow
// casters, never raycast targets. One shared geometry and material with
// separate shader variants for individual and instanced boxes.
//
// `?occlusionCull=rigs` (round-3 plan R3-0 / R3-6, 2026-10-30; opt-in, the
// default is unchanged): proxies for ENTITY RIGS only. A cell candidate — the
// numeric cell-id key cells.js passes; rigs use "e<guid>" string keys from
// entities.js — gets no proxy and no query and always reads visible, so the
// interiors fall back to the frustum, ?stablist and ?interiorApertureCull
// (retail's portal sidedness) alone. It exists so R3-6's "cell half" arm can
// price the cell proxies on the 1070 (default vs =rigs vs =off). Rigs are culled
// exactly as in the default mode.

import { SceneryOcclusion, sceneryOcclusionEnabled } from "./scenery_occlusion.js";
import {
  SHADER_PREWARM_ON, compileWithTarget, getWarmTarget, programsOf, prunePending,
} from "./shader_prewarm.js";

/**
 * The `?occlusionCull` value as a mode: `off`/`0`/`false`/`no` ⇒ "off";
 * `rigs` ⇒ "rigs" (entity-rig proxies only); absent or anything else ⇒ "on"
 * (cells and rigs, the default). Case-insensitive, like the reader it replaced.
 */
export function occlusionCullModeFromSearch(search) {
  const v = (new URLSearchParams(search || "").get("occlusionCull") || "").toLowerCase();
  if (v === "off" || v === "0" || v === "false" || v === "no") return "off";
  if (v === "rigs") return "rigs";
  return "on";
}

const MODE = (() => {
  try {
    return occlusionCullModeFromSearch(globalThis.location?.search);
  } catch (_) {
    return "on";
  }
})();
const FLAG = MODE !== "off";

export function occlusionCullEnabled() {
  return FLAG;
}

/** "on" (default: cells + rigs), "rigs" (rigs only) or "off". */
export function occlusionCullMode() {
  return MODE;
}

/** Whether a want() key is an interior-cell candidate (cells.js: numeric cell
 *  id) rather than an entity rig (entities.js: "e<guid>" string). */
export function isCellCandidateKey(key) {
  return typeof key === "number";
}

export const CELL_SHRINK_M = 0.3;
export const ENTITY_PAD_M = 0.6;
export const NEAR_GUARD_M = 1.0;
export const HIDE_AFTER = 3;
// Flip damping (eye-test 2026-10-06, 1070 street sweeps): a proxy grazing an
// edge while the camera moves re-revealed every few frames (one Holtburg
// cell 8+ times in one sweep), and each reveal lands 1-2 frames late — a
// blink. A proxy revealed again within FLIP_WINDOW_FRAMES of its last reveal
// doubles its hide delay (up to HIDE_AFTER_MAX); a quiet proxy starts over at
// HIDE_AFTER. A still camera never flips, so steady culling is unchanged.
export const HIDE_AFTER_MAX = 24;
export const FLIP_WINDOW_FRAMES = 90;
// A proxy not re-requested for this many frames is retired (box hidden, query
// freed) — the cell left the render set / the entity left the frustum.
const RETIRE_FRAMES = 30;
// Only group boxes already hidden by their own queries. A positive result
// draws the entire group until each member earns a fresh individual hide.
const GROUP_SIZE = 8;
const GROUP_AFTER = 8;

/**
 * Pure state machine for one proxy (exported for the node test).
 * `result` true = samples passed (visible), false = occluded.
 */
export function stepProxyState(st, result, frame = 0) {
  if (result) {
    if (!st.visible) {
      st.hideAfter = frame - st.lastReveal <= FLIP_WINDOW_FRAMES
        ? Math.min((st.hideAfter || HIDE_AFTER) * 2, HIDE_AFTER_MAX)
        : HIDE_AFTER;
      st.lastReveal = frame;
    }
    st.occludedRun = 0;
    st.visible = true;
  } else {
    st.occludedRun += 1;
    if (st.occludedRun >= (st.hideAfter || HIDE_AFTER)) st.visible = false;
  }
  return st.visible;
}

export class OcclusionCuller {
  /**
   * @param {object} THREE three namespace
   * @param {THREE.WebGLRenderer} renderer
   * @param {THREE.Scene} scene  the MAIN scene (the world RenderPass's scene)
   * @param {{mode?: string}} [opts]  `mode: "rigs"` = entity-rig proxies only;
   *   omitted ⇒ the URL's mode (`?occlusionCull`).
   */
  constructor(THREE, renderer, scene, opts) {
    this.THREE = THREE;
    this.renderer = renderer;
    this.scene = scene;
    this.gl = renderer.getContext();
    // ?occlusionCull=rigs: cell candidates get no proxy (want()). Fixed for the
    // culler's life, so no cell proxy can exist in this mode.
    this.rigsOnly = (opts?.mode ?? MODE) === "rigs";
    this.armed = false;
    // undefined waits for a candidate, a set tracks pending links
    // and null uses the normal query path without more polls.
    this._queryPrograms = undefined;
    this.layer = 0;
    this.forceOff = false; // live A/B seam: window.__occlusionCull.off = true
    this._armEpoch = 0;
    this._nextPhase = 0;
    this._groups = [];
    this._viewEpoch = 0;
    this._groupIndex = 0;
    this._lastView = new THREE.Matrix4();
    this._relativeBox = new THREE.Matrix4();
    this._lastProjection = new THREE.Matrix4();
    this.groupHidden = true;
    this.frame = 0;
    this.camera = null;
    this._camPos = new THREE.Vector3();
    this._lastPosition = new THREE.Vector3();
    this.proxies = new Map(); // key -> proxy
    this.group = new THREE.Group();
    this.group.name = "occlusion-proxies";
    this.group.matrixAutoUpdate = false;
    this.group.layers.set(this.layer);
    this.geometry = new THREE.BoxGeometry(1, 1, 1);
    this.material = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: false,
      depthTest: true,
      transparent: true,
      side: THREE.DoubleSide,
      // three draws a double-sided TRANSPARENT material twice (back, then
      // front) unless forced single-pass — one draw per query is enough.
      forceSinglePass: true,
      fog: false,
      toneMapped: false,
    });
    this.material.name = "occlusion-proxy";
    // The query must bracket a REAL draw: never let ?asyncLink skip it.
    this.material.userData.__noAsyncLink = true;
    this.stats = { proxies: 0, issued: 0, resolved: 0, hidden: 0, pendingMax: 0, guarded: 0, restores: 0 };
    this.groupStats = { boxes: 0, draws: 0 };
    // Cumulative count of cell candidates passed through without a proxy. Only
    // in =rigs mode, so the default stats keep their shape.
    if (this.rigsOnly) this.stats.cellsSkipped = 0;
    scene.add(this.group);
    this.scenery = null;
    if (opts?.scenery ?? sceneryOcclusionEnabled(globalThis.location?.search)) this.setScenery(true);
    this._onRestored = () => this.contextRestored();
    this._canvas = renderer.domElement || null;
    try { this._canvas?.addEventListener?.("webglcontextrestored", this._onRestored, false); } catch (_) {}
  }

  setScenery(enabled) {
    if (enabled && !this.rigsOnly && this.renderer.__hbDepthBand) {
      if (this.scenery) return;
      this.scenery = new SceneryOcclusion(this);
      this.renderer.__hbSceneryCull = this.scenery;
    } else if (this.scenery) {
      if (this.renderer.__hbSceneryCull === this.scenery) delete this.renderer.__hbSceneryCull;
      this.scenery.dispose();
      this.scenery = null;
    }
  }

  /** The context came back: every query object is dead. Start each proxy over
   *  visible with a fresh query, and void any result issued before (as a re-arm). */
  contextRestored() {
    this._queryPrograms = undefined;
    this._armEpoch += 1;
    this.scenery?.reset(true);
    for (const batch of this._groups) {
      batch.query = null;
      batch.queryPending = batch._open = batch.mesh.visible = false;
      batch.members.length = 0;
    }
    for (const p of this.proxies.values()) {
      p.batch = null;
      p.query = null;
      p.passes = 0;
      p.queryPending = false;
      p._open = false;
      p.visible = true;
      p.occludedRun = 0;
    }
    this.stats.restores += 1;
  }

  // A skipped draw inside a query looks like an occluded object. Link
  // the box shaders before issuing queries and keep candidates visible
  // while the driver works. Wait for the first real candidate. At
  // login the empty scene can lack the sky probe and compile a
  // different program. Both want() sites run outside renderer.render.
  _prepareQueries(camera) {
    this._queryPrograms = null;
    const r = this.renderer;
    if (!SHADER_PREWARM_ON || !r.compile || !r.extensions?.has?.("KHR_parallel_shader_compile")) return;
    const t = this.THREE;
    const group = new t.Group();
    const shared = new t.InstancedMesh(this.geometry, this.material, 1);
    group.add(shared, new t.Mesh(this.geometry, this.material));
    try {
      if (compileWithTarget(r, group, camera, this.scene, getWarmTarget())) {
        const programs = programsOf(r, this.material);
        if (programs.length) this._queryPrograms = new Set(programs);
      }
    } finally {
      shared.dispose();
    }
  }

  /** Once per frame, before any isVisible() read. Resolves finished queries. */
  beginFrame(camera, armed, layer = 0) {
    this.frame += 1;
    this.camera = camera || null;
    const wasArmed = this.armed;
    this.armed = !!armed && !!camera && !this.forceOff;
    if (this._queryPrograms && !prunePending(this._queryPrograms)) this._queryPrograms = null;
    const layerChanged = this.layer !== layer;
    if (layerChanged) {
      this.layer = layer;
      this.group.layers.set(layer);
      for (const mesh of this.group.children) mesh.layers.set(layer);
    }
    if (camera) camera.getWorldPosition(this._camPos);
    // A teleport or camera cut can cross an occluder before results arrive.
    const jump = this.armed && wasArmed && this._lastPosition.distanceToSquared(this._camPos) > 8 * 8;
    this._lastPosition.copy(this._camPos);
    this._stationary = this.armed && wasArmed && !layerChanged && this._lastView.equals(camera.matrixWorld)
      && this._lastProjection.equals(camera.projectionMatrix);
    if (!this._stationary) this._viewEpoch++;
    if (camera) {
      this._lastView.copy(camera.matrixWorld);
      this._lastProjection.copy(camera.projectionMatrix);
    }
    this._groupIndex = 0;
    this.groupStats.boxes = this.groupStats.draws = 0;
    let hidden = 0, pending = 0;
    for (let i = this._groups.length - 1; i >= 0; i--) {
      const batch = this._groups[i];
      batch.mesh.visible = false;
      if (!batch.members.length && this.frame - batch.lastUsed > RETIRE_FRAMES) {
        this._disposeBatch(batch);
        this._groups.splice(i, 1);
        continue;
      }
      if (!batch.members.length) continue;
      // A skipped render must not strand members in an unissued batch.
      const passed = batch.queryPending ? this._poll(batch) : true;
      if (batch.queryPending) { pending++; continue; }
      for (const p of batch.members) {
        if (p.batch !== batch) continue;
        p.batch = null;
        if (passed && !p.visible) {
          // A grazing edge can pass the grouped query but fail the solo
          // one. Keep this group on solo tests until the camera moves.
          p.soloView = this._viewEpoch;
          stepProxyState(p, true, this.frame);
        }
      }
      batch.members.length = 0;
    }
    for (const [key, p] of this.proxies) {
      p.mesh.visible = false;
      if (p.queryPending) {
        const passed = this._poll(p);
        if (p.queryPending) pending++;
        else if (passed !== null) {
          stepProxyState(p, passed, this.frame);
          p.passes = passed ? Math.min(3, p.passes + 1) : 0;
        }
      }
      if (this.frame - p.lastWanted > RETIRE_FRAMES) {
        this._retire(key, p);
        continue;
      }
      if (!p.visible) hidden += 1;
    }
    if (this.armed !== wasArmed || layerChanged || jump) {
      // Invalidate every verdict including late results from the old view.
      this._armEpoch += 1;
      hidden = 0;
      for (const p of this.proxies.values()) {
        p.visible = true;
        p.occludedRun = p.passes = 0;
        p.batch = null;
      }
    }
    this._canGroup = this.groupHidden && this._stationary && hidden >= GROUP_SIZE;
    this.group.visible = this.armed;
    this.stats.proxies = this.proxies.size;
    this.stats.hidden = hidden;
    this.scenery?.begin();
    if (pending > this.stats.pendingMax) this.stats.pendingMax = pending;
  }

  _retire(key, p) {
    try { if (p.query) this.gl.deleteQuery(p.query); } catch (_) {}
    this.group.remove(p.mesh);
    this.proxies.delete(key);
  }

  _poll(p) {
    const gl = this.gl;
    let passed = true;
    try {
      if (gl.getQueryParameter(p.query, gl.QUERY_RESULT_AVAILABLE)) {
        const result = gl.getQueryParameter(p.query, gl.QUERY_RESULT);
        passed = result !== false && result !== 0;
      } else if (this.frame - p.issuedFrame <= RETIRE_FRAMES) {
        return null;
      } else {
        // A lost query must never leave a hidden object waiting indefinitely.
        gl.deleteQuery(p.query);
        p.query = null;
      }
    } catch (_) { /* fail open */ }
    p.queryPending = false;
    this.stats.resolved++;
    return p.issuedArmedEpoch === this._armEpoch ? passed : null;
  }

  _attachQuery(p) {
    const mesh = p.mesh;
    mesh.layers.set(this.layer);
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = 2147483000;
    mesh.raycast = () => {};
    mesh.visible = false;
    const self = this;
    mesh.onBeforeRender = function (renderer, scene, camera) {
      if (scene !== self.scene || camera !== self.camera || p.issuedFrame === self.frame || p.queryPending) return;
      const gl = self.gl;
      if (!p.query) { try { p.query = gl.createQuery(); } catch (_) { return; } }
      if (!p.query) return;
      try {
        gl.beginQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, p.query);
        p._open = true;
      } catch (_) { p._open = false; }
    };
    mesh.onAfterRender = function () {
      if (!p._open) return;
      p._open = false;
      try { self.gl.endQuery(self.gl.ANY_SAMPLES_PASSED_CONSERVATIVE); } catch (_) { return; }
      p.queryPending = true;
      p.issuedFrame = self.frame;
      p.issuedArmedEpoch = self._armEpoch;
      self.stats.issued += 1;
    };
    this.group.add(mesh);
  }

  _groupBox(p) {
    let batch = this._groups[this._groupIndex];
    // Don't reuse instance data or membership while the GPU is reading it.
    while (batch?.queryPending || batch?.members.length === GROUP_SIZE) {
      batch = this._groups[++this._groupIndex];
    }
    if (!batch) {
      const mesh = new this.THREE.InstancedMesh(this.geometry, this.material, GROUP_SIZE);
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(this.THREE.DynamicDrawUsage);
      batch = { mesh, members: [], query: null, queryPending: false, issuedFrame: -1 };
      this._attachQuery(batch);
      this._groups.push(batch);
    }
    const m = batch.mesh;
    if (!batch.members.length) {
      this.groupStats.draws++;
      batch.lastUsed = this.frame;
      // Camera-relative translations preserve precision at 40 km from origin.
      m.matrix.makeTranslation(this._camPos.x, this._camPos.y, this._camPos.z);
      m.matrixWorld.copy(m.matrix);
      m.instanceMatrix.needsUpdate = true;
      m.visible = true;
    }
    const e = this._relativeBox.copy(p.mesh.matrix).elements;
    e[12] -= this._camPos.x;
    e[13] -= this._camPos.y;
    e[14] -= this._camPos.z;
    m.setMatrixAt(batch.members.length, this._relativeBox);
    m.count = batch.members.push(p);
    this.groupStats.boxes++;
    p.batch = batch;
  }

  _disposeBatch(batch) {
    try { if (batch.query) this.gl.deleteQuery(batch.query); } catch (_) {}
    this.group.remove(batch.mesh);
    batch.mesh.dispose();
  }

  _proxy(key) {
    let p = this.proxies.get(key);
    if (!p) {
      p = {
        passes: 0, phase: this._nextPhase++ & 3, batch: null, soloView: -1,
        key, mesh: new this.THREE.Mesh(this.geometry, this.material),
        query: null, queryPending: false, issuedFrame: -1, issuedArmedEpoch: -1,
        visible: true, occludedRun: 0, lastWanted: this.frame, hideAfter: HIDE_AFTER, lastReveal: -Infinity,
      };
      this._attachQuery(p);
      this.proxies.set(key, p);
    }
    return p;
  }

  /**
   * Declare `key` a candidate this frame with an AC-or-three world AABB given as
   * (minX,minY,minZ,maxX,maxY,maxZ) in the MAIN SCENE's frame. Returns whether
   * the candidate should draw this frame.
   */
  want(key, minX, minY, minZ, maxX, maxY, maxZ) {
    if (!this.armed) return true;
    // ?occlusionCull=rigs: an interior cell is never a proxy — no box, no query.
    if (this.rigsOnly && isCellCandidateKey(key)) {
      this.stats.cellsSkipped += 1;
      return true;
    }
    if (this._queryPrograms !== null) {
      if (this._queryPrograms === undefined) {
        try { this._prepareQueries(this.camera); }
        catch (_) { this._queryPrograms = null; }
      }
      if (this._queryPrograms) return true;
    }
    const p = this._proxy(key);
    if (this.frame - p.lastWanted > 1) {
      // The proxy may have moved while out of the render set.
      p.visible = true;
      p.occludedRun = p.passes = 0;
      p.batch = null;
    }
    p.lastWanted = this.frame;
    const c = this._camPos;
    if (c.x > minX - NEAR_GUARD_M && c.x < maxX + NEAR_GUARD_M &&
        c.y > minY - NEAR_GUARD_M && c.y < maxY + NEAR_GUARD_M &&
        c.z > minZ - NEAR_GUARD_M && c.z < maxZ + NEAR_GUARD_M) {
      // Camera at/inside the box: never trust (or issue) a query.
      p.visible = true;
      p.occludedRun = 0;
      p.passes = 0;
      p.batch = null;
      this.stats.guarded += 1;
      return true;
    }
    // After three positive results, keep drawing the object but stagger
    // box queries across four frames. This can only delay a hide. A single
    // miss restores full cadence, including every frame while hidden.
    if (p.passes >= 3 && (this.frame & 3) !== p.phase) return true;
    if (p.queryPending || p.batch) return p.visible;
    const m = p.mesh;
    const sx = Math.max(maxX - minX, 0.05), sy = Math.max(maxY - minY, 0.05), sz = Math.max(maxZ - minZ, 0.05);
    const e = m.matrix.elements;
    e[0] = sx; e[1] = 0; e[2] = 0; e[3] = 0;
    e[4] = 0; e[5] = sy; e[6] = 0; e[7] = 0;
    e[8] = 0; e[9] = 0; e[10] = sz; e[11] = 0;
    e[12] = (minX + maxX) * 0.5; e[13] = (minY + maxY) * 0.5; e[14] = (minZ + maxZ) * 0.5; e[15] = 1;
    if (this._canGroup && !p.visible && p.occludedRun >= GROUP_AFTER && p.soloView !== this._viewEpoch) {
      this._groupBox(p);
      return false;
    }
    m.matrixWorld.copy(m.matrix); // group sits at the scene root, identity
    m.matrixWorldNeedsUpdate = false;
    m.visible = true;
    return p.visible;
  }

  dispose() {
    this.setScenery(false);
    try { this._canvas?.removeEventListener?.("webglcontextrestored", this._onRestored, false); } catch (_) {}
    for (const [key, p] of this.proxies) this._retire(key, p);
    for (const batch of this._groups) this._disposeBatch(batch);
    this._groups.length = 0;
    this.scene.remove(this.group);
    this.geometry.dispose();
    this.material.dispose();
  }
}

let _culler = null;

/** The scene's culler (lazily built), or null when the flag is off / no WebGL2. */
export function getOcclusionCuller(scene3d, THREE) {
  if (!FLAG || !scene3d?.renderer || !scene3d?.scene) return null;
  if (_culler && _culler.scene === scene3d.scene && _culler.renderer === scene3d.renderer) return _culler;
  const gl = scene3d.renderer.getContext?.();
  if (!gl || typeof gl.createQuery !== "function" || gl.ANY_SAMPLES_PASSED_CONSERVATIVE === undefined) return null;
  try {
    _culler = new OcclusionCuller(THREE, scene3d.renderer, scene3d.scene);
  } catch (_) {
    _culler = null;
    return null;
  }
  scene3d._occlusionCuller = _culler;
  if (typeof window !== "undefined") {
    try {
      window.__occlusionCull = {
        get enabled() { return !!_culler; },
        // "on" (cells + rigs) or "rigs" (?occlusionCull=rigs); the bench reads it.
        get mode() { return _culler ? (_culler.rigsOnly ? "rigs" : "on") : null; },
        get armed() { return !!_culler?.armed; },
        get scenery() { return !!_culler?.scenery; },
        set scenery(v) { _culler?.setScenery(!!v); },
        get sceneryStats() { return _culler?.scenery?.status() ?? null; },
        get off() { return !!_culler?.forceOff; },
        set off(v) { if (_culler) _culler.forceOff = !!v; },
        get groupHidden() { return !!_culler?.groupHidden; },
        get groupStats() { return _culler ? { ..._culler.groupStats } : null; },
        set groupHidden(v) { if (_culler) _culler.groupHidden = !!v; },
        get stats() { return _culler ? { ..._culler.stats, frame: _culler.frame } : null; },
        hiddenKeys() { return _culler ? [..._culler.proxies.values()].filter((p) => !p.visible).map((p) => p.key) : []; },
      };
    } catch (_) {}
  }
  return _culler;
}
