// Run in a fresh process with node tests/terrain_resolution.test.mjs
import assert from "node:assert/strict";
import {
  buildPbrNraTexture, buildTerrainAtlasArrayBytes, getAtlasTilePx, setAtlasTilePx,
} from "../scene3d/adapter.js";
import { resolveTerrainRingOpts } from "../scene3d/terrain.js";

globalThis.window = { location: { search: "?terrainBc7=off&terrainMacro=off" } };
globalThis.fetch = async () => ({ ok: true, json: async () => ({ available: false }) });
globalThis.ImageData = class {
  constructor(data) { this.data = data; }
};
let resampled = 0;
globalThis.document = {
  createElement() {
    return {
      getContext() {
        return {
          putImageData: image => { this.rgba = image.data; },
          drawImage: canvas => { this.rgba = canvas.rgba; resampled++; },
          clearRect() {},
          getImageData: () => ({ data: this.rgba }),
        };
      },
    };
  },
};

function source(size) {
  const pixels = new Uint8Array(size * size * 4);
  const freed = new Set(), reads = [];
  const tiles = Array.from({ length: 33 }, (_, i) => ({
    terrainType: 32 - i,
    width: size,
    height: size,
    get pixels() {
      assert.ok(!freed.has(this));
      reads.push(this.terrainType);
      pixels[0] = this.terrainType;
      return pixels;
    },
    free() {
      assert.ok(!freed.has(this));
      freed.add(this);
    },
  }));
  return { tiles, freed, reads };
}

setAtlasTilePx(1024, { preferNative: true });
const retail = source(512);
const scene = { terrainBc7State: null, terrainMacroState: null };
const plain = await resolveTerrainRingOpts(scene, {
  async fetch_terrain_textures() { return retail.tiles; },
}, 7, 8, null);
assert.equal(retail.freed.size, 33);
assert.equal(plain.atlasTexture.image.width, 512);
assert.equal(plain.atlasTexture.image.data.length, 33 * 512 * 512 * 4);
assert.equal(plain.atlasTexture.image.data[512 * 512 * 4], 1);
assert.equal(plain.roadCanvas.width, 512);
assert.equal(plain.roadCanvas.rgba[0], 32);
assert.equal(resampled, 0);
assert.equal(getAtlasTilePx(), 1024); // Other scenes may have 1K art.

// Explicit 1024 must still rescale every layer. A single, genuinely
// higher resolution tile must also retain its resolution on a preset.
setAtlasTilePx(1024);
setAtlasTilePx(32.5);
assert.equal(getAtlasTilePx(), 1024);
assert.equal(buildTerrainAtlasArrayBytes(source(512).tiles).tileSize, 1024);
assert.equal(resampled, 33);
setAtlasTilePx(1024, { preferNative: true });
const mixed = source(512);
mixed.tiles[0] = source(1024).tiles[0];
assert.equal(buildTerrainAtlasArrayBytes(mixed.tiles).tileSize, 1024);
assert.equal(resampled, 65);

// Use small synthetic layers for the override checks, including a
// replacement for code 32. Its road overlay must still come from the DAT.
setAtlasTilePx(32);
for (const count of [1, 26, 33]) {
  const stride = 32 * 32 * 4;
  const layers = new Map();
  for (let i = 0; i < count; i++) layers.set(32 - i, {
    colorRgba: new Uint8ClampedArray(stride).fill(70 + i),
    nraRgba: new Uint8ClampedArray(stride).fill(90 + i),
  });
  const pack = { tileSize: 32, layers };
  const before = resampled, data = source(16);
  const a = buildTerrainAtlasArrayBytes(data.tiles, pack);
  const n = buildPbrNraTexture(pack);
  assert.equal(data.freed.size, 33);
  assert.equal(data.reads.length, 34 - count);
  assert.equal(a.roadCanvas.width, 16);
  assert.equal(a.roadCanvas.rgba[0], 32);
  assert.equal(a.applied, count);
  assert.equal(resampled - before, 33 - count);
  for (let i = 0; i < 33; i++) {
    const j = (32 - i) * stride;
    assert.equal(a.atlasArrayBytes[j], i < count ? 70 + i : 32 - i);
    const ref = i < count ? Array(4).fill(90 + i) : [128, 128, 230, 255];
    assert.deepEqual(Array.from(n.image.data.subarray(j, j + 4)), ref);
    assert.deepEqual(Array.from(n.image.data.subarray(j + stride - 4, j + stride)), ref);
  }
  n.dispose();
}
console.log("PASS native retail terrain, 1K art, explicit override, partial packs, NRA and road overlay");
