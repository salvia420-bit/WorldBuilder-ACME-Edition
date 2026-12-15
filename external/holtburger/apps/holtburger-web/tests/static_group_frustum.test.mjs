import assert from "node:assert/strict";
import * as THREE from "three";
import {
  armStaticBatchXDefaults, __resetStatBatchXForTest, __setStaticEarlyOutForTest,
  consolidateStaticSingletonsCrossLb, evictStaticBatchXForLb, tickStatBatchXOptimize,
  parkStaticBatchXForLb, unparkStaticBatchXForLb,
} from "../scene3d/static_batch_x.js";
import { evalWindSwayGpuVertex, windDisplacementLimit } from "../scene3d/vfx/components/windSwayGpu.js";

__resetStatBatchXForTest();
armStaticBatchXDefaults(true);
__setStaticEarlyOutForTest(true);
const staticsGroup = new THREE.Group();
const scene = { staticsGroup };
const mat = new THREE.MeshStandardMaterial();
const geo = new THREE.BoxGeometry(2, 2, 2);
const lbA = 0x96960000 >>> 0;
const lbB = 0x97970000 >>> 0;
function feed(lb, xs) {
  const nodes = xs.map((x) => {
    const node = new THREE.Mesh(geo, mat);
    node.userData = { surfaceDid: 0x0800002d, landblockId: lb };
    node.position.x = x;
    return node;
  });
  assert.equal(consolidateStaticSingletonsCrossLb(nodes, scene, lb).out.length, 0);
  staticsGroup.updateMatrixWorld(true);
}
function view(x) {
  const cam = new THREE.OrthographicCamera(-2, 2, 2, -2, 0.2, 50);
  cam.position.set(x, 0, 25);
  cam.updateMatrixWorld(true);
  return new THREE.Frustum().setFromProjectionMatrix(
    new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse),
  );
}

feed(lbA, [-24, 24]);
const bm = staticsGroup.children[0];
const centre = view(0);
const near = view(-24);
assert.ok(centre.intersectsObject(bm)); // the outer sphere spans the gap
assert.equal(bm.hbIntersectsFrustum(centre), false);
assert.ok(bm.hbIntersectsFrustum(near));
const list = bm._multiDrawCount;
const cache = bm.userData.__sphereCache;
assert.equal(bm.hbIntersectsFrustum(centre), false);
assert.equal(cache, bm.userData.__sphereCache);
assert.equal(bm._multiDrawCount, list);
assert.equal(bm.hbIntersectsFrustum(view(-20.24)), true); // nearly tangent
assert.equal(bm.hbIntersectsFrustum(view(-20.1)), false);
bm.perObjectFrustumCulled = true;
assert.ok(bm.hbIntersectsFrustum(centre));
bm.perObjectFrustumCulled = false;
bm.sortObjects = true;
assert.ok(bm.hbIntersectsFrustum(centre));
bm.sortObjects = false;
bm.material.displacementMap = new THREE.Texture();
assert.ok(bm.hbIntersectsFrustum(centre));
bm.material.displacementMap = null;

const user = bm.material.userData;
user.__vfxSetKey = "deformation.unknown";
assert.ok(bm.hbIntersectsFrustum(centre));
user.__vfxSetKey = "deformation.windSwayGpu";
assert.ok(bm.hbIntersectsFrustum(centre)); // shader not compiled
bm.material.__windDisplacement = 2;
assert.equal(bm.hbIntersectsFrustum(centre), false);
assert.ok(bm.hbIntersectsFrustum(view(-19)));
user.__vfxSetKey += ",deformation.unknown";
assert.ok(bm.hbIntersectsFrustum(centre));
delete user.__vfxSetKey;
bm.matrixWorld.elements[1] = 0.25;
assert.ok(bm.hbIntersectsFrustum(centre));
bm.matrixWorld.identity();

feed(lbB, [0, 32]);
assert.equal(staticsGroup.children.length, 1);
assert.ok(bm.hbIntersectsFrustum(centre));
parkStaticBatchXForLb(lbB);
assert.ok(bm.hbIntersectsFrustum(centre)); // even parked members are included
unparkStaticBatchXForLb(lbB);
evictStaticBatchXForLb(lbB);
assert.equal(bm.hbIntersectsFrustum(centre), false);
tickStatBatchXOptimize();
assert.equal(bm.hbIntersectsFrustum(centre), false);
feed(lbB, [1, 48]);
assert.ok(bm.hbIntersectsFrustum(centre)); // reusing deleted slots

const temp = new THREE.Matrix4();
const ref = new THREE.Sphere();
let kept = 0;
let skipped = 0;
for (let i = 0; i < 1200; ++i) {
  bm.matrixWorld.makeRotationFromEuler(new THREE.Euler(-1.57, i * 0.023, i * 0.011));
  bm.matrixWorld.scale(new THREE.Vector3(0.3 + i % 7, 1, -1.5));
  // Compose the moving parent with the static group's own translation.
  bm.matrixWorld.setPosition(38000, 25, -32000).multiply(bm.matrix);
  const camera = new THREE.PerspectiveCamera(35 + i % 30, 16 / 9, 0.1, 650);
  camera.position.set(38010, 31, -31957);
  camera.rotation.set(-0.1, i * 0.021, 0);
  camera.updateMatrixWorld(true);
  const f = new THREE.Frustum().setFromProjectionMatrix(
    temp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
  );
  const visible = bm.hbIntersectsFrustum(f);
  let reference = false;
  bm._instanceInfo.forEach((slot, index) => {
    if (!slot.active) return;
    bm.getMatrixAt(index, temp);
    bm.getBoundingSphereAt(slot.geometryIndex, ref);
    ref.applyMatrix4(temp).applyMatrix4(bm.matrixWorld);
    reference ||= f.intersectsSphere(ref);
  });
  if (reference) assert.ok(visible);
  if (visible) kept++; else skipped++;
}
assert.ok(kept > 100 && skipped > 100);
evictStaticBatchXForLb(lbB);
evictStaticBatchXForLb(lbA);

// At the far side of the map adjacent millimetres alias in a world-space
// float32 matrix. The regional transform must preserve their separation,
// the original singleton TRS, and the parent's rotation into Three space.
{
  const lb = 0xE9F40000 >>> 0;
  const x = 233 * 192 + 96;
  const y = 244 * 192 + 96;
  const root = new THREE.Group();
  root.rotation.x = -Math.PI / 2;
  const placements = [0, 0.001].map((d) => {
    const node = new THREE.Mesh(geo, mat);
    node.userData = { surfaceDid: 0x0800002d, landblockId: lb };
    node.position.set(x + d, y - d, 20.75);
    node.rotation.z = 0.78;
    node.scale.set(1, 1.5, 0.8);
    node.updateMatrix();
    return node;
  });
  assert.equal(Math.fround(x), Math.fround(x + 0.001));
  const originals = placements.map(n => n.matrix.clone());
  const output = consolidateStaticSingletonsCrossLb(placements, { staticsGroup: root }, lb);
  assert.equal(output.out.length, 0);
  assert.equal(root.children.length, 1);
  root.updateMatrixWorld(true);
  const batch = root.children[0];
  const corners = placements.map((node, i) => {
    assert.ok(node.matrix.equals(originals[i]));
    batch.getMatrixAt(i, temp);
    const local = new THREE.Vector3(0.9, 0.75, 1);
    const expected = local.clone().applyMatrix4(originals[i]).applyMatrix4(root.matrixWorld);
    const corner = local.applyMatrix4(temp).applyMatrix4(batch.matrixWorld);
    assert.ok(corner.distanceTo(expected) < 0.00008);
    return corner;
  });
  for (const axis of ["x", "z"]) {
    assert.ok(Math.abs(corners[1][axis] - corners[0][axis] - 0.001) < 0.00008);
  }
  evictStaticBatchXForLb(lb);
}

// A metre offset stored in a tile is float32. Adding the landblock in
// JS, converting to a relative float32 and adding back the origin in the
// shader must give the same wind/fade inputs as a direct world translation.
function checkWorldOrigin(x, scenerySupportsInstancedRuns, span) {
  const y = 255 - x, lb = ((x << 24) | (y << 16)) >>> 0;
  const root = new THREE.Group();
  const nodes = Array.from({ length: 96 }, (_, i) => {
    const n = new THREE.Mesh(geo, mat);
    n.position.set(x * 192 + Math.fround((i * 85.017615271) % 192),
                   y * 192 + Math.fround((i * 137.33259) % 192), 6);
    return n;
  });
  root.userData.scenerySupportsInstancedRuns = scenerySupportsInstancedRuns;
  const scene = { staticsGroup: root };
  assert.equal(consolidateStaticSingletonsCrossLb(nodes, scene, lb).out.length, 0);
  const [group] = root.children;
  const origin = k => k < span ? 0 : (Math.floor(k / span) + 0.5) * span * 192;
  assert.equal(group.position.x, origin(x));
  assert.equal(group.position.y, origin(y));
  for (const [i, node] of nodes.entries()) {
    group.getMatrixAt(i, temp);
    for (const axis of ["x", "y"]) {
      const v = temp.elements[axis === "x" ? 12 : 13] + group.position[axis];
      assert.equal(Math.fround(v), Math.fround(node.position[axis]));
      assert.ok(Math.abs(v - node.position[axis]) < 0.00008);
    }
  }
  evictStaticBatchXForLb(lb);
}

for (const x of [0, 1, 3, 7, 8, 11, 43, 88, 129, 169, 218, 233, 255]) {
  checkWorldOrigin(x, false, 3);
  checkWorldOrigin(x, true, 8);
  mat.transparent = true;
  checkWorldOrigin(x, true, 3);
  mat.transparent = false;
  mat.depthWrite = false;
  checkWorldOrigin(x, true, 3);
  mat.depthWrite = true;
  mat.depthTest = false;
  checkWorldOrigin(x, true, 3);
  mat.depthTest = true;
}

for (const amp of [0, 0.01, 0.03, 0.12, -0.14]) {
  for (const flutter of [-0.2, 0, 0.3, 2.4]) {
    const limit = windDisplacementLimit(amp, flutter);
    for (let i = 0; i < 2000; ++i) {
      const p = { x: 8 * Math.sin(i * 1.23), y: 6 * Math.sin(i * 0.89), z: Math.abs(73 * Math.sin(i * 0.123)) };
      const q = evalWindSwayGpuVertex(p, { uWindAmp: amp, uWindFlutter: flutter, uTime: i * 0.091 }, i * 0.372);
      assert.ok(Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z) <= limit + 1e-8);
    }
  }
}
console.log("static group frustum passed", kept, skipped);
