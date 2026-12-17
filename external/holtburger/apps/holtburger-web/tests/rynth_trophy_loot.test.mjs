import assert from "node:assert/strict";
import { test } from "node:test";
import { RynthLootLoop } from "../rynth/loot_loop.js";

const me = 1, corpse = 2, other = 3, victim = 4, side = 5, pincer = 6, coin = 7;
const request = { source: 11726, creature: "Olthoi Gardener", wcid: 10844, name: "Gardener Pincer", only: true };

function world(t) {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const pose = { objCellId: 0xabcd0100, x: 0, y: 0, z: -6 };
  const w = {
    pose, pos: { ...pose, x: 2 }, ground: 0,
    ids: [corpse], contents: [coin, pincer], inv: [],
    names: { [me]: "Tester", [corpse]: "Corpse of Olthoi Gardener", [other]: "Corpse of Mite",
      [pincer]: "Gardener Pincer", [coin]: "Pyreal" },
    wcids: { [corpse]: 21, [other]: 21, [pincer]: 10844, [coin]: 273 },
    desc: "Killed by Tester.", killer: 0, container: corpse,
    room: { freeItemSlots: 3, main: { free: 1 }, packs: [{ guid: side, free: 2 }] },
    opens: [], requests: [], walks: [], stops: 0, sent: [],
  };
  const host = {
    IsPlayerReady: () => true, GetBusyState: () => 0, GetPlayerId: () => me,
    TryGetPlayerPose: () => w.pose, NearbyGuids: () => w.ids,
    TryGetObjectPosition: g => g === corpse ? w.pos : { ...pose, x: 1 },
    TryGetObjectName: g => w.names[g], TryGetObjectWcid: g => w.wcids[g] || 0,
    TryGetObjectInstanceIdProperty: (g, k) => g === corpse ? ({ 18: victim, 19: w.killer })[k] : 0,
    TryGetObjectOwnershipInfo: () => ({ container: w.container, wielder: 0 }),
    TryGetObjectStringProperty: (g, k) => k === 16 ? w.desc : null,
    RequestId: g => w.requests.push(g),
    TryGetObjectIntProperty: (g, k) => k === 19 && g === coin ? 500 : 1,
    TryGetPackRoom: () => w.room, TryGetPackRoomCached: () => ({ freeItemSlots: 3 }),
    TryGetPlayerInventory: () => w.inv,
    GetGroundContainerId: () => w.ground, GetContainerContents: () => w.contents,
    UseObject: g => { w.opens.push(g); w.ground = g; },
    CloseContainer: () => { w.ground = 0; },
    MoveToPosition: (...args) => w.walks.push(args), StopCompletely: () => w.stops++,
    MoveItemToContainer: (g, dest) => w.sent.push([g, dest]),
  };
  const loop = new RynthLootLoop(host, { minValue: 100, log() {} });
  loop.trophy = { ...request };
  loop.reserveSlots = 2;
  return Object.assign(w, { host, loop, tick(ms = 100) { now += ms; loop.tick(); } });
}

test("an incidental trophy never starts a walk or follows a changed victim", t => {
  const w=world(t);
  w.loop.trophy.victim=victim;
  w.host.s={sweepSphereAgainstCellMesh:()=>null};
  w.pos.x=4.7;
  w.tick();
  assert.deepEqual(w.walks,[]);
  w.pos.x=2;
  w.loop.trophy.victim=victim+1;
  w.tick();
  assert.deepEqual(w.opens,[]);
  w.loop.trophy.victim=victim;
  w.tick();
  assert.deepEqual(w.opens,[corpse]);
  w.loop.trophy.victim=victim+1;
  w.tick(500);w.tick(500);
  assert.deepEqual(w.sent,[]);
  assert.deepEqual(w.walks,[]);
});

test("exact normalized corpse name, then positive personal ownership, before opening", t => {
  const w = world(t);
  w.ids.unshift(other);
  w.names[corpse] += " Hatchling";
  w.tick();
  assert.deepEqual(w.opens, []);
  w.names[corpse] = "  Corpse OF   olthoi GARDENER ";
  w.desc = null;
  w.tick(); w.tick();
  assert.deepEqual(w.opens, []);
  assert.deepEqual(w.requests, [corpse]);
  w.desc = "Killed by Tester's Fire Elemental.";
  w.tick();
  assert.deepEqual(w.opens, [corpse]);
});

test("live victim WCID supersedes the corpse name, killer ID must identify us", t => {
  const w = world(t);
  w.wcids[victim] = 11727;
  w.tick();
  w.names[corpse] = "Corpse";
  w.wcids[victim] = request.source;
  w.killer = 42;
  w.tick();
  assert.deepEqual(w.opens, []);
  w.killer = me;
  w.desc = null;
  w.tick();
  assert.deepEqual(w.opens, [corpse]);
});

test("a conflicting killer description blocks a pickup even with a matching killer ID", t => {
  const w = world(t);
  w.killer = me;
  w.desc = "Killed by Someone Else.";
  w.tick();
  assert.deepEqual(w.opens, []);
});

test("loot-all and fellowship cannot grant the trophy exception", t => {
  const w = world(t);
  w.loop.optFn = k => k === "LootAllCorpses" || k === "LootFellowCorpses" || undefined;
  w.desc = "Killed by Another.";
  w.tick(); w.tick(110_000);
  assert.deepEqual(w.opens, []);
});

test("unknown rights and an explicit only-rare policy both fail closed", t => {
  const w = world(t);
  delete w.host.TryGetObjectStringProperty;
  delete w.host.RequestId;
  w.tick();
  w.killer = me;
  w.loop.optFn = k => k === "LootOnlyRareCorpses" || undefined;
  w.tick();
  assert.deepEqual(w.opens, []);
});

test("only the exact pincer bypasses the floor, and one is enough", t => {
  const w = world(t);
  Object.assign(w.names, { 8: "Gardener Pincer", 9: "Gardener Pincer Fragment", 10: "Gardener Pincer" });
  Object.assign(w.wcids, { 8: 10845, 9: 10844, 10: 10844 });
  w.contents = [coin, 8, 9, pincer, 10];
  w.tick(); w.tick();
  w.loop.trophy = { ...request };
  w.tick();
  assert.deepEqual(w.sent, [[pincer, side]]);
  assert.equal(w.loop.state, "CONFIRM");
  w.loop.trophy = null;
  w.loop.deferNewCorpses = true;
  w.inv.push({ guid: pincer });
  w.tick(); w.tick();
  assert.equal(w.loop.lootedCount, 1);
  assert.equal(w.loop.lastPickup, pincer);
  assert.equal(w.loop.state, "SCAN");
  assert.equal(w.ground, 0);
  assert.equal(w.sent.length, 1);
});

test("a pickup limit inside an open corpse leaves a pincer and personal recovery available", t => {
  const w=world(t), checked=[];
  delete w.loop.trophy.only;
  w.room.main.free=3;
  w.room.freeItemSlots=5;
  w.loop.allowPickup=g=>{checked.push(g);return false;};
  w.tick(); w.tick(); w.tick(); w.tick(500);
  assert.deepEqual(w.sent,[[pincer,me]]);
  w.inv.push({guid:pincer});
  w.tick(); w.tick(200);
  assert.deepEqual(checked,[coin]);
  assert.deepEqual(w.sent,[[pincer,me]]);
  w.loop._ownCorpse=true;
  assert.equal(w.loop._issuePickup(coin,me),true);
  assert.deepEqual(checked,[coin]);
});

test("prefer the source corpse and a late pincer before ordinary valuable loot", t => {
  const w = world(t);
  delete w.loop.trophy.only;
  w.ids.unshift(other);
  w.room.main.free = 3;
  w.room.freeItemSlots = 5;
  w.contents = [coin];
  w.tick(); w.tick(); w.tick();
  assert.deepEqual(w.opens, [corpse]);
  assert.deepEqual(w.sent, []);
  w.contents.push(pincer);
  w.tick(500);
  assert.deepEqual(w.sent, [[pincer, me]]);
  w.inv.push({ guid: pincer });
  w.tick(); w.tick(200);
  assert.deepEqual(w.sent, [[pincer, me], [coin, me]]);
});

test("wait briefly for item identity and accept a profile-approved Harvester pincer", t => {
  const w = world(t);
  w.loop.trophy = { source: 11727, creature: "Olthoi Harvester", wcid: 10845, name: "Harvester Pincer", only: true };
  w.names[corpse] = "Corpse of Olthoi Harvester";
  w.names[pincer] = null;
  w.wcids[pincer] = 10845;
  const judged = [];
  w.loop.classify = g => { judged.push(g); return "pickup"; };
  w.tick(); w.tick(); w.tick(600);
  assert.deepEqual(judged, []);
  assert.equal(w.loop.state, "LOOT");
  w.names[pincer] = "Harvester Pincer";
  w.tick();
  assert.deepEqual(judged, [pincer]);
  assert.deepEqual(w.sent, [[pincer, side]]);
});

test("a user profile can hold and decline the exact trophy, even if it would take ordinary items", t => {
  const w = world(t);
  let verdict = "pending";
  w.loop.classify = g => g === pincer ? verdict : "pickup";
  w.tick(); w.tick(); w.tick(); w.tick();
  assert.deepEqual(w.requests, [pincer]);
  verdict = "skip";
  w.tick(500);
  assert.deepEqual(w.sent, []);
  assert.equal(w.loop.state, "SCAN");
});

test("fresh pack evidence preserves two slots overall and the last main slot", t => {
  const w = world(t);
  const room = w.room;
  w.room = null;
  w.tick();
  w.room = { ...room, main: { free: 0 } };
  w.tick();
  w.room = { ...room, packs: [] };
  w.tick();
  w.room = { ...room, freeItemSlots: 2 };
  w.tick();
  assert.deepEqual(w.opens, []);
  w.room = room;
  w.tick(); w.tick();
  w.room.freeItemSlots = 2; // cached count still says three
  w.tick();
  assert.deepEqual(w.sent, []);
});

test("moved targets cannot be transferred from a stale queue", t => {
  const w = world(t);
  w.tick(); w.tick();
  w.container = other;
  w.tick();
  assert.deepEqual(w.sent, []);
});

for (const [reason, change] of [
  ["deferred", w => { w.loop.deferNewCorpses = true; }],
  ["revoked", w => { w.loop.trophy = null; }],
  ["changed", w => { w.loop.trophy.source++; }],
  ["closed", w => { w.ground = 0; }],
  ["displaced", w => { w.pose.objCellId++; }],
  ["no longer our kill", w => { w.killer = other; }],
]) test("leave before picking up if " + reason, t => {
  const w = world(t);
  w.tick(); w.tick();
  assert.equal(w.loop.state, "LOOT");
  change(w);
  w.tick();
  assert.equal(w.loop.state, "SCAN");
  assert.deepEqual(w.sent, []);
});

test("a trophy cannot override disable, defer, reserve searches or a higher reserve", t => {
  const w = world(t);
  w.loop.enabled = false;
  w.tick();
  w.loop.enabled = true;
  w.loop.deferNewCorpses = true;
  w.tick();
  w.loop.deferNewCorpses = false;
  w.loop.reserveSlots = 3;
  w.tick();
  w.loop.reservePickup = { accept: () => true };
  w.tick();
  assert.deepEqual(w.opens, []);
  assert.deepEqual(w.walks, []);
});

test("approach only a short clear path in the same indoor cell and floor", t => {
  const w = world(t);
  w.pos.objCellId++;
  w.tick();
  w.pos.objCellId--;
  w.pos.z += 3;
  w.tick();
  w.pos.z -= 3;
  w.pos.x = 4.5;
  w.tick(); // no geometry
  let freed = 0;
  w.host.s = { sweepSphereAgainstCellMesh: () => ({ free: () => freed++ }) };
  w.tick();
  assert.equal(freed, 1);
  w.host.s.sweepSphereAgainstCellMesh = () => null;
  w.pos.x = 5.1;
  w.tick();
  assert.deepEqual(w.opens, []);
  assert.deepEqual(w.walks, []);
  w.pos.x = 5;
  w.tick();
  assert.equal(w.walks.length, 1);
  w.pose.x = 2;
  w.tick();
  assert.equal(w.stops, 1);
  assert.deepEqual(w.opens, [corpse]);
});

test("a stalled trophy walk is bounded even across a pause", t => {
  const w = world(t);
  w.host.s = { sweepSphereAgainstCellMesh: () => null };
  w.pos.x = 4.5;
  w.tick();
  w.tick(1600);
  w.tick(900);
  w.tick(500);
  w.tick();
  assert.equal(w.walks.length, 1);
  assert.equal(w.stops, 1);
  assert.equal(w.loop.state, "SCAN");
  assert.deepEqual(w.opens, []);
});

test("with no objective, ordinary loot still uses the floor and main pack", t => {
  const w = world(t);
  w.loop.trophy = undefined;
  w.tick(); w.tick(); w.tick();
  assert.deepEqual(w.sent, [[coin, me]]);
  w.inv.push({ guid: coin });
  w.tick(); w.tick(500);
  assert.deepEqual(w.sent, [[coin, me]]);
});
