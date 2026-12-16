import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectEvidence, relationships } from "../rynth/cybernetic/knowledge.mjs";
import { missions, solve } from "../rynth/cybernetic/planning.js";
import { freshMemory } from "../rynth/cybernetic/memory.js";
import { needs, context, newResearch, learn, laboratory } from "../rynth/cybernetic/experiment.js";
import { development, unlock } from "../rynth/cybernetic/development.js";
import { confirmed, transactions } from "../rynth/cybernetic/actions.js";
import { headOrder, upgrade } from "../rynth/cybernetic/outfit.js";
import { abandonOnWithdrawal, blockedScout, fieldRange, fieldStranded, observeRoaming, repeatedPull, retreatOptions,
  roamOptions, turnScout } from "../rynth/cybernetic/roaming.js";
import { steepTerrain, fieldRoutes } from "../rynth/cybernetic/terrain.js";
import { streetPlan, streetRouter } from "../rynth/cybernetic/streets.js";
import { shortScout, route } from "../rynth/cybernetic/planner.js";
import { senseDoors, doorGraph, doorWalls, doorOnPath, crossedDoor } from "../rynth/cybernetic/doors.js";
import { worldX, worldY } from "../rynth/nav_frame.js";
import { supportsAutonomy } from "../rynth/cybernetic/store.mjs";
import { fieldRest, fieldWithdrawal, fieldFatigue } from "../rynth/cybernetic/recovery.js";
import { choosePosture, postureStudy } from "../rynth/cybernetic/posture.js";
import { evidence, replayProspects, destination, fieldStudy } from "../rynth/cybernetic/prospect.js";

const pose = { objCellId: 0xabcd0001, x: 6, y: 12, z: 4 };
const stats = { level: 5, vitals: { 1: { current: 50, max: 50 } }, skills: {}, attributes: {} };
const pack = { free: 15, kits: 1, burdenPercent: 90, pyreals: 90 };
function fixture() {
  const memory = freshMemory(2);
  memory.quests.earlyExit = true;
  memory.lastXp = 0;
  memory.level = 5;
  const events = [];
  const c = { memory, stats, pack: () => pack, research: { grounds: [], offers: [], evidence: [], listed: {}, supplies: [] },
    emit: (type, e) => events.push({ type, ...e }), get now() { return memory.elapsed; } };
  const inputs = { pose, memory, items: [], live: [], atlas: [], stats, room: { main: { free: 2 }, freeItemSlots: 10 } };
  const lab = laboratory(c);
  return { c, lab, memory, events, inputs };
}

test("only a timely outdoor sample can locate an older unpositioned yield", () => {
  const row = (type, at, data) => ({ type, data: JSON.stringify({ at, ...data }) });
  const kill = row("combat-yield", 10, { wcid: 8, gain: 1000 });
  const landed = row("sample", 3010, { pose, hp: 5 });
  const rows = [kill, landed, landed, kill, row("arrival", 30), landed, kill, row("session", 20), landed,
    kill, row("death", 30, { pose }), landed, kill, row("sample", 6011, { pose, hp: 10 }),
    kill, row("sample", 2500, { pose: { ...pose, objCellId: 0xabc00100 }, hp: 10 }), landed,
    kill, row("sample", 3000, { pose, hp: 0 }), landed,
    row("combat-yield", 7010, { wcid: 10, gain: 2100, pose }), landed, row("xp", 8000, { gain: 20000 })];
  const s = replayProspects(rows);
  assert.deepEqual(s.recent.map(r => r.gain), [1000,2100]);
  assert.equal(Object.values(s.places)[0].second, 1000);
  assert.equal(s.losses.length, 1);
  assert.equal(s.receipts[0].gain,20000);
});

function doorFixture() {
  const m = freshMemory(4);
  const base = pose.objCellId & 0xffff0000;
  const x = worldX(base,0), y = worldY(base,0);
  const part = { landblockId: base >>> 0, modelId: 0x2001032, originX: x, originY: y, partIndex: 0 };
  const leaf = { ...pose, kind: "door", guid: 46, x: 9 };
  const host = { TryGetObjectState: () => 0x10018, TryGetObjectBoolProperty: () => false };
  const scan = (...live) => senseDoors(host,live.length ? live : [leaf],m);
  const legs = [{ lb: pose.objCellId, x: 42, y: 12, z: 4 }];
  return { m, host, leaf, part, x, y, scan, legs };
}

test("a server door midway along a walk needs a live GUID, a matching floor and a forward crossing", () => {
  const { host, leaf, scan, legs, x, y } = doorFixture();
  let frees = 0;
  host.s = { sweepSphereAgainstEntities(a,b,c,u,v,w,r,range) {
    assert.deepEqual([a,b,c,u,v,w],[x+6,y+12,5,x+11,y+12,5]);
    assert.ok(r < .5 && range >= 5);
    return { t: .54, free() { frees++; } };
  } };
  const near = { ...leaf, guid: 99, x: 7, y: 14 };
  const above = { ...leaf, guid: 100, z: 8 };
  const behind = { ...leaf, guid: 101, x: 4 };
  const prop = { ...leaf, guid: 102, kind: "other", name: "Door" };
  const hit = doorOnPath(host,pose,legs,scan(near,above,behind,prop,leaf));
  assert.equal(hit.door.guid,46);
  assert.equal(hit.source,"physics");
  assert.equal(frees,1);
  assert.equal(crossedDoor(hit,pose),false);
  assert.equal(crossedDoor(hit,{ ...pose, x: 11, y: 16 }),false);
  assert.equal(crossedDoor(hit,{ ...pose, x: 11 }),true);
  assert.equal(doorOnPath(host,pose,legs,scan(near,above,behind,prop)),undefined);
  assert.equal(doorOnPath(host,pose,legs,scan(leaf,{ ...leaf, guid: 9, x: 9.1 })),undefined);
  assert.equal(doorOnPath(host,pose,legs,scan(),true),undefined);
  host.s.sweepSphereAgainstEntities = () => ({ t: .04, free() { frees++; } });
  assert.equal(doorOnPath(host,pose,legs,scan()),undefined);
  host.s.sweepSphereAgainstEntities = () => null;
  assert.equal(doorOnPath(host,pose,legs,scan()),undefined);
  assert.equal(doorOnPath(host,pose,[{ ...legs[0], passage: { guid: 46 } }],scan()).source,"portal");
});

test("door state is live across a landblock seam and a delayed open never becomes another use", () => {
  const { host, m, leaf, scan } = doorFixture();
  const from = { ...pose, x: 190 };
  const other = { ...leaf, x: 1, objCellId: pose.objCellId + 0x1000000 };
  const path = [{ lb: other.objCellId, x: 26, y: 12, z: 4 }];
  const mode = () => doorOnPath(host,from,path,scan(other))?.door.mode;
  assert.equal(mode(),"use");
  host.TryGetObjectBoolProperty = (_,key) => key === 2;
  assert.equal(mode(),"wait");
  host.TryGetObjectBoolProperty = (_,key) => key === 3;
  assert.equal(mode(),"blocked");
  host.TryGetObjectState = () => 0x1001c;
  assert.equal(mode(),undefined);
  host.TryGetObjectState = () => 0x10018;
  host.TryGetObjectBoolProperty = () => undefined;
  m.cooldown["door:46"] = 1000;
  assert.equal(mode(),"wait");
  m.places["door:46"] = { streak: 3, at: 0 };
  assert.equal(mode(),"blocked");
  m.elapsed = 2000;
  assert.equal(mode(),undefined); // closer retry required
  m.elapsed = 121000;
  assert.equal(mode(),"use");
});

test("the registered GfxObj leaf can move independently of adjacent walls, instances and floors", () => {
  const { host, part, scan, x, y } = doorFixture();
  let freed = 0;
  host.GetBuildingPartForDoor = () => ({ ...part, free() { freed++; } });
  const line = p => Object.assign([[x+9,y+11],[x+9,y+13]], { part: p });
  const leaf = line({ ...part, z: 4 });
  const fixed = [{ partIndex: 1 }, { originX: x+12 }, { z: 8 }, { modelId: part.modelId+1 },
    { landblockId: 0x11110000 }].map(change => line({ ...part, z: 4, ...change }));
  const walls = [...fixed,leaf];
  const { solid, gates } = doorWalls(walls,scan());
  assert.equal(freed,1);
  assert.deepEqual(solid,fixed);
  assert.deepEqual(gates.get(46).lines,[leaf]);
  host.TryGetObjectState = () => 0x1001c;
  assert.equal(doorWalls(walls,scan()).gates.size,0);
  const building = Object.assign([[x+9,y+13],[x+9,y+50]], { part: leaf.part });
  assert.deepEqual(doorWalls([leaf,building],scan()).solid,[leaf,building]);
  assert.equal(walls.length,6);
  host.TryGetObjectState = () => 0x10018;
  host.TryGetObjectBoolProperty = (_,key) => key === 3;
  assert.equal(doorWalls(walls,scan()).solid,walls);
});

test("street A* weighs a closed leaf against a cheaper walk around it without smoothing back through it", () => {
  const { host, scan, leaf, x, y, part, legs } = doorFixture();
  host.GetBuildingPartForDoor = () => part;
  const line = Object.assign([[x+18,y+11],[x+18,y+13]],{ part: { ...part, z: 4 } });
  const plan = () => streetPlan([line],pose,legs[0],null,scan({ ...leaf, x: 18 }));
  const detour = plan();
  assert.ok(detour.some(p => p.y !== pose.y));
  host.TryGetObjectState = () => 4;
  assert.deepEqual(plan(),[]);
});

test("portal A* prefers an open detour, pays for a necessary door and excludes both sides on a lock", () => {
  const { host, scan, x, y } = doorFixture();
  const a = 0xabcd0101, b = a+1, c = a+2;
  const through = { other: b, height: 2.5, bottom: 4, at: { x: x+9,y: y+12,z: 5.25 },
    normal: { x: 1,y: 0,z: 0 } };
  const node = (u,v,neighbors,doors=[]) => ({ pos: { x: x+u, y: y+v, z: 4 }, neighbors, exits: [], doors });
  const graph = new Map([[a,node(6,12,[b,c],[through])],[b,node(12,12,[a,c])],[c,node(9,15,[a,b])]]);
  const from = { ...pose, objCellId: a }, goal = { ...pose, objCellId: b, kind: "hunt", x: 12 };
  const choose = () => route(doorGraph(graph,scan()),from,goal);
  assert.equal(choose()[0].lb,c);
  graph.delete(c);
  assert.deepEqual(choose().slice(0,2).map(l => l.passage.guid),[46,46]);
  host.TryGetObjectBoolProperty = (_,key) => key === 3;
  assert.equal(choose(),null);
  assert.equal(route(doorGraph(graph,scan()),goal,from),null);
  host.TryGetObjectState = () => 4;
  assert.ok(choose());
  assert.equal(through.passage,undefined);
  assert.deepEqual(graph.get(a).neighbors,[b,c]);
});

test("a server lock response retires only the pending use and does not retry it after 1.5 seconds", () => {
  const { c, memory: m, events } = fixture();
  c.bot = { host: { releaseItemAction(){}, TryGetObjectState: () => 0x10018 } };
  c.finish = outcome => { assert.equal(outcome,"blocked"); };
  const tx = transactions(c);
  m.pending = { kind: "door", key: "door:46", guid: 46, at: 0, sent: true };
  c.message("Someone says, The door is locked!");
  tx.reconcile(pose,[]);
  assert.ok(m.pending);
  c.message("The door is locked!");
  tx.reconcile(pose,[]);
  assert.equal(m.pending,null);
  assert.equal(events.at(-1).type,"door-blocked");
  assert.equal(events.at(-1).locked,true);
  assert.ok(m.places["door:46"].lockedUntil >= 30000);
});

function rangeFixture() {
  const { c, memory: m, events } = fixture();
  c.stats = { vitals: { 1: { current: 50, max: 50 }, 3: { current: 35, max: 40 } } };
  m.elapsed = 2160000;
  const study = fieldStudy(c), s = m.prospects;
  const target = { ...pose, objCellId: pose.objCellId + 3 * 0x1000000 };
  for (let i = 0; i < 6; i++)
    evidence(s, "combat-yield", { at: i * 5000, pose: target, gain: 3000, wcid: 44 });
  for (let i = 0; i < 12; i++) {
    const at = m.elapsed - 12000 * i;
    evidence(s, "combat-yield", { at, pose, gain: 1000, wcid: 8 });
    evidence(s, "xp", { at, gain: 1000 });
  }
  const leg = x => ({ ...pose, kind: "scout", x, distance: 48 });
  const options = [{ ...pose, kind: "hunt", guid: 41, score: 80 }, leg(-42), leg(54)];
  return { c, m, study, s, target, events, options };
}

test("journeys need repeated better yields, a healthy traveller and no recent loss or urgent job", () => {
  const { c, m, study, s, target, options } = rangeFixture();
  assert.equal(destination(s,pose,m.elapsed).samples,6);
  c.stats.vitals[3].current = 2;
  assert.equal(study.steer(options,pose),options);
  c.stats.vitals[3].current = 30;
  for (const first of [{ kind: "shop", distance: 3 }, { kind: "recover" }, { kind: "talk", quest: "a" },
    { kind: "shop", distance: 28, priority: 100 }]) {
    const urgent = [first, ...options];
    assert.equal(study.steer(urgent,pose),urgent);
  }
  s.losses.push({ at: m.elapsed, here: destination(s,pose,m.elapsed).center });
  assert.equal(destination(s,pose,m.elapsed),undefined);
  s.losses = [];
  const r = s.places[destination(s,pose,m.elapsed).key];
  r.second = 1000;
  assert.equal(destination(s,pose,m.elapsed),undefined);
  assert.equal(destination(s,target,m.elapsed),undefined);
  assert.equal(study.active,false);
});

test("a journey uses local legs, releases at arrival and charges travel against the preceding rate", () => {
  const { m, study, target, options, events } = rangeFixture();
  const selected = study.steer(options,pose);
  assert.ok(selected[0].journey);
  assert.equal(selected[0].x,54);
  assert.ok(study.travelling);
  m.elapsed += 45000;
  study.observe({ ...pose, x: 46 });
  m.elapsed += 45000;
  study.observe(target);
  assert.ok(study.active && !study.travelling);
  assert.equal(events.at(-1).type,"journey-arrival");
  m.yields = { 44: { n: 4, sum: 12000 } };
  const high = { ...target, kind: "hunt", distance: 30, wcid: 44, score: 65 };
  assert.equal(study.steer([...options,high],target)[0],options[0]);
  high.guid = 23;
  assert.equal(study.steer([...options,high],target)[0],high);
  m.elapsed += 300000;
  m.lastXp = 6000;
  study.observe(target);
  const result = events.at(-1);
  assert.equal(result.previousRate,1000);
  assert.equal(result.travelMs,90000);
  assert.equal(result.fieldXp,6000);
  assert.equal(result.better,false);
  assert.equal(study.active,false);
  assert.equal(study.steer(options,pose),options);
});

test("a late departure finishes the full comparison without steering or crediting out-of-area XP to the site", () => {
  for (const seconds of [239, 240, 291]) {
    const { m, study, target, options, events } = rangeFixture();
    study.steer(options,pose);
    m.elapsed += 90000;
    study.observe(target);
    m.elapsed += seconds * 1000;
    m.lastXp = 8800;
    study.observe(pose);
    if (seconds < 240) {
      assert.equal(events.at(-1).reason,"left");
      assert.equal(study.active,false);
      continue;
    }
    assert.equal(study.active,true);
    m.yields = { 44: { n: 4, sum: 12000 } };
    const choices = [...options, { ...pose, kind: "hunt", guid: 19, wcid: 44, distance: 18, score: 72 }];
    assert.equal(study.steer(choices,pose),choices);
    m.lastXp += 1200;
    m.elapsed += (300 - seconds) * 1000;
    study.observe(pose);
    const result = events.at(-1);
    assert.equal(result.reason,"measured");
    assert.equal(result.better,true);
    assert.equal(result.awayMs,(300-seconds)*1000);
    assert.equal(result.duration,390000);
    assert.equal(result.fieldXp,8800);
    assert.equal(result.xp,10000);
  }
});

test("a completed downhill leg does not immediately reverse back to its starting cell", () => {
  const { m, study, options } = rangeFixture();
  study.steer(options,pose);
  m.elapsed += 7000;
  const ridge = { ...pose, x: 54 };
  study.observe(ridge);
  const downhill = { ...options[2], x: 54, y: 60 };
  const retreat = { ...options[1], x: 6 };
  assert.equal(study.steer([downhill,retreat],ridge)[0].y,60);
  m.elapsed += 7000;
  study.observe(downhill);
  const along = { ...options[2], x: 54, y: 108 };
  const reverse = { ...options[2], x: 54, y: 12 };
  assert.equal(study.steer([reverse,along],downhill)[0].y,108);
});

test("a better encounter on the way can earn XP without broadening the lock radius or turning back", () => {
  const { m, study, options } = rangeFixture();
  study.steer(options,pose);
  m.yields = { 44: { n: 4, sum: 12000 } };
  const forward = { ...pose, kind: "hunt", wcid: 44, guid: 51, x: 44, distance: 38, score: 81 };
  const back = { ...forward, guid: 52, x: -32 };
  assert.equal(study.steer([back, ...options, forward],pose)[0].guid,51);
  assert.ok(study.travelling);
  assert.equal(study.steer([back, ...options, { ...forward, guid: undefined }],pose)[0].kind,"scout");
});

test("a journey cannot keep steering through a stall, withdrawal, death or client restart", () => {
  for (const reason of ["stalled","withdrawal","death","session"]) {
    const { c, m, study, options, events } = rangeFixture();
    study.steer(options,pose);
    if (reason === "stalled") m.elapsed += 60001;
    if (reason === "withdrawal") m.withdrawing = true;
    if (reason === "death") study.finish(reason);
    const current = reason === "session" ? fieldStudy(c) : study;
    current.observe(pose);
    assert.equal(events.at(-1).reason,reason);
    assert.equal(current.active,false);
    assert.equal(m.prospects.open,undefined);
  }
});

test("an existing adaptive character can opt in only after its prescribed Academy exit is confirmed", () => {
  const config = { variant: "adaptive", academy: "exit" };
  const m = freshMemory(1);
  assert.equal(supportsAutonomy(config),false);
  assert.equal(supportsAutonomy(config,m),false);
  m.quests.exitOffer = true;
  assert.equal(supportsAutonomy(config,m),false);
  m.quests.earlyExit = true;
  assert.equal(supportsAutonomy(config,m),true);
  assert.equal(supportsAutonomy({...config,variant:"atlas"},m),false);
  assert.equal(supportsAutonomy({...config,academy:"train"},m),false);
  assert.equal(supportsAutonomy({...config,academy:"auto"}),true);
});

test("regression planner chooses least cost, respects consumed inputs and handles cycles", () => {
  const actions = [
    { need: ["ore"], add: ["key"], remove: ["ore"] }, { need: ["key"], add: ["cache"] },
    { need: ["cache"], add: ["ore"] }, { add: ["cache"], cost: 8 },
    { need: ["cache", "guide"], add: ["reward"] }, { add: ["guide"] },
  ];
  const have = new Set(["ore"]);
  assert.equal(solve(have, actions, ["reward"]).cost, 4);
  assert.equal(solve(have, actions.slice(0, 2), ["ore", "cache"]), undefined);
  assert.equal(solve(new Set(), actions.slice(0, 3), ["key"]), undefined);
  assert.equal(solve(have, actions, ["reward"], 1), undefined);
  assert.deepEqual([...have], ["ore"]);
});

test("typed inference joins independent claim sources and retains uncertainty", () => {
  const rows = [["item", "Blue Fang", "turn_in_npc", "Ranger"], ["item", "Blue Fang", "turn_in_xp", "4,000"],
    ["creature", "Wolf", "drop", "Blue Fang"], ["item", "Cape", "found_in", "Wood Chest"],
    ["item", "Wood Chests", "opened_by", "Copper Key"], ["vendor", "Inn", "sells", "Kit"],
    ["skill", "Climb", "formula", "Strength"], ["quest", "Field", "task", "Kill 7 Wolves and report to Ranger"]];
  const edges = relationships(rows.map(([kind,name,property,value], i) => ({ kind,name,property,value, refs: [i] })));
  assert.ok(edges.every(e => e.basis === "assumption"));
  assert.deepEqual(edges.find(e => e.predicate === "turnIn").value, { npc: "Ranger", xp: 4000 });
  assert.deepEqual(edges.find(e => e.predicate === "retrieve").refs, [3,4]);
  assert.deepEqual(edges.find(e => e.predicate === "contract").value, { npc: "Ranger", count: 7, target: "Wolves" });
  assert.ok(edges.some(e => e.predicate === "dependsOn") && edges.some(e => e.predicate === "sells"));
});

test("transfer is source-scoped, receipt-based and strips character state", t => {
  const root = mkdtempSync(join(tmpdir(), "evidence-"));
  const world = new DatabaseSync(":memory:");
  t.after(() => { world.close(); rmSync(root, { recursive: true }); });
  world.exec("CREATE TABLE source(sha256); INSERT INTO source VALUES('abc'); CREATE TABLE entity(wcid,name,kind); INSERT INTO entity VALUES(1,'Clerk','npc'),(2,'Rat','creature')");
  world.exec("CREATE TABLE placement(wcid,cell); INSERT INTO entity VALUES(3,'Store','vendor'); INSERT INTO placement VALUES(3,512)");
  for (const id of ["current", "other", "wrong"]) {
    mkdirSync(join(root, id));
    const db = new DatabaseSync(join(root,id,"campaign.sqlite"));
    db.exec("CREATE TABLE events(seq INTEGER PRIMARY KEY,type,data)");
    const add = (type,data) => db.prepare("INSERT INTO events(type,data) VALUES(?,?)").run(type, JSON.stringify(data));
    add("run", { sources: [{sha256:id === "wrong" ? "def" : "abc"}] });
    const order = { key: "talk:1:foo", name: "Clerk", kind: "talk", sent: true, at: 1 };
    add("issue", order);
    add("inventory", { name: "Key", wcid: 100, amount: 1, guid: 200 });
    add("confirmed", { ...order, at: 100 });
    add("combat-yield", { wcid: 2, gain: 400, level: 30 });
    add("habitat", { wcid: 2, name: "Mouse", cell: 12 });
    add("issue",order);
    add("inventory", {name:"No",wcid:4,amount:1});
    add("session",{});
    add("confirmed",order);
    for (const cell of [512,512,513]) {
      const shop = { key: "shop:3:" + cell, name: "Store", kind: "shop", objCellId: cell, at: 100 };
      add("decision", shop);
      add("door-blocked", { key:"door:99999", at: 120 });
      add("outcome", { key:shop.key, outcome:"blocked", at:120 });
    }
    db.close();
  }
  const evidence = collectEvidence(root,world,"current");
  assert.deepEqual(evidence.map(e => [e.predicate, e.value,e.samples]), [
    ["offers", {name:"Key",wcid:100}, 1], ["awardedXp",true,1], ["blockedApproach",512,1]]);
});

test("novel trophy requires correct live loot, qualified NPC and reward receipt", () => {
  const { inputs } = fixture();
  const item = { name: "Blue Fang", wcid: 123, guid: 999, stackSize: 1 };
  const offer = { subject: item.name, predicate: "turnIn", input: { wcid: 123, name: item.name },
    value: { npc: "Ranger", xp: 40 }, drops: [] };
  const rules = { offers: [offer] };
  inputs.atlas.push({ ...pose, name: "Ranger", kind: "npc", wcid: 21, via: "atlas" });
  offer.drops = ["Wolf"];
  const wolf = { ...pose, name:"Wolf", kind:"hunt", distance:14, key:"hunt:2", wcid:2 };
  const [lead] = missions(rules, inputs, [wolf]);
  assert.deepEqual(lead.investigation.plan.map(step => step.action),["hunt","give"]);
  assert.equal(lead.item,undefined);
  inputs.items.push(item);
  assert.equal(missions(rules, inputs, []).length, 0);
  inputs.memory.loot = { 999: 123 };
  const [g] = missions(rules, inputs, []);
  assert.equal(g.item,999);
  assert.equal(g.trade.xp,40);
  const s = { stats: { totalXp: 48 }, items: [{}] };
  assert.equal(confirmed({ ...g, before: 8 },s),false);
  assert.equal(confirmed({ ...g, before: 8, rewarded:true },s),true);
  inputs.memory.submitted = { [g.quest]:true };
  assert.equal(missions(rules, inputs, []).length,0);
});

test("competing needs respond to danger, load, a full pack, wear and inactivity", () => {
  const { memory:m } = fixture();
  const fresh = needs(m,stats,pack,[{armor:120}]);
  m.elapsed = 180000;
  const stressed = needs(m,{ vitals:{1:{current:10,max:50}} }, { free:0, kits:0, burdenPercent:180 },[]);
  for (const k of ["survival","resources","equipment","mobility","stagnation"]) assert.ok(stressed[k]>fresh[k]);
  assert.equal(context(stressed,m),"field/hurt");
  assert.ok(needs(m,stats,pack,[]).exploration>fresh.exploration);
  assert.ok(needs(m,stats,pack,[]).progression>fresh.progression);
});

const result = { elapsedMs: 30000, xp: 0, failure: false, death: false, newEvidence:0, upgrades:0, trades:0,
  stalledMs:0, milestones:0, recoveryMs:0, travelMs:0, consumed:0, spent:0 };
const trial = { name:"scout", ctx:"field/steady", n:0, rate:0, ability:{level:5,ranks:0,upgrades:0} };
test("value learns future returns, novelty fades and repeated failure outweighs a death", () => {
  const score = (r,t=trial,s=newResearch()) => learn(s,t,{...result,...r},"next",5000);
  assert.ok(score({death:true}).reward > score({failure:true}).reward);
  assert.ok(score({newEvidence:1}).information > score({newEvidence:1},{...trial,n:8}).information);
  const s = newResearch();
  s.q.next = { hunt:{ value:2 } };
  assert.ok(score({xp:1},trial,s).q > score({xp:1}).q);
  assert.equal(score({}, {...trial,rate:600}).opportunityXp,300);
  const first = score({failure:true},trial,s);
  const again = score({failure:true},trial,s);
  assert.ok(again.reward<first.reward && again.until>5000);
  assert.ok(score({stalledMs:30000}).reward < score({death:true}).reward);
  assert.ok(score({consumed:1,spent:40,travelMs:10000}).reward < score({}).reward);
  assert.ok(score({death:true,coins:-5000}).reward < score({death:true}).reward);
});

test("measure loop separation and first visits separately from empty searches", () => {
  const { lab, inputs, memory:m, events } = fixture();
  for (let i=0; i<30; i++) {
    m.elapsed = i * 5000;
    observeRoaming(m, pose, true, () => {});
  }
  const scout = { ...pose, key:"scout", kind:"scout", score:50, x:pose.x+48, distance:48 };
  const run = (dx, discovered = 0, outcome = "success") => {
    const ranked = lab.rank(inputs,[scout]);
    lab.begin(ranked[0],ranked,pose);
    m.elapsed += 10000;
    m.metrics.discoveries += discovered;
    lab.observe([],[],true);
    lab.finish(outcome,{ ...pose, x:pose.x+dx });
    lab.rank(inputs,[]);
    return events.filter(e=>e.type==="experiment-result").at(-1);
  };
  const a = run(46);
  assert.equal(a.name, "depart");
  assert.equal(a.xp, 0);
  assert.equal(a.outwardM, 46);
  assert.equal(a.failures, 0);
  assert.equal(a.travelMs, 10000);
  assert.equal(run(4).failures, 1);
  assert.equal(run(40,1,"blocked").failures, 2);
  assert.equal(m.research.arms.scout, undefined);
  m.roaming.departing = false;
  const b = run(46,1);
  assert.equal(b.name, "scout");
  assert.equal(b.newTiles, 1);
  assert.equal(b.failures, 0);
  assert.equal(run(46).failures, 1);
  assert.equal(run(46,1,"blocked").failures, 2);
});

test("a sustained reward reversal discounts stale values", () => {
  const state = newResearch();
  for (let i=0;i<20;i++) learn(state,trial,{...result,xp:200},"next",i);
  for (let i=0;i<8;i++) learn(state,trial,{...result,failure:true},"next",20+i);
  assert.ok(state.shifts>0);
  assert.ok(state.q[trial.ctx].scout.n<28);
});

test("conduct a trial, track travel and recovery, park a failing arm and reopen after improvement", () => {
  const { lab,c,inputs,memory:m,events } = fixture();
  const base = [{...pose,key:"scout",kind:"scout",score:100,distance:20},
    {...pose,key:"hunt",kind:"hunt",wcid:15,score:30,distance:18}];
  for (let i=0;i<2;i++) {
    const ranked = lab.rank(inputs,base);
    lab.begin(ranked.find(g=>g.kind==="scout"),ranked);
    m.elapsed+=5000;
    lab.observe([],[],true);
    lab.event("supply-outcome",{reduced:true});
    lab.finish("death");
    m.elapsed+=6000;
    lab.observe([],[],false);
  }
  const feedback = events.filter(e=>e.type==="experiment-result");
  assert.equal(feedback[0].travelMs,5000);
  assert.equal(feedback[0].recoveryMs,6000);
  assert.equal(feedback[0].consumed,1);
  assert.equal(lab.rank(inputs,base)[0].kind,"hunt");
  m.level++;
  const replay = laboratory({ ...c,memory:JSON.parse(JSON.stringify(m)) });
  assert.equal(replay.rank(inputs,base)[0].test.revisit,true);
});

test("investment considers only observed costs, verifies ranks, and learns from mixed windows", () => {
  const { lab,c,memory:m,events } = fixture();
  c.stats = { ...stats, unspentXp:12, skills:{6:{training:3,current:10,base:7,ranks:2,nextCost:12}} };
  const gear = [{ armor:40,mask:1,requirements:[[2,6,10]],wcid:121,guid:42 }];
  assert.equal(unlock(c.stats,m,gear).steps,4);
  assert.equal(unlock({...c.stats,unspentXp:0},m,gear),undefined);
  const growth = development(c,lab,{known:new Map()});
  lab.observe([],[],false);
  const order = growth.choose([]);
  m.pending = {sent:true};
  growth.sent(order);
  growth.confirmed(order);
  m.metrics.raises++;
  m.elapsed = 61000;
  m.lastXp = 600;
  growth.observe();
  assert.equal(events.at(-1).spent,12);
  assert.ok(Object.keys(m.research.investments).length);
});

import { acceptContract, hearContract, reviewContract } from "../rynth/cybernetic/contracts.js";
import { findings } from "../rynth/cybernetic/findings.mjs";

test("an accepted assignment requires server progress and a separately proven payout", () => {
  const { c, inputs, memory:m } = fixture();
  const r = { subject:"Snow patrol", value:{ count:4, npc:"Runner", contact:11,
    target:"Ice Beetle", quarry:[34], minimum:6, reward:500 }, refs:["claim"] };
  c.research.contracts = [r];
  const npc = { ...pose, wcid:11, name:"Runner", via:"atlas", kind:"npc" };
  inputs.atlas.push(npc);
  const hunts = [{ ...pose, kind:"hunt", wcid:34, name:"Ice Beetle", distance:7, key:"beetle" }];
  const plans = () => missions(c.research, inputs, hunts);
  assert.deepEqual(plans(), []);
  m.level++;
  const [talk] = plans();
  assert.deepEqual(talk.investigation.plan.map(s=>s.action),["talk","hunt","talk"]);
  m.pending = talk;
  hearContract(c,"Runner tells you, hello");
  assert.equal(confirmed(talk,{}),false);
  hearContract(c,"Runner tells you, defeat four ice beetles.");
  assert.equal(confirmed(talk,{}),true);
  acceptContract(c,talk);
  m.pending = null;
  m.metrics.kills = 10;
  hearContract(c,"You have killed 4 Rabbits.");
  assert.equal(m.assignment.progress,0);
  assert.equal(plans()[0].kind,"hunt");
  hearContract(c,"You have killed 4 Ice Beetles.");
  const [report] = plans();
  assert.equal(report.contract.report,true);
  m.pending = { ...report, answered:true, before:30 };
  const sheet = {stats:{totalXp:530}};
  assert.equal(confirmed(m.pending,sheet),false);
  hearContract(c,"You've earned 500 experience.");
  assert.equal(confirmed(m.pending,sheet),true);
  acceptContract(c,m.pending);
  assert.equal(m.metrics.rewards,1);
  assert.equal(m.assignment,undefined);
});

test("an unproductive contract expires and is reconsidered at a higher level", () => {
  const { c, memory:m } = fixture();
  const contract = { subject:"Patrol",target:"Beetle",count:3 };
  acceptContract(c,{contract});
  m.elapsed+=181000;
  reviewContract(c);
  assert.equal(m.assignment,undefined);
  assert.ok(m.contractAfter.Patrol>m.elapsed);
  assert.equal(m.contractLevel.Patrol,m.level);
});

test("a plan only continues after a shorter proof from the new snapshot, delayed XP counted once", () => {
  const { c, lab, memory:m, inputs, events } = fixture();
  m.quests = {};
  const token = {name:"Academy Exit Token",wcid:29335,guid:99};
  c.research.offers = [{ predicate:"offersExit", subject:"Jonathan", token, value:token.name }];
  inputs.pose = { ...pose, objCellId:0x860201ad };
  inputs.atlas.push({ ...inputs.pose, name:"Jonathan",wcid:29324,kind:"npc",via:"atlas" });
  let options = lab.rank(inputs,[]);
  assert.equal(options[0].kind,"talk");
  lab.begin(options[0],options);
  m.elapsed+=8000;
  lab.finish("success");
  inputs.items.push(token);
  m.quests.exitOffer=true;
  options=lab.rank(inputs,[]);
  assert.equal(options[0].kind,"give");
  lab.begin(options[0],options);
  m.lastXp=11000;
  m.elapsed+=5000;
  m.quests.earlyExit=true;
  lab.finish("success");
  lab.rank(inputs,[]);
  assert.equal(events.filter(e=>e.type==="experiment").length,1);
  assert.equal(events.filter(e=>e.type==="experiment-step").length,1);
  assert.equal(events.at(-1).xp,11000);
  assert.equal(events.at(-1).elapsedMs,13000);
  assert.equal(m.research.trials,1);
});

test("a comparison controls both decisions, never executes an absent or ineligible alternative", () => {
  const { lab, memory, inputs, events } = fixture();
  const base = [1,2].map(wcid=>({...pose,wcid,kind:"hunt",key:"hunt:"+wcid,score:50,distance:20}));
  memory.research.trials=2;
  let ranked=lab.rank(inputs,base);
  lab.begin(ranked[0],ranked);
  assert.equal(memory.research.pair.second,"hunt/2");
  memory.elapsed+=5000;
  lab.finish("dry");
  assert.equal(lab.rank(inputs,[base[0]])[0].wcid,1);
  ranked=lab.rank(inputs,base);
  assert.equal(ranked[0].wcid,2);
  lab.begin(ranked[0],ranked);
  memory.elapsed+=5000;
  memory.lastXp+=500;
  lab.finish("success");
  lab.rank(inputs,base);
  assert.equal(events.at(-1).type,"comparison-result");
  assert.equal(events.at(-1).preferred,"hunt/2");
  assert.equal(memory.research.pair,undefined);
});

test("stable supply pressure permits local comparisons without overriding travel, safety or shop priority", () => {
  for (const test of ["short", "hurt", "missing", "full", "far", "blocked", "stale", "scout", "shop", "assignment"]) {
    const { lab, memory, c, inputs, events } = fixture();
    let current = { ...pack, kits: 0, free: test === "full" ? 0 : 2 };
    c.pack = () => current;
    if (test === "hurt") c.stats = { ...stats, vitals: { 1: { current: 35, max: 50 } } };
    if (test === "blocked") memory.burdenHold = true;
    if (test === "assignment") memory.assignment = {};
    if (test === "stale") memory.elapsed = 90000;
    const base = [1,2].map(wcid => ({ ...pose, kind: "hunt", guid: wcid, wcid,
      key: "hunt:" + wcid, score: 50, distance: 30 }));
    if (test === "far") base[1].distance = 61;
    if (test === "missing") delete base[1].guid;
    if (test === "scout") Object.assign(base[1], { kind: "scout", score: 55 });
    if (test === "shop") base.unshift({ ...pose, kind: "shop", wcid: 10, score: 120, distance: 2, key: "shop:10" });
    memory.research.trials = 3;
    const ranked = lab.rank(inputs, base);
    assert.equal(!!ranked[0].comparison, test === "short", test);
    if (test === "shop") assert.equal(ranked[0].kind, "shop");
    if (test !== "short") continue;
    lab.begin(ranked[0], ranked);
    assert.equal(memory.research.pair.ctx, "field/short");
    memory.elapsed += 4000;
    lab.finish("success");
    current = pack;
    lab.rank(inputs, base);
    assert.equal(memory.research.pair, undefined);
    assert.equal(events.at(-1).reason, "context changed");
  }
});

test("reports preserve only measured outcomes, omit inventory identifiers and count unresolved walks", () => {
  const { lab, inputs, memory:m, events } = fixture();
  const base=[{...pose,wcid:9,guid:987654321,kind:"hunt",key:"hunt:9",score:50,distance:20}];
  for (let i=0;i<2;i++) {
    const options=lab.rank(inputs,base);
    lab.begin(options[0],options);
    m.elapsed+=5000;
    lab.finish("dry");
  }
  const db=new DatabaseSync(":memory:");
  db.exec("CREATE TABLE events(seq INTEGER PRIMARY KEY,type,data)");
  for (const e of events) db.prepare("INSERT INTO events(type,data) VALUES(?,?)").run(e.type,JSON.stringify(e));
  const report=findings(db);
  db.close();
  assert.equal(report.started,2);
  assert.equal(report.completed,1);
  assert.equal(report.unresolved,1);
  assert.equal(report.strategies[0].elapsedMs,5000);
  assert.ok(!JSON.stringify(report).includes("987654321"));
});

test("two blocked approaches discourage optional travel, never emergency or proven access", () => {
  const { lab,c,inputs,memory } = fixture();
  const shop = { ...pose,name:"Shop",key:"shop:3",kind:"shop",score:65,distance:42,priority:62,wcid:3 };
  const hunt = { ...pose,name:"Bear",key:"hunt:7",kind:"hunt",score:30,distance:42,wcid:7 };
  const choose = () => lab.rank(inputs,[shop,hunt])[0].kind;
  assert.equal(choose(),"shop");
  const block = { name:"Shop",wcid:3,predicate:"blockedApproach",value:pose.objCellId,samples:2 };
  c.research.evidence.push(block);
  assert.equal(choose(),"hunt");
  c.pack = () => ({...pack,kits:0});
  assert.equal(choose(),"shop");
  c.pack = () => pack;
  memory.places[shop.key] = {success:1};
  assert.equal(choose(),"shop");
  delete memory.places[shop.key];
  c.research.evidence.push({...block,predicate:"openedShop"});
  assert.equal(choose(),"shop");
});

test("a rejected replacement restores exactly the previous apparel, leaving head timing alone", () => {
  const { memory:m,c,inputs } = fixture();
  const old = { name:"Shoes",guid:15,wcid:90,itemType:4,validLocations:256,equipMask:256 };
  const fresh = { ...old,name:"Loafers",guid:16,wcid:91,equipMask:0 };
  const items = [old,fresh];
  const known = new Map(items.map(i=>[i.guid,{...i,requirements:[],spells:0,armor:i===old ? 20 : 173}]));
  const next = upgrade(items,known,stats,m,inputs.room);
  assert.deepEqual(next.replace,{item:15,wcid:90});
  assert.equal(upgrade(items,known,stats,m,inputs.room,false).replace,undefined);
  c.bot={host:{releaseItemAction(){}}};
  const tx=transactions(c);
  m.pending={kind:"removeHead",...next.replace,next,at:0,sent:true};
  old.equipMask=0;
  tx.reconcile(pose,items);
  const change=headOrder(items,m);
  assert.equal(change.mask,256);
  assert.equal(change.item,16);
  m.pending={...change,at:0,sent:true};
  m.elapsed=8100;
  tx.reconcile(pose,items);
  const restore=headOrder(items,m);
  assert.ok(restore.restore && restore.item===15 && restore.mask===256);
  old.equipMask=256;
  m.pending={...restore,at:m.elapsed,sent:true};
  tx.reconcile(pose,items);
  assert.equal(m.headChange,undefined);
  assert.equal(m.headUpgradeAt,undefined);
  assert.equal(upgrade(items,known,stats,m,inputs.room),undefined);
});

test("withdraw earlier only on recent losses without kits, keeping active encounters and the stalled fallback", () => {
  for (const test of ["rapid", "steady", "late", "stocked", "indoor", "control"]) {
    const { c, memory: m, events } = fixture();
    c.bot = { combat: {}, router: { state: "WALK" } };
    const w = fieldWithdrawal(c);
    const observe = (current, p = pose) => w.observe(p, { current, max: 100 }, test !== "control", test !== "stocked");
    assert.equal(observe(test === "steady" ? 36 : 45), false);
    m.elapsed = test === "late" ? 10001 : 6000;
    assert.equal(observe(29, test === "indoor" ? { ...pose, objCellId: 0xabcd0101 } : pose), test === "rapid");
    if (test !== "rapid") continue;
    assert.equal(events.at(-1).early, true);
    assert.equal(w.clearing(), true);
    c.bot.combat.locked = 77;
    assert.equal(w.clearing(), false);
    c.bot.combat.locked = 0;
    m.elapsed += 3000;
    assert.equal(w.clearing(), false);
    c.goal = { kind: "scout", retreat: true };
    observe(31, { ...pose, x: pose.x + 3 });
    assert.equal(w.clearing(), true);
    assert.equal(observe(35), false);
    assert.equal(w.clearing(), false);
  }
});

test("a kit at zero stamina cannot postpone withdrawal through a rapid health loss", () => {
  for (const stamina of [undefined, { current: 0 }, { current: 1, max: 60 }, { current: 0, max: 60 }]) {
    const { c, memory: m, events } = fixture();
    c.bot = { combat: { kills: 0 } };
    c.stats = { vitals: { 3: stamina } };
    const w = fieldWithdrawal(c);
    assert.equal(w.observe(pose, { current: 41, max: 100 }, true, false), false);
    m.elapsed += 5000;
    const empty = stamina?.max === 60 && stamina.current === 0;
    assert.equal(w.observe(pose, { current: 31, max: 100 }, true, false), empty);
    if (empty) {
      assert.equal(events.at(-1).early, true);
      assert.equal(events.at(-1).stamina, 0);
    }
  }
});

test("only a stationary damaging breadcrumb retreat can yield to local withdrawal", () => {
  for (const test of ["stalled", "moving", "locked", "recall", "pending", "healthy", "brief"]) {
    const { c, memory: m, events } = fixture();
    let cancelled = 0;
    c.bot = { combat: {}, kernel: { action: "Unwedge" }, unwedge: { state: "RETREAT", cancel: () => ++cancelled } };
    const w = fieldWithdrawal(c);
    assert.ok(w.observe(pose, { current: 18, max: 100 }, true, false));
    m.elapsed = test === "brief" ? 5999 : 6500;
    if (test === "pending") m.pending = {};
    if (test === "locked") c.bot.combat.locked = 7;
    if (test === "recall") c.bot.unwedge.state = "RECALL";
    w.observe(test === "moving" ? { ...pose, x: pose.x + 2 } : pose,
      { current: test === "healthy" ? 19 : 12, max: 100 }, true, false);
    assert.equal(cancelled, test === "stalled" ? 1 : 0, test);
    assert.equal(events.at(-1).type, cancelled ? "retreat-stall" : "retreat");
    assert.equal(w.clearing(), !!cancelled);
  }
});

test("withdrawal only retires an XP trail starting near the group being left", () => {
  for (const dx of [21, 90]) {
    const { c, memory: m } = fixture();
    m.trail = [{ ...pose, x: pose.x + dx }, pose];
    c.bot = { combat: {} };
    const w = fieldWithdrawal(c);
    assert.equal(w.observe(pose, { current: 20, max: 100 }, true, false), true);
    assert.equal(!m.trail, dx === 21);
  }
});

test("a long retreat protects the origin for five minutes after release, including bent retraces", () => {
  const { c, memory: m } = fixture();
  c.bot = { combat: {} };
  const w = fieldWithdrawal(c);
  const here = { ...pose, x: pose.x+405 };
  const next = { ...here, kind:"scout", distance:48, x:here.x+48 };
  const danger = { ...pose, kind:"revisit", distance:405 };
  const back = g => roamOptions([g,next],m,here)[0];
  w.observe(pose,{ current:19,max:100 },true,true);
  m.elapsed += 540000;
  w.observe(here,{ current:35,max:100 },true,true);
  observeRoaming(m,here,false,()=>{});
  assert.equal(back(danger).diverted,"withdrawal");
  for (const change of [{guid:42},{quest:"required"},{kind:"shop"},{kind:"scout",x:here.x+48}]) {
    const g = { ...danger,...change };
    assert.equal(back(g),g);
  }
  const far = { ...pose, x:pose.x-100 };
  const retrace = { ...far, kind:"retrace", distance:505, trail:[far,pose,here] };
  assert.equal(back(retrace).diverted,"withdrawal");
  const safe = { ...retrace, trail:[far,{ ...far,y:100 },{ ...here,y:100 },here] };
  assert.equal(back(safe),safe);
  assert.equal(roamOptions([danger],m,here)[0],danger);
  m.elapsed += 300000;
  assert.equal(back(danger),danger);
  w.observe(here,{ current:40,max:100 },true,true);
  assert.equal(m.withdrawalOrigin,undefined);
});

test("a distant sale yields to withdrawal, including a fresh movement tick after each confirmed kill", () => {
  const { c, memory: m } = fixture();
  c.bot = { combat: { kills: 10 } };
  const w = fieldWithdrawal(c);
  w.observe(pose, { current: 14, max: 100 }, true, true);
  assert.equal(w.clearing(), true);
  m.elapsed = 4000;
  assert.equal(w.clearing(), false);
  c.bot.combat.kills++;
  assert.equal(w.clearing(), true);
  m.elapsed += 3100;
  assert.equal(w.clearing(), false);
  const sale = { ...pose, kind: "shop", name: "Jeweler", buyer: "title", x: 150 };
  assert.ok(abandonOnWithdrawal(sale, pose));
  assert.equal(abandonOnWithdrawal({ ...sale, x: pose.x + 3 }, pose), false);
  assert.equal(abandonOnWithdrawal({ ...sale, supplier: true }, pose), false);
  assert.equal(abandonOnWithdrawal({ ...sale, name: "Healer" }, pose), false);
  assert.ok(abandonOnWithdrawal({ ...sale, supplier: true, x: pose.x + 190 }, pose));
  assert.equal(abandonOnWithdrawal({ ...sale, kind: "scout", retreat: true }, pose), false);
});

test("terrain tests both split diagonals with a per-decision cache and missing terrain fallback", () => {
  let calls = 0;
  for (const dy of [-1,1]) {
    const steep = steepTerrain((x,y) => { calls++; return Math.max(0,x-12 + dy*(y-12)); });
    const before = calls;
    assert.ok(steep(20,13));
    assert.ok(steep(19,14));
    assert.equal(calls - before, 4);
    assert.equal(steep(3,13), false);
    assert.equal(steep(12,21), dy > 0);
    assert.equal(steep(12,2), dy < 0);
  }
  assert.equal(steepTerrain(() => undefined)(0,0), false);
  assert.equal(steepTerrain((x,y) => x + .4*y)(24,28), false);
});

test("a passable scout prevents a cliff crossing without losing close contact, handoffs or the only option", () => {
  const p = { ...pose, x: 12, y: 15 };
  const origin = worldX(p.objCellId,0);
  const cliff = x => Math.min(24, Math.max(0, x-origin-24)) * 2;
  const beyond = { ...p, kind: "hunt", x: 66, distance: 54 };
  const direct = { ...beyond, kind: "scout" };
  const north = { ...p, kind: "scout", y: 63, distance: 48 };
  const keep = [{ ...beyond, distance: 10 }, { ...beyond, quest: "quest" }, { ...beyond, kind: "shop" }];
  assert.deepEqual(fieldRoutes([beyond, direct, ...keep, north], p, cliff), [...keep, north]);
  const blocked = [beyond,direct];
  assert.equal(fieldRoutes(blocked,p,cliff), blocked);
  assert.equal(fieldRoutes(blocked,p,() => undefined), blocked);
});

test("a wall less than a metre away rejects a straight scout but keeps an open exit and interaction", () => {
  const p = { ...pose, x: 80, y: 81.12 };
  const x = worldX(p.objCellId,p.x), y = worldY(p.objCellId,p.y);
  const wall = [[x-60,y+.48],[x+60,y+.48]];
  const into = { ...p, kind:"scout", distance:48, y:p.y+48 };
  const along = { ...p, kind:"scout", distance:48, x:p.x-48 };
  const job = { ...into, quest:"task" };
  const skipped = {};
  assert.deepEqual(fieldRoutes([into,along,job],p,null,[wall],null,skipped),[along,job]);
  assert.deepEqual(skipped,{ walls:1, steep:0 });
  assert.deepEqual(fieldRoutes([into,along],p,null,[wall.toReversed()]),[along]);
  assert.deepEqual(fieldRoutes([into],p,null,[wall]),[into]);
  assert.deepEqual(fieldRoutes([into,along],p,null,[[[x-50,y+.48],[x-3,y+.48]]]),[into,along]);
});

test("scouting near a cliff can shorten a leg without inheriting its forecast, visits or cooldown", () => {
  const p = { ...pose, x: 84, y: 84 }, m = freshMemory(2);
  const x = worldX(p.objCellId,p.x);
  const cliff = u => Math.max(0,u-x-36)*2;
  const long = { ...p, x:132, distance:48, kind:"scout", key:"long", forecast:{ adjustment:4 } };
  const step = shortScout(p,long,m);
  assert.equal(step.distance,24);
  assert.equal(step.x,108);
  assert.equal(step.forecast,undefined);
  assert.notEqual(step.key,long.key);
  const options = [long, ...[.2,-.2,.3,-.3].map(a => ({ ...long, x:p.x+48*Math.cos(a),y:p.y+48*Math.sin(a) }))];
  const skipped = {};
  const narrow = fieldRoutes(options,p,cliff,[],g => shortScout(p,g,m),skipped);
  assert.ok(narrow.length && narrow.every(g => g.shortStep));
  assert.deepEqual(skipped,{ walls:0, steep:5 });
  assert.equal(new Set(narrow.map(g => g.key)).size,narrow.length);
  m.cooldown[step.key] = 50000;
  assert.equal(shortScout(p,long,m),undefined);
  assert.equal(fieldRoutes(options,p,()=>0,[],g=>shortScout(p,g,m)),options);
});

test("field wall observations reuse the street cache and never wait for mesh data", async () => {
  const p = { ...pose,x:70,y:82 }, route = streetRouter();
  let reads=0;
  const wasm = {
    fetch_landblock_objects: async () => {
      reads++;
      return [{ isBuilding:true,x:80,y:88,qx:0,qy:0,qz:0,qw:1,modelId:3,free(){} }];
    },
    fetchBuildingPlacement: async () => ({ free(){},takePartMeshes:()=>[{
      positions:[-5,0,0, 5,0,0, 0,0,3],free(){} }] }),
  };
  assert.deepEqual(route.nearby(wasm,p,100),[]);
  assert.deepEqual(route.nearby(wasm,p,200),[]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(route.nearby(wasm,p,300).length,1);
  route(wasm,p,{ lb:p.objCellId,x:110,y:85,z:4 },400);
  assert.equal(reads,1);
});

test("the street search can go around steep ground with no wall mesh", () => {
  const p = { ...pose, x: 36, y: 84 };
  const target = { lb: pose.objCellId, x: 132, y: 84, z: 0 };
  const ox = worldX(p.objCellId, 0), oy = worldY(p.objCellId, 0);
  const cliff = (x,y) => x >= ox+72 && x < ox+96 && y >= oy+48 && y < oy+120 ? 2*(x-ox-72) : 0;
  const legs = streetPlan([], p, target, cliff);
  assert.ok(legs?.some(l => l.y <= 48 || l.y >= 120));
  assert.deepEqual(streetPlan([], p, target, () => undefined), []);
});

test("a quiet endpoint can finish the five-second check without another lap or a premature rest", () => {
  for (const test of ["clear","contact","movement","damage","supply","assignment","legacy","busy","expired"]) {
    const { c, events, memory: m } = fixture();
    const hp = { current: 18, max: 100 };
    m.withdrawing = true;
    c.stats = { vitals: { 1: hp } };
    c.bot = { host: { snap: { combatMode: 1 }, nearbyRangeM: 60 }, combat: { underAttack: () => false } };
    if (test === "legacy") c.research = undefined;
    const rest = fieldRest(c), next = { kind: "scout" };
    rest.observe(pose,[],true);
    m.elapsed = 2400;
    if (test === "assignment") m.assignment = {};
    if (test === "busy") m.pending = { kind:"shop" };
    if (test === "supply") next.kind = "shop";
    if (["assignment","busy","supply","legacy"].includes(test)) {
      assert.equal(rest.settle(pose,next),false,test);
      continue;
    }
    assert.ok(rest.settle(pose,next));
    assert.equal(rest.option(pose),undefined);
    m.elapsed = 4999;
    if (test === "damage") hp.current--;
    if (test === "expired") m.elapsed += 4000;
    rest.observe(test === "movement" ? { ...pose, x: 10 } : pose,
      test === "contact" ? [{ ...pose, kind:"creature" }] : [],true);
    if (test === "clear") {
      assert.equal(rest.option(pose),undefined);
      assert.ok(rest.settle(pose,next));
      m.elapsed++;
      rest.observe(pose,[],true);
      assert.equal(rest.option(pose).kind,"recover");
      assert.equal(events.at(-1).elapsedMs,2600);
    }
    assert.equal(events.at(-1).type,"rest-probe");
    assert.equal(events.at(-1).ready,test === "clear");
    assert.equal(rest.settle(pose,next),false);
  }
});

test("retreat avoids a recently passed group only among similarly safe paths", () => {
  const { memory: m } = fixture();
  m.elapsed = 100000;
  m.withdrawalOrigin = { pose };
  const a = { ...pose, kind: "scout", x: pose.x + 48, distance: 48 };
  const b = { ...a, x: pose.x - 48 };
  m.seen["1"] = { ...a, x: a.x + 14, kind: "creature", at: 90000 };
  const choice = (live=[]) => retreatOptions([a,b],pose,live,m)[0];
  assert.equal(choice().x,b.x);
  assert.ok(choice().clearance);
  assert.equal(choice([{ ...b,kind:"creature" }]),a);
  m.elapsed += 21000;
  assert.equal(choice(),a);
  m.roaming = { recent: [{ xy:[worldX(a.objCellId,a.x),worldY(a.objCellId,a.y)], at:m.elapsed-10000 }] };
  assert.equal(choice().x,b.x);
  const supply = { ...a, kind: "shop", supplier: true };
  assert.equal(retreatOptions([a,supply,b],pose,[],m)[0],supply);
});

test("clear endpoints permit bounded recovery, cancelled by contact, movement, damage or failed stance", () => {
  for (const outcome of ["contact", "hit", "step", "threat", "failure", "dry", "success", "healthy"]) {
    const { c, events, memory: m } = fixture();
    const hp = { current: 8, max: 90 };
    c.stats = { ...stats, vitals: { 1: hp } };
    const requested = [];
    const host = { snap: { combatMode: 2 }, ChangeCombatMode(mode) { requested.push(mode); } };
    c.bot = { host, combat: { underAttack: () => false } };
    const rest = fieldRest(c);
    c.finish = status => {
      rest.finish(c.goal, status);
      c.goal = null;
    };
    rest.observe(pose, [], true);
    m.elapsed = 6000;
    assert.equal(rest.option(pose), undefined); // scan coverage unknown
    host.nearbyRangeM = 60;
    rest.observe(pose, [], true);
    m.elapsed += 4900;
    assert.equal(rest.option(pose), undefined);
    m.elapsed += 200;
    c.goal = { ...rest.option(pose), start: c.now };
    assert.equal(c.goal.kind, "recover");
    rest.tick(c.goal);
    m.elapsed += 1500;
    rest.tick(c.goal);
    assert.deepEqual(requested, [1]);
    if (outcome === "failure") {
      m.elapsed += 4000;
      rest.tick(c.goal);
    } else {
      host.snap.combatMode = 1;
      if (outcome === "hit") hp.current--;
      if (outcome === "healthy") hp.current = 35;
      if (outcome === "threat") c.bot.combat.underAttack = () => true;
      if (outcome === "success") hp.current += 3;
      if (outcome === "success" || outcome === "dry") m.elapsed += 28500;
      rest.observe(outcome === "step" ? { ...pose, y: 17 } : pose,
        outcome === "contact" ? [{ ...pose, kind: "creature" }] : [], outcome !== "healthy");
    }
    const row = events.at(-1);
    assert.equal(c.goal, null);
    assert.equal(row.type, "rest-result");
    const done = outcome === "success" || outcome === "healthy";
    assert.equal(row.outcome, done ? "success" : ["dry", "failure"].includes(outcome) ? outcome : "superseded");
    if (!done) assert.ok(m.cooldown["recover::field"] > c.now);
    if (outcome === "success") assert.equal(row.change, 3);
  }
});

test("only complete, independently observed posture intervals influence rest choices", () => {
  const { c, memory: m } = fixture();
  const keys = [];
  let word = 0;
  c.bot = { host: { snap: { combatMode: 1 }, s: { handleKeyAction(id, down) { keys.push([id, down]); } } } };
  const study = postureStudy(c, { castArbitrationDiag: () => word });
  const run = (sitting, change) => {
    const goal = { start: c.now };
    study.observe(false, true);
    study.begin(goal);
    study.begin(goal);
    assert.equal(goal.postureTrial.choice, sitting ? "sitting" : "standing");
    if (sitting) word = (0x13 << 16) | 0x30;
    m.elapsed += 600;
    study.observe(goal, true);
    for (let i = 0; i < 49; i++) {
      m.elapsed += 600;
      study.observe(goal, true);
    }
    const row = study.finish(goal, "success", change);
    assert.ok(row.measured);
    assert.equal(row.verifiedMs, sitting ? 29400 : 30000);
    word = 0;
    study.observe(false, false);
  };
  run(false, 2);
  run(true, 5);
  run(false, 2);
  run(true, 6);
  const pair = [[0x10000096, true], [0x10000094, true]];
  assert.deepEqual(keys, [...pair, ...pair]);
  assert.equal(m.restStudy.standing.n, 2);
  assert.ok(m.restStudy.sitting.rate > 5);
  assert.equal(choosePosture(m.restStudy), "standing"); // recheck every fifth trial
  run(false, 2);
  assert.equal(choosePosture(m.restStudy), "sitting");
  m.restStudy.sitting.rate = 2.1;
  assert.equal(choosePosture(m.restStudy), "standing");
});

test("a posture trial yields to another action, never displaces movement, and disables unconfirmed input", () => {
  for (const test of ["preempt", "beforeAck", "contact", "busy", "unknown", "pending", "depleted", "unsupported",
    "other", "blocked", "unconfirmed", "fast", "gap", "retry", "lost"]) {
    const { c, memory: m, events } = fixture();
    const keys = [];
    let word = test === "busy" ? 0x20 : 0;
    m.restStudy = { standing: { n: 1, rate: 2 }, sitting: { n: 0 } };
    c.bot = { host: { snap: { combatMode: 1 }, s: { handleKeyAction(id) {
      if (test === "blocked") throw new Error("not ready");
      keys.push(id);
    } } } };
    const goal = { start: 0 };
    if (test === "pending") m.pending = {};
    if (test === "depleted") goal.initialStamina = 0;
    if (test === "unsupported") delete c.bot.host.s.handleKeyAction;
    const study = postureStudy(c, test === "unknown" ? {} : { castArbitrationDiag: () => word });
    study.observe(false, true);
    study.begin(goal);
    if (["busy", "unknown", "pending", "depleted", "unsupported", "blocked"].includes(test)) {
      assert.deepEqual(keys, [], test);
      continue;
    }
    assert.deepEqual(keys, [0x10000096]);
    if (test !== "unconfirmed" && test !== "beforeAck") word = (0x13 << 16) | 0x30;
    m.elapsed = 1000;
    study.observe(goal, true);
    m.elapsed = test === "gap" ? 30000 : 3000;
    if (test === "other") word = 0x10;
    if (test === "lost") c.bot.host.s = {};
    if (test === "preempt" || test === "beforeAck") study.interrupt(goal);
    else study.observe(goal, test !== "contact");
    const row = study.finish(goal, "success", 2);
    assert.equal(row.measured, false);
    assert.equal(m.restStudy.sitting.n, 0);
    if (test === "retry") {
      m.elapsed += 1800;
      study.observe(false, true);
      study.observe(false, true);
      assert.deepEqual(keys, [0x10000096, 0x10000094, 0x10000094]);
    } else if (test === "other" || test === "lost") assert.deepEqual(keys, [0x10000096]);
    else assert.deepEqual(keys, [0x10000096, 0x10000094]);
    if (test === "unconfirmed") assert.equal(events.at(-1).reason, "unconfirmed");
  }
});

test("a rapid stamina drain clears the group before health collapses, then releases after recovery", () => {
  const { c, memory: m, events } = fixture();
  const stamina = { current: 33, max: 198 };
  c.stats = { vitals: { 1: { current: 138, max: 138 }, 3: stamina } };
  const fatigue = fieldFatigue(c);
  assert.equal(fatigue.observe(pose),false);
  m.elapsed += 6200;
  stamina.current = 21;
  assert.equal(fatigue.observe(pose),true);
  assert.equal(events.at(-1).type,"fatigue");
  c.bot = { combat: { locked: 42 } };
  assert.equal(fatigue.clearing(),false);
  m.elapsed += 9000;
  stamina.current = 29;
  assert.equal(fatigue.observe(pose),true);
  c.bot.combat.locked = 0;
  assert.equal(fatigue.clearing(),true);
  m.elapsed += 9000;
  assert.equal(fatigue.clearing(),false);
  stamina.current = 46;
  assert.equal(fatigue.observe(pose),false);
  assert.equal(events.at(-1).reason,"recovered");
  assert.equal(events.at(-1).change,25);
  assert.equal(m.withdrawing,undefined);
});

test("movement during a stamina retreat keeps new engagements clear only while making progress", () => {
  const { c, memory: m } = fixture();
  c.stats = { vitals: { 1: { current: 88, max: 100 }, 3: { current: 4, max: 100 } } };
  c.bot = { router: { state: "WALK" }, combat: { locked: 0 } };
  const fatigue = fieldFatigue(c);
  assert.ok(fatigue.observe(pose));
  assert.ok(fatigue.clearing());
  c.goal = { kind: "scout", conserve: true };
  for (let i = 1; i <= 6; i++) {
    m.elapsed += 3000;
    fatigue.observe({ ...pose, x: pose.x + i * 12 });
    assert.ok(fatigue.clearing());
  }
  m.elapsed += 4100;
  fatigue.observe({ ...pose, x: pose.x + 72.5 });
  assert.equal(fatigue.clearing(),false);
  c.bot.combat.locked = 9;
  fatigue.observe({ ...pose, x: pose.x + 76 });
  assert.equal(fatigue.clearing(),false);
});

test("stamina clearing needs evidence of depletion and yields to a health withdrawal", () => {
  const { c, memory: m, events } = fixture();
  const stamina = { current: 11, max: 100 };
  c.stats = { vitals: { 1: { current: 88, max: 100 }, 3: stamina } };
  const fatigue = fieldFatigue(c);
  assert.equal(fatigue.observe(pose),false);
  stamina.current = 4;
  m.assignment = {};
  assert.equal(fatigue.observe(pose),false);
  delete m.assignment;
  m.elapsed += 1000;
  assert.equal(fatigue.observe(pose),true);
  m.withdrawing = true;
  assert.equal(fatigue.observe(pose),false);
  assert.equal(events.at(-1).reason,"withdrawal");
});

test("a dry attempt to regain stamina cannot hold the field planner indefinitely", () => {
  const { c, memory: m, events } = fixture();
  c.stats = { vitals: { 1: { current: 88, max: 100 }, 3: { current: 3, max: 100 } } };
  const fatigue = fieldFatigue(c);
  assert.equal(fatigue.observe(pose),true);
  m.elapsed += 90000;
  assert.equal(fatigue.observe(pose),false);
  assert.equal(events.at(-1).reason,"timeout");
  m.elapsed += 59999;
  assert.equal(fatigue.observe(pose),false);
  m.elapsed++;
  assert.equal(fatigue.observe(pose),true);
});

test("autonomous stamina recovery needs a clear endpoint and ends on contact or the first limit", () => {
  for (const test of ["unknown", "legacy", "departure", "task", "pending", "supplies", "regular", "indoors",
    "hurt", "threat", "contact", "hit", "moved", "lost", "target", "dry", "timed"]) {
    const { c, memory: m, events } = fixture();
    const host = { nearbyRangeM: 60, snap: { combatMode: 1 } };
    c.bot = { host, combat: { underAttack: () => false }, kernel: {} };
    const hp = { current: 88, max: 100 }, st = { current: 5, max: 100 };
    c.stats = { vitals: { 1: hp, 3: st } };
    if (test === "unknown") delete st.max;
    if (test === "legacy") delete c.research;
    if (test === "departure") m.roaming = { departing: true };
    if (test === "task") m.assignment = {};
    if (test === "pending") m.pending = {};
    if (test === "supplies") c.bot.kernel.action = "Supplies";
    if (test === "regular") st.current = 6;
    if (test === "hurt") hp.current = 59;
    const p = test === "indoors" ? { ...pose, objCellId: 0xabcd0111 } : pose;
    const rest = fieldRest(c);
    c.finish = status => { rest.finish(c.goal, status); c.goal = null; };
    rest.observe(p, [], false);
    m.elapsed = 4999;
    assert.equal(rest.option(p), undefined);
    m.elapsed++;
    rest.observe(p, [], false);
    const candidate = rest.option(p);
    if (["unknown", "legacy", "departure", "task", "pending", "supplies", "regular", "indoors", "hurt"].includes(test)) {
      assert.equal(candidate, undefined, test);
      continue;
    }
    assert.equal(candidate.key, "recover::stamina");
    c.goal = { ...candidate, start: c.now };
    st.current = 6;
    m.elapsed += 1000;
    rest.observe(pose, [], false);
    assert.equal(c.goal.key, candidate.key);
    if (test === "threat") c.bot.combat.underAttack = () => true;
    if (test === "hit") hp.current--;
    if (test === "lost") delete st.max;
    if (test === "target") st.current = 10;
    if (test === "dry") st.current = 5;
    if (test === "timed" || test === "dry") m.elapsed += 19000;
    rest.observe(test === "moved" ? { ...p, y: 19 } : p, test === "contact" ? [{ ...p, kind: "creature" }] : [], false);
    const expected = ["target", "timed"].includes(test) ? "success" : test === "dry" ? "dry" : "superseded";
    assert.equal(events.at(-1).type, "stamina-rest", test);
    assert.equal(events.at(-1).outcome, expected, test);
    assert.equal(events.at(-1).change, test === "lost" ? undefined : st.current - 5);
    assert.equal(m.cooldown[candidate.key], c.now + 120000);
    assert.equal(m.cooldown["recover::field"], undefined);
  }
});

test("stamina fatigue separates estimates and measures the break before further travel", () => {
  const { c, lab, inputs, memory: m, events } = fixture();
  const st = { current: 0, max: 100 };
  c.stats = inputs.stats = { ...stats, vitals: { ...stats.vitals, 3: st } };
  assert.equal(context(needs(m, c.stats, pack, []), m), "field/tired");
  const pause = { ...pose, key: "recover::stamina", kind: "recover", initialStamina: 0, score: 60, distance: 0 };
  const scout = { ...pose, key: "scout::next", kind: "scout", score: 50, distance: 36 };
  const ranked = lab.rank(inputs, [scout, pause]);
  assert.equal(ranked[0].test.name, "recover/stamina");
  lab.begin(ranked[0], ranked, pose);
  m.elapsed += 15000;
  st.current = 10;
  lab.event("stamina-rest", { change: 10 });
  lab.finish("success", pose);
  st.current = 8;
  lab.rank(inputs, [scout]);
  const e = events.find(e => e.type === "experiment-result");
  assert.equal(e.recoveredStamina, 10);
  assert.equal(e.recoveredHp, undefined);
  assert.equal(e.failures, 0);
  const score = (name, consumed) => learn(newResearch(), { ...trial, name, rate: 200 },
    { ...result, recoveredStamina: 10, outcome: "success", consumed }, "field/short", 30000);
  assert.equal(score("recover/stamina", 0).opportunityXp, 100);
  assert.equal(score("recover/stamina", 1).failures, 1);
  assert.equal(score("recover", 0).failures, 1);
});

test("recovery measures net health in the survival context while retaining opportunity costs", () => {
  const score = (name, recoveredHp) => learn(newResearch(), { ...trial, ctx: "field/hurt", name, rate: 200 },
    { ...result, recoveredHp, outcome: "success" }, "field/hurt", 31000);
  assert.equal(score("recover", 3).failures, 0);
  assert.equal(score("recover", 0).failures, 1);
  assert.equal(score("recover", 3).opportunityXp, 100);
  assert.ok(score("recover", 3).reward > score("recover", 0).reward);
  assert.equal(score("scout", 3).reward, score("scout", 0).reward);
});

test("retreat avoids new hunts and crowded paths while retaining close handoffs and healers", () => {
  const start = { ...pose, x: 80 };
  const danger = { ...start, x: 92, kind: "creature" };
  const beside = { ...start, kind: "give", quest: "reward", distance: 3 };
  const healer = { ...start, kind: "shop", name: "Healer", distance: 160 };
  const east = { ...start, x: 128, kind: "scout", distance: 48 };
  const west = { ...east, x: 32 };
  const options = [{ ...danger, kind: "hunt", distance: 2 }, { ...east, kind: "retrace" },
    { ...healer, distance: 181 }, east, west, healer, beside];
  assert.deepEqual(retreatOptions(options, start, [danger]), [beside, healer, west, east]);
  const rest = { ...start, kind: "recover", distance: 0 };
  assert.deepEqual(retreatOptions([...options, rest], start, []), [beside, healer, rest, east, west]);
  assert.deepEqual(retreatOptions([{ ...rest, test: { parked: true } }, west], start, []), [west]);
  assert.deepEqual(retreatOptions(options, start, []), [beside, healer, east, west]);
  assert.equal(fieldRange(24, pose, null, null, true), 4);
  assert.equal(fieldRange(2, pose, null, null, true), 2);
});

test("lock recurrence needs one spawn, one short period, no movement and no combat progress", () => {
  const target = { ...pose, x: 16, guid: 7 };
  for (const test of ["same", "different", "late", "moved", "damage", "hit", "attacked", "close", "quest"]) {
    const goal = { ...pose, kind: "hunt", guid: 6, quest: test === "quest" };
    assert.equal(repeatedPull(goal, pose, target, 0, 70, 1, false), undefined);
    assert.equal(repeatedPull(goal, pose, target, 2200, 70, 1, false), undefined);
    const result = repeatedPull(goal, test === "moved" ? { ...pose, y: pose.y + 7 } : pose, {
      ...target, guid: test === "different" ? 8 : 7, x: test === "close" ? 10 : 16,
    }, test === "late" ? 13000 : 5300, test === "hit" ? 68 : 70, test === "damage" ? .9 : 1, test === "attacked");
    assert.equal(!!result, test === "same", test);
    if (result) {
      assert.equal(result.selected, false);
      assert.equal(result.elapsedMs, 5300);
      assert.equal(goal.pull, undefined);
      assert.equal(goal.closeApproach, true);
      assert.equal(repeatedPull(goal, pose, target, 8200, 70, 1, false), undefined);
    }
  }
});

test("field acquisition respects tighter VT limits, destination distance, departure and walls", () => {
  const target = { ...pose,kind:"hunt" };
  assert.equal(fieldRange(24,pose,null),12);
  assert.equal(fieldRange(24,pose,{...target,x:40}),5);
  assert.equal(fieldRange(24,pose,target),12);
  assert.equal(fieldRange(24,pose,target,{departing:true}),4);
  assert.equal(fieldRange(24,pose,{...target,kind:"revisit"}),5);
  assert.equal(fieldRange(2,pose,target),2);
  assert.equal(fieldRange(24,{...pose,objCellId:0xabcd0101},target),3.5);
});

test("field recall requires a continuous stationary track, four independent failures and a quiet area", () => {
  const m = freshMemory(1);
  m.quests.earlyExit = true;
  for (let i = 0; i <= 60; i++) {
    m.elapsed = 5000 * i;
    observeRoaming(m, pose, true, () => {});
  }
  const hp = { current: 70, max: 100 };
  const stuck = (patch = {}) => fieldStranded({ ...m, ...patch }, pose, [], hp);
  for (let i=0; i<3; i++) m.places["hunt:"+i] = { at:270000, outcome:"blocked" };
  assert.equal(stuck(), false);
  m.places["scout:1"] = { at:240000, outcome:"timeout" };
  assert.ok(stuck());
  for (const patch of [{ progress:3000 }, { recallAfter:300001 }, { assignment:{} }, { pending:{} },
      { recoveringSince:0 }, { withdrawing:true }, { quests:{} }]) assert.equal(stuck(patch), false);
  assert.equal(fieldStranded(m, pose, [{ ...pose, kind:"creature" }], hp), false);
  assert.equal(fieldStranded(m, pose, [], { current:1, max:70 }), false);
  assert.equal(fieldStranded(m, { ...pose, x:pose.x+2 }, [], hp), false);
  const recent = m.roaming.recent;
  assert.equal(stuck({ roaming:{ recent:recent.slice(-30) } }), false);
  assert.equal(stuck({ roaming:{ recent:recent.filter(p=>p.at!==180000) } }), false);
  recent.at(-20).xy[0] += 2;
  assert.equal(stuck(), false);
});

test("XP cannot mask an outdoor loop, a forward journey does not trigger it", () => {
  for (const loop of [false,true]) {
    const m=freshMemory(1), events=[];
    const emit=(type,e)=>events.push({type,...e});
    for (let i=0;i<30;i++) {
      m.elapsed=m.progress=5000*i;
      observeRoaming(m,{...pose,x:loop ? 10*(i%5) : i*9},true,emit);
    }
    assert.equal(!!m.roaming.departing,loop);
    if (!loop) continue;
    const back={...pose,kind:"revisit",score:200};
    const near={...pose,kind:"scout",score:30};
    const forward={...near,x:90};
    assert.equal(roamOptions([back,near,forward],m)[0],forward);
    const urgent = {...pose,kind:"shop",priority:135};
    assert.equal(roamOptions([urgent,back,near,forward],m)[0],urgent);
    m.elapsed+=20000;
    observeRoaming(m,{...pose,x:170},true,emit);
    assert.equal(events.at(-1).outcome,"separated");
    const far={...forward,x:200};
    assert.deepEqual(roamOptions([back,far],m),[far]);
    m.elapsed+=160000;
    assert.deepEqual(roamOptions([back,far],m),[back,far]);
    observeRoaming(m,{...pose,objCellId:0xabcd0101},true,emit);
    assert.equal(m.roaming,undefined);
  }
});

test("departure can avoid an earlier loop while respecting close targets, other objectives and age", () => {
  const m = freshMemory(2);
  const old = { ...pose, x: 150, y: 60 }, now = { ...old, x: 102 };
  observeRoaming(m, old, true, () => {});
  const s = m.roaming;
  const earlier = s.recent[0];
  m.elapsed = 300000;
  observeRoaming(m, now, true, () => {});
  s.path = [s.path.at(-1)];
  s.departing = true;
  s.center = [...s.path[0].xy];
  const east = { ...old, score: 90, kind: "scout", distance: 48 };
  const north = { ...east, x: 102, y: 108, score: 85 };
  const selected = roamOptions([east, north], m, now)[0];
  assert.equal(selected.y, 108);
  assert.equal(selected.avoidedPath, true);
  assert.equal(east.avoidedPath, undefined);
  s.departing = false;
  s.avoidUntil = 800000;
  s.center[0] -= 135;
  const hunt = { ...east, kind: "hunt", guid: 9 };
  assert.equal(roamOptions([hunt, north], m, now)[0].avoidedPath, true);
  const nearby = { ...hunt, x: 110, distance: 8 };
  const shop = { ...east, kind: "shop", priority: 100 };
  for (const keep of [nearby, shop, { ...hunt, quest: "task" }])
    assert.equal(roamOptions([keep, north], m, now)[0], keep);
  assert.equal(roamOptions([hunt, { ...north, score: 60 }], m, now)[0], hunt);
  assert.ok(s.recent.includes(earlier));
  m.elapsed = 600001;
  observeRoaming(m, now, true, () => {});
  assert.ok(!s.recent.includes(earlier));
  assert.equal(roamOptions([hunt, north], m, now)[0], hunt);
});

test("the way to a remembered spawn beyond a cleared loop also matters", () => {
  const m = freshMemory(1), noop = () => {};
  for (let i=0; i<30; i++) {
    m.elapsed = i*5000;
    observeRoaming(m, pose, true, noop);
  }
  const past = { ...pose, x: pose.x + 150 };
  m.elapsed += 20000;
  observeRoaming(m, past, true, noop);
  const old = { ...pose, kind: "revisit", x: pose.x - 160, distance: 310 };
  const forward = { ...past, kind: "scout", x: past.x + 48, distance: 48 };
  const next = (g=old) => roamOptions([g, forward], m, past)[0];
  assert.equal(next().diverted, "recent-loop");
  m.elapsed += 170000;
  assert.equal(next().diverted, "recent-loop");
  for (const change of [{ kind:"shop" }, { quest:"task" }, { investigation:{} }, { guid:7 },
      { x:past.x, y:past.y+310 }, { kind:"retrace", trail:[pose,past] }]) {
    const g = { ...old, ...change };
    assert.equal(next(g), g);
  }
  assert.equal(roamOptions([old], m, past)[0], old);
  assert.equal(forward.diverted, undefined);
  m.elapsed += 131000;
  assert.equal(next(), old);
});

test("keep a local scout when a speculative hunt would outlast an ordinary leg", () => {
  const m = freshMemory(1);
  observeRoaming(m, pose, true, () => {});
  const far = { ...pose, kind:"hunt", x:pose.x+235, distance:235, score:-12 };
  const local = { ...pose, kind:"scout", x:pose.x+48, distance:48, score:-480 };
  assert.equal(roamOptions([far,local], m, pose)[0].diverted, "long-hunt");
  for (const change of [{ distance:190 }, { guid:1 }, { kind:"revisit" }, { quest:"task" }]) {
    const g = { ...far, ...change };
    assert.equal(roamOptions([g,local], m, pose)[0], g);
  }
  assert.equal(roamOptions([far], m, pose)[0], far);
});

test("a blocked scouting heading generalizes across tiles only near a recent failed detour", () => {
  const east = { ...pose, x: 54, kind: "scout", attempts: 3 };
  const northeast = { ...east, x: 40, y: 46 }, north = { ...east, x: 6, y: 60 };
  const west = { ...east, x: -42 };
  const options = [northeast, east, north, west];
  const m = { elapsed: 0, roaming: {} };
  for (const g of [{ ...east, attempts: 0 }, { ...east, quest: true },
    { ...east, kind: "hunt" }, { ...east, x: 9 }, { ...east, objCellId: 0xabcd0101 }])
    blockedScout(m, pose, g, "blocked");
  blockedScout(m, pose, east, "superseded");
  assert.equal(m.roaming.barriers, undefined);
  blockedScout(m, pose, east, "blocked");
  assert.equal(turnScout(options, m, pose)[0], north);
  assert.equal(turnScout([west, east], m, pose)[0], west);
  const urgent = { ...east, kind: "shop" };
  assert.equal(turnScout([urgent, ...options], m, pose)[0], urgent);
  assert.equal(turnScout(options, m, { ...pose, y: 44 }), options);
  blockedScout(m, pose, north, "timeout");
  assert.equal(turnScout(options, m, pose)[0], west);
  assert.equal(turnScout([northeast, east], m, pose)[0], northeast);
  m.elapsed = 75000;
  assert.equal(turnScout(options, m, pose), options);
  assert.equal(options[0], northeast);
});

test("a stalled withdrawal can turn away from the same cell edge without losing clearance", () => {
  const start = { ...pose, x: 96.03, y: 40 };
  const along = { ...start, y: 71 }, east = { ...start, x: 112, y: 85, kind: "scout", attempts: 3, retreat: true };
  const southeast = { ...east, y: 26 }, west = { ...east, x: 50, y: 71 };
  const m = { elapsed: 0, roaming: {} };
  blockedScout(m, start, east, "blocked");
  const options = [southeast, west];
  assert.equal(turnScout(options, m, along)[0], west);
  const [step] = retreatOptions(options, along, [], m);
  assert.equal(step.x, west.x);
  assert.equal(step.turned, true);
  assert.equal(west.turned, undefined);
  assert.equal(retreatOptions(options, along, [{ ...west, kind: "creature" }], m)[0], southeast);
  const healer = { kind: "shop", name: "Healer", distance: 40 };
  assert.equal(retreatOptions([healer, ...options], along, [], m)[0], healer);
  assert.equal(turnScout(options, m, { ...along, y: 90 }), options);
});

test("a relog censors a pending comparison without rolling forward its reward", () => {
  const { memory,c,events }=fixture();
  memory.research.pair={id:4,second:"hunt/17"};
  laboratory(c);
  assert.equal(memory.research.pair,undefined);
  assert.equal(events.at(-1).type,"comparison-censored");
});
