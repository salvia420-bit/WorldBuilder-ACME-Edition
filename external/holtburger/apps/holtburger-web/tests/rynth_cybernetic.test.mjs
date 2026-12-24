import test from "node:test";
import assert from "node:assert/strict";
import { freshMemory, observe, progress, record, stage, utility } from "../rynth/cybernetic/memory.js";
import { advancement, goals, route, sidestep, indoorSidestep, distance, shoppingDelay } from "../rynth/cybernetic/planner.js";
import { confirmed, transactions } from "../rynth/cybernetic/actions.js";
import { installController } from "../rynth/cybernetic/controller.js";
import { drive } from "../rynth/cybernetic/drive.js";
import { provision } from "../rynth/cybernetic/provision.js";
import { supplySearch, supplyReturn, buyerReturn, prepareSupply, localAlternative } from "../rynth/cybernetic/resupply.js";
import { fieldFatigue } from "../rynth/cybernetic/recovery.js";
import { createSupplies } from "../rynth/vt/support/supplies.js";
import { trace, replayTrail } from "../rynth/cybernetic/trail.js";
import { productiveAreas, replayGrounds, visit } from "../rynth/cybernetic/grounds.js";
import { RynthLootLoop } from "../rynth/loot_loop.js";
import { createGrindBot } from "../rynth/bot.js";
import { RynthWebHost } from "../rynth/webhost.js";
import { progressHistory, trialEvidence, formatTrials } from "../rynth/cybernetic/evidence.mjs";
import { browserOptions, openViewer } from "../rynth/cybernetic/watch.mjs";
import { assignment, newExperience, observer, prioritize } from "../rynth/cybernetic/learning.js";
import { evaluate, switchbacks } from "../rynth/cybernetic/evaluate.mjs";
import { appraisal, headOrder, loreOrder, meets, outfit, upgrade } from "../rynth/cybernetic/outfit.js";
import { fieldGoals } from "../rynth/cybernetic/fieldwork.js";
import { nestGoals, noteNest } from "../rynth/cybernetic/nest.js";
import { learnYield, replayYields, yieldBonus } from "../rynth/cybernetic/yields.js";
import { expedition, missionGoals, staffTrip } from "../rynth/cybernetic/expedition.js";

const pose = { objCellId: 0x860201ad, x: 12.32, y: -28.48, z: 0 };
const stats = { level: 1, totalXp: 0, skills: {}, attributes: {}, vitals: { 1: { current: 30, max: 30 } } };

test("a nest trip needs real equipment, task acceptance and bounded progress", () => {
  const memory = freshMemory(3), guard = { ...pose, objCellId: 0xaab3000c, wcid: 33805, name: "Royal Guard" };
  const outside = [{ ...guard, objCellId: 0xacb50027, wcid: 33804, name: "Small Fledgling Mukkir" }];
  const plan = { guard, outside, spawns: outside };
  const c = { memory, townTasks: { nest: plan }, emit() {}, stats: { level: 19 }, now: 1 };
  memory.quests.earlyExit = true;
  noteNest(c, guard, []);
  assert.equal(memory.nest, undefined);
  memory.charm = { active: true };
  memory.metrics.upgrades = 3;
  noteNest(c, guard, []);
  assert.equal(nestGoals(plan, memory, guard, [])[0].quest, "mukkirStart");
  assert.equal(confirmed({ kind: "talk", quest: "mukkirStart", answered: true }, {}), false);
  memory.quests.mukkirStart = true;
  noteNest(c, guard, []);
  const leg = nestGoals(plan, memory, guard, [])[0];
  assert.equal(leg.kind, "scout");
  assert.ok(distance(leg, outside[0]) < distance(guard, outside[0]));
  noteNest(c, outside[0], [], 7);
  assert.equal(memory.nest.kills, 0);
  noteNest(c, outside[0], [], 33804);
  assert.equal(memory.nest.kills, 1);
  memory.nest.count = 15;
  noteNest(c, guard, []);
  assert.equal(nestGoals(plan, memory, guard, [])[0].quest, "mukkirReward");
  c.now += 151000;
  noteNest(c, guard, []);
  assert.deepEqual(nestGoals(plan, memory, guard, []), []);
});

test("a failed headgear change restores only the previously equipped hat, including across a resume", () => {
  const memory = freshMemory(9);
  const items = [{ wcid: 119, guid: 1, validLocations: 1, equipMask: 1 },
    { wcid: 128, guid: 2, validLocations: 1, equipMask: 0 }];
  const host = { snap: {}, tryClaimItemAction: () => true, releaseItemAction() {},
    UnwieldItem: id => id === 1, SetWielded: id => id === 1 };
  const c = { memory, bot: { host }, now: 123, emit() {} };
  const remove = { kind: "removeHead", key: "headChange", item: 1, wcid: 119,
    next: { kind: "equip", mask: 1, item: 2, wcid: 128, upgrade: true } };
  const tx = transactions(c);
  assert.ok(tx.issue(remove));
  tx.reconcile(pose, items);
  assert.equal(memory.headChange, undefined);
  items[0].equipMask = 0;
  tx.reconcile(pose, items);
  const resumed = structuredClone(memory);
  const next = headOrder(items, resumed);
  assert.equal(next.item, 2);
  const after = transactions({ ...c, memory: resumed });
  assert.equal(after.issue(next), false);
  after.reconcile(pose, items);
  const restore = headOrder(items, resumed);
  assert.equal(restore.item, 1);
  assert.ok(after.issue(restore));
  items[0].equipMask = 1;
  after.reconcile(pose, items);
  assert.equal(resumed.headChange, undefined);
  assert.equal(resumed.metrics.upgrades, undefined);
  assert.ok(resumed.cooldown.headChange > c.now);
});

test("an appraised shield cap frees XP for previously neglected Soldier attributes", () => {
  const m = freshMemory(1);
  m.quests.earlyExit = true;
  const s = { unspentXp: 500, attributes: { 2: { ranks: 0, nextCost: 110 }, 3: { ranks: 0, nextCost: 110 } },
    skills: { 44: { training: 3, current: 190, nextCost: 8000, ranks: 80 },
      48: { training: 3, current: 180, nextCost: 20, ranks: 40 },
      52: { training: 3, current: 112, nextCost: 8, ranks: 0 } } };
  assert.equal(advancement(s, m).id, 48);
  assert.equal(advancement(s, m, { shieldAL: 91 }).id, 52);
  s.skills[52].current = 190;
  assert.equal(advancement(s, m, { shieldAL: 91 }).id, 2);
  s.attributes[2].nextCost = 900;
  assert.equal(advancement(s, m, { shieldAL: 91 }).id, 3);
  assert.equal(advancement(s, m, { shieldAL: 210 }).id, 48);
  s.skills[48].training = 2;
  assert.equal(advancement(s, m, { shieldAL: 91 }).id, 48);
});

test("two failed shopping trips allow a longer return to a productive patch, never a permanent ban", () => {
  const memory = freshMemory(1);
  const here = { ...pose, objCellId: 0xa9b40019 };
  memory.quests.earlyExit = true;
  memory.elapsed = 120000;
  memory.progress = 115000;
  memory.grounds = { area: { ...here, objCellId: 0xaab40019, x: here.x + 80,
    last: 40000, previous: 20000, visited: 45000 } };
  const context = { memory, pose: here, live: [], items: [{ wcid: 273, stackSize: 1000 }],
    room: { main: { free: 5 }, freeItemSlots: 10 }, adaptive: true, limitTravel: true, stats,
    atlas: [{ ...here, x: 65, kind: "vendor", name: "Healer", wcid: 715 }] };
  assert.equal(goals(context)[0].kind, "shop");
  record(memory, "shop:1", "blocked", 25000);
  record(memory, "shop:2", "timeout", 50000);
  assert.ok(shoppingDelay(memory));
  assert.ok(goals(context).some(g => g.kind === "revisit" && g.extended));
  assert.ok(!goals(context).some(g => g.kind === "shop"));
  context.live.push({ ...here, guid: 91, wcid: 713, kind: "vendor", name: "Healer" });
  assert.equal(goals(context)[0].kind, "shop");
  memory.elapsed += 1000;
  record(memory, "shop:3", "success", 1000);
  assert.ok(!shoppingDelay(memory));
  memory.elapsed += 300000;
  assert.ok(!shoppingDelay(memory));
});

test("the trinket requires both a real lore rank budget and a confirmed active enchantment", () => {
  const memory = freshMemory(12);
  memory.quests = { earlyExit: true, pathLoot: true };
  const token = { guid: 9, wcid: 41513, name: "Pathwarden Trinket", validLocations: 0x4000000, equipMask: 0x4000000 };
  let spells = [];
  const skill = { training: 2, current: 13, ranks: 5, nextCost: 178 };
  const host = { snap: {}, UnwieldItem() {}, TryGetObjectIntProperty: (_, key) => ({ 109: 15, 107: 6000 })[key],
    TryGetObjectAppraisal: guid => ({ guid, identifySuccess: true, spellBook: [5154] }),
    TryGetSelfEnchantments: () => spells, TryGetPackRoomCached: () => ({ main: { free: 1 } }) };
  const c = { bot: { host }, memory, now: 1, stats: { level: 19, skills: { 14: skill }, unspentXp: 177 },
    outfit: "auto", emit() {} };
  const gear = outfit(c);
  gear.survey([token]);
  assert.equal(memory.charm.active, false);
  assert.equal(loreOrder(c.stats, memory), undefined);
  c.stats.unspentXp++;
  assert.equal(loreOrder(c.stats, memory).cost, 178);
  skill.current = 15;
  c.now += 2000;
  gear.survey([token]);
  assert.equal(loreOrder(c.stats, memory), undefined);
  assert.equal(gear.order([token]), undefined);
  c.now += 3000;
  assert.equal(gear.order([token]).kind, "unwear");
  spells = [{ spellId: 5154 }];
  gear.survey([token]);
  assert.equal(memory.charm.active, true);
  assert.equal(gear.order([token]), undefined);
});

test("same-tick yield replay uses direct observations once and never borrows a later reward", () => {
  const entries = [
    ["xp", 10, { gain: 1000 }], ["hunt-result", 10, { matched: true, wcid: 7 }],
    ["xp", 12, { gain: 1040 }], ["combat-yield", 12, { gain: 1040, wcid: 7 }],
    ["hunt-result", 12, { matched: true, wcid: 7 }], ["hunt-result", 18, { matched: true, wcid: 193 }],
    ["xp", 19, { gain: 12500 }], ["session", 19, {}], ["hunt-result", 19, { matched: true, wcid: 7 }],
    ["xp", 22, { gain: 30 }], ["hunt-result", 22, { matched: true, wcid: 7 }],
    ["hunt-result", 22, { matched: true, wcid: 193 }],
  ];
  const rows = replayYields(entries.map(([type, at, d]) => ({ type, data: JSON.stringify({ at, ...d }) })));
  assert.deepEqual(rows, { 7: { n: 2, sum: 2040 } });
  assert.equal(yieldBonus(rows, 7), 0);
  learnYield(rows, 7, 1040);
  assert.ok(yieldBonus(rows, 7) > 0);
  for (let i = 0; i < 10; i++) learnYield(rows, 25578, 30);
  assert.ok(yieldBonus(rows, 25578) < 0);
});

test("Holtburg appraisals select non-overlapping coverage and respect the actual shield cap", () => {
  const memory = freshMemory(1);
  const pieces = [[414, 512, 172], [25650, 1024, 149], [416, 2048, 162], [96, 3584, 163],
    [121, 32, 202], [2605, 16384, 142], [93, 2097152, 20], [44, 2097152, 91]].map(
    ([wcid, validLocations, armor]) => ({ guid: wcid, wcid, validLocations, armor, itemType: wcid === 121 ? 4 : 2,
      name: String(wcid), equipMask: wcid === 93 ? validLocations : 0, requirements: [], spells: 0 }));
  const known = new Map(pieces.map(i => [i.guid, { ...i }]));
  const skills = { 48: { training: 3, current: 242 } };
  const next = () => upgrade(pieces, known, { skills }, memory, { main: { free: 2 } });
  for (const expected of [121, 96, 2605]) {
    const order = next();
    assert.equal(order.wcid, expected);
    pieces.find(i => i.wcid === expected).equipMask = order.mask;
  }
  assert.deepEqual([next().wcid, next().before, next().value], [44, 20, 91]);
  skills[48] = { training: 2, current: 40 };
  assert.equal(next(), undefined);
  skills[48].current = 180;
  known.get(44).name = "A different item";
  assert.equal(next(), undefined);
});

test("a higher roll must fit the trained skill, requirement, speed and available pack space", () => {
  const memory = freshMemory(3);
  const sheet = { skills: { 44: { training: 3, current: 194, base: 189 } }, level: 19 };
  const hand = 0x100000;
  const pieces = [[12739, 44, 10, .5, 25], [4190, 44, 12, .48, 20], [7772, 44, 19, .75, 55],
    [328, 45, 14, .47, 20]].map(([wcid, skill, damage, variance, delay]) => ({
      guid: wcid, wcid, skill, damage, variance, delay, offense: 1, requirements: [], spells: 0,
      validLocations: hand, itemType: 1, equipMask: wcid === 12739 ? hand : 0 }));
  const known = new Map(pieces.map(i => [i.guid, { ...i }]));
  const next = free => upgrade(pieces, known, sheet, memory, { main: { free } });
  assert.equal(next(0), undefined);
  assert.equal(next(1).wcid, 4190);
  assert.equal(next(1).before, 7.5);
  known.get(4190).requirements = [[2, 44, 190]];
  assert.equal(next(1), undefined);
  assert.ok(meets([[1, 44, 190], [7, 0, 19]], sheet));
  assert.ok(!meets([[7, 0, 20]], sheet));
  assert.ok(!meets([[99, 0, 0]], sheet));
  assert.equal(appraisal({ TryGetObjectAppraisal: () => ({ identifySuccess: false, guid: 4190 }) }, pieces[1]), undefined);
});

test("the observed shortcut level overrides a lower guide estimate and keeps the owner out of the gate", () => {
  const memory = freshMemory(3);
  memory.lastXp = 211999;
  const plan = { id: "burrow", name: "Tusker Burrow", hub: 0x8a02, destination: 123, portal: 42177, run: 1, tier: 12 };
  const hub = { ...pose, objCellId: 0x8a020118 };
  const portal = { ...hub, guid: 500, name: plan.name, kind: "portal", wcid: 42177 };
  const host = { RequestId() {}, TryGetObjectIntProperty: (_, id) => id === 86 ? 15 : null, RecallToLifestone() {} };
  const c = { memory, emit() {}, now: 11, bot: { host }, stats: { ...stats, level: 13 } };
  const trip = expedition(c, plan);
  trip.observe(hub, [], [portal]);
  assert.equal(memory.trip.phase, "leave");
  assert.equal(trip.order(hub, []).kind, "recall");
  assert.equal(trip.goals(hub, [], [portal], []), undefined);
});

test("Pathwarden work requires the exact token and chest and checks the key and trinket individually", () => {
  const memory = freshMemory(3);
  memory.quests.earlyExit = true;
  const here = { ...pose, objCellId: 0xa9b40019 };
  const room = { main: { free: 1 }, freeItemSlots: 2 };
  const work = { greeter: { ...here, wcid: 33596, name: "Pathwarden Thorolf" },
    chest: 33609, chestName: "Aluvian Pathwarden Chest" };
  const token = { guid: 3, wcid: 33613, name: "Pathwarden Token" };
  const key = { guid: 4, wcid: 33608, name: "Pathwarden Supply Key" };
  const chest = { ...here, wcid: 33609, name: work.chestName, kind: "other" };
  const start = items => fieldGoals(work, here, items, [chest], memory, room, stats)[0];
  assert.equal(start([{ ...token, wcid: 1 }]), undefined);
  const order = start([token]);
  assert.equal(order.kind, "exchange");
  assert.equal(confirmed(order, { items: [token, key] }), false);
  assert.equal(confirmed(order, { items: [key] }), true);
  assert.equal(start([key]).item, 4);
  memory.quests.pathUnlocked = true;
  assert.equal(start([]).item, undefined);
  const retrieve = { kind: "retrieve", item: 5 };
  const charm = { guid: 5, wcid: 41513, name: "Pathwarden Trinket" };
  assert.equal(confirmed(retrieve, { items: [{ ...charm, wcid: 6 }] }), false);
  assert.equal(confirmed(retrieve, { items: [charm] }), true);
});

test("the den route checks the real chest, trophy and hand-in independently of combat XP", () => {
  const memory = freshMemory(3);
  memory.lastXp = 230000;
  memory.quests.earlyExit = true;
  const outside = { ...pose, objCellId: 0x33d90039 };
  const inside = { ...pose, objCellId: 0x02dd010c };
  const relic = { wcid: 28763, name: "Lorca Sammel's Necklace" };
  const plan = { id: "necklace", run: 4, destination: 0x02dd, gate: { ...outside, wcid: 28793, name: "Penguin Den" },
    chest: { wcid: 28813, name: "Chest" }, relic, owner: { ...outside, wcid: 28704, name: "Lorca Sammel" } };
  const host = { TryGetPackRoomCached: () => ({ main: { free: 1 } }), RecallToLifestone() {} };
  const c = { memory, emit() {}, now: 1, bot: { host }, stats: { ...stats, level: 13 } };
  const trip = expedition(c, plan);
  trip.observe(outside, [{ wcid: 1 }], []);
  assert.equal(trip.goals(outside, [], [])[0].destination, 0x02dd);
  trip.observe(inside, [], []);
  const chest = { ...plan.chest, ...inside, guid: 9 };
  assert.equal(trip.goals(inside, [], [{ ...chest, wcid: 7 }]), undefined);
  assert.equal(trip.goals(inside, [], [chest])[0].kind, "treasure");
  const items = [{ ...relic, guid: 44 }];
  const take = { kind: "retrieve", quest: "denLoot", item: 44 };
  assert.equal(confirmed(take, { items }), true);
  assert.equal(confirmed(take, { items: [{ ...items[0], wcid: 7 }] }), false);
  trip.observe(inside, items, []);
  assert.equal(trip.order(inside, items).kind, "recall");
  trip.observe(outside, items, []);
  const give = { ...trip.goals(outside, items, [])[0], before: 230000, rewarded: true };
  assert.equal(give.wcid, 28704);
  assert.equal(confirmed(give, { stats: { totalXp: 231040 }, items: [] }), false);
  assert.equal(confirmed(give, { stats: { totalXp: 260000 }, items }), false);
  assert.equal(confirmed(give, { stats: { totalXp: 260000 }, items: [] }), true);
});

test("a Hub trip requires the exact gem, a matching arrival, and an actual dungeon pose", () => {
  const memory = freshMemory(1);
  memory.quests.earlyExit = true;
  memory.lastXp = 900000;
  const plan = { id: "helm", hub: 0x8a02, destination: 0x1cc, tier: 15, run: 2, warden: 42143, name: "Halls of Helm", portal: 42171 };
  const start = { ...pose, objCellId: 0xa9b40010 };
  const hub = { ...pose, objCellId: 0x8a0201d4 };
  const dungeon = { ...pose, objCellId: 0x01cc0105 };
  const gem = { wcid: 49563, guid: 81, name: "Facility Hub Portal Gem" };
  const c = { memory, emit() {}, bot: { host: { RecallToLifestone() {} } }, stats: { ...stats, level: 14 }, now: 100 };
  const trip = expedition(c, plan);
  assert.equal(trip.order(start, [gem], true), undefined);
  c.stats.level = 19;
  assert.equal(trip.order(start, [{ ...gem, wcid: 1 }], true), undefined);
  const order = trip.order(start, [gem], true);
  trip.sent(order);
  order.destination = hub.objCellId;
  assert.equal(confirmed(order, { pose: start }), false);
  assert.equal(confirmed(order, { pose: hub }), true);
  trip.observe(hub, [gem]);
  assert.equal(memory.trip.phase, "hub");
  const atlas = [{ ...hub, name: "Warden", wcid: 42143 }, { ...hub, kind: "portal", name: "Halls of Helm", wcid: 42171 }];
  assert.deepEqual(trip.goals(hub, [gem], [], atlas).map(g => g.kind), ["talk", "portal"]);
  assert.equal(missionGoals(plan, memory.trip, start, [], [], atlas, memory), undefined);
  trip.observe(dungeon, [gem]);
  assert.equal(memory.trip.phase, "hunt");
  c.now += 120001;
  trip.observe(dungeon, [gem]);
  assert.equal(trip.order(dungeon, [gem], true).kind, "recall");
  trip.died();
  assert.equal(memory.trip.phase, "done");
  assert.equal(expedition(c, plan).order(start, [gem], true), undefined);
});

function banditTrip(){
  const start={...pose,objCellId:0xa9b40019},hub={...pose,objCellId:0x8a0201a7};
  const landing={objCellId:0x9eb60029,x:132,y:12,z:112.005};
  const camp={...landing,wcid:1484,x:157,y:68,z:100};
  const staff={id:"staff",tier:35,name:"Banderling Camp",camp,landing,hub:0x8a02,destination:0x9eb6,
    warden:42124,portal:42149,proof:{wcid:1481,name:"Quarter Staff of Fire"},target:1484,listedXp:1650000};
  const m=freshMemory(222),events=[];
  m.quests.earlyExit=true;
  Object.assign(m,{returnPoint:start,meleeBuild:true,armor:{bare:0},yields:{1484:{n:1},22809:{n:3}},lastXp:50000});
  const items=[{wcid:49563,guid:82,name:"Facility Hub Portal Gem"}];
  const live=[{...hub,wcid:42124,kind:"other",guid:911,name:"Warden"},
    {...hub,wcid:42149,kind:"portal",guid:942,name:staff.name}];
  const host={snap:{combatMode:1},nearbyRangeM:60,UseObject:()=>true,GiveObject:()=>true,RecallToLifestone:()=>true,
    RequestId(){},TryGetObjectIntProperty:(id,k)=>id===942 && k===86?35:undefined,
    TryGetObjectName:()=>staff.proof.name,TryGetObjectWcid:g=>g===442?1481:1,tryClaimItemAction:()=>true,releaseItemAction(){}};
  const stock={quest:"free",active:4,elixirs:3};
  const c={memory:m,stats:{level:35,totalXp:50000,vitals:{1:{current:160,max:160},3:{current:212,max:235}}},
    bot:{host,combat:{underAttack:()=>false},loot:{}},now:1234567,
    emit:(k,e)=>events.push([k,e]),finish(){},research:{staff},health:{deficit:1,pressure:.2},
    routeStock:()=>stock,pack:()=>({kitUses:165,free:8,mainFree:4,burdenPercent:87})};
  const group=[1484,22809,22809,22809].map((wcid,i)=>({...camp,kind:"creature",name:"Banderling Bandit",guid:71+i,wcid}));
  return {c,m,stock,host,start,staff,landing,hub,items,live,events,group};
}

test("the single Warden hunt requires a clear departure, personal wins and an admissible landing",()=>{
  const {c,m,stock,start,items,landing,hub,live}=banditTrip();
  const route=()=>staffTrip(c,start,items,[]);
  c.stats.level=34;
  assert.equal(route(),undefined);
  c.stats.level=35;
  m.yields[22809].n=2;
  assert.equal(route(),undefined);
  m.yields[22809].n=3;
  stock.active=3;
  assert.equal(route(),undefined);
  stock.active=4;
  m.armor.bare=2048;
  assert.equal(route(),undefined);
  m.armor.bare=0;
  assert.equal(staffTrip(c,start,items,[{...start,kind:"creature"}]),undefined);
  const trip=expedition(c,route());
  assert.equal(trip.order(start,items,true,[]).kind,"travel");
  trip.observe(hub,items,live);
  assert.deepEqual(trip.goals(hub,items,live,[]).map(p=>p.kind),["talk"]);
  trip.observe({...landing,x:45},items);
  assert.equal(m.trip.phase,"leave");
  trip.died();
  assert.equal(route(),undefined);
});

test("an outdoor quest never charges an unseen camp and hands a withdrawal back to field recovery",()=>{
  for (const mode of ["partial","ten","under fire","retreat","lost"]) {
    const {c,m,host,start,items,landing,hub,live,events,group}=banditTrip();
    const route=()=>staffTrip(c,start,items,[]);
    const trip=expedition(c,route());
    trip.sent(trip.order(start,items,true,[]));
    trip.observe(hub,items,live);
    assert.equal(host.nearbyRangeM,96);
    m.trip.verified=true;
    for (const size of [1,2]) {
      const seen=group.slice(0,size);
      trip.observe(landing,items,seen);
      assert.ok(trip.focus());
      assert.deepEqual(trip.goals(landing,items,seen,group),[]);
      c.now+=2000;
    }
    if (mode==="partial") {
      c.now+=6100;
      trip.observe(landing,items,group.slice(1));
      assert.equal(m.trip.phase,"leave");
    } else if (mode==="ten" || mode==="under fire") {
      const other=Array.from({length:6},(_,i)=>({...group[1],guid:800+i,wcid:22010,name:"Olthoi Servant"}));
      c.bot.combat.underAttack=()=>mode==="under fire";
      trip.observe(landing,items,[...group,...other]);
      assert.equal(m.trip.phase,mode==="ten"?"leave":"done");
    } else {
      trip.observe(landing,items,group);
      c.now+=2100;
      trip.observe(landing,items,group);
      assert.equal(trip.goals(landing,items,group,[])[0].guid,71);
      m.withdrawing=mode==="retreat";
      trip.observe(landing,items,group.slice(1));
      assert.equal(m.trip.phase,m.withdrawing?"done":"leave");
    }
    if (m.trip.phase==="done") {
      assert.equal(events.at(-1)[1].reason,"withdrawal");
      assert.equal(trip.order(landing,items,true,[]),undefined);
    } else assert.equal(trip.order(landing,items,true,[]).kind,"recall");
    assert.equal(route(),undefined);
    trip.detach();
    assert.equal(host.nearbyRangeM,60);
  }
});

test("talk, inspect the gate, hunt outside and show a staff exactly once on the matching XP receipt",()=>{
  const {c,m,staff,start,items,landing,hub,live,events,group}=banditTrip();
  const tx=transactions(c);
  c.expedition=staffTrip(c,start,items,[]);
  const trip=expedition(c,c.expedition);
  trip.sent(trip.order(start,items,true,[]));
  c.now+=3500;
  trip.observe(hub,items,live);
  const next=()=>trip.goals(hub,items,live,[])[0];
  tx.issue(next());
  c.message("Warden tells you, Bring me an Acid Axe.");
  assert.ok(!m.trip.verified);
  c.message("Warden tells you, Their camp is located near 43.9N 25.1E.");
  tx.reconcile(hub,items);
  assert.ok(m.trip.verified);
  assert.equal(next().kind,"portal");
  trip.observe(landing,items,group);
  assert.equal(m.trip.phase,"hunt");
  assert.deepEqual(trip.goals(landing,items,group,[]),[]);
  c.now+=6000;
  trip.observe(landing,items,group);
  assert.equal(trip.goals(landing,items,group,[])[0].wcid,1484);
  assert.equal(c.bot.loot.classify(442),"pickup");
  assert.equal(c.bot.loot.classify(444),"skip");
  const proof={...staff.proof,guid:442,itemType:1};
  items.push(proof);
  trip.observe(landing,items);
  assert.equal(m.trip.phase,"return");
  assert.equal(trip.order(landing,items,true,[]),undefined);
  c.now+=32000;
  trip.sent(trip.order(landing,items,true,[]));
  trip.observe(hub,items,live);
  assert.equal(next().kind,"show");
  tx.issue({...next(),wcid:proof.wcid,expectedXp:staff.listedXp,before:c.stats.totalXp});
  c.message("You've earned 1,040 experience.");
  assert.ok(!m.pending.rewarded);
  c.message("You've earned 1,650,000 experience.");
  assert.equal(confirmed(m.pending,{stats:c.stats,items}),false);
  c.stats.totalXp+=staff.listedXp;
  assert.equal(confirmed(m.pending,{stats:c.stats,items:[{...proof,guid:123}]}),false);
  tx.reconcile(hub,items);
  trip.observe(hub,items,live);
  assert.equal(m.trip.phase,"leave");
  assert.equal(m.trip.paid,true);
  assert.equal(events.filter(([k])=>k==="trophy-pickup").length,1);
  assert.equal(events.filter(([k,e])=>k==="trophy-result" && e.shown && e.xp===1650000).length,1);
  trip.observe(start,items);
  assert.equal(m.trip.phase,"done");
  c.now+=3600000;
  assert.equal(staffTrip(c,start,items,[]),undefined);
});

test("online feedback distinguishes earnings during a trip from a target-specific result", () => {
  const model = newExperience(), episodes = [];
  const event = observer(model, row => episodes.push(row));
  const open = at => event("decision", { at, kind: "hunt", key: "a", source: "memory", distance: 40, objCellId: 0x32d90004 });
  open(0);
  event("xp", { at: 0, gain: 10 }); // earlier reward on the same tick
  event("xp", { at: 30000, gain: 10 });
  event("xp", { at: 30001, gain: 15 });
  event("outcome", { at: 31000, key: "a", outcome: "dry" });
  open(32000);
  event("xp", { at: 62001, gain: 10 });
  event("outcome", { at: 64000, key: "a", outcome: "success" });
  open(66000);
  event("arrival", { at: 67000 });
  event("xp", { at: 68000, gain: 20 });
  open(70000);
  event("session", { at: 71000 });
  event("outcome", { at: 72000, key: "a" });
  open(75000);
  event("death", { at: 79000 });
  event("xp", { at: 80000, gain: 1500 });
  event("decision", { at: 82000, kind: "scout", key: "b", distance: 48, objCellId: 0x32d90004, retreat: true });
  event("outcome", { at: 90000, key: "b", outcome: "success" });
  event("decision", { at: 92000, kind: "scout", key: "c", distance: 48, objCellId: 0x32d90004, journey: "7,3" });
  event("xp", { at: 93500, gain: 1250 });
  event("outcome", { at: 99000, key: "c", outcome: "success" });
  assert.deepEqual(episodes.map(e => e.reward), [1, 0, 0]);
  assert.equal(model.count, 3);
  assert.equal(model.hits, 1);
  assert.equal(episodes[0].mean, .5);
  assert.ok(Math.abs(episodes[1].mean - .5) < .5);
});

test("prediction uses earlier feedback, stays finite, and discounts a sustained change in returns", () => {
  const model = newExperience(), episodes = [], events = [];
  const event = observer(model, row => episodes.push(row));
  const send = (type, e) => { events.push({ type, data: JSON.stringify(e) }); event(type, e); };
  const dest = { kind: "hunt", key: "a", objCellId: 0x32d90004 };
  for (let i = 0; i < 160; ++i) {
    const at = 5000 * i;
    send("decision", { ...dest, at, source: "live", distance: 42 });
    if (i < 90) send("xp", { at: at + 500, gain: 10 });
    send("outcome", { at: at + 3000, key: "a" });
  }
  const replay = evaluate({ prepare: () => ({ iterate: () => events }) });
  assert.deepEqual(replay.model, model);
  assert.equal(replay.summary.n, 160);
  assert.equal(replay.summary.groups.live.hits, 90);
  assert.ok(episodes[89].mean > .9);
  assert.ok(model.shifts >= 1);
  assert.ok(episodes.at(-1).mean < .25);
  assert.ok(Object.values(replay.summary.brier).every(Number.isFinite));
  assert.ok(JSON.stringify(model).length < 1200);
  assert.deepEqual(JSON.parse(JSON.stringify(model)), model);
});

test("shadow and active rank the same candidates without displacing urgent work", () => {
  const model = newExperience(), event = observer(model);
  const target = { kind: "hunt", key: "b", objCellId: 0x32d90004, distance: 45 };
  for (let i = 0; i < 75; i++) {
    const at = i * 10000;
    event("decision", { ...target, at, source: "live" });
    event("xp", { at: at + 200, gain: 800 });
    event("decision", { ...target, at: at + 500, source: "memory" });
    event("outcome", { at: at + 5000, key: target.key });
  }
  const options = () => [{ ...target, at: 1, score: 36 }, { ...target, guid: 4, score: 25 }];
  const shadow = prioritize(options(), model, 0, false);
  assert.equal(shadow[0].forecast.arm, "memory");
  assert.equal(shadow[0].forecast.alternative, "live");
  const active = prioritize(options(), model, 0, true);
  assert.equal(active[0].forecast.arm, "live");
  assert.equal(active[0].forecast.alternative, "memory");
  const urgent = [{ ...target, kind: "give", score: 120 }, ...options()];
  assert.equal(prioritize(urgent, model, 0, true), urgent);
  const at = 5000;
  const modes = [0, 179999, 180000, 360000, 540000, 720000].map(ms => assignment("switchback", at, at + ms));
  assert.deepEqual(modes.map(m => m.active), [false, false, true, true, false, false]);
  assert.deepEqual(modes.map(m => m.block), [0, 0, 1, 2, 3, 4]);
});

test("an XP deficit defers a distant sales trip only when a field option is eligible", () => {
  const memory = freshMemory(1);
  memory.elapsed = 75000;
  memory.quests.earlyExit = true;
  const from = { objCellId: 0x32d90001, x: 24, y: 35, z: 52 };
  const vendor = { ...from, x: 120, kind: "vendor", name: "Healer Deme du Laur", wcid: 30039 };
  const live = [{ ...from, x: 66, wcid: 50, guid: 11, level: 20, kind: "creature" }];
  const ctx = { memory, pose: from, stats, live, atlas: [vendor], adaptive: true,
    items: [{ wcid: 273, stackSize: 150 }], room: { main: { free: 4 }, freeItemSlots: 8 }, seekXp: true };
  assert.equal(goals(ctx)[0].kind, "shop"); // the creature is too high level
  visit(memory.grounds = {}, { ...from, x: 98 }, 0, 2);
  assert.equal(goals(ctx)[0].kind, "revisit");
  assert.equal(goals({ ...ctx, seekXp: false })[0].kind, "shop");
  vendor.x = 26;
  assert.equal(goals(ctx)[0].kind, "shop");
  const far = { ...vendor, objCellId: 0x33d90001, x: 150, via: "atlas" };
  const restock = { ...ctx, seekXp: false, atlas: [far] };
  assert.equal(goals(restock)[0].kind, "shop");
  assert.ok(!goals({ ...restock, limitTravel: true }).some(g => g.kind === "shop"));
  const wounded = { ...restock, stats: { ...stats, vitals: { 1: { current: 11, max: 30 } } } };
  assert.ok(!goals(wounded).some(g => g.kind === "shop"));
  far.x = 117; // 285 m paid off in Holtburg
  assert.equal(goals({ ...restock, limitTravel: true })[0].kind, "shop");
  assert.equal(goals(wounded)[0].kind, "shop");
});

test("the world catalog's Caster label carries the wounded ranged penalty",()=>{
  const from={objCellId:0x32d90001,x:9,y:9,z:50};
  const target={...from,x:33,wcid:1988,name:"Dark Wisp",kind:"creature",guid:412};
  function score(current,behavior) {
    const memory=freshMemory(1);
    memory.quests.earlyExit=true;
    const facts=new Map([[1988,{kind:target.kind,name:target.name,level:20,behavior}]]);
    return goals({memory,pose:from,stats:{level:21,vitals:{1:{current,max:119}}},
      facts,adaptive:true,autonomous:true,items:[],atlas:[],live:[target]}).find(p=>p.kind==="hunt").score;
  }
  assert.ok(score(79,"Caster")<score(79,"Melee"));
  assert.equal(score(119,"Caster"),score(119,"Melee"));
});

test("autonomous field hunts check mixed generators before filtering by level", () => {
  const memory = freshMemory(1);
  memory.quests.earlyExit = true;
  const from = {objCellId:0x32d90001,x:9,y:9,z:50};
  const suitable={...from,kind:"creature",wcid:331,x:115,level:20,name:"Golem",via:"generator"};
  const ctx={pose:from,memory,autonomous:true,adaptive:true,stats:{level:25,vitals:{1:{current:130,max:134}}},
    live:[],items:[],atlas:[suitable]};
  const hunts=()=>goals(ctx).filter(g=>g.kind==="hunt");
  assert.ok(hunts().length);
  ctx.atlas.push({...suitable,wcid:332,level:60,name:"Monouga"});
  assert.equal(hunts().length,0);
  ctx.atlas=[{...suitable,level:8}];
  assert.equal(hunts().length,0);
  ctx.live=[{...ctx.atlas[0],guid:1,x:12}];
  assert.equal(hunts().length,1);
});

test("unknown livestock earns no peer rating after repeated small rewards", () => {
  const memory=freshMemory(1);
  memory.quests.earlyExit=true;
  const pose={objCellId:0xadba0004,x:5,y:12,z:90};
  const peer={...pose,kind:"creature",guid:7,name:"Peer",wcid:15,level:30,x:88};
  const unknown={...pose,kind:"creature",guid:4,name:"Small",wcid:182,x:46};
  const hp={current:140,max:145};
  const ctx={memory,pose,stats:{level:28,vitals:{1:hp}},items:[],live:[unknown,peer],
    atlas:[],facts:new Map([[peer.wcid,peer]]),autonomous:true,adaptive:true};
  const hunts=()=>goals(ctx).filter(g=>g.kind==="hunt").map(g=>g.wcid).sort();
  memory.yields={182:{n:4,sum:480}};
  assert.deepEqual(hunts(),[15,182]);
  memory.yields[15]={n:2,sum:10400};
  assert.deepEqual(hunts(),[15]);
  hp.current=100;
  assert.deepEqual(hunts(),[]); // no kit after the preceding Mukkir
  peer.x=11;
  assert.deepEqual(hunts(),[15]);
  peer.x=88;
  ctx.items=[{wcid:628,name:"Healing Kit"}];
  assert.deepEqual(hunts(),[15]);
  ctx.items=[];
  hp.current=60;
  assert.deepEqual(hunts(),[]);
  unknown.x=10;
  assert.deepEqual(hunts(),[182]);
  unknown.x=46;
  hp.current=140;
  unknown.level=25;
  assert.deepEqual(hunts(),[15,182]);
  memory.fatigueAfter=memory.elapsed+30000;
  ctx.stats.vitals[3]={current:12,max:100};
  assert.deepEqual(hunts(),[]);
  ctx.stats.vitals[3].current++;
  assert.deepEqual(hunts(),[15,182]);
  delete unknown.level;
  ctx.autonomous=false;
  assert.deepEqual(hunts(),[15,182]);
});

test("a nearby indoor sighting does not erase repeated entrance failures during autonomous travel", () => {
  const memory=freshMemory(1);
  memory.elapsed=8000000;
  memory.quests.earlyExit=true;
  const from={objCellId:0x32d90001,x:88,y:97,z:40};
  const vendor={...from,objCellId:0x32d90112,kind:"vendor",wcid:27,guid:7,name:"Healer",x:146};
  const ctx={memory,pose:from,adaptive:true,autonomous:true,limitTravel:true,
    stats:{level:18,vitals:{1:{current:100,max:100},3:{current:100,max:152}}},
    items:[{wcid:273,stackSize:1000}],room:{main:{free:2},freeItemSlots:2},atlas:[],live:[vendor]};
  const choose=()=>goals(ctx).find(g=>g.kind==="shop");
  const key=choose().key;
  const site={blocked:5,failedAt:memory.elapsed-600000};
  memory.markets={[key]:site};
  assert.equal(choose(),undefined);
  vendor.x=92;
  assert.equal(choose().guid,7);
  vendor.x=146;
  site.failedAt=memory.elapsed-3600000;
  assert.equal(choose().guid,7);
  site.failedAt=memory.elapsed-600000;
  site.bought=memory.elapsed-300000;
  assert.equal(choose().guid,7);
});

test("a confirmed indoor purchase allows a local return until it ages or the entrance fails", () => {
  const memory=freshMemory(1);
  memory.elapsed=8000000;
  memory.quests.earlyExit=true;
  const from={objCellId:0x32d90001,x:88,y:97,z:40};
  const vendor={...from,objCellId:0x32db0101,kind:"vendor",wcid:12,name:"Merchant",y:41};
  const ctx={memory,pose:from,adaptive:true,autonomous:true,limitTravel:true,
    stats:{level:18,vitals:{1:{current:100,max:100},3:{current:100,max:152}}},
    items:[{wcid:273,stackSize:500}],room:{main:{free:2},freeItemSlots:2},atlas:[vendor],live:[]};
  const choose=()=>goals(ctx).find(g=>g.kind==="shop");
  const shop={blocked:0,bought:memory.elapsed-120000,quote:{at:memory.elapsed-121000,kitCost:16}};
  memory.markets={["shop:12:"+vendor.objCellId]:shop};
  assert.equal(choose()?.restock,true);
  for (const [obj,k,v] of [[shop,"bought",memory.elapsed-1800000],[shop,"blocked",1],
      [ctx.stats.vitals[3],"current",80],[vendor,"y",82],[ctx,"autonomous",false]]) {
    const old=obj[k];obj[k]=v;
    assert.equal(choose(),undefined,k);
    obj[k]=old;
  }
  shop.bought=memory.elapsed-2500000;
  shop.quote.at=shop.bought-500;
  vendor.y=105;
  assert.equal(choose(),undefined);
  vendor.supplierKey="shop:12:"+vendor.objCellId;
  assert.equal(choose().restock,true);
  vendor.y=182;
  assert.equal(choose(),undefined);
  vendor.y=105;
  shop.blocked=1;
  assert.equal(choose(),undefined);
});

test("another traveller's purchases allow a nearby kitless pilot to seek terms once",()=>{
  const memory=freshMemory(1), key="shop:12308:2847015188";
  memory.elapsed=8000000;
  memory.quests.earlyExit=true;
  const from={objCellId:0xa9b40019,x:84,y:7,z:94};
  const vendor={objCellId:2847015188,kind:"vendor",wcid:12308,name:"Pawn Shopkeep",x:80.5,y:75,z:94,
    supplierKey:key,via:"placed",kitLead:true};
  const site={blocked:2,failedAt:1000000};
  memory.markets={[key]:site};
  const ctx={memory,pose:from,adaptive:true,autonomous:true,limitTravel:true,kitUses:0,
    stats:{level:22,vitals:{1:{current:101,max:120},3:{current:168,max:172}}},
    items:[{wcid:273,stackSize:3476}],room:{main:{free:4},freeItemSlots:10},atlas:[vendor],live:[]};
  const choose=()=>goals(ctx).find(g=>g.kind==="shop" && g.restock);
  assert.equal(choose()?.supplier,true);
  assert.equal(site.quote,undefined);
  assert.equal(site.bought,undefined);
  for (const [o,k,v] of [[site,"blocked",3],[site,"failedAt",5000000],[vendor,"kitLead",false],
      [vendor,"supplierKey","other"],[vendor,"via","generator"],[ctx.items[0],"stackSize",199],
      [ctx,"kitUses",1],[ctx,"autonomous",false],[memory,"noKits",{12308:{at:7990000}}],
      [memory,"places",{[key]:{at:7700000}}],[ctx.stats.vitals[1],"current",95],
      [ctx.stats.vitals[3],"current",98],[from,"objCellId",0xabb40019]]) {
    const old=o[k];o[k]=v;
    assert.equal(choose(),undefined,k);
    o[k]=old;
  }
});

test("a proven outdoor supplier can break an empty-kit loop under the autonomous policy", () => {
  const memory = freshMemory(1);
  memory.elapsed = 8000000;
  memory.quests.earlyExit = true;
  const from = { objCellId:0x32d90001, x:88,y:97,z:40 };
  const supplier = { ...from,objCellId:0x32db001c,kind:"vendor",wcid:31224,name:"Shopkeeper",x:89,y:82 };
  const ctx = { memory, pose:from, adaptive:true, autonomous:true, seekXp:true, limitTravel:true,
    stats:{ level:24,vitals:{1:{current:120,max:130},3:{current:134,max:190}} },
    items:[{wcid:273, stackSize:4893}], room:{main:{free:2},freeItemSlots:2}, atlas:[supplier],
    live:[{...from,x:96,guid:9,wcid:50,kind:"creature",level:10}] };
  const choose = () => goals(ctx).find(g=>g.kind==="shop");
  const key = "shop:31224:403,1755", site={ blocked:0, quote:{ at:memory.elapsed-2000,kitCost:17 } };
  memory.markets = { [key]:site };
  assert.equal(choose(),undefined);
  site.bought = memory.elapsed-4000000;
  assert.equal(choose().restock,true);
  ctx.items.push({wcid:628});
  assert.equal(choose(),undefined);
  ctx.kitUses=6;
  assert.equal(choose(),undefined);
  ctx.kitUses=2;
  assert.equal(choose().restock,true);
  ctx.pose={...from,x:from.x+2*192};
  assert.equal(choose(),undefined);
  site.bought=memory.elapsed-100000;
  assert.equal(choose().restock,true);
  ctx.stats.vitals[3].current=90;
  assert.equal(choose(),undefined);
  ctx.stats.vitals[3].current=134;
  site.bought=memory.elapsed-4000000;
  ctx.pose=from;
  ctx.items.pop();
  delete ctx.kitUses;
  memory.places["shop:30039:853082417"] = {at:memory.elapsed-196000,outcome:"unreachable"};
  memory.places["shop:30037:869859585"] = {at:memory.elapsed-112000,outcome:"blocked"};
  assert.equal(choose().restock,true);
  memory.cooldown[key] = memory.elapsed + 5000;
  assert.equal(choose(),undefined);
  delete memory.cooldown[key];
  ctx.autonomous = false;
  assert.equal(choose(),undefined);
  ctx.autonomous = true;
  site.blocked = 1;
  assert.equal(choose(),undefined);
  site.failedAt = memory.elapsed - 290000;
  assert.equal(choose(),undefined);
  site.failedAt -= 11000;
  assert.ok(choose().restock);
  site.blocked = 2;
  assert.equal(choose(),undefined);
  site.blocked = 0;
  ctx.stats.vitals[3].current=4;
  assert.equal(choose(),undefined);
  ctx.stats.vitals[3].current=165;
  ctx.stats.vitals[1].current=33;
  assert.equal(choose(),undefined);
  ctx.stats.vitals[1].current=128;
  supplier.x+=25;
  assert.equal(choose(),undefined);
  supplier.x-=25;
  memory.elapsed+=6*3600000;
  assert.equal(choose(),undefined);
});

test("a switchback splits XP deficits exactly and excludes time before and after a run", () => {
  const events = [
    ["xp", { at: 90000, total: 500 }], ["run", { learning: "switchback", learningStart: 100000 }],
    ["session", { at: 100000 }], ["activity", { at: 105000, kills: 2 }],
    ["decision", { at: 279000 }], ["death", { at: 280000 }],
    ["session", { at: 290000 }], ["activity", { at: 292000, kills: 1 }],
    ["decision", { at: 301000, experiment: { reordered: true, seekXp: true } }],
    ["xp", { at: 310000, total: 700 }], ["confirmed", { at: 315000, kind: "buy" }],
    ["sample", { at: 390000 }], ["run", { learning: "off" }], ["xp", { at: 460000, total: 900 }],
  ].map(([type, e]) => ({ type, data: JSON.stringify(e) }));
  const studies = switchbacks({ prepare: () => ({ iterate: () => events }) });
  assert.deepEqual(studies, [{ startMs: 100000, blocks: [
    { block: 0, active: false, playedMs: 180000, xp: 0, kills: 2, deaths: 0,
      decisions: 1, reordered: 0, seekXp: 0, xpDryMs: 130000, trades: 0 },
    { block: 1, active: true, playedMs: 110000, xp: 200, kills: 1, deaths: 1,
      decisions: 1, reordered: 1, seekXp: 1, xpDryMs: 50000, trades: 1 },
  ] }]);
});

test("combat can end between campaign samples without a false dry walk or misplaced XP", t => {
  let now = 1000, tick;
  t.mock.method(Date, "now", () => now);
  const here = { objCellId: 0x32d90001, x: 14, y: 35, z: 52 };
  const target = { ...here, x: 54 };
  const memory = freshMemory(1);
  memory.quests.earlyExit = true;
  const sheet = { ...stats, totalXp: 500 };
  const combat = { kills: 0, looted: 0 };
  const host = { onEvent() {}, onTick(fn) { tick = fn; }, snap: { pose: here },
    IsPlayerReady: () => true, TryGetPlayerStats: () => sheet, TryGetPlayerInventory: () => [],
    NearbyGuids: () => combat.kills ? [] : [51], ObjectIsPlayer: () => false, TryGetObjectPosition: () => target,
    TryGetObjectDescFlags: () => 0, TryGetObjectIntProperty: () => 16, ObjectIsAttackable: () => true,
    TryGetTargetHealthFraction: () => 1, TryGetObjectName: () => "Wolf", TryGetObjectWcid: () => 29,
    TryGetPackRoom: () => null };
  const router = { follow(legs) { this.route = legs; this.leg = 0; this.state = "WALK"; }, cancel() {} };
  const bot = { host, combat, router, kernel: { status: combat, aux: { slots: [] } } };
  const c = installController(bot, { learning: "active", memory });
  const move = bot.kernel.aux.slots[0];
  tick();
  move.tick();
  const key = c.goal.key;
  assert.equal(c.goal.kind, "hunt");
  now += 500;
  tick();
  host.snap.pose = target;
  combat.kills++;
  combat.lastKillGuid = 51;
  // The 10 Hz kernel relinquishes movement before the next 2 Hz sheet sample.
  now += 100;
  move.tick();
  assert.equal(c.goal?.key, key);
  assert.equal(memory.experience.count, 0);
  now += 400;
  sheet.totalXp += 1040;
  tick();
  const events = c.sample().events;
  assert.equal(memory.metrics.kills, 1);
  assert.deepEqual(events.filter(e => e.type === "outcome").map(e => e.outcome), ["success"]);
  assert.deepEqual(events.filter(e => e.type === "feedback").map(e => e.reward), [1]);
  assert.equal(memory.places[key].failures, 0);
  move.tick();
  assert.notEqual(c.goal?.key, key);
  c.dispose();
});

test("a delayed kill confirmation attributes the preceding XP receipts once and drops stale quest gain", t => {
  let now = 1000, tick;
  t.mock.method(Date, "now", () => now);
  const here = { objCellId: 0x32d90001, x: 14, y: 35, z: 52 };
  const target = { ...here, x: 54 };
  const memory = freshMemory(1);
  memory.quests.earlyExit = true;
  const sheet = { ...stats, level: 7, totalXp: 500 };
  const combat = { kills: 0, looted: 0 };
  const host = { onEvent() {}, onTick(fn) { tick = fn; }, snap: { pose: here },
    IsPlayerReady: () => true, TryGetPlayerStats: () => sheet, TryGetPlayerInventory: () => [],
    NearbyGuids: () => combat.kills ? [] : [51], ObjectIsPlayer: () => false, TryGetObjectPosition: () => target,
    TryGetObjectDescFlags: () => 0, TryGetObjectIntProperty: () => 16, TryGetCreatureLevel: () => 7, ObjectIsAttackable: () => true,
    TryGetTargetHealthFraction: () => 1, TryGetObjectName: () => "Wolf", TryGetObjectWcid: () => 29,
    TryGetPackRoom: () => null };
  const router = { follow(legs) { this.route = legs; this.leg = 0; this.state = "WALK"; }, cancel() {} };
  const bot = { host, combat, router, kernel: { status: combat, aux: { slots: [] } } };
  const c = installController(bot, { learning: "off", memory });
  tick();
  bot.kernel.aux.slots[0].tick();
  assert.equal(c.goal.kind, "hunt");
  now += 500; sheet.totalXp += 120; tick();
  now += 500; sheet.totalXp += 80; tick();
  assert.equal(c.sample().events.filter(e => e.type === "combat-yield").length, 0);
  host.snap.pose = target;
  combat.kills = 1; combat.lastKillGuid = 51;
  now += 500; tick();
  let yields = c.sample().events.filter(e => e.type === "combat-yield");
  assert.equal(yields.length, 1);
  assert.equal(yields[0].wcid, 29);
  assert.equal(yields[0].gain, 200);
  assert.equal(yields[0].creatureLevel, 7);
  assert.deepEqual(memory.yields[29], { n: 1, sum: 200 });
  now += 500; sheet.totalXp += 2000; tick();
  now += 6000; tick();
  combat.kills = 2; combat.lastKillGuid = 52;
  now += 500; tick();
  yields = c.sample().events.filter(e => e.type === "combat-yield");
  assert.equal(yields.length, 1);
  c.dispose();
});

test("a live creature level checks the direct property, then an appraisal, and asks once per minute", () => {
  const requests = [];
  const host = new RynthWebHost({
    objectIntProperty: (guid, key) => key === 25 && guid === 1 ? 7 : undefined,
    getObjectAppraisal: guid => guid === 2 ? JSON.stringify({ level: 8 }) : "",
    requestAppraisal: guid => { requests.push(guid); return true; },
  }, { entityMap: new Map(), noEventTap: true });
  assert.equal(host.TryGetCreatureLevel(1), 7);
  assert.equal(host.TryGetCreatureLevel(2), 8);
  assert.equal(host.TryGetCreatureLevel(3), 0);
  assert.deepEqual(requests, [3]);
  host.TryGetCreatureLevel(3);
  assert.deepEqual(requests, [3]);
});

test("a real controller learns once, preserves shadow actions and resets no timers on a forecast", t => {
  let now = 5000, tick;
  t.mock.method(Date, "now", () => now);
  const p = { objCellId: 0x32d90001, x: 20, y: 35, z: 52 };
  const memory = freshMemory(1);
  memory.quests.earlyExit = true;
  const current = { ...stats, totalXp: 500 };
  const host = { onEvent() {}, onTick(fn) { tick = fn; }, snap: { pose: p },
    IsPlayerReady: () => true, TryGetPlayerStats: () => current, TryGetPlayerInventory: () => [],
    NearbyGuids: () => [], TryGetPackRoom: () => null };
  const router = { follow(legs) { this.route = legs; this.leg = 0; this.state = "WALK"; }, cancel() {} };
  const bot = { host, combat: { kills: 0 }, router, kernel: {
    status: { kills: 0, looted: 0 }, aux: { slots: [] } } };
  const c = installController(bot, { learning: "shadow", memory });
  tick();
  bot.kernel.aux.slots[0].tick();
  const decision = c.sample().events.find(e => e.type === "decision");
  assert.equal(decision.forecast.arm, "scout");
  assert.equal(decision.experiment.active, false);
  assert.equal(memory.progress, 0);
  now += 1100;
  current.totalXp += 35;
  tick();
  assert.equal(memory.experience.hits, 1);
  assert.equal(c.sample().events.filter(e => e.type === "feedback").length, 1);
  c.finish("success");
  assert.equal(memory.experience.count, 1);
  c.dispose();
});

test("session food goes through VTank and requires a positive health boost, a loot receipt and no special flags", () => {
  const memory = freshMemory(1);
  const events = [], uses = [];
  const food = { itemType: 32, guid: 11, wcid: 90, stackSize: 1, name: "Health Food" };
  const items = Array.from({ length: 12 }, (_, i) => ({ ...food, guid: i + 1, wcid: 80 + i }));
  items[4].bonded = 1;
  items[5].attuned = 1;
  items[6].equipMask = 1;
  items[11].name = "Red Potion";
  memory.loot = Object.fromEntries(items.slice(1).map(i => [i.guid, i.wcid]));
  const vitals = { 1: { current: 7, max: 40 } };
  const host = {
    TryGetPlayerInventory: () => items, GetPlayerId: () => 42, TryGetPlayerStats: () => ({ vitals }),
    TryGetObjectAppraisal: id => ({ properties: { ints: { BoosterEnum: id === 2 ? 4 : 2,
      BoostValue: id === 3 ? -20 : 10 }, strings: { Quest: id === 4 ? "quest" : "" } },
      spellBook: id === 8 ? [10] : [] }),
    TryGetObjectBoolProperty: id => id === 9, TryGetObjectDataIdProperty: id => id === 10 ? 1 : 0,
    UseObject(guid) { uses.push(guid); return true; },
  };
  const ctx = { variant: "adaptive", memory, bot: { host }, stats: { vitals }, now: 0,
    emit(type, data) { events.push({ type, ...data }); } };
  const supplies = createSupplies({ host, now: () => ctx.now, log() {} });
  ctx.bot.vt = { support: { supplies } };
  const refresh = provision(ctx);
  refresh(items, []);
  assert.deepEqual(events.filter(e => e.kind).map(e => e.kind), ["StaminaFood", "HealthFood", "HealthPotion"]);
  assert.ok(supplies.slot.wants({ inCombat: true }));
  supplies.slot.tick({ inCombat: true });
  assert.deepEqual(uses, [12]);
  assert.equal(events.some(e => e.type === "supply-outcome"), false);
  ctx.now = 500;
  refresh(items, items);
  ctx.supplyMessage("The Red Potion restores 10 points of your Health.");
  ctx.now = 1000;
  vitals[1].current += 10;
  refresh(items.slice(0, -1), items);
  assert.deepEqual(events.at(-1), { type: "supply-outcome", kind: "HealthPotion", wcid: 91, reduced: true,
    delta: 10, restored: 10, duration: 500 });
});

test("appraisals are paced, deduplicated, and never authorize a namesake or stale GUID", () => {
  let items = [{ guid: 10, wcid: 100, name: "Health Potion", stackSize: 1, itemType: 32 },
    { guid: 11, wcid: 100, name: "Health Potion", stackSize: 1, itemType: 32 },
    { guid: 12, wcid: 101, name: "Other", stackSize: 1, itemType: 32 }];
  const ids = [];
  let assessed;
  const host = { GetPlayerId: () => 5, TryGetPlayerInventory: () => items,
    TryGetPlayerStats: () => ({ vitals: { 1: { current: 8, max: 30 } } }),
    RequestId(guid) { ids.push(guid); }, TryGetObjectAppraisal: g => g === 10 && assessed };
  const ctx = { bot: { host }, memory: { loot: { 10: 100, 11: 100, 12: 101 } },
    stats: host.TryGetPlayerStats(), variant: "adaptive", now: 0, emit() {} };
  const supplies = createSupplies({ host, now: () => ctx.now, log() {} });
  ctx.bot.vt = { support: { supplies } };
  const refresh = provision(ctx);
  ctx.memory.pending = {};
  refresh(items, []);
  assert.deepEqual(ids, []);
  ctx.memory.pending = null;
  refresh(items, items);
  assert.deepEqual(ids, [10]);
  ctx.now = 1500;
  refresh(items, items);
  assert.equal(supplies.slot.enabled(), false);
  assert.deepEqual(ids, [10]);
  ctx.now = 2100;
  assessed = { properties: { ints: { 89: 2, 90: 3 } } };
  refresh(items, items);
  assert.deepEqual(ids, [10, 12]);
  assert.equal(supplies.slot.wants({}), true);
  ctx.now = 3000;
  items[0].wcid = 77;
  assert.equal(supplies.slot.wants({}), false);
  items = items.slice(1);
  ctx.now = 4000;
  assert.equal(supplies.slot.wants({}), false);
  ctx.now = 11000;
  refresh(items, items);
  assert.deepEqual(ids, [10, 12]);
  assert.equal(supplies.slot.enabled(), false);
});

test("food behavior is separate from cooking and miscellaneous inventory categories", () => {
  const offered = [], observations = [];
  const supplies = { setSessionItems(rows) { offered.push(...rows); }, status: () => ({}) };
  const items = [262, 13222, 379, 377, 400, 401].map((wcid, i) => ({ guid: i + 1, wcid,
    itemType: i < 2 ? 0x400000 : 128, name: i < 2 ? "Ingredient" : "Potion", stackSize: 1 }));
  const host = {
    TryGetObjectDescFlags: id => id === 1 ? 0 : id === 5 ? 0x1008000 : 0x8000,
    TryGetObjectAppraisal: id => ({ identifySuccess: id !== 6, ints: { BoosterEnum: id === 3 ? 6 : 2, BoostValue: 15 } }),
  };
  const ctx = { memory: { loot: Object.fromEntries(items.map(i => [i.guid, i.wcid])) }, variant: "adaptive",
    stats: { vitals: { 1: { current: 5, max: 30 } } },
    bot: { host, vt: { support: { supplies } } }, emit(type, data) { observations.push(data); } };
  provision(ctx)(items, []);
  assert.deepEqual(offered, [{ guid: 2, wcid: 13222, type: "HealthFood" }, { guid: 4, wcid: 377, type: "HealthPotion" }]);
  assert.equal(observations[0].usable, false);
  assert.equal(observations[2].booster, 6);
  assert.equal(observations[4].special, true);
  assert.equal(observations[5].identified, false);
});

test("chicken is offered for missing stamina only, and a chat line without a stack decrease proves nothing", () => {
  const rows = [], events = [];
  let action;
  const supplies = { setSessionItems(items) { rows.push(items); }, status: () => ({ lastAction: action }) };
  const items = [{ guid: 2, wcid: 262, itemType: 0x400000, stackSize: 1, name: "Chicken" }];
  const host = { TryGetObjectDescFlags: () => 32784, TryGetObjectIntProperty: (id, k) => k === 89 ? 4 : 10 };
  const stamina = { current: 42, max: 50 };
  const ctx = { memory: { loot: { 2: 262 } }, stats: { vitals: { 1: { current: 10, max: 50 }, 3: stamina } },
    bot: { host, vt: { support: { supplies } } }, variant: "adaptive", now: 0,
    emit(type, data) { events.push({ type, ...data }); } };
  const refresh = provision(ctx);
  refresh(items, []);
  assert.deepEqual(rows[0], []);
  stamina.current = 36;
  refresh(items, items);
  assert.equal(rows[1][0].type, "StaminaFood");
  action = { kind: "use", guid: 2, type: "StaminaFood" };
  refresh(items, items);
  ctx.supplyMessage("The Chicken restores 10 points of your Stamina.");
  ctx.now += 3000;
  stamina.current += 1;
  refresh(items, items);
  assert.equal(events.at(-1).reduced, false);
  assert.equal(events.at(-1).delta, 1);
  assert.equal(events.at(-1).restored, undefined);
});

test("zero stamina withholds only the session kit, keeps usable food and restores the kit at one point", () => {
  const rows = [], events = [];
  const supplies = { setSessionItems(r) { rows.push(r.map(i => i.type)); }, status: () => ({}) };
  const items = [{ guid: 2, wcid: 628, stackSize: 1 },
    { guid: 3, wcid: 262, stackSize: 1, itemType: 0x400000, name: "Chicken" }];
  const host = { TryGetObjectDescFlags: () => 32784, TryGetObjectIntProperty: (id, key) => key === 89 ? 4 : 10 };
  const stamina = { current: 0, max: 50 };
  const c = { bot: { host, vt: { support: { supplies } } }, memory: { loot: { 3: 262 } },
    stats: { vitals: { 1: { current: 20, max: 50 }, 3: stamina } }, variant: "adaptive", now: 0,
    emit: type => events.push(type) };
  const refresh = provision(c);
  refresh(items, []);
  refresh(items, items);
  assert.deepEqual(rows, [["StaminaFood"], ["StaminaFood"]]);
  assert.equal(events.filter(x => x === "kit-exhausted").length, 1);
  stamina.current = 1;
  refresh(items, items);
  assert.deepEqual(rows.at(-1), ["HealthKit", "StaminaFood"]);
  stamina.current = 0;
  c.variant = "baseline";
  refresh(items, items);
  assert.deepEqual(rows.at(-1), ["HealthKit"]);
  c.variant = "adaptive";
  delete c.stats.vitals[3];
  refresh(items, items);
  assert.deepEqual(rows.at(-1), ["HealthKit"]);
});

test("autonomous combat offers the last charge at 75%, protects a retry at 50% and respects VT settings",()=>{
  const hp={current:76,max:100},st={current:100,max:140};
  const stats={vitals:{1:hp,3:st}},items=[{guid:8,wcid:628,stackSize:1,name:"Handy Healing Kit"}];
  const host={TryGetPlayerInventory:()=>items,GetPlayerId:()=>50,TryGetPlayerStats:()=>stats,
    TryGetObjectIntProperty:(_,k)=>k===92?1:null,UseItemOnTarget:()=>true};
  const c={bot:{host},research:{},stats,now:0,variant:"adaptive",memory:{quests:{earlyExit:true}},emit(){}};
  let threshold=60;
  const supplies=createSupplies({host,options:{getValue:k=>k==="HealAt"?threshold:undefined},now:()=>c.now,log(){}});
  c.bot.vt={support:{supplies}};
  const refresh=provision(c),fight={inCombat:true};
  const willing=()=>{refresh(items,items);return supplies.slot.wants(fight);};
  assert.equal(willing(),false);
  hp.current=75;
  threshold=0;
  assert.equal(willing(),false);
  threshold=60;
  assert.equal(willing(),true);
  assert.equal(c.urgentHeal,false);
  hp.current=50;
  assert.equal(willing(),true);
  assert.equal(c.urgentHeal,true);
  c.now+=4000;
  assert.equal(willing(),true);
  assert.equal(c.urgentHeal,false);
  st.current=0;
  assert.equal(willing(),false);
  st.current=10;
  assert.equal(willing(),true);
  supplies.slot.tick(fight);
  assert.equal(supplies.status().lastAction.hpPercent,50);
});

test("a nearly empty stamina bar defers only optional kit top-offs and keeps food available", () => {
  const events = [], actions = [];
  const supplies = { status: () => ({}), setSessionItems(rows) { actions.push(rows.map(r => r.type)); } };
  const items = [{ guid: 1, wcid: 628, stackSize: 1 },
    { guid: 3, wcid: 262, stackSize: 1, itemType: 0x400000 }];
  const host = { TryGetObjectDescFlags: () => 32784, TryGetObjectIntProperty: (id, key) => key === 89 ? 4 : 10 };
  const hp = { current: 116, max: 123 }, stamina = { current: 2, max: 170 };
  const c = { bot: { host, vt: { support: { supplies } } }, memory: { loot: { 3: 262 } },
    stats: { vitals: { 1: hp, 3: stamina } }, variant: "adaptive", now: 0,
    emit(type, data) { events.push({ type, ...data }); } };
  const refresh = provision(c);
  const offer = () => { refresh(items, items); return actions.at(-1); };
  assert.deepEqual(offer(), ["StaminaFood"]);
  hp.current = 74;
  assert.deepEqual(offer(), ["StaminaFood"]);
  assert.equal(events.filter(e => e.type === "kit-reserve").length, 1);
  hp.current = 73;
  assert.deepEqual(offer(), ["HealthKit", "StaminaFood"]);
  hp.current = 90;
  stamina.current = 3;
  assert.deepEqual(offer(), ["HealthKit", "StaminaFood"]);
  for (const missing of [{ current: 0 }, { current: null, max: 171 }, { current: 1, max: 0 }]) {
    c.stats.vitals[3] = missing;
    assert.ok(offer().includes("HealthKit"));
  }
  c.variant = "baseline";
  c.stats.vitals[3] = { current: 1, max: 170 };
  assert.deepEqual(offer(), ["HealthKit"]);
});

test("healing requires a matching receipt and a spent charge even when health rises", () => {
  for (const [before, after, message, restored, failed] of [
    [3, 2, "You expertly heal yourself for 12 Health points. Your Handy Healing Kit has 2 uses left.", 12, false],
    [2, 1, "You fail to heal yourself. Your Handy Healing Kit has 1 use left.", undefined, true],
    [1, 0, "You heal yourself for 8 Health points. Your Handy Healing Kit is used up.", 8, false],
    [2, 2, "You heal yourself for 8 Health points. Your Handy Healing Kit has 1 use left.", undefined, undefined],
    [18, 16, "You heal yourself for 12 Health points. Your Handy Healing Kit has 16 uses left.", undefined, undefined],
    [3, 2, "You heal yourself for 8 Health points. Your Handy Healing Kit has 1 use left.", undefined, undefined],
    [2, 1, "You heal yourself for 8 Health points. Your Other Healing Kit has 1 use left.", undefined, undefined],
  ]) {
    const events = [];
    let action, uses = before;
    const kit = { guid: 2, wcid: 628, stackSize: 1, name: "Handy Healing Kit" };
    const items = [kit, { guid: 3, wcid: 273, stackSize: 1 }];
    const supplies = { setSessionItems() {}, status: () => ({ lastAction: action }) };
    const host = { TryGetObjectIntProperty: (id, k) => k === 92 ? uses : null };
    const ctx = { memory: {}, stats: { vitals: { 1: { current: 10, max: 50 } } },
      bot: { host, vt: { support: { supplies } } }, variant: "adaptive", now: 0,
      emit(type, data) { events.push({ type, ...data }); } };
    const refresh = provision(ctx);
    refresh(items, []);
    action = { kind: "use", guid: 2, type: "HealthKit" };
    refresh(items, items);
    ctx.supplyMessage(message);
    ctx.now += 3000;
    ctx.stats.vitals[1].current += 3;
    uses = after;
    refresh(uses ? items : items.slice(1), items);
    const result = events.at(-1);
    assert.equal(result.reduced, before - after === 1);
    assert.equal(result.delta, 3);
    assert.equal(result.restored, restored);
    assert.equal(result.failed, failed);
    assert.ok(!JSON.stringify(events).includes(message));
  }
});

test("only a confirmed zero heal briefly defers a repeat at low stamina outside an emergency", () => {
  for (const spent of [true,false]) {
    let action, uses=4, offered;
    const items=[{guid:8,wcid:628,stackSize:1,name:"Healing Kit"}];
    const supplies={status:()=>({lastAction:action}),setSessionItems(rows){offered=rows;}};
    const host={TryGetObjectIntProperty:(id,k)=>k===92?uses:null};
    const hp={current:48,max:100},st={current:1,max:160};
    const c={bot:{host,vt:{support:{supplies}}},memory:{},health:{healing:{}},
      stats:{vitals:{1:hp,3:st}},now:0,variant:"adaptive",emit(){}};
    const refresh=provision(c), eligible=()=>{refresh(items,items);return !!offered.length;};
    assert.ok(eligible());
    action={kind:"use",guid:8,type:"HealthKit"};
    eligible();
    c.supplyMessage("You heal yourself for 0 Health points. Your Healing Kit has 3 uses left.");
    if (spent) uses--;
    c.now=1100;
    assert.equal(eligible(),!spent);
    hp.current=39;
    assert.ok(eligible());
    hp.current=46;
    st.current=3;
    assert.ok(eligible());
    st.current=2;
    assert.equal(eligible(),!spent);
    c.now+=6000;
    assert.ok(eligible());
  }
});

test("a busy reply or early UseDone during a session heal waits for the kit charge",()=>{
  for(const mode of ["busy","spent","unknown","useDone","paid"]) {
    const events={},item={guid:80,wcid:628,name:"Handy Healing Kit",stackSize:1};
    let now=0,charges=20,sent=0;
    const host={GetPlayerId:()=>15,TryGetPlayerInventory:()=>[item],
      TryGetPlayerStats:()=>({vitals:{1:{current:12,max:140},3:{current:155,max:180}}}),
      TryGetObjectIntProperty:(g,k)=>k===92 ? charges:undefined,
      UseItemOnTarget(){sent++;return true;}};
    const supplies=createSupplies({host,now:()=>now,log(){},subscribe:(k,fn)=>{events[k]=fn;}});
    supplies.setSessionItems([{...item,type:"HealthKit"}]);
    const ctx={inCombat:true};
    for(let i=0;i<7;i++) {
      supplies.slot.tick(ctx);
      const action=supplies.status().lastAction;
      assert.equal(sent,i+1,mode);
      now+=300;
      if(mode!=="useDone")events.useFailed({code:0x1d});
      events.useDone({});
      now+=1000;
      assert.equal(supplies.slot.pinned(),true,mode);
      supplies.slot.tick(ctx);
      assert.equal(sent,i+1);
      now+=1100;
      if(mode==="paid" || mode==="spent") {
        charges--;
        if(mode==="paid")supplies.kitProgress(action,25);
        assert.equal(supplies.slot.pinned(),false);
      } else if(mode==="unknown") charges=undefined;
      now+=800;
      assert.equal(supplies.slot.pinned(),false);
      if(mode==="unknown") charges=20;
    }
    assert.equal(supplies.status().busyKits,mode==="busy"?7:0);
    assert.deepEqual(supplies.status().parkedAxes,["busy","paid"].includes(mode)?[]:["hp"],mode);
  }
});

test("six effective heals between pulls are not six no-progress attempts before an emergency",()=>{
  for (const mode of ["paid","miss","zero","wrong","damage","unspent","unverified"]) {
    let uses=20;
    const holds=[];
    const items=[{guid:8,wcid:628,stackSize:1,name:"Healing Kit"}],sent=[];
    const hp={current:72,max:102},stats={vitals:{1:hp,3:{current:56,max:144}}};
    const host={TryGetPlayerInventory:()=>items,GetPlayerId:()=>50,TryGetPlayerStats:()=>stats,
      TryGetObjectIntProperty:(id,k)=>k===92?uses:null,
      UseItemOnTarget(guid,target){sent.push([guid,target]);return true;}};
    const c={bot:{host,combat:{locked:0,underAttack:()=>false}},stats,now:0,
      variant:"adaptive",research:{},memory:{quests:{earlyExit:true}},
      emit(k,e){if(k==="health-hold")holds.push(e);}};
    const supplies=createSupplies({host,now:()=>c.now,log(){}});
    c.bot.vt={support:{supplies}};
    const refresh=provision(c);
    refresh(items,[]);
    for (let i=0;i<7;i++) {
      hp.current=i===6?19:72;
      refresh(items,items);
      supplies.slot.tick({inCombat:true});
      c.now+=500;
      refresh(items,items);
      const fail=i===6 || mode==="miss";
      const amount=mode==="zero"?0:24;
      if(mode!=="unspent") uses--;
      const name=mode==="wrong"?"Other Kit":"Healing Kit";
      const message=fail?"fail to heal yourself":"heal yourself for "+amount+" Health points";
      if (mode!=="unverified") c.supplyMessage("You "+message+". Your "+name+" has "+uses+" uses left.");
      if (!fail && mode!=="damage") hp.current+=amount;
      c.now+=500;
      refresh(items,items);
      c.now+=4000;
    }
    assert.equal(sent.length,7);
    hp.current=14;
    refresh(items,items);
    supplies.slot.tick({inCombat:false});
    assert.equal(sent.length,mode==="paid"?8:7,mode);
    assert.deepEqual(supplies.status().parkedAxes,mode==="paid"?[]:["hp"],mode);
    c.now+=61000;
    refresh(items,items);
    assert.deepEqual(holds.map(e=>e.parked),mode==="paid"?[]:[true,false],mode);
    if (holds.length) assert.ok(holds[1].elapsedMs>=60000);
  }
});

test("a critical withdrawal can retry one parked kit after a verified zero and real stamina recovery",()=>{
  for (const mode of ["retry","one","disabled","attack","fight","busy","wrong","low","missing","changed","dead","calm"]) {
    let uses=14;
    const items=[{guid:8,wcid:628,stackSize:1,name:"Healing Kit"}],sent=[];
    const hp={current:32,max:146},st={current:1,max:211};
    const stats={vitals:{1:hp,3:st}};
    const host={TryGetPlayerInventory:()=>items,GetPlayerId:()=>50,TryGetPlayerStats:()=>stats,
      TryGetObjectIntProperty:(id,k)=>k===92?uses:null,
      UseItemOnTarget(guid,target){sent.push([guid,target]);return true;}};
    const c={bot:{host,combat:{locked:0,underAttack:()=>mode==="attack"}},stats,now:0,
      variant:"adaptive",memory:{withdrawing:mode!=="calm"},emit(){}};
    const options={getValue:k=>k==="EmergencyHealOn"?mode!=="disabled":undefined};
    const supplies=createSupplies({host,options,now:()=>c.now,log(){}});
    c.bot.vt={support:{supplies}};
    const refresh=provision(c),quiet={inCombat:false};
    refresh(items,[]);
    for (let i=0;i<7;i++) {
      supplies.slot.tick(quiet);
      c.now+=500;
      refresh(items,items);
      const last=i===6;
      if (!last || mode!=="missing") uses--;
      const kit=last && mode==="wrong"?"Other Kit":"Healing Kit";
      c.supplyMessage("You heal yourself for 0 Health points. Your "+kit+" has "+(13-i)+" uses left.");
      if (last) st.current=0;
      c.now+=500;
      refresh(items,items);
      c.now+=4000;
    }
    assert.equal(sent.length,7);
    assert.deepEqual(supplies.status().parkedAxes,["hp"]);
    c.now+=5000;
    st.current=mode==="one"?1:mode==="low"?7:10;
    hp.current=12;
    if (mode==="changed") uses--;
    if (mode==="busy") c.memory.pending={kind:"recall"};
    if (mode==="dead") c.memory.recoveringSince=c.now;
    refresh(items,items);
    supplies.slot.tick({inCombat:mode==="fight"});
    assert.equal(sent.length,mode==="retry"?8:7,mode);
    if (mode==="retry") {
      assert.equal(supplies.status().lastAction.retryAfterZero,true);
      assert.deepEqual(sent.at(-1),[8,50]);
      c.now+=5000;
      supplies.slot.tick(quiet);
      assert.equal(sent.length,8);
      assert.deepEqual(supplies.status().parkedAxes,["hp"]);
    }
  }
});

test("different healing kits become available after the old one is depleted without saving profile entries", () => {
  const offered = [];
  const supplies = { setSessionItems(rows) { offered.push(rows); }, status: () => ({}) };
  const ctx = { memory: {}, stats, bot: { host: {}, vt: { support: { supplies } } } };
  const refresh = provision(ctx);
  const kit = { guid: 67, wcid: 628, stackSize: 1 };
  const adept = { guid: 78, wcid: 629, stackSize: 1, name: "Adept Healing Kit" };
  refresh([kit], []);
  refresh([], [kit]);
  refresh([adept], []);
  assert.deepEqual(offered, [[{ guid: 67, wcid: 628, type: "HealthKit" }], [],
    [{ guid: 78, wcid: 629, type: "HealthKit" }]]);
});

test("milestones distinguish useful work, motion with no progress and XP spending", () => {
  const m = freshMemory(1);
  const tick = (dt, xp = 0) => observe(m, { ...stats, totalXp: xp }, dt, () => {});
  tick(0);
  tick(120000);
  assert.equal(stage(m), "replan");
  progress(m, false);
  tick(180000);
  assert.equal(stage(m), "relocate");
  tick(600000);
  assert.equal(stage(m), "diagnose");
  assert.equal(m.metrics.stalledMs, 780000);
  tick(500, 1024);
  tick(500, 1024);
  assert.equal(stage(m), "work");
  assert.equal(m.metrics.xp, 1024);
  assert.equal(m.metrics.firstXpMs, 900500);
});

test("a dry site loses utility, three failures park it, and death leaves alternatives", () => {
  const m = freshMemory(2);
  const a = { key: "a", priority: 10, reward: 20, distance: 40 };
  const b = { ...a, key: "b", distance: 50 };
  assert.ok(utility(a, m, true) > utility(b, m, true));
  record(m, "a", "dry", 4000);
  assert.ok(utility(a, m, true) < utility(b, m, true));
  record(m, "a", "blocked", 5000);
  record(m, "a", "blocked", 5000);
  assert.equal(utility(a, m, true), -Infinity);
  m.elapsed += 121000;
  record(m, "b", "death", 6000);
  assert.ok(utility(a, m, true) > utility(b, m, true));
});

test("real Academy geometry uses negative local Y, a door, and a lateral recovery", () => {
  const door = 0x860201b4;
  const graph = new Map([
    [pose.objCellId, { pos: { x: 25738, y: 354, z: 0 }, neighbors: [door] }],
    [door, { pos: { x: 25743, y: 354, z: 0 }, neighbors: [pose.objCellId] }],
  ]);
  const g = { objCellId: door, x: 15, y: -30, z: 0, kind: "scout" };
  const [first] = route(graph, pose, g);
  assert.equal(first.y, -30);
  const a = sidestep(pose, first, 0);
  const b = sidestep(pose, first, 1);
  assert.equal(a.lb, pose.objCellId);
  assert.ok(a.y > pose.y && b.y < pose.y);
  assert.equal(route(graph, pose, { ...g, objCellId: door + 1 }), null);
  assert.equal(distance(pose, { ...pose, objCellId: 0x870201ad, x: pose.x - 192 }), 0);
});

test("stationary indoor retries replace only their own blocked waypoint, trying both sides then backing up",()=>{
  const p={objCellId:0x028401bd,x:50.669,y:-31.787,z:-6};
  const leg={lb:0x028401bc,x:53.28,y:-30.14,z:-6};
  const door={lb:0x028401c1,x:55,y:-30,z:-6,passage:{guid:458}};
  const route=[leg,door], back={...p,x:p.x-2};
  for (const footsteps of [[],[back,p]]) {
    const a=indoorSidestep(p,route,0,null,footsteps);
    const b=indoorSidestep(p,a.legs,1,a,[p]);
    const c=indoorSidestep(p,b.legs,2,b,[p]);
    for (const trial of [a,b,c]) {
      assert.deepEqual(trial.legs,[trial.hop,leg,door]);
      assert.equal(trial.legs[2],door);
    }
    assert.ok(Math.hypot(a.hop.x-b.hop.x,a.hop.y-b.hop.y)>4.9);
    assert.ok(c.hop.x<p.x);
    if (footsteps.length) assert.equal(c.hop.x,back.x);
    else assert.ok(c.hop.y<p.y);
    // A real move, a newly calculated path or a different cell
    // invalidates the replacement, even with the same coordinates.
    for (const [here,legs] of [[{...p,x:p.x+1},a.legs],[p,[{...a.hop},leg,door]],
      [{...p,objCellId:leg.lb},a.legs],[p,[a.hop,{...leg},door]]]) {
      const fresh=indoorSidestep(here,legs,1,a,[here]);
      assert.equal(fresh.count,1);
      assert.deepEqual(fresh.legs.slice(1),legs);
    }
    assert.equal(indoorSidestep({...p,objCellId:0x02840001},route,0),undefined);
  }
});

test("a consumed indoor sidestep keeps its retry sequence after small drift",()=>{
  const p={objCellId:0x028401bd,x:50.669,y:-31.787,z:-6};
  const leg={lb:0x028401bc,x:53.28,y:-30.14,z:-6};
  const door={lb:0x028401c1,x:55,y:-30,z:-6,passage:{guid:458}};
  const route=[leg,door];
  const first=indoorSidestep(p,route,0,null,[]);
  // The router can retire a temporary hop and the body can drift < 1 m
  // before the next stall check. That is still the same failed stop.
  const drifted={...p,x:p.x+.6};
  const second=indoorSidestep(drifted,first.legs,1,first,[drifted]);
  assert.equal(second.count,2);
  assert.equal(second.next,leg);
  assert.ok(Math.hypot(first.hop.x-second.hop.x,first.hop.y-second.hop.y)>4.9);
  const afterHop={...drifted,x:drifted.x+.3};
  const third=indoorSidestep(afterHop,second.legs.slice(1),2,second,[afterHop]);
  assert.equal(third.count,3);
  assert.deepEqual(third.legs.slice(1),[leg,door]);
  assert.ok(third.hop.x<afterHop.x);
});

test("productive areas need two recent outdoor kills, absence, a dry spell and a safe return", () => {
  const memory = freshMemory(17);
  const from = { objCellId: 0x33d9000a, x: 35, y: 34, z: 52 };
  const site = { ...from, objCellId: 0x33d90022, x: 110 };
  const ctx = { memory, pose: from, stats, atlas: [], items: [], live: [], adaptive: true };
  const grounds = memory.grounds = {};
  visit(grounds, site, 13000, 1);
  visit(grounds, pose, 14000, 2);
  assert.deepEqual(productiveAreas(grounds, from, 122000), []);
  visit(grounds, { ...site, x: 112 }, 18000, 1);
  assert.equal(Object.keys(grounds).length, 1);
  memory.elapsed = 119999;
  assert.ok(!goals(ctx).some(g => g.kind === "revisit"));
  memory.elapsed++;
  const [g] = goals(ctx);
  assert.equal(g.kind, "revisit");
  assert.equal(g.x, 112);
  assert.equal(g.guid, undefined);
  assert.equal(route(null, from, g)[0].lb, site.objCellId);
  assert.ok(!goals({ ...ctx, adaptive: false }).some(g => g.kind === "revisit"));
  assert.ok(!goals({ ...ctx, pose }).some(g => g.kind === "revisit"));
  assert.ok(!goals({ ...ctx, pose: { ...from, objCellId: 0x35d9000a } }).some(g => g.kind === "revisit"));
  memory.danger = { pose: site, until: 120001 };
  assert.ok(!goals(ctx).some(g => g.kind === "revisit"));
  memory.elapsed++;
  assert.equal(goals(ctx)[0].kind, "revisit");
  visit(grounds, site, memory.elapsed);
  assert.ok(!goals(ctx).some(g => g.kind === "revisit"));
  assert.equal(productiveAreas(grounds, from, 181000).length, 1);
  assert.deepEqual(productiveAreas(grounds, from, 3613001), []);
});

test("autonomous revisits outgrow low patches while keeping local mixed and unknown areas", () => {
  const memory=freshMemory(17);
  memory.quests.earlyExit=true;
  memory.elapsed=150000;
  const from={objCellId:0x33d9000a,x:35,y:34,z:52};
  const patch={...from,objCellId:0x33d90022,x:110};
  visit(memory.grounds={},patch,18000,2);
  const here=[51*192+110,217*192+34];
  const recent=[{at:11000,wcid:1,here},{at:18000,wcid:2,here}];
  memory.prospects={recent};
  const facts=new Map([[1,{kind:"creature",level:8}],[2,{kind:"creature",level:8}],
    [3,{kind:"creature",level:15}]]);
  const ctx={memory,pose:from,stats:{...stats,level:18},atlas:[],items:[],live:[],facts,adaptive:true,autonomous:true};
  const returns=()=>goals(ctx).some(g=>g.kind==="revisit");
  assert.equal(returns(),false);
  recent.push({at:19000,wcid:3,here:[here[0]+49,here[1]]});
  assert.equal(returns(),false);
  recent.at(-1).here=here;
  assert.equal(returns(),true);
  recent.pop();
  ctx.stats.level=12;
  assert.equal(returns(),true);
  ctx.stats.level=18;
  ctx.autonomous=false;
  assert.equal(returns(),true);
  ctx.autonomous=true;
  facts.delete(2);
  assert.equal(returns(),true);
});

test("replays never carry kills across an arrival, a death, or a partial session", () => {
  const street = { objCellId: 0x33d9000a, x: 35, y: 34, z: 52 };
  const row = (type, data = {}) => ({ type, data: JSON.stringify(data) });
  const kill = kills => row("activity", { kills });
  const here = at => row("sample", { at, hp: 50, pose: street });
  const rows = [kill(123), here(1000), kill(124), row("death"), here(2000),
    kill(125), row("arrival"), here(3000), row("session"), kill(1), here(4000),
    kill(1), here(5000)];
  const [area] = Object.values(replayGrounds(rows));
  assert.equal(area.previous, undefined);
  assert.equal(area.last, 4000);
  assert.equal(area.visited, 5000);
  const grounds = replayGrounds([...rows, row("session"), kill(1), here(7000)]);
  assert.equal(productiveAreas(grounds, street, 68000).length, 1);
});

test("Holtburg's two-rabbit loop tightens only the next acquisition on the current walk", () => {
  const memory = freshMemory(1);
  memory.quests.earlyExit = true;
  memory.lastXp = 300;
  const pose = { objCellId: 0xa8b40006, x: 30, y: 50, z: 0 };
  const host = { snap: { pose }, TryGetPlayerInventory: () => [], NearbyGuids: () => [7],
    ObjectIsPlayer: () => false, TryGetObjectPosition: () => ({ ...pose, x: 39, y: 55 }),
    TryGetObjectDescFlags: () => 0, TryGetObjectIntProperty: () => 16, ObjectIsAttackable: () => true,
    TryGetTargetHealthFraction: () => 1, TryGetObjectName: () => "Black Rabbit", TryGetObjectWcid: () => 2566 };
  const combat = { kills: 0, locked: 0, underAttack: () => false };
  const bot = { host, combat, router: {}, kernel: { aux: { slots: [] } } };
  const events = [];
  const c = { bot, memory, stats, variant: "adaptive", now: 0, requestFact() {}, emit(type, data) { events.push({ type, ...data }); } };
  drive(c);
  c.goal = { ...pose, x: 20, y: 49, key: "hunt:2566:1344,1444", kind: "hunt", guid: 6, initialKills: 0 };
  for (const [at, lock] of [[0,7],[1300,0],[2200,7],[3600,0],[5300,7],[5900,7]]) {
    memory.elapsed = c.now = at;
    combat.locked = lock;
    host.snap.pose = { ...pose, y: 50 + Math.floor(at / 2200) };
    c.observe();
    assert.equal(combat.acquireRangeFn(40), 12);
  }
  assert.equal(events.filter(e => e.type === "repeated-pull").length, 1);
  assert.equal(memory.objective, null);
  combat.locked = 0;
  assert.equal(combat.acquireRangeFn(40), 5);
  assert.equal(combat.acquireRangeFn(3), 3);
  c.goal = { ...pose, kind: "hunt", guid: 7 };
  assert.equal(combat.acquireRangeFn(40), 12);
  c.detach();
});

test("withdrawal releases an existing loot walk even after another movement reflex took over", async () => {
  const { fieldWithdrawal } = await import("../rynth/cybernetic/recovery.js");
  const hp = { current: 24, max: 120 };
  const here = { ...pose, objCellId: 0x33d9000a };
  for (const [state, action, stopped] of [["APPROACH", "Loot", 1], ["APPROACH", "Unwedge", 0],
    ["APPROACH", "Combat", 0], ["OPEN", "Loot", 0], ["LOOT", "Loot", 0]]) {
    let stops = 0, closes = 0;
    const host = { onEvent() {}, GetGroundContainerId: () => state === "LOOT" ? 51 : 0,
      StopCompletely() { stops++; }, CloseContainer() { closes++; } };
    const loot = new RynthLootLoop(host, { log() {} });
    Object.assign(loot, { state, corpse: 51, items: [40], _openRetryAt: 9000 });
    const bot = { loot, combat: { kills: 0, locked: action === "Combat" ? 3 : 0 }, kernel: { action } };
    const receipts = [];
    const c = { bot, memory: freshMemory(1), now: 100, emit: (type, e) => receipts.push([type, e.state]) };
    const withdrawal = fieldWithdrawal(c);
    assert.equal(withdrawal.observe(here, hp, true, true), true);
    assert.equal(loot.state, "SCAN");
    assert.equal(loot._openRetryAt, 0);
    assert.equal(loot.looted.has(51), false);
    assert.deepEqual(loot.items, []);
    assert.equal(stops, stopped);
    assert.equal(closes, state === "LOOT" ? 1 : 0);
    assert.equal(withdrawal.clearing(), action !== "Combat");
    withdrawal.observe(here, hp, true, true);
    assert.deepEqual(receipts.filter(([k]) => k === "retreat-loot"), [["retreat-loot", state]]);
  }
});

test("withdrawal preserves an issued pickup, then yields as soon as confirmation arrives", async () => {
  const { fieldWithdrawal } = await import("../rynth/cybernetic/recovery.js");
  const here = { ...pose, objCellId: 0x33d9000a };
  const host = { onEvent() {}, IsPlayerReady: () => true,
    TryGetPlayerInventory: () => [{ guid: 17 }] };
  const loot = new RynthLootLoop(host, { log() {} });
  Object.assign(loot, { state: "CONFIRM", pendingItem: 17, corpse: 44 });
  const c = { bot: { loot, combat: { kills: 0 }, kernel: { action: "Loot" } },
    memory: freshMemory(1), now: 0, emit() {} };
  const w = fieldWithdrawal(c);
  const observe = current => w.observe(here, { current, max: 120 }, true, true);
  assert.equal(observe(24), true);
  assert.equal(loot.pendingItem, 17);
  assert.equal(loot.state, "CONFIRM");
  c.now = 4500;
  loot.tick();
  assert.equal(loot.lootedCount, 1);
  assert.equal(loot.state, "LOOT");
  assert.equal(observe(19), true);
  assert.equal(loot.state, "SCAN");
  assert.equal(w.clearing(), true);
  loot.state = "APPROACH";
  assert.equal(observe(48), false);
  assert.equal(loot.state, "APPROACH");
});

test("a wounded character keeps an active lock, cancels a fresh hunt and recovers before resuming", () => {
  const memory = freshMemory(15);
  memory.lastXp = 200;
  memory.quests.earlyExit = true;
  const from = { objCellId: 0x33d9000a, x: 35, y: 34, z: 52 };
  const hp = { current: 2, max: 90 };
  const host = { snap: { pose: from }, TryGetPlayerInventory: () => [], NearbyGuids: () => [],
    TryGetPackRoom: () => null };
  const router = { follow(legs) { this.route = legs; this.leg = 0; this.state = "WALK"; },
    cancel() { this.state = "IDLE"; } };
  const bot = { host, combat: { kills: 0, locked: 5 }, loot: {}, router, kernel: { aux: { slots: [] } } };
  const events = [];
  const ctx = { bot, memory, stats: { ...stats, vitals: { 1: hp } }, variant: "adaptive",
    now: 0, emit(type) { events.push(type); } };
  drive(ctx);
  ctx.goal = { ...from, key: "hunt:22:field", kind: "hunt", start: 0, initialKills: 0, initialXp: 200 };
  ctx.observe();
  assert.equal(ctx.goal.kind, "hunt");
  assert.equal(bot.combat.acquireRangeFn(24), 4);
  assert.equal(bot.loot.deferNewCorpses, true);
  ctx.now = memory.elapsed = 5500;
  bot.combat.locked = 0;
  hp.current = 23;
  ctx.observe();
  assert.equal(ctx.goal, null);
  bot.kernel.aux.slots[0].tick();
  assert.equal(ctx.goal.kind, "scout");
  assert.equal(bot.combat.acquireRangeFn(24), 0);
  ctx.now = memory.elapsed = 8499;
  assert.equal(bot.combat.acquireRangeFn(24), 0);
  ctx.now = memory.elapsed = 8500;
  assert.equal(bot.combat.acquireRangeFn(24), 4);
  ctx.observe();
  assert.equal(ctx.goal.kind, "scout");
  hp.current = 32;
  ctx.observe();
  assert.equal(bot.combat.acquireRangeFn(24), 5);
  assert.equal(bot.loot.deferNewCorpses, false);
  assert.deepEqual(events.filter(t => t.startsWith("retreat")), ["retreat", "retreat-end"]);
  ctx.detach();
});

test("the field planner separates stamina recovery from a seated health trial and stands on preemption", () => {
  const saved = globalThis.__hbSceneWasm;
  let word = 0;
  globalThis.__hbSceneWasm = { castArbitrationDiag: () => word };
  try {
    for (const mode of ["stamina", "health", "preempt"]) {
      const memory = freshMemory(23);
      memory.quests.earlyExit = true;
      memory.lastXp = 200;
      memory.level = 5;
      memory.restStudy = { standing: { n: 1, rate: 2 }, sitting: { n: 0 } };
      const from = { objCellId: 0x33d9000a, x: 35, y: 34, z: 52 };
      const keys = [], events = [];
      const hp = { current: mode === "stamina" ? 90 : 18, max: 100 };
      const stamina = { current: mode === "stamina" ? 0 : 75, max: 100 };
      word = 0;
      const host = { snap: { pose: from, combatMode: 1 }, TryGetPlayerInventory: () => [], NearbyGuids: () => [],
        nearbyRangeM: 60, TryGetPackRoom: () => null,
        s: { handleKeyAction(action) { keys.push(action); word = action === 0x10000096 ? 0x130030 : 0; } } };
      const bot = { host, combat: { kills: 0, locked: 0, underAttack: () => false }, router: {}, kernel: { aux: { slots: [] } } };
      const ctx = { bot, memory, stats: { ...stats, vitals: { 1: hp, 3: stamina } }, variant: "adaptive", now: 0,
        research: { grounds: [], offers: [], evidence: [], listed: {}, supplies: [] },
        emit(type, data) { events.push({ type, ...data }); ctx.researchEvent?.(type, data); } };
      drive(ctx);
      const step = dt => { ctx.now = memory.elapsed += dt; ctx.observe(); };
      step(0);
      if (mode === "stamina") assert.equal(bot.combat.acquireRangeFn(24), 0);
      step(5500);
      const slot = bot.kernel.aux.slots[0];
      slot.tick();
      assert.deepEqual(events.filter(e => e.type === "error"), []);
      assert.equal(ctx.goal?.key, mode === "stamina" ? "recover::stamina" : "recover::field");
      assert.deepEqual(keys, mode === "stamina" ? [] : [0x10000096]);
      step(500);
      if (mode === "preempt") slot.onLeave("Combat");
      if (mode === "stamina") {
        stamina.current = 10;
        step(500);
        assert.ok(ctx.goal.conserve);
        assert.equal(bot.combat.acquireRangeFn(24), 4);
        stamina.current = 20;
        step(500);
        assert.equal(events.find(e => e.type === "stamina-rest").change, 20);
        assert.equal(events.find(e => e.type === "fatigue-end").reason, "recovered");
        assert.equal(bot.combat.acquireRangeFn(24), 12);
      } else {
        hp.current += 5;
        for (let n = 0; n < 59; n++) step(500);
        const result = events.find(e => e.type === "rest-result");
        assert.equal(result.measured, mode === "health");
        assert.equal(memory.restStudy.sitting.n, mode === "health" ? 1 : 0);
        assert.deepEqual(keys, [0x10000096, 0x10000094]);
      }
      assert.equal(ctx.goal, null);
      ctx.detach();
    }
  } finally {
    if (saved === undefined) delete globalThis.__hbSceneWasm;
    else globalThis.__hbSceneWasm = saved;
  }
});

test("a bounded rest survives XP replans while its own observer can still interrupt it", () => {
  for (const state of ["replan", "relocate", "diagnose", "overdue"]) {
    const memory = freshMemory(23);
    memory.quests.earlyExit = true;
    memory.withdrawing = true;
    const from = { objCellId: 0x33d9000a, x: 35, y: 34, z: 52 };
    const host = { snap: { pose: from }, TryGetPlayerInventory: () => [], NearbyGuids: () => [],
      nearbyRangeM: 60, TryGetPackRoom: () => null };
    const bot = { host, combat: { kills: 0, locked: 0, underAttack: () => false }, router: {}, kernel: { aux: { slots: [] } } };
    const events = [];
    const ctx = { bot, memory, stats: { ...stats, vitals: { 1: { current: 23, max: 90 } } },
      variant: "adaptive", now: state === "overdue" ? 33000 : 15000, emit(k, e) { events.push([k,e]); } };
    drive(ctx);
    ctx.goal = { ...from, key: "recover::field", kind: "recover", start: 0, initialHp: 22, initialXp: 0 };
    ctx.escalate(state === "overdue" ? "replan" : state);
    if (state === "replan" || state === "relocate") {
      assert.equal(ctx.goal.kind, "recover");
      assert.equal(memory.exploreUntil, undefined);
      assert.equal(events.at(-1)[0], "continue-rest");
      ctx.observe();
      bot.combat.underAttack = () => true;
      ctx.observe();
      assert.equal(events.find(([k]) => k === "rest-result")[1].outcome, "superseded");
    }
    assert.equal(ctx.goal, null);
    ctx.detach();
  }
});

test("a return is a travel goal, only a nearby kill with XP credits the visit", () => {
  const from = { objCellId: 0x33d9000a, x: 35, y: 34, z: 52 };
  const site = { ...from, objCellId: 0x33d90022, x: 110 };
  for (const [delta, kills, reward, outcome] of [
    [0, 0, 0, "dry"], [0, 1, 0, "dry"], [0, 0, 100, "dry"],
    [63, 1, 100, "superseded"], [19, 1, 100, "success"],
  ]) {
    const memory = freshMemory(15);
    memory.lastXp = 200;
    memory.elapsed = 120001;
    memory.exploreUntil = 140000;
    visit(memory.grounds = {}, site, 0, 2);
    const events = [];
    const router = { follow(legs) { this.route = legs; this.leg = 0; this.state = "WALK"; },
      cancel() { this.state = "IDLE"; } };
    const host = { snap: { pose: from }, TryGetPlayerInventory: () => [], NearbyGuids: () => [],
      TryGetPackRoom: () => null };
    const bot = { host, combat: { kills: 0 }, router, kernel: { aux: { slots: [] } } };
    const ctx = { bot, memory, stats, variant: "adaptive", now: memory.elapsed, emit(type, e) { events.push([type, e]); } };
    drive(ctx);
    ctx.observe();
    const slot = bot.kernel.aux.slots[0];
    slot.tick();
    assert.equal(ctx.goal?.kind, "revisit", JSON.stringify(events));
    const key = ctx.goal.key;
    assert.equal(events.find(([type]) => type === "decision")[1].source, "history");
    assert.equal(memory.exploreUntil, 0);
    host.snap.pose = { ...site, x: site.x - delta };
    memory.metrics.kills += kills;
    memory.lastXp += reward;
    memory.elapsed = ctx.now += 5000;
    slot.tick();
    assert.equal(memory.places[key].outcome, outcome);
    assert.equal(memory.progress, 0);
    if (outcome !== "success") assert.equal(memory.cooldown[key], ctx.now + 180000);
    assert.equal(memory.pending, null);
    ctx.detach();
  }
});

test("after five unproductive minutes retrace the actual walk, discarding loops and discontinuities", () => {
  const m = freshMemory(1);
  const street = { objCellId: 0x33d9000a, x: 35, y: 34, z: 52 };
  const corner = { ...street, x: 45 };
  const end = { ...corner, y: 65, objCellId: 0x33d9000b };
  const rows = [street, corner, { ...corner, y: 39 }, corner, end].map((p, i) => ({
    type: "sample", data: JSON.stringify({ at: i * 5000, pose: p }),
  }));
  assert.equal(replayTrail(rows.slice(2), 0), null);
  assert.equal(replayTrail([...rows, { type: "arrival" }], 0), null);
  assert.equal(replayTrail([...rows, { type: "death" }], 0), null);
  m.trail = replayTrail(rows, 0);
  assert.deepEqual(m.trail, [street, corner, end]);
  const ctx = { memory: m, pose: end, stats, atlas: [], items: [], live: [], adaptive: true };
  m.elapsed = 299999;
  assert.ok(!goals(ctx).some(g => g.kind === "retrace"));
  m.elapsed++;
  const [g] = goals(ctx);
  assert.equal(g.kind, "retrace");
  assert.deepEqual(route(null, end, g).map(l => l.x), [45, 35]);
  assert.equal(m.progress, 0);
  assert.ok(!goals({ ...ctx, adaptive: false }).some(g => g.kind === "retrace"));
  assert.equal(trace(m.trail, { ...end, y: 134 }), null);
  assert.equal(trace(null, pose, true), null);
  assert.deepEqual(trace(m.trail, end, true), [end]);
});

test("a final XP receipt after withdrawal starts cannot recreate a retired trail", () => {
  const memory = freshMemory(15);
  const from = { objCellId: 0x33d9000a, x: 35, y: 34, z: 52 };
  memory.quests.earlyExit = true;
  memory.lastXp = 30;
  memory.trail = [from];
  const hp = { current: 20, max: 100 };
  const host = { snap: { pose: from }, TryGetPlayerInventory: () => [], NearbyGuids: () => [] };
  const bot = { host, combat: { kills: 0 }, router: {}, kernel: { aux: { slots: [] } } };
  const events = [];
  const ctx = { bot, memory, stats:{ ...stats, vitals:{ 1:hp } }, variant:"adaptive",
    get now() { return memory.elapsed; }, emit(t) { events.push(t); } };
  drive(ctx);
  memory.elapsed = 10000;
  ctx.observe();
  assert.equal(memory.trail,null);
  memory.elapsed += 13000;
  memory.metrics.lastXpMs = memory.elapsed;
  memory.lastXp += 1040;
  ctx.observe();
  assert.ok(events.includes("retreat-xp"));
  assert.equal(memory.trail,null);
  memory.elapsed += 540000;
  hp.current = 35;
  ctx.observe();
  assert.equal(memory.trail,null);
  memory.elapsed++;
  memory.metrics.lastXpMs = memory.elapsed;
  memory.lastXp += 1040;
  ctx.observe();
  assert.deepEqual(memory.trail,[from]);
  ctx.detach();
});

test("an empty retrace is used once and never consumes a newer earned trail", () => {
  for (const earned of [true, false]) {
    const memory = freshMemory(15);
    const from = { objCellId: 0x33d9000a, x: 35, y: 34, z: 52 };
    const old = [from, { ...from, x: 60 }];
    memory.trail = earned ? [from] : old;
    memory.quests.earlyExit = true;
    memory.lastXp = earned ? 32 : 30;
    const host = { snap: { pose: from }, TryGetPlayerInventory: () => [], NearbyGuids: () => [] };
    const bot = { host, combat: { kills: 0 }, movementClaimed: () => false, router: {}, kernel: { aux: { slots: [] } } };
    const events = [];
    const ctx = { bot, memory, stats, variant: "adaptive", now: 400000, emit(t,d) { events.push([t,d]); } };
    drive(ctx);
    ctx.goal = { ...from, key: "retrace::1,1", kind: "retrace", trail: old, start: 399000, initialXp: 30 };
    bot.kernel.aux.slots[0].tick();
    assert.equal(events.find(([k]) => k === "outcome")[1].outcome, earned ? "success" : "dry");
    assert.deepEqual(memory.trail, earned ? [from] : null);
    ctx.detach();
  }
});

test("a closing merchant reroute can finish and remembers the door it really tried", () => {
  const memory = freshMemory(1);
  const pose = { objCellId:0xa9b40036,x:156.66,y:139.61,z:66 };
  const shop = { ...pose, objCellId:0xa9b40117, x:157.19, y:135.3, z:66.12 };
  const tried = { ...pose,x:146.78,y:129.86 };
  memory.elapsed = 120000;
  memory.lastXp = 500;
  const bot = { host:{snap:{pose}},combat:{kills:0},router:{},kernel:{aux:{slots:[]}} };
  const events = [];
  const c = { bot,memory,stats,variant:"adaptive",get now(){return memory.elapsed;},emit(name){events.push(name);} };
  drive(c);
  const key = "shop:716:2847146263";
  c.goal = { ...shop,key,kind:"shop",distance:199,start:56599,initialXp:500,reroutedAt:111000,
    entrance:{...pose,x:161.48,y:135.68},triedEntrance:tried };
  c.escalate("replan");
  assert.ok(c.goal);
  assert.ok(events.includes("continue-shop"));
  memory.elapsed += 21000;
  c.escalate("replan");
  assert.equal(c.goal,null);
  assert.deepEqual(memory.places[key].failedEntrance,{ ...tried,at:memory.elapsed });
  assert.equal(memory.progress,0);
  c.detach();
});

test("the five-minute timer preserves the Sanamar approach only while closing in", () => {
  for (const x of [36, 89]) {
    const pose = { objCellId: 0x33d9000a, x, y: 34, z: 52 };
    const memory = freshMemory(1);
    memory.elapsed = 300000;
    memory.lastXp = 500;
    const bot = { host: { snap: { pose } }, combat: { kills: 0 }, router: {}, kernel: { aux: { slots: [] } } };
    const events = [];
    const ctx = { bot, memory, stats, variant: "adaptive", now: memory.elapsed, emit(name) { events.push(name); } };
    drive(ctx);
    ctx.goal = { ...pose, x: 120, distance: 84, key: "revisit::410,1740", kind: "revisit",
      start: 287000, initialXp: 500 };
    ctx.escalate("relocate");
    assert.equal(!!ctx.goal, x === 89);
    assert.equal(events.includes("continue-return"), x === 89);
    assert.equal(memory.progress, 0);
    ctx.detach();
  }
});

test("long outdoor approaches cross seams in bounded legs, preserving indoor and custom routing", async () => {
  const { approachStep } = await import("../rynth/cybernetic/outdoor.js");
  const from = { objCellId: 0x32d90039, x: 171, y: 20, z: 50 };
  const leg = { lb: 0x34d90001, x: 8, y: 20, z: 20 };
  const first = approachStep(from, leg, () => 47);
  assert.equal(first.lb >>> 16, 0x33d9);
  assert.equal(first.x, 51);
  assert.equal(first.z, 47);
  assert.equal(approachStep(from, { ...leg, lb: 0x33d90019, x: 75 }), undefined); // 96 m
  for (const changes of [{ portal: true }, { stitch: true }, { timeoutMs: 10000 }, { lb: 0x34d90120 }])
    assert.equal(approachStep(from, { ...leg, ...changes }), undefined);
  assert.equal(approachStep(pose, leg), undefined);
});

test("intermediate arrival replans toward the real shop without crediting a visit or resetting the trip limit", () => {
  const from = { objCellId: 0x32d90039, x: 171, y: 20, z: 50 };
  const dest = { objCellId: 0x34d90001, x: 8, y: 20, z: 50 };
  const memory = freshMemory(15);
  memory.quests.earlyExit = true;
  memory.lastXp = 100;
  const router = { follow(legs) { this.route = legs; this.leg = 0; this.state = "WALK"; },
    cancel() { this.state = "IDLE"; } };
  const host = { snap: { pose: from }, TryGetPlayerInventory: () => [], NearbyGuids: () => [],
    TryGetPackRoom: () => null };
  const bot = { host, combat: { kills: 0 }, router, kernel: { aux: { slots: [] } } };
  const events = [];
  const c = { bot, memory, stats, variant: "adaptive", now: 0, emit(type) { events.push(type); } };
  drive(c);
  const key = "shop:7:123,123";
  c.goal = { ...dest, distance: 221, key, kind: "shop", start: 0, initialXp: 100, attempts: 0 };
  const slot = bot.kernel.aux.slots[0];
  c.observe();
  slot.tick();
  for (let n = 1; n <= 2; n++) {
    const step = router.route[0];
    assert.equal(c.goal.approachStep, step);
    host.snap.pose = { ...step, objCellId: step.lb };
    router.state = "DONE";
    memory.elapsed = c.now = n * 17000;
    c.observe();
    slot.tick();
    assert.equal(c.goal.start, 0);
    assert.equal(router.state, "WALK");
    assert.equal(memory.places[key], undefined);
  }
  assert.equal(router.route[0].lb, dest.objCellId);
  assert.equal(events.filter(t => t === "approach-step").length, 2);
  memory.elapsed = c.now = 120001;
  slot.tick();
  assert.equal(memory.places[key].outcome, "timeout");
  c.detach();
});

test("a short final approach to the blacksmith can finish across the two-minute replan", () => {
  for (const [y, duration, stage, keep] of [
    [40.76, 38209, "replan", true], [90, 38209, "replan", false], [68, 20200, "replan", true],
    [40.76, 60000, "replan", false], [40.76, 38209, "relocate", false],
  ]) {
    const pose = { objCellId: 0x32d90032, x: 157.05, y, z: 52 };
    const memory = freshMemory(1);
    memory.elapsed = stage === "replan" ? 120000 : 300000;
    memory.lastXp = 108468;
    const bot = { host: { snap: { pose } }, combat: { kills: 0 }, router: {}, kernel: { aux: { slots: [] } } };
    const events = [];
    const ctx = { bot, memory, stats, variant: "adaptive", now: memory.elapsed, emit(name) { events.push(name); } };
    drive(ctx);
    ctx.goal = { ...pose, x: 157.08, y: 30.75, distance: 99.1, key: "shop:30040:406,1737",
      kind: "shop", start: memory.elapsed - duration, initialXp: memory.lastXp };
    ctx.escalate(stage);
    assert.equal(!!ctx.goal, keep);
    assert.equal(events.includes("continue-shop"), keep);
    assert.equal(memory.progress, 0);
    ctx.detach();
  }
});

test("live evidence wins over duplicate placements and a token changes the goal", () => {
  const m = freshMemory(3);
  const golem = { ...pose, objCellId: 0x8602023a, name: "Sparring Golem", kind: "creature", wcid: 12698, x: 60 };
  const master = { ...golem, name: "Training Master", kind: "npc", wcid: 29320, x: 56 };
  const context = { pose, memory: m, stats, live: [{ ...golem, guid: 12 }], atlas: [golem, master], items: [] };
  const ranked = goals(context);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].guid, 12);
  context.items = [{ guid: 17, wcid: 12709 }];
  const [goal] = goals(context);
  assert.equal(goal.kind, "give");
  assert.equal(goal.guid, undefined);
  assert.equal(goal.item, 17);
});

test("silent rejection times out and cannot replay a spend after a checkpoint", () => {
  const m = freshMemory(1);
  const s = { ...stats, unspentXp: 40, skills: {
    44: { ranks: 0, training: 3, nextCost: 23 }, 6: { ranks: 1, training: 1, nextCost: 10 },
  } };
  const events = [];
  let sends = 0;
  const h = { snap: {}, RaiseSkill: () => ++sends, releaseItemAction() {} };
  const ctx = { memory: m, bot: { host: h }, stats: s, get now() { return this.memory.elapsed; },
    emit: type => events.push(type) };
  const tx = transactions(ctx);
  const order = { kind: "raise", ...advancement(s, m) };
  assert.equal(order.id, 44);
  tx.issue(order);
  m.elapsed = 5000;
  tx.reconcile(pose, []);
  const restored = { ...ctx, memory: structuredClone(m), now: 5500 };
  const resumed = transactions(restored);
  resumed.issue(order);
  assert.equal(sends, 1);
  m.elapsed = 9000;
  tx.reconcile(pose, []);
  assert.deepEqual(events, ["issue", "unconfirmed"]);
  assert.equal(advancement(s, m), undefined);
  s.skills[44].ranks = 1;
  resumed.reconcile(pose, []);
  assert.equal(restored.memory.metrics.raises, 1);
  assert.equal(restored.memory.pending, null);
});

test("a turn-in requires removal and evidence of reward, doors require physics change", () => {
  const p = { kind: "give", item: 42, before: 24 };
  const paid = { stats: { totalXp: 1024 }, items: [] };
  assert.equal(confirmed(p, { ...paid, items: [{ guid: 42 }] }), false);
  assert.equal(confirmed(p, { ...paid, stats }), false);
  assert.equal(confirmed(p, paid), true);
  for (const state of [65560, 65564])
    assert.equal(confirmed({ kind: "door" }, { host: { TryGetObjectState: () => state } }), state === 65564);
});

test("campaign reconnect installs its range before the heartbeat and before the first sheet",async t=>{
  const memory=freshMemory(5);
  memory.quests.earlyExit=true;
  memory.level=29;
  let listeners;
  t.mock.method(RynthWebHost.prototype,"start",function(){ listeners=this._onTick.length; });
  const bot=await createGrindBot({},{controller:"cybernetic",vt:false,campaign:{memory,
    research:{grounds:[],creatureLevels:{29298:8}}}});
  t.after(()=>bot.stop());
  bot.host.snap={pose:{...pose,objCellId:0x2de00006}};
  assert.equal(bot.cybernetic.stats,undefined);
  assert.equal(bot.combat._perimeterM(),2.5);
  assert.equal(bot.combat.acquireRangeFn(1),1);
  bot.combat.underAttack=()=>true;
  assert.equal(bot.combat.acquireRangeFn(40),12);
  bot.host.snap.pose=pose;
  assert.equal(bot.combat.acquireRangeFn(40),3.5);
  assert.equal(listeners,bot.host._onTick.length);
});

test("cybernetic mode wins over AI configuration and persisted credentials", async t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let probes = 0;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem(key) {
      if (key === "holtburger_ai_key_v1") { probes++; return "mock-key"; }
      return null;
    },
  } });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  });
  const saved = globalThis.Worker;
  globalThis.Worker = class { postMessage() {} terminate() {} };
  t.after(() => { globalThis.Worker = saved; });
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => { calls.push(url); throw Error("unexpected request"); });
  const bot = await createGrindBot({}, { controller: "cybernetic", vt: false,
    ai: { apiKey: "test-only", autoStart: true }, explorePressure: true });
  t.after(() => bot.stop());
  assert.equal(bot.ai, undefined);
  assert.equal(probes, 0);
  assert.equal(bot.explorePressure, undefined);
  assert.equal(bot.unwedge.adminTeleFallback, false);
  assert.equal(bot.kernel.aux.slots[0].rank(), "beforeIdle");
  assert.deepEqual(calls, []);
});

test("a relog's partial XP snapshot cannot double-count prior rewards", () => {
  const m = freshMemory(42);
  for (const totalXp of [0, 12, 24, 0, 24, 150, 1150])
    observe(m, { ...stats, totalXp }, 500, () => {});
  assert.equal(m.metrics.xp, 1150);
});

test("quest evidence survives restart and a wing outranks the next wasp", () => {
  const memory = freshMemory(7);
  memory.quests = { training: true, central: true, foreman: true };
  const live = [
    { ...pose, kind: "creature", name: "Carpenter Wasp", guid: 23, wcid: 12704 },
    { ...pose, kind: "other", name: "Academy Foreman", guid: 24, wcid: 30995, x: 36 },
  ];
  const context = { pose, memory, stats, live, atlas: [], items: [] };
  assert.equal(goals(context)[0].kind, "hunt");
  context.items = [{ guid: 25, wcid: 13089 }];
  const [next] = goals(context);
  assert.equal(next.kind, "give");
  assert.equal(next.item, 25);
  assert.equal(next.guid, 24);
});

test("held kernel issues no commands, death records the loss, operator stop releases movement", () => {
  let event, tick;
  const h = { onEvent(fn) { event = fn; }, onTick(fn) { tick = fn; },
    snap: { pose }, GetPlayerId: () => 1, IsPlayerReady: () => true, TryGetPlayerStats: () => stats };
  const bot = { host: h, combat: {}, router: {}, kernel: { operatorHeld: true, aux: { slots: [] } } };
  const c = installController(bot);
  c.goal = { key: "go", start: 0 };
  tick();
  assert.equal(c.stats, undefined);
  event({ kind: 29, u32: 2 });
  assert.equal(c.memory.metrics.deaths, 0);
  event({ kind: 29, u32: 1 });
  assert.equal(c.memory.metrics.deaths, 1);
  assert.equal(c.memory.places.go.deaths, 1);
  assert.equal(c.goal, null);
  c.dispose();
  assert.equal(bot.kernel.aux.slots.length, 0);
});

test("crossing the Sanamar threshold clears the door before resuming acquisition", () => {
  const threshold = { objCellId: 0x33d90024, x: 103.82, y: 84.61, z: 52.1 };
  for (const clear of [true, false]) {
    const memory = freshMemory(1);
    memory.elapsed = 1000;
    memory.lastXp = 100;
    const host = { snap: { pose: threshold } };
    const router = { follow(legs) { this.route = legs; this.leg = 0; this.state = "WALK"; },
      cancel() { this.state = "IDLE"; } };
    const bot = { host, combat: { kills: 0 }, router, kernel: { aux: { slots: [] } } };
    const c = { bot, memory, stats, variant: "adaptive", now: memory.elapsed, emit() {} };
    drive(c);
    const slot = bot.kernel.aux.slots[0];
    c.goal = { ...threshold, x: 101.5, y: 84, kind: "leave", key: "leave::412,1739", start: 0, initialXp: 100 };
    slot.tick();
    assert.equal(bot.combat.acquireRangeFn(30), 0);
    assert.equal(slot.rank(), "beforeCombat");
    assert.equal(c.goal.kind, "leave");
    if (clear) host.snap.pose = { ...threshold, x: 102.3 };
    memory.elapsed = c.now += clear ? 500 : 8100;
    slot.tick();
    assert.equal(c.goal, null);
    assert.equal(slot.rank(), "beforeIdle");
    assert.equal(bot.combat.acquireRangeFn(30), 24);
    c.detach();
  }
});

test("a portal above a drop permits recall only after reachable rooms are exhausted", async () => {
  const { sealedFloor } = await import("../rynth/cybernetic/planner.js");
  const memory = freshMemory(3);
  memory.quests.earlyExit = true;
  memory.elapsed = 312000;
  const cell = 0x125010e, side = cell+1, upper = cell+2;
  const node = (x,z,neighbors) => ({ pos:{ x, y:0, z }, floorZMin:z, floorZMax:z, neighbors, exits:[], doors:[] });
  const graph = new Map([[cell,node(0,0,[side])],[side,node(10,0,[cell])],[upper,node(0,6,[])]]);
  const here = { ...pose, objCellId:cell };
  const portal = { kind:"portal", objCellId:upper };
  const testFloor = (live=[portal]) => sealedFloor(graph,here,memory,live);
  assert.equal(testFloor(),false);
  const key="scout::"+side;
  memory.places[key] = { streak:3, at:300000, outcome:"blocked" };
  assert.equal(testFloor(),true);
  assert.equal(testFloor([]),false);
  assert.equal(testFloor([portal,{kind:"creature"}]),false);
  assert.equal(testFloor([portal,{...portal,objCellId:side}]),false);
  memory.assignment = {};
  assert.equal(testFloor(),false);
  delete memory.assignment;
  memory.places[key] = { success:4, at:310000, outcome:"success" };
  assert.equal(testFloor(),true);
  memory.recallAfter = memory.elapsed+1000;
  assert.equal(testFloor(),false);
});

test("a last-resort recall waits for stillness, a real arrival and a matching outdoor pose", async t => {
  const old = globalThis.__hbSceneWasm;
  t.after(() => { if (old) globalThis.__hbSceneWasm = old; else delete globalThis.__hbSceneWasm; });
  const inside = { objCellId: 0x33d90100, x: 36.32, y: 28.17, z: 52.08 };
  const outside = { objCellId: 0x33d90008, x: 4, y: 182, z: 52 };
  globalThis.__hbSceneWasm = { fetchEnvCellsInLandblock: () => [{
    cellId: inside.objCellId, cellOriginX: 9823.53, cellOriginY: 41692.48, cellOriginZ: 52.08,
    takePortalCellIds: () => [0x33d9ffff],
    takePortalDoorways: () => [0x33d9ffff, 9828.70, 41692.46, 53.64, 1, 0, 0, 2.6, 52.08],
  }] };
  let now = 0, tick, dispatch, issued = 0;
  t.mock.method(Date, "now", () => now);
  const memory = freshMemory(12);
  memory.elapsed = 300000;
  memory.quests.earlyExit = true;
  memory.places["leave::409,1737"] = { outcome: "blocked", streak: 3, at: 290000 };
  const h = { onEvent(fn) { dispatch = fn; }, onTick(fn) { tick = fn; },
    snap: { pose: inside }, GetPlayerId: () => 1, IsPlayerReady: () => true,
    TryGetPlayerStats: () => stats, TryGetPlayerInventory: () => [], NearbyGuids: () => [],
    TryGetPackRoom: () => null, tryClaimItemAction: () => true, releaseItemAction() {},
    RecallToLifestone() { issued++; return true; } };
  const loot = new RynthLootLoop(h, { log() {} });
  const bot = { host: h, loot, combat: { kills: 0 }, router: {}, kernel: {
    status: { kills: 0, looted: 0 }, aux: { slots: [] } } };
  const c = installController(bot, { memory });
  tick();
  await new Promise(resolve => setImmediate(resolve));
  const advance = ms => { now += ms; tick(); bot.kernel.aux.slots[0].tick(); };
  advance(500);
  h.snap.pose = { ...inside, y: 29 };
  advance(2000);
  advance(1000);
  assert.equal(issued, 0);
  advance(500);
  assert.equal(issued, 1);
  assert.equal(memory.pending.kind, "recall");
  assert.equal(bot.combat.acquireRangeFn(24), 0);
  assert.equal(loot.deferNewCorpses, true);
  assert.equal(memory.recallAfter, memory.elapsed + 900000);
  advance(9000);
  // An interrupted approach to a corpse 240 m from the new pose held
  // the Sanamar character in Loot for 20 seconds after landing.
  loot.state = "APPROACH";
  loot.corpse = 42;
  dispatch({ kind: 66, u32: outside.objCellId });
  assert.equal(loot.state, "SCAN");
  assert.equal(loot.corpse, 0);
  assert.equal(loot.looted.size, 0);
  advance(1000);
  assert.equal(memory.metrics.recalls, undefined);
  assert.equal(confirmed(memory.pending, { pose: { ...outside, objCellId: 0x32d90008 } }), false);
  h.snap.pose = outside;
  now += 1000;
  tick();
  assert.equal(memory.pending, null);
  assert.equal(memory.metrics.recalls, 1);
  assert.equal(memory.progress, 0);
  assert.equal(issued, 1);
  now += 500;
  tick();
  assert.equal(loot.deferNewCorpses, false);
  assert.equal(bot.combat.acquireRangeFn(24), 12);
  loot.state = "OPEN";
  loot.corpse = 30;
  loot._openRetryAt = now + 250;
  dispatch({ kind: 66, u32: outside.objCellId });
  assert.equal(loot.state, "SCAN");
  assert.equal(loot._openRetryAt, 0);
  loot.state = "CONFIRM";
  loot.pendingItem = 21;
  dispatch({ kind: 66, u32: outside.objCellId });
  assert.equal(loot.state, "CONFIRM");
  assert.equal(loot.pendingItem, 21);
  c.dispose();
});

test("a stationary outdoor walk refreshes once before allowing a last-resort recall", t => {
  let now=0, tick, recalls=0;
  t.mock.method(Date, "now", () => now);
  const stuck = { objCellId: 0x33d90008, x: 4, y: 182, z: 52 };
  const h = { onEvent() {}, onTick(fn) { tick = fn; }, snap: { pose: stuck },
    GetPlayerId: () => 1, IsPlayerReady: () => true, TryGetPlayerStats: () => stats,
    TryGetPlayerInventory: () => [], NearbyGuids: () => [], TryGetPackRoom: () => null,
    tryClaimItemAction: () => true, releaseItemAction() {}, RecallToLifestone() { recalls++; return true; } };
  const combat = { kills:0, status:{} };
  const kernel = { action:"Progression", status:{ kills:0, looted:0 }, aux:{ slots:[] } };
  const bot = { host:h, combat, kernel, router:{} };
  const c = installController(bot);
  const m = c.memory;
  m.quests.earlyExit = true;
  const advance = duration => {
    for (let i=0; i<duration; i+=500) { now += 500; tick(); }
  };
  tick();
  advance(305000);
  for (let i=0; i<5; i++) m.places["hunt:"+i] = { at:m.elapsed-15000, outcome:"blocked" };
  combat.locked=1;
  assert.equal(c.sample().refresh,false);
  combat.locked=0;
  kernel.operatorHeld=true;
  assert.equal(c.sample().refresh,false);
  kernel.operatorHeld=false;
  kernel.action="Supplies";
  assert.equal(c.sample().refresh,false);
  kernel.action="Progression";
  const sample=c.sample();
  assert.equal(sample.refresh,true);
  assert.equal(sample.refreshReason,"stationary field walk");
  assert.equal(c.sample().refresh,false);
  assert.equal(recalls,0);
  c.dispose();
  const resumed=installController(bot, { memory:JSON.parse(JSON.stringify(m)) });
  tick();
  advance(31000);
  assert.equal(resumed.sample().refresh,false);
  const slot=kernel.aux.slots[0];
  slot.tick();
  assert.equal(recalls,0);
  advance(2000);
  slot.tick();
  assert.equal(recalls,1);
  assert.equal(resumed.memory.pending.kind,"recall");
  resumed.dispose();
});

test("two distinct post-death mode failures can request a single safe idle refresh", () => {
  const h = { onEvent(fn) { this.dispatch = fn; }, onTick() {}, snap: { pose, combatMode: 1 },
    GetPlayerId: () => 1 };
  const failed = "combat mode will not establish";
  const combat = { kills: 5, status: {} };
  const kernel = { action: "Progression", aux: { slots: [] } };
  const c = installController({ host: h, combat, router: {}, kernel });
  const m = c.memory;
  m.quests.earlyExit = true;
  function sample(reason, dt = 5000) {
    m.elapsed += dt;
    combat.status = { incapable: reason };
    return c.sample();
  }
  const refusal = () => {
    assert.equal(sample(null, 20000).refresh, false);
    return sample(failed, 55000).refresh;
  };
  for (let i = 0; i < 4; ++i) assert.equal(refusal(), false); // no death
  function respawn() {
    h.dispatch({ kind: 29, u32: 1 });
    m.recoveringSince = null;
    assert.equal(sample(null).refresh, false);
  }
  respawn();
  for (let i = 0; i < 4; ++i) assert.equal(sample(failed, 5000).refresh, false); // one stand-down
  assert.equal(refusal(), false); // still within two minutes of respawn
  combat.kills++;
  assert.equal(refusal(), false);
  respawn();
  assert.equal(refusal(), false);
  assert.equal(sample("no war spell known").refresh, false);
  combat.underAttack = () => true;
  assert.equal(refusal(), false);
  kernel.operatorHeld = true;
  combat.underAttack = () => false;
  assert.equal(sample(failed).refresh, false);
  kernel.operatorHeld = false;
  m.pending = { kind: "buy" };
  assert.equal(sample(failed).refresh, false);
  m.pending = null;
  kernel.action = "Supplies";
  assert.equal(sample(failed).refresh, false);
  kernel.action = "Progression";
  const result = sample(failed);
  assert.equal(result.refresh, true);
  assert.equal(result.refreshReason, "combat mode after respawn");
  assert.equal(sample(failed).refresh, false);
  respawn();
  for (let i = 0; i < 4; ++i) assert.equal(refusal(), false); // shared refresh cooldown
  c.dispose();
});

test("the Drudge Hideout return waits for the lifestone area and refreshes a stale pose once", t => {
  let now = 0, tick, dispatch;
  t.mock.method(Date, "now", () => now);
  for (const remapped of [true, false]) {
    const h = { onEvent(fn) { dispatch = fn; }, onTick(fn) { tick = fn; },
      snap: { pose: { ...pose, objCellId: 0x019e0102 } }, GetPlayerId: () => 1, IsPlayerReady: () => true,
      TryGetPlayerStats: () => stats, TryGetPlayerInventory: () => [], NearbyGuids: () => [] };
    const bot = { host: h, combat: { kills: 0 }, router: {}, kernel: {
      status: { kills: 0, looted: 0 }, aux: { slots: [] } } };
    const c = installController(bot);
    dispatch({ kind: 29, u32: 1 });
    dispatch({ kind: 66, u32: 0xa9b40019 });
    tick();
    now += 5500;
    tick();
    assert.equal(c.sample().refresh, false);
    assert.equal(c.memory.metrics.respawns, undefined);
    assert.equal(c.memory.metrics.discoveries, 0);
    assert.equal(bot.combat.acquireRangeFn(24), 0);
    dispatch({ kind: 66, u32: 0xa9b40019 });
    if (remapped) h.snap.pose = { ...pose, objCellId: 0xa9b50004 };
    now += 2500;
    tick();
    bot.kernel.operatorHeld = true;
    assert.equal(c.sample().refresh, false);
    bot.kernel.operatorHeld = false;
    const sample = c.sample();
    assert.equal(sample.refresh, !remapped);
    assert.equal(sample.refreshReason, remapped ? undefined : "landing mismatch");
    assert.equal(c.memory.metrics.respawns ?? 0, remapped ? 1 : 0);
    assert.equal(c.sample().refresh, false);
    c.dispose();
  }
});

test("continuous combat can borrow one tick to invest without dropping the lock", () => {
  const memory = freshMemory(1);
  const calls = [];
  const host = {
    snap: { pose: { ...pose, objCellId: 0xa9b40005 } }, RaiseSkill(...args) { calls.push(args); return true; },
    releaseItemAction() {}, TryGetPlayerInventory: () => [], NearbyGuids: () => [],
  };
  const bot = { host, combat: { locked: 3, kills: 0 }, router: {}, kernel: { aux: { slots: [] } } };
  const skill = { training: 3, nextCost: 100, ranks: 3 };
  const ctx = { bot, memory, stats: { ...stats, unspentXp: 33000, skills: { 44: skill } },
    get now() { return memory.elapsed; }, emit() {} };
  drive(ctx);
  const slot = bot.kernel.aux.slots.find(s => s.name === "Advancement");
  assert.equal(slot.keepsCombatLoop, true);
  assert.equal(slot.rank, "beforeCombatPinned");
  const pin = { combatPinned: true };
  assert.equal(slot.wants({ ...pin, lootPinned: true }), false);
  host.snap.busy = true;
  assert.equal(slot.wants(pin), false);
  host.snap.busy = false;
  memory.magicSwap=[{guid:47,mask:0x100000}];
  assert.equal(slot.wants(pin),false);
  slot.tick();
  assert.equal(calls.length,0);
  delete memory.magicSwap;
  assert.equal(slot.wants(pin), true);
  slot.tick();
  assert.deepEqual(calls, [[44, 100]]);
  assert.equal(bot.combat.locked, 3);
  assert.equal(slot.wants(pin), false);
  assert.equal(memory.metrics.raises, 0);
  skill.ranks++;
  memory.elapsed = 500;
  ctx.observe();
  assert.equal(memory.metrics.combatRaises, 1);
  assert.equal(slot.wants(pin), false);
  memory.elapsed = 3000;
  assert.equal(slot.wants(pin), true);
  ctx.detach();
});

test("a string of dry corpses yields without interrupting an outstanding pickup", () => {
  const memory = freshMemory(1);
  const held = [];
  const host = {
    snap: { pose: { ...pose, objCellId: 0xa9b40005 } },
    TryGetPlayerInventory: () => held, NearbyGuids: () => [], onEvent() {}, IsPlayerReady: () => true,
  };
  const loot = new RynthLootLoop(host, { log() {} });
  const bot = { host, loot, combat: { kills: 0 }, router: {}, kernel: { action: "Loot", aux: { slots: [] } } };
  const ctx = { bot, memory, stats, get now() { return memory.elapsed; }, emit() {} };
  drive(ctx);
  memory.elapsed = 20000;
  ctx.observe();
  bot.kernel.action = "Combat";
  memory.elapsed += 90000;
  ctx.observe();
  assert.equal(loot.deferNewCorpses, false);
  bot.kernel.action = "Loot";
  loot.state = "CONFIRM";
  loot.pendingItem = 13;
  memory.elapsed += 25000;
  ctx.observe();
  assert.equal(loot.deferNewCorpses, true);
  assert.equal(loot._findCorpse(), null);
  assert.equal(loot.waitForCorpse(Date.now()), false);
  held.push({ guid: 13, wcid: 273 });
  loot.tick();
  assert.equal(loot.lootedCount, 1);
  memory.metrics.loot = 1;
  ctx.observe();
  assert.equal(loot.deferNewCorpses, false);
  memory.elapsed += 45000;
  ctx.observe();
  assert.equal(loot.deferNewCorpses, true);
  bot.kernel.action = "Progression";
  memory.elapsed += 45000;
  ctx.observe();
  assert.equal(loot.deferNewCorpses, false);
  ctx.detach();
});

test("only sell confirmed, unbound spare loot and verify inventory plus payment", async () => {
  const { shopOrder } = await import("../rynth/cybernetic/economy.js");
  const m = freshMemory(17);
  const stock = { wcid: 628, itemGuid: 8, name: "Handy Healing Kit", stackSize: 1, value: 10, itemType: 128 };
  const host = { TryGetVendorState: guid => ({ vendorGuid: guid, items: [stock] }),
    TryGetPackRoom: () => ({ main: { free: 4 }, freeItemSlots: 4 }),
    TryGetVendorProfile: vendorGuid => ({ vendorGuid, buyAcceptCategories: 4 }) };
  const coins = { wcid: 273, stackSize: 1000 };
  const spare = { wcid: 200, guid: 2, itemType: 4, value: 4, stackSize: 1 };
  const inv = [coins, spare, { ...spare, guid: 3, equipMask: 1 }];
  assert.equal(shopOrder(host, 7, inv, m).kind, "buy");
  m.loot = { 2: 200 };
  const sale = shopOrder(host, 7, inv, m);
  assert.equal(sale.kind, "sell");
  assert.equal(sale.item, 2);
  assert.equal(confirmed(sale, { items: [coins] }), false);
  assert.equal(confirmed(sale, { items: [{ ...coins, stackSize: 1002 }] }), true);
  const quote = {...sale, sent:true, quoted:3};
  assert.equal(confirmed(quote, { items: [{ ...coins, stackSize: 1002 }] }), false);
  assert.equal(confirmed(quote, { items: [{ ...coins, stackSize: 1003 }, spare] }), false);
  assert.equal(confirmed(quote, { items: [{ ...coins, stackSize: 1003 }] }), true);
  spare.bonded = 1;
  assert.equal(shopOrder(host, 7, inv, m).kind, "buy");
  assert.equal(shopOrder(host, 7, [{ ...coins, stackSize: 0 }], m), null);
});

test("three unresolved door interactions exclude the shared edge across objectives", () => {
  const memory = freshMemory(3);
  const door = 0x860201b4;
  const edge = pose.objCellId + ":" + door;
  const graph = new Map([
    [pose.objCellId, { pos: { x: 25738, y: 354, z: 0 }, neighbors: [door] }],
    [door, { pos: { x: 25743, y: 354, z: 0 }, neighbors: [pose.objCellId] }],
  ]);
  let blocked = 0;
  const host = { snap: {}, tryClaimItemAction: () => true, UseObject: () => true,
    TryGetObjectState: () => 65560, releaseItemAction() {} };
  const tx = transactions({ memory, bot: { host }, emit() {},
    finish: outcome => { if (outcome === "blocked") blocked++; }, get now() { return memory.elapsed; } });
  const use = { key: "door:4", guid: 4, kind: "door", edge };
  for (let i = 0; i < 3; i++) {
    assert.ok(tx.issue(use));
    memory.elapsed += 3100;
    tx.reconcile(pose, []);
    memory.elapsed += 1600;
  }
  assert.equal(blocked, 1);
  assert.ok(memory.edges[edge] > memory.elapsed);
  assert.equal(route(graph, pose, { ...pose, objCellId: door }, new Set([edge])), null);
  assert.equal(tx.issue(use), false);
});

test("teleport arrival confirms an automatic crossing between samples", () => {
  let event;
  const host = { onEvent(fn) { event = fn; }, onTick() {}, snap: { pose } };
  const bot = { host, combat: {}, router: {}, kernel: { aux: { slots: [] } } };
  const c = installController(bot);
  c.goal = { kind: "portal", key: "p", quest: "central", start: 0, initialXp: 0 };
  c.memory.lastXp = 1024;
  event({ kind: 66, u32: 0x8602011e });
  assert.equal(c.memory.quests.central, true);
  assert.equal(c.goal, null);
  assert.equal(c.memory.places.p.success, 1);
  c.dispose();
});

test("an ontology prior requires matching names and never replaces live position", () => {
  const live = [{ ...pose, wcid: 10, name: "Rat", kind: "creature", guid: 17 }];
  const atlas = [{ ...live[0], guid: undefined, via: "generator", x: 20, level: 1,
    difficulty: "Elite", family: "rat" }];
  const context = { pose, live, atlas, items: [], stats, memory: freshMemory(2) };
  const [prior] = goals(context);
  assert.equal(prior.x, pose.x);
  assert.equal(prior.family, "rat");
  atlas[0].name = "Field Mouse";
  const [unknown] = goals(context);
  assert.equal(unknown.family, undefined);
  assert.ok(unknown.score > prior.score);
});

test("an unverified module override fails before creating a campaign or starting a browser", async t => {
  if (Number(process.versions.node.split(".")[0]) < 22) return t.skip("Campaign CLI requires Node 22");
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const fs = await import("node:fs");
  const { join } = await import("node:path");
  const root = fs.mkdtempSync(join((await import("node:os")).tmpdir(), "rynth-wasm-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const script = fileURLToPath(new URL("../rynth/cybernetic/campaign.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, "start", "bad-module", "--wasm", script],
    { encoding: "utf8", env: { ...process.env, DERETH_HOME: root }, timeout: 15000 });
  assert.match(result.stderr, /Unknown option .--wasm/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("played-time reports retain quiet windows and avoid duplicated XP after reconnect", () => {
  const event = (type, at, data = {}) => ({ type, data: JSON.stringify({ at, ...data }) });
  const { windows, afterDeaths } = progressHistory(1201000, 0, [
    event("session", 0), event("xp", 1000, { total: 100 }),
    event("sample", 595000, { action: "Loot" }), event("sample", 602000, { action: "Idle" }),
    event("activity", 5000, { kills: 1, loot: 2 }), event("death", 600000),
    event("session", 1200100), event("xp", 1200200, { total: 100 }),
    event("xp", 1200250, { total: 125 }),
    event("respawn", 1200300), event("activity", 1200500, { kills: 1, loot: 0 }),
    event("xp", 1200600, { total: 132 }),
  ]);
  assert.deepEqual(afterDeaths, [{ deathMs: 600000, resumedMs: 1200100, respawnMs: 1200300, nextXpMs: 1200600 }]);
  assert.deepEqual(windows, [
    { startMs: 0, endMs: 600000, xp: 100, kills: 1, loot: 2, lootMs: 5000, deaths: 1, respawns: 0 },
    { startMs: 600000, endMs: 1200000, xp: 0, kills: 0, loot: 0, lootMs: 2000, deaths: 0, respawns: 0 },
    { startMs: 1200000, endMs: 1201000, xp: 32, kills: 1, loot: 0, lootMs: 0, deaths: 0, respawns: 1 },
  ]);
});

test("a saved adaptive campaign learns former sites and exports only the reason and result of a return", async t => {
  if (Number(process.versions.node.split(".")[0]) < 22) return t.skip("Campaign CLI requires Node 22");
  const { createCampaign, Store } = await import("../rynth/cybernetic/store.mjs");
  const fs = await import("node:fs");
  const { join } = await import("node:path");
  const root = fs.mkdtempSync(join((await import("node:os")).tmpdir(), "rynth-grounds-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  createCampaign(root, "grounds", { seed: 7, variant: "adaptive" });
  const store = new Store(root, "grounds");
  t.after(() => store.db.close());
  // A new character has no checkpoint until its first in-world sample.
  store.claim();
  assert.equal(store.memory, null);
  store.release();
  const street = { objCellId: 0x33d9000a, x: 35, y: 34, z: 52 };
  const memory = freshMemory(7);
  memory.elapsed = 5000;
  memory.metrics.kills = 2;
  memory.quests.earlyExit = true;
  store.save({ memory, pose: street, hp: 25, events: [
    { type: "session", at: 0 }, { type: "activity", at: 4888, kills: 2, loot: 0 },
    { type: "confirmed", at: 4900, key: "shop:30037:869859585", kind: "shop" },
    { type: "shop-skip", at: 4900, name: "Shopkeeper Tod Burgni", stock: 59, kits: [] },
  ] });
  store.claim();
  assert.deepEqual(store.memory.streetPose, { ...street, at: 5000 });
  assert.equal(productiveAreas(store.memory.grounds, street, 65000).length, 1);
  assert.deepEqual(store.memory.noKits[30037], { name: "Shopkeeper Tod Burgni", at: 4900 });
  store.log("decision", { kind: "shop", key: "shop:25:15,44", distance: 81.34, at: 140000 });
  store.log("controller-build", { policy: "new-policy", at: 140001, wasmSha256: "new-module", path: "/local/binary" });
  store.log("approach", { source: "buildings", via: [pose, pose], key: "shop:25:15,44", at: 140500 });
  store.log("continue-shop", { at: 147000, remaining: 10.01, pose });
  store.log("decision", { kind: "revisit", key: "revisit::15,44", source: "history", at: 150000 });
  store.log("outcome", { key: "revisit::15,44", at: 155000, duration: 5000, outcome: "dry" });
  store.release();
  const trial = trialEvidence(store, []);
  assert.deepEqual(trial.installs, [{ at: 140001, policy: "new-policy", wasmSha256: "new-module" }]);
  assert.ok(!JSON.stringify(trial).includes("/local/"));
  assert.deepEqual(trial.milestones.at(-5), { event: "decision", kind: "shop", at: 140000, distanceM: 81 });
  assert.deepEqual(trial.milestones.at(-4), { event: "approach", source: "buildings", purpose: "shop", at: 140500, waypoints: 2 });
  assert.deepEqual(trial.milestones.at(-3), { event: "continue-shop", at: 147000, remainingM: 10 });
  assert.ok(!JSON.stringify(trial).includes("objCellId"));
  assert.deepEqual(trial.milestones.at(-1), { event: "outcome", at: 155000,
    kind: "revisit", duration: 5000, outcome: "dry" });
  assert.ok(!JSON.stringify(trial).includes("15,44"));
});

test("recovery state survives a reconnect without carrying the old rest goal or ignoring a later death", async t => {
  if (Number(process.versions.node.split(".")[0]) < 22) return t.skip("Campaign CLI requires Node 22");
  const { createCampaign, Store } = await import("../rynth/cybernetic/store.mjs");
  const fs = await import("node:fs");
  const { join } = await import("node:path");
  const root = fs.mkdtempSync(join((await import("node:os")).tmpdir(), "rynth-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const type of ["retreat", "retreat-end", "death", "arrival"]) {
    createCampaign(root, type, { seed: 7, variant: "adaptive" });
    const store = new Store(root, type);
    const memory = freshMemory(7);
    memory.quests.earlyExit = true;
    memory.metrics.exitXp = 1;
    memory.objective = { key: "recover::field" };
    store.save({ memory, events: [{ type: "retreat", at: 0 }, { type, at: 1000 },
      { type: "confirmed", at: 300, kind: "buy", key: "shop:8:388,1750" },
      { type: "unconfirmed", at: 350, kind: "buy", key: "shop:8:403,1755" },
      { type: "outcome", at: 400, key: "shop:8:403,1755", outcome: "timeout" }], pose });
    store.claim();
    assert.equal(store.memory.withdrawing, type === "retreat");
    assert.deepEqual(store.memory.markets, {
      "shop:8:388,1750": { bought: 300, blocked: 0 }, "shop:8:403,1755": { blocked: 1, failedAt: 400 },
    });
    const host = { snap: { pose: { ...pose, objCellId: 0x33d9000a } },
      TryGetPlayerInventory: () => [], NearbyGuids: () => [] };
    const bot = { host, combat: { kills: 0 }, router: {}, kernel: { aux: { slots: [] } } };
    const ctx = { bot, memory: store.memory, stats: { ...stats, vitals: { 1: { current: 25, max: 100 } } },
      variant: "adaptive", now: 0, emit() {} };
    drive(ctx);
    ctx.observe();
    assert.equal(ctx.memory.objective, null);
    assert.equal(bot.combat.acquireRangeFn(24), type === "retreat" ? 0 : 12);
    ctx.now = ctx.memory.elapsed = 3000;
    assert.equal(bot.combat.acquireRangeFn(24), type === "retreat" ? 4 : 12);
    ctx.detach();
    store.release();
    store.db.close();
  }
});

test("long runs can space historical copies without delaying current saves or events", async t => {
  if (Number(process.versions.node.split(".")[0]) < 22) return t.skip("Campaign CLI requires Node 22");
  const { createCampaign, Store } = await import("../rynth/cybernetic/store.mjs");
  const fs = await import("node:fs");
  const { join } = await import("node:path");
  const root = fs.mkdtempSync(join((await import("node:os")).tmpdir(), "rynth-checkpoints-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  createCampaign(root, "demo", { seed: 7, variant: "adaptive" });
  for (const n of [0, 1.5, 61, Infinity, NaN])
    assert.throws(() => new Store(root, "demo", n), /checkpoint-minutes/);
  const store = new Store(root, "demo", 5);
  t.after(() => store.db.close());
  const memory = freshMemory(7);
  for (const elapsed of [0, 60000, 250000, 300000, 310000]) {
    memory.elapsed = elapsed;
    store.save({ memory, events: [{ type: "test", at: elapsed }], pose }, elapsed === 310000);
    assert.equal(JSON.parse(store.row().memory).elapsed, elapsed);
  }
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM events WHERE type='test'").get().n, 5);
  const times = store.db.prepare("SELECT memory FROM checkpoints ORDER BY seq").all().map(r => JSON.parse(r.memory).elapsed);
  assert.deepEqual(times, [0, 300000, 310000]);
});

test("campaign lease, operator pause, saved order and event log survive reopening", async t => {
  if (Number(process.versions.node.split(".")[0]) < 22) return t.skip("Campaign CLI requires Node 22");
  const { createCampaign, Store } = await import("../rynth/cybernetic/store.mjs");
  const fs = await import("node:fs");
  const { join } = await import("node:path");
  const root = fs.mkdtempSync(join((await import("node:os")).tmpdir(), "rynth-campaign-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  assert.throws(() => createCampaign(root, "../bad", {}));
  createCampaign(root, "demo", { seed: 7, variant: "explore" });
  assert.throws(() => createCampaign(root, "demo", { seed: 8 }));
  const a = new Store(root, "demo");
  const b = new Store(root, "demo");
  const login = a.claim();
  assert.throws(() => b.claim(), /already running/);
  const m = freshMemory(7);
  m.pending = { kind: "raise", at: 0 };
  a.save({ memory: m, events: [{ type: "test" }], pose });
  b.pause();
  assert.ok(a.paused);
  a.release();
  a.db.close();
  assert.deepEqual(b.claim(), login);
  assert.equal(b.memory.pending.kind, "raise");
  assert.equal(b.paused, false);
  assert.equal(b.db.prepare("select count(*) n from checkpoints").get().n, 1);
  const lines = fs.readFileSync(join(root, "demo", "events.jsonl"), "utf8");
  assert.deepEqual(lines.trim().split("\n").map(s => JSON.parse(s).type), ["test", "sample"]);
  assert.ok(!lines.includes(login.password));
  assert.throws(() => trialEvidence(b, []), /Pause/);
  b.release();
  for (const policy of ["a", "b"]) {
    b.log("run", { policy });
    m.elapsed += 5000;
    m.metrics.raises++;
    b.save({ memory: m, events: [], unspent: 120 - m.metrics.raises, pose }, true);
    b.log("end", b.summary());
  }
  const evidence = formatTrials([], [trialEvidence(b, [])]);
  assert.equal(JSON.parse(evidence).trials[0].id, "demo");
  assert.deepEqual(JSON.parse(evidence).trials[0].stops.map(s => [s.policy, s.at, s.raises, s.unspent]),
    [["a", 5000, 1, 119], ["b", 10000, 2, 118]]);
  for (const privateValue of [login.account, login.password, b.config.name, "objCellId"])
    assert.ok(!evidence.includes(privateValue));
  b.db.close();

  // Earlier campaigns observed the reward after the transfer was confirmed.
  createCampaign(root, "legacy", { seed: 2 });
  const legacy = new Store(root, "legacy");
  const memory = freshMemory(2);
  memory.quests.earlyExit = true;
  memory.metrics.xp = 12100;
  memory.elapsed = 20000;
  legacy.save({ memory, events: [
    { type: "issue", key: "exit", quest: "earlyExit", before: 0, at: 9800 },
    { type: "confirmed", key: "exit", kind: "give", at: 11400 },
    { type: "xp", total: 11000, at: 12600 },
  ] });
  legacy.claim();
  assert.equal(legacy.memory.metrics.exitXp, 11000);
  assert.equal(legacy.summary().xpExcludingExit, 1100);
  legacy.release();
  legacy.db.close();
});

test("the ACC exit suggestion requires Jonathan, a real token and a verified arrival", () => {
  const m = freshMemory(7);
  const npc = { ...pose, wcid: 29325, name: "Jonathan", kind: "other", guid: 7 };
  const context = { stats, pose, memory: m, live: [npc], items: [], atlas: [], academy: "auto", exitRefs: ["claim"] };
  assert.equal(goals(context).length, 0);
  m.elapsed = 120000;
  const [offer] = goals(context);
  assert.equal(offer.quest, "exitOffer");
  assert.deepEqual(offer.refs, ["claim"]);
  assert.equal(confirmed({ ...offer, answered: true }, { items: [] }), false);
  context.items = [{ wcid: 29335, guid: 33 }];
  const [give] = goals(context);
  assert.equal(give.quest, "earlyExit");
  const host = { snap: {}, GiveObject: () => true, tryClaimItemAction: () => true, releaseItemAction() {} };
  m.lastXp = 0;
  const tx = transactions({ memory: m, bot: { host }, stats, emit() {}, finish() {},
    get now() { return m.elapsed; } });
  tx.issue({ ...give, before: 0 });
  tx.reconcile(pose, []);
  assert.ok(m.pending);
  m.pending.arrived = true;
  tx.reconcile(pose, []);
  assert.ok(m.pending);
  m.lastXp = 11000;
  tx.reconcile(pose, []);
  assert.equal(m.metrics.exitXp, 11000);
  assert.equal(m.quests.earlyExit, true);
  assert.equal(m.pending, null);
  context.live[0] = { ...npc, wcid: 41827 };
  m.quests = {};
  assert.deepEqual(goals(context), []);
});

test("Jonathan gets time to finish talking and only the original token can be retried once", () => {
  for (const stillHeld of [false, true]) {
    const m = freshMemory(1);
    const pack = [{ guid: 33, wcid: 29335 }];
    const host = { snap: {}, UseObject: () => true, GiveObject: () => true,
      tryClaimItemAction: () => true, releaseItemAction() {} };
    const goal = { key: "give:33", kind: "give", item: 33, quest: "earlyExit" };
    const results = [];
    const tx = transactions({ memory: m, bot: { host }, stats, goal, emit() {},
      finish(outcome) { results.push(outcome); }, get now() { return m.elapsed; } });
    tx.issue({ key: "ask", kind: "talk", quest: "exitOffer" });
    tx.reconcile(pose, pack);
    assert.equal(tx.issue(goal), false);
    m.elapsed += 1500;
    assert.equal(tx.issue(goal), true);
    m.elapsed += 20000;
    tx.reconcile(pose, stillHeld ? pack : [{ guid: 34, wcid: 29335 }]);
    if (stillHeld) {
      assert.deepEqual(results, ["success"]);
      assert.equal(tx.issue(goal), false);
      m.elapsed += 2000;
      assert.equal(tx.issue(goal), true);
      m.elapsed += 20000;
      tx.reconcile(pose, pack);
    }
    assert.deepEqual(results, ["success", "failure"]);
  }
});

test("a clear detour needs a clear first leg and outdoor scout arrival ignores guessed height", async () => {
  const { detour } = await import("../rynth/cybernetic/outdoor.js");
  const { distanceToGoal } = await import("../rynth/cybernetic/planner.js");
  const start = { objCellId: 0x33d90008, x: 188, y: 110, z: 50 };
  const goal = { lb: 0x34d90008, x: 20, y: 110, z: 50 };
  const session = { getRenderSet() {}, terrainHeightAt: () => 51 };
  const preview = (_, from, spec) => ({ blocked: spec.to.coords.y > 110 });
  const hop = detour(session, start, goal, 0, preview);
  assert.ok(hop.y < 110);
  assert.equal(hop.lb >>> 16, 0x34d9);
  assert.equal(hop.z, 51);
  assert.equal(detour(session, start, goal, 1, () => ({ blocked: true })), null);
  assert.equal(distanceToGoal(start, { ...start, kind: "scout", z: 70 }), 0);
  assert.equal(distanceToGoal(start, { ...start, kind: "shop", z: 70 }), 20);
});

test("a shop behind a wide building needs a clear path around two corners", async () => {
  const { approach } = await import("../rynth/cybernetic/outdoor.js");
  const start = { objCellId: 0x32d9003d, x: 80, y: 90, z: 52 };
  const target = { lb: 0x32d9003c, x: 104, y: 90, z: 52 };
  const session = { getRenderSet() {}, terrainHeightAt: () => 52 };
  let probes = 0;
  const preview = (_, from, spec) => {
    probes++;
    const a = from.coords, b = spec.to.coords;
    for (let i = 0; i <= 32; i++) {
      const x = a.x + (b.x - a.x) * i / 32, y = a.y + (b.y - a.y) * i / 32;
      if (x > 83 && x < 101 && y > 82 && y < 98) return { blocked: true };
    }
    return { blocked: false };
  };
  const path = approach(session, start, target, { preview });
  assert.ok(path.length > 1 && probes <= 216);
  let p = start;
  for (const q of [...path, target]) {
    assert.equal(preview(null, { coords: p }, { to: { coords: q } }).blocked, false);
    p = q;
  }
  const miss = () => ({ blocked: false });
  assert.deepEqual(approach(session, start, target, { preview: miss }), []);
  const corrected = approach(session, start, target, { preview: miss, stalled: true });
  assert.ok(corrected.length && corrected[0].y !== start.y);
  assert.equal(approach(session, start, target, { preview: () => ({ blocked: true }) }), null);
});

test("returning from a shop uses the building map while wilderness returns need no fetch", async t => {
  const old = globalThis.__hbSceneWasm;
  t.after(() => { if (old) globalThis.__hbSceneWasm = old; else delete globalThis.__hbSceneWasm; });
  let calls = 0, wait;
  globalThis.__hbSceneWasm = {
    async fetch_landblock_objects() {
      calls++;
      if (wait) await wait;
      return [{ isBuilding: true, qx: 0, qy: 0, qz: 0, qw: 1, x: 96, y: 96, modelId: 1, free() {} }];
    },
    async fetchBuildingPlacement() {
      return { free() {}, takePartMeshes() { return [{ free() {}, positions: [
        0, -24, 0, 0, 24, 0, 0, 24, 2, 0, -24, 0, 0, 24, 2, 0, -24, 2,
      ] }]; } };
    },
  };
  const from = { objCellId: 0x32d9001d, x: 60, y: 96, z: 52 };
  const site = { ...from, objCellId: 0x32d9002d, x: 138 };
  for (const mode of ["wilderness", "town", "late"]) {
    const town = mode !== "wilderness";
    calls = 0;
    let complete;
    if (mode === "late") wait = new Promise(resolve => { complete = resolve; });
    const memory = freshMemory(15);
    memory.elapsed = 120001;
    visit(memory.grounds = {}, site, 0, 2);
    if (town) memory.seen.keeper = { ...from, kind: "vendor", name: "Shopkeeper", wcid: 4434, at: 120000 };
    const events = [];
    const router = { follow(legs) { this.route = legs; this.leg = 0; this.state = "WALK"; } };
    const host = { snap: { pose: from }, TryGetPlayerInventory: () => [], NearbyGuids: () => [], TryGetPackRoom: () => null };
    const bot = { host, combat: { kills: 0 }, router, kernel: { aux: { slots: [] } } };
    const c = { bot, memory, stats, variant: "adaptive", now: memory.elapsed, emit(type, e) { events.push([type, e]); } };
    drive(c);
    c.observe();
    const slot = bot.kernel.aux.slots[0];
    slot.tick();
    assert.equal(c.goal.kind, "revisit");
    assert.equal(calls, Number(town));
    if (town) {
      assert.equal(router.route, undefined);
      if (complete) {
        // The preview missed the wall. Town meshes arrived after the
        // ten-second limit while the player was walking toward it.
        memory.elapsed = c.now += 10001;
        slot.tick();
        assert.equal(router.route.length, 1);
        assert.equal(events.at(-1)[1].source, "preview");
        host.snap.pose = { ...from, x: 91 };
        memory.elapsed = c.now += 8000;
        slot.tick();
        complete();
      }
      await new Promise(resolve => setImmediate(resolve));
      memory.elapsed = c.now += complete ? 3100 : 500;
      slot.tick();
      assert.ok(router.route.some(p => Math.abs(p.y - 96) > 24));
      const used = events.findLast(([k]) => k === "approach")[1];
      assert.equal(used.source, "buildings");
      assert.equal(!!used.stalled, !!complete);
      assert.equal(calls, 1);
    } else assert.equal(router.route.length, 1);
    assert.equal(router.route.at(-1).x, site.x);
    c.detach();
  }
});

test("the street walk can start away from the goal and pass two gates across a block seam", async () => {
  const { streetPlan } = await import("../rynth/cybernetic/streets.js");
  const { worldX, worldY } = await import("../rynth/nav_frame.js");
  const start = { objCellId: 0xa7b60001, x: 36, y: 136, z: 50 };
  const target = { lb: 0xa6b60001, x: 132, y: 48, z: 50 };
  const ox = worldX(target.lb, 0), oy = worldY(target.lb, 0);
  const wall = (x, y, a, b) => [[ox + x, oy + y], [ox + a, oy + b]];
  const town = [wall(180, 0, 180, 40), wall(180, 56, 180, 192),
    wall(180, 88, 260, 88), wall(276, 88, 384, 88)];
  assert.deepEqual(streetPlan([], start, target), []);
  assert.equal(streetPlan([...town, wall(260, 88, 276, 88)], start, target), null);
  for (const origin of [start, { ...start, objCellId: target.lb, x: 188 }]) {
    const via = streetPlan(town, origin, target, () => 51);
    assert.ok(via.length > 1 && via.length < 15);
    assert.ok(via.every(p => p.z === 51 && p.arriveM < 2));
    const gates = [];
    let u = worldX(origin.objCellId, origin.x) - ox, v = origin.y;
    for (const leg of [...via, target]) {
      const x = worldX(leg.lb, leg.x) - ox, y = worldY(leg.lb, leg.y) - oy;
      if (v > 88 && y <= 88) {
        const at = u + (x - u) * (88 - v) / (y - v);
        assert.ok(at > 260 && at < 276);
        gates.push("south");
      }
      if (u > 180 && x <= 180) {
        const at = v + (y - v) * (180 - u) / (x - u);
        assert.ok(at > 40 && at < 56);
        gates.push("west");
      }
      u = x;
      v = y;
    }
    assert.deepEqual(gates, ["south", "west"]);
  }
});

test("street geometry uses the placed yaw, ignores roofs and drains each WASM handle", async () => {
  const { blockWalls } = await import("../rynth/cybernetic/streets.js");
  let releases = 0, loads = 0;
  const free = () => { releases++; };
  const placement = { isBuilding: true, x: 4, y: 6, z: 50, qx: 0, qy: 0, qz: Math.SQRT1_2,
    qw: Math.SQRT1_2, modelId: 42, free };
  const positions = [0, 0, 0, 0, 0, 2, 4, 0, 0, 0, 0, 4, 4, 0, 4, 4, 1, 4];
  const walls = await blockWalls({
    async fetch_landblock_objects(ids, urgent) {
      assert.deepEqual([...ids], [0x8102fffe]);
      assert.equal(urgent, false);
      return [placement, { ...placement, x: 24 }, { free }];
    },
    async fetchBuildingPlacement(id) {
      assert.equal(id, 42);
      loads++;
      return { free, takePartMeshes: () => [{ free, positions }] };
    },
  }, 0x8102);
  assert.equal(loads, 1);
  assert.equal(releases, 5);
  assert.deepEqual(walls.map(line => [...line]), [[[24772, 390], [24772, 392]], [[24792, 390], [24792, 392]]]);
  assert.deepEqual(walls.map(line => line.part), [24772,24792].map(originX => ({
    landblockId: 0x81020000, modelId: 42, originX, originY: 390, z: 50, partIndex: 0 })));
});

test("street fetches yield after ten seconds without repeatedly starting more loads", async () => {
  const { streetRouter } = await import("../rynth/cybernetic/streets.js");
  const start = { objCellId: 0x02030001, x: 60, y: 60, z: 50 };
  const target = { lb: 0x02030001, x: 140, y: 68, z: 50 };
  let finish, reads = 0;
  const waiting = new Promise(resolve => { finish = resolve; });
  const wasm = { fetch_landblock_objects() { reads++; return waiting; }, fetchBuildingPlacement() {} };
  const route = streetRouter();
  assert.equal(route(wasm, start, target, 0), undefined);
  assert.equal(route(wasm, start, target, 9900), undefined);
  assert.equal(route(wasm, start, target, 10000), null);
  finish([]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(route(wasm, start, target, 11000), []);
  assert.equal(reads, 1);
  assert.equal(route(wasm, start, { ...target, lb: 0x02030100 }, 11001), null);
});

test("failed shop walks defer only the matching placement and a verified opening resets the delay", async () => {
  const { marketRoute, observeMarket } = await import("../rynth/cybernetic/economy.js");
  const m = freshMemory(7);
  m.quests.earlyExit = true;
  const room = { main: { free: 4 }, freeItemSlots: 10 };
  const items = [{ wcid: 273, stackSize: 125 }];
  const a = "shop:7:388,1750", b = "shop:7:403,1755";
  const vendor = { wcid: 7, name: "Shopkeeper" };
  const ask = (key, metres = 140, p = vendor) => marketRoute(p, key, metres, room, m, items);
  const see = (type, key, fields) => observeMarket(m, type, { at: m.elapsed++, key, ...fields });
  see("confirmed", a, { kind: "buy" });
  for (let i = 0; i < 5; i++) see("outcome", b, { outcome: i % 2 ? "blocked" : "timeout" });
  assert.equal(ask(b).priority, 0);
  assert.equal(ask(a).supplier, true);
  assert.ok(ask(a).priority > ask(b, 60).priority);
  assert.ok(ask(b, 60).priority);
  assert.ok(ask(b, 61, { ...vendor, guid: 3 }).priority);
  m.elapsed += 1800000;
  assert.equal(ask(b).priority, 0);
  m.elapsed += 1800000;
  assert.ok(ask(b).priority);
  see("outcome", b, { outcome: "blocked" });
  see("unconfirmed", b, { kind: "shop" });
  assert.equal(ask(b).priority, 0);
  see("confirmed", b, { kind: "shop" });
  assert.ok(ask(b).priority);
  assert.equal(m.markets[b].blocked, 0);
  assert.equal(m.markets[b].bought, undefined);
  for (let i = 0; i < 6; i++) see("outcome", a, { outcome: "blocked" });
  assert.equal(ask(a).priority, 0);
  m.elapsed += 900000;
  assert.ok(ask(a).priority);
});

test("blocked travel with old terms waits for a compatible item or a reason to buy", async () => {
  const { marketRoute, observeMarket } = await import("../rynth/cybernetic/economy.js");
  const m = freshMemory(1);
  m.quests.earlyExit = true;
  const key = "shop:7:1000";
  const vendor = { wcid: 7, name: "Shopkeeper" };
  const room = { main: { free: 1 }, freeItemSlots: 2 };
  const spare = { guid: 3, wcid: 113, itemType: 8, stackSize: 1, value: 300 };
  m.loot = { 3: 113 };
  const items = [spare, { ...spare, guid: 4 }, { wcid: 273, stackSize: 600 }];
  const priority = (d = 90, v = vendor) => marketRoute(v, key, d, room, m, items).priority;
  observeMarket(m, "shop-quote", { key, at: 0, stock: 12, terms: { buyAcceptCategories: 4 } });
  m.elapsed = 4 * 3600000;
  assert.ok(priority());
  observeMarket(m, "outcome", { key, at: m.elapsed, outcome: "blocked" });
  assert.equal(priority(), 0);
  assert.ok(priority(45));
  assert.ok(priority(90, { ...vendor, guid: 9 }));
  room.main.free = 2;
  assert.ok(priority());
  items[2].stackSize = 1;
  assert.equal(priority(), 0);
  spare.itemType = 4;
  assert.ok(priority());
  spare.itemType = 8;
  m.elapsed = 6 * 3600000;
  assert.ok(priority());
});

test("recent terms compare current spares, room and the coin reserve without authorizing a transaction", async () => {
  const { marketRoute, observeMarket } = await import("../rynth/cybernetic/economy.js");
  const m = freshMemory(7);
  m.quests.earlyExit = true;
  m.loot = { 32: 101 };
  const spare = { itemType: 2, guid: 32, wcid: 101, value: 50, stackSize: 1 };
  const items = [{ wcid: 273, stackSize: 109 }, spare, { ...spare, guid: 33 }];
  const key = "shop:7:12345";
  const room = { main: { free: 3 }, freeItemSlots: 7 };
  const ask = (d = 60) => marketRoute({ wcid: 7, name: "Shopkeeper" }, key, d, room, m, items);
  observeMarket(m, "shop-quote", { key, at: 0, stock: 5, kitCost: 60, terms: { buyAcceptCategories: 4 } });
  assert.equal(ask().priority, 0);
  assert.ok(ask(4).priority); // reopen in reach
  items[0].stackSize++;
  assert.equal(ask().supplier, true);
  room.main.free = 1;
  assert.equal(ask().priority, 0);
  spare.itemType = 4;
  assert.ok(ask().priority);
  spare.bonded = true;
  assert.equal(ask().priority, 0);
  m.elapsed = 3600000;
  spare.bonded = false;
  spare.itemType = 2;
  assert.ok(ask().priority);
});

test("a modest purse can afford a proven kit at one placement without financing a speculative trip",async()=>{
  const {marketRoute,needsShop,observeMarket,outOfKits,shopOrder}=await import("../rynth/cybernetic/economy.js");
  const memory=freshMemory(7),key="shop:31224:403,1755";
  memory.quests.earlyExit=true;
  memory.elapsed=4100000;
  const room={main:{free:2},freeItemSlots:2},vendor={name:"Healer",wcid:31224};
  const coins={wcid:273,stackSize:67},items=[coins];
  const choose=k=>marketRoute(vendor,k,365,room,memory,items);
  observeMarket(memory,"shop-quote",{key,at:100,stock:1,kitCost:17});
  assert.equal(needsShop(items,memory,room),false);
  observeMarket(memory,"confirmed",{key,at:500,kind:"buy"});
  assert.equal(needsShop(items,memory,room),true);
  assert.equal(outOfKits(room,items,memory),true);
  assert.equal(choose(key).supplier,true);
  assert.equal(choose("shop:31224:403,1756").priority,0);
  const host={TryGetPackRoom:()=>room,TryGetVendorProfile:()=>null,
    TryGetVendorState:()=>({vendorGuid:32,sellMultiplier:1,items:[{itemGuid:7,wcid:628,value:18,stackSize:1}]})};
  assert.equal(shopOrder(host,32,items,memory),null);
  coins.stackSize=66;
  assert.equal(needsShop(items,memory,room),false);
  coins.stackSize=76;
  memory.noKits={31224:{name:"Healer",at:800}};
  assert.equal(needsShop(items,memory,room),false);
  delete memory.noKits;
  memory.elapsed+=21600000;
  assert.equal(needsShop(items,memory,room),false);
});

test("after a measured health rest, only the first proven kit can use the emergency reserve",async()=>{
  const {observeMarket,kitLimit,needsShop,shopOrder}=await import("../rynth/cybernetic/economy.js");
  const m=freshMemory(1),key="shop:1387:2880635138";
  m.level=20;
  m.elapsed=100000;
  m.quests.earlyExit=true;
  const room={main:{free:2},freeItemSlots:2};
  const items=[{wcid:273,stackSize:29}];
  const stock={itemGuid:77,wcid:628,value:16,stackSize:1};
  const host={TryGetPackRoom:()=>room,TryGetVendorProfile:()=>null,
    TryGetVendorState:()=>({vendorGuid:9,sellMultiplier:1,items:[stock]})};
  const buy=()=>shopOrder(host,9,items,m,null,key);
  observeMarket(m,"shop-quote",{key,at:450,stock:10,kitCost:16});
  observeMarket(m,"confirmed",{key,at:500,kind:"buy",spent:16});
  assert.equal(buy(),null);
  m.healthRestStudy={lying:{n:1}};
  assert.equal(kitLimit(m,items,key),16);
  assert.equal(needsShop(items,m,room),true);
  assert.equal(buy().kind,"buy");
  assert.equal(shopOrder(host,9,items,m,null,key+"1"),null);
  stock.value=17;
  observeMarket(m,"shop-quote",{key,at:99000,stock:10,kitCost:17});
  assert.equal(buy(),null);
  stock.value=16;
  items[0].stackSize=25;
  assert.equal(buy(),null);
  items[0].stackSize=29;
  items.push({wcid:628});
  assert.equal(buy(),null);
  items.pop();
  delete m.markets[key].bought;
  delete m.markets[key].kitPaid;
  m.resupply={key,until:90000,stall:{supplierKey:key,via:"placed",samples:2}};
  assert.equal(buy().kind,"buy");
  assert.equal(needsShop(items,m,room),true);
  m.resupply.stall.samples=1;
  assert.equal(buy(),null);
  m.resupply.stall.samples=2;
  m.elapsed+=600000;
  assert.equal(buy(),null);
});

test("a timed-out Sanamar walk gets one delayed retry for a proven, affordable kit",async()=>{
  const { retrySupplier }=await import("../rynth/cybernetic/economy.js");
  const key="shop:31224:403,1755",m=freshMemory(13),now=42536096;
  const stall={objCellId:853213212,x:88.83,y:81.75,z:40.01,wcid:31224,
    name:"Shopkeeper",kind:"vendor",via:"placed",supplierKey:key,samples:14};
  m.quests.earlyExit=true;
  m.elapsed=now;
  m.level=21;
  m.resupply={key,stall,until:now+600000};
  const site={blocked:1,failedAt:40869927,bought:38379687,kitPaid:17,quote:{at:38381887,kitCost:17}};
  const attempt={at:site.failedAt,outcome:"timeout",success:2,failures:5,deaths:0,reward:223.86,
    streak:2,cost:35693.05};
  m.markets={[key]:site};
  m.places[key]=attempt;
  const good=()=>retrySupplier(m,stall,1165);
  assert.ok(good());
  const here={objCellId:853147707,x:183.498,y:61.29,z:58.53};
  const ctx={memory:m,pose:here,atlas:[stall],live:[],stats,adaptive:true,autonomous:true,
    items:[{wcid:273,stackSize:1165}],room:{main:{free:2},freeItemSlots:2},kitUses:0};
  assert.ok(!goals(ctx).some(g=>g.key===key && g.supplier && g.restock));
  ctx.stats={...stats,level:21,vitals:{1:{current:117,max:117},3:{current:170,max:170}}};
  assert.ok(goals(ctx).some(g=>g.key===key && g.supplier && g.restock && g.priority===184));
  for (const change of [{blocked:2},{bought:undefined},{kitPaid:18},{bought:now},{quote:null}]) {
    m.markets[key]={...site,...change};
    assert.equal(good(),false);
  }
  m.markets[key]=site;
  assert.equal(retrySupplier(m,stall,66),false);
  assert.equal(retrySupplier(m,{...stall,samples:1},1165),false);
  assert.equal(retrySupplier(m,{...stall,objCellId:0x32db0100},1165),false);
  m.elapsed=site.failedAt+899999;
  assert.equal(good(),false);
  m.elapsed=now;
  m.cooldown[key]=now+100;
  assert.equal(good(),false);
  delete m.cooldown[key];
  attempt.outcome="blocked";
  assert.equal(good(),false);
  attempt.outcome="timeout";
  m.noKits={31224:{at:now}};
  assert.equal(good(),false);
});

test("a paid timeout can regain the shop search radius using clear scout choices",async()=>{
  const {returningStall,stallHeading,movingErrand}=await import("../rynth/cybernetic/resupply.js");
  const {crossesHazard}=await import("../rynth/cybernetic/prospect.js");
  const {worldToOutdoorCell,worldXY}=await import("../rynth/nav_frame.js");
  const point=(x,y,z=40)=>{const p=worldToOutdoorCell(x,y,z);return {...p,objCellId:p.lb};};
  const xy=p=>worldXY(p.objCellId,p.x,p.y);
  const key="shop:31224:403,1755",m=freshMemory(13),now=62000000;
  const stall={objCellId:853213212,x:88.83,y:81.75,z:40.01,wcid:31224,
    name:"Shopkeeper",kind:"vendor",via:"placed",supplierKey:key,samples:20};
  m.quests.earlyExit=true;
  m.elapsed=now;m.level=22;
  m.resupply={key,stall,until:now-900000};
  const site={blocked:1,failedAt:now-1500000,bought:now-4350000,kitPaid:17,quote:{at:now-4347000,kitCost:17}};
  m.markets={[key]:site};
  m.places[key]={at:site.failedAt,outcome:"timeout",success:2,failures:1,reward:70,streak:1,cost:5000,deaths:0};
  const grounds=[[9905,41969],[9905,41959],[9900,41957],[9900,41971],[9907,41964],
    [9895,41969],[9893,41964],[9895,41959]].map(([x,y])=>({...point(x,y),wcid:38943,level:200}));
  const town={shops:[{...stall}],grounds};
  const s={level:22,vitals:{1:{current:112,max:127},3:{current:175,max:182}}};
  const pack={free:17,mainFree:8,burdenPercent:146,pyreals:431,kitUses:0};
  const c={memory:m,stats:s,health:{pressure:0,deficit:0},bot:{
    combat:{underAttack:()=>false},host:{nearbyRangeM:60}},research:{dungeons:{network:{towns:[town]}},
    creatureLevels:{38943:200}},pack:()=>pack,kitUses:0,get now(){return m.elapsed;}};
  const start=point(10325,41914,-.89), items=[{wcid:273,stackSize:431}];
  const plan=(p=start,live=[])=>returningStall(c,p,live,items);
  const approach=plan();
  assert.equal(approach.direct,false);
  assert.equal(crossesHazard(approach.here,approach.there,approach.hazards),true);
  const lead={...start,kind:"scout",x:start.x-48,distance:48};
  for(const first of [{kind:"recover"},{kind:"hunt",guid:42,distance:40},{...lead,journey:"other"},
      {...lead,quest:"give"},{...lead,dungeon:101}])
    assert.equal(stallHeading([first,lead],start,approach)[0],first);
  for (const [o,k,value] of [[m,"pending",{}],[m,"assignment",{}],[m,"withdrawing",true],
      [m.resupply,"walkAt",now-120000],[m.resupply,"until",now+1],[site,"blocked",2],[site,"kitPaid",18],
      [m.places[key],"outcome","blocked"],[stall,"samples",2],[stall,"name","wrong"],[town,"shops",[]],
      [c,"kitUses",1],[pack,"mainFree",1],[pack,"burdenPercent",150],[s.vitals[1],"current",88],
      [s.vitals[3],"current",93],[c.health,"pressure",.4],[c.bot.host,"nearbyRangeM",30],
      [c.bot.combat,"underAttack",()=>true],[items[0],"stackSize",199]]) {
    const was=o[k];o[k]=value;
    assert.equal(plan(),undefined,k);
    o[k]=was;
  }
  assert.equal(plan(point(10620,41957)),undefined);
  assert.equal(plan(start,[{...start,kind:"vendor",guid:44,wcid:45}]),undefined);
  assert.equal(plan(start,[{...start,kind:"creature"}]),undefined);
  let here=start,shop;
  for(let i=0;i<14;i++){
    const retry=plan(here);
    const options=goals({pose:here,memory:m,stats:s,live:[],atlas:retry.direct?[retry.stall]:[],
      items,adaptive:true,autonomous:true,kitUses:0,room:{main:{free:8},freeItemSlots:17}});
    const g=stallHeading(options,here,retry)[0];
    if (g.kind==="shop") { shop=g; break; }
    assert.equal(g.stallApproach,key);
    assert.ok(distance(g,stall)<=distance(here,stall)-24);
    assert.equal(crossesHazard(xy(here),xy(g),retry.hazards),false);
    here=g;
    m.resupply.walkAt ??= c.now;
    m.elapsed+=8300;
  }
  assert.equal(shop?.key,key);
  assert.ok(shop.paidRetry && shop.supplier && shop.restock && shop.distance<=420);
  assert.equal(crossesHazard(xy(here),xy(shop),approach.hazards),false);
  c.goal={...shop,start:c.now};
  m.elapsed+=15000;
  const moved=point(...xy(here).map((v,i)=>v+.2*(xy(shop)[i]-v)));
  assert.ok(movingErrand(c,moved,"replan"));
  site.blocked=2;
  assert.equal(movingErrand(c,shop,"replan"),undefined);
});

test("stocking up to twelve Handy kits requires consecutive receipts, space and a live counter",async()=>{
  const {needsShop,observeMarket,reserveKit,shopOrder,stockRoom}=await import("../rynth/cybernetic/economy.js");
  const key="shop:31224:403,1755",vendor={objCellId:853213212,x:88.83,y:81.75,z:40.01,
    wcid:31224,name:"Shopkeeper",kind:"vendor",guid:23};
  const memory=freshMemory(13);
  Object.assign(memory,{elapsed:3000,level:22,healthRestStudy:{lying:{n:1}}});
  memory.quests.earlyExit=true;
  const room={main:{free:3},freeItemSlots:12};
  const kit={wcid:628,name:"Handy Healing Kit",stackSize:1};
  const coins={wcid:273,stackSize:117};
  const items=[{...kit,guid:8},{...kit,guid:9},coins];
  const stock={...kit,itemGuid:5,value:17};
  const c={memory,items,room,burden:98,pose:{...vendor,x:89.3,y:80.73},live:[vendor],atlas:[],
    stats:{...stats,level:22,vitals:{1:{current:95,max:95},3:{current:110,max:150}}},
    adaptive:true,autonomous:true,kitUses:40};
  const host={TryGetVendorState:vendorGuid=>({vendorGuid,items:[stock],sellMultiplier:1}),
    TryGetVendorProfile:()=>null,TryGetPackRoom:()=>room,TryGetBurden:()=>c.burden};
  const offer=(ctx={})=>goals({...c,...ctx}).find(g=>g.reserveKit);
  const order=(uses=40,flag=true)=>shopOrder(host,23,items,memory,null,key,uses,flag);
  const buy=(change={})=>observeMarket(memory,"confirmed",{key,kind:"buy",spent:17,wcid:628,
    before:1,at:1200,...change});
  observeMarket(memory,"shop-quote",{key,stock:2,kitCost:17,at:900});
  assert.equal(offer(),undefined);
  for(const change of [{before:0},{wcid:727},{spent:0},{spent:18},{at:3200},{magic:"scarab"}]) {
    buy(change);
    assert.equal(offer(),undefined);
  }
  buy();
  assert.equal(needsShop(items,memory,room),false);
  assert.equal(offer().key,key);
  assert.equal(order().reserveKit,true);
  assert.equal(order().before,2);
  assert.equal(order(40,false),null);
  const unbuffed={...memory,meleeBuild:true,magicPack:true};
  for (const freeItemSlots of [5,8,9]) {
    assert.equal(reserveKit(unbuffed,items,key,40,{...room,freeItemSlots},c.burden),freeItemSlots>8);
    assert.ok(reserveKit({...unbuffed,auraAt:2300},items,key,40,{...room,freeItemSlots},c.burden));
  }
  for(const change of [{live:[],atlas:[vendor]},{live:[{...vendor,guid:undefined}]},
      {pose:{...c.pose,x:92}},{autonomous:false},{kitUses:undefined},{kitUses:41},{kitUses:1},
      {room:{...room,main:{free:2}}},{room:{...room,freeItemSlots:4}},{burden:99},{burden:149},{burden:undefined}])
    assert.equal(offer(change),undefined);
  for(const change of [{level:9},{burdenHold:true},{assignment:{}},
      {danger:{until:4000}},{shopAfter:3100},{elapsed:31200},{cooldown:{[key]:4000}}])
    assert.equal(reserveKit({...memory,...change},items,key,40,room,c.burden),false);
  c.burden=153;
  assert.equal(order(),null);
  c.burden=98;stock.value=18;
  assert.equal(order(),null);
  stock.value=17;coins.stackSize=116;
  assert.equal(order(),null);
  coins.stackSize=117;items[0].name="Healing Kit";
  assert.equal(order(),null);
  items[0].name=kit.name;
  assert.equal(order(21).reserveKit,true);
  items.push({...kit,guid:10});
  assert.equal(order(),null);
  buy({before:2,at:2900});
  items.pop();
  assert.equal(order(),null);
  items.push({...kit,guid:10,containerId:0});
  coins.stackSize=400;
  const tight={main:{free:2},freeItemSlots:18,packs:[{guid:501,free:16}]};
  assert.equal(stockRoom(memory,items,key,60,tight,c.burden).pack,501);
  for (let n=3;n<12;n++) {
    const next=order(20*n);
    assert.equal(next.before,n);
    assert.equal(next.reserveKit,true);
    items.push({...kit,guid:100+n});
    coins.stackSize-=17;
    assert.equal(order(20*(n+1)),null);
    buy({before:n,at:memory.elapsed});
    memory.elapsed+=2000;
  }
  assert.equal(order(240),null);
  assert.equal(needsShop(items,memory,room),false);
});

test("a measured low kit buys before the next spare sale once room and price allow",async()=>{
  const {shopOrder}=await import("../rynth/cybernetic/economy.js");
  const m=freshMemory(1);
  m.quests.earlyExit=true;m.loot={52:321};
  const spare={guid:52,itemType:4,wcid:321,value:40,stackSize:1};
  const coins={wcid:273,stackSize:110};
  const items=[spare,{...spare,guid:53},coins,{wcid:628,stackSize:1}];
  const stock=[{itemGuid:101,wcid:628,value:60,stackSize:1}];
  const main={free:2};
  const host={TryGetVendorProfile:vendorGuid=>({vendorGuid,buyAcceptCategories:4}),
    TryGetVendorState:vendorGuid=>({vendorGuid,items:stock,sellMultiplier:1,buyMultiplier:1}),
    TryGetPackRoom:()=>({freeItemSlots:4,main})};
  const order=uses=>shopOrder(host,11,items,m,null,"shop:1:2",uses);
  assert.equal(order(4).kind,"buy");
  assert.equal(order(6).kind,"sell");
  assert.equal(order().kind,"sell");
  main.free=1;
  assert.equal(order(4).kind,"sell");
  main.free=2;coins.stackSize=109;
  assert.equal(order(4).kind,"sell");
  coins.stackSize=110;items.pop();
  assert.equal(order(0).kind,"buy");
});

test("shop observations distinguish rejected spares from missing terms without recording item identities", async () => {
  const { shopOrder } = await import("../rynth/cybernetic/economy.js");
  const memory = freshMemory(2);
  memory.loot = { 52: 321 };
  const spare = { guid: 52, itemType: 4, wcid: 321, value: 40, stackSize: 1 };
  const items = [spare, { ...spare, guid: 53 }];
  const stock = [{ itemGuid: 83294, name: "Healing Kit", wcid: 628, value: 60, stackSize: 1 }];
  const host = { TryGetVendorState: vendorGuid => ({ vendorGuid, items: stock, sellMultiplier: 1, buyMultiplier: 1 }),
    TryGetPackRoom: () => ({ freeItemSlots: 5, main: { free: 3 } }) };
  for (const [vendorGuid, mask, expected] of [[11, 4, 1], [11, 8, 0], [81, 4, undefined]]) {
    host.TryGetVendorProfile = () => ({ vendorGuid, buyAcceptCategories: mask, stock });
    let quote;
    const order = shopOrder(host, 11, items, memory, (rows, data) => { quote = data; });
    assert.equal(quote.accepted, expected);
    assert.equal(quote.spares, 1);
    assert.equal(quote.kitCost, 60);
    assert.equal(quote.terms?.buyAcceptCategories, vendorGuid === 11 ? mask : undefined);
    assert.deepEqual(quote.declined, vendorGuid === 11 ? mask === 4 ? [] : [4] : undefined);
    assert.equal(order?.kind, expected ? "sell" : undefined);
    assert.doesNotMatch(JSON.stringify(quote), /guid|83294|Healing Kit/i);
  }
});

test("a specialist is a travel hypothesis, a quote can reverse it and a sale still needs live acceptance", async () => {
  const { marketRoute, observeMarket, shopOrder } = await import("../rynth/cybernetic/economy.js");
  const memory = freshMemory(75);
  memory.quests.earlyExit = true;
  const item = { itemType: 8, wcid: 42, guid: 519, value: 180, stackSize: 1, containerId: 0 };
  const items = [item, { ...item, guid: 111 }];
  const room = { main: { free: 1 }, freeItemSlots: 2 };
  const jewel = { name: "Village Jeweller", kind: "vendor", objCellId: 0x34d90101, wcid: 981,
    x: 38, y: 10, z: 12, via: "placement" };
  const context = { pose: { ...jewel, objCellId: 0x33d90005, x: 10 }, atlas: [jewel], live: [],
    items, room, memory, stats, adaptive: true };
  const find = () => goals(context).find(g => g.kind === "shop");
  assert.equal(find(), undefined);
  memory.loot = { 519: 42 };
  const lead = find();
  assert.equal(lead.buyer, "title");
  assert.equal(lead.distance, 220);
  jewel.x = 61;
  assert.equal(find(), undefined);
  jewel.x = 38;
  item.attuned = 1;
  assert.equal(find(), undefined);
  item.attuned = 0;
  const terms = { buyAcceptCategories: 7, buyMultiplier: .9 };
  const note = () => observeMarket(memory, "shop-quote", { key: lead.key, at: memory.elapsed, stock: 4, terms: { ...terms } });
  note();
  assert.equal(find(), undefined);
  terms.buyAcceptCategories = 8;
  note();
  jewel.name = "Trading Post";
  assert.equal(find().buyer, "quote");
  const host = { TryGetVendorState: vendorGuid => ({ vendorGuid, items: [], buyMultiplier: .9 }),
    TryGetPackRoom: () => room, TryGetVendorProfile: vendorGuid => ({ vendorGuid, buyAcceptCategories: 7 }) };
  assert.equal(shopOrder(host, 18, items, memory), null);
  host.TryGetVendorProfile = vendorGuid => ({ vendorGuid, buyAcceptCategories: 8 });
  assert.equal(shopOrder(host, 18, items, memory).kind, "sell");
  for (const [name, category] of [["Tailor",4], ["Armourer",2], ["Weaponsmith",1], ["Jeweler",8], ["Gem Seller",8]]) {
    item.itemType = category;
    assert.equal(marketRoute({ name }, "shop:3:10", 60, room, memory, items).buyer, "title");
  }
});

test("a loaded hunter with 184 charges can finish a paid trip from the real landing",()=>{
  const memory=freshMemory(78);
  const pose={objCellId:0x32dd0019,x:89,y:80,z:94};
  const stall={...pose,objCellId:0x32db001c,wcid:31224,name:"Shopkeeper",kind:"vendor",via:"placed"};
  const key=stall.supplierKey="shop:31224:403,1755";
  memory.quests.earlyExit=true;
  const club={wcid:7790,name:"Electric Spiked Club",guid:6,value:137,stackSize:1,itemType:1};
  const items=[club,{wcid:628,stackSize:1},{wcid:273,stackSize:1234}];
  const room={main:{free:2},freeItemSlots:5,heavy:true,weapons:[club]};
  const terms={buyAcceptCategories:263,buyMultiplier:.2};
  const site={blocked:0,quote:{at:2000,terms},sold:2000};
  const visit={key,stall,arrivedAt:5000,until:605000};
  Object.assign(memory,{level:24,elapsed:10000,loot:{6:7790},saleVisit:visit,markets:{[key]:site}});
  const stats={level:24,vitals:{1:{current:129,max:131},3:{current:129,max:189}}};
  const ask=()=>goals({pose,atlas:[stall],live:[],items,room,memory,stats,adaptive:true,
    kitUses:184,autonomous:true,limitTravel:true}).find(p=>p.kind==="shop"&&p.restock);
  assert.equal(ask()?.buyer,"quote");
  for(const [obj,k,value] of [[room,"weapons",[]],[site,"sold",null],[site,"blocked",1],[memory,"withdrawing",true],
    [memory,"danger",{until:50000}],[visit,"until",8000],[terms,"buyAcceptCategories",256],
    [stats.vitals[3],"current",20],[memory,"assignment",{}]]) {
    const old=obj[k];obj[k]=value;
    assert.equal(ask(),undefined,k);
    obj[k]=old;
  }
});

test("a kitless traveller can seek a gem seller near home after blocked indoor visits",()=>{
  const memory=freshMemory(78);
  const home={objCellId:0xa9b40019,x:84,y:7.1,z:94,at:150000};
  memory.quests.earlyExit=true;
  const gem={...home,objCellId:0xa9b40000,x:125,y:32,name:"Novedion the Gem Seller",
    wcid:9423,kind:"vendor",via:"placed"};
  const key="shop:9423:1357,1441";
  const field={...home,objCellId:0xabb90004};
  const item={itemType:8,wcid:297,guid:519,value:77,stackSize:1,containerId:0};
  const money={wcid:273,stackSize:13};
  const items=[item,{...item,guid:514},money];
  const room={main:{free:2},freeItemSlots:2};
  const site={blocked:12,failedAt:120000};
  Object.assign(memory,{level:20,elapsed:200000,loot:{519:297},returnPoint:home,
    markets:{"shop:716:2847146263":site}});
  const c={memory,now:memory.elapsed,kitUses:0,research:{outdoorBuyers:[gem]},
    stats:{level:20,vitals:{1:{current:112,max:115},3:{current:162,max:165}}},
    bot:{host:{RecallToLifestone(){},nearbyRangeM:60,TryGetPackRoomCached:()=>room},
      combat:{underAttack:()=>false}}};
  const ask=(live=[])=>buyerReturn(c,field,items,live);
  assert.equal(ask(),key);
  assert.equal(ask([{...field,kind:"creature"}]),undefined);
  for(const [obj,attr,change] of [[gem,"via","generator"],[item,"attuned",true],[money,"stackSize",200],
      [site,"blocked",2],[c,"kitUses",2],[c.bot.host,"nearbyRangeM",12],[memory,"saleAfter",250000],
      [gem,"objCellId",0xa9b40117],[memory,"pending",{}],[home,"x",12]]){
    const old=obj[attr];obj[attr]=change;
    assert.equal(ask(),undefined,attr);
    obj[attr]=old;
  }
  memory.markets[key]={blocked:0,quote:{at:199999,terms:{buyAcceptCategories:7,buyMultiplier:.5}}};
  assert.equal(ask(),undefined);
  delete memory.markets[key];
  memory.saleVisit={key,until:memory.elapsed+120000};
  const plan=goals({pose:home,atlas:[gem],live:[],items,room,memory,stats:c.stats,adaptive:true,
    kitUses:0,autonomous:true});
  assert.ok(plan.some(g=>g.kind==="shop" && g.key===key && g.buyer==="title"));
});

test("with space left a prior gem buyer may fund kits through one verified duplicate sale",async()=>{
  const {marketRoute,needsShop,shopOrder}=await import("../rynth/cybernetic/economy.js");
  for(const mode of ["last","empty","stocked","paid","young","trade","retry","stale","unknown","stale-quote",
    "insufficient","changed","mask","unbound","unpriced","one","attuned","equipped","bag","spare","claim",
    "mismatch","close","threat","town","combat","charge","danger","failed"]) {
    const m=freshMemory(42);
    m.quests.earlyExit=true;
    const home={objCellId:0xa9b40019,x:84,y:7.1,z:94,at:23000000};
    const field={...home,objCellId:0xabb90004};
    const gem={...home,objCellId:0xa9b40000,x:125,y:32,name:"Novedion the Gem Seller",
      wcid:9423,kind:"vendor",via:mode==="town"?"generator":"placed"};
    const key="shop:9423:1357,1441",uses=mode==="empty"?0:mode==="stocked"?2:mode==="charge"?undefined:1;
    const item={itemType:8,wcid:297,guid:519,value:120,stackSize:1,containerId:0};
    const money={wcid:273,stackSize:mode==="paid"?100:31};
    const items=[item,money];
    if(mode!=="one")items.push({...item,guid:513,value:240});
    if(mode!=="empty")items.push({guid:1,wcid:628,stackSize:1});
    if(mode==="attuned")item.attuned=1;
    if(mode==="equipped")item.equipMask=1;
    if(mode==="insufficient")item.value=60;
    if(mode==="spare")items.push({...item,wcid:295,guid:403,value:260},{...item,wcid:295,guid:404});
    const room={freeItemSlots:13,main:{free:9}};
    const terms={buyAcceptCategories:2056,buyMultiplier:.9};
    const market={sold:mode==="unknown"?undefined:mode==="stale"?2400000:8000000,blocked:mode==="failed"?1:0,
      quote:{terms,at:mode==="stale-quote"?2400000:7999500}};
    Object.assign(m,{elapsed:24000000,level:mode==="young"?9:17,returnPoint:home,
      loot:mode==="unbound"?{}:{519:297,403:295},markets:{[key]:market}});
    if(mode==="trade")m.pending={};
    if(mode==="retry")m.saleAfter=m.elapsed+1500;
    if(mode==="danger")m.danger={until:m.elapsed+1500};
    if(mode==="claim")m.assignment={};
    if(mode==="bag")item.requiresBackpackSlot=true;
    const host={RecallToLifestone(){},nearbyRangeM:60,TryGetPackRoomCached:()=>room,
      TryGetPackRoom:()=>room,TryGetVendorProfile:vendorGuid=>({vendorGuid:mode==="mismatch"?9:vendorGuid,
        buyAcceptCategories:mode==="mask"?7:2056}),
      TryGetVendorState:vendorGuid=>({vendorGuid,items:[],
        buyMultiplier:mode==="unpriced"?undefined:mode==="changed"?.25:.9})};
    const c={memory:m,now:m.elapsed,kitUses:uses,research:{outdoorBuyers:[gem]},
      stats:{level:m.level,vitals:{1:{current:94,max:94},3:{current:133,max:136}}},
      bot:{host,combat:{underAttack:()=>mode==="combat"}}};
    const live=mode==="threat"?[{...field,kind:"creature"}]:[];
    const back=buyerReturn(c,mode==="close"?home:field,items,live);
    const eligible=["last","empty","spare","mask","unpriced","changed","mismatch"].includes(mode);
    assert.equal(back,eligible?key:undefined,mode);
    if (!eligible) continue;
    assert.ok(needsShop(items,m,room,uses));
    assert.equal(marketRoute(gem,key,45,room,m,items,uses).funding,true);
    assert.equal(marketRoute(gem,key,241,room,m,items,uses).funding,undefined);
    m.saleVisit={key,until:c.now+120000};
    const plan=goals({pose:home,atlas:[gem],live:[],items,room,memory:m,stats:c.stats,adaptive:true,
      kitUses:uses,autonomous:true});
    assert.equal(plan.find(g=>g.key===key)?.priority,182,mode);
    const order=()=>shopOrder(host,3,items,m,null,key,uses);
    const sale=order();
    assert.equal(sale?.item,["last","empty","spare"].includes(mode)?519:undefined,mode);
    if(sale) {
      assert.equal(sale.kind,"sell");
      money.stackSize+=108;
      assert.equal(order(),null);
    }
  }
});

test("change and split side-pack space are usable before a last kit is empty",async()=>{
  const {makeRoom,roomForKit}=await import("../rynth/cybernetic/economy.js");
  const m=freshMemory(3);
  m.quests.earlyExit=true;m.loot={1:55};
  const room={freeItemSlots:3,main:{free:1},packs:[{guid:99,free:1},{guid:98,free:1}]};
  const coins={guid:2,wcid:273,stackSize:170,maxStackSize:25000};
  const stacks=[coins,{...coins,guid:3,stackSize:25}];
  assert.equal(makeRoom(stacks,m,room).amount,25);
  assert.equal(makeRoom(stacks,m,{...room,freeItemSlots:7}),null);
  assert.equal(makeRoom(stacks.map(i=>({...i,wcid:691})),m,room),null);
  const items=[coins,{guid:1,wcid:55,itemType:8,stackSize:1,value:50,containerId:0},{wcid:628}];
  assert.equal(roomForKit(items,m,room,false,5).pack,99);
  assert.equal(roomForKit(items,m,room,false,6),null);
  assert.equal(roomForKit(items,m,room,false,undefined),null);
});

test("only exact looted household duplicates and excess supplies may be sold",async()=>{
  const {surplus,shopOrder}=await import("../rynth/cybernetic/economy.js");
  const m=freshMemory(3);
  m.quests.earlyExit=true;
  let guid=0;
  const copies=(wcid,name,itemType,n)=>Array.from({length:n},()=>
    ({guid:++guid,wcid,name,itemType,value:100+guid,stackSize:1,containerId:0}));
  const mugs=copies(161,"Mug",256,2);
  const items=[...mugs,...copies(513,"Plain Lockpick",16384,3),...copies(27331,"Minor Mana Stone",524288,4),
    ...copies(307,"Shortbow",256,2),...copies(168,"Tankard",256,1)];
  m.loot=Object.fromEntries(items.map(x=>[x.guid,x.wcid]));
  const spares=()=>surplus(items,m).map(i=>i.guid);
  assert.deepEqual(spares(),[1,3,6]);
  for(const change of [{name:"Special Mug"},{itemType:16384},{bonded:true},{attuned:true},
    {equipMask:1},{requiresBackpackSlot:true},{value:0},{stackSize:2},{guid:777},{guid:1}]) {
    items[1]={...mugs[1],...change};
    assert.deepEqual(spares(),[3,6]);
  }
  items[1]=mugs[1];
  const terms={vendorGuid:10,buyAcceptCategories:256,minValue:0,maxValue:99999};
  const host={TryGetVendorState:()=>({vendorGuid:10,items:[],buyMultiplier:.2}),
    TryGetVendorProfile:()=>terms,TryGetPackRoom:()=>({freeItemSlots:3,main:{free:1}})};
  assert.equal(shopOrder(host,10,items,m).item,1);
  terms.buyAcceptCategories=1;
  assert.equal(shopOrder(host,10,items,m),null);
});

test("two remaining slots can be consolidated for a kit or payment without consuming a slot", async () => {
  const { roomForKit } = await import("../rynth/cybernetic/economy.js");
  const m = freshMemory(3);
  m.quests.earlyExit = true;
  m.loot = { 1: 55 };
  const room = { freeItemSlots: 2, main: { free: 1 }, packs: [{ guid: 99, free: 1 }] };
  const spare = { guid: 1, wcid: 55, itemType: 8, stackSize: 1, value: 50, containerId: 0 };
  const items = [spare, { guid: 3, wcid: 273, stackSize: 100 }];
  assert.equal(roomForKit(items, m, room).pack, 99);
  assert.equal(roomForKit([...items, { wcid: 628 }], m, room), null);
  assert.equal(roomForKit([...items, { wcid: 628 }], m, room, false, 2).pack,99);
  assert.equal(roomForKit([...items, { wcid: 628 }], m, room, false, 6),null);
  assert.equal(roomForKit(items, m, { ...room, packs: [{ guid: 99, free: 0 }] }), null);
  assert.equal(roomForKit(items, m, { ...room, freeItemSlots: 1 }), null);
  items[1].stackSize = 10;
  assert.equal(roomForKit(items, m, room), null);
  room.main.free = 0;
  room.packs.push({ guid: 98, free: 1 });
  assert.equal(roomForKit(items, m, room), null);
  items.push({ ...spare, guid: 22 });
  assert.equal(roomForKit(items, m, room).item, 1);
  m.cooldown.cram = 500;
  assert.equal(roomForKit(items, m, room), null);
});

test("an observed lack of kits rules out buying trips while keeping eligible sales", async () => {
  const { rememberStock, shopPriority } = await import("../rynth/cybernetic/economy.js");
  const memory = freshMemory(1);
  const seller = { wcid: 30037, name: "Shopkeeper Tod Burgni" };
  const room = { main: { free: 2 }, freeItemSlots: 4 };
  const item = { guid: 1, wcid: 55, stackSize: 1, itemType: 4, value: 13 };
  const items = [item, { ...item, guid: 2 }];
  const priority = () => shopPriority(seller, room, memory, items);
  rememberStock(memory, seller, []);
  assert.ok(priority());
  rememberStock(memory, seller, [{ wcid: 379 }]);
  assert.equal(priority(), 0);
  assert.ok(shopPriority({ ...seller, name: "Another shopkeeper" }, room, memory, items));
  memory.loot = { 1: 55 };
  assert.equal(priority(), 135);
  memory.loot = {};
  memory.elapsed = 3600000;
  assert.ok(priority());
  rememberStock(memory, seller, [{ wcid: 379 }]);
  rememberStock(memory, seller, [{ wcid: 628 }]);
  assert.ok(priority());
});

test("the planner prioritizes a nearby healer over a scrivener", () => {
  const live = ["Apprentice Scrivener of Creature Magic", "Healer Deme du Laur"]
    .map((name, i) => ({ ...pose, name, wcid: 30022 + i, kind: "vendor", x: 10 + i }));
  const m = freshMemory(3);
  const context = { pose, memory: m, stats, live, atlas: [], items: [{ wcid: 273, stackSize: 500 }],
    room: { freeItemSlots: 12, main: { free: 4 } } };
  assert.deepEqual(goals(context).map(g => g.name), [live[1].name]);
});

test("after the Academy, running out of kits puts the healer in reach of the Sanamar lifestone", () => {
  const memory = freshMemory(2);
  memory.quests.earlyExit = true;
  const healer = { objCellId: 0x32d90131, x: 153, y: 59, z: 52, wcid: 30039,
    name: "Healer Deme du Laur", kind: "vendor", via: "placement" };
  const coins = { wcid: 273, stackSize: 140 };
  const context = { pose: { objCellId: 0x33d90008, x: 5.7, y: 186.28, z: 52 },
    memory, stats, live: [], atlas: [healer], adaptive: true, items: [coins],
    room: { freeItemSlots: 26, main: { free: 2 } } };
  const offer = changes => goals({ ...context, ...changes }).find(g => g.kind === "shop");
  const trip = offer();
  assert.ok(trip.distance > 120 && trip.distance < 140 && trip.priority > 100);
  assert.equal(offer({ adaptive: false }), undefined);
  assert.equal(offer({ items: [coins, { wcid: 628 }] }), undefined);
  assert.equal(offer({ items: [{ ...coins, stackSize: 50 }] }), undefined);
  assert.equal(offer({ atlas: [{ ...healer, y: 0 }] }), undefined);
  memory.cooldown[trip.key] = 600000;
  assert.equal(offer(), undefined);
});

test("street visits cross a measured threshold in both directions and reject windows", () => {
  const street = { objCellId: 0xa9b00006, x: 5.62, y: 135.96, z: 60 };
  const keeper = { objCellId: 0xa9b00102, x: 37.54, y: 152.01, z: 58.01,
    kind: "vendor", wcid: 4433, name: "Hudriffa the Shopkeeper" };
  const door = { other: 0xa9b0ffff, normal: { x: 0, y: -1, z: 0 },
    at: { x: 32484.35, y: 33942.35, z: 59.25 }, height: 2.5, bottom: 58 };
  const graph = new Map([[keeper.objCellId, { pos: { x: 32484, y: 33947.7, z: 58 },
    exits: [door.other], neighbors: [], doors: [door] }]]);
  const memory = freshMemory(9);
  memory.quests.earlyExit = true;
  const context = { pose: street, memory, graph, stats, live: [keeper], atlas: [],
    items: [{ wcid: 273, stackSize: 500 }], room: { freeItemSlots: 12, main: { free: 4 } } };
  const [goal] = goals(context);
  assert.equal(goal.kind, "shop");
  assert.equal(route(null, street, goal), null);
  const enter = route(graph, street, goal);
  assert.equal(enter[0].lb, 0xa9b0000f);
  assert.ok(Math.abs(enter[0].y - 147.85) < .01);
  assert.ok(enter[1].doorway && enter[2].doorway && enter[1].y < enter[2].y);
  assert.equal(enter.at(-1).lb, keeper.objCellId);
  const [leave] = goals({ ...context, pose: keeper, items: [] });
  assert.equal(leave.kind, "leave");
  const out = route(graph, keeper, leave);
  assert.deepEqual(out.at(-1), enter[0]);
  assert.ok(out[0].y > out[1].y);
  door.height = 1.5;
  assert.equal(route(graph, street, goal), null);
  assert.equal(route(graph, keeper, leave), null);
  door.height = 1.833;
  door.bottom = 59.14;
  assert.equal(route(graph, street, goal), null);
  const next = keeper.objCellId + 4;
  graph.get(keeper.objCellId).neighbors.push(next);
  graph.set(next, { pos: { x: 32484, y: 33943, z: 58 }, exits: [door.other],
    neighbors: [keeper.objCellId], doors: [{ ...door, height: 2.6, bottom: 58 }] });
  assert.equal(route(graph, street, goal)[1].lb, next);
  assert.equal(route(graph, keeper, leave).at(-2).lb, next);
});

test("a flat street below the only remaining balcony cannot walk straight onto it",()=>{
  const pose={objCellId:0xa9b3003c,x:180.13,y:77.1,z:116};
  const inside={kind:"shop",objCellId:0xa9b30105,x:183,y:80,z:119};
  const other=0xa9b3ffff;
  const door={other,normal:{x:1,y:0,z:0},at:{x:32630,y:34450,z:120.25},height:2.5,bottom:119};
  const graph=new Map([[inside.objCellId,{pos:{x:32629,y:34450,z:119},exits:[other],
    neighbors:[],doors:[door]}]]);
  const landing=(x,y)=>{ assert.equal(x,32632.5); assert.equal(y,34450); return 116; };
  assert.equal(route(graph,pose,inside,null,landing),null);
  assert.equal(route(graph,pose,inside,null,()=>NaN)[0].z,119);
  assert.equal(route(graph,pose,inside,null,()=>119)[0].z,119);
  assert.equal(route(graph,{...pose,z:119},inside,null,landing)[0].z,119);
  assert.equal(route(graph,inside,{...pose,kind:"leave"},null,landing).at(-1).z,119);
});

test("two entrances sharing a Sanamar outdoor cell are distinct attempts, with the real door legs", async () => {
  const start = { objCellId: 0x32d9003c, x: 182.9, y: 89.92, z: 52 };
  const healer = { objCellId: 0x32d90131, x: 152.9, y: 59.9, z: 52,
    kind: "vendor", wcid: 30039, name: "Healer Deme du Laur" };
  const other = 0x32d9ffff;
  const door = (x, y, nx, ny, height = 2.5, bottom = 52) => ({
    other, normal: { x: nx, y: ny, z: 0 }, at: { x: 9600 + x, y: 41664 + y, z: 53.25 }, height, bottom,
  });
  const graph = new Map([[healer.objCellId, { pos: { x: 9752.9, y: 41723.9, z: 52 },
    exits: [other], neighbors: [], doors: [
      door(149.21, 61.2, -1, 0), door(156.58, 62.4, 1, 0, 1.5, 53), door(152.85, 64.99, 0, 1),
    ] }]]);
  const memory = freshMemory(10);
  const ctx = { memory, pose: start, graph, stats, adaptive: true, atlas: [healer], live: [],
    items: [{ wcid: 273, stackSize: 300 }], room: { main: { free: 3 }, freeItemSlots: 34 } };
  const next = () => goals(ctx).find(g => g.kind === "shop");
  const first = next();
  const north = route(graph, start, first);
  assert.ok(Math.abs(north[0].y - 67.49) < .01 && north[1].y > north[2].y);
  const { doorGraph, senseDoors } = await import("../rynth/cybernetic/doors.js");
  const host = { TryGetObjectState: id => id === 11 ? 0x10008 : 0x1000c,
    TryGetObjectBoolProperty: () => false };
  const leaves = [{ ...start, x: 152.85, y: 65.3, guid: 11, kind: "door" },
    { ...start, x: 148.54, y: 61.2, guid: 12, kind: "door" }];
  const observed = () => doorGraph(graph,senseDoors(host,leaves,memory));
  const openWest = route(observed(),start,first);
  assert.equal(openWest[1].passage.guid,12);
  assert.equal(openWest[1].passage.mode,"open");
  host.TryGetObjectState = () => 0x10008;
  host.TryGetObjectBoolProperty = (id,key) => id === 11 && key === 3;
  assert.equal(route(observed(),start,first)[1].passage.guid,12);
  host.TryGetObjectBoolProperty = (_,key) => key === 3;
  assert.equal(route(observed(),start,first),null);
  assert.deepEqual(route(graph,start,first),north);
  record(memory, first.key, "blocked", 23000);
  memory.places[first.key].failedEntrance = { ...north[0], objCellId: north[0].lb, at: 0 };
  memory.elapsed = 130000;
  const west = route(graph, start, next());
  assert.equal(north[0].lb, west[0].lb);
  assert.ok(Math.abs(west[0].x - 146.71) < .01 && west[1].x < west[2].x);
  memory.elapsed = 1800000;
  assert.deepEqual(route(graph, start, next()), north);
  // A repeated failure can defer the trip for a full hour. Keep the
  // alternate useful when the character finally returns to town.
  memory.markets = { [first.key]: { blocked: 10, failedAt: 0 } };
  memory.elapsed = 3900000;
  assert.deepEqual(route(graph, start, next()), west);
  host.TryGetObjectBoolProperty = () => false;
  host.TryGetObjectState = id => id === 11 ? 0x1000c : 0x10008;
  assert.equal(route(observed(),start,next())[1].passage.guid,11);
  memory.elapsed = 10800000;
  assert.deepEqual(route(graph, start, next()), north);
  // Last observed outside near the north door, now on the inside of
  // the failed west door. Never replace the selected exit during follow.
  memory.quests.earlyExit = true;
  memory.streetPose = { ...north[0], objCellId: north[0].lb, x: 153.15, y: 65.88, at: memory.elapsed - 150000 };
  const room = { ...healer, x: 149.4, y: 61 };
  const leave = () => goals({ ...ctx, pose: room, atlas: [], items: [] }).find(g => g.kind === "leave");
  const out = leave();
  assert.equal(out.y, north[0].y);
  assert.deepEqual(route(graph, room, out).at(-1), north[0]);
  memory.blockedExit = { ...out, at: memory.elapsed };
  memory.cooldown[out.key] = memory.elapsed + 30000;
  assert.notEqual(out.key,leave().key);
  assert.deepEqual(route(graph, room, leave()).at(-1), west[0]);
});

test("a vendor directly behind an open counter is approached from the pavement", () => {
  const street = { objCellId: 0x33d9000a, x: 36, y: 34, z: 52 };
  const keeper = { objCellId: 0x33d90101, kind: "shop", x: 28.27, y: 38.58, z: 52.08 };
  const door = { other: 0x33d9ffff, normal: { x: 0, y: 1, z: 0 },
    at: { x: 9820.27, y: 41703.18, z: 54.33 }, height: 2.1, bottom: 53.2 };
  const graph = new Map([[keeper.objCellId, { floorZMin: 52.08,
    exits: [door.other], neighbors: [], doors: [door] }]]);
  const [post] = route(graph, street, keeper);
  assert.ok(post.counter && post.y > 40 && post.lb === street.objCellId);
  assert.equal(route(graph, street, { ...keeper, x: 27 }), null);
  assert.equal(route(graph, street, { ...keeper, skipCounter: true }), null);
});

test("a recessed shop counter keeps a street-side stop inside normal use range", () => {
  const street = { objCellId: 0x33d9000a, x: 36, y: 34, z: 52 };
  const seller = { objCellId: 0x33d90106, kind: "shop", x: 14.28, y: 36.98, z: 52.01 };
  const door = { other: 0x33d9ffff, normal: { x: 1, y: 0, z: 0 },
    at: { x: 9807.896, y: 41701.01, z: 53.75 }, height: 1.5, bottom: 53 };
  const room = { floorZMin: 52, exits: [door.other], neighbors: [], doors: [door] };
  const graph = new Map([[seller.objCellId, room]]);
  const [approach, post] = route(graph, street, seller);
  assert.equal(approach.y, post.y);
  assert.ok(approach.x > post.x + 4);
  assert.deepEqual(route(graph, { ...street, x: post.x + 1, y: post.y }, seller), [post]);
  assert.ok(post.counter && post.x >= 15.896 + .4);
  assert.ok(distance(seller, { ...post, objCellId: post.lb }) + .6 < 2.7);
  for (const change of [{ y: 36.6 }, { x: 14.18 }, { z: 53 }, { skipCounter: true }])
    assert.equal(route(graph, street, { ...seller, ...change }), null);
  door.height = .7;
  assert.equal(route(graph, street, seller), null);
});

test("a thin window cell uses the street side of the sill for the vendor stop", () => {
  const street = {objCellId:0xa9b30030,x:128,y:187.3,z:95.6};
  const shop = {kind:"shop",objCellId:0xa9b40141,x:139.23,y:18.33,z:94};
  const inner = {other:0xa9b4014f,at:{x:32587.4,y:34578.9,z:95.6},normal:{x:0,y:1,z:0},bottom:94.85,height:1.5};
  const back = {...inner,other:shop.objCellId,normal:{x:0,y:-1,z:0}};
  const outer = {...inner,other:0xa9b4ffff,at:{...inner.at,y:34579.5}};
  const graph = new Map([
    [shop.objCellId,{neighbors:[inner.other],floorZMin:94,doors:[inner],exits:[]}],
    [inner.other,{neighbors:[shop.objCellId],floorZMin:94.85,doors:[back,outer],exits:[outer.other]}]
  ]);
  const [approach,post] = route(graph,street,shop);
  assert.equal(approach.x,post.x);
  assert.ok(post.counter && post.y > 19.9 && post.z === 94);
  assert.ok(distance(shop,{...post,objCellId:post.lb}) + .6 < 2.7);
  assert.equal(route(graph,street,{...shop,skipCounter:true}),null);
  back.normal = inner.normal;
  assert.equal(route(graph,street,shop),null);
  back.normal = {x:0,y:-1,z:0};
  outer.at.x += .25;
  assert.equal(route(graph,street,shop),null);
});

test("an optional shop door waits for a close first attempt but retains a fallback after a stall", () => {
  for (const attempts of [0,1]) {
    const memory = freshMemory(1);
    memory.quests.earlyExit = true;
    memory.elapsed = 10000;
    const p = { objCellId: 0x33d90001, x:14.5, y:8, z:52 };
    const host = { snap:{ pose:p, combatMode:1 }, TryGetPackRoom:()=>null,
      TryGetPlayerInventory:()=>[], NearbyGuids:()=>[37], ObjectIsPlayer:()=>false,
      TryGetObjectDescFlags:()=>0x1000, TryGetObjectPosition:()=>({ ...p, x:18 }),
      TryGetObjectWcid:()=>1, TryGetObjectName:()=>"Door", TryGetObjectState:()=>0,
      tryClaimItemAction:()=>true, UseObject:()=>true };
    const router = { follow(legs) { this.route=legs; this.state="WALK"; this.leg=0; },
      cancel() { this.state="IDLE"; } };
    const bot = { host, combat:{kills:0}, router, kernel:{aux:{slots:[]}} };
    const ctx = { bot, memory, stats, variant:"adaptive", requestFact(){},
      get now() { return memory.elapsed; }, emit(kind) { assert.notEqual(kind,"error"); } };
    drive(ctx);
    const tick = () => { ctx.observe(); bot.kernel.aux.slots[0].tick(); };
    ctx.goal = { ...p, x:20, kind:"shop", key:"shop:100:1,1", attempts, start:10000, initialXp:0 };
    tick();
    assert.equal(router.state,attempts ? "IDLE" : "WALK");
    if (!attempts) {
      host.snap.pose = { ...p, x:16.5 };
      memory.elapsed += 500;
      tick();
      assert.equal(router.state,"IDLE");
    }
    assert.equal(memory.pending, null);
    memory.elapsed += 800;
    tick();
    assert.equal(memory.pending.kind,"door");
    assert.equal(memory.pending.range,attempts ? 3.5 : 1.5);
    ctx.detach();
  }
});

test("a door that opens, locks, vanishes or moves off the route during the stop never receives a stale use", () => {
  for (const change of ["open","locked","gone","aside","other"]) {
    const memory = freshMemory(1);
    memory.quests.earlyExit = true;
    memory.elapsed = 10000;
    const p = { objCellId: 0x33d90001, x:16.5, y:8, z:52 };
    let changed = false, uses = 0;
    const host = { snap:{ pose:p, combatMode:1 }, TryGetPackRoom:()=>null,
      TryGetPlayerInventory:()=>[], NearbyGuids:()=>changed && change==="gone" ? [] : [37], ObjectIsPlayer:()=>false,
      TryGetObjectDescFlags:()=>changed && change==="other" ? 0 : 0x1000,
      TryGetObjectPosition:()=>({ ...p, x:18, y:changed && change==="aside" ? 10 : 8 }),
      TryGetObjectWcid:()=>1, TryGetObjectIntProperty:()=>0, TryGetObjectName:()=>"Door",
      TryGetObjectState:()=>changed && change==="open" ? 4 : 0,
      TryGetObjectBoolProperty:(_,id)=>changed && change==="locked" && id===3,
      tryClaimItemAction:()=>true, UseObject:()=>{ uses++; return true; } };
    const router = { follow(legs) { this.route=legs; this.state="WALK"; this.leg=0; },
      cancel() { this.state="IDLE"; } };
    const bot = { host, combat:{kills:0}, router, kernel:{aux:{slots:[]}} };
    const errors = [];
    const ctx = { bot, memory, stats, variant:"adaptive", requestFact(){},
      get now() { return memory.elapsed; }, emit(kind,e) { if (kind==="error") errors.push(e); } };
    drive(ctx);
    const tick = () => { ctx.observe(); bot.kernel.aux.slots[0].tick(); };
    ctx.goal = { ...p, x:30, kind:"shop", key:"shop:100:1,1", attempts:0, start:10000, initialXp:0 };
    tick();
    assert.equal(router.state,"IDLE");
    changed = true;
    memory.elapsed += 800;
    tick();
    assert.deepEqual(errors,[]);
    assert.equal(uses,0);
    assert.equal(memory.pending,null);
    ctx.detach();
  }
});

test("an outdoor sale waits through the shop cooldown before another walk", () => {
  const memory = freshMemory(1);
  memory.elapsed = 10000;
  memory.lastXp = 42;
  memory.quests.earlyExit = true;
  const host = { snap: { pose: { objCellId: 0xa5b4003c, x: 174, y: 75, z: 46 } }, TryGetPackRoom: () => null };
  const walks = [];
  const router = { follow(legs) { this.route = legs; this.state = "WALK"; this.leg = 0; walks.push(legs); } };
  const bot = { host, combat: { kills: 0 }, router, kernel: { aux: { slots: [] } } };
  const ctx = { bot, memory, stats, variant: "adaptive", get now() { return memory.elapsed; },
    emit(kind) { assert.notEqual(kind, "error"); } };
  drive(ctx);
  ctx.goal = { kind: "shop", start: 6000, initialXp: 42, key: "shop:4434:1327,1443" };
  ctx.finish("success");
  const step = () => bot.kernel.aux.slots[0].tick();
  step();
  memory.elapsed += 1499;
  step();
  assert.equal(walks.length, 0);
  memory.elapsed++;
  step();
  assert.equal(walks.length, 1);
  ctx.detach();
});

test("VTank frees a main slot for restocking and confirms the actual destination before continuing", async () => {
  const { roomForKit } = await import("../rynth/cybernetic/economy.js");
  const memory = freshMemory(12);
  const room = { freeItemSlots: 22, main: { free: 1 }, packs: [{ guid: 97, free: 3 }, { guid: 98, free: 18 }] };
  const item = { guid: 1, wcid: 55, containerId: 0, itemType: 2, value: 40, stackSize: 1 };
  const coins = { guid: 8, wcid: 273, stackSize: 2705 };
  const items = [item, coins];
  const plan = () => roomForKit(items, memory, room);
  assert.equal(plan(), null);
  memory.quests.earlyExit = true;
  assert.equal(plan(), null);
  memory.loot = { 1: 55 };
  for (const invalid of [{ bonded: 1 }, { attuned: 1 }, { containerId: 9 }, { equipMask: 4 },
    { requiresBackpackSlot: true }, { itemType: 32 }, { wcid: 56 }]) {
    assert.equal(roomForKit([{ ...item, ...invalid }, coins], memory, room), null);
  }
  assert.equal(roomForKit(items, memory, { ...room, main: { free: 2 } }), null);
  assert.equal(roomForKit(items, memory, { ...room, packs: [{ guid: 98, free: 1 }] }), null);
  assert.equal(roomForKit([...items, { wcid: 628 }, { wcid: 628 }], memory, room), null);
  assert.equal(roomForKit([item], memory, room), null);
  const moves = [];
  const host = { snap: {}, tryClaimItemAction: () => true, releaseItemAction() {},
    MoveItemToContainer(...args) { moves.push(args); return true; } };
  const c = { bot: { host }, memory, now: 5000, emit() {} };
  const tx = transactions(c);
  assert.ok(tx.issue(plan()));
  assert.deepEqual(moves, [[1, 98, 0]]);
  assert.equal(tx.issue(plan()), false);
  tx.reconcile(pose, [coins]);
  assert.ok(memory.pending);
  tx.reconcile(pose, [{ ...item, containerId: 97 }, coins]);
  assert.ok(memory.pending);
  tx.reconcile(pose, [{ ...item, containerId: 98 }, coins]);
  assert.equal(memory.pending, null);
  assert.equal(memory.metrics.packMoves, 1);
  assert.equal(memory.progress, 0);
});

test("a full main pack and empty side pack only motivate freeing a main slot", async () => {
  const { needsShop, shopOrder } = await import("../rynth/cybernetic/economy.js");
  const m = freshMemory(1);
  m.loot = { 1: 200, 2: 200 };
  const room = { main: { free: 0 }, freeItemSlots: 22 };
  const first = { guid: 1, containerId: 8, wcid: 200, itemType: 4, value: 4, stackSize: 1 };
  const inv = [first, { ...first, guid: 2 }];
  const host = { TryGetVendorState: vendorGuid => ({ vendorGuid, items: [] }),
    TryGetPackRoom: () => room, TryGetVendorProfile: vendorGuid => ({ vendorGuid, buyAcceptCategories: 4 }) };
  assert.equal(needsShop(inv, m, room), false);
  inv[1].containerId = 0;
  assert.equal(needsShop(inv, m, room), true);
  assert.equal(shopOrder(host, 7, inv, m).item, 2);
  room.freeItemSlots = 0;
  assert.equal(shopOrder(host, 7, inv, m), null);
  assert.equal(needsShop(inv, m, room), false);
  room.freeItemSlots = 1;
  assert.equal(shopOrder(host, 7, inv, m).item, 2);
  inv[1].attuned = 1;
  assert.equal(shopOrder(host, 7, inv, m).item, 1);
});

test("a heavy pack with plenty of space prompts a visit only for eligible spares", async () => {
  const { tradeRoom, needsShop, shopOrder, shopPriority } = await import("../rynth/cybernetic/economy.js");
  const room = { main: { free: 10 }, freeItemSlots: 34 };
  const item = { wcid: 55, value: 15, itemType: 2, stackSize: 1 };
  const inv = [{ ...item, guid: 1 }, { ...item, guid: 2 }];
  const m = freshMemory(1);
  m.loot = { 1: 55 };
  let burden = 149;
  const host = { TryGetPackRoom: () => room, TryGetBurden: () => burden,
    TryGetVendorState: vendorGuid => ({ vendorGuid, items: [] }),
    TryGetVendorProfile: vendorGuid => ({ vendorGuid, buyAcceptCategories: 2 }) };
  assert.equal(shopOrder(host, 7, inv, m), null);
  burden = 174;
  const context = tradeRoom(host, inv, m);
  assert.ok(needsShop(inv, m, context));
  assert.ok(shopPriority({ name: "Shopkeeper Tod Burgni" }, context) > shopPriority({ name: "Healer" }, context));
  assert.equal(shopOrder(host, 7, inv, m).item, 1);
  inv[0].bonded = 1;
  assert.equal(tradeRoom(host, inv, m), room);
  assert.equal(shopOrder(host, 7, inv, m), null);
  assert.equal(room.heavy, undefined);
});

test("heavy loot pauses new searches until burden recovers and shifts XP to Strength", () => {
  const memory = freshMemory(3);
  const events = [];
  memory.quests.earlyExit = true;
  let burden = 174;
  const host = { snap: { pose: { ...pose, objCellId: 0x33d9001d } }, TryGetBurden: () => burden,
    TryGetPlayerInventory: () => [], NearbyGuids: () => [] };
  const bot = { host, combat: { kills: 0 }, loot: {}, kernel: { aux: { slots: [] } }, router: {} };
  const ranks = { ...stats, attributes: { 1: { ranks: 2, nextCost: 30 }, 4: { ranks: 2, nextCost: 20 } }, unspentXp: 90 };
  const ctx = { now: 10000, bot, memory, stats: ranks, variant: "adaptive", emit(e) { events.push(e); } };
  drive(ctx);
  ctx.observe();
  assert.equal(advancement(ranks, memory).id, 4);
  assert.equal(bot.loot.deferNewCorpses, false);
  for (burden of [175, 181, 168, 160]) {
    ctx.observe();
    assert.equal(advancement(ranks, memory).id, 1);
    assert.equal(bot.loot.deferNewCorpses, true);
  }
  burden = 159;
  ctx.observe();
  assert.equal(bot.loot.deferNewCorpses, false);
  assert.deepEqual(events, ["load-hold", "load-clear"]);
  ctx.health = { load:{ percent:139 } };
  let items = [{ guid:21, wcid:628 }];
  host.TryGetPlayerInventory = () => items;
  for (burden of [139,130,120]) {
    ctx.observe();
    assert.ok(bot.loot.deferNewCorpses);
    assert.equal(memory.burdenHold,false);
  }
  burden = 119;
  ctx.observe();
  assert.equal(bot.loot.deferNewCorpses,false);
  burden = 139;
  items = [];
  ctx.observe();
  assert.equal(bot.loot.deferNewCorpses,false);
  ctx.detach();
});

test("Holtburg vendors without a plausible kit offer do not pin a traveller with one charge",()=>{
  const pose={objCellId:0x45db0001,x:7,y:80,z:30};
  const vendor={...pose,x:48,wcid:20217,name:"Apprentice Scrivener of Life Magic",kind:"vendor",via:"placed",guid:8};
  const c={memory:freshMemory(1),research:{evidence:[]},now:900000};
  assert.equal(localAlternative(c,pose,vendor,100),false);
  assert.equal(localAlternative(c,pose,{...vendor,x:10},100),true);
  assert.equal(localAlternative(c,pose,{...vendor,name:"Healer"},100),true);
  assert.equal(localAlternative(c,pose,{...vendor,kitLead:true},100),true);
  c.research.evidence.push({...vendor,predicate:"soldKitInside"});
  assert.equal(localAlternative(c,pose,vendor,100),true);
});

test("a distant shop with repeated kitless stock lists cannot veto a proven refill",()=>{
  const pose={objCellId:0x45db0001,x:7,y:80,z:30};
  const p={...pose,x:131,wcid:4434,name:"Shopkeeper",kind:"vendor",via:"placed"};
  const report={wcid:p.wcid,name:p.name,predicate:"stockedKits",value:false,samples:16};
  for (const mode of ["empty","weak","other","other-id","positive","sold","inside","close","personal","guide"]) {
    const memory=freshMemory(1),evidence=[{...report}];
    const c={memory,research:{evidence},now:900000};
    const vendor={...p};
    if (mode==="weak") evidence[0].samples=1;
    if (mode==="other") evidence[0].name="Another vendor";
    if (mode==="other-id") evidence[0].wcid=500;
    if (mode==="positive") evidence.push({...report,value:true,samples:1});
    if (mode==="sold" || mode==="inside") evidence.push({...report,samples:1,value:pose.objCellId,
      predicate:mode==="sold"?"soldKitAt":"soldKitInside"});
    if (mode==="close") Object.assign(vendor,{guid:9,x:49});
    if (mode==="guide") c.research.supplies=[vendor.name];
    if (mode==="personal") memory.markets={"shop:4434:557,1755":{quote:{at:899000,kitCost:17}}};
    assert.equal(localAlternative(c,pose,vendor,103),mode!=="empty",mode);
  }
});

test("an empty traveller can recall to a recent affordable purchase, never a guess or hostile departure", () => {
  const memory = freshMemory(1), key = "shop:31224:403,1755";
  memory.quests.earlyExit = true;
  memory.returnPoint = {objCellId:0x32db0001,x:50,y:27,z:20,at:1000};
  const pose = {objCellId:0x45db0001,x:7,y:80,z:30};
  const room = {main:{free:2}}, coins = {wcid:273,stackSize:200}, kit = {wcid:628};
  const stock = {bought:4000,quote:{kitCost:17},blocked:1};
  const c = {now:5000,research:{},memory,stats:{vitals:{1:{current:97,max:100}}},
    bot:{host:{RecallToLifestone(){},TryGetPackRoomCached:()=>room},combat:{underAttack:()=>false}}};
  const pick = (live=[],items=[coins]) => supplyReturn(c,pose,items,live);
  assert.equal(pick(),undefined);
  memory.markets = {[key]:stock};
  assert.equal(pick(),key);
  assert.equal(pick([{...pose,kind:"creature"}]),undefined);
  assert.equal(pick([],[coins,kit]),undefined);
  for (const [obj,k,v] of [[coins,"stackSize",70],[stock.quote,"kitCost",170],[stock,"blocked",2],
      [memory.returnPoint,"at",7000],[room.main,"free",1],[memory.cooldown,key,6000],
      [c,"now",8000000],[c.bot.combat,"locked",1],[c,"atlas",[{...pose,kind:"vendor"}]]]) {
    const old=obj[k];
    obj[k]=v;
    assert.equal(pick(),undefined,k);
    obj[k]=old;
  }
});

test("two charges and a modest purse can fund a return to the same proven outdoor stall",()=>{
  const memory=freshMemory(1),key="shop:31224:403,1755";
  memory.quests.earlyExit=true;
  const now=memory.elapsed=25000000;
  const home=memory.returnPoint={objCellId:0x33d90008,x:5.7,y:186.28,z:52.01,at:now-100000};
  const pose={objCellId:0x2fe20036,x:42,y:165,z:40};
  const room={main:{free:2},freeItemSlots:5},coins={wcid:273,stackSize:108};
  const stock={bought:now-13580000,kitPaid:17,quote:{kitCost:17,at:now-13000000},blocked:0};
  memory.markets={[key]:stock};
  const stall={objCellId:853213212,x:88.83,y:81.75,z:40.01,wcid:31224,name:"Shopkeeper",
    kind:"vendor",via:"placed",supplierKey:key,samples:14};
  const town={shops:[stall],grounds:[]};
  const c={now,research:{dungeons:{network:{towns:[town]}},creatureLevels:{}},memory,kitUses:2,
    stats:{level:29,vitals:{1:{current:135,max:151},3:{current:90,max:215}}},
    bot:{host:{RecallToLifestone(){},TryGetPackRoomCached:()=>room,releaseItemAction(){}},combat:{underAttack:()=>false}},
    emit(){}};
  const items=[coins,{wcid:628}],ask=(live=[])=>supplyReturn(c,pose,items,live);
  assert.equal(ask(),key);
  assert.equal(ask([{...pose,kind:"creature"}]),undefined);
  for (const [obj,k,v] of [[c,"kitUses",3],[coins,"stackSize",99],[room,"freeItemSlots",1],
    [stock,"kitPaid",16],[stock,"blocked",1],[stock,"bought",now-21600000],
    [stock.quote,"at",now+1],[stall,"samples",2],[stall,"via","generator"],[stall,"x",120],
    [town,"grounds",[{...stall,level:42,wcid:51}]],[memory,"noKits",{31224:{at:now-1}}],
    [memory,"resupply",{until:now+1000}],[memory,"danger",{until:now+1000}]]) {
    const old=obj[k];
    obj[k]=v;
    assert.equal(ask(),undefined,k);
    obj[k]=old;
  }
  stock.kitPaid=stock.quote.kitCost=59;
  assert.equal(ask(),undefined);
  stock.kitPaid=stock.quote.kitCost=58;
  assert.equal(ask(),key);
  const tx=transactions(c);
  for(const changed of [true,false]) {
    memory.pending={kind:"recall",key:"recall",from:pose,at:now-5000,destination:home.objCellId,supplier:key};
    town.grounds=changed?[{...stall,level:42,wcid:51}]:[];
    tx.reconcile(home,items);
    assert.equal(memory.pending,null);
    assert.equal(memory.resupply.key,key);
    assert.equal(memory.resupply.stall,changed?undefined:stall);
    assert.equal(memory.metrics.purchases,0);
  }
});

test("a weak field can trigger early resupply for a proven outdoor purchase only",()=>{
  const memory=freshMemory(1),key="shop:31224:403,1755";
  memory.quests.earlyExit=true;
  memory.returnPoint={objCellId:0x32db0001,x:50,y:27,z:20,at:1000};
  const pose={objCellId:0x45db0001,x:7,y:80,z:30};
  const room={main:{free:2}},items=[{wcid:273,stackSize:220},{wcid:628}];
  const stock={bought:4000,kitPaid:17,quote:{kitCost:17,at:3000},blocked:1,failedAt:7000};
  memory.markets={[key]:stock};
  const levels={1761:20};
  memory.prospects={recent:Array.from({length:8},(_,i)=>({wcid:1761,gain:700,at:999900+i}))};
  const c={now:1000000,research:{creatureLevels:levels},memory,kitUses:5,
    stats:{level:27,vitals:{1:{current:138,max:144},3:{current:90,max:203}}},
    bot:{host:{RecallToLifestone(){},TryGetPackRoomCached:()=>room},combat:{underAttack:()=>false}}};
  const ask=(live=[])=>supplyReturn(c,pose,items,live);
  assert.equal(ask(),key);
  assert.equal(ask([{...pose,kind:"creature"}]),undefined);
  for(const [o,k,v] of [[levels,1761,22],[stock,"kitPaid",15],[stock,"blocked",2],
    [stock,"failedAt",990000],[memory,"noKits",{31224:{at:990000}}],[c,"kitUses",6],
    [memory,"resupply",{until:900000}],[room.main,"free",1],[c.stats.vitals[3],"current",45]]) {
    const old=o[k];o[k]=v;
    assert.equal(ask(),undefined,k);
    o[k]=old;
  }
});

test("a depleted traveller can return from a quiet retreat to a personally affordable outdoor shop",()=>{
  const memory=freshMemory(1),key="shop:31224:403,1755";
  memory.quests.earlyExit=true;
  memory.elapsed=5000000;
  memory.returnPoint={objCellId:0x33d90008,x:5,y:186,z:52,at:5000};
  memory.withdrawalOrigin={until:5200000};
  const pose={objCellId:0x2be0003c,x:153,y:81,z:8};
  const market={bought:55000,blocked:0,quote:{at:54000,kitCost:17}};
  memory.markets={[key]:market};
  const c={now:5000000,research:{},memory,stats:{level:26,vitals:{1:{current:65,max:138},3:{current:96,max:201}}},
    bot:{host:{nearbyRangeM:60,RecallToLifestone(){},TryGetPackRoomCached:()=>({main:{free:2}})},
      combat:{underAttack:()=>false}}};
  const ask=(live=[])=>supplyReturn(c,pose,[{wcid:273,stackSize:76}],live);
  assert.equal(ask(),key);
  assert.equal(ask([{...pose,x:114,kind:"creature"}]),undefined);
  for (const [o,k,v] of [[market,"blocked",1],[market.quote,"kitCost",27],[c.bot.host,"nearbyRangeM",28],
    [c.stats.vitals[3],"current",86],[c.stats.vitals[1],"current",60],[memory,"withdrawalOrigin",null]]) {
    const old=o[k];o[k]=v;assert.equal(ask(),undefined,k);o[k]=old;
  }
});

test("a dry, empty trip can shorten a verified shop walk only with real savings and independent access",()=>{
  const m=freshMemory(1),key="shop:20:2880635138";
  const home={objCellId:0xa9b40010,x:92,y:100,z:60,at:2400000};
  m.quests.earlyExit=true;
  m.returnPoint=home;
  m.metrics.lastXpMs=3600000;
  const site={blocked:2,failedAt:100000,quote:{kitCost:16,at:50000}};
  m.markets={[key]:site};
  const shop={...home,objCellId:2880635138,wcid:20,supplierKey:key,corroborated:true,retry:true};
  const c={now:4000000,memory:m,kitUses:0,atlas:[],research:{suppliers:[shop]},
    bot:{host:{RecallToLifestone(){},TryGetPackRoomCached:()=>({main:{free:2}})},combat:{underAttack:()=>false}},
    stats:{level:29,vitals:{1:{current:140,max:145},3:{current:180,max:200}}}};
  const pose={...home,objCellId:0xa9af0010};
  const ask=()=>supplyReturn(c,pose,[{wcid:273,stackSize:220}],[]);
  assert.equal(ask(),key);
  for(const [o,k,v] of [[m.metrics,"lastXpMs",3900000],[c.stats.vitals[1],"current",110],
    [pose,"objCellId",0xaeb40010],[shop,"retry",false],[site,"blocked",3],
    [site,"failedAt",600000],[m,"noKits",{20:{at:1900000}}]]) {
    const old=o[k];o[k]=v;
    assert.equal(ask(),undefined,k);
    o[k]=old;
  }
});

test("personal terms and independent access can outweigh an unreachable vendor spawn on a last kit", () => {
  const memory=freshMemory(1), key="shop:1387:2880635138";
  memory.quests.earlyExit=true;
  memory.returnPoint={objCellId:0xa9b40010,x:100,y:110,z:20,at:1000};
  memory.markets={[key]:{blocked:1,failedAt:2000,quote:{kitCost:16,at:1000}}};
  const vendor={...memory.returnPoint,objCellId:2880635138,wcid:1387,corroborated:true,supplierKey:key};
  const pose={...memory.returnPoint,objCellId:0x9eb40010};
  const local={...pose,objCellId:0x9fb40010,via:"generator",wcid:410,kind:"vendor",name:"Shopkeeper"};
  const coins={wcid:273,stackSize:231};
  const c={now:950000,research:{suppliers:[vendor]},atlas:[local],memory,kitUses:2,
    stats:{vitals:{1:{current:139,max:148},3:{current:82,max:212}}},
    bot:{host:{RecallToLifestone(){},TryGetPackRoomCached:()=>({main:{free:2}})},combat:{underAttack:()=>false}}};
  const ask=(live=[])=>supplyReturn(c,pose,[coins,{wcid:628}],live);
  assert.equal(ask(),key);
  assert.equal(ask([{...local,...pose,x:140,guid:13}]),undefined);
  for (const [o,k,v] of [[coins,"stackSize",199],[memory.markets[key],"blocked",2],[vendor,"corroborated",false],
      [c,"kitUses",4],[memory,"noKits",{1387:{at:1100}}],[c.stats.vitals[3],"current",72]]) {
    const old=o[k];
    o[k]=v;
    assert.equal(ask(),undefined,k);
    o[k]=old;
  }
  Object.assign(local,pose,{via:"placed",x:160});
  assert.equal(ask(),undefined);
  memory.noKits={410:{name:local.name,at:930000}};
  assert.equal(ask(),key);
  const events=[],threats=[{...pose,kind:"creature"}];
  c.emit=(type,e)=>events.push({type,...e});
  c.stats.level=29;
  c.stats.vitals[3].current=63;
  const prepare=()=>prepareSupply(c,pose,[coins,{wcid:628}],threats);
  assert.equal(ask(threats),undefined);
  assert.ok(prepare());
  const fatigue=fieldFatigue(c);
  assert.equal(events.at(-1).type,"supply-clear");
  assert.ok(fatigue.observe(pose,[]));
  c.stats.vitals[3].current=80;
  assert.ok(fatigue.observe(pose,threats));
  assert.equal(ask(),undefined);
  assert.equal(fatigue.observe(pose,[]),false);
  assert.equal(ask(),key);
  assert.equal(prepare(),false);
  c.now+=301000;
  assert.ok(prepare());
  c.now+=60000;
  assert.equal(fatigue.observe(pose,threats),false);
  assert.equal(events.at(-1).reason,"timeout");
  assert.equal(ask(threats),undefined);
});

function searchFixture(t) {
  const memory = freshMemory(1);
  memory.quests.earlyExit = true;
  t.mock.method(Date, "now", () => 1e7 + memory.elapsed);
  const f = {
    here: { objCellId: 0xaab3000c, x: 18, y: 30, z: 0 }, range: 3,
    room: { freeItemSlots: 2, main: { free: 1 }, packs: [{ guid: 7, free: 1 }] },
    hp: { current: 50, max: 100 }, load: 105, memory,
    items: [{ guid: 5, wcid: 273, stackSize: 50, maxStackSize: 100 }],
    contents: [91, 92, 93], moves: [], events: [], amount: 40,
  };
  const host = {
    onEvent() {}, IsPlayerReady: () => true, TryGetPlayerPose: () => f.here,
    TryGetObjectPosition: () => ({ ...f.here, x: f.here.x + f.range }),
    NearbyGuids: () => [90], TryGetObjectWcid: id => ({ 90: 21, 91: 100, 92: 628, 93: 273 })[id],
    TryGetObjectIntProperty: (id, key) => key === 12 ? f.amount : key === 11 && id === 93 ? 100 : 1,
    TryGetPlayerInventory: () => f.items, TryGetBurden: () => f.load,
    TryGetPackRoomCached: () => f.room, TryGetPackRoom: () => f.currentRoom || f.room,
    GetBusyState: () => 0, GetPlayerId: () => 1,
    UseObject(id) { f.open = id; }, GetGroundContainerId: () => f.open,
    CloseContainer() { f.open = 0; }, GetContainerContents: () => f.contents,
    MoveToPosition() { assert.fail("a reserve search must never walk"); },
    MoveItemToContainer(id, dest) { f.moves.push([id, dest]); },
  };
  const loot = f.loot = new RynthLootLoop(host, { log() {} });
  loot.reserveSlots = 2;
  const watch = supplySearch({ bot: { host, loot, get combat() { return f.combat; } }, memory, get research() { return f.research; },
    get kitUses() { return f.kitUses; }, get stats() { return f.stats; },
    get now() { return memory.elapsed; },
    emit(type, e) { assert.equal(type, "supply-search"); f.events.push(e); } });
  f.tick = (dt = 200) => {
    memory.elapsed += dt;
    watch(f.here, f.hp, f.items, f.live);
    loot.tick();
  };
  f.kill = () => { memory.metrics.kills++; f.tick(); };
  return f;
}

test("reserve pickup requires a fresh kill, safe conditions and a permitted corpse already in reach", t => {
  const f = searchFixture(t);
  f.tick();
  assert.equal(f.loot.reservePickup, null);
  f.range = 4.01;
  f.kill();
  assert.equal(f.loot.state, "SCAN");
  f.range = 3;
  f.tick(4001);
  assert.equal(f.loot.reservePickup, null);
  for (const [obj, key, value] of [[f.hp, "current", 39], [f, "load", 150], [f, "load", null],
    [f.room, "freeItemSlots", 1], [f.room.main, "free", 0], [f.loot, "deferNewCorpses", true],
    [f.memory, "withdrawing", true], [f.memory, "assignment", {}], [f.memory, "pending", {}],
    [f, "items", [{ wcid: 628 }]], [f.here, "objCellId", 0x860201ad]]) {
    const old = obj[key];
    obj[key] = value;
    f.kill();
    assert.equal(f.loot.reservePickup, null, key);
    obj[key] = old;
  }
  f.loot.optFn = key => key === "LootOnlyRareCorpses" || undefined;
  f.kill();
  assert.equal(f.loot.state, "SCAN");
  assert.equal(f.open, undefined);
  assert.deepEqual(f.events, []);
});

test("reserve pickup skips treasure, keeps the payment slot and stops at one confirmed kit", t => {
  const f = searchFixture(t);
  f.kill();
  f.tick();
  f.tick();
  assert.deepEqual(f.moves, [[92, 7]]);
  f.items.push({ guid: 92, wcid: 628, stackSize: 1 });
  f.room.freeItemSlots--;
  f.tick();
  f.tick();
  f.tick();
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].kit, true);
  assert.equal(f.events[0].coins, 0);
  assert.equal(f.loot.reservePickup, null);
  assert.equal(f.loot._packFull(), true);
  assert.equal(f.moves.length, 1);
});

test("a kit takes the reserve slot ahead of coins even when the coins come first", t => {
  const f=searchFixture(t);
  f.contents=[93,91,92];
  f.kill(); f.tick(); f.tick();
  assert.deepEqual(f.moves,[[92,7]]);
});

test("a poor traveller can keep the last four charges and recover a verified second kit", t => {
  const f=searchFixture(t);
  f.memory.level=29;
  f.hp.current=90;
  f.items.push({guid:44,wcid:628});
  f.contents=[93,91,92];
  f.combat={locked:0,underAttack:()=>false};
  f.stats={vitals:{3:{current:40,max:100}}};
  f.kitUses=4;
  for (const [obj,k,v] of [[f,"kitUses",undefined],[f,"kitUses",5],[f.combat,"locked",11],
    [f.hp,"current",79],[f.stats.vitals[3],"current",34],[f.items[0],"stackSize",100]]) {
    const old=obj[k];
    obj[k]=v; f.kill();
    assert.equal(f.loot.reservePickup,null,k);
    obj[k]=old;
  }
  f.kill();
  const probe=f.loot.reservePickup;
  assert.equal(probe.accept(93),false);
  f.items[1].guid=45;
  assert.equal(probe.accept(92),false);
  f.items[1].guid=44;
  f.tick(); f.tick();
  assert.deepEqual(f.moves,[[92,7]]);
  f.items.push({guid:92,wcid:628});
  f.room.freeItemSlots--;
  f.tick(); f.tick(); f.tick();
  assert.equal(f.events[0].topUp,true);
  assert.equal(f.events[0].kit,true);
  assert.equal(f.events[0].coins,0);
});

test("a remembered attacker alone can outlast a quiet pickup window", t => {
  const f=searchFixture(t);
  f.memory.level=29;
  f.hp.current=90;
  f.items.push({guid:44,wcid:628});
  f.combat={locked:0,underAttack:()=>true};
  f.stats={vitals:{3:{current:40,max:100}}};
  f.kitUses=4;
  f.kill();
  f.tick(1200);
  assert.equal(f.loot.reservePickup,null);
  f.live=[{...f.here,kind:"creature"}];
  f.tick();
  assert.equal(f.loot.reservePickup,null);
  f.live=[];
  f.hp.current--;
  f.tick();
  assert.equal(f.loot.reservePickup,null);
  f.kill(); f.tick(900);
  assert.equal(f.loot.reservePickup,null);
  f.tick(100);
  assert.equal(f.loot.reservePickup.original,44);
});

test("repeatedly blocked markets permit one extra quiet search under the same reserve rules", t => {
  const f=searchFixture(t), m=f.memory;
  const shop={blocked:2,failedAt:1000};
  Object.assign(m,{level:18,elapsed:50000,prioritySearchAfter:49000,searchAfter:110000,markets:{shop}});
  f.combat={locked:0,underAttack:()=>false};
  f.items[0].stackSize=300;
  f.items[0].maxStackSize=1000;
  f.hp.current=85;
  for (const [o,k,v] of [[shop,"blocked",1],[shop,"failedAt",-1800000],[f.combat,"locked",5],
    [f.combat,"underAttack",()=>true],[m,"fatigue",{}],[f.hp,"current",75],
    [m,"prioritySearchAfter",60000],[f.items[0],"stackSize",30]]) {
    const old=o[k];o[k]=v;
    f.kill();
    assert.equal(f.loot.reservePickup,null,k);
    o[k]=old;
  }
  f.kill();
  assert.equal(f.loot.reservePickup?.stranded,true);
  assert.equal(f.loot.reservePickup.early,true);
});

test("reserve pickup uses the existing kit definition and backs off after repeated misses", t => {
  const f = searchFixture(t);
  f.loot.host.TryGetObjectName = id => id === 91 ? "Superior Healing Kit" : "";
  f.memory.emptySearches = 3;
  f.contents = [];
  f.kill();
  f.tick();
  f.tick(2000);
  f.tick();
  assert.equal(f.events[0].wait, 90000);
  f.loot.looted.clear();
  f.contents = [91, 92];
  f.tick(90000);
  f.kill();
  f.tick();
  f.tick();
  assert.deepEqual(f.moves, [[91, 7]]);
  f.items.push({ guid: 91, wcid: 100, name: "Superior Healing Kit" });
  f.tick();
  f.tick();
  f.tick();
  assert.equal(f.events[1].kit, true);
  assert.equal(f.events[1].wait, 45000);
});

test("a recent peer kill can shorten the empty-search wait only after 25 seconds", t => {
  const f=searchFixture(t), m=f.memory;
  f.research={creatureLevels:{7:8,8:20}};
  m.level=28;
  m.emptySearches=8;
  f.contents=[];
  f.kill();
  f.tick();
  f.tick(2000);
  f.tick();
  f.loot.looted.clear();
  const again=(wcid,delay=0)=>{
    m.prospects={recent:[{wcid,at:m.elapsed+200-delay}]};
    f.kill();
    return f.loot.reservePickup;
  };
  assert.equal(again(8),null);
  f.tick(25000);
  assert.equal(again(7),null);
  assert.equal(again(8,3000),null);
  f.hp.current=48;
  assert.equal(again(8),null);
  f.hp.current=58;
  assert.equal(again(8).early,true);
  f.tick();
  f.tick(2000);
  f.tick();
  assert.equal(f.events[1].afterLevel,20);
  assert.equal(again(8),null);
});

test("reserve pickup respects the profile, counts merged coins and waits before inspecting another corpse", t => {
  const f = searchFixture(t);
  f.room.main.free = 2;
  f.room.packs = [];
  f.loot.classify = id => id === 92 ? "skip" : "pickup";
  f.loot.host.TryGetObjectOwnershipInfo = () => ({ container: 0 });
  f.kill();
  f.tick();
  f.tick();
  assert.deepEqual(f.moves, [[93, 1]]);
  f.items[0].stackSize += f.amount;
  f.contents = [];
  f.tick(600);
  f.tick(600);
  f.tick();
  f.tick();
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].coins, 40);
  assert.equal(f.events[0].kit, false);
  f.kill();
  assert.equal(f.loot.reservePickup, null);
  f.tick(45000);
  f.kill();
  assert.ok(f.loot.reservePickup);
});

test("reserve pickup rechecks coin capacity, main room and interruptions before sending", t => {
  for (const change of [f => { f.amount = null; }, f => { f.amount = 51; },
    f => { f.items = [{ ...f.items[0], stackSize: 80 }]; },
    f => { f.currentRoom = { ...f.room, main: { free: 0 } }; },
    f => { f.currentRoom = { ...f.room, packs: [] }; },
    f => { f.range = 8; }, f => { f.hp.current = 10; }]) {
    const f = searchFixture(t);
    f.contents = [93];
    f.kill();
    f.tick();
    change(f);
    f.tick();
    f.tick(2000);
    f.tick();
    assert.deepEqual(f.moves, []);
    assert.equal(f.events[0].coins, 0);
    assert.equal(f.events[0].sent, false);
  }
});

test("a retreat during a supply search records the interruption and no transfer", t => {
  const f = searchFixture(t);
  f.kill();
  f.tick();
  assert.equal(f.loot.yieldForRetreat(true), "LOOT");
  f.tick();
  assert.deepEqual(f.moves, []);
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].cancelled, true);
  assert.equal(f.loot.reservePickup, null);
  assert.equal(f.loot._packFull(), true);
});

test("reserve pickup never credits an unconfirmed request or unrelated coin change", t => {
  const f = searchFixture(t);
  f.kill();
  f.tick();
  f.tick();
  f.items[0].stackSize += 8;
  f.items.push({ guid: 108, wcid: 628 });
  f.tick(250);
  for (let i = 0; i < 20; i++) f.tick(900);
  assert.equal(f.moves.length, 1);
  assert.equal(f.events[0].sent, true);
  assert.equal(f.events[0].kit, false);
  assert.equal(f.events[0].coins, 0);
});

test("reserve space before payout and verify both stack changes when recovering a full pack", async () => {
  const { makeRoom, reserveSlots } = await import("../rynth/cybernetic/economy.js");
  const m = freshMemory(1);
  const room = { freeItemSlots: 3 };
  const loot = new RynthLootLoop({ onEvent() {}, TryGetPackRoomCached: () => room }, { log() {} });
  loot.reserveSlots = reserveSlots;
  assert.equal(loot._packFull(), false);
  room.freeItemSlots = 2;
  assert.equal(loot._packFull(), true);
  const coins = { guid: 5, wcid: 273, stackSize: 200, maxStackSize: 25000 };
  const small = { ...coins, guid: 6, stackSize: 10 };
  assert.equal(makeRoom([coins, { ...small, bonded: 1 }], m, room), null);
  const order = makeRoom([coins, small], m, room);
  assert.equal(confirmed(order, { items: [coins] }), false);
  assert.equal(confirmed(order, { items: [{ ...coins, stackSize: 210 }, small] }), false);
  assert.equal(confirmed(order, { items: [{ ...coins, stackSize: 210 }] }), true);
  m.cooldown[order.key] = 10000;
  assert.equal(makeRoom([coins, small], m, room), null);
});

test("incidentally reaching Wantorth cancels a travel cooldown but never repeats a rejected sale", () => {
  const vendor = { objCellId: 0xa5b4003c, x: 172.59, y: 76.45, z: 46 };
  const key = "shop:4434:1327,1443";
  for (const outcome of ["timeout", "blocked", "failure", "unavailable"]) {
    const memory = freshMemory(1);
    memory.quests.earlyExit = true;
    memory.lastXp = 300000;
    record(memory, key, outcome, 120000);
    memory.cooldown[key] = 120000;
    memory.elapsed = 20000;
    const calls = [];
    const host = {
      snap: { pose: { ...vendor, x: 171 }, combatMode: 1 },
      TryGetPlayerInventory: () => [{ wcid: 273, stackSize: 500 }],
      TryGetPackRoom: () => ({ main: { free: 2 }, freeItemSlots: 12 }),
      NearbyGuids: () => [7], ObjectIsPlayer: () => false, TryGetObjectPosition: () => vendor,
      TryGetObjectDescFlags: () => 0x200, TryGetObjectName: () => "Wantorth the Shopkeeper",
      TryGetObjectWcid: () => 4434, tryClaimItemAction: () => true,
      UseObject(guid) { calls.push(guid); return true; },
    };
    const bot = { host, combat: { kills: 0 }, router: {}, kernel: { aux: { slots: [] } } };
    const ctx = { bot, memory, stats, variant: "adaptive", emit() {}, requestFact() {}, now: memory.elapsed };
    drive(ctx);
    ctx.goal = { ...vendor, key: "scout", kind: "scout", start: 0, initialXp: memory.lastXp };
    ctx.observe();
    bot.kernel.aux.slots[0].tick();
    assert.deepEqual(calls, ["timeout", "blocked"].includes(outcome) ? [7] : []);
    ctx.detach();
  }
});

test("outdoor atlas admits adjacent indoor merchants, keeping interior hunts separate", async t => {
  if (Number(process.versions.node.split(".")[0]) < 22) return t.skip("Campaign CLI requires Node 22");
  const { DatabaseSync } = await import("node:sqlite");
  const { localAtlas } = await import("../rynth/cybernetic/store.mjs");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE entity(wcid,name,kind,level,family,difficulty,behavior);
      CREATE TABLE placement(lb,cell,x,y,z,wcid,via);
      INSERT INTO entity(wcid,name,kind) VALUES (1,'Shopkeeper','vendor'), (2,'Beetle','creature');
      INSERT INTO placement(lb,cell,wcid) VALUES (1,0x10100,1), (1,0x10101,2),
        (2,0x20100,1), (2,0x20003,2), (3,0x30100,1);`);
    assert.deepEqual(localAtlas(db, 0x10007).map(p => p.objCellId), [0x10100, 0x20003, 0x20100]);
    assert.deepEqual(localAtlas(db, 0x10103).map(p => p.objCellId), [0x10100, 0x10101]);
  } finally { db.close(); }
});

test("recent danger expires, with time to renewed earning measured from death", () => {
  const m = freshMemory(1);
  const goal = { key: "grove", priority: 100, reward: 20, distance: 25 };
  m.lastXp = 12;
  m.initialXp = 0;
  m.elapsed = m.lossAt = 1000;
  record(m, goal.key, "death", 3000);
  const events = [];
  m.recoveringSince = m.elapsed;
  observe(m, { ...stats, totalXp: 30 }, 1000, t => events.push(t));
  assert.equal(m.metrics.lastDeathToXpMs, undefined);
  m.recoveringSince = null;
  observe(m, { ...stats, totalXp: 42 }, 29000, t => events.push(t));
  assert.equal(m.metrics.lastDeathToXpMs, 30000);
  assert.ok(events.includes("post-death-xp"));
  m.elapsed += 100000;
  const retry = utility(goal, m, true);
  assert.ok(Number.isFinite(retry));
  m.elapsed += 600000;
  assert.ok(utility(goal, m, true) > retry);
});

test("an empty field scan rules out remembered spawns inside its reach, without shrinking the scan or changing combat", () => {
  const memory = freshMemory(2);
  memory.quests.earlyExit = true;
  const outside = { objCellId: 0x33d90005, x: 10, y: 30, z: 20 };
  const seen = { ...outside, x: 50, at: 0, wcid: 22, kind: "creature", name: "Rabbit" };
  const hunt = overrides => goals({ pose: outside, memory, stats, live: [], items: [], atlas: [seen],
    adaptive: true, nearbyRangeM: 60, ...overrides }).find(g => g.kind === "hunt");
  assert.equal(hunt(), undefined);
  assert.equal(hunt({ live: [{ ...seen, guid: 1 }] }).guid, 1);
  assert.ok(hunt({ atlas: [{ ...seen, at: undefined, via: "entity" }] }));
  assert.ok(hunt({ atlas: [{ ...seen, x: 64 }] }));  // preserve the outer 6 metres
  assert.ok(hunt({ atlas: [{ ...seen, x: 95 }] }));
  assert.ok(hunt({ nearbyRangeM: 42 }));
  assert.ok(hunt({ nearbyRangeM: undefined }));
  assert.ok(hunt({ adaptive: false }));
  assert.ok(hunt({ pose, atlas: [{ ...seen, ...pose }] }));
  memory.quests.earlyExit = false;
  assert.ok(hunt());
});

test("a previously checked sighting stays stale beyond the edge of the scan", () => {
  const memory = freshMemory(2);
  memory.quests.earlyExit = true;
  const outside = { objCellId: 0x33d90005, x: 10, y: 30, z: 20 };
  const seen = { ...outside, x: 95, at: 1000, wcid: 22, kind: "creature", name: "Rabbit" };
  const hunt = (sighting = seen, live = []) => goals({ pose: outside, memory, stats, live, items: [],
    atlas: [sighting], adaptive: true, nearbyRangeM: 60 }).find(g => g.kind === "hunt");
  const key = hunt().key;
  for (const status of ["success", "dry"]) {
    memory.elapsed = 2000;
    record(memory, key, status, 900, status === "success" ? 100 : 0);
    memory.elapsed += 30000;
    assert.equal(hunt(), undefined);
    assert.equal(hunt({ ...seen, at: 2000 }), undefined);
    assert.equal(hunt({ ...seen, at: 2001 }).key, key);
    assert.equal(hunt(seen, [{ ...seen, guid: 101 }]).guid, 101);
    assert.ok(hunt({ ...seen, x: 130 }));
    assert.ok(hunt({ ...seen, wcid: 25 }));
    assert.ok(hunt({ ...seen, at: undefined, via: "entity" }));
    memory.elapsed = 242000;
    assert.ok(hunt());
  }
  memory.elapsed = 5000;
  record(memory, key, "superseded", 500);
  assert.ok(hunt());
});

test("dynamic WCID facts affect ranking even without any nearby placement", () => {
  const memory = freshMemory(2);
  const live = [{ ...pose, wcid: 2566, name: "Black Rabbit", kind: "creature", guid: 4 }];
  const facts = new Map([[2566, { name: "Black Rabbit", wcid: 2566, level: 4,
    family: "rabbit", kind: "creature", via: "entity", behavior: "Passive" }]]);
  const [g] = goals({ pose, memory, stats, live, facts, items: [], atlas: [] });
  assert.deepEqual([g.level, g.family, g.via, g.guid], [4, "rabbit", "entity", 4]);
});

test("vital advancement waits for both a rank baseline and settled XP", () => {
  const m = freshMemory(1);
  const s = { ...stats, unspentXp: 800, vitals: { 1: { nextCost: 73 } } };
  assert.equal(advancement(s, m), undefined);
  m.creditAfter = 1500;
  s.vitals[1].ranks = 2;
  assert.equal(advancement(s, m), undefined);
  m.elapsed = 1500;
  const order = { ...advancement(s, m), kind: "raise" };
  assert.equal(confirmed(order, { stats: s }), false);
  s.vitals[1].ranks++;
  assert.equal(confirmed(order, { stats: s }), true);
});

test("dashboard carries forward only this pilot's verified combat, XP and recent vitals", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { watchStats } = await import("../rynth/cybernetic/watch_stats.mjs");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE events(seq INTEGER PRIMARY KEY, type TEXT, data TEXT);
    CREATE TABLE entity(wcid INTEGER, kind TEXT, name TEXT, level INTEGER);
    CREATE TABLE conflict(wcid INTEGER);
    CREATE TABLE dungeon(lb INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO dungeon VALUES (0x1516,'Tusker Habitat');
    INSERT INTO entity VALUES (1,'creature','Hunter',30),(2,'creature','Private',27),(3,'creature','Rat',4);
    INSERT INTO conflict VALUES (2);`);
  const insert = db.prepare("INSERT INTO events(type,data) VALUES(?,?)");
  const pose = { objCellId:0x15160008, x:90, y:100 };
  for (const [type,data] of [
    ["sample",{ at:500, hp:15, pose }], ["xp",{ at:1000, gain:999 }],
    ["death",{ at:2000 }], ["xp",{ at:1441000, gain:450 }],
    ["combat-yield",{ at:1441000, wcid:1, level:25, gain:450, creatureLevel:30 }],
    ["sample",{ at:1499500, hp:45, pose }],
  ]) insert.run(type, JSON.stringify(data));
  const stats = watchStats(db,db);
  const memory = { elapsed:1501000, lastXp:520, level:26, metrics:{ kills:7 }, account:"Private" };
  const events = [2,3,1].map(wcid=>({ type:"combat-yield", at:1501000, wcid, level:26,
    name:"Private", creatureLevel:wcid===3 ? 4:27, gain:20 }));
  events.push({ type:"xp", gain:60, at:1501000 },{ type:"chat", text:"Private" });
  const data = stats({ memory, events, pose, hp:49, action:"Private",
    stock:{active:2,itemSkill:128,manaConversion:53,auraTiers:[3,2,0,0]} });
  assert.deepEqual([data.near,data.matched,data.unknown,data.deathsRecent],[1,2,2,1]);
  assert.deepEqual(data.distribution,[30,4]);
  assert.deepEqual(data.bars.slice(-2),[450,60]);
  assert.equal(data.xp,510);
  assert.equal(data.hourly,1224);
  assert.equal(data.dungeon,null);
  assert.equal(data.above,0);
  assert.equal(data.auras,2);
  assert.deepEqual(data.auraTiers,[3,2,0,0]);
  assert.deepEqual([data.itemSkill,data.manaConversion],[128,53]);
  assert.deepEqual(data.vitals.map(row=>row[1]),[45,49]);
  assert.equal(data.trail.length,2);
  assert.ok(!JSON.stringify(data).includes("Private"));
  memory.elapsed+=2000;
  db.exec("INSERT INTO entity VALUES (4,'creature','Tusker Liberator',60)");
  memory.dungeons={open:{lb:0x1516,name:"Private",entry:memory.elapsed,trial:{tier:60}}};
  memory.assignment={count:15,progress:14,target:"Private"};
  const inside=stats({memory,stock:{auraTiers:["Private",3,4,5]},pose:{ ...pose,objCellId:0x15160100 },events:[
    {type:"combat-yield",wcid:4,at:memory.elapsed,level:34,gain:17500,creatureLevel:60}]});
  assert.equal(inside.dungeon,"Tusker Habitat");
  assert.equal(inside.auraTiers,null);
  assert.equal(inside.target,60);
  assert.deepEqual(inside.progress,[14,15]);
  assert.equal(inside.above,1);
  assert.equal(inside.aboveXp,17500);
  assert.equal(inside.near,1);
  assert.ok(!JSON.stringify(inside).includes("Private"));
  assert.equal(inside.trail.length,1);
  assert.equal(inside.deathsRecent,0);
  memory.elapsed+=1500000;
  assert.equal(stats({ memory }).recent.length,0);
});

test("wire camera scales the HUD and keeps its canvas endpoint private", async t => {
  const origin = "http://127.0.0.1:18765";
  assert.ok(browserOptions(true,false,true,true).args.includes("--window-size=736,414"));
  await assert.rejects(openViewer(0,origin,false,true,undefined,true), /single dashboard/);
  const viewer=await openViewer(0,origin,false,true,()=>({}),true);
  t.after(()=>viewer.close());
  const args=await viewer.attach({
    evaluateHandle:(_,small)=>({small,dispose(){}}),
    evaluate:(_,args)=>args
  });
  assert.ok(args.panel.small && args.wire);
  assert.equal(args.codec,"vp8");
  const html=await (await fetch(viewer.url)).text();
  assert.ok(html.includes("vp8") && !html.includes(args.url));
});

test("focused viewer uses one native 1080p H.264 stream without publishing a game handle", async t => {
  assert.ok(browserOptions(true, false, true).args.includes("--window-size=1920,1080"));
  const viewer = await openViewer(0, "http://127.0.0.1:8765", false, true);
  t.after(() => viewer.close());
  const params = await viewer.attach({ evaluate: (_, args) => args });
  assert.equal(params.focus, true);
  assert.equal(params.inset, false);
  assert.equal(params.codec, "avc1.64002a");
  const html = await (await fetch(viewer.url)).text();
  assert.ok(html.includes(params.codec));
  assert.ok(!html.includes(params.url));
});

test("local host preparation requires the browser reserve and positive acknowledgement", async () => {
  const { awaitHost, browserReserve } = await import("../rynth/cybernetic/watch.mjs");
  const floor = 2560 * 1024;
  for (const [line, expected] of [
    ["", false], ["MemFree: 9999999 kB", false], ["MemAvailable: 4000000", false],
    ["MemAvailable: 1024 MB", false], ["MemAvailable: -1 kB", false],
    ["MemAvailable:\n9999999 kB", false], ["MemAvailable: 9999999999999999999 kB", false],
    [`MemAvailable: ${floor - 1} kB`, false], [`MemAvailable:   ${floor} kB`, true],
    [`MemFree: 1 kB\nMemAvailable:\t${floor + 1} kB\nCached: 100 kB\n`, true],
  ]) assert.equal(browserReserve(line), expected, line);
  for (const [at, stop, expected, elapsed] of [
    [0, Infinity, true, 0], [1750, Infinity, true, 1750],
    [0, 0, false, 0], [500, 500, false, 500], [2500, 750, false, 750],
    [Infinity, Infinity, false, 190000], [190000, Infinity, false, 190000],
  ]) {
    let t = 0;
    const ready = await awaitHost(() => t >= at, () => t >= stop,
      async ms => { assert.equal(ms, 250); t += ms; }, () => t);
    assert.equal(ready, expected);
    assert.equal(t, elapsed);
  }
});

test("canvas feed is opt-in, restricted to local viewers and strips private fields", { timeout: 10000 }, async t => {
  const { WebSocket } = await import("ws");
  const { once } = await import("node:events");
  assert.ok(browserOptions(false).args.includes("--disable-gpu"));
  assert.ok(!browserOptions(true).args.includes("--disable-gpu"));
  assert.equal(browserOptions(true, true).headless, false);
  const origin = "http://127.0.0.1:8765";
  const viewer = await openViewer(0, origin);
  t.after(() => viewer.close());
  const { url: frameUrl, inset } = await viewer.attach({ evaluate: (_, args) => args });
  assert.equal(inset, false);
  const second = await openViewer(0, origin, true);
  t.after(() => second.close());
  const small = await second.attach({ evaluate: (_, args) => args });
  assert.equal(small.inset, true);
  assert.notEqual(small.url, frameUrl);
  const res = await fetch(viewer.url);
  assert.equal(res.status, 200);
  assert.ok(!(await res.text()).includes(frameUrl));
  assert.equal((await fetch(viewer.url + "login.json")).status, 404);
  const endpoint = viewer.url.replace("http:", "ws:") + "watch";
  const foreign = new WebSocket(endpoint, { origin: "https://example.org" });
  await once(foreign, "error");
  const producer = new WebSocket(frameUrl, { origin });
  await once(producer, "open");
  const start = once(producer, "message");
  const client = new WebSocket(endpoint, { origin: new URL(viewer.url).origin });
  await once(client, "open");
  assert.equal(String((await start)[0]), "start");
  const stats = once(client, "message");
  const memory = freshMemory(1);
  Object.assign(memory.metrics, { xp: 11400, exitXp: 11000 });
  viewer.update({ memory, pose, login: "hidden", chat: "secret", hp: 42, action: "Combat", state: "work" });
  assert.deepEqual(JSON.parse((await stats)[0]), {
    hp: 42, action: "Combat", state: "work", seconds: 0, xp: 400, kills: 0, deaths: 0,
  });
  const first = once(client, "message");
  producer.send(Buffer.from([0, 77]));
  producer.send(Buffer.from([1, 42]));
  assert.deepEqual((await first)[0], Buffer.from([1, 42]));
  const idle = once(producer, "message");
  client.close();
  assert.equal(String((await idle)[0]), "idle");
  producer.close();
});

test("legacy series and town selection are refused even with a populated atlas", async t => {
  if (Number(process.versions.node.split(".")[0]) < 22) return t.skip("Campaign CLI requires Node 22");
  const { createCampaign, Store } = await import("../rynth/cybernetic/store.mjs");
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { join } = await import("node:path");
  const fs = await import("node:fs");
  const root = fs.mkdtempSync(join((await import("node:os")).tmpdir(), "rynth-series-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.writeFileSync(join(root, "world.sqlite"), "");
  for (const variant of ["baseline", "explore", "atlas", "adaptive"]) {
    const id = "trial-" + variant;
    createCampaign(root, id, { seed: 2, variant, town: "Holtburg", profession: "Soldier", academy: "train", series: "trial" });
    const store = new Store(root, id);
    const memory = freshMemory(2);
    memory.elapsed = 60000;
    store.save({ memory, events: [], pose });
    store.db.close();
  }
  const cli = fileURLToPath(new URL("../rynth/cybernetic/campaign.mjs", import.meta.url));
  const series = town => spawnSync(process.execPath, ["--no-warnings", cli, "series", "trial", "--minutes", "1",
    "--academy", "train", "--seed", "2", "--town", town, "--one", "--settle-seconds", "0"],
    { env: { ...process.env, DERETH_HOME: root }, encoding: "utf8", timeout: 10000 });
  for (const town of ["Holtburg","Yaraq"]) {
    const result = series(town);
    assert.notEqual(result.status,0);
    assert.match(result.stderr,/Unknown option .--academy/);
    assert.equal(result.stdout,"");
  }
});

test("independent movement recovery has no preset spells, recall escalation or administrative fallback",async t=>{
  t.mock.method(RynthWebHost.prototype,"start",function(){});
  const bot=await createGrindBot({},{controller:"cybernetic",vt:false,
    campaign:{variant:"player",memory:freshMemory(1)},
    unwedge:{adminTeleFallback:true,livelockRecall:true,recallSpells:[{id:765432}]}});
  t.after(()=>bot.stop());
  assert.deepEqual(bot.unwedge.recallSpells,[]);
  assert.equal(bot.unwedge.adminTeleFallback,false);
  assert.equal(bot.unwedge.livelockRecall,false);
  assert.equal(bot.unwedge.allowEscalation(),false);
  assert.equal(bot.unwedge._escalationSuppressed(),true);
});
