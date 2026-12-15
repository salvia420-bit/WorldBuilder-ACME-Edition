import assert from "node:assert/strict";
import * as THREE from "three";
import { bc7LayerStagingSafe, makeBc7ArrayTexture } from "../scene3d/bc7_textures.js";
import {
  createTextureWarmup,
  textureWarmupEnabled,
  textureSlotFree,
} from "../scene3d/texture_warmup.js";

function atlas(count = 3) {
  const tex = makeBc7ArrayTexture(64, 64, count, { mipChain: true });
  for (let n = 0; n < count; n++) tex.addLayerUpdate(n);
  return tex;
}

// Model Three's deferred clears, texture handles, versions and renderer
// callbacks. Neither a queue entry nor an update can keep a node alive.
function rig(diff, options = {}) {
  let now = 0;
  const records = new WeakMap(),
    writes = [];
  const renderer = {
    properties: {
      get(t) {
        if (!records.has(t)) records.set(t, {});
        return records.get(t);
      },
    },
    initTexture(t) {
      const info = this.properties.get(t);
      if (info.__version === t.version) return;
      info.__webglTexture ??= {};
      writes.push([t, Array.from(t.layerUpdates || [])]);
      if (t.layerUpdates) {
        for (let i = 0; i < t.mipmaps.length; i++) {
          assert.ok(t.layerUpdates.size);
          t.clearLayerUpdates();
        }
      }
      t.onUpdate?.(t);
      info.__version = t.version;
    },
  };
  const camera = new THREE.PerspectiveCamera();
  const roots = { staticsGroup: new THREE.Group() };
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshStandardMaterial());
  roots.staticsGroup.add(mesh);
  const pair = { diff };
  const job = createTextureWarmup(renderer, roots, {
    now: () => now,
    startMs: 500,
    limit: 1024 * 1024,
    minimum: 4096,
    maxTexture: 6000,
    arraysForMaterial: (m) => (m === mesh.material ? pair : null),
    canSlice: bc7LayerStagingSafe,
    ...options,
  });
  const tick = (count = 1, allow = true, spare = 0.6) => {
    for (let i = 0; i < count; i++) {
      job.tick(camera, allow, spare);
      now += 20;
    }
  };
  return { job, tick, camera, pair, mesh, writes, renderer, roots };
}

{
  const tex = atlas(),
    dirty = tex.layerUpdates;
  const { tick, writes, job, renderer } = rig(tex);
  tick(25);
  assert.equal(writes.length, 0);
  tick();
  assert.equal(tex.layerUpdates, dirty);
  assert.deepEqual([...dirty], [0, 1, 2]);
  assert.notEqual(renderer.properties.get(tex).__version, tex.version);
  tick();
  assert.deepEqual([...dirty], [0, 1, 2]);
  tick(600);
  assert.deepEqual(
    writes.map((r) => r[1]),
    [[0], [1], [2]],
  );
  assert.equal(tex.layerUpdates.size, 0);
  assert.equal(job.stats.errors, 0);
  assert.equal(job.stats.slices, 3);
  assert.equal(
    job.stats.bytes,
    tex.mipmaps.reduce((n, m) => n + m.data.byteLength, 0),
  );
  renderer.initTexture(tex);
  assert.equal(writes.length, 3, "an ordinary bind reuses the staged upload");
}

{
  const tex = atlas();
  const { tick, writes, renderer } = rig(tex);
  tick(26);
  renderer.initTexture(tex);
  tick(80);
  assert.deepEqual(
    writes.map((r) => r[1]),
    [[0], [0, 1, 2]],
    "a turn can render the whole array immediately",
  );
}
{
  const tex = atlas(4);
  tex.layerUpdates.delete(1);
  tex.layerUpdates.delete(3);
  const { tick, writes, renderer } = rig(tex);
  tick(26);
  tex.addLayerUpdate(3);
  tex.needsUpdate = true;
  tick(5);
  renderer.initTexture(tex);
  assert.deepEqual(
    writes.map((r) => r[1]),
    [[0], [0, 2, 3]],
    "a streaming write supersedes the partial work",
  );
}
{
  const tex = atlas();
  const { tick, writes, renderer } = rig(tex);
  tick(26);
  const info = renderer.properties.get(tex);
  delete info.__webglTexture;
  delete info.__version;
  tick(4);
  renderer.initTexture(tex);
  assert.deepEqual(
    writes.map((r) => r[1]),
    [[0], [0, 1, 2]],
    "a replaced GPU handle needs every layer",
  );
}
{
  const tex = atlas();
  const { tick, writes, mesh, roots } = rig(tex);
  tick(26);
  roots.staticsGroup.remove(mesh);
  tick(600);
  assert.equal(writes.length, 1, "an evicted branch cannot submit another layer");
}
{
  const tex = atlas(),
    other = atlas();
  const { tick, pair, writes } = rig(tex);
  tick(26);
  pair.diff = other;
  tick(4);
  assert.deepEqual(
    writes.map((r) => r[0] === tex),
    [true, false, false, false],
  );
}
{
  const tex = atlas();
  const { tick, job, renderer } = rig(tex);
  renderer.initTexture = () => {
    throw new Error("context lost");
  };
  tick(60);
  assert.equal(job.stats.errors, 1);
  assert.deepEqual([...tex.layerUpdates], [0, 1, 2]);
}
{
  const tex = atlas();
  let count = 0;
  tex.onUpdate = () => {
    count++;
  };
  const { tick, writes } = rig(tex);
  tick(100);
  assert.equal(writes.length, 0);
  assert.equal(count, 0);
}
{
  const { tick, camera, writes } = rig(atlas());
  tick(200, false);
  tick(100, true, 0);
  for (let i = 0; i < 80; i++) {
    camera.rotateY(0.01);
    tick();
  }
  tick(20);
  assert.equal(writes.length, 0);
  tick(10);
  assert.equal(writes.length, 3);
}
{
  const { tick, writes } = rig(atlas(), { limit: 12000 });
  tick(80);
  assert.equal(writes.length, 0, "the remaining budget must cover every slice");
}
assert.equal(createTextureWarmup({}, {}), null);
console.log("texture warmup passed");

{
  for (const k of [null, "", "auto", "typo"]) {
    assert.equal(textureWarmupEnabled(k, "high", true, 8), true);
    assert.equal(textureWarmupEnabled(k, "ultra", true), true);
    assert.equal(textureWarmupEnabled(k, "high", true, 4), false);
    assert.equal(textureWarmupEnabled(k, "high", false), false);
    assert.equal(textureWarmupEnabled(k, "mid", true), false);
    assert.equal(textureWarmupEnabled(k, "low", true, 8), false);
  }
  for (const v of ["OFF", "0", " no ", "false"])
    assert.equal(textureWarmupEnabled(v, "high", true), false);
  for (const v of ["ON", "1", "true"]) assert.equal(textureWarmupEnabled(v, "mid", false), true);
  const base = { mode: "NORMAL", hasPending: () => false };
  assert.equal(textureSlotFree(base, 3), true);
  for (const ms of [38, -1, NaN, Infinity]) assert.equal(textureSlotFree(base, ms), false);
  for (const mode of ["BOOT", "CROSSING", "TELEPORT", "EMERGENCY"])
    assert.equal(textureSlotFree({ ...base, mode }, 2), false);
  for (const capStats of [{ bytesLastSlot: 128 }, { allocsLastSlot: 1 }])
    assert.equal(textureSlotFree({ ...base, capStats }, 2), false);
  assert.equal(textureSlotFree({ ...base, hasPending: () => true }, 2), false);
}
