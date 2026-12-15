// node tests/terrain_horizon.test.mjs
import assert from "node:assert/strict";
import * as THREE from "three";
import { trackTerrainHorizon, untrackTerrainHorizon } from "../scene3d/terrain_horizon.js";
import { _terrainGlslForTest } from "../scene3d/terrain.js";
import {
  tryAbsorbTerrainLbIntoBatch, evictTerrainBatchForLb, refreshTerrainBatchStrip,
} from "../scene3d/terrain_batch.js";

function tile(lbX, lbY, ground, width = 36, id = 3) {
  const heights = Float32Array.from({ length: 81 }, (_, i) =>
    ground(lbX * 8 + Math.floor(i / 9), lbY * 8 + i % 9));
  const bytes = new Uint8Array(width * 9 * 4);
  for (let i = 0; i < width * 9; i++) bytes.set([id, 77, 0, 255], i * 4);
  const texture = new THREE.DataTexture(bytes, width, 9);
  texture.userData = { lbX, lbY };
  return { lbX, lbY, heights, vertexTypesTexture: texture };
}
function sample(t, x, y) {
  const { width, data } = t.vertexTypesTexture.image;
  const dst = 4 * (y * width + 9 + x) + 2;
  return [data[dst], data[dst + 1]];
}
const group = {};
const flat = tile(8, 9, () => 10, 18);
trackTerrainHorizon(group, flat);
assert.deepEqual(sample(flat, 8, 4), [0, 0]);
const cliff = tile(9, 9, x => x > 72 ? 34 : 10);
trackTerrainHorizon(group, cliff);
assert.deepEqual(sample(cliff, 0, 4), [180, 0]);
assert.deepEqual(sample(flat, 7, 4), [114, 0]);
assert.deepEqual(sample(flat, 8, 4), sample(cliff, 0, 4));
untrackTerrainHorizon(cliff.vertexTypesTexture);
assert.deepEqual(sample(flat, 8, 4), [0, 0]);
const otherView = {};
trackTerrainHorizon(otherView, cliff);
assert.deepEqual(sample(flat, 8, 4), [0, 0]);
const otherLeft = tile(8, 9, () => 10, 18);
trackTerrainHorizon(otherView, otherLeft);
assert.deepEqual(sample(otherLeft, 8, 4), [180, 0]);
const reused = tile(77, 80, () => -1);
reused.vertexTypesTexture = cliff.vertexTypesTexture;
reused.vertexTypesTexture.userData = { lbX: 77, lbY: 80 };
trackTerrainHorizon(otherView, reused);
assert.deepEqual(sample(otherLeft, 8, 4), [0, 0]);
assert.deepEqual(sample(reused, 0, 4), [0, 0]);
const narrow = tile(101, 101, () => 10, 9);
trackTerrainHorizon(otherView, narrow);
assert.equal(narrow.vertexTypesTexture.version, 0);

const surface = (x, y) => (x * 12345 ^ y * 54321) % 139;
const positions = Array.from({ length: 16 }, (_, i) => [80 + Math.floor(i / 4), 61 + i % 4]);
const ring = positions.map(([x, y]) => tile(x, y, surface));
const ringGroup = {};
function seams() {
  for (const a of ring) for (const b of ring) {
    if (b.lbX === a.lbX + 1 && b.lbY === a.lbY) {
      for (let i = 0; i <= 8; i++) assert.deepEqual(sample(a, 8, i), sample(b, 0, i));
    }
    if (b.lbY === a.lbY + 1 && b.lbX === a.lbX) {
      for (let i = 0; i <= 8; i++) assert.deepEqual(sample(a, i, 8), sample(b, i, 0));
    }
  }
}
for (const t of ring) trackTerrainHorizon(ringGroup, t);
seams();
const originals = ring.map(t => t.vertexTypesTexture.image.data.slice());
for (const t of ring) untrackTerrainHorizon(t.vertexTypesTexture);
for (const t of [...ring].reverse()) trackTerrainHorizon(ringGroup, t);
seams();
for (const [i,t] of ring.entries()) assert.deepEqual(t.vertexTypesTexture.image.data, originals[i]);

// Bake the actual 36-wide array, including a late arrival after absorption.
const scene = { terrainGroup: new THREE.Group(), terrainMaterials: [] };
const { vertex, fragment } = _terrainGlslForTest();
assert.doesNotMatch(fragment, /texelFetch\(uVertexTypes, ivec2\(36/);
const extras = { vertexGlsl: vertex, fragmentGlsl: fragment };
function bake(data) {
  const geo = new THREE.PlaneGeometry(1, 1, 1, 1);
  for (const k of ["terrainCode","vertexHue"]) geo.setAttribute(k, new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count), 1));
  const mesh = new THREE.Mesh(geo, new THREE.ShaderMaterial({
    uniforms: { uAcGouraudEnabled: { value: 0 } },
  }));
  mesh.userData = data;
  trackTerrainHorizon(scene.terrainGroup, data, refreshTerrainBatchStrip);
  assert.ok(tryAbsorbTerrainLbIntoBatch(scene, mesh, {}, extras));
}
const left = tile(8, 9, () => 10);
const right = tile(9, 9, x => x > 72 ? 34 : 10);
bake(left);
const mat = scene.terrainGroup.children[0].material;
assert.match(mat.fragmentShader, /textureLod\(uVertexTypes, vec3\(ridgeUv, vLbSlot\)/);
const array = mat.uniforms.uVertexTypes.value;
assert.equal(array.magFilter, THREE.LinearFilter);
assert.equal(array.minFilter, THREE.LinearFilter);
const pitched = array.image.width;
const layer = pitched * 9 * 4;
const read = id => {
  const i = array.image.data.findIndex((val, j) => val === id && j % layer === 0);
  assert.notEqual(i, -1);
  return array.image.data.subarray(i, i + layer);
};
const visible = read(3);
assert.equal(visible[3], 0);
const edge = 4 * (4 * pitched + 17);
assert.equal(visible[edge + 2], 0);
bake(right);
assert.equal(visible[edge + 2], 180);
assert.equal(visible[edge + 3], 0);
assert.equal(visible[3], 0);
// A late normal stitch must not disturb either horizon or a type flag.
const source = left.vertexTypesTexture;
source.image.data[edge] = 90;
source.image.data[edge + 1] = 109;
refreshTerrainBatchStrip(8, 9, source);
assert.deepEqual(Array.from(visible.subarray(edge, edge + 4)), [90, 109, 180, 0]);
assert.deepEqual(Array.from(visible.subarray(0, 4)), [3, 77, 0, 0]);
const stale = left.vertexTypesTexture;
evictTerrainBatchForLb(((8 << 24) | (9 << 16)) >>> 0);
untrackTerrainHorizon(stale);
const next = tile(8, 9, () => 10, 36, 13);
bake(next);
stale.image.data.fill(251);
refreshTerrainBatchStrip(8, 9, stale);
assert.equal(read(13)[edge + 2], 180);
assert.equal(read(13)[edge + 1], 77);
console.log("PASS terrain horizon direction, edges, reverse load, eviction, narrow and batch strips");
