import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { createRigShadowBatch } from "../scene3d/rig_shadow_batch.js";
import { installShadowCasterList, uninstallShadowCasterList } from "../scene3d/shadow_caster_list.js";

function actor(count, offset = 0) {
  const root = new THREE.Group(), leaves = [];
  root.userData.__entityInst = {};
  root.position.set(44960 + offset, 10.7, -47880);
  for (let i = 0; i < count; ++i) {
    const parent = new THREE.Group();
    root.add(parent);
    parent.position.set(0.7 * Math.sin(i), i / count, 0);
    parent.rotation.x = i * 0.01;
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, 0, 1, 0, 1, 0, 1], 3));
    if (i % 2) g.setIndex([0, 2, 1]);
    const o = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ side: THREE.DoubleSide }));
    o.castShadow = true;
    o.userData.partIndex = i;
    parent.add(o);
    leaves.push(o);
  }
  root.updateMatrixWorld(true);
  return { root, leaves };
}

test("rig shadow positions, per-light pose and world bounds track every part", () => {
  const { root, leaves } = actor(23);
  const batch = createRigShadowBatch();
  const list = leaves.slice();
  assert.equal(batch.compact(list), 22);
  const [proxy] = list;
  assert.equal(proxy.parent, null);
  const g = proxy.geometry;
  const shader = { vertexShader: THREE.ShaderLib.depth.vertexShader, uniforms: {} };
  proxy.customDepthMaterial.onBeforeCompile(shader);
  assert.doesNotMatch(shader.vertexShader, /#include <project_vertex>/);
  assert.match(shader.vertexShader, /projectionMatrix \* mvPosition/);
  const camera = new THREE.OrthographicCamera();
  for (const dz of [0, 75]) {
    camera.position.set(44942, 118, -47878 + dz);
    camera.lookAt(root.position);
    camera.updateMatrixWorld();
    leaves[0].parent.position.z = dz * 0.03;
    root.updateMatrixWorld(true);
    const next = leaves.slice();
    batch.compact(next);
    assert.equal(next[0], proxy);
    proxy.onBeforeShadow(null, proxy, null, camera);
    for (const [i, o] of leaves.entries()) {
      const mv = new THREE.Matrix4().multiplyMatrices(camera.matrixWorldInverse, o.matrixWorld);
      const expected = Float32Array.from(mv.elements);
      assert.deepEqual(shader.uniforms.hbView.value.slice(16 * i, 16 * i + 16), expected);
      for (let j = 0; j < 3; ++j) {
        const p = new THREE.Vector3().fromBufferAttribute(g.attributes.position, i * 3 + j);
        assert.equal(g.attributes.hbPart.getX(i * 3 + j), i);
        assert.deepEqual(p, new THREE.Vector3().fromBufferAttribute(o.geometry.attributes.position,
          o.geometry.index?.getX(j) ?? j));
        assert.ok(proxy.boundingSphere.distanceToPoint(p.applyMatrix4(o.matrixWorld)) < 1e-8);
      }
    }
  }
  batch.clear();
});

test("keep custom shaders, cutouts and other casters separate from solid surfaces", () => {
  const { leaves } = actor(40);
  const b = actor(5);
  const other = actor(7);
  delete other.root.userData.__entityInst;
  leaves[0].material.alphaTest = 0.4;
  leaves[1].material.transparent = true;
  leaves[5].customDepthMaterial = new THREE.MeshDepthMaterial();
  leaves[6].onBeforeShadow = () => {};
  leaves[7].material.shadowSide = THREE.FrontSide;
  leaves[8].geometry.setDrawRange(0, 3);
  leaves[9].isSkinnedMesh = true;
  leaves[10].material = [leaves[10].material];
  const retained = [...leaves.slice(0, 2), ...leaves.slice(5, 11), ...other.leaves];
  const all = [...leaves, ...b.leaves, ...other.leaves];
  const batch = createRigShadowBatch();
  batch.compact(all);
  assert.equal(all.length, retained.length + 2);
  assert.deepEqual(all.filter(o => o.parent), retained);
  assert.deepEqual(all.filter(o => !o.parent).map(o => o.geometry.attributes.position.count), [96, 15]);
  batch.clear();
});

test("an unlabelled attachment or custom bound inside a rig keeps its own draw", () => {
  const { leaves } = actor(9);
  const batch = createRigShadowBatch();
  delete leaves[1].userData.partIndex;
  leaves[4].boundingSphere = new THREE.Sphere(new THREE.Vector3(), 20);
  const list = leaves.slice();
  assert.equal(batch.compact(list), 6);
  assert.deepEqual(list.slice(1), [leaves[1], leaves[4]]);
  assert.equal(list[0].geometry.attributes.position.count, 7 * 3);
  batch.clear();
});

test("a failed walk cannot insert parts from an older rig into the next shadow", () => {
  const { leaves } = actor(12), next = actor(8);
  const batch = createRigShadowBatch();
  const last = leaves.at(-1);
  Object.defineProperty(last, "material", { get() { throw Error("interrupted walk"); } });
  assert.throws(() => batch.compact(leaves.slice()), /interrupted walk/);
  const list = next.leaves.slice();
  assert.equal(batch.compact(list), 7);
  assert.equal(list[0].geometry.attributes.position.count, 8 * 3);
  batch.clear();
});

test("buffer changes, equipment replacement and removal free only the proxy", () => {
  const { root, leaves } = actor(35);
  const scene = new THREE.Scene();
  scene.add(root);
  const batch = createRigShadowBatch();
  const update = () => {
    const a = leaves.slice();
    batch.compact(a);
    assert.equal(a.length, 4, "one uniform block and three loose parts");
    return a[0];
  };
  let disposed = 0, originalDisposals = 0;
  for (const o of leaves) o.geometry.addEventListener("dispose", () => originalDisposals++);
  const watch = proxy => {
    proxy.geometry.addEventListener("dispose", () => disposed++);
    proxy.material.addEventListener("dispose", () => disposed++);
    return proxy;
  };
  let last = watch(update());
  const changed = () => {
    const next = watch(update());
    assert.notEqual(next, last);
    assert.equal(update(), next);
    last = next;
  };
  leaves[0].geometry.attributes.position.needsUpdate = true;
  changed();
  leaves[1].geometry.index.needsUpdate = true;
  changed();
  leaves[2].geometry = leaves[2].geometry.clone();
  changed();
  assert.equal(disposed, 6);
  batch.compact([]);
  assert.equal(update(), last, "reuse after a frame out of view");
  scene.remove(root);
  batch.compact([]);
  assert.equal(disposed, 8);
  batch.clear();
  assert.equal(originalDisposals, 0);
});

test("the wrapper respects original visibility and layers, including offscreen rigs", () => {
  const { root, leaves } = actor(20);
  const scene = new THREE.Scene(), dyn = new THREE.Group();
  scene.add(dyn);
  dyn.add(root);
  const camera = new THREE.PerspectiveCamera(), sun = new THREE.DirectionalLight();
  let draw;
  const sm = {
    __hbShadowDynamicRoot: dyn, type: THREE.PCFShadowMap,
    render(_lights, subject) { draw = subject.children.slice(); },
  };
  const renderer = { shadowMap: sm };
  installShadowCasterList(renderer, { force: true });
  leaves[0].castShadow = false;
  leaves[1].visible = false;
  leaves[2].parent.visible = false;
  leaves[3].layers.set(1);
  function run(light = sun) {
    sm.render([light], scene, camera);
    return draw;
  }
  try {
    assert.equal(run().length, 1);
    assert.equal(draw[0].geometry.attributes.position.count, 16 * 3);
    const first = draw[0];
    root.visible = false;
    assert.equal(run().length, 0);
    sm.__hbShadowOnlyRoots = [root];
    assert.equal(run()[0], first);
    let disposals = 0;
    first.geometry.addEventListener("dispose", () => { disposals++; });
    assert.equal(run(new THREE.PointLight()).length, 16);
    assert.equal(disposals, 1);
    assert.notEqual(run()[0], first);
    root.visible = true;
    sm.type = THREE.VSMShadowMap;
    run(); // one unmodified render on a map type change
    assert.equal(run().length, 16);
  } finally {
    uninstallShadowCasterList(renderer);
  }
});
