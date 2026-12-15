import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { particleModels } from "../scene3d/particles/model_cache.js";
import {
  allParticleManagers, ParticleManager, sharedAlphaBuckets,
} from "../scene3d/particles/particle_manager.js";
import { gpManagerState } from "../scene3d/particles/gpu_particles.js";

const model = 0x0100001a;
const surface = 0x0800002b;
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

test("one in-flight geometry for both factories, every transferred mesh released", async () => {
  let fetches = 0, releases = 0, bundles = 0;
  const parts = [];
  const pending = deferred();
  const geometry = new THREE.PlaneGeometry();
  geometry.addEventListener("dispose", () => releases++);
  const cache = particleModels({
    fetchBuildingPlacement(id) {
      assert.equal(id, model);
      ++fetches;
      return pending.promise;
    },
  }, mesh => {
    assert.equal(mesh.i, 0);
    return { groups: [{ geometry }], surfaceDids: [surface] };
  });
  assert.equal(await cache.get(0), null);
  const a = cache.get(model), b = cache.get(model);
  assert.equal(a, b);
  pending.resolve({
    partCount: 3,
    takePartMeshes: () => [0, 1, 2].map(i => ({
      i, free() { parts.push(i); if (i === 1) throw Error("invalid"); },
    })),
    free() { bundles++; },
  });
  assert.deepEqual(await a, { geometry, surfaceDid: surface });
  assert.equal(geometry.userData.__cacheOwned, true);
  assert.equal(await b, await cache.get(model));
  assert.equal(bundles, 1);
  assert.equal(fetches, 1);
  assert.deepEqual(parts, [0, 1, 2]);
  assert.equal(releases, 0);
  cache.dispose();
  cache.dispose();
  assert.equal(await cache.get(model), null);
  assert.equal(releases, 1);
});

test("missing or damaged models never poison the next lookup", async () => {
  let calls = 0, freed = 0, warnings = 0;
  const orig = console.warn;
  const cache = particleModels({
    fetchBuildingPlacement() {
      ++calls;
      if (calls === 1) return null;
      if (calls === 2) throw Error("offline");
      return {
        partCount: calls === 3 ? 0 : 2,
        free() { freed++; },
        takePartMeshes() {
          if (calls === 4) throw Error("moved");
          return [1, 2].map(() => ({ free() { freed++; } }));
        },
      };
    },
  }, () => {
    if (calls === 5) throw Error("bad vertices");
    return { groups: [{ geometry: new THREE.PlaneGeometry(), surfaceDid: surface }] };
  });
  try {
    console.warn = () => warnings++;
    for (let i = 0; i < 5; ++i) assert.equal(await cache.get(model), null);
    assert.equal((await cache.get(model)).surfaceDid, surface);
    assert.equal(freed, 8);
    assert.equal(warnings, 3);
  } finally {
    console.warn = orig;
    cache.dispose();
  }
});

test("a download that outlives the scene returns the bundle without decoding", async () => {
  const job = deferred();
  let released = 0, decoded = 0;
  const cache = particleModels({ fetchBuildingPlacement() { return job.promise; } }, () => decoded++);
  const read = cache.get(model);
  cache.dispose();
  job.resolve({ partCount: 2, free() { released++; }, takePartMeshes() { decoded++; } });
  assert.equal(await read, null);
  assert.equal(released, 1);
  assert.equal(decoded, 0);
});

const request = () => ({
  parent: new THREE.Object3D(),
  emitterInfo: {
    id: 0x3200001a, emitterType: 1, particleType: 2, hwGfxObjId: model,
    birthrate: 0.03, maxParticles: 4, initialParticles: 1, totalParticles: 0,
    totalSeconds: 3, lifespan: 1, offsetDirZ: 1, startScale: 1, finalScale: 1,
  },
});

test("teardown drains active emitters and pooled clones but keeps outside materials", async () => {
  const before = allParticleManagers();
  const scene = new THREE.Group();
  const base = new THREE.MeshBasicMaterial();
  const geometry = new THREE.PlaneGeometry();
  let bases = 0, disposed = 0, models = 0;
  const removed = [];
  base.userData.__cacheOwned = true;
  base.addEventListener("dispose", () => bases++);
  const mgr = new ParticleManager({
    scene, cellLookup: () => null, geometryFactory: () => geometry,
    materialFactory: () => base, disposeModels() { models++; geometry.dispose(); },
  });
  mgr.onEmitterRemoved = id => removed.push(id);
  const id = await mgr.addEmitter(request());
  assert.ok(id);
  const slots = mgr.particleTable.get(id).partStorage.filter(Boolean);
  assert.ok(slots.length);
  for (const slot of slots) slot.material.addEventListener("dispose", () => disposed++);
  assert.equal(allParticleManagers().length, before.length + 1);
  mgr.dispose();
  mgr.dispose();
  assert.equal(await mgr.addEmitter(request()), 0);
  assert.equal(mgr.particleTable.size, 0);
  assert.equal(mgr._materialPool.size, 0);
  assert.equal(scene.children.length, 0);
  assert.deepEqual(removed, [id]);
  assert.equal(bases, 0);
  assert.equal(models, 1);
  assert.equal(disposed, slots.length);
  assert.deepEqual(allParticleManagers(), before);
  base.dispose();
});

test("a late add cannot recreate a disposed manager or consume a GPU row", async () => {
  const before = allParticleManagers();
  const scene = new THREE.Group();
  const geometry = new THREE.PlaneGeometry();
  const mat = new THREE.MeshBasicMaterial();
  for (let i = 0; i < 18; ++i) {
    const job = deferred(), started = deferred();
    const wait = () => { started.resolve(); return job.promise; };
    const mgr = new ParticleManager({
      scene, instancing: true,
      geometryFactory: i % 2 ? wait : () => geometry,
      materialFactory: i % 2 ? () => mat : wait,
    });
    assert.ok(gpManagerState(mgr));
    const add = mgr.addEmitter(request());
    await started.promise;
    mgr.dispose();
    job.resolve(i % 2 ? geometry : mat);
    assert.equal(await add, 0);
    mgr.tick();
    assert.equal(gpManagerState(mgr), null);
    assert.equal(mgr.particleTable.size, 0);
    assert.equal(scene.children.length, 0);
  }
  assert.deepEqual(allParticleManagers(), before);
  geometry.dispose();
  mat.dispose();
});

test("only local buckets and shared buckets hosted in this scene are removed", () => {
  const geometry = new THREE.PlaneGeometry();
  const hosts = [new THREE.Group(), new THREE.Group()];
  const mgrs = hosts.map(scene => new ParticleManager({
    scene, instancing: true, geometryFactory: () => geometry, materialFactory: () => null,
  }));
  let releases = 0, mats = 0;
  const bucket = () => {
    const mesh = new THREE.InstancedMesh(geometry, new THREE.MeshBasicMaterial(), 1);
    mesh.addEventListener("dispose", () => releases++);
    mesh.material.addEventListener("dispose", () => mats++);
    return mesh;
  };
  for (let i = 0; i < 2; ++i) {
    const im = bucket();
    mgrs[i]._instBuckets.set(1, { im });
    hosts[i].add(im);
    sharedAlphaBuckets.acquire(42 + i, hosts[i], "material", bucket, 0);
  }
  mgrs[0].dispose();
  assert.equal(hosts[0].children.length, 0);
  assert.equal(hosts[1].children.length, 2);
  assert.equal(releases, 2);
  assert.equal(mats, 2);
  assert.equal(sharedAlphaBuckets.buckets.has(42), false);
  assert.equal(sharedAlphaBuckets.buckets.has(43), true);
  mgrs[1].dispose();
  assert.equal(hosts[1].children.length, 0);
  assert.equal(releases, 4);
  assert.equal(mats, 4);
  geometry.dispose();
});
