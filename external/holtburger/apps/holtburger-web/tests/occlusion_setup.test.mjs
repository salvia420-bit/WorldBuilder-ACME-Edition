import { strict as assert } from "node:assert";
import * as THREE from "three";
import { OcclusionCuller } from "../scene3d/occlusion_cull.js";

function mock({ available = true, fail = false } = {}) {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera();
  const single = { usedTimes: 1, isReady: () => true };
  const batch = { usedTimes: 1, isReady: () => false };
  const gl = {};
  const original = {};
  let target = original;
  const state = { compiles: 0, disposed: 0 };
  const r = {
    getContext: () => gl,
    getRenderTarget: () => target,
    setRenderTarget: next => { target = next; },
    extensions: { has: name => name === "KHR_parallel_shader_compile" && available },
    properties: { get: () => ({ programs: new Map([[1, single], [2, batch]]) }) },
    compile(group, cam, lights) {
      const inst = group.children.find(m => m.isInstancedMesh);
      assert.ok(inst && inst.material.userData.__noAsyncLink);
      assert.ok(group.children.some(m => m.isMesh && !m.isInstancedMesh && m.material === inst.material));
      assert.equal(cam, camera);
      assert.equal(lights, scene);
      assert.notEqual(target, original);
      inst.addEventListener("dispose", () => state.disposed++);
      state.compiles++;
      if (fail) throw Error("compile");
      return new Set([inst.material]);
    },
  };
  const occ = new OcclusionCuller(THREE, r, scene);
  function step(armed = true) {
    occ.beginFrame(camera, armed);
    assert.equal(target, original);
    assert.equal(occ.want("e10", 7, 8, 9, 10, 11, 12), true);
    return occ.armed && occ._queryPrograms === null;
  }
  return { state, batch, occ, step };
}

{
  const { state, batch, step, occ } = mock();
  assert.equal(step(false), false);
  assert.equal(state.compiles, 0);
  // The light set of an empty scene can change before the first query.
  occ.beginFrame(new THREE.PerspectiveCamera(), true);
  assert.equal(state.compiles, 0);
  assert.equal(step(), false);
  assert.equal(step(), false);
  assert.equal(occ.proxies.size, 0);
  assert.equal(state.compiles, 1);
  assert.equal(state.disposed, 1);
  batch.isReady = () => true;
  assert.ok(step());
  assert.equal(occ.proxies.size, 1);
  batch.isReady = () => false;
  occ.contextRestored();
  assert.equal(step(), false);
  assert.equal(state.compiles, 2);
  batch.usedTimes = 0;
  assert.ok(step());
  occ.dispose();
}
for (const config of [{ available: false }, { fail: true }]) {
  const { state, step, occ } = mock(config);
  assert.ok(step());
  assert.ok(step());
  assert.equal(state.compiles, config.fail ? 1 : 0);
  assert.equal(state.disposed, state.compiles);
  occ.dispose();
}
console.log("Occlusion shader readiness, context restore and fallbacks passed");
