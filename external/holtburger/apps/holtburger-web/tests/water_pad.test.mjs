import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { fragEntriesForDescriptor } from "../scene3d/vfx/frag_attach.js";
import { waterPad, tickWaterPads } from "../scene3d/vfx/components/waterPad.js";
import { WATER_SWELL_GLSL, writeWaterColumns } from "../scene3d/terrain_water_flow.js";

test("both retail pad models share the wave component, unrelated scenery does not", () => {
  for (const id of [0x020003d1, 0x020003d2]) {
    assert.deepEqual(fragEntriesForDescriptor(null, id).map(e => e.comp.id), [waterPad.id]);
  }
  assert(!fragEntriesForDescriptor(null, 0x020003d3).some(e => e.comp === waterPad));
});

test("the patch is idempotent and precedes projection for the standard mesh paths", () => {
  for (const type of ["phong", "standard", "basic"]) {
    const shader = { vertexShader: THREE.ShaderLib[type].vertexShader };
    waterPad.inject(shader);
    const vs = shader.vertexShader;
    assert(vs.includes(WATER_SWELL_GLSL));
    assert(vs.includes("padWorld *= batchingMatrix") && vs.includes("padWorld *= instanceMatrix"));
    assert(vs.indexOf("#include <begin_vertex>") < vs.indexOf("transformed += up"));
    assert(vs.indexOf("transformed += up") < vs.indexOf("#include <project_vertex>"));
    waterPad.inject(shader);
    assert.equal(shader.vertexShader, vs);
  }
});

function landblock(x, y, value) {
  const mesh = new THREE.Object3D();
  const data = new Uint8Array(36 * 9 * 4);
  const bank = Uint8Array.from({ length: 81 }, (_, i) => value + i);
  writeWaterColumns(data, 36, null, bank);
  mesh.userData = {
    lbX: x, lbY: y, displacementEnabled: true,
    vertexTypesTexture: { image: { data, width: 36 } },
  };
  return mesh;
}

test("only a rendered pad requests the bank window, and only a local change uploads it", () => {
  const scene = { terrainGroup: new THREE.Group(), camera: new THREE.Camera() };
  const group = scene.terrainGroup;
  const tick = () => tickWaterPads(scene, THREE);
  scene.camera.position.set(6097, 86, -36108);
  const east = landblock(31, 188, 10), alias = landblock(39, 188, 80);
  group.add(east, alias);
  tick();
  assert.equal(group.userData.waterPads, undefined);
  const globals = { uTime: { value: 12 } };
  const shader = { uniforms: {} };
  waterPad.declareUniforms(shader, {}, globals);
  tick();
  assert.equal(shader.uniforms.uTime, globals.uTime);
  const texture = shader.uniforms.uPadBanks.value;
  assert.equal(texture.image.data.length, 72 * 72);
  function checkGrid(value) {
    for (let j = 0; j <= 8; j++) for (let i = 0; i <= 8; i++) {
      const k = ((188 & 7) * 9 + j) * 72 + (31 & 7) * 9 + i;
      assert.equal(texture.image.data[k], value == null ? 0 : value + i * 9 + j);
    }
  }
  checkGrid(10);
  const version = texture.version;
  group.add(landblock(67, 197, 23));
  scene.camera.position.x += 1;
  tick();
  assert.equal(texture.version, version);
  group.remove(east);
  tick();
  checkGrid(null);
  group.add(east);
  tick();
  checkGrid(10);
  scene.camera.position.x += 8 * 192;
  tick();
  checkGrid(80);
  assert.equal(shader.uniforms.uPadBanks.value, texture);
  group.remove(alias);
  alias.userData.displacementEnabled = false;
  group.add(alias);
  tick();
  checkGrid(null);
});
