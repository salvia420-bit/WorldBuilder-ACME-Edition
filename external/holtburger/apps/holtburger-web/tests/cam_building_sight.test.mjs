// Exercise real AC-scale coordinates and the actual follow-camera clip chain.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three";
import { buildingSightlineT, cellSightlineT, registerBuildingShell } from "../scene3d/camera_buildings.js";

globalThis.location = { search: "" };
globalThis.window = globalThis;
const events = new EventTarget();
for (const k of ["addEventListener", "removeEventListener", "dispatchEvent"]) {
  globalThis[k] = events[k].bind(events);
}
globalThis.document = new EventTarget();
const { CameraSwitcher } = await import("../scene3d/camera.js");

function fixture({
  material = {}, indexed = true, id = 0x01000bfe, yaw = 0,
  // One roof triangle over the Nanto South depot, relative to its building.
  verts = [-9.75, 7.25, 3.55, 10, 7.5, 2.5, -10, 7.5, 2.5],
} = {}) {
  const group = new THREE.Group(), part = new THREE.Group();
  group.userData.modelId = id;
  group.position.set(43740, 10692, 104);
  group.rotation.z = yaw;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(verts, 3));
  if (indexed) geometry.setIndex([0, 1, 2]);
  part.add(new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, ...material })));
  group.add(part);
  registerBuildingShell(group);
  part.clear(); // As after flattening for the atlas. No material cache.
  const scene = { buildingMap3d: new Map([[1, group]]), buildingsGroup: new THREE.Group() };
  return { scene, group, geometry };
}

const pivot = [43747.1, 10704.2, 105.532], eye = [43747.1, 10698.467978, 106.804821];
const distance = Math.hypot(...eye.map((v, i) => v - pivot[i]));
const cast = (s) => buildingSightlineT(s, ...pivot, ...eye, 0.3);

test("the rendered eave stops the eye after the mesh is batched", () => {
  for (const indexed of [false, true]) {
    const t = cast(fixture({ indexed }).scene);
    assert.ok(Math.abs(t + 0.3 / distance - 0.82327) < 1e-4, String(t));
  }
});

test("yaw, sidedness and a gap inside the bounding sphere", () => {
  // Local x=5 plane faces -x. After rotation it faces -y.
  const wall = { yaw: Math.PI / 2, verts: [5, -3, 0, 5, -3, 4, 5, 3, 0] };
  const beam = (side, x = 43741) => buildingSightlineT(
    fixture({ ...wall, material: { side } }).scene, x, 10692, 105, x, 10702, 105, 0.3,
  );
  assert.ok(Math.abs(beam(THREE.FrontSide) - 0.47) < 1e-9);
  assert.equal(beam(THREE.BackSide), null);
  assert.equal(beam(THREE.DoubleSide, 43738), null);
});

test("skip translucent and masked faces, setups, hidden and parked buildings", () => {
  for (const material of [
    { transparent: true }, { alphaTest: 0.1 }, { alphaHash: true }, { opacity: 0.8 },
    { wireframe: true }, { visible: false }, { colorWrite: false },
  ]) assert.equal(cast(fixture({ material }).scene), null);
  assert.equal(cast(fixture({ id: 0x02000bfe }).scene), null);
  const { scene, group } = fixture();
  for (const obj of [group, scene.buildingsGroup]) {
    obj.visible = false;
    assert.equal(cast(scene), null);
    obj.visible = true;
  }
  scene.buildingMap3d.delete(1);
  assert.equal(cast(scene), null);
  scene.buildingMap3d.set(1, group);
  assert.ok(cast(scene) > 0);
});

test("empty scenes, released buffers and zero-length booms fail open", () => {
  assert.equal(cast(null), null);
  const { scene, geometry } = fixture();
  assert.equal(buildingSightlineT(scene, ...pivot, ...pivot, 0.3), null);
  geometry.index.array = null;
  assert.equal(cast(scene), null);
  geometry.deleteAttribute("position");
  assert.equal(cast(scene), null);
});

test("outdoor correction only shortens the boom remaining after physics", () => {
  const c = Object.assign(Object.create(CameraSwitcher.prototype), {
    scene3d: fixture().scene, _camRetailSphereOn: true, _camBuildingSightOn: true,
  });
  const p = { x: pivot[0], y: pivot[1], z: pivot[2] - 1.5 };
  const clip = (opts = {}) => {
    const e = c._clipCameraAgainstWorld(p, ...eye, {
      landblockId: 0xe3370037, indoor: false, handle: {}, ...opts,
    }, false);
    return Math.hypot(e.x - pivot[0], e.y - pivot[1], e.z - pivot[2]);
  };
  assert.ok(Math.abs(clip() - (cast(c.scene3d) * distance - 0.02)) < 1e-5);
  assert.ok(Math.abs(clip({ handle: { sweepSphereAgainstStatics: () => ({ t: 0.28 }) } }) -
    (0.28 * distance - 0.02)) < 1e-5);
  assert.equal(clip({ indoor: true }), distance);
  assert.equal(clip({ landblockId: 0xe3370108 }), distance);
  c._camBuildingSightOn = false;
  assert.equal(clip(), distance);
});

const cellId = 0x8ffe03c9;
function chamber() {
  const cellsGroup = new THREE.Group(), cell = new THREE.Group();
  cellsGroup.rotation.x = -Math.PI / 2;
  cellsGroup.add(cell);
  const scene = { cellsGroup, cellContainers3d: new Map([[cellId, cell]]) };
  const add = (x, z, options = {}) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.5, 2, 0.2),
      new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, ...options }));
    mesh.position.set(16100 + x, 38058, z);
    mesh.userData.isCellStaticMerged = true;
    mesh.layers.set(1);
    cell.add(mesh);
    cellsGroup.updateMatrixWorld(true);
    return mesh;
  };
  const probe = (ids = [cellId]) => cellSightlineT(scene, ids, 16100, 38058, 1.5, 16106, 38058, 1.5, 0.3);
  return { scene, cell, add, probe };
}

test("indoor props use the nearest opaque contact on the pivot or the sphere's lower edge", () => {
  const { add, probe } = chamber();
  const first = add(2, 1.2);
  const second = add(4, 1.5);
  add(1, 1.85);
  add(1, 0.65);
  assert.ok(Math.abs(probe() * 6 - 1.45) < 1e-5);
  first.visible = false;
  assert.ok(Math.abs(probe() * 6 - 3.45) < 1e-5);
  second.position.y += 3;
  second.updateMatrixWorld();
  assert.equal(probe(), null);
});

test("indoor camera considers visible props and individual material groups on the live cell list", () => {
  const { add, probe, cell, scene } = chamber();
  for (const material of [
    { transparent: true }, { alphaTest: 0.2 }, { alphaHash: true }, { opacity: 0.92 },
    { wireframe: true }, { visible: false }, { colorWrite: false },
  ]) add(1, 1.5, material);
  const prop = add(3, 1.5);
  prop.userData = {};
  assert.equal(probe(), null);
  prop.userData.isCellStatic = true;
  const opaque = prop.material;
  prop.material = Array(6).fill(new THREE.MeshBasicMaterial({ transparent: true }));
  assert.equal(probe(), null);
  prop.material[1] = opaque; // negative X face
  prop.boundingSphere = new THREE.Sphere(new THREE.Vector3(1e6, 0, 0), 0);
  assert.ok(Math.abs(probe(new Int32Array([cellId])) * 6 - 2.45) < 1e-5);
  assert.equal(probe([cellId + 1]), null);
  for (const group of [scene.cellsGroup, cell]) {
    group.visible = false;
    assert.equal(probe(), null);
    group.visible = true;
  }
  prop.geometry.index.array = null;
  assert.equal(probe(), null);
});

test("cell sightline only shortens the indoor boom left by earlier physics sweeps", () => {
  const { add, scene } = chamber();
  add(3, 1.5);
  const c = Object.assign(Object.create(CameraSwitcher.prototype), {
    scene3d: scene, _camRetailSphereOn: true, _camCellSightOn: true, _camIndoorObjectsOn: true,
  });
  const clip = (indoor, hit) => c._clipCameraAgainstWorld(
    { x: 16100, y: 38058, z: 0 }, 16106, 38058, 1.5,
    { indoor, landblockId: cellId, handle: {
      getRenderSet: () => [cellId], sweepSphereAgainstCellMesh: () => hit,
    } }, false,
  ).x - 16100;
  assert.ok(Math.abs(clip(true) - 2.43) < 1e-6);
  assert.ok(Math.abs(clip(true, { t: 0.25 }) - 1.48) < 1e-6);
  assert.equal(clip(false), 6);
  c._camCellSightOn = false;
  assert.equal(clip(true), 6);
  c._camCellSightOn = true;
  c._camIndoorObjectsOn = false;
  assert.equal(clip(true), 6);
});

test("merged triangle runs match Mesh.raycast for either face and a translated, rotated room", () => {
  const { scene, add } = chamber();
  const mesh = add(2.7, 1.4);
  const boxes = [];
  for (let i = 0; i < 21; i++) {
    const box = new THREE.BoxGeometry(0.75, 0.6, 1).toNonIndexed();
    box.translate(i * .38, Math.sin(i * 1.37) * 3, Math.cos(i * .6) * .9);
    boxes.push(...box.attributes.position.array);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(boxes, 3));
  g.computeBoundingSphere();
  g.computeBoundingBox();
  mesh.geometry = g;
  let hits = 0;
  for (const side of [THREE.FrontSide, THREE.BackSide, THREE.DoubleSide]) {
    mesh.material.side = side;
    for (let i = 0; i < 80; i++) {
      mesh.rotation.z = Math.sin(i) * .25;
      mesh.updateMatrixWorld();
      const yaw = (i - 40) * .035;
      const query = () => cellSightlineT(scene, [cellId], 16100, 38058, 1.5,
        16100 + 8 * Math.cos(yaw), 38058 + 8 * Math.sin(yaw), 1.5 + Math.sin(i * .4), .3);
      g.userData.__cellStaticMerged = false;
      const expected = query();
      g.userData.__cellStaticMerged = true;
      const actual = query();
      if (expected === null) assert.equal(actual, null);
      else {
        hits++;
        assert.ok(actual != null && Math.abs(expected - actual) < 1e-8, [side, i, expected, actual].join(","));
      }
    }
  }
  assert.ok(hits > 50);
});
