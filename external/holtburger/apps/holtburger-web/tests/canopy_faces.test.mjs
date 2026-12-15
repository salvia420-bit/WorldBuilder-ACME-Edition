import { test } from "node:test";
import assert from "node:assert/strict";
import * as T from "three";
import { canopyDrawGroups } from "../scene3d/canopy_faces.js";

const wind = { ids: ["deformation.windSwayGpu"] };
const count = group => group.geometry.index?.count ?? group.geometry.attributes.position.count;

function setup(indexed) {
  const mats = new Map();
  function group(id, index) {
    const mat = new T.MeshStandardMaterial({ map: new T.Texture(), alphaTest: 0.5, side: T.DoubleSide });
    mat.userData.__texRsId = 0x06001111;
    mats.set(id, mat);
    const g = new T.BufferGeometry();
    g.setAttribute("position", new T.Float32BufferAttribute([
      0,0,0, 1,0,0, 0,1,0, -1,0,0, 0,0,1,
    ], 3));
    g.setAttribute("uv", new T.Float32BufferAttribute([0,0, 1,0, 0,1, 1,0, 1,1], 2));
    g.setIndex(index);
    g.computeVertexNormals();
    const geometry = indexed ? g : g.toNonIndexed();
    geometry.userData.__statContentKey = "original";
    return { surfaceDid: id, geometry, doubleSided: true };
  }
  const small = group(2, [2, 1, 0, 2, 3, 4]);
  const large = group(3, [0, 1, 2, 0, 2, 3, 0, 1, 4]);
  const groups = [small, large];
  const materials = { getCached: id => mats.get(id) };
  const draw = (plan = wind, lods = null) => canopyDrawGroups(groups, materials, plan, lods);
  return { groups, small, large, draw, m: mats.get(2) };
}

for (const indexed of [true, false]) {
  test(`keep unique triangles and the original cache entry (indexed ${indexed})`, () => {
    const { groups, small, large, draw } = setup(indexed);
    const result = draw();
    assert.equal(draw(), result);
    assert.deepEqual(groups.map(count), [6, 9]);
    assert.deepEqual(result.map(count), [3, 9]);
    assert.equal(result[1], large);
    const g = result[0].geometry;
    assert.equal(!!g.index, indexed);
    assert.equal(small.geometry.userData.__statContentKey, "original");
    assert.notEqual(g.userData.__statContentKey, "original");
    const points = [0, 1, 2].map(i => new T.Vector3().fromBufferAttribute(g.attributes.position, g.index?.array[i] ?? i).toArray());
    assert.deepEqual(points, [[0, 1, 0], [-1, 0, 0], [0, 0, 1]]);
    let disposed = 0;
    g.addEventListener("dispose", () => disposed++);
    small.geometry.dispose();
    assert.equal(disposed, 1);
  });
}

test("fully redundant parts leave one draw regardless of decoder order", () => {
  for (const reverse of [true, false]) {
    const f = setup(true);
    f.small.geometry.setIndex([2, 1, 0]);
    if (reverse) f.groups.reverse();
    assert.deepEqual(f.draw(), [f.large]);
  }
});

test("a retail luminosity using the cutout itself can resolve after preload", () => {
  const f = setup(true);
  const tex = f.m.map;
  f.m.map = null;
  assert.equal(f.draw(), f.groups);
  f.m.emissive.set(0xffffff);
  f.m.map = f.m.emissiveMap = tex;
  f.m.userData.__surfaceLuminosity = 0.235294;
  f.m.alphaTest = 200 / 255;
  assert.deepEqual(f.draw().map(count), [3, 9]);
});

test("preserve seams, offsets, independent levels and dissimilar materials", () => {
  for (const change of [
    f => f.small.geometry.attributes.uv.setX(0, 0.02),
    f => f.small.geometry.attributes.position.setZ(0, 0.00001),
    f => { f.small.doubleSided = false; },
    f => { f.m.side = T.FrontSide; },
    f => { f.m.userData.__texRsId++; },
    f => { f.m.map.offset.y = 0.1; },
    f => { f.m.alphaTest = 0.1; },
    f => { f.m.transparent = true; },
    f => { f.m.color.set(0x807e77); },
    f => { f.m.emissiveMap = new T.Texture(); },
    f => { f.m.emissive.set(0x807e77); },
    f => {
      f.m.userData.__surfaceLuminosity = 0.15;
      f.m.emissive.set(0xffffff);
      f.m.emissiveMap = new T.Texture();
    },
  ]) {
    const f = setup(true);
    change(f);
    assert.equal(f.draw(), f.groups);
  }
  const f = setup(true);
  assert.equal(f.draw(null), f.groups);
  assert.equal(f.draw(wind, new Map([[3, []]])), f.groups);
});
