// node tests/terrain_layers.test.mjs
import assert from "node:assert/strict";
import { RedFormat, RGBAFormat, LinearFilter, NoColorSpace, ClampToEdgeWrapping, RepeatWrapping } from "three";
import { buildTerrainBc7ArrayFromAssembled } from "../scene3d/terrain_bc7.js";
import { resolveTerrainRingOpts } from "../scene3d/terrain.js";
import {
  buildNativeAlphaMaskArrayBytes,
  buildPbrNraTexture,
  buildAlphaMaskArrayBytesAsync,
} from "../scene3d/adapter.js";

const defaults = "?pbrTerrain=off&terrainMacro=off&terrainBc7=off";
globalThis.location = { search: defaults };
globalThis.window = { location };
globalThis.fetch = async () => ({ ok: false, status: 404 });
// Any scratch canvas access on native paths is an error.
globalThis.document = { createElement() { throw Error("unexpected resize"); } };
const base = { atlasTexture: {} };
const calls = { masks: 0, tiling: 0, detail: 0, base: 0 };
const owned = [];
function track(obj) {
  owned.push(obj);
  obj.released = 0;
  obj.free = () => obj.released++;
  return obj;
}
function checkReleased() {
  for (const obj of owned) assert.equal(obj.released, 1);
  owned.length = 0;
}

let size = 512;
let fault;
function mask(i) {
  const pixels = new Uint8Array(size * size * 4);
  for (let p = 0; p < pixels.length; p += 4) {
    pixels[p] = (p / 4 + i * 21) % 251;
    pixels[p + 1] = 17;
    pixels[p + 3] = 255;
  }
  return track({ width: size, height: size, pixels });
}
const wasm = {
  async fetch_terrain_base_tex_tiling() {
    calls.tiling++;
    return new Uint32Array(33).fill(2);
  },
  async fetch_terrain_detail_textures() {
    calls.detail++;
    return track({
      takeSlices: () => [0, 1].map(i => track({
        terrainType: fault === "detail" ? 8 : i,
        width: 256, height: 256, pixels: new Uint8Array(256 * 256 * 4),
      })),
      codeToSlice: () => new Uint8Array(33).fill(1),
      codeTiling: () => new Uint32Array(33).fill(4),
    });
  },
  async fetch_terrain_alpha_masks() {
    calls.masks++;
    return track({
      takeCorner: () => [0, 1, 2, 3].map(mask),
      takeSide() {
        if (fault === "bundle") throw Error("missing side");
        return [mask(4)];
      },
      takeRoad: () => [5, 6, 7].map(mask),
    });
  },
};

let scene = {};
const read = n => resolveTerrainRingOpts(scene, wasm, n, 1, base);
const many = () => Promise.all(Array.from({ length: 12 }, (_, i) => read(i)));
// Hold the atlas open to model a slow fetch. Every auxiliary should
// already be requested before it fails. Keep successful assets on retry.
let rejectBase;
wasm.fetch_terrain_textures = () => {
  calls.base++;
  return new Promise((_, reject) => { rejectBase = reject; });
};
const pending = resolveTerrainRingOpts(scene, wasm, 20, 1, null);
const failedBase = assert.rejects(pending, /missing base/);
assert.deepEqual(calls, { masks: 1, tiling: 1, detail: 1, base: 1 });
rejectBase(Error("missing base"));
const first = await many();
await failedBase;
const { texMergeAlphaArray: tex, detailTexArray, baseTexTiling } = await read(14);
for (const [i, opts] of first.entries()) {
  assert.equal(opts.texMergeAlphaArray, tex);
  assert.equal(opts.detailTexArray, detailTexArray);
  assert.equal(opts.baseTexTiling, baseTexTiling);
  assert.equal(opts.centreLbX, i);
}
assert.deepEqual(calls, { masks: 1, tiling: 1, detail: 1, base: 1 });
assert.equal(tex.format, RedFormat);
assert.equal(tex.wrapS, ClampToEdgeWrapping);
assert.equal(tex.wrapT, ClampToEdgeWrapping);
// Material channels tile with the colour texture. Alpha weights describe
// one cell only. Rotating a mask must never pick up its opposite edge.
const nra = buildPbrNraTexture({ tileSize: 4, layers: new Map() });
const bc7 = buildTerrainBc7ArrayFromAssembled({
  tileSize: 4,
  levels: 3,
  depth: 33,
  levelBytes: Array(3).fill(33 * 16),
  bc7: new ArrayBuffer(33 * 16 * 3),
});
for (const material of [nra, bc7, detailTexArray]) {
  assert.equal(material.wrapS, RepeatWrapping);
  assert.equal(material.wrapT, RepeatWrapping);
}
nra.dispose();
bc7.dispose();
assert.equal(tex.colorSpace, NoColorSpace);
assert.equal(tex.generateMipmaps, true);
assert.deepEqual([tex.image.width, tex.image.height, tex.image.depth], [512, 512, 8]);
assert.equal(tex.image.data.byteLength, 256 * 256 * 4 * 8);
assert.equal(detailTexArray.image.depth, 2);
assert.equal(first[0].detailTexCrossfade, true);
assert.equal(baseTexTiling[0], 2);
for (let layer = 0; layer < 8; layer++) {
  for (let i = 0; i < size * size; i++) {
    assert.equal(tex.image.data[layer * size * size + i], (i + layer * 21) % 251);
  }
}
checkReleased();

size = 256;
scene = {};
fault = "detail";
const failed = await many();
assert.ok(failed.every(o => !o.detailTexEnabled && o.texMergeEnabled));
assert.equal(calls.detail, 2);
checkReleased();
fault = null;
assert.equal((await read(1)).detailTexEnabled, true);
assert.deepEqual(calls, { masks: 2, tiling: 2, detail: 3, base: 1 });
checkReleased();

scene = {};
fault = "bundle";
assert.ok((await many()).every(o => o.detailTexEnabled && !o.texMergeEnabled));
checkReleased();
fault = null;
assert.equal((await read(1)).texMergeEnabled, true);
assert.deepEqual(calls, { masks: 4, tiling: 3, detail: 4, base: 1 });
checkReleased();

const broken = [mask(0), mask(1), mask(2)];
broken[1].pixels = new Uint8Array(2);
assert.throws(() => buildNativeAlphaMaskArrayBytes(broken), /byte count/);
checkReleased();

const mixed = [mask(0), mask(1)];
mixed[1].width = 128;
assert.equal(buildNativeAlphaMaskArrayBytes(mixed), null);
assert.ok(mixed.every(m => !m.released));
await assert.rejects(buildAlphaMaskArrayBytesAsync(mixed), /unexpected resize/);
checkReleased();

for (const flag of ["on", "off"]) {
  scene = {};
  location.search = defaults + "&alphaMaskSlice=" + flag + "&maskMips=off";
  const o = await read(4);
  assert.equal(o.texMergeAlphaArray.format, RGBAFormat);
  assert.equal(o.texMergeAlphaArray.minFilter, LinearFilter);
  assert.equal(o.texMergeAlphaArray.generateMipmaps, false);
  assert.equal(globalThis.__alphaMaskSliceStats.sliced, flag === "on");
  checkReleased();
}
scene = {};
const saved = { ...calls };
location.search = defaults + "&texMerge=off&terrainDetailTex=off";
const disabled = await read(13);
assert.equal(disabled.texMergeEnabled, false);
assert.equal(disabled.detailTexEnabled, false);
assert.deepEqual(calls, { ...saved, tiling: saved.tiling + 1 });
location.search = defaults;
scene = { wireframeMode: true };
await read(2);
assert.deepEqual(calls, { ...saved, tiling: saved.tiling + 1 });
console.log("PASS concurrent terrain layers, native mask weights, fallbacks, release and retry");
