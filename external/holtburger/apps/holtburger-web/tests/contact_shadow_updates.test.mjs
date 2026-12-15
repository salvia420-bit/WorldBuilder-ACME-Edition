import assert from "node:assert/strict";
import * as THREE from "three";
import { publishViewerCell, resetViewerCell } from "../scene3d/viewer_cell.js";
import { WeenieContactShadows } from "../scene3d/weenie_contact_shadows.js";

const make = (guid, x) => ({
  guid, parts: [{}], meta: { itemType: 0x10 }, root: { position: new THREE.Vector3(x, 20, 0) },
  _currentCellId: 0x100,
});
const scene = { worldRoot: new THREE.Group(), camera: { position: new THREE.Vector3(20, 1, -20) } };
const shadows = new WeenieContactShadows(scene);
const em = { entityMap: new Map([1, 2, 3, 4].map(i => [i, make(i, 18 + i)])) };
const m = shadows.mesh.instanceMatrix, a = shadows.alphaAttr;
const update = () => shadows.update(em);
const clear = () => { m.clearUpdateRanges(); a.clearUpdateRanges(); };
const versions = () => [m.version, a.version];
assert.equal(update(), 4);
assert.deepEqual(m.updateRanges, [{ start: 0, count: 64 }]);
assert.deepEqual(a.updateRanges, [{ start: 0, count: 4 }]);
// Normal alpha blending with a black source only attenuates RGB.
assert.equal(shadows.mesh.material.blending, THREE.NormalBlending);
assert.match(shadows.mesh.material.fragmentShader, /gl_FragColor = vec4\(0\.0, 0\.0, 0\.0,/);
const camera = new THREE.PerspectiveCamera();
camera.layers.enable(1);
assert.ok(camera.layers.test(shadows.mesh.layers), "outdoors");
camera.layers.set(1);
assert.ok(camera.layers.test(shadows.mesh.layers), "dungeon with the landscape hidden");
camera.layers.set(0);
assert.ok(!camera.layers.test(shadows.mesh.layers), "only once when the passes split");
const original = versions();
clear();
for (let i = 0; i < 45; ++i) assert.equal(update(), 4);
assert.deepEqual(versions(), original);

const two = em.entityMap.get(2);
two.root.position.y += 0.6;
update();
assert.deepEqual(m.updateRanges, [{ start: 16, count: 16 }]);
assert.equal(a.version, original[1]);
em.entityMap.get(4).root.position.x += 0.6;
update();
assert.deepEqual(m.updateRanges, [{ start: 16, count: 48 }]);
clear();
two._physicsTranslucency = 0.21;
update();
assert.equal(m.updateRanges.length, 0);
assert.deepEqual(a.updateRanges, [{ start: 1, count: 1 }]);
const alpha = a.array[1];
assert.equal(alpha, Math.fround(0.56 * 0.79));
clear();
two.root.visible = false;
assert.equal(update(), 3);
assert.deepEqual(m.updateRanges, [{ start: 16, count: 32 }]);
assert.deepEqual(a.updateRanges, [{ start: 1, count: 1 }]);
assert.equal(m.array[16 + 12], 21);
two.root.visible = true;
assert.equal(update(), 4);
assert.equal(a.array[1], alpha);
assert.equal(m.array[16 + 12], 20);
clear();
two.meta.heightAboveGround = 1;
update();
assert.ok(a.array[1] < alpha);
assert.ok(m.array[16] < m.array[0]);
delete two.meta.heightAboveGround;
update();
assert.equal(a.array[1], alpha);
assert.equal(m.array[16], m.array[0]);
for (const inst of em.entityMap.values()) inst.root.visible = false;
assert.equal(update(), 0);
assert.equal(shadows.mesh.visible, false);
two.root.visible = true;
assert.equal(update(), 1);
assert.equal(shadows.mesh.visible, true);
assert.equal(m.array[12], 20);
assert.equal(a.array[0], alpha);
shadows.dispose();

// The centre and four slope samples may arrive in different frames.
const unit = make(99, 20);
unit._currentCellId = 0x10;
const terrain = new WeenieContactShadows(scene);
let ready = 0, probes = 0;
scene._terrainOracle = {
  heightAt(x) {
    ++probes;
    return ready === 2 || (ready === 1 && x === 20) ? (x - 20) * 0.4 : null;
  },
};
const roster = { entityMap: new Map([[99, unit]]) };
const pose = () => terrain.mesh.instanceMatrix.array;
const tick = () => assert.equal(terrain.update(roster), 1);
tick();
assert.equal(pose()[8], 0);
ready = 1;
for(let i=0;i<12;i++) tick();
assert.equal(pose()[8], 0);
const incomplete = probes;
ready = 2;
for(let i=0;i<12;i++) tick();
assert.ok(pose()[8] < -0.35);
assert.ok(probes > incomplete);
const complete = probes;
for(let i=0;i<60;i++) tick();
assert.equal(probes, complete);
terrain.dispose();
console.log("contact shadow updates passed");

// One player, no respawn, only the player passes the doorway. Camera and
// spawn are deliberately on the wrong side, and the exterior is wet.
const local = make(123, 20);
delete local._currentCellId;
local.meta.landblockId = 0xe9f40025;
local._wireCellIdx = 0x25;
local._isWaterSubmerged = true;
const player = { entityMap: new Map([[123, local]]), _localPlayerGuid: () => 123 };
const contact = new WeenieContactShadows(scene);
try {
  publishViewerCell(0x5a43013d, true, 0x5a430004, false);
  assert.equal(contact.update(player), 1);
  local._wireCellIdx = 0x13d;
  publishViewerCell(0x5a430004, false, 0x5a43013d, false);
  assert.equal(contact.update(player), 0);
} finally {
  resetViewerCell();
  contact.dispose();
}
