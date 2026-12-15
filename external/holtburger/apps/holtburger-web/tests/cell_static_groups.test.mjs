import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three";
import { syncCellStaticGroups } from "../scene3d/cell_static_groups.js";
import { ibSentinel } from "../scene3d/gpu_batch/interior_batch.js";

const lb = 0x8ffe0000;
function dungeon() {
  const cells = new Map(), visible = new Set();
  const scene = { cellsGroup: new THREE.Group(), cellContainers3d: cells,
    envCellLoadedLbs: new Set([lb]), envCellBuildGen: new Map([[lb, 1]]) };
  const mat = new THREE.MeshBasicMaterial();
  function add(x, material = mat) {
    const id = lb + 256 + cells.size;
    const cell = new THREE.Group();
    cell.userData = { isEnvCell: true, cellId: id };
    scene.cellsGroup.add(cell);
    cells.set(id, cell);
    visible.add(id);
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute([x-1,-1,0, x+1,-1,0, x,1,0], 3));
    g.computeBoundingSphere();
    g.userData.__cellStaticMerged = true;
    const mesh = new THREE.Mesh(g, material);
    mesh.userData.isCellStaticMerged = true;
    mesh.layers.set(1);
    mesh.position.set(32768, 16, -35000);
    mesh.castShadow = mesh.receiveShadow = true;
    cell.add(mesh);
    cell.updateMatrixWorld();
    return mesh;
  }
  function tick(enabled = true) {
    syncCellStaticGroups(scene, lb + 256, visible, enabled);
    scene.cellsGroup.updateMatrixWorld();
    return Array.from(scene._cellStaticGroups?.draws ?? [], d => d.mesh);
  }
  const camera = (x, range = 3) => {
    const cam = new THREE.OrthographicCamera(-range, range, 4, -4, 0.1, 20);
    cam.position.set(32768 + x, 16, -34995);
    cam.updateMatrixWorld();
    return cam;
  };
  return { scene, tick, add, visible, mat, camera };
}

test("same vertices, distinct frusta and shadow masks in one frame", () => {
  const { add, tick, visible, camera } = dungeon();
  const first = add(0), middle = add(10), last = add(20);
  middle.castShadow = false;
  const [mesh] = tick();
  const g = mesh.geometry;
  const read = () => Array.from(g.index.array.slice(0, Math.max(0, g.drawRange.count)));
  const view = camera(0), all = camera(10, 15), shadow = { shadowMap: { type: THREE.PCFShadowMap } };
  assert.deepEqual(mesh.position, first.position);
  assert.deepEqual(Array.from(g.attributes.position.array), [first, middle, last]
    .flatMap(m => Array.from(m.geometry.attributes.position.array)));
  mesh.onBeforeRender(null, null, view);
  assert.deepEqual(read(), [0, 1, 2]);
  mesh.onBeforeShadow(shadow, mesh, view, all);
  assert.deepEqual(read(), [0, 1, 2, 6, 7, 8]);
  mesh.onBeforeRender(null, null, all);
  assert.deepEqual(read(), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  const version = g.index.version;
  mesh.onBeforeRender(null, null, all);
  assert.equal(g.index.version, version);
  middle.parent.visible = false;
  visible.delete(middle.parent.userData.cellId);
  tick();
  mesh.onBeforeRender(null, null, camera(10));
  assert.deepEqual(read(), []);
  assert.ok(g.drawRange.count < 0, "an empty camera selection must bypass drawElements");
  mesh.onBeforeRender(null, null, all);
  assert.deepEqual(read(), [0, 1, 2, 6, 7, 8]);
  assert.equal(middle.boundingSphere, ibSentinel());
  // Picking continues to hit the actual mesh exactly once.
  const ray = new THREE.Raycaster(view.position, new THREE.Vector3(0, 0, -1));
  ray.layers.enableAll();
  assert.deepEqual(ray.intersectObjects([first, mesh]).map(h => h.object), [first]);
});

test("parking, leaving the dungeon or replacing a build frees geometry and restores each source", () => {
  for (const why of ["park", "leave", "evict", "hide", "drop"]) {
    const { add, scene, tick, visible } = dungeon();
    const sources = [add(0), add(1), add(2)];
    const [draw] = tick();
    assert.ok(scene._cellStaticGroups.bytes > 0);
    let disposed = 0;
    draw.geometry.addEventListener("dispose", () => disposed++);
    if (why === "park") sources[1].parent.removeFromParent();
    if (why === "drop") sources[2].removeFromParent();
    if (why === "leave") tick(false);
    if (why === "evict") {
      scene.envCellLoadedLbs.clear();
      tick();
    }
    if (why === "hide") {
      visible.clear();
      for (const m of sources) m.parent.visible = false;
      tick();
    }
    assert.equal(disposed, 1, why);
    assert.equal(draw.parent, null);
    assert.equal(scene._cellStaticGroups?.bytes ?? 0, 0);
    for (const m of sources) assert.equal(m.boundingSphere, undefined);
  }
});

test("unloaded and ungroupable props keep their normal draws", () => {
  const { add, scene, tick } = dungeon();
  const glass = new THREE.MeshBasicMaterial({ transparent: true });
  const a = add(0), b = add(2), c = add(4);
  const others = [add(6, glass), add(8, glass), add(10, glass), add(12), add(14), add(16)];
  others[3].layers.set(3);
  others[4].geometry.setDrawRange(0, 0);
  others[5].onBeforeRender = () => {};
  scene.envCellLoadedLbs.clear();
  assert.equal(tick().length, 0);
  scene.envCellLoadedLbs.add(lb);
  const [draw] = tick();
  for (const m of others) assert.equal(m.boundingSphere, undefined);
  assert.equal(draw.geometry.attributes.position.count, 9);
  for (const m of [a,b,c]) assert.equal(m.boundingSphere, ibSentinel());
  scene.envCellBuildGen.set(lb, 2);
  assert.notEqual(tick()[0], draw);
  assert.equal(draw.parent, null);
});

test("a material replacement and an externally removed draw both restore the sources", () => {
  const { add, tick } = dungeon();
  const meshes = [add(0), add(1), add(2), add(3)];
  const [first] = tick();
  meshes[0].material = new THREE.MeshBasicMaterial({ transparent: true });
  assert.deepEqual(tick(), []);
  assert.equal(first.parent, null);
  assert.ok(meshes.every(m => m.boundingSphere === undefined));
  const [replacement] = tick();
  assert.equal(replacement.geometry.attributes.position.count, 9);
  replacement.removeFromParent();
  assert.ok(meshes.every(m => m.boundingSphere === undefined));
});
