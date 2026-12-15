// Run in a fresh process with node tests/terrain_base_sharing.test.mjs.
import assert from "node:assert/strict";
import { resolveTerrainRingOpts } from "../scene3d/terrain.js";
import { RepeatWrapping } from "three";
import { setAtlasTilePx } from "../scene3d/adapter.js";

setAtlasTilePx(16);
globalThis.window = { location: { search: "?terrainBc7=off&pbrTerrain=off&terrainMacro=off" } };
globalThis.document = {
  createElement: () => ({ getContext: () => ({ putImageData() {} }) }),
};
globalThis.ImageData = class {};
globalThis.fetch = async () => ({ ok: false, status: 404 });

let fetches = 0, freed = 0, fail = false;
const wasm = {
  async fetch_terrain_textures() {
    fetches++;
    if (fail) throw new Error("tile fetch failed");
    return Array.from({ length: 33 }, (_, terrainType) => ({
      width: 16, height: 16, terrainType,
      pixels: new Uint8Array(16 * 16 * 4).fill(terrainType),
      free() { freed++; },
    }));
  },
};
const scene = { terrainBc7State: null, terrainMacroState: null };
const resolve = (x, existing = scene) => resolveTerrainRingOpts(scene, wasm, x, 42, existing);

// A preview starts at 0,0. Several real landblocks start before it settles.
const preview = resolveTerrainRingOpts(scene, wasm, 0, 0, scene);
const [warm, a, b] = await Promise.all([preview, resolve(11), resolve(12)]);
assert.equal(fetches, 1);
assert.equal(freed, 33);
assert.ok(warm.atlasTexture.isDataArrayTexture);
assert.equal(warm.atlasTexture.wrapS, RepeatWrapping);
assert.equal(warm.atlasTexture.wrapT, RepeatWrapping);
assert.ok(warm.roadTexture.isCanvasTexture);
assert.equal(warm.atlasTexture.image.data.at(-1), 32);
for (const o of [a, b, await resolve(13)]) {
  assert.equal(o.atlasTexture, warm.atlasTexture);
  assert.equal(o.roadTexture, warm.roadTexture);
  assert.equal(o.roadCanvas, warm.roadCanvas);
}
assert.deepEqual([warm.centreLbX, a.centreLbX, b.centreLbX, b.centreLbY], [0, 11, 12, 42]);
assert.equal(fetches, 1);
const supplied = { atlasTexture: {}, roadTexture: {}, roadCanvas: {} };
assert.equal((await resolve(14, supplied)).atlasTexture, supplied.atlasTexture);
assert.equal((await resolve(15)).atlasTexture, warm.atlasTexture);

// An error in one scene must neither poison its retries nor affect another.
const other = { terrainBc7State: null, terrainMacroState: null };
const retry = () => resolveTerrainRingOpts(other, wasm, 11, 42, null);
fail = true;
await Promise.all([assert.rejects(retry(), /tile fetch failed/), assert.rejects(retry(), /tile fetch failed/)]);
assert.equal(fetches, 2);
fail = false;
assert.notEqual((await retry()).atlasTexture, warm.atlasTexture);
assert.equal((await resolve(16)).atlasTexture, warm.atlasTexture);
assert.equal(fetches, 3);
assert.equal(freed, 66);
console.log("PASS concurrent terrain base, road, warm-up, retry and scene isolation");
