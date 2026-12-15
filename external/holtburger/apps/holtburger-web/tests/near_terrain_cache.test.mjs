// node tests/near_terrain_cache.test.mjs
import assert from "node:assert/strict";
import * as THREE from "three";
import {
  bumpFarCompositeEpoch, disposeFarTerrain, initFarTerrain, tickNearRvt,
} from "../scene3d/far_terrain.js";

import { setupCsm } from "../scene3d/csm.js";
import { installCsmShaderPatch } from "../scene3d/materials.js";

const csm = { directOnly: true, nearRvtEnabled: { value: 1 } };
const prev = {};
let target = prev;
let fail = false;
const draws = [];
const clear = new THREE.Color(0.15, 0.3, 0.5);
let colour = clear.clone(), alpha = 0.75;
const renderer = {
  getClearColor: (out) => out.copy(colour),
  getClearAlpha: () => alpha,
  setClearColor(value, a) { colour.set(value); alpha = a; },
  getSize: v => v.set(1024, 720),
  capabilities: { getMaxAnisotropy: () => 8 },
  autoClear: true,
  getRenderTarget: () => target,
  setRenderTarget(next) { target = next; },
  clear() {},
  render(group, cam) {
    assert.equal(alpha, 0);
    assert.equal(colour.getHex(), 0);
    for (const mat of model.terrainMaterials) assert.equal(mat.uniforms.uBakeAlbedo.value, 1);
    // Recover the texture coordinates of a fixed world point on either
    // side of grid crossings, including the camera's inverted Z axis.
    const point = new THREE.Vector3(-22, 6, 10);
    const uv = point.clone().project(cam).multiplyScalar(0.5).addScalar(0.5);
    const tile = model.nearRvt.params;
    assert.ok(Math.abs(uv.x - (point.x - tile.x) * tile.w) < 1e-7);
    assert.ok(Math.abs(uv.y - (1 - (point.z - tile.y) * tile.w)) < 1e-7);
    assert.equal(model.terrainMaterials[0].uniforms.uAcGouraudEnabled.value, 0);
    if (fail) throw new Error("context lost");
    assert.equal(group, model.terrainGroup);
    assert.equal(target, model.nearRvt.target);
    assert.equal(this.autoClear, false);
    draws.push([cam.position.x, cam.position.z]);
  },
};
const model = {
  scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(),
  terrainGroup: new THREE.Group(), terrainMaterials: [], renderer,
};
const tick = () => tickNearRvt(model);
const original = globalThis.location;
try {
  globalThis.location = { search: "" };
  tick();
  assert.equal(model.nearRvt, undefined, "no CSM");
  model.lighting = { csmState: csm };
  for (const x of [0, 17, -29]) {
    model.camera.position.x = x;
    tick();
  }
  assert.equal(csm.nearRvtEnabled.value, 0);
  assert.equal(model.nearRvt, undefined, "direct light has no sampler");
  csm.directOnly = false;
  csm.nearRvtEnabled.value = 1;
  globalThis.location.search = "?nearRvt=off";
  tick();
  assert.equal(model.nearRvt, undefined);
  assert.equal(csm.nearRvtEnabled.value, 0, "never sample a missing texture");

  globalThis.location.search = "?nearRvt=on";
  initFarTerrain(model, { parent: model.scene, renderer });
  tick();
  assert.equal(csm.nearRvtEnabled.value, 0, "terrain is still streaming");
  model.terrainMaterials.push(new THREE.ShaderMaterial({ uniforms: { uBakeAlbedo: { value: 0 }, uAcGouraudEnabled: { value: 1 } } }));
  model.terrainMaterials.push(new THREE.ShaderMaterial({ uniforms: { uBakeAlbedo: { value: 0.125 } } }));
  model.terrainMaterials.push(model.terrainMaterials[0]);
  tick();
  assert.equal(model.terrainMaterials[0].uniforms.uAcGouraudEnabled.value, 1);
  assert.equal(alpha, 0.75);
  assert.ok(colour.equals(clear));
  assert.deepEqual(model.terrainMaterials.map(m => m.uniforms.uBakeAlbedo.value), [0, 0.125, 0]);
  assert.equal(csm.nearRvtTexture.value.wrapT, THREE.ClampToEdgeWrapping);
  assert.equal(csm.nearRvtEnabled.value, 1, "retry at the same grid point");
  assert.equal(csm.nearRvtTexture.value, model.nearRvt.texture);
  assert.equal(target, prev);
  model.camera.position.x = -17;
  tick();
  model.camera.position.z = 17;
  tick();
  assert.deepEqual(draws, [[-32, 0], [-32, 16]]);
  bumpFarCompositeEpoch();
  tick();
  assert.equal(draws.length, 3, "rebuild after invalidation even without a camera move");

  model.camera.position.x = 20;
  fail = true;
  assert.throws(tick, /context lost/);
  assert.equal(target, prev);
  assert.equal(renderer.autoClear, true);
  assert.equal(model.terrainMaterials[0].uniforms.uAcGouraudEnabled.value, 1);
  assert.equal(alpha, 0.75);
  assert.ok(colour.equals(clear));
  assert.deepEqual(model.terrainMaterials.map(m => m.uniforms.uBakeAlbedo.value), [0, 0.125, 0]);
  assert.equal(csm.nearRvtEnabled.value, 0);
  fail = false;
  tick();
  assert.equal(draws.length, 4);
  let disposed = false;
  const old = model.nearRvt.target;
  old.addEventListener("dispose", () => { disposed = true; });
  disposeFarTerrain();
  assert.equal(disposed, true);
  initFarTerrain(model, { parent: model.scene, renderer });
  tick();
  assert.notEqual(model.nearRvt.target, old);
  assert.equal(csm.nearRvtTexture.value, model.nearRvt.texture);
  assert.equal(draws.length, 5);
} finally {
  disposeFarTerrain();
  if (original === undefined) delete globalThis.location;
  else globalThis.location = original;
}
// Exercise the shader hook used with ?csmDirectOnly=off.
const state = setupCsm(new THREE.Scene());
state.directOnly = false;
const mat = new THREE.MeshStandardMaterial();
installCsmShaderPatch(mat, state);
const shader = { uniforms: {}, vertexShader: "#include <common>", fragmentShader: "#include <map_fragment>" };
mat.onBeforeCompile(shader);
assert.match(shader.fragmentShader, /vec2\(_tile.x, 1.0 - _tile.y\)/);
assert.match(shader.fragmentShader, /vCsmWorldPos.xz - cameraPosition.xz/);
assert.match(shader.fragmentShader, /_ground.rgb - diffuseColor.rgb \* _ground.a/);
assert.doesNotMatch(shader.fragmentShader, /_rvtUv = fract/);
console.log("PASS near terrain cache consumers, grid, retry and recovery");
