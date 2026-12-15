// Exercise the real three.js bounds and the render-list seam. The fake GL
// surface controls when (and whether) a box query returns a verdict.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { OcclusionCuller } from "../scene3d/occlusion_cull.js";
import { sceneryOcclusionEnabled } from "../scene3d/scenery_occlusion.js";
import { installDepthBandSort } from "../scene3d/depth_band_sort.js";

function setup({ mode = "on", n = 2 } = {}) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.15, 600);
  const rt = new THREE.WebGLRenderTarget(1280, 720, { samples: 4 });
  rt.texture.name = "MsaaWorld.Buffer";
  const list = { opaque: [], sort() {} };
  const gl = {
    ANY_SAMPLES_PASSED_CONSERVATIVE: 1, QUERY_RESULT_AVAILABLE: 2, QUERY_RESULT: 3,
    issued: 0, created: 0, deleted: 0, active: null, ready: true, generation: 0, hit: false,
    createQuery() { this.created++; return { generation: this.generation }; },
    beginQuery(_kind, q) {
      assert.equal(this.active, null);
      assert.equal(q.generation, this.generation);
      this.issued++;
      this.active = q;
    },
    endQuery() {
      this.active.hit = this.hit;
      this.active = null;
    },
    getQueryParameter(q, type) {
      assert.equal(q.generation, this.generation);
      return type === this.QUERY_RESULT_AVAILABLE ? this.ready : q.hit;
    },
    deleteQuery(q) { assert.equal(q.generation, this.generation); this.deleted++; },
  };
  const renderer = {
    getContext: () => gl, getRenderTarget: () => rt, info: { render: { calls: 0 } },
    renderLists: { get: () => list }, props: {}, properties: { get() { return renderer.props; } },
    render(scene, cam, draw) {
      this.renderLists.get(scene, 0).sort();
      for (const m of occ.scenery?.root.children ?? []) {
        if (!occ.scenery.root.visible || !m.visible) continue;
        m.onBeforeRender(renderer, scene, cam);
        if (draw) renderer.info.render.calls++;
        m.onAfterRender(renderer);
      }
    },
  };
  assert.ok(installDepthBandSort(renderer));
  const occ = new OcclusionCuller(THREE, renderer, scene, { mode, scenery: true });
  const batches = [];
  const mesh = new THREE.BoxGeometry(1, 3, 2);
  for (let k = 0; k < n; ++k) {
    const bm = new THREE.BatchedMesh(3, 48, 72, new THREE.MeshBasicMaterial());
    const id = bm.addGeometry(mesh);
    for (let i = 0; i < 2; ++i) {
      const inst = bm.addInstance(id);
      bm.setMatrixAt(inst, new THREE.Matrix4().makeTranslation(i, 4, -40));
      if (i === 1) bm.setVisibleAt(inst, false);
    }
    bm.userData = { __staticBatchCrossLb: true, __memo: { epoch: 1 } };
    scene.add(bm);
    batches.push(bm);
  }
  function frame({ armed = true, layer = 0, draw = true, change, cam = camera } = {}) {
    camera.updateMatrixWorld();
    occ.beginFrame(camera, armed, layer);
    const items = batches.map(object => ({ object, material: object.material, group: null }));
    list.opaque = [{ object: { id: "first" } }, ...items, { object: { id: "last" } }];
    change?.();
    renderer.render(scene, cam, draw);
    assert.equal(list.opaque[0].object.id, "first");
    assert.equal(list.opaque.at(-1).object.id, "last");
    assert.equal(gl.active, null);
    return list.opaque.length - 2;
  }
  function settle(options) {
    for (let i = 0; i < 30; ++i) frame(options);
    return frame(options);
  }
  return { scene, camera, rt, gl, renderer, occ, batches, frame, settle };
}

test("off by default and subordinate to the existing rigs-only mode", () => {
  for (const v of ["", "?sceneryOcclusion", "?sceneryOcclusion=off", "?sceneryOcclusion=x1"]) {
    assert.equal(sceneryOcclusionEnabled(v), false);
  }
  for (const v of ["ON", "1", "True", "yes"]) assert.equal(sceneryOcclusionEnabled("?sceneryOcclusion=" + v), true);
  const { occ, settle, gl } = setup({ mode: "rigs" });
  assert.equal(occ.scenery, null);
  assert.equal(settle(), 2);
  assert.equal(gl.issued, 0);
});

test("discovery, two grouped checks, then one draw to guard parked and visible instances", () => {
  const { frame, occ, gl, batches } = setup();
  for (let i = 0; i < 11; ++i) assert.equal(frame(), 2);
  // The builder can stop after its first box if the CPU budget runs out.
  for (let i = 0; i < 6 && occ.scenery.stats.groupTests < 2; ++i) assert.equal(frame(), 2);
  assert.equal(occ.scenery.stats.groupTests, 2);
  assert.equal(frame(), 0);
  assert.equal(occ.scenery.status().boxes, 4);
  const issued = gl.issued;
  assert.equal(frame(), 0);
  assert.equal(gl.issued, issued + 1);
  assert.ok(batches.every(bm => bm.visible));
  gl.hit = true;
  frame();
  assert.equal(frame(), 2);
  assert.equal(occ.scenery.stats.revealed, 2);
  assert.equal(occ.scenery.stats.failures, 0);
});

test("undefined, lost, delayed and unissued results fail open", () => {
  for (const value of [null, undefined, true]) {
    const { settle, gl } = setup();
    gl.hit = value;
    assert.equal(settle(), 2);
  }
  const { settle, frame, gl, occ } = setup();
  assert.equal(settle(), 0);
  gl.ready = false;
  for (let i = 0; i < 5; ++i) assert.equal(frame(), 2);
  assert.equal(occ.scenery.status().groups, 0);
  assert.equal(setup().settle({ draw: false }), 2);
  const f = setup();
  f.gl.getQueryParameter = () => { throw new Error("dropped"); };
  assert.equal(f.settle(), 2);
  assert.ok(f.occ.scenery.stats.failures > 0);
});

test("world transform, membership, instance data and materials invalidate individual batches", () => {
  for (const mutate of [
    b => b.userData.__memo.epoch++,
    b => b.matrixWorld.makeTranslation(0, 0, 1),
    b => b.setMatrixAt(0, new THREE.Matrix4()),
    b => { b.material.needsUpdate = true; },
    b => { b.material = b.material.clone(); },
    b => { b.material.userData.__vfxSetKey = "unknown"; },
  ]) {
    const f = setup();
    assert.equal(f.settle(), 0);
    mutate(f.batches[0]);
    assert.equal(f.frame(), 1);
    assert.equal(f.occ.scenery.stats.stale, 1);
  }
});

test("use full padded wind bounds and reject near, transparent and displaced scenery", () => {
  const f = setup();
  const [a, b] = f.batches;
  a.material.userData.__vfxSetKey = "deformation.windSwayGpu";
  b.setMatrixAt(1, new THREE.Matrix4());
  f.renderer.props.uniforms = { uWindAmp: { value: 0.1 }, uWindFlutter: { value: 0.3 } };
  assert.equal(f.settle(), 1);
  assert.ok(f.occ.scenery.candidates.get(a).pad > 5);
  f.renderer.props.uniforms.uWindAmp.value = 0.2;
  assert.equal(f.frame(), 2);
  const g = setup();
  g.batches[0].material.transparent = true;
  g.batches[1].material.displacementMap = {};
  assert.equal(g.settle(), 2);
});

test("exclude shadow, override and auxiliary passes", () => {
  const f = setup();
  assert.equal(f.settle(), 0);
  const s = f.occ.scenery;
  assert.equal(s.material.transparent, false);
  assert.equal(s.material.colorWrite, false);
  assert.equal(s.material.depthWrite, false);
  assert.ok(s.root.userData.__punchPhase > 3, "sample after terrain and before transparents");
  const object = s.groups[0].mesh;
  const op = [{ object, material: object.material }, { object: f.batches[1], material: f.batches[1].material }];
  f.scene.overrideMaterial = new THREE.MeshNormalMaterial();
  s.filter(f.camera, f.scene, op);
  assert.equal(op.length, 1);
  assert.equal(op[0].object, f.batches[1]);
  f.scene.overrideMaterial = null;
  assert.equal(f.frame({ cam: f.camera.clone() }), 2);
  f.rt.texture.name = "Reflection";
  assert.equal(f.frame(), 2);
  f.rt.texture.name = "MsaaWorld.Buffer";
  f.scene.overrideMaterial = new THREE.MeshNormalMaterial();
  assert.equal(f.settle(), 2);
});

test("fail open on unconventional depth tests and very wide near-plane corners", () => {
  const f = setup();
  f.camera.fov = 165;
  f.camera.aspect = 4;
  f.camera.updateProjectionMatrix();
  f.batches[0].material.depthFunc = THREE.AlwaysDepth;
  f.batches[1].setMatrixAt(0, new THREE.Matrix4().makeTranslation(4.1, 0, -0.15));
  assert.equal(f.settle(), 2);
  assert.equal(f.occ.scenery.stats.tests, 0);
});

test("restore immediately on a pan, a late cut, an FOV change, resize, scissor or layer change", () => {
  for (const action of [
    f => { f.camera.position.x += 0.0001; },
    f => ({ change() { f.camera.matrixWorld.elements[12] += 0.001; } }),
    f => { f.camera.fov = 62; f.camera.updateProjectionMatrix(); },
    f => f.rt.setSize(640, 360),
    f => { f.rt.samples = 0; },
    f => { f.rt.scissorTest = true; },
    f => { f.rt.viewport.z = 8; },
    f => { f.camera.layers.enable(3); },
    () => ({ layer: 1 }),
    () => ({ armed: false }),
  ]) {
    const f = setup();
    assert.equal(f.settle(), 0);
    assert.equal(f.frame(action(f)), 2);
    assert.equal(f.occ.scenery.status().groups, 0);
    assert.equal(f.occ.scenery.status().candidates, 0);
  }
});

test("restore and disposal release pending queries, meshes and the renderer hook", () => {
  const f = setup();
  assert.equal(f.settle(), 0);
  f.gl.generation++;
  const created = f.gl.created;
  f.occ.contextRestored();
  assert.equal(f.frame(), 2);
  assert.equal(f.settle(), 0);
  f.occ.setScenery(false);
  assert.equal(f.frame(), 2);
  assert.equal(f.gl.created - created, f.gl.deleted);
  f.occ.setScenery(true);
  assert.equal(f.settle(), 0);
  f.occ.dispose();
  assert.equal(f.gl.created - created, f.gl.deleted);
  assert.equal(f.renderer.__hbSceneryCull, undefined);
  assert.equal(f.occ.group.parent, null);
});
