import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { installRigPalette } from "../scene3d/rig_palette.js";
import { installDepthBandSort } from "../scene3d/depth_band_sort.js";
import { installAsyncLinkGuard } from "../scene3d/async_link_guard.js";
import { __setRustFlagForTest } from "../scene3d/rust/scene_core.js";

function actor(count, mapCount = 2) {
  const root = new THREE.Group();
  root.userData.__entityInst = {};
  root.position.set(48117.35, 13, -37126.19);
  const maps = Array.from({ length: mapCount }, () => new THREE.DataTexture(new Uint8Array(4), 1, 1));
  const rows = [];
  for (let i = 0; i < count; ++i) {
    const parent = new THREE.Group();
    root.add(parent);
    parent.position.set(Math.sin(i), i / 4, Math.cos(i));
    parent.rotation.z = i * 0.3;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, 0, 1, i, 1, 0, 0], 3));
    geometry.setAttribute("normal", new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
    const material = new THREE.MeshStandardMaterial({ map: maps[i % maps.length], side: THREE.DoubleSide });
    material.userData.__paletteKey = "palette" + i;
    const object = new THREE.Mesh(geometry, material);
    object.userData.partIndex = i;
    parent.add(object);
    rows.push({ object, material, geometry, group: null, renderOrder: 0, groupOrder: 0 });
  }
  root.updateMatrixWorld(true);
  return rows;
}

// Keep assertion failures small. A draw retains an entire cyclic scene graph.
function sameDraws(actual, expected) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; ++i) assert.ok(actual[i] === expected[i], `different draw at ${i}`);
}

function setup() {
  const scene = new THREE.Scene(), cam = new THREE.PerspectiveCamera();
  cam.position.set(48118.13, 17, -37114.22);
  cam.updateMatrixWorld();
  const lists = new WeakMap();
  const renderer = {
    capabilities: { maxTextures: 32, maxVertexUniforms: 1024 },
    domElement: new EventTarget(),
    renderLists: { get(target) {
      if (!lists.has(target)) lists.set(target, { opaque: [], sort(fn) { if (fn) this.opaque.sort(fn); } });
      return lists.get(target);
    } },
    render(target, camera, items, order) {
      target.traverse(o => {
        if (o.name === "rig-palette") {
          assert.equal(o.material.visible, false);
          assert.equal(o.castShadow, false);
          o.geometry.attributes.position.onUploadCallback();
        }
      });
      const l = this.renderLists.get(target, 0);
      l.opaque = items.slice();
      l.sort(order);
      return l.opaque;
    },
  };
  installDepthBandSort(renderer, { perOctave: 0 });
  const api = installRigPalette(renderer, scene);
  function render(items, n = 1, order) {
    let result;
    for (let i = 0; i < n; i++) result = renderer.render(scene, cam, items, order);
    assert.equal(scene.children.length, 0);
    assert.equal(api.stats.errors, 0);
    return result;
  }
  return { scene, cam, renderer, api, render };
}

test("upload privately, preserve texels and update the current camera, pose and surface values", () => {
  const { scene, cam, api, render } = setup(), rows = actor(6);
  sameDraws(render(rows, 4), rows);
  const items = render(rows);
  assert.equal(items.length, 1);
  assert.equal(api.stats.last, 5);
  const { object, material, geometry } = items[0];
  assert.equal(object.parent, null);
  assert.equal(api.owns(object), true);
  assert.equal(api.owns(rows[0].object), false);
  assert.equal(material.visible, true);
  const shader = { ...THREE.ShaderLib.standard, uniforms: {} };
  material.onBeforeCompile(shader);
  assert.match(shader.vertexShader, /#define modelViewMatrix/);
  assert.equal(shader.fragmentShader.match(/texture2D\(hbMaps/g).length, 8);
  assert.deepEqual([...geometry.attributes.hbLayer.array], [0, 0, 0, 1, 1, 1, 0, 0, 0, 1, 1, 1, 0, 0, 0, 1, 1, 1]);
  const { hbMaps, hbView, hbNorm, hbWorld, hbRM } = shader.uniforms;
  assert.equal(hbMaps.value[1], rows[1].material.map);
  rows[2].material.roughness = 0.4;
  rows[2].material.metalness = 0.35;
  rows[2].object.matrixWorld.makeTranslation(48117.755, 14.123, -37124.678);
  object.onBeforeRender(null, scene, cam);
  const expected = new THREE.Matrix4().multiplyMatrices(cam.matrixWorldInverse, rows[2].object.matrixWorld);
  assert.deepEqual(hbView.value.slice(32, 48), Float32Array.from(expected.elements));
  assert.deepEqual(hbWorld.value.slice(32, 48), Float32Array.from(rows[2].object.matrixWorld.elements));
  assert.deepEqual(hbNorm.value.slice(18, 27), Float32Array.from(new THREE.Matrix3().getNormalMatrix(expected).elements));
  assert.deepEqual(hbRM.value.slice(4, 6), Float32Array.of(0.4, 0.35));
  assert.equal(rows[2].object.visible, true);
});

test("a sort change only rewrites indices, preserving order and the original draws on either side", () => {
  const { api, render } = setup(), rows = actor(5);
  rows[0].material.alphaTest = 0.2;
  rows[4].object.receiveShadow = true;
  const [first, item, last] = render(rows, 5);
  assert.equal(first, rows[0]);
  assert.equal(last, rows[4]);
  const result = render(rows, 1, (a, b) => b.object.id - a.object.id);
  sameDraws(result, [last, item, first]);
  assert.deepEqual([...item.geometry.index.array], [6, 7, 8, 3, 4, 5, 0, 1, 2]);
  assert.equal(api.stats.reorders, 1);
  assert.equal(api.stats.builds, 1);
  render(rows, 2);
  assert.equal(api.stats.reorders, 2);
  assert.equal(api.stats.builds, 1);
});

test("effects, non-identity UV transforms and geometry changes always fall back before submission", () => {
  const { api, render } = setup(), rows = actor(3);
  const { object: o, material: m, geometry: g } = rows[1];
  const [item] = render(rows, 5);
  const absent = () => sameDraws(render(rows), rows);
  m.transparent = true; absent(); m.transparent = false;
  m.color.g = 0.5; absent(); m.color.g = 1;
  m.emissive.r = 1; absent(); m.emissive.r = 0;
  m.map.offset.x = 0.25; absent(); m.map.offset.x = 0;
  m.map.matrixAutoUpdate = false; absent(); m.map.matrixAutoUpdate = true;
  m.map.channel = 1; absent(); m.map.channel = 0;
  m.aoMap = m.map; absent(); m.aoMap = null;
  m.onBeforeCompile = () => {}; absent(); delete m.onBeforeCompile;
  m.defines.MOD = 1; absent(); delete m.defines.MOD;
  o.onBeforeRender = () => {}; absent(); delete o.onBeforeRender;
  o.__hbWantCastShadow = true; absent(); o.__hbWantCastShadow = false;
  rows[2].groupOrder = 1; absent(); rows[2].groupOrder = 0;
  rows[1].renderOrder = 2; absent(); rows[1].renderOrder = 0;
  g.setDrawRange(0, 3); absent(); g.setDrawRange(0, Infinity);
  assert.ok(render(rows)[0] === item);
  assert.equal(api.stats.builds, 1);
  g.attributes.position.setX(0, 0.7);
  g.attributes.position.needsUpdate = true;
  absent();
  const [updated] = render(rows, 5);
  assert.notEqual(updated, item);
  assert.equal(updated.geometry.attributes.position.getX(3), Math.fround(0.7));
  g.setAttribute("normal", g.attributes.normal.clone());
  absent();
  m.map = m.map.clone();
  absent();
  const [remapped] = render(rows, 20);
  const shader = { ...THREE.ShaderLib.standard, uniforms: {} };
  remapped.material.onBeforeCompile(shader);
  assert.equal(shader.uniforms.hbMaps.value[1], m.map);
});

test("separate actors, sampler slots and matrix limits bound each draw", () => {
  const { render } = setup();
  const a = actor(17, 1), b = actor(12, 12), c = actor(2);
  const items = render([...a, ...b, ...c], 5);
  assert.deepEqual(items.map(x => x.geometry.attributes.position.count), [48, 3, 24, 12, 3, 3]);
  assert.equal(items[1], a[16]);
  assert.equal(items[4], c[0]);
  assert.equal(items[5], c[1]);
});

test("skip transient groups, throttle construction and release only owned resources", () => {
  const { scene, cam, renderer, api, render } = setup();
  const all = Array.from({ length: 6 }, () => actor(6)).flat();
  let disposed = 0, sourceDisposals = 0;
  for (const { material, geometry } of all) {
    for (const o of [material, material.map, geometry]) o.addEventListener("dispose", () => sourceDisposals++);
  }
  render(all, 3);
  assert.equal(api.stats.builds, 0);
  render(all);
  assert.equal(api.stats.builds, 4);
  const items = render(all, 2);
  assert.equal(items.length, 6);
  assert.equal(api.stats.vertices, 108);
  for (const { material, geometry } of items) {
    for (const o of [material, geometry]) o.addEventListener("dispose", () => disposed++);
  }
  sameDraws(render(all.slice(0, 4)), all.slice(0, 4));
  sameDraws(render(all), items);
  assert.equal(api.stats.builds, 6);
  scene.overrideMaterial = new THREE.MeshNormalMaterial();
  sameDraws(render(all), all);
  scene.overrideMaterial = null;
  sameDraws(renderer.render(new THREE.Scene(), cam, all), all);
  sameDraws(renderer.render(scene, new THREE.OrthographicCamera(), all), all);
  render([], 302);
  assert.equal(disposed, 12);
  assert.equal(api.stats.vertices, 0);
  render(all, 5);
  renderer.domElement.dispatchEvent(new Event("webglcontextrestored"));
  assert.equal(api.stats.vertices, 0);
  sameDraws(render(all), all);
  render(all, 5);
  api.off = true;
  assert.equal(api.stats.builds, api.stats.disposed);
  sameDraws(render(all), all);
  api.dispose();
  assert.equal(renderer.__hbRigPalette, undefined);
  assert.equal(sourceDisposals, 0);
  __setRustFlagForTest("rigPalette", false);
  try { assert.equal(installRigPalette(renderer, scene), null); }
  finally { __setRustFlagForTest("rigPalette", undefined); }
  renderer.getContext = () => ({ MAX_TEXTURE_IMAGE_UNITS: 1, getParameter: k => k === 1 ? 15 : 64 });
  assert.equal(installRigPalette(renderer, scene), null);
  renderer.getContext = () => ({ MAX_TEXTURE_IMAGE_UNITS: 1, getParameter: k => k === 1 ? 16 : 32 });
  installRigPalette(renderer, scene).dispose();
  renderer.capabilities.maxVertexUniforms = 256;
  assert.equal(installRigPalette(renderer, scene), null);
});

test("camera turns reuse distinct visible subsets and removing the actor frees both", () => {
  const { api, render } = setup(), rows = actor(6), left = rows.slice(0, 4);
  const [whole] = render(rows, 5), [part] = render(left, 5);
  assert.ok(whole !== part);
  assert.equal(whole.geometry.attributes.position.count, 18);
  assert.equal(part.geometry.attributes.position.count, 12);
  render([], 245);
  sameDraws(render(rows), [whole]);
  sameDraws(render(left), [part]);
  // A second occurrence of the same key cannot reuse the first submission.
  const separator = actor(1)[0];
  sameDraws(render([...rows, separator, ...rows]), [whole, separator, ...rows]);
  assert.equal(api.stats.builds, 2);
  rows[0].object.parent.parent.userData.__entityInst._disposed = true;
  render([]);
  assert.equal(api.stats.vertices, 0);
  assert.equal(api.stats.disposed, 2);
  assert.equal(api.owns(whole.object), false);
  assert.equal(api.owns(part.object), false);
});

test("asynchronous replacement waits for the background link and cancels queued work on disposal", async () => {
  const { api, scene, renderer, render } = setup(), rows = actor(3);
  const props = new WeakMap();
  let ready = false, calls = 0;
  renderer.renderBufferDirect = () => {};
  renderer.properties = { get(m) {
    if (!props.has(m)) props.set(m, {});
    return props.get(m);
  } };
  renderer.compile = root => {
    ++calls;
    root.traverse(o => { renderer.properties.get(o.material).currentProgram = { isReady: () => ready }; });
  };
  const guard = installAsyncLinkGuard(renderer, () => scene);
  sameDraws(render(rows, 5), rows);
  assert.equal(guard.pending, 0);
  for (const { material: m } of rows) {
    m.__hbLinkOkOwner = m;
    m.__hbLinkOk = m.version;
    m.__hbLinkOkCombo = guard.comboEpoch;
  }
  sameDraws(render(rows, 4), rows);
  assert.equal(guard.pending, 1);
  api.clear();
  assert.equal(guard.pending, 0);
  sameDraws(render(rows, 4), rows);
  await new Promise(resolve => setTimeout(resolve, 16));
  assert.equal(calls, 1);
  assert.equal(guard.stats.inFlight, 1);
  sameDraws(render(rows), rows);
  ready = true;
  await new Promise(resolve => setTimeout(resolve, 24));
  assert.equal(guard.stats.inFlight, 0);
  assert.equal(render(rows).length, 1);
  api.dispose();
  guard.uninstall();
});
