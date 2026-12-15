import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

globalThis.window = { location: { search: "?csm=off&shadows=on" } };
const { setupSceneLighting, tickLightingForCellState, tickAtmosphereShadow, updateShadowCameraTarget } =
  await import("../scene3d/lighting.js");

function outside({ castShadow = true, csm = false } = {}) {
  const scene = new THREE.Scene();
  const sun = new THREE.DirectionalLight();
  scene.add(sun, sun.target);
  const lighting = setupSceneLighting(scene, { castShadow, csm, sceneSize: 128 });
  lighting.sun.intensity = 0;
  const renderer = { shadowMap: { enabled: true, autoUpdate: true, needsUpdate: false } };
  const world = {
    scene, lighting, renderer, atmosphereLights: { sun },
    camera: new THREE.PerspectiveCamera(52, 1.8, 0.1, 2000),
    entityManager: { entityMap: new Map() },
    skyLightingController: { _lastState: { dirPitch: 40 } },
  };
  const eye = new THREE.Vector3(32456, 58, -34740);
  const direction = new THREE.Vector3(0.62, 0.7, -0.23).normalize();
  let draws = 0;
  function step({ indoor = false, visible = false, night = false } = {}) {
    tickLightingForCellState(world, {
      isCurrentCellIndoor: () => indoor,
      isCurrentCellSeenOutside: () => visible,
    });
    // The light moves *after* the cell state and before shadow rendering.
    sun.target.position.copy(eye);
    sun.position.copy(eye).addScaledVector(direction, 1000);
    sun.intensity = night || world.atmosphereLights._indoorMute ? 0 : 1;
    const source = sun.position.clone();
    tickAtmosphereShadow(world);
    assert.deepEqual(sun.position, source);
    assert.deepEqual(sun.target.position, eye);
    if (sun.castShadow && renderer.shadowMap.needsUpdate && sun.shadow.needsUpdate) {
      scene.updateMatrixWorld();
      sun.shadow.updateMatrices(sun);
      if (!sun.shadow.map) {
        sun.shadow.map = new THREE.WebGLRenderTarget(2048,2048);
        sun.shadow.map.depthTexture = new THREE.DepthTexture(2048,2048);
      }
      sun.shadow.needsUpdate = false;
      renderer.shadowMap.needsUpdate = false;
      draws++;
    }
    return draws;
  }
  return { lighting, sun, world, renderer, eye, direction, step };
}

test("one physical sun takes over the map and the ground sees the same matrix", () => {
  const { lighting, world, sun, step, renderer } = outside();
  let releases = 0;
  lighting.sun.shadow.map = { dispose() { releases++; } };
  const state = lighting.singleShadow;
  state.dummy.addEventListener("dispose", () => releases++);
  const u = state.terrainUniforms;
  assert.equal(step(), 1);
  assert.equal(lighting.sun.castShadow, false);
  assert.equal(lighting.sun.shadow.map, null);
  assert.equal(releases, 1);
  assert.equal(sun.castShadow, true);
  assert.equal(lighting.singleShadow.sun, sun);
  assert.equal(world._shadowScope.src[0], sun);
  assert.equal(sun.shadow.mapSize.x, 2048);
  assert.equal(u.uCsmStrength.value, 0);
  assert.equal(step(), 1);
  assert.equal(u.uCsmStrength.value, 1);
  assert.equal(u.uCsmShadowMap0.value, sun.shadow.map.depthTexture);
  assert.equal(u.uCsmMatrix0.value, sun.shadow.matrix);
  assert.equal(renderer.shadowMap.autoUpdate, false);
  assert.notEqual(sun.shadow.camera, lighting.sun.shadow.camera);
  assert.notEqual(sun.shadow.map, lighting.sun.shadow.map);
  lighting.dispose();
  assert.equal(renderer.shadowMap.autoUpdate, true);
  assert.equal(releases, 2);
});

test("stationary ground holds its texel phase under an oblique moving light camera", () => {
  const { lighting, sun, eye, direction, step } = outside();
  const fixed = eye.clone().add(new THREE.Vector3(21, -7, -13));
  const project = () => fixed.clone().applyMatrix4(sun.shadow.matrix).multiplyScalar(2048);
  assert.equal(step(), 1);
  const initial = project();
  for (let i = 0; i < 48; i++) {
    eye.add(new THREE.Vector3(0.32, -0.05, 0.21));
    assert.equal(step(), i + 2);
    const here = project().sub(initial);
    assert.ok(Math.abs(here.x - Math.round(here.x)) < 1e-6);
    assert.ok(Math.abs(here.y - Math.round(here.y)) < 1e-6);
    assert.ok(Number.isFinite(here.z));
  }
  assert.equal(step(), 49);
  direction.set(-0.3, 0.9, 0).normalize();
  assert.equal(step(), 50);
  assert.ok(project().distanceTo(initial) > 10);
  lighting.dispose();
});

test("no directional shadow work in a sealed cell or at night, and fresh on return", () => {
  const { lighting, step, eye } = outside();
  const u = lighting.singleShadow.terrainUniforms;
  assert.equal(step(), 1);
  assert.equal(step({ indoor: true }), 1);
  assert.equal(u.uCsmStrength.value, 0);
  for (let i = 0; i < 18; i++) {
    eye.x += 5;
    assert.equal(step({ indoor: true }), 1);
  }
  assert.equal(step({ indoor: true, visible: true }), 2);
  assert.equal(u.uCsmStrength.value, 1);
  assert.equal(step({ night: true }), 2);
  assert.equal(u.uCsmStrength.value, 0);
  assert.equal(step(), 3);
  assert.equal(u.uCsmStrength.value, 1);
  lighting.dispose();
});

test("cascaded and disabled sessions do not allocate a single map", () => {
  for (const options of [{ castShadow: false }, { castShadow: true, csm: true }]) {
    const { lighting, sun, step } = outside(options);
    assert.equal(step(), 0);
    assert.equal(lighting.singleShadow, undefined);
    assert.equal(sun.castShadow, false);
    assert.equal(sun.shadow.map, null);
    lighting.dispose();
  }
});

test("with atmosphere off the map follows elevation and remains stable while walking", () => {
  const scene = new THREE.Scene();
  const lighting = setupSceneLighting(scene, { castShadow: true, sceneSize: 128 });
  const { sun } = lighting;
  const dir = sun.position.clone().sub(sun.target.position).normalize();
  const eye = new THREE.Vector3(32449, 256, -34568);
  const fixed = eye.clone().add(new THREE.Vector3(29, 2, -14));
  let initial;
  for (let i = 0; i <= 48; i++) {
    assert.ok(updateShadowCameraTarget(lighting, eye));
    scene.updateMatrixWorld();
    sun.shadow.updateMatrices(sun);
    const actual = sun.position.clone().sub(sun.target.position).normalize();
    assert.ok(actual.distanceTo(dir) < 1e-12);
    const lightUv = fixed.clone().applyMatrix4(sun.shadow.matrix);
    assert.ok(lightUv.toArray().every(t => t > 0 && t < 1), lightUv.toArray().join(","));
    if (!initial) initial = lightUv.clone();
    const delta = lightUv.sub(initial).multiplyScalar(sun.shadow.mapSize.x);
    for (const value of [delta.x, delta.y]) assert.ok(Math.abs(value - Math.round(value)) < 1e-6);
    assert.equal(updateShadowCameraTarget(lighting, eye), false);
    eye.add(new THREE.Vector3(0.2, 0.27, 0.04));
  }
  eye.y = 530;
  assert.equal(updateShadowCameraTarget(lighting, eye), true);
  scene.updateMatrixWorld();
  sun.shadow.updateMatrices(sun);
  assert.ok(eye.clone().applyMatrix4(sun.shadow.matrix).toArray().every(t => t > 0 && t < 1));
  lighting.dispose();
});

test("a standalone viewer can still request a wider shadow map", () => {
  const lighting = setupSceneLighting(new THREE.Scene(), { castShadow: true, sceneSize: 600 });
  assert.ok(updateShadowCameraTarget(lighting, { x: 32463, y: 144, z: -34560 }));
  const camera = lighting.sun.shadow.camera;
  assert.equal(camera.right - camera.left, 1200);
  assert.equal(camera.top - camera.bottom, 1200);
  lighting.dispose();
});
