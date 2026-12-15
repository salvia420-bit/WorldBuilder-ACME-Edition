// A small page under continuous pressure. Exercise the real producer, scheduler
// and geometry handles so recycled texture slots cannot repaint another room.
import assert from "node:assert/strict";
import * as THREE from "three";
import { addSingletonsToPools, initPoolWorld, _resetPoolWorldForTest } from "../scene3d/pool_producer.js";
import { getFrameWorkScheduler } from "../scene3d/frame_work.js";
import { tileOfLb } from "../scene3d/residency_grid.js";
import { ClassMaterialRegistry } from "../scene3d/pool_material.js";
import { axisRecordOf, classKeyOf } from "../scene3d/pool_class_key.js";
import {
  _setBc7SupportForTest, initTexCompressedOnly, makeBc7Texture, bc7LevelBytes,
} from "../scene3d/bc7_textures.js";
import { _ATLAS_LAYER_BUDGET_BYTES } from "../scene3d/static_atlas.js";

globalThis.location = { search: "" };
globalThis.window = globalThis;
const search = "?drawPools=on&slotGrid=on&packSource=on&geomBundles=on&frameWork=on";
const scene = { cellsGroup: new THREE.Group() };
const { classMats, registry, controller } = initPoolWorld({ THREE, group: scene.cellsGroup, search });
const geometry = new THREE.PlaneGeometry(1, 1);
const lb = n => ((n * 4) << 24) >>> 0;
const tile = n => tileOfLb(n * 4, 0);
const cell = n => (lb(n) + 0x101) >>> 0;
function material(value, rs = value) {
  const map = new THREE.DataTexture(new Uint8Array(64 * 64 * 4).fill(value), 64, 64);
  const m = new THREE.MeshStandardMaterial({ map });
  m.userData.__texRsId = 0x06000000 + rs;
  return m;
}
function offer(n, ...materials) {
  const nodes = materials.map(m => {
    const node = new THREE.Mesh(geometry, m);
    node.userData.__poolCellId = cell(n);
    return node;
  });
  return addSingletonsToPools(nodes, scene, { domain: "ec", lbKey: lb(n) });
}
function flush() {
  for (let i = 0; i < 8 && controller.stats_().feedsInFlight; i++) {
    controller.tickP4();
    getFrameWorkScheduler().run({});
  }
  assert.equal(controller.stats_().feedsInFlight, 0);
}

const [a, b, c, d] = [10, 20, 30, 40].map(v => material(v));
const e = material(50, 40); // same resource, different texture from d
assert.equal(offer(1, a, a).pooled, 2);
const [page] = classMats.classes.values();
assert.equal(page.allocLayers, 4);
page.capacity = 4;
const entry = m => page.layerOf.get(m.map.uuid);
const pixel = layer => page.arrays.diff.image.data[layer * 64 * 64 * 4];
assert.equal(offer(2, b).pooled, 1);
assert.equal(offer(3, c).pooled, 1);
flush();
registry.parkTile(tile(2));
registry.setCellsVisible([cell(3)], false);
assert.equal(offer(4, d).pooled, 1);
const pending = entry(d);
assert.ok(!registry.hasCell(cell(4)));
registry.releaseTile(tile(1));
// a is re-admitted earlier in this same unfinished plan. b is parked, c
// hidden and d queued. A fifth material must stay on the singleton path.
const result = offer(5, a, e);
assert.equal(result.pooled, 1);
assert.equal(result.passthrough[0].material, e);
assert.deepEqual([a, b, c, d].map(m => pixel(entry(m).layer)), [10, 20, 30, 40]);
assert.equal(offer(6, e, e, e).pooled, 0);
assert.equal(classMats.stats.layerSweeps, 1, "repeated misses do not rescan resident geometry");

controller.onVacate(tile(4));
assert.equal(offer(6, e).pooled, 1);
assert.equal(entry(d), undefined);
assert.equal(entry(e).layer, pending.layer);
assert.equal(pixel(pending.layer), 50);
classMats.drainNraPending();
assert.ok(!classMats._nraPending.some(p => p.entry === pending), "old callback dropped despite rsId reuse");
flush();
registry.adoptTile(tile(2));
registry.setCellsVisible([cell(3)], true);
assert.deepEqual([1, 2, 3, 4, 5, 6].map(n => registry.hasCell(cell(n))), [false, true, true, false, true, true]);

for (let i = 0; i < 64; i++) {
  registry.releaseCells([cell(6)]);
  const m = material(100 + i);
  assert.equal(offer(6, m).pooled, 1);
  flush();
  assert.equal(entry(m).layer, pending.layer);
  assert.equal(pixel(entry(m).layer), 100 + i);
  assert.deepEqual([a, b, c].map(other => pixel(entry(other).layer)), [10, 20, 30]);
}
assert.equal(classMats.stats.layerReclaims, 65);
assert.equal(classMats.stats.layerRecycles, 65);
assert.equal(page.layerOf.size, 4);
assert.equal(classMats.stats.layerGrows, 0);
// Returning to a dungeon while the outer grid is frozen leaves the tile
// vacated. The current viewer must still be able to feed this room.
controller.onVacate(tile(7));
scene._viewerCell = cell(6);
assert.equal(offer(7, a).pooled, 0, "a distant cell is refused");
scene._viewerCell = lb(7) + 1;
assert.equal(offer(7, a).pooled, 0, "an outdoor viewer does not override a vacate");
scene._viewerCell = cell(7);
assert.equal(offer(7, a).pooled, 1);
const outdoor = new THREE.Mesh(geometry, b);
assert.equal(addSingletonsToPools([outdoor], scene, { domain: "st", lbKey: lb(7) }).pooled, 0);
flush();
assert.equal(registry.hasCell(cell(7)), true, "interior commits independently of the outdoor grid");
registry.releaseTile(tile(7));
assert.equal(offer(7, a).pooled, 1);
controller.onVacate(tile(7));
flush();
assert.equal(registry.hasCell(cell(7)), false, "a later vacate still cancels the pending feed");
_resetPoolWorldForTest();
console.log("PASS pool texture reuse across parked, hidden, queued and evicted cells");

// Same compressed-only path as the live client. The budget includes the
// whole BC7 mip chain and the actual size of the non-mipmapped normal plane.
globalThis.location.search = "?texCompressedOnly=on&packSource=on";
_setBc7SupportForTest(true);
assert.equal(initTexCompressedOnly({
  wasmNs: { surface_meta_sync() {}, pack_pvw_blocks() {} },
  controller: { armed: true },
}), true);
function compressed(w, value) {
  const levels = [];
  for (let r = w; r > 0; r >>= 1) {
    levels.push({ width: r, height: r, data: new Uint8Array(bc7LevelBytes(r, r)).fill(value) });
  }
  return new THREE.MeshStandardMaterial({ map: makeBc7Texture({ width: w, height: w, levels }) });
}
for (const [w, expected] of [[512, 54], [1024, 13]]) {
  const cm = new ClassMaterialRegistry({ preSizeBc7Nra: true });
  const first = compressed(w, 1);
  const rec = axisRecordOf(first, { domain: "ec", castShadow: false, receiveShadow: false });
  const key = classKeyOf(rec);
  assert.equal(cm.admit(key, first, rec).ok, true);
  const c = cm.classes.get(key);
  assert.equal(c.capacity, expected);
  for (let i = 1; i < expected; i++) {
    assert.equal(cm.admit(key, compressed(w, i + 1), rec).layer, i);
  }
  assert.equal(cm.admit(key, compressed(w, 88), rec).reason, "layerFull");
  const actual = c.arrays.diff.mipmaps.reduce((sum, mip) => sum + mip.data.byteLength, c.arrays.nra.image.data.byteLength);
  assert.equal(cm.census().pageBytes.allocated, actual);
  assert.ok(actual <= _ATLAS_LAYER_BUDGET_BYTES && actual * (1 + 1 / expected) > _ATLAS_LAYER_BUDGET_BYTES);
  for (const mip of c.arrays.diff.mipmaps) {
    assert.equal(mip.data[0], 1);
    assert.equal(mip.data.at(-1), expected);
  }
  const fullPlane = new THREE.DataTexture(new Uint8Array(w * w * 4), w, w);
  const next = compressed(w, 99);
  next.normalMap = fullPlane;
  assert.equal(cm.release(key, first.map.uuid), true);
  assert.equal(cm.admit(key, next, rec).ok, false, "preserve an incoming large plane via passthrough");
  assert.equal(cm._fitNra(c, next), false, "an asynchronous upgrade cannot grow beyond the budget");
  assert.equal(cm.stats.nraBudgetSkips, 1);
  assert.equal(c.nw, w / 2);
  assert.equal(cm.admit(key, compressed(w, 101), rec).layer, 0);
  for (const mip of c.arrays.diff.mipmaps) assert.equal(mip.data[0], 101);
  cm.dispose();
  const roomy = new ClassMaterialRegistry({ preSizeBc7Nra: true });
  roomy.admit(key, first, rec);
  assert.equal(roomy.admit(key, next, rec).ok, true);
  assert.equal(roomy.classes.get(key).nw, w, "larger normal grows when affordable");
  assert.equal(roomy.classes.get(key).capacity, roomy.classes.get(key).baseCapacity);
  roomy.dispose();
}
console.log("PASS compressed pages budget all mip levels and protect late relief upgrades");
