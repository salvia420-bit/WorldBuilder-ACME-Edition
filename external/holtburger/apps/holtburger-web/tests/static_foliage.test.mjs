import assert from "node:assert/strict";
import { Group, Quaternion, Vector3 } from "three";
import {
  StaticFoliage, canStreamFoliage, foliageResidencyEnabled, staticParticleParent,
} from "../scene3d/static_foliage.js";
import { ParticleOwnerRegistry, ownerRegistry } from "../scene3d/particles/owner_registry.js";
import { rp6CullSphere } from "../scene3d/particles/particle_manager.js";
import { LandblockLRU } from "../scene3d/landblock_lru.js";
import { attachSkyParticleChain, disposeStaticParticles } from "../scene3d/statics.js";
import { staticOwnerKeyForLb } from "../scene3d/vfx/particle_attach.js";

const lb = 0xa9b40000;
const key = staticOwnerKeyForLb(lb);
const group = new Group();
group.rotation.x = -Math.PI / 2;
group.updateMatrixWorld(true);
const eye = new Vector3(32532, 96, -34561);
const far = { position: eye.clone().addScalar(500) };
const near = { position: eye.clone() };
const flush = () => new Promise(resolve => setImmediate(resolve));
const request = (x = 0) => ({
  emitterInfo: { totalSeconds: 0, totalParticles: 0, degradeDistanceMeters: 90 },
  parent: staticParticleParent(new Vector3(32532 + x, 34561, 96), new Quaternion(), group),
  emitterId: 0,
  blocking: false,
});

// A plain parent in AC space used to put this source almost 49 km from
// the camera. Updating the root must also move the world-space cull point.
{
  const req = request(75);
  const world = new Vector3();
  const emitter = { parent: req.parent, info: req.emitterInfo, partIndex: -1 };
  rp6CullSphere(emitter, world);
  assert.ok(Math.abs(world.distanceTo(eye) - 75) < 1e-6);
  assert.deepEqual(req.parent.position.toArray(), [32607, 34561, 96]);
  group.position.x = 10;
  group.updateMatrixWorld(true);
  rp6CullSphere(emitter, world);
  assert.ok(Math.abs(world.distanceTo(eye) - 85) < 1e-6);
  group.position.x = 0;
  group.updateMatrixWorld(true);
}

{
  const req = request();
  assert.ok(foliageResidencyEnabled(""));
  assert.ok(!foliageResidencyEnabled("?foliageResidency=off"));
  for (const effect of ["Pollen", "Fireflies", "Leaves"]) {
    const id = "particle.foliage" + effect;
    assert.ok(canStreamFoliage(id, req));
    for (const field of [{ emitterId: 3 }, { blocking: true }]) {
      assert.ok(!canStreamFoliage(id, { ...req, ...field }));
    }
    for (const field of [{ totalSeconds: 1 }, { totalParticles: 2 }, { degradeDistanceMeters: 0 }]) {
      assert.ok(!canStreamFoliage(id, { ...req, emitterInfo: { ...req.emitterInfo, ...field } }));
    }
  }
  assert.ok(!canStreamFoliage("particle.gemSparkle", req));
}

function fakeManager() {
  const live = new Map();
  let id = 0;
  return {
    live,
    async addEmitter(req) { live.set(++id, req); return id; },
    destroyParticleEmitter(id) { return live.delete(id); },
  };
}

// The first tick after a camera cut should start the closest candidates.
// An unchanged view drains the remaining queue. The registry also owns
// another persistent effect on the same tile which must remain alive.
{
  const mgr = fakeManager();
  const owners = new ParticleOwnerRegistry();
  const other = await owners.addEmitter(key, mgr, request());
  const f = new StaticFoliage(mgr, owners);
  for (let i = 100; i >= 0; i--) f.add(key, request(i));
  f.tick(far);
  assert.equal(mgr.live.size, 1);
  f.tick(near);
  await flush();
  const started = mgr.live.size - 1;
  assert.ok(started > 0 && started < 101);
  assert.equal([...mgr.live.values()][1].parent.position.x, eye.x);
  for (let i = 0; i < 101; i += started) { f.tick(near); await flush(); }
  assert.equal(mgr.live.size, 102);
  f.tick({ position: eye.clone().setX(eye.x + 160) });
  assert.equal(mgr.live.size, 102, "retain the warm margin");
  f.tick(far);
  assert.deepEqual([...mgr.live.keys()], [other]);
  f.tick(near);
  f.detach(key, false);
  owners.destroyAllForOwner(key);
  await flush();
  f.tick(near);
  assert.equal(mgr.live.size, 0);
  assert.equal(f.queue.length, 0);
}

// The first request resolves after a quick exit and re-entry.
{
  const mgr = fakeManager();
  const add = mgr.addEmitter.bind(mgr);
  let resolve;
  mgr.addEmitter = req => new Promise(done => { resolve = () => done(add(req)); });
  const f = new StaticFoliage(mgr, new ParticleOwnerRegistry());
  f.add(key, request());
  f.tick(near);
  f.tick(far);
  mgr.addEmitter = add;
  f.tick(near);
  await flush();
  const first = [...mgr.live.keys()];
  assert.equal(first.length, 1);
  resolve();
  await flush();
  assert.deepEqual([...mgr.live.keys()], first);
  assert.equal(f.pending, 0);
}

// Real LRU and owner lifecycle on a tile without any script anchors.
{
  const scene = { staticsGroup: group, staticsBakedLbs: new Set([lb]) };
  await attachSkyParticleChain(scene, new Group(), 0x33000001, {
    fetchPhysicsScript: async () => ({ takeEntries: () => [], free() {} }),
    fetchBuildingPlacement: async () => ({ partCount: 0, free() {} }),
    fetch_surfaces_pixels: async () => [],
  });
  const mgr = scene._staticParticleManager;
  const fake = fakeManager();
  const f = mgr._foliage = new StaticFoliage(fake, ownerRegistry);
  const lru = new LandblockLRU({ scene3d: scene, maxResident: 10, getCurrentLbId: () => lb });
  lru.track(lb);
  f.add(key, request());
  f.tick(near);
  await flush();
  assert.equal(fake.live.size, 1);
  for (let pass = 0; pass < 2; pass++) {
    assert.ok(lru.park(lb));
    f.tick(near);
    await flush();
    assert.equal(fake.live.size, 0);
    assert.ok(lru.unpark(lb));
    f.tick(near);
    await flush();
    assert.equal(fake.live.size, 1);
  }
  assert.ok(lru.park(lb));
  assert.ok(lru.disposeParked(lb));
  f.tick(near);
  await flush();
  assert.equal(f.owners.size, 0);
  assert.equal(fake.live.size, 0);
  disposeStaticParticles(scene);
}
console.log("static foliage: camera space, eligibility, pacing, delayed loads and parking passed");
