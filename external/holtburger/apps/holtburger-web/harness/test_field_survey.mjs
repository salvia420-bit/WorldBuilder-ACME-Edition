import assert from "node:assert/strict";
import { test } from "node:test";
import { atStop, checkLanding, collect, playerLanding, sampleTurns, summarizeFrames, survey, sweepDungeonZoom, sweepFollowCamera } from "./field-survey.mjs";

test("page-side census finds builder-owned emitters and excludes hidden work and distant actors", async (t) => {
  const manager = (...items) => ({ particleTable: new Map(items.map((p, i) => [i, p])) });
  const emitter = { info: { id: 0x33 }, numParticles: 12 };
  const host = { _staticParticleManager: manager(emitter, emitter, { ...emitter, filmHidden: true },
    { ...emitter, _emitterCellHidden: true }, { ...emitter, _rp6Culled: true }) };
  const actor = { meta: { itemType: 16, setupId: 0x2000001 },
    root: { visible: true, position: { x: 100, y: 203, z: 1 } } };
  globalThis.window = {
    __cam: { info: () => ({}), world: () => ({ x: 100, y: 200, z: 0 }) },
    __diag: { render: { ts: 1, calls: 2 } },
    liveScene3d: {
      renderer: { domElement: { width: 1280, height: 720 } },
      staticsGroup: { userData: { __staticsHost: host } },
      entityManager: {
        _worldParticleManager: manager({ emitterId: 0xab, numParticles: 4 }),
        entityMap: new Map([[1, actor], [2, { ...actor, _culledByCell: true }],
          [3, { ...actor, root: { visible: true, position: { x: 150, y: 200, z: 0 } } }]]),
      },
    },
  };
  globalThis.location = { search: "" };
  globalThis.requestAnimationFrame = cb => cb();
  t.after(() => { delete globalThis.window; delete globalThis.location; delete globalThis.requestAnimationFrame; });
  // The driver sends the function as source, without module bindings.
  const detail = await (0, eval)("(" + collect.toString() + ")")(0);
  assert.deepEqual(detail.particles.static, { emitters: 5, total: 60, active: 24, hiddenByCell: 12, byId: { "0x33": 24 } });
  assert.deepEqual(detail.effects, { "0x33": 24 });
  assert.deepEqual(detail.particles.world.byId, { "0xab": 4 });
  assert.deepEqual(detail.actorSetups, { "0x2000001": 1 });
});

test("the two sweep branches share a live scene and restore state before every frame", async (t) => {
  const p = { x: 1, y: 3, z: 10 };
  const c = {
    scene3d: { buildingMap3d: new Map() },
    _camClipContext: () => ({ landblockId: 0xe3370037 }),
    _camBuildingSightOn: false, _clipTerrainBound: true,
    _clipCameraAgainstWorld(player, x, y, z) {
      assert.equal(player, p);
      this._clipTerrainBound = false;
      if (this._camBuildingSightOn && y < p.y && Math.abs(x - p.x) < 0.001) y += 1;
      return { x, y, z };
    },
  };
  const scene = { cameraSwitcher: c };
  const check = () => {
    assert.equal(c._camBuildingSightOn, false);
    assert.equal(c._clipTerrainBound, true);
  };
  globalThis.window = { liveScene3d: scene, __cam: { world: () => p } };
  globalThis.requestAnimationFrame = cb => { check(); cb(); };
  t.after(() => { delete globalThis.window; delete globalThis.requestAnimationFrame; });
  await assert.rejects(sweepFollowCamera(), /live building map/);
  scene.buildingMap3d = c.scene3d.buildingMap3d;
  const { tested, changed } = await sweepFollowCamera();
  assert.equal(tested, 1296);
  assert.equal(changed.length, 18);
  assert.ok(changed.every(row => row.degrees === 0));
  c._clipCameraAgainstWorld = () => { c._clipTerrainBound = false; throw Error("probe"); };
  await assert.rejects(sweepFollowCamera(), /probe/);
  check();
});

test("indoor camera sweep keeps object physics active and restores the user's switch", async (t) => {
  const scene = { cellContainers3d: new Map() };
  const c = scene.cameraSwitcher = {
    scene3d: scene, _camCellSightOn: false, _camIndoorObjectsOn: true,
    _camClipContext: () => ({ landblockId: 0x00c703c9, indoor: true }),
    _clipCameraAgainstWorld(p, x, y, z) {
      assert.equal(this._camIndoorObjectsOn, true);
      return { x, y, z: z - Number(this._camCellSightOn) };
    },
  };
  globalThis.window = { liveScene3d: scene, __cam: { world: () => ({ x: 20, y: 90, z: 0 }) } };
  globalThis.requestAnimationFrame = cb => { assert.equal(c._camCellSightOn, false); cb(); };
  t.after(() => { delete globalThis.window; delete globalThis.requestAnimationFrame; });
  const fn = (0, eval)("(" + sweepFollowCamera.toString() + ")");
  const r = await fn();
  assert.equal(r.inside, true);
  assert.equal(r.tested, 1296);
  assert.equal(r.changed.length, r.tested);
  assert.deepEqual([...new Set(r.changed.map(x => x.distance))], [4, 6, 9]);
  c._camIndoorObjectsOn = false;
  await assert.rejects(fn(), /object collision/);
});

test("indoor zoom sweep detects disappearing contacts and releases every hit", async (t) => {
  let issued = 0, freed = 0, skip = false, invalid = false;
  const landblockId = 0x02fd03c8, cells = Uint32Array.of(landblockId);
  const handle = {
    getRenderSet: () => cells,
    sweepSphereAgainstCellMesh(x, y, z, ex, ey, ez, radius, ids) {
      assert.equal(ids, cells);
      assert.equal(z, 1.5);
      assert.equal(radius, 0.3);
      const len = Math.hypot(ex - x, ey - y, ez - z);
      if (len < 2.5 || (skip && len > 9)) return null;
      issued++;
      return { t: invalid ? NaN : 2.5 / len, free() { freed++; } };
    },
  };
  const ctx = { indoor: true, landblockId, handle };
  globalThis.window = {
    __cam: { world: () => ({ x: 492, y: 47964, z: 0 }) },
    liveScene3d: { cameraSwitcher: { _camClipContext: () => ctx } },
  };
  globalThis.requestAnimationFrame = cb => cb();
  t.after(() => { delete globalThis.window; delete globalThis.requestAnimationFrame; });
  const probe = (0, eval)("(" + sweepDungeonZoom.toString() + ")");
  const pass = await probe();
  assert.equal(pass.rows.length, 504);
  assert.equal(pass.blocked, 504);
  assert.equal(pass.inconsistent, 0);
  assert.equal(freed, 504 * 6);
  skip = true;
  assert.equal((await probe()).inconsistent, 504);
  invalid = true;
  await assert.rejects(probe(), /Invalid camera contact/);
  assert.equal(freed, issued);
  ctx.indoor = false;
  await assert.rejects(probe(), /indoor player cell/);
});

test("arrival follows the player at block edges and checks local dungeon coordinates", () => {
  const stop = "0x934B0029 121.3 4.6 15.9";
  const pose = { cell: 0x934B0029, x: 121.3, y: 4.6, z: 15.91 };
  assert.ok(atStop(pose, stop));
  assert.ok(!atStop(null, stop));
  assert.ok(!atStop({ ...pose, cell: 0x934A0030 }, stop));
  assert.ok(!atStop({ ...pose, x: 95 }, stop));
  assert.ok(atStop({ cell: 0x019E0114, x: 10, y: -40, z: 0.01 }, "0x019E0114 10 -40 0"));
});

test("a precise teleport can still miss the terrain", t => {
  const prev = globalThis.window;
  t.after(() => { globalThis.window = prev; });
  let cell = 0xe63e0022, x = 96.96, y = 37.72, z = 274.547, freed = 0;
  globalThis.window = { __sessionHandle: {
    getLocalPlayerPose: () => ({ landblockId: cell, x, y, z, free() { freed++; } }),
    terrainHeightAt(wx, wy) {
      assert.equal(wx, 44256.96);
      assert.equal(wy, 11941.72);
      return 74.57;
    },
  } };
  const high = "0xE63E0022 96.96 37.72 274.542";
  const ground = "0xE63E0022 96.96 37.72 74.58";
  const pose = playerLanding();
  assert.ok(atStop(pose, high));
  assert.throws(() => checkLanding(pose, high), /from the terrain/);
  assert.throws(() => checkLanding(pose, ground), /moved away/);
  z = 74.585;
  checkLanding(playerLanding(), ground);
  assert.throws(() => checkLanding({ ...pose, z, ground: null }, ground), /still loading/);
  assert.throws(() => checkLanding({ ...pose, z, ground: 77 }, ground), /from the terrain/);
  cell = 0x019e0114; x = 10; y = -40; z = 0.005;
  checkLanding(playerLanding(), "0x019E0114 10 -40 0");
  assert.equal(freed, 3);
});

test("measure complete intervals only and count slow frames", () => {
  const result = summarizeFrames([
    [100, 999, 9999, 999, 8, 501], [110, 21, 103, 19, 8, 502],
    [130, 11, 203, 20, 9, 502], [200, 31, 153, 50, 9, 499],
  ]);
  assert.deepEqual(result, {
    duration: 100, frames: 3, fps: 30, p50: 20, p95: 70, p99: 70, max: 70, over50: 1,
    calls: 21, triangles: 153, subDraws: 20, programsAdded: 1, texturesAdded: -2,
  });
});

test("reject invalid frame intervals rather than reporting invented FPS", () => {
  for (const list of [[], [[42]], [[5], [6], [6]], [[0], [10], [9]]]) {
    assert.throws(() => summarizeFrames(list), /samples/);
  }
});

test("validate the full route and screenshot label before dispatch", async () => {
  await assert.rejects(survey(["--follow"]), /needs --travel/);
  for (const name of ["", "sanamar,typo", "__proto__", "constructor", "@teleloc 0"]) {
    await assert.rejects(survey(["--travel=" + name]), /Choose --travel/);
  }
  await assert.rejects(survey(["--label=../shot"]), /label/);
  await assert.rejects(survey(["--duration=NaN"]), /duration/);
  for (const count of ["0", "2.5", "13", "NaN"]) {
    await assert.rejects(survey(["--windows=" + count]), /windows/);
  }
  await assert.rejects(survey(["--warmup=-1"]), /warmup/);
});

test("a pair of camera turns repeats all angles and ignores skipped renders", async t => {
  const views = [];
  let ticks = 0;
  const saved = { window: globalThis.window, requestAnimationFrame: globalThis.requestAnimationFrame };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  globalThis.window = {
    __diag: { render: { ts: 1, calls: 5, textures: 7, programs: 4 }, textureWarmup: () => ({ ticks }) },
    __cam: { player() {}, world: () => ({ x: 10, y: 20, z: 30 }), orbit: (...args) => views.push(args) },
  };
  globalThis.requestAnimationFrame = cb => {
    if (++ticks % 2 === 0) window.__diag.render.ts += 20;
    cb();
  };
  const { before, after, rounds } = await sampleTurns();
  assert.deepEqual([before.ticks, after.ticks], [0, 420]);
  assert.deepEqual(views[0], [10, 20, 31, 7, 180, 22]);
  assert.equal(views.length, 210);
  assert.deepEqual(views.slice(0, 105), views.slice(105));
  assert.deepEqual(rounds.map(r => r.name), ["first", "repeat"]);
  for (const { samples } of rounds) {
    const summary = summarizeFrames(samples);
    assert.equal(summary.frames, 105);
    assert.equal(summary.fps, 50);
  }
});
