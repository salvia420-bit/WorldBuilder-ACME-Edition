// A material (for example the crystal in the wisp caves) can occur in
// dozens of *different* visible cells. The per-cell merges already use one
// common landblock origin. Join those vertex streams unchanged, then select
// the same spans three would have drawn for each camera. No new shaders or
// texture copies. The originals stay available for picking and camera rays.
import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { layoutOf } from "./cell_static_merge.js";
import { suppressLegacy, restoreLegacy } from "./gpu_batch/interior_batch.js";
import { noRaycast } from "./gpu_batch/raycast.js";

// Stay below the Uint16 primitive restart value. Limit duplicate geometry
// to one active dungeon, and build at most one group per frame.
const MAX_VERTICES = 65535;
const MAX_BYTES = 4 * 1024 * 1024;
const MIN_MEMBERS = 3;
let indices;

function eligible(mesh) {
  if (!mesh.userData?.isCellStaticMerged || !mesh.visible || !mesh.frustumCulled ||
      mesh.layers.mask !== 2 || mesh.boundingSphere !== undefined || mesh.renderOrder ||
      mesh.quaternion.w !== 1 || mesh.scale.x !== 1 || mesh.scale.y !== 1 || mesh.scale.z !== 1 ||
      mesh.customDepthMaterial || mesh.customDistanceMaterial ||
      mesh.onBeforeRender !== THREE.Mesh.prototype.onBeforeRender ||
      mesh.onBeforeShadow !== THREE.Mesh.prototype.onBeforeShadow) return false;
  const m = mesh.material, g = mesh.geometry;
  return m?.isMaterial && m.visible && !m.transparent && !m.wireframe && !m.transmission &&
    m.depthWrite && m.depthTest && m.colorWrite && !m.stencilWrite &&
    g?.userData.__cellStaticMerged && g.boundingSphere && !g.index && !g.groups.length &&
    g.drawRange.start === 0 && g.drawRange.count === Infinity &&
    g.attributes.position.count <= MAX_VERTICES;
}

// Each shadow cascade and the colour pass can see different members in the
// same frame. Three binds the index *after* onBeforeRender / onBeforeShadow.
// Reuse the last compacted index when the visibility bits did not change.
function selectSpans(draw, camera, shadow) {
  const { mesh, members, sphere, projection, frustum } = draw;
  frustum.setFromProjectionMatrix(projection.multiplyMatrices(
    camera.projectionMatrix, camera.matrixWorldInverse), camera.coordinateSystem, camera.reversedDepth);
  let dirty = false;
  for (const row of members) {
    const m = row.mesh;
    const show = row.cell.visible && m.visible && (!shadow || m.castShadow) &&
      frustum.intersectsSphere(sphere.copy(m.geometry.boundingSphere).applyMatrix4(mesh.matrixWorld));
    if (row.draw !== show) {
      row.draw = show;
      dirty = true;
    }
  }
  if (!dirty) return;
  const g = mesh.geometry, index = g.index;
  let count = 0;
  for (const row of members) {
    if (!row.draw) continue;
    index.array.set(indices.subarray(row.first, row.first + row.count), count);
    count += row.count;
  }
  // As in draw_exec's DEGEN range, three r184 returns before binding
  // the VAO for a negative count. A zero count still submits a GL draw.
  g.setDrawRange(0, count || -1);
  if (count) {
    index.clearUpdateRanges();
    index.addUpdateRange(0, count);
    index.needsUpdate = true;
  }
}

function join(state, batch) {
  const { members, bytes, count } = batch;
  // A candidate can spend a few frames waiting for its turn.
  if (members.some(r => r.mesh.parent !== r.cell || !eligible(r.mesh) ||
      r.mesh.geometry !== r.geometry || r.mesh.material !== batch.material)) return;
  const g = mergeGeometries(members.map(r => r.geometry));
  if (!g) return;
  if (!indices) indices = Uint16Array.from({ length: MAX_VERTICES }, (_, i) => i);
  g.setIndex(new THREE.BufferAttribute(new Uint16Array(count), 1).setUsage(THREE.DynamicDrawUsage));
  g.setDrawRange(0, -1);
  g.computeBoundingSphere();
  const first = members[0].mesh;
  const mesh = new THREE.Mesh(g, first.material);
  mesh.name = "cellstatic-group-" + first.material.id;
  mesh.position.copy(first.position);
  mesh.layers.mask = first.layers.mask;
  mesh.receiveShadow = first.receiveShadow;
  mesh.raycast = noRaycast;
  const draw = {
    members, mesh, sphere: new THREE.Sphere(), projection: new THREE.Matrix4(), frustum: new THREE.Frustum(),
    release() {
      // Cell removal can happen between visibility ticks (park or evict).
      if (!state.draws.delete(draw)) return;
      mesh.removeEventListener("removed", draw.release);
      for (const r of members) {
        r.cell.removeEventListener("removed", draw.release);
        r.mesh.removeEventListener("removed", draw.release);
        restoreLegacy(r.mesh);
      }
      mesh.removeFromParent();
      g.dispose();
      state.bytes -= bytes;
      state.dirty = true;
    },
  };
  mesh.onBeforeRender = (r, s, camera) => selectSpans(draw, camera, false);
  mesh.onBeforeShadow = (r, o, c, light) =>
    selectSpans(draw, light, !mesh.receiveShadow || r.shadowMap.type !== THREE.VSMShadowMap);
  state.draws.add(draw);
  mesh.addEventListener("removed", draw.release);
  state.bytes += bytes;
  for (const r of members) {
    suppressLegacy(r.mesh);
    r.cell.addEventListener("removed", draw.release);
    r.mesh.addEventListener("removed", draw.release);
  }
  state.root.add(mesh);
}

function plan(state) {
  const groups = new Map(), batches = [];
  for (const cell of state.visible.values()) {
    for (const mesh of cell.children) {
      if (!eligible(mesh)) continue;
      const g = mesh.geometry, count = g.attributes.position.count;
      const key = [mesh.material.id, mesh.receiveShadow, layoutOf(g), ...mesh.position].join("|");
      let batch = groups.get(key);
      if (!batch || batch.count + count > MAX_VERTICES) {
        batch = { material: mesh.material, count: 0, bytes: 0, members: [] };
        groups.set(key, batch);
        batches.push(batch);
      }
      batch.members.push({ cell, mesh, geometry: g, first: batch.count, count, draw: false });
      batch.count += count;
      batch.bytes += count * 2;
      for (const a of Object.values(g.attributes)) batch.bytes += a.array.byteLength;
    }
  }
  return batches.filter(b => b.members.length >= MIN_MEMBERS)
    .sort((a, b) => a.members.length - b.members.length);
}

function releaseAll(state) {
  for (const draw of state.draws) draw.release();
  state.pending = [];
  state.visible.clear();
}

// Only sealed dungeons with the normal cell layer and no other owner of
// the per-cell draws. The visible set is the final one after portal culling.
export function syncCellStaticGroups(scene, viewerCell, visible, enabled) {
  const lb = (viewerCell & 0xffff0000) >>> 0;
  const generation = scene.envCellBuildGen?.get(lb);
  const ready = enabled && scene.envCellLoadedLbs?.has(lb);
  let state = scene._cellStaticGroups;
  if (state && (!ready || state.lb !== lb || state.generation !== generation || state.root !== scene.cellsGroup)) {
    releaseAll(state);
    state = scene._cellStaticGroups = null;
  }
  if (!ready) return;
  if (!state) {
    state = scene._cellStaticGroups = {
      lb, generation, root: scene.cellsGroup, bytes: 0, draws: new Set(), visible: new Map(),
      pending: [], dirty: true,
    };
  }
  if (state.failed) return;

  let size = 0;
  for (const id of visible) {
    if (((id & 0xffff0000) >>> 0) !== lb) continue;
    const cell = scene.cellContainers3d.get(id);
    if (!cell?.visible || cell.parent !== state.root || !cell.userData.isEnvCell) continue;
    size++;
    if (state.visible.get(id) !== cell) {
      state.visible.set(id, cell);
      state.dirty = true;
    }
  }
  if (size !== state.visible.size) {
    for (const [id, cell] of state.visible) {
      if (!visible.has(id) || !cell.visible || cell.parent !== state.root) state.visible.delete(id);
    }
    state.dirty = true;
  }

  try {
    if (state.dirty) {
      state.pending = plan(state);
      state.dirty = false;
    }
    while (state.pending.length) {
      const next = state.pending.pop();
      if (next.bytes + state.bytes > MAX_BYTES) continue;
      join(state, next);
      break;
    }
    for (const draw of state.draws) {
      let any = false, cast = false;
      for (const row of draw.members) {
        if (row.mesh.material !== draw.mesh.material || row.mesh.geometry !== row.geometry ||
            row.mesh.layers.mask !== draw.mesh.layers.mask || row.mesh.receiveShadow !== draw.mesh.receiveShadow ||
            row.mesh.material.transparent || row.mesh.material.wireframe) {
          any = false;
          break;
        }
        if (!row.cell.visible || !row.mesh.visible) continue;
        any = true;
        if (row.mesh.castShadow) cast = true;
      }
      if (any) draw.mesh.castShadow = cast;
      else draw.release();
    }
  } catch (err) {
    releaseAll(state);
    state.failed = true;
    console.warn("[cellStaticGroups] using per-cell draws", err);
  }
}
