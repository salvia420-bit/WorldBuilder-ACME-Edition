// Exercise the normal entity and canonical warmers without starting a live cast.
import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

const playerTable = 0x34000031;
const level = 0x33000bab, skill = 0x33000bee, particle = 0x32000004;
const script = i => 0x33000010 + i;
const choice = (id, mod = 1) => ({ mod, scriptDid: id });
const player = 0x50000017;
const table = {};
globalThis.window = {
  location: { search: "" },
  __playEffectVfxBound: true,
  getLocalPlayerGuid: () => player,
  __sessionHandle: { entityPhysicsScriptTableDid: guid => guid === player ? playerTable : 0 },
  __hbWasm: { fetchPhysicsScriptTable: async id => JSON.stringify({ id, scripts: table }) },
};

const { EntityManager } = await import("../scene3d/entities.js");
const { PLAY_SCRIPT } = await import("../ui/ac_play_script.js");
const { warmScriptIds, warmEffectRecords, playerGraphics, warmPlayerGraphics } = await import("../scene3d/effect_prewarm.js");
const regular = Array.from({ length: 19 }, (_, i) => choice(script(i)));
table[0] = [null, choice(0), ...regular, choice(level)];
table[PLAY_SCRIPT.LevelUp] = [choice(script(18), 0.5), choice(level), choice(script(19), 2)];
table[PLAY_SCRIPT.SkillUpBlue] = [choice(skill, 0.8)];

test("the player's table prioritizes full strength and keeps the shared cap", () => {
  // Entries above 1 must not displace the normal picker. Missing effects
  // and shared DIDs leave room for the table's ordinary order.
  const expected = regular.map(row => row.scriptDid);
  assert.deepEqual([...warmScriptIds(table, true)], [level, skill, ...expected.slice(0, 14)]);
  assert.deepEqual([...warmScriptIds(table, false)], expected.slice(0, 16));
  const shared = { [PLAY_SCRIPT.LevelUp]: [choice(level)], [PLAY_SCRIPT.DispelAll]: [choice(level)] };
  assert.deepEqual([...warmScriptIds(shared, true)], [level]);
  assert.deepEqual([...warmScriptIds({ 1: null, 2: [], 3: [{}] }, true)], []);
});

test("simultaneous warmers share only numeric IDs and release all moved WASM handles", async () => {
  const calls = [], freed = [];
  const wasm = {
    async fetchPhysicsScript(did, urgent) {
      calls.push([did, urgent]);
      await Promise.resolve();
      return {
        takeEntries: () => [13, 26, 14, 1].map((hookType, i) => ({
          hookType,
          createParticleEmitterId: i < 2 ? particle : particle + 1,
          free: () => freed.push(did + "/" + i),
        })),
        free: () => freed.push(did),
      };
    },
    async fetchParticleEmitter(did, urgent) {
      calls.push([did, urgent, freed.length]);
      return { free: () => freed.push(did) };
    },
  };
  const seen = new Map();
  await Promise.all([warmEffectRecords(wasm, [level, level], seen), warmEffectRecords(wasm, [level, skill], seen)]);
  await warmEffectRecords(wasm, [skill], seen);
  assert.deepEqual(calls, [[level, undefined], [skill, undefined], [particle, undefined, 10]]);
  assert.equal(freed.length, 11);
  assert.equal(new Set(freed).size, 11);
  assert.equal(freed.at(-1), particle);
  assert.deepEqual(new Set(seen.keys()), new Set([level, skill, particle]));
});

test("unreadable records leave other warmers usable and failed fetches can retry", async () => {
  let attempt = 0, fetched = 0, released = 0, entries = 0;
  const seen = new Map();
  const wasm = {
    fetchPhysicsScript(did) {
      if (did === level && !attempt++) throw Error("temporary");
      if (did === script(1)) return null;
      return {
        takeEntries: () => [
          { hookType: 13, createParticleEmitterId: particle, free: () => entries++ },
          { get hookType() { if (did === script(2)) throw Error("bad entry"); return 26; },
            createParticleEmitterId: 0, free: () => entries++ },
        ],
        free: () => released++,
      };
    },
    async fetchParticleEmitter() {
      if (!fetched++) throw Error("retry in next wave");
      return { free: () => released++ };
    },
  };
  await warmEffectRecords(wasm, [level, script(1), script(2)], seen);
  assert.equal(seen.size, 0);
  assert.equal(released, 1);
  assert.equal(entries, 2);
  assert.equal(fetched, 0); // discarded partial script
  await warmEffectRecords(wasm, [level], seen);
  assert.equal(fetched, 1);
  assert.deepEqual(seen.get(level), [particle]);
  assert.equal(seen.has(particle), false);
  await warmEffectRecords(wasm, [level], seen);
  assert.deepEqual(new Set(seen.keys()), new Set([level, particle]));
  assert.equal(fetched, 2);
  assert.equal(released, 3);
  assert.equal(entries, 4);
  delete wasm.fetchParticleEmitter;
  await warmEffectRecords(wasm, [skill], seen);
  assert.equal(released, 4);
  assert.equal(entries, 4);
});

test("a shared canonical script stays warm across tables and player reads are bounded", async () => {
  const pending = new Set(), order = [];
  let peak = 0;
  const em = new EntityManager({ entitiesGroup: new THREE.Group(), materialCache: null }, {
    async fetchPhysicsScript(id) {
      pending.add(id);
      order.push(id);
      peak = Math.max(peak, pending.size);
      await Promise.resolve();
      pending.delete(id);
      return { free() {} };
    },
  });
  em._ensureWorldParticleManager = async () => {};
  const previous = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ json: async () => ({
      canonical: { a: { scriptDid: level.toString(16) }, b: { scriptDid: level.toString(16) } },
    }) });
    await em._prewarmCanonicalCastScripts();
    assert.deepEqual(order, [level]);
    await em._prewarmPhysicsScriptTable(playerTable);
    assert.equal(peak, 4);
    assert.deepEqual(order, [level, skill, ...regular.slice(0, 14).map(row => row.scriptDid)]);
    await em._prewarmPhysicsScriptTable(playerTable + 1);
    assert.deepEqual(order.slice(16), [script(14), script(15)]);
    await em._prewarmPhysicsScriptTable(playerTable);
    assert.equal(order.length, 18);
  } finally {
    globalThis.fetch = previous;
    em.dispose();
  }
});

test("graphics follow full-strength links, ignore missing records and cap custom tables", () => {
  const meshes = Array.from({ length: 73 }, (_, i) => 0x01000a00 + i);
  const emitters = meshes.map((_, i) => particle + i);
  const links = new Map(emitters.map((did, i) => [did, meshes[i]]));
  links.set(script(18), [emitters[62]]);
  links.set(level, [particle, particle, particle - 1, particle + 1]);
  links.set(skill, null);
  links.set(particle + 1, 0);
  assert.deepEqual(playerGraphics(table, links), [meshes[0]]);
  links.set(skill, emitters);
  assert.deepEqual(playerGraphics(table, links), [meshes[0], ...meshes.slice(2, 49)]);
});

test("graphics warm in waves and stop at a scene or character change", async () => {
  const ids = Array.from({ length: 48 }, (_, i) => i + 1);
  const calls = [];
  let peak = 0, busy = 0, active = true;
  await warmPlayerGraphics(ids, id => {
    calls.push(id);
    if (id === 2) throw Error("missing");
    if (id === 3) return Promise.reject(Error("decode failure"));
    if (id === 6) active = false;
    peak = Math.max(peak, ++busy);
    return Promise.resolve().then(() => --busy);
  }, () => active);
  assert.equal(peak, 4);
  assert.equal(busy, 0);
  assert.deepEqual(calls, ids.slice(0, 8));
});

test("emitter errors release the record even when a getter throws", async () => {
  const records = new Map();
  let freed = 0;
  await warmEffectRecords({
    fetchPhysicsScript: () => ({
      takeEntries: () => [{ hookType: 26, createParticleEmitterId: particle }],
    }),
    fetchParticleEmitter: () => ({
      get hwGfxObjId() { throw Error("dead wrapper"); },
      free() { freed++; },
    }),
  }, [level], records);
  assert.equal(freed, 1);
  assert.equal(records.has(particle), false);
  assert.deepEqual(records.get(level), [particle]);
});

test("only the player on a fast link prepares the same model and surface used by a cast", async () => {
  const { _resetBandwidthTierForTest: tier } = await import("../scene3d/bandwidth_tier.js");
  const model = 0x01000a00;
  const surface = 0x08000a00;
  const previous = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ json: async () => ({
      canonical: { play: { scriptDid: level.toString(16) } },
    }) });
    for (const [low, td, count] of [[false, playerTable, 1], [true, playerTable, 0], [false, playerTable + 1, 0]]) {
      tier({ tier: low ? "low" : "high" });
      const reads = [], freed = [], materials = [];
      const scene = {
        entitiesGroup: new THREE.Group(),
        materialCache: { async getParticleUnlit(did) { materials.push(did); return {}; } },
      };
      const em = new EntityManager(scene, {
        fetchPhysicsScript: async id => ({
          takeEntries: () => id === level ? [{ hookType: 13, createParticleEmitterId: particle }] : [],
        }),
        fetchParticleEmitter: () => ({ hwGfxObjId: model }),
        async fetchBuildingPlacement(id, urgent) {
          reads.push([id, urgent]);
          return {
            partCount: 1, free: () => freed.push("bundle"),
            takePartMeshes: () => [{
              triCount: 1, positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
              normals: new Float32Array(9), uvs: new Float32Array(6),
              surfaceIndices: new Uint8Array(1), surfaces: new Uint32Array([surface]),
              free: () => freed.push("mesh"),
            }],
          };
        },
      });
      try {
        const [a, b] = await Promise.all([em._ensureWorldParticleManager(), em._ensureWorldParticleManager()]);
        assert.equal(a, b);
        await em._prewarmPhysicsScriptTable(td);
        assert.equal(reads.length, count);
        assert.equal(materials.length, count);
        assert.equal(a.particleTable.size, 0);
        const geo = await a._geometryFactory(model);
        assert.ok(geo.isBufferGeometry);
        assert.equal(geo.userData.__cacheOwned, true);
        await a._materialFactory(model);
        assert.deepEqual(reads, [[model, undefined]]);
        assert.deepEqual(freed, ["bundle", "mesh"]);
        assert.ok(materials.every(did => did === surface));
        assert.equal(materials.length, count + 1);
        let releases = 0;
        geo.addEventListener("dispose", () => releases++);
        em.dispose();
        await Promise.resolve();
        assert.equal(releases, 1);
      } finally {
        em.dispose();
      }
    }
  } finally {
    globalThis.fetch = previous;
    tier();
  }
});

test("clearing the scene cancels outstanding work without retaining handles", async () => {
  for (const stage of ["script", "emitter"]) {
    const seen = new Map();
    let finish, pause, scripts = 0, entries = 0, emitters = 0;
    const ready = new Promise(resolve => { pause = resolve; });
    const gate = () => new Promise(resolve => { finish = resolve; pause(); });
    const task = warmEffectRecords({
      async fetchPhysicsScript() {
        if (stage === "script") await gate();
        return {
          free() { scripts++; },
          takeEntries: () => [
            { hookType: 4, free() { throw Error("no longer valid"); } },
            { hookType: 13, createParticleEmitterId: particle, free() { entries++; } },
          ],
        };
      },
      async fetchParticleEmitter() {
        if (stage === "emitter") await gate();
        return { hwGfxObjId: 0x01000a00, free() { emitters++; } };
      },
    }, [level], seen);
    await ready;
    seen.clear();
    finish();
    await task;
    assert.equal(seen.size, 0);
    assert.equal(scripts, 1);
    assert.equal(entries, stage === "script" ? 0 : 1);
    assert.equal(emitters, entries);
  }
});

test("a shared NPC table can become the player's table while an NPC read is in flight", async () => {
  const { _resetBandwidthTierForTest: tier } = await import("../scene3d/bandwidth_tier.js");
  const npc = 0x70000033;
  const model = 0x01000013;
  const previous = window.getLocalPlayerGuid;
  let local = 0;
  let unblock, started;
  const gate = new Promise(resolve => { unblock = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  const calls = [], materials = [];
  const em = new EntityManager({ entitiesGroup: new THREE.Group(), materialCache: null }, {
    async fetchPhysicsScript(id) {
      calls.push(id);
      if (id === script(0)) {
        started();
        await gate;
      }
      return { takeEntries: () => id === level ? [{ hookType: 26, createParticleEmitterId: particle }] : [] };
    },
    fetchParticleEmitter: () => ({ hwGfxObjId: model }),
  });
  try {
    tier({ tier: "high" });
    window.getLocalPlayerGuid = () => local;
    em._ensureWorldParticleManager = async () => {};
    em._worldParticleMaterial = async id => materials.push(id);
    em._canonicalCastPrewarm = Promise.resolve();
    const first = em._prewarmPhysicsScriptTable(playerTable, null, npc);
    await ready;
    assert.deepEqual(calls, [script(0)]);
    local = player;
    const promote = em._prewarmPhysicsScriptTable(playerTable, null, player);
    await em._prewarmPhysicsScriptTable(playerTable, null, npc);
    await em._prewarmPhysicsScriptTable(playerTable, null, player);
    unblock();
    await Promise.all([first, promote]);
    assert.deepEqual(materials, [model]);
    assert.equal(calls.length, 16);
    assert.equal(new Set(calls).size, 16);
    assert.ok(calls.includes(level) && calls.includes(skill));
  } finally {
    unblock();
    window.getLocalPlayerGuid = previous;
    em.dispose();
    tier();
  }
});

test("a slow canonical record doesn't delay the player's first shapes", async () => {
  const { _resetBandwidthTierForTest: tier } = await import("../scene3d/bandwidth_tier.js");
  const materials = [], calls = [];
  const model = 0x01000013;
  const em = new EntityManager({ entitiesGroup: new THREE.Group(), materialCache: null }, {
    fetchPhysicsScript(id) {
      calls.push(id);
      return { takeEntries: () => id === level ? [{ hookType: 13, createParticleEmitterId: particle }] : [] };
    },
    fetchParticleEmitter: () => ({ hwGfxObjId: model }),
  });
  let complete, resume, deadline;
  const early = new Promise(resolve => { complete = resolve; });
  const stall = new Promise(resolve => { resume = resolve; });
  try {
    tier({ tier: "high" });
    em._ensureWorldParticleManager = async () => {};
    em._worldParticleMaterial = id => { materials.push(id); complete("loaded"); };
    em._canonicalCastPrewarm = warmEffectRecords(em.wasmExports, [level], em._prewarmedEffectRecords).then(() => stall);
    const job = em._prewarmPhysicsScriptTable(playerTable, null, player);
    const signal = await Promise.race([early, new Promise(resolve => { deadline = setTimeout(resolve, 2000, "timeout"); })]);
    assert.equal(signal, "loaded");
    assert.deepEqual(materials, [model]);
    resume();
    await job;
    assert.deepEqual(materials, [model]);
    assert.equal(calls.filter(id => id === level).length, 1);
  } finally {
    clearTimeout(deadline);
    resume();
    em.dispose();
    tier();
  }
});
