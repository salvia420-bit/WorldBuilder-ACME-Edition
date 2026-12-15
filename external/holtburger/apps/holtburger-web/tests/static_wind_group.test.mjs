import assert from "node:assert/strict";
import * as THREE from "three";
import {
  armStaticBatchXDefaults, consolidateStaticSingletonsCrossLb as feed,
  evictStaticBatchXForLb as evict, parkStaticBatchXForLb as park,
  unparkStaticBatchXForLb as unpark, __resetStatBatchXForTest,
  __setStatGeomDedupForTest, getStatBatchXStats, tickStatBatchXOptimize,
} from "../scene3d/static_batch_x.js";
import { windSwayGpu } from "../scene3d/vfx/components/windSwayGpu.js";
import { swayDepthMaterial } from "../scene3d/sway_shadow.js";

const tree = new THREE.MeshStandardMaterial({ alphaTest: 0.4 });
tree.userData.__vfxSetKey = "deformation.windSwayGpu";
for (const depth of [false, true]) {
  const shader = {
    vertexShader: "#include <common>\nvoid main() {\n#include <begin_vertex>\n}",
    fragmentShader: "#include <common>\nvoid main() {}",
    uniforms: {},
  };
  if (depth) swayDepthMaterial(tree).onBeforeCompile(shader);
  else windSwayGpu.inject(shader, { material: tree });
  const code = shader.vertexShader;
  assert.match(code, /#define HB_WIND_WORLD_XY/);
  assert.match(code, /vec2\(modelMatrix\[3\]\.x, -modelMatrix\[3\]\.z\)/);
  assert.ok(code.indexOf("vVfxHash =") < code.indexOf("float _wsPhase ="));
}

const first = 0xa8b40000, next = 0xa9b40000;
const geometry = new THREE.BoxGeometry(2, 2, 3);
geometry.userData.__statContentKey = "tree-test";
function node(lb, x) {
  const n = new THREE.Mesh(geometry, tree);
  n.userData = { landblockId: lb, surfaceDid: 0x080003f3 };
  n.position.set((lb >>> 24) * 192 + x, 180 * 192 + 0.875, 94);
  n.castShadow = n.receiveShadow = true;
  return n;
}
for (const dedup of [false, true]) {
  __resetStatBatchXForTest();
  armStaticBatchXDefaults(true);
  __setStatGeomDedupForTest(dedup);
  const scene = { staticsGroup: new THREE.Group() };
  const lone = node(next, 7.125);
  assert.equal(feed([lone], scene, next), null);
  assert.equal(scene.staticsGroup.children.length, 0);
  const pair = [node(first, 25.5), node(first, 187.875)];
  assert.equal(feed(pair, scene, first).out.length, 0);
  const [batch] = scene.staticsGroup.children;
  for (const change of [
    n => { n.castShadow = false; }, n => { n.receiveShadow = false; },
    n => { n.renderOrder = 1; }, n => n.layers.set(1),
    n => { n.material = tree.clone(); }, n => { n.visible = false; },
    n => { n.customDepthMaterial = new THREE.MeshDepthMaterial(); },
    n => { n.onAfterRender = () => {}; }, n => { n.onBeforeShadow = () => {}; },
    n => { n.frustumCulled = false; }, n => { n.morphTargetInfluences = [0.1]; },
    n => { n.geometry = geometry.clone(); n.geometry.setDrawRange(0, 3); },
    n => n.add(new THREE.Object3D()),
  ]) {
    const skip = node(next, 7.125);
    change(skip);
    assert.equal(feed([skip], scene, next), null);
    assert.equal(batch.instanceCount, 2);
  }
  const distant = 0x38f70000;
  assert.equal(feed([node(distant, 84)], scene, distant), null);
  assert.equal(getStatBatchXStats().windSingles, 0);
  for (let i = 0; i < 3; i++) {
    assert.equal(feed([lone], scene, next).out.length, 0);
    assert.equal(scene.staticsGroup.children.length, 1);
    assert.equal(batch.instanceCount, 3);
    assert.equal(getStatBatchXStats().windSingles, i + 1);
    const mm = batch.getMatrixAt(2, new THREE.Matrix4()).premultiply(batch.matrix);
    assert.ok(mm.equals(lone.matrix));
    park(next);
    assert.equal(batch.getVisibleAt(2), false);
    assert.ok(batch.getVisibleAt(0) && batch.getVisibleAt(1));
    unpark(next);
    assert.equal(batch.getVisibleAt(2), true);
    evict(next);
    tickStatBatchXOptimize();
    assert.equal(batch.instanceCount, 2);
  }
  feed([lone], scene, next);
  evict(first);
  assert.equal(batch.instanceCount, 1);
  assert.ok(batch.getVisibleAt(2));
  evict(next);
  assert.equal(scene.staticsGroup.children.length, 0);
}
console.log("static wind groups passed");
