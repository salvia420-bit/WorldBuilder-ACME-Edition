import assert from "node:assert/strict";
import {
  previewRelief,
  copyReliefTile,
  paintRelief,
  buildingPlan,
  createMapRelief,
} from "../plugins/map-relief.js";

// One 24 m cell in each region, using the actual row stride.
const size = 2041 * 2;
const grid = {
  table: Float32Array.from({ length: 256 }, (_, i) => i * 2),
  types: new Uint8Array(size).fill(1),
  hIdx: new Uint8Array(size),
  typesDericost: new Uint8Array(size).fill(15),
  hIdxDericost: new Uint8Array(size),
};
const cell = (density = 1, x = 0, y = 1) => {
  const bytes = paintRelief(copyReliefTile(grid, x, y, 1, 1), density);
  assert.ok(bytes.every((v, i) => i % 4 !== 3 || v === 255));
  return bytes;
};
const grass = cell();
assert.ok(grass[1] > grass[0] && grass[1] > grass[2]);
const water = cell(1, 0, 2300);
assert.ok(water[2] > water[0] && water[2] > water[1]);
assert.deepEqual(cell(1, -2), water);
const tiny = previewRelief(copyReliefTile(grid, 0, 2, 1, 2));
assert.equal(tiny.width, 2);
assert.equal(tiny.height, 3);
assert.deepEqual(tiny.data.slice(0, 4), water, "the top row faces north");
assert.deepEqual(tiny.data.slice(-4), grass);
const regional = previewRelief(copyReliefTile(grid, 0, 1, 534, 410));
assert.ok(regional.width <= 256 && regional.height <= 256);
assert.ok(regional.width * regional.step >= 534 && regional.height * regional.step >= 410);
grid.types.fill(128);
assert.deepEqual(cell(), water);
grid.types.fill(1);
const snow = cell(1, 0, 68928 / 24 + 1);
assert.ok(snow[0] > grass[0] && snow[2] > grass[2]);

grid.types[2041] = 1 | 32;
grid.types[1] = 1 | 64;
const diagonal = cell(9);
const red = (x, y) => diagonal[(y * 9 + x) * 4];
for (let i = 0; i < 9; i++) assert.ok(red(i, i) > red(8, 0), "a connected road across the NW-SE diagonal");
assert.equal(red(0, 8), grass[0]);
grid.types.fill(1);
grid.hIdx[1] = grid.hIdx[2042] = 6;
assert.notDeepEqual(cell(), grass);
grid.hIdx.fill(0);

// Two strokes cross tile boundaries at a road vertex. A continuous
// diagonal has the same width on either side and through the join.
const n = 4,
  pitch = n + 1,
  density = 24,
  side = n * density;
const road = {
  types: new Uint8Array(pitch ** 2).fill(1),
  hIdx: new Uint8Array(pitch ** 2),
  table: grid.table,
  cols: n,
  rows: n,
};
for (let i = 0; i < pitch; i++) road.types[i * (pitch + 1)] |= 32;
const pixels = paintRelief(road, density);
const pixel = (x, y) => pixels[(x + (side - 1 - y) * side) * 4];
for (let i = 24; i < 72; i++) {
  for (let j = -7; j <= 7; j++) {
    assert.equal(pixel(i, i + j), pixel(36, 36 + j), "consistent SW to NE diagonal");
  }
}
road.types.fill(1);
for (let i = 0; i < pitch; i++) road.types[i * pitch + n - i] |= 64;
const mirrored = paintRelief(road, density);
for (let i = 24; i < 72; i++) {
  for (let j = -7; j <= 7; j++) {
    assert.equal(
      mirrored[(side - 1 - i + (side - 1 - i - j) * side) * 4],
      pixel(i, i + j),
      "opposite diagonal",
    );
  }
}
// A river should have a sharp bank and full colour on either side.
grid.types.fill(1);
grid.types[1] = grid.types[2042] = 20;
const river = cell(24);
assert.deepEqual(river.slice(4, 8), grass);
assert.deepEqual(river.slice(88, 92), water);
assert.ok(river[13 * 4 + 2] > river[13 * 4 + 1], "water at 56 percent");
assert.ok(river[9 * 4 + 1] > river[9 * 4 + 2], "land at 40 percent");
grid.types.fill(1);

// Drive the real asynchronous protocol. Transfer lists must not detach
// either of the grids still in use by the flight renderer.
const ctx = {
  save() {},
  restore() {},
  fillRect() {},
  drawImage(...args) {
    this.args = args;
  },
  putImageData() {
    this.uploads++;
  },
  uploads: 0,
};
const requests = [];
const worker = {
  postMessage(msg, buffers) {
    requests.push(structuredClone(msg, { transfer: buffers }));
  },
  terminate() {
    this.closed = true;
  },
};
globalThis.ImageData = class {
  constructor(bytes, w, h) {
    assert.equal(bytes.length, w * h * 4);
  }
};
let updates = 0;
const layer = createMapRelief({
  makeCanvas: () => ({ getContext: () => ctx }),
  makeWorker: () => worker,
  invalidate: () => updates++,
});
const { draw } = layer;
function finish() {
  const { tile, density } = requests.shift();
  worker.onmessage({ data: paintRelief(tile, density) });
}
assert.equal(draw(ctx, null, null, 0, 0, 1, 1, 300, 200), false);
const first = () => draw(ctx, grid, null, 0, 24, 1, 1.1, 300, 200);
assert.equal(first(), true);
assert.equal(grid.types.length, size);
assert.equal(grid.hIdx.length, size);
assert.ok(requests[0].tile.types.length < size);
assert.equal(ctx.uploads, 1, "a preview appears before the worker replies");
assert.ok(ctx.args[0].width <= 256 && ctx.args[0].height <= 256);
first();
assert.equal(ctx.uploads, 1, "no repeated uploads while waiting");
finish();
first();
const [, x, y] = ctx.args;
draw(ctx, grid, null, 5, 26, 1, 1.1, 300, 200);
assert.ok(Math.abs(ctx.args[1] - x + 5) < 0.001 && Math.abs(ctx.args[2] - y - 2.2) < 0.001);
assert.equal(ctx.uploads, 2, "a small pan reuses the raster");
draw(ctx, grid, null, 300, 26, 1, 1.1, 300, 200);
for (let i = 0; i < 80; i++) draw(ctx, grid, null, 300 + 10 * i, 26, 0.2, 0.22, 300, 200);
assert.equal(requests.length, 1, "wheel zoom does not build a backlog");
finish();
draw(ctx, grid, null, 1100, 26, 0.2, 0.22, 300, 200);
finish();
assert.equal(ctx.uploads, 6, "leaving the padded area and changing detail level regenerate it");
first();
layer.dispose();
assert.equal(worker.closed, true);
finish();
assert.equal(updates, 3, "a late reply cannot redraw the closed map");
assert.equal(first(), false);

const p = { count: 2, getX: (i) => i * 8, getY: (i) => i * 12 };
const mesh = { isMesh: true, geometry: { attributes: { position: p } }, matrixWorld: {} };
const group = { position: { x: 2500, y: 4700 }, traverse: (fn) => fn(mesh) };
mesh.matrixWorld.elements = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 2500, 4700, 12, 1];
const footprint = [
  [
    [2500, 4700],
    [2500, 4708],
    [2488, 4708],
    [2488, 4700],
  ],
];
assert.deepEqual(buildingPlan(group), footprint);
mesh.matrixWorld.elements = [0, 0, -1, 0, -1, 0, 0, 0, 0, 1, 0, 0, 2500, 12, -4700, 1];
assert.deepEqual(buildingPlan(group), footprint);
mesh.matrixWorld.elements[12] = 0;
assert.deepEqual(buildingPlan(group), [], "ignore stale transforms");
console.log("map relief passed");
