import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectEvidence, relationships } from "../rynth/cybernetic/knowledge.mjs";
import { landscape, routeExposure } from "../rynth/cybernetic/landscape.js";
import { missions, solve } from "../rynth/cybernetic/planning.js";
import { freshMemory, observe as observeMemory } from "../rynth/cybernetic/memory.js";
import { awareness, exposure, weakContacts, passCamp, passiveLevels, watchApproach, newApproach } from "../rynth/cybernetic/awareness.js";
import { needs, context, newResearch, learn, laboratory } from "../rynth/cybernetic/experiment.js";
import { development, unlock } from "../rynth/cybernetic/development.js";
import { confirmed, transactions } from "../rynth/cybernetic/actions.js";
import { headOrder, upgrade } from "../rynth/cybernetic/outfit.js";
import { abandonOnWithdrawal, blockedScout, fieldRange, fieldStranded, observeRoaming, repeatedPull, retreatOptions,
  roamOptions, saferHeading, newThreat, clearingDanger, turnScout, stalledWalk, stalledContact, stalledBystander, tryHop, indoorHop,
  elevatedStall, elevatedExit } from "../rynth/cybernetic/roaming.js";
import { crossesWall, steepTerrain, fieldRoutes } from "../rynth/cybernetic/terrain.js";
import { approachStep, detour, seaLeg, rejoinStreet, resumeApproach, staleShopStep } from "../rynth/cybernetic/outdoor.js";
import { rememberSeaBlock, openSea, crossesSea } from "../app/terrain_water.js";
import { streetPlan, streetRouter, portalDetour } from "../rynth/cybernetic/streets.js";
import { attachStairs, buildingGraph } from "../rynth/cybernetic/stairs.js";
import { RynthRouter } from "../rynth/router.js";
import { edgeKey, findPath } from "../rynth/indoor_router.js";
import { shortScout, route, goals } from "../rynth/cybernetic/planner.js";
import { senseDoors, doorGraph, doorWalls, doorOnPath, crossedDoor, streetCrossing } from "../rynth/cybernetic/doors.js";
import { worldX, worldY } from "../rynth/nav_frame.js";
import { supportsAutonomy } from "../rynth/cybernetic/store.mjs";
import { fieldRest, fieldWithdrawal, fieldFatigue, trappedTraveller } from "../rynth/cybernetic/recovery.js";
import { choosePosture, postureStudy } from "../rynth/cybernetic/posture.js";
import { noticeYield } from "../rynth/cybernetic/yields.js";
import { evidence, replayProspects, restorePrey, reconsiderInterrupted, destination, fieldStudy, challengePlan, encounterReview, productiveGroup, observeGrounds, scoutContacts, pursuingPeer, preferredPeer, travelRange, passLowerTarget } from "../rynth/cybernetic/prospect.js";

const pose = { objCellId: 0xabcd0001, x: 6, y: 12, z: 4 };
test("a missed zero-HP observation needs a fresh private kill line and an independently known amount",()=>{
  const p={...pose,guid:109,wcid:9257,name:"Silt Lurker",at:3100};
  const message={u32:0,u32b:6,text:"You beat Silt Lurker to a lifeless pulp!"};
  const pay={n:2,sum:10000};
  const check=(edit={},body=message,location=pose,gain=5000)=>noticeYield({...p,...edit},body,location,3800,gain,undefined,pay);
  assert.equal(check(),9257);
  assert.equal(check({},{...message,text:"Silt Lurker is shattered by your assault!"}),9257);
  for(const change of [{u32b:0},{u32:23},{text:"You killed Silt Lurker Captain!"},{text:"You killed Abyssal Silt Lurker!"}])
    assert.equal(check({},{...message,...change}),undefined);
  assert.equal(check({at:1700}),undefined);
  assert.equal(check({guid:0}),undefined);
  assert.equal(check({},message,pose,5082),undefined);
  assert.equal(check({},message,{...pose,objCellId:0xabcc0002}),undefined);
  assert.equal(noticeYield(p,message,pose,3800,5000),undefined);
  assert.equal(noticeYield(p,message,pose,3800,5200,5000),9257);
  assert.equal(noticeYield(p,message,pose,3800,5000,null,null,5000),9257);
});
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

test("only an earlier missed outdoor open permits a second approach from a usable, aligned position", () => {
  const {host,m,leaf,legs,scan}=doorFixture();
  m.elapsed=300000;
  host.s={sweepSphereAgainstEntities:()=>({t:.44})};
  host.CanUseObject=id=>id===leaf.guid;
  const here={...pose,x:6.5};
  const check=(from=here,doors=scan())=>doorOnPath(host,from,legs,doors,true);
  assert.equal(check(),undefined);
  m.places["door:46"]={at:5000,outcome:"unconfirmed",checkUntil:11500,streak:1};
  assert.ok(check().door.fromStreet);
  assert.equal(check(pose),undefined);
  assert.equal(check({...here,objCellId:0xabcd0101}),undefined);
  assert.equal(check(here,scan(leaf,{...leaf,guid:5,x:9.2})),undefined);
  host.CanUseObject=()=>false;
  assert.equal(check(),undefined);
  host.CanUseObject=()=>true;
  host.TryGetObjectBoolProperty=(id,k)=>k===2;
  assert.equal(check().door.mode,"wait");
  assert.equal(check().door.fromStreet,undefined);
});

test("only a confirmed street crossing teaches a reusable approach distance for the exact leaf", () => {
  const {host,m,leaf,legs,scan}=doorFixture();
  leaf.wcid=412;
  m.elapsed=400000;
  host.s={sweepSphereAgainstEntities:()=>({t:.4})};
  host.CanUseObject=id=>id===leaf.guid;
  const row=m.places["door:46"]={at:1500,outcome:"success",streak:0};
  const use={guid:46,wcid:412,at:1000,pose,range:1.65,entrance:true,source:"physics",fromStreet:true};
  const cross={guid:46,at:3099,duration:2099,confirmed:true,source:"physics"};
  const check=(x=7.3)=>doorOnPath(host,{...pose,x},legs,scan(),true)?.door.fromStreet;
  for(const change of [{confirmed:false},{guid:47},{duration:4599},{source:"portal"}]){
    streetCrossing(m,use,{...cross,...change});
    assert.equal(row.street,undefined);
  }
  streetCrossing(m,use,cross);
  assert.equal(check(),true);
  assert.equal(check(6.5),undefined);
  leaf.wcid++;
  assert.equal(check(),undefined);
  leaf.wcid--;
  m.elapsed+=21600000;
  assert.equal(check(),undefined);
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

test("a street walk detours around incidental portals, including before a shop", () => {
  const from = {objCellId:0x33d90001,x:10,y:35,z:52};
  const to = {lb:from.objCellId,x:68,y:35,z:52};
  const portal = {...from,kind:"portal",wcid:24,x:32};
  const bypass = p => portalDetour(from,to,[p],()=>[],()=>52,[]);
  const result = bypass(portal);
  assert.equal(result.wcid,24);
  assert.ok(result.via.some(p=>Math.abs(p.y-from.y)>=4));
  assert.equal(bypass({...portal,x:1}),undefined);
  assert.equal(bypass({...portal,y:47}),undefined);
  assert.equal(bypass({...portal,kind:"other"}),undefined);
  assert.equal(bypass({...portal,objCellId:0x33d90100}),undefined);
});

test("an outdoor scout avoids a random endpoint inside a shop on its floor",()=>{
  const scouts=(atlas=[],recovery=false)=>{
    const {inputs,memory}=fixture();
    memory.withdrawing=recovery;
    return goals({...inputs,pose:{...pose,x:95,y:95},adaptive:true,autonomous:true,atlas})
      .filter(g=>g.kind==="scout");
  };
  const [p]=scouts();
  const vendor={...p,wcid:30033,name:"Tailor",kind:"vendor",via:"placed",objCellId:0xabcd0106};
  const has=rows=>rows.some(g=>g.key===p.key);
  assert.equal(has(scouts([vendor])),false);
  assert.ok(has(scouts([{...vendor,z:10}])));
  assert.ok(has(scouts([{...vendor,objCellId:p.objCellId}])));
  assert.ok(has(scouts([{...vendor,via:"generator"}])));
  assert.ok(has(scouts([vendor],true)));
});

test("a successful scout does not immediately walk the same ground backwards unless necessary", () => {
  const from={objCellId:0x9eb40024,x:84,y:80};
  const back={...from,x:36,kind:"scout",distance:48};
  const next={...from,y:128,kind:"scout",distance:48};
  const m={elapsed:100000,roaming:{recent:[{at:90000,xy:[158*192+38,180*192+80]}]}};
  assert.equal(roamOptions([back,next],m,from)[0].diverted,"backtrack");
  assert.equal(roamOptions([back],m,from)[0],back);
  assert.equal(roamOptions([{...back,kind:"hunt",guid:1},next],m,from)[0].kind,"hunt");
  m.elapsed+=60000;
  assert.equal(roamOptions([back,next],m,from)[0],back);
});

test("ordinary exploration favours fresh ground before declaring a loop, including halfway across a leg",()=>{
  const from={objCellId:0x9eb40039,x:184,y:80,z:7};
  const east={...from,objCellId:0x9fb40009,x:40,kind:"scout",score:90,distance:48};
  const north={...from,y:128,kind:"scout",score:81,distance:48};
  const here=worldX(from.objCellId,from.x),y=worldY(from.objCellId,from.y);
  const m={elapsed:800000,roaming:{recent:[{at:710000,xy:[here+24,y]}]}};
  const choose=(a=east,b=north,diverting=false)=>roamOptions([a,b],m,from,diverting);
  const [first,fallback]=choose();
  assert.equal(first.y,north.y);
  assert.equal(first.avoidedPath,true);
  assert.equal(fallback,east);
  assert.equal(choose(east,north,true)[0],east);
  assert.equal(choose(east,{...north,score:20})[0],east);
  const parked=g=>({...g,score:g.score-500,test:{name:"scout",parked:true}});
  assert.equal(choose(parked(east),parked(north))[0].avoidedPath,true);
  assert.equal(choose(east,{...north,test:{name:"scout",parked:true}})[0],east);
  assert.equal(roamOptions([east],m,from)[0],east);
  for(const extra of [{retreat:true},{quest:"a"},{comparison:1},{kind:"hunt",guid:3},{kind:"shop"},
      {journey:"a"},{avoidLevel:55},{dungeon:true},{stallApproach:"shop"},{test:{name:"scout",parked:true}}]) {
    const protectedLeg={...east,...extra};
    assert.equal(choose(protectedLeg)[0],protectedLeg);
  }
  m.prospects={open:{key:"a"}};
  assert.equal(choose()[0],east);
  delete m.prospects;
  m.roaming.recent[0]={at:200000,xy:[here+48,y+4]};
  assert.equal(choose()[0].y,north.y);
  m.elapsed++;
  assert.equal(choose()[0],east);
});

test("a new endpoint across familiar ground loses a close tie to an unexplored approach",()=>{
  const from={objCellId:0x9eb40039,x:184,y:80,z:7};
  const east={...from,objCellId:0x9fb40009,x:40,kind:"scout",score:90,distance:48};
  const north={...from,y:128,kind:"scout",score:84,distance:48};
  const x=worldX(from.objCellId,from.x), y=worldY(from.objCellId,from.y);
  const visited=(a,b)=>Math.floor(a/24)+","+Math.floor(b/24);
  const m={elapsed:3600000,visits:{[visited(x+24,y)]:3},roaming:{recent:[{at:3600000,xy:[x,y]}]}};
  const choose=(other=north)=>roamOptions([east,other],m,from);
  assert.equal(choose()[0].y,north.y);
  assert.equal(choose()[1],east);
  assert.equal(choose({...north,score:70})[0],east);
  assert.equal(choose({...north,distance:24,y:104,shortStep:true})[0],east);
  assert.equal(choose({...north,comparison:1})[0],east);
  m.visits[visited(x,y+24)]=1;
  assert.equal(choose()[0],east);
  delete m.visits[visited(x,y+24)];
  m.roaming.recent.unshift({at:m.elapsed-90000,xy:[x,y+48]});
  assert.equal(choose()[0],east);
  m.roaming.recent.shift();
  m.fatigue={};
  assert.equal(choose()[0],east);
  delete m.fatigue;
  m.prospects={open:{key:"target"}};
  assert.equal(choose()[0],east);
});

test("a quick diversion remembers the approach only after leaving it and keeps the only safe way back",()=>{
  const from={...pose,x:84,y:80},x=worldX(from.objCellId,84),y=worldY(from.objCellId,80);
  const west={...from,x:36,kind:"scout",key:"west",distance:48,score:90};
  const north={...west,x:84,y:128,key:"north",score:84};
  const lead={...from,x:140,kind:"hunt",key:"hunt",distance:56};
  const foe={...from,kind:"creature",wcid:217,x:117};
  const m={elapsed:200000,roaming:{recent:[]}};
  const c={memory:m,stats:{level:30},research:{creatureLevels:{217:50}},now:m.elapsed};
  const choose=(age,metres,extra=[])=>{
    m.roaming.recent=[{at:m.elapsed-age,xy:[x-metres,y]}];
    return saferHeading(c,from,[foe,...extra],[lead,west,north])[0];
  };
  assert.equal(choose(7000,36).key,"north");
  assert.equal(choose(5000,24).avoidedPath,true);
  assert.equal(choose(4999,36).key,"west");
  assert.equal(choose(7000,23).key,"west");
  assert.equal(choose(7000,48,[{...foe,x:84,y:119}]).key,"west");
  m.withdrawing=true;
  assert.equal(choose(7000,48).key,"west");
});

test("a local shop visit preserves explored streets without importing an indoor path or earlier escape",()=>{
  for(const mode of ["shop","far","old","death","missing","portal"]) {
    const from={...pose,x:64,y:64}, east={...from,x:112,kind:"scout",score:90,distance:48};
    const north={...from,y:112,kind:"scout",score:85,distance:48};
    const m={elapsed:10000};
    const tick=p=>observeRoaming(m,p,true,()=>assert.fail("unexpected departure"));
    tick(east);
    m.elapsed+=5000;tick({...from,x:88});
    m.elapsed+=5000;tick(from);
    m.elapsed+=5000;tick(from);
    if (mode!=="missing") m.streetPose={...from,at:m.elapsed};
    Object.assign(m.roaming,{barriers:[{}],departing:true,unrouted:{count:4}});
    if (mode==="death") m.recoveringSince=m.elapsed;
    const shop={...from,objCellId:0xabcd0101,x:mode==="far"?130:66};
    m.elapsed+=1000;tick(shop);
    if (mode==="portal") delete m.roaming;
    m.elapsed+=mode==="old"?600000:50000;tick(shop);
    m.recoveringSince=null;
    m.elapsed+=1000;tick(from);
    assert.equal(m.roaming.path.length,1);
    assert.equal(m.roaming.recent.length,mode==="shop"?3:1,mode);
    for(const key of ["inside","departing","barriers","unrouted"]) assert.equal(m.roaming[key],undefined);
    const options=roamOptions([east,north],m,from);
    assert.equal(options[0].y,mode==="shop"?north.y:east.y,mode);
    assert.equal(options.length,2);
  }
});

test("a field diversion can reverse the last climb when the remaining descents lead into a group",()=>{
  const from={objCellId:0x95d3000f,x:47,y:146,z:169};
  const down={...from,x:12,y:176,kind:"scout",distance:48};
  const back={...down,x:94,y:156};
  const m={elapsed:100000,roaming:{recent:[{at:93000,xy:[149*192+91,211*192+156]}]}};
  const c={memory:m,now:m.elapsed,stats:{level:26},research:{creatureLevels:{7333:100,14518:60}}};
  const live=[{...from,x:11,y:166,z:150,wcid:7333,kind:"creature"},
    {...from,x:22,y:167,z:150,wcid:14518,kind:"creature"}];
  const pick=(diverting,choices=[down,back])=>saferHeading(c,from,live,roamOptions(choices,m,from,diverting))[0];
  assert.equal(pick(false),down);
  assert.equal(pick(true).x,back.x);
  assert.equal(pick(true).avoidLevel,100);
  assert.equal(pick(true,[down]),down);
  m.withdrawalOrigin={pose:back,until:101000};
  assert.equal(pick(true),down);
});

test("a scout rounding the withdrawal point also avoids the actual group while it is recent",()=>{
  const from={objCellId:0x9eb40039,x:30,y:85,z:0};
  const forward={...from,y:133,kind:"scout",distance:48},back={...forward,y:37};
  const m={elapsed:1000,roaming:{},withdrawalOrigin:{pose:{...from,x:90},until:301000}};
  const pick=(first=forward,choices=[first,back])=>roamOptions(choices,m,from)[0];
  assert.equal(pick(),forward);
  m.withdrawalOrigin.threat={...from,x:90,y:128};
  assert.equal(pick().y,back.y);
  assert.equal(pick().diverted,"withdrawal");
  assert.equal(pick(forward,[forward]),forward);
  for (const goal of [{...forward,journey:"A"},{...forward,kind:"shop"},
      {...forward,kind:"hunt",guid:8},{...forward,quest:true}]) assert.equal(pick(goal),goal);
  m.assignment={};
  assert.equal(pick(),forward);
  delete m.assignment;
  m.elapsed=301000;
  assert.equal(pick(),forward);
});

test("scouting avoids higher-level groups on the segment, even across an outdoor cell boundary", () => {
  const c={now:52000,memory:{seen:{}},stats:{level:28},research:{creatureLevels:{217:50,5:30}}};
  const from={objCellId:0x9eb40039,x:184,y:23};
  const threat={objCellId:0x9fb40009,x:24,y:23,kind:"creature",wcid:217};
  const hunt={...threat,x:104,kind:"hunt"}, west={...from,x:136,kind:"scout"};
  const options=[hunt,west];
  const check = (live,choices=options) => saferHeading(c,from,live,choices);
  assert.equal(check([threat])[0].avoidLevel,50);
  assert.equal(check([threat])[0].x,136);
  assert.equal(check([{...threat,wcid:5}]),options);
  assert.equal(check([{...threat,objCellId:0x9fb40114}]),options);
  assert.equal(check([{...threat,y:120}]),options);
  assert.equal(check([threat],[west,hunt])[0],west);
  assert.equal(check([threat],[{...hunt,quest:"start"},west])[0].kind,"hunt");
  c.memory.seen.p={...threat,at:50000};
  assert.equal(check([])[0].avoidLevel,50);
  c.now+=50000;
  assert.equal(check([]),options);
  assert.equal(west.avoidLevel,undefined);
});

test("a diverted atlas approach waits for a sighting and equal-clearance scouts avoid the old path",()=>{
  const pose={objCellId:0x9eb40039,x:84,y:80,z:0};
  const mob={...pose,kind:"creature",wcid:217,x:117};
  const lure={...pose,x:154,kind:"hunt",key:"hunt:1:area",distance:70};
  const west={...pose,x:36,kind:"scout",key:"w",distance:48,score:88};
  const north={...west,x:84,y:128,key:"n",score:82};
  const east={...west,x:132,key:"e",score:95};
  const x=worldX(pose.objCellId,pose.x),y=worldY(pose.objCellId,pose.y);
  const m={elapsed:200000,places:{},roaming:{recent:[{at:125000,xy:[x-48,y]},{at:120000,xy:[x-24,y]}]}};
  const c={memory:m,stats:{level:30},research:{creatureLevels:{217:50}},now:m.elapsed};
  const pick=(choices,extra=[])=>saferHeading(c,pose,[mob,...extra],choices);
  const choices=[lure,west,east,north],safe=pick(choices);
  assert.equal(safe[0].key,north.key);
  assert.equal(safe[0].avoidedPath,true);
  assert.equal(safe[0].avoidLevel,50);
  assert.equal(new Set(safe.map(g=>g.key)).size,choices.length);
  assert.equal(pick(choices,[{...mob,x:84,y:119}])[0].key,west.key);
  assert.equal(pick([lure,west,east])[0].key,west.key);
  // The highest ranked exit is blocked. Of the remaining two,
  // only take fresh ground when it still leads out of the loop.
  Object.assign(m.roaming,{departing:true,center:[x,y]});
  assert.equal(pick(choices)[0].key,north.key);
  assert.equal(pick(choices,[{...mob,x:84,y:119}])[0].key,west.key);
  m.roaming.center=[x+48,y];
  assert.equal(pick(choices)[0].key,west.key);
  m.roaming.departing=false;
  const row=m.places[lure.key]={at:182000,divertedAt:182000,outcome:"superseded"};
  const start=(g=lure)=>roamOptions([g,north],m,pose)[0];
  assert.equal(start().diverted,"diverted-hunt");
  assert.equal(start({...lure,guid:3}).guid,3);
  assert.equal(start({...lure,at:183000}).kind,"hunt");
  assert.equal(roamOptions([lure],m,pose)[0],lure);
  m.elapsed=row.at+90000;
  assert.equal(start(),lure);
  m.elapsed--;
  delete row.divertedAt;
  assert.equal(start(),lure);
});

test("the pawn shop uses either ground-floor aisle instead of an opening over the counter",()=>{
  const a=0xa9b20113,b=a+1,upper=a+2,east=a+3,west=a+4;
  const g=new Map();
  const node=(id,x,y,z=94)=>g.set(id,{pos:{x:32448+x,y:34176+y,z},
    floorZMin:z,floorZMax:z,neighbors:[],doors:[],exits:[]});
  node(a,84,91);node(b,84,77);node(upper,84,84,97.5);node(east,90,84);node(west,76,84);
  function link(id,other,bottom=94) {
    const p=g.get(id),q=g.get(other);
    for (const [row,key,sign] of [[p,other,-1],[q,id,1]]) {
      row.neighbors.push(key);
      row.doors.push({other:key,height:3,bottom,normal:{x:0,y:sign,z:0},
        at:{x:(p.pos.x+q.pos.x)/2,y:(p.pos.y+q.pos.y)/2,z:bottom+1.5}});
    }
  }
  link(a,upper,97.5);link(upper,b,97.5);
  link(a,east);link(east,b);link(a,west);link(west,b);
  const from={objCellId:a,x:84,y:87,z:94},shop={kind:"shop",objCellId:b,x:81,y:75,z:94};
  const closed=new Set([edgeKey(a,east)]);
  assert.ok(route(g,from,shop).some(p=>p.lb===east));
  assert.ok(route(g,from,shop,closed).some(p=>p.lb===west));
  assert.ok(route(g,shop,{...from,kind:"shop"},closed).every(p=>p.z===94));
  assert.equal(closed.size,1);
  closed.add(edgeKey(west,b));
  assert.equal(route(g,from,shop,closed),null);
  g.get(upper).floorZMin=94;
  assert.ok(route(g,from,shop,closed).some(p=>p.lb===upper));
});

test("a measured staircase connects the lower street to the upper Sanamar shop in both directions",()=>{
  const low=0x32d90119,mid=0x32d9011a,high=0x32d90117,out=0x32d9ffff;
  const p=(x,y,z)=>({x:9600+x,y:41664+y,z});
  const seam=(other,z,n)=>({other,height:0,bottom:z,at:p(163.36,123.73,z),normal:{x:0,y:0,z:n}});
  const door=(x,y,z)=>({other:out,height:2.5,bottom:z,normal:{x:-1,y:0,z:0},at:p(x,y,z+1.25)});
  const model=(x,z)=>({...p(x,124,z),did:0x020002f8,qx:0,qy:0,qz:0,qw:1,aabbLocal:[-1.5,-1,-.8,1.25,1,1.19]});
  const street={objCellId:0x32d9003f,x:189,y:165,z:52};
  const shop={objCellId:high,kind:"shop",x:163.4,y:128,z:56};
  for(const change of ["ok","missing","wrong","shape","angle","gap","shift","ambiguous",
    "walls","floor","ceiling","one-way","shaft","upper","broken"]) {
    const graph=new Map([
      [low,{pos:p(161.94,126.18,52),neighbors:[mid],floorZMin:52,floorZMax:52,
        doors:[door(158.29,126.75,52),seam(mid,55.8,1)],exits:[out]}],
      [mid,{pos:p(163.36,123.73,55.8),neighbors:[low,high],doors:[seam(low,55.8,-1),seam(high,56,1)]}],
      [high,{pos:p(163.36,126.18,56),neighbors:[mid],floorZMin:56,floorZMax:56,
        doors:[door(161.14,126.26,56),seam(mid,56,-1)],exits:[out]}]
    ]);
    const a=model(161.816,52.825),b=model(164.316,54.8),flights=[b,a];
    if(change==="missing") flights.pop();
    if(change==="wrong") a.did++;
    if(change==="shape") a.aabbLocal[3]+=.4;
    if(change==="angle") b.qw=0;
    if(change==="gap") b.x+=.35;
    if(change==="shift") a.y=b.y=120;
    if(change==="ambiguous") flights.push({...b});
    if(change==="walls") graph.get(mid).exits=[out];
    if(change==="floor") graph.get(low).floorZMax+=2;
    if(change==="ceiling") graph.get(high).floorZMin+=2;
    if(change==="one-way") graph.get(low).neighbors=[];
    if(change==="shaft") graph.get(mid).neighbors.push(high+10);
    if(change==="upper") graph.get(high).pos.y-=2;
    if(change==="broken") graph.get(mid).doors.pop();
    assert.ok(!findPath(graph,low,high));
    assert.equal(attachStairs(graph,[[low,flights]]),change==="ok"?1:0,change);
    if(change!=="ok") {
      assert.ok(!findPath(graph,low,high),change);
      continue;
    }
    assert.deepEqual(findPath(graph,low,high),[low,mid,high]);
    assert.ok(!findPath(graph,low,high,{excludeEdges:new Set([edgeKey(mid,low)])}));
    const path=route(graph,street,shop,null,()=>52);
    assert.equal(path[0].z,52);
    assert.equal(path[1].lb,low);
    const up=path.filter(p=>p.stair);
    assert.deepEqual(up.map(p=>+p.z.toFixed(2)),[52,53.23,55.99,56]);
    assert.ok(up.every(p=>p.arriveM<.5));
    const back=route(graph,shop,{...path[0],kind:"leave",objCellId:path[0].lb});
    assert.deepEqual(back.filter(p=>p.stair),up.reverse());
    assert.equal(back.at(-1).z,52);
    assert.equal(attachStairs(graph,[[low,flights]]),0);
  }
});

test("a rotated three-metre staircase reaches the archmage's floor and returns along its landing",()=>{
  const low=0x32d90139,mid=0x32d90140,high=0x32d9013e;
  const p=(x,y,z)=>({x:9600+126.75+y,y:41664+40.39-x,z:52+z});
  const seam=(other,z,n)=>({other,height:0,bottom:52+z,at:p(0,1.05,z),normal:{x:0,y:0,z:n}});
  const model={...p(0,0,.005),did:0x020001b4,qx:0,qy:0,qz:-Math.SQRT1_2,qw:Math.SQRT1_2,
    aabbLocal:[-.8,-1.75,0,1.15,3.451,3.005]};
  const street={objCellId:low,x:124.85,y:33,z:52};
  const shop={objCellId:high,kind:"shop",x:132.2,y:36.98,z:55};
  for (const mode of ["shape","angle","lower","tall","wrong-side","shaft","pair","shared","seam","reverse","ok"]) {
    const graph=new Map([
      [low,{pos:p(3.55,1.25,0),neighbors:[mid],floorZMin:52,floorZMax:52,doors:[seam(mid,2.8,1)]}],
      [mid,{pos:p(0,1.05,2.8),neighbors:[low,high],doors:[seam(low,2.8,-1),seam(high,3,1)]}],
      [high,{pos:p(4.05,1.25,3),neighbors:[mid],floorZMin:55,floorZMax:55,doors:[seam(mid,3,-1)]}]
    ]);
    const a=structuredClone(model);
    if (mode==="angle") a.qw*=-1;
    if (mode==="shape") a.aabbLocal[2]=.3;
    if (mode==="lower") graph.get(low).floorZMax=53;
    if (mode==="tall") graph.get(high).floorZMin=graph.get(high).floorZMax=56;
    if (mode==="wrong-side") graph.get(high).pos=p(-4.05,1.25,3);
    if (mode==="shaft") graph.get(mid).floorZMin=52.7;
    if (mode==="shared") graph.get(mid).neighbors.push(high+5);
    if (mode==="seam") graph.get(low).doors[0].at.x+=.5;
    if (mode==="reverse") graph.get(high).doors.length=0;
    const parts=[[low,mode==="pair"?[a,a]:[a]]];
    assert.equal(attachStairs(graph,parts),mode==="ok"?1:0,mode);
    if (mode!=="ok") continue;
    assert.equal(attachStairs(graph,parts),0);
    const up=route(graph,street,shop).filter(p=>p.stair);
    assert.deepEqual(up.map(p=>[p.lb,+p.x.toFixed(2),+p.y.toFixed(2)]),
      [[low,124.4,40.39],[low,127.08,40.39],[high,129.4,40.39],[high,129.4,38.29]]);
    assert.deepEqual(route(graph,shop,{...street,kind:"shop"}).filter(p=>p.stair),up.reverse());
    assert.equal(route(graph,street,shop,new Set([edgeKey(low,mid)])),null);
  }
});

test("the mirrored quarter turns in Yaraq follow measured steps in both directions and keep actual doors",()=>{
  const foot=0x7d64015d,first=foot+1,bend=foot+2,rise=0x7d640157,top=rise+1;
  for (const sign of [1,-1]) {
    const rotate=sign===-1;
    const point=(x,y,z)=>({x:24150+(rotate?-y:sign*x),y:19303+(rotate?sign*x:y),z:16+z});
    const model={did:sign>0?0x02000340:0x02000341,...point(0,0,0),qx:0,qy:0,
      qw:rotate?Math.SQRT1_2:1,qz:rotate?Math.SQRT1_2:0,
      aabbLocal:sign>0?[-1,-1,0,2.6875,3.5,3.6]:[-2.6875,-1,0,1,3.5,3.6]};
    const graph=new Map([foot,first,bend,rise,top].map(id=>{
      const pos=point(id===foot?2:0,id===top?3.63:id===rise?2.25:0,id===top?3.2:0);
      return [id,{pos,neighbors:[],doors:[],exits:[],floorZMin:pos.z,floorZMax:pos.z}];
    }));
    const connect=(a,b,x,y,z,nx,ny)=>{
      const at=point(x,y,z);
      for(const [id,other,dir] of [[a,b,1],[b,a,-1]]) {
        const n=graph.get(id);
        n.neighbors.push(other);
        n.doors.push({at:{...at},bottom:at.z,height:z?2.8:4,other,
          normal:{x:dir*(rotate?-ny:sign*nx),y:dir*(rotate?sign*nx:ny),z:0}});
      }
    };
    connect(first,foot,1,0,0,1,0);
    connect(first,bend,0,0,0,-Math.SQRT1_2,Math.SQRT1_2);
    connect(bend,rise,0,1,0,0,1);
    connect(rise,top,0,3.5,3.2,0,1);
    const local=id=>({objCellId:id,kind:"shop",x:graph.get(id).pos.x-24000,
      y:graph.get(id).pos.y-19200,z:graph.get(id).pos.z});
    const a=local(foot),b=local(top);
    assert.equal(route(graph,a,b),null);
    const parts=[[first,[model]]];
    for(const edit of [
      (g,p)=>p.did++, (g,p)=>p.aabbLocal[4]+=.25,(g,p)=>p.qx=.1,
      (g,p)=>p.x-=.25, g=>g.get(bend).exits.push(1),g=>g.get(rise).neighbors.push(2),
      g=>g.get(foot).neighbors.pop(),g=>g.get(top).doors.pop(),
      g=>g.get(first).doors[1].normal.y=0,g=>g.get(rise).doors[0].at.y+=.5,
      g=>g.get(bend).doors.push(g.get(bend).doors[0]),
      g=>g.get(rise).floorZMin=undefined,g=>g.get(foot).floorZMax+=1,
      g=>g.get(top).floorZMax+=.5,g=>g.get(rise).doors[1].height=1
    ]) {
      const copy=structuredClone(graph),part=structuredClone(model);
      edit(copy,part);
      const before=structuredClone(copy);
      assert.equal(attachStairs(copy,[[first,[part]]]),0,String(edit));
      assert.deepEqual(copy,before);
    }
    assert.equal(attachStairs(graph,parts),1);
    assert.equal(attachStairs(graph,parts),0);
    const up=route(graph,a,b).filter(l=>l.stair);
    assert.deepEqual(up.map(l=>l.lb),[foot,foot,first,bend,bend,rise,rise,top]);
    assert.deepEqual(up.map(l=>+l.z.toFixed(1)),[16,16.8,17.2,17.2,17.2,18,18.8,19.2]);
    assert.deepEqual(route(graph,b,a).filter(l=>l.stair),up.reverse());
    assert.equal(route(graph,a,b,new Set([edgeKey(bend,rise)])),null);
    const door={mode:"closed",cost:5};
    graph.get(bend).doors[1].passage=door;
    const path=route(graph,a,b);
    assert.equal(path.filter(l=>l.stair).length,6);
    assert.equal(path.filter(l=>l.doorway && l.passage===door).length,2);
  }
});

test("narrow stair guidance compensates for the mover's margin and verifies height on completion",()=>{
  const low=0x32d90119,high=0x32d90117;
  const pose={objCellId:low,x:159.322,y:124.918,z:52};
  const foot={lb:low,x:159.816,y:124,z:52,stair:true,arriveM:.45};
  const top={lb:high,x:165.096,y:124,z:56,stair:true,arriveM:.45};
  const exit={lb:high,x:165.096,y:128,z:56,arriveM:1};
  const moves=[];
  const router=new RynthRouter({TryGetPlayerPose:()=>pose,StopCompletely(){},
    MoveToPosition:(lb,x,y,z)=>moves.push({lb,x,y,z}),GetPursuitStatus:()=>({now:2})},{log(){}});
  router.follow([foot,top,exit]);
  assert.ok(Math.abs(Math.hypot(moves[0].x-foot.x,moves[0].y-foot.y)-.6)<.001);
  router.tick();
  assert.equal(router.leg,0);
  pose.y=124.29;
  pose.x=159.65;
  router.tick();
  assert.equal(router.leg,1);
  pose.y=124;
  for (const x of [top.x,top.x-.6]) {
    pose.x=x;
    router.tick();
    assert.equal(router.leg,1);
  }
  pose.objCellId=high;
  pose.z=55.9;
  router.tick();
  assert.equal(router.leg,2);
  assert.deepEqual(moves.at(-1),{lb:high,x:exit.x,y:exit.y,z:56});
});

test("stair inspection releases private placement objects even if a mesh cannot be read",async()=>{
  let freed=0;
  const row={cellId:0x32d90119,cellOriginX:9700,cellOriginY:41770,cellOriginZ:52,
    takeStaticObjects:()=>[0x020002f8,0x020002f8,1].map(did=>({did,
      get aabbLocal(){throw Error("missing shape");},free(){freed++;}})),free(){freed++;}};
  const graph=await buildingGraph(row.cellId,async()=>[row],()=>assert.fail("unverified stair"));
  assert.equal(freed,4);
  assert.ok(graph?.has(row.cellId));
  assert.equal(graph.get(row.cellId).floorLinks,undefined);
});

test("a restock walk pinned by a fight short of a shop can be replanned once without erasing a door failure",()=>{
  const p={objCellId:0xabb3000d,x:35.26,y:113.97,z:61.88};
  const door={...p,x:84,y:96,z:66};
  const shop={...door,objCellId:0xabb30102,kind:"shop",restock:true,entrance:door,
    distance:393,attempts:3,start:0,streetLock:{pose:p,at:58000}};
  assert.ok(resumeApproach(shop,p,74442));
  for (const change of [{triedEntrance:door},{resumed:true},{restock:false},{entrance:p},
    {attempts:1},{distance:80},{streetLock:{pose:p,at:49000}},{streetLock:{pose:door,at:66000}}])
    assert.equal(resumeApproach({...shop,...change},p,74442),false);
  assert.equal(resumeApproach(shop,door,74442),false);
  const late={...shop,supplier:true,streetLock:{pose:p,at:79000}};
  assert.ok(resumeApproach(late,p,97779));
  assert.equal(resumeApproach({...late,supplier:false},p,97779),false);
  assert.equal(resumeApproach({...late,x:104},p,97779),false);
  assert.equal(resumeApproach({...late,resumed:true},p,97779),false);
  assert.equal(resumeApproach({...late,streetLock:{pose:p,at:98000}},p,105000),false);
});

test("a kit cannot fund a low-stamina chase of an unfamiliar higher-level creature",()=>{
  const memory=freshMemory(1);
  memory.quests.earlyExit=true;
  const stats={level:29,vitals:{1:{max:152,current:152},3:{max:217,current:57}}};
  const target={...pose,x:58,guid:124,wcid:29052,kind:"creature",name:"Ruschk Fledgemaster",level:30};
  const hunt=(p=target,autonomous=true)=>goals({pose,memory,live:[p],atlas:[],stats,adaptive:true,
    items:[{guid:1,wcid:628,name:"Healing Kit",uses:11}],autonomous}).some(g=>g.kind==="hunt");
  assert.ok(!hunt());
  assert.ok(hunt({...target,x:17}));
  assert.ok(hunt({...target,level:29}));
  assert.ok(hunt(target,false));
  memory.yields={29052:{n:1,sum:5200}};
  assert.ok(hunt());
  stats.vitals[1].current=100;
  assert.ok(!hunt());
  stats.vitals[1].current=152;
  stats.vitals[3].current=76;
  delete memory.yields;
  assert.ok(hunt());
});

test("leaving an outgrown field reduces voluntary low pulls even between walks and preserves defence",()=>{
  const memory=freshMemory(1);
  memory.quests.earlyExit=true;
  const recent=Array.from({length:6},(_,at)=>({at,gain:470,wcid:42}));
  memory.prospects={recent};
  const combat={underAttack:()=>false},stats={level:26,vitals:{1:{max:138,current:110},3:{max:200,current:150}}};
  const c={now:100,memory,stats,bot:{combat},research:{creatureLevels:{42:8,43:30}}};
  const p={...pose,x:14,guid:110,wcid:42,kind:"creature",name:"Mite",level:8};
  assert.equal(travelRange(c,pose,[p],12),2.5);
  assert.equal(travelRange(c,pose,[p],2),2);
  for(const wcid of [43,45]) assert.equal(travelRange(c,pose,[p,{...p,wcid}],12),12);
  const hunt=outgrown=>goals({pose,memory,live:[p],atlas:[],items:[],stats,adaptive:true,
    autonomous:true,outgrown}).some(g=>g.kind==="hunt");
  assert.ok(hunt(false));
  assert.equal(hunt(true),false);
  memory.prospects.open={challenge:true,wcid:43,target:30};
  memory.assignment={subject:"Local",contact:98,count:15,progress:0,target:"Quarry"};
  assert.equal(travelRange(c,pose,[p],12),12);
  c.research.contracts=[{subject:"Local",value:{minimum:20,contact:98,count:15,quarry:[43],target:"Quarry"}}];
  assert.equal(travelRange(c,pose,[p],12),2.5);
  assert.equal(travelRange(c,pose,[p,{...p,wcid:43}],12),12);
  memory.assignment.progress=15;
  assert.equal(travelRange(c,pose,[p],12),12);
  delete memory.assignment;
  delete memory.prospects.open;
  combat.locked=p.guid;
  assert.equal(travelRange(c,pose,[p],12),12);
  combat.locked=0;
  combat.underAttack=()=>true;
  assert.equal(travelRange(c,pose,[p],12),12);
  combat.underAttack=()=>false;
  recent.pop();
  assert.equal(travelRange(c,pose,[p],12),12);
});

test("the confirmed 24 m Jade Gromnie range makes a previously unseen approach worth avoiding",()=>{
  const events=[];
  const c={stats:{level:27},research:{creatureLevels:{1614:15,33804:30,19257:8}},
    memory:{},now:1000,emit:(type,e)=>events.push({type,...e})};
  const p={...pose,x:60,y:80}, mob={...p,x:92,y:100,kind:"creature",name:"Jade Gromnie",wcid:1614,guid:2};
  assert.equal(awareness(mob,c.research.creatureLevels),24);
  assert.equal(awareness({...mob,name:"Azure Gromnie"},c.research.creatureLevels),undefined);
  assert.equal(awareness(mob,{1614:14}),undefined);
  assert.equal(awareness({...mob,guid:0},c.research.creatureLevels),undefined);
  const rows=weakContacts(c,p,[mob,mob]);
  assert.equal(rows.length,1);
  assert.equal(exposure([0,0],[48,0],rows),12);
  assert.equal(exposure([0,0],[-48,0],rows),0);
  const a={...p,x:108,kind:"scout",distance:48,score:30}, b={...a,x:94,y:46}, back={...a,x:12};
  assert.equal(passCamp(c,p,[mob],[a,back,b])[0],b);
  assert.equal(events.length,1);
  assert.equal(passCamp(c,p,[mob],[a,back])[0],a);
  for (const edit of [{x:10},{z:p.z+10},{objCellId:0xa9b40145},{name:"Other"},
      {wcid:33804,name:"Small Fledgling Mukkir"},{wcid:19257,name:"Drudge Skulker"}])
    assert.equal(passCamp(c,p,[{...mob,...edit}],[a,b])[0],a);
  for (const edit of [{kind:"shop"},{kind:"hunt"},{journey:"run"},{retreat:true},{quest:"job"}]) {
    const head={...a,...edit};
    assert.equal(passCamp(c,p,[mob],[head,b])[0],head);
  }
});

test("only a newly visible weak threat can reopen a clear walking leg",()=>{
  const start={...pose,x:58}, here={...start,x:67};
  const g={...start,kind:"scout",start:0,x:106,distance:48,journey:"road"};
  const c={now:0,goal:g,stats:{level:27},research:{creatureLevels:{193:8,6:8,19257:8,33804:30}},
    bot:{combat:{underAttack:()=>false},router:{state:"WALK"}},memory:{}};
  const mob={...start,x:95,kind:"creature",guid:91,wcid:193,name:"Drudge Slinker"};
  const seen={...mob,guid:92};
  g.watch=watchApproach(c,start,[seen],g);
  assert.ok(g.watch);
  assert.equal(watchApproach(c,start,[],{...g,retreat:true}),undefined);
  assert.equal(newApproach(c,here,[mob]),undefined);
  function check(row,position=here) {
    c.now+=1200;
    return newApproach(c,position,[row]);
  }
  assert.equal(check(seen),undefined);
  assert.equal(check({...mob,x:75}),undefined);
  assert.equal(check({...mob,x:38}),undefined);
  assert.equal(check({...mob,wcid:19257}),undefined);
  assert.equal(check({...mob,wcid:33804}),undefined);
  c.bot.combat.locked=91;
  assert.equal(check(mob),undefined);
  delete c.bot.combat.locked;
  assert.equal(check(mob,start),undefined);
  const ack=check(mob);
  assert.equal(ack.seen,1);
  assert.ok(ack.before>=12 && ack.after===0);
  assert.equal(check(mob),undefined);
});

test("outgrown passive creatures do not trigger a voluntary contact, including after a long walk",()=>{
  const m=freshMemory(1);
  m.quests.earlyExit=true;
  m.prospects={recent:Array.from({length:6},(_,i)=>({at:i===5?900000:i,wcid:19257,gain:1000}))};
  const row={...pose,kind:"creature",guid:9,wcid:19257,name:"Drudge Skulker"};
  const combat={underAttack:()=>false};
  const c={now:900010,stats:{level:27},research:{creatureLevels:{19257:8,1614:15,33804:30}},
    memory:m,bot:{combat}};
  assert.ok(encounterReview(c).low);
  assert.equal(travelRange(c,pose,[row],5),0);
  assert.equal(travelRange(c,pose,[{...row,name:"Unknown"}],5),2.5);
  assert.equal(travelRange(c,pose,[row,{...row,guid:10,wcid:33804}],5),5);
  combat.underAttack=()=>true;
  assert.equal(travelRange(c,pose,[row],5),5);
  combat.underAttack=()=>false;
  combat.locked=9;
  assert.equal(travelRange(c,pose,[row],5),5);
  m.prospects.recent.at(-1).wcid=33804;
  assert.equal(encounterReview(c),undefined);
});

test("a verified retaliatory group does not force a diversion on the way to a peer site",()=>{
  const from={...pose,x:90,y:90},goal={...from,kind:"scout",x:138,start:1000};
  const c={now:3000,memory:{seen:{},prospects:{open:{challenge:true,target:20,remaining:900}}},
    stats:{level:21,vitals:{1:{current:112,max:119},3:{current:90,max:173}}},
    research:{creatureLevels:{19258:8,19261:8}},bot:{combat:{underAttack:()=>false}},goal};
  const group=[1,2,3].map(guid=>({...from,kind:"creature",guid,wcid:19258,name:"Drudge Slinker",x:128+guid}));
  const away={...goal,x:42};
  assert.equal(newThreat(c,from,group),undefined);
  assert.equal(saferHeading(c,from,group,[goal,away])[0],goal);
  c.bot.combat.underAttack=()=>true;
  assert.equal(newThreat(c,from,group),group[0]);
  c.bot.combat.underAttack=()=>false;
  assert.equal(newThreat(c,from,group.map(p=>({...p,name:"Unknown"})))?.guid,1);
});

test("reaching a crowded peer site can uncover an isolated live match along a clear route",()=>{
  const from={...pose,x:90,y:90};
  const golem={...from,kind:"creature",guid:1,wcid:11531,name:"Sand Golem",x:134,level:30};
  const group=Array.from({length:7},(_,i)=>({...golem,guid:i+1,y:87+i,...(i>2&&
    {wcid:202,name:"Sandstone Golem",level:15})}));
  const far={...golem,guid:13,x:90,y:152};
  const first={...group[0],kind:"hunt",distance:44};
  const other={...far,kind:"hunt",distance:62};
  const away={...from,kind:"scout",x:42};
  const c={now:40000,kitUses:25,health:{pressure:.1},
    memory:{seen:{},prospects:{open:{challenge:true,target:30,arrived:12000,remaining:15}}},
    stats:{level:31,vitals:{1:{current:154,max:154},3:{current:221,max:221}}},
    research:{creatureLevels:{11531:30,202:15,89:40}},bot:{combat:{underAttack:()=>false}}};
  const pick=(live=[...group,far],choice=other)=>saferHeading(c,from,live,[first,away,choice])[0];
  const alt=pick();
  assert.equal(alt.alternatePeer,true);
  assert.equal(alt.guid,far.guid);
  c.goal=alt;
  assert.equal(newThreat(c,from,[...group,far]),undefined);
  const extra={...far,guid:77,y:150};
  for (const rows of [group,[...group,{...far,name:"Different"}],[...group,far,extra],
      [...group,far,{...extra,wcid:777}],[...group,far,{...extra,y:132,wcid:89}]])
    assert.equal(pick(rows).kind,"scout");
  for (const [o,key,value] of [[c,"kitUses",0],[c.bot.combat,"underAttack",()=>true],
      [c.memory,"withdrawing",true],[other,"quest","task"],[other,"guid",0],[other,"distance",90],
      [c.stats.vitals[3],"current",100],[c.memory.prospects.open,"arrived",null],
      [c.health,"pressure",.3],[c.health,"vitae",{}]]) {
    const old=o[key];o[key]=value;
    assert.equal(pick().kind,"scout",key);
    o[key]=old;
  }
  assert.equal(pick([group[0],far]),first);
});

test("a healthy traveller can pass a known low group outside its awareness but still avoids contact",()=>{
  const from={...pose,x:90,y:90},goal={...from,kind:"scout",x:138,start:1000};
  const c={now:3000,memory:{seen:{},prospects:{open:{challenge:true,target:30,remaining:900}}},
    stats:{level:31,vitals:{1:{current:154,max:154},3:{current:211,max:220}}},
    health:{pressure:.1,deficit:0},kitUses:29,
    research:{creatureLevels:{940:8,223:8}},bot:{combat:{underAttack:()=>false}},goal};
  const group=[1,2,3].map(guid=>({...from,kind:"creature",guid,wcid:940,name:"Drudge Sneaker",x:119+guid,y:112}));
  const away={...goal,x:42};
  const check=(expected,rows=group)=>{
    assert.equal(newThreat(c,from,rows)?.guid,expected?1:undefined);
    assert.equal(saferHeading(c,from,rows,[goal,away])[0].x,expected?away.x:goal.x);
  };
  check(false);
  check(true,group.map(p=>({...p,y:107})));
  check(true,group.map(p=>({...p,wcid:223,name:"Reedshark Pup"})));
  check(true,[...group,{...group[0],guid:4,wcid:99}]);
  check(true,[...group,{...group[0],guid:4},{...group[0],guid:5}]);
  for (const [obj,key,value] of [[group[1],"name","Unknown"],[c,"kitUses",4],
      [c.bot.combat,"underAttack",()=>true],[c.stats.vitals[3],"current",90],
      [c.health,"vitae",{multiplier:.96}],[c.health,"pressure",.3],[c.memory,"withdrawing",true]]) {
    const old=obj[key]; obj[key]=value; check(true); obj[key]=old;
  }
  check(false);
});

test("the Auroch level supplement requires cited ACC agreement and the live ACE identity",()=>{
  const evidence={kind:"creature",name:"Auroch Cow",property:"level",value:"9",refs:["table"]};
  const levels=passiveLevels([evidence],new Set());
  assert.deepEqual(levels,{181:9});
  assert.deepEqual(passiveLevels([evidence,{...evidence,value:"4"}],new Set()),{});
  assert.deepEqual(passiveLevels([{...evidence,refs:[]}],new Set()),{});
  assert.deepEqual(passiveLevels([evidence],new Set([181])),{});
  const m=freshMemory(1);
  m.quests.earlyExit=true;
  m.prospects={recent:Array.from({length:6},(_,i)=>({at:i,wcid:19257,gain:1000}))};
  const c={now:20,stats:{level:30},research:{creatureLevels:{19257:8},passiveLevels:levels},
    memory:m,bot:{combat:{underAttack:()=>false}}};
  const p={...pose,kind:"creature",guid:12,name:"Auroch Cow",wcid:181};
  assert.equal(travelRange(c,pose,[p],5),0);
  assert.equal(travelRange(c,pose,[{...p,name:"Auroch Ravager"}],5),5);
  c.research.creatureLevels[181]=88;
  assert.equal(travelRange(c,pose,[p],5),5);
});

test("a converging group or a mixed swarm can cut off an exhausted traveller's escape",()=>{
  const from={...pose,x:90,y:90},goal={...from,kind:"scout",x:138,conserve:true,start:1000};
  const c={now:3000,memory:{seen:{}},stats:{level:26,vitals:{1:{current:130,max:138},3:{current:45,max:199}}},
    research:{creatureLevels:{8:8,15:15,20:20}},bot:{combat:{}},goal};
  const contacts=(points,wcid)=>points.map(([x,y],i)=>({...from,kind:"creature",guid:i+11,wcid,x:x+90,y:y+90}));
  const separate=contacts([[22,0],[-8,24],[-8,-24]],15);
  assert.equal(newThreat(c,from,separate),undefined);
  c.now=4000;
  assert.equal(newThreat(c,from,separate),separate[0]);
  assert.equal(newThreat(c,from,separate.slice(0,2)),undefined);
  const swarm=contacts([[30,0],[32,1],[35,0],[32,-2],[34,3]],8);
  const away={...goal,x:42};
  assert.equal(saferHeading(c,from,swarm,[goal,away])[0].avoidLevel,8);
  assert.equal(newThreat(c,from,swarm),swarm[0]);
  assert.equal(newThreat(c,from,swarm.slice(1)),undefined);
  c.goal=away;
  assert.equal(newThreat(c,from,swarm),undefined);
  c.stats.vitals[3].current=180;
  assert.equal(saferHeading(c,from,swarm,[goal,away])[0],goal);
  c.memory.prospects={open:{challenge:true,target:25,remaining:900}};
  assert.equal(saferHeading(c,from,swarm.slice(0,3),[goal,away])[0].avoidLevel,8);
  assert.equal(saferHeading(c,from,swarm.slice(0,2),[goal,away])[0],goal);
  c.memory.prospects.open.remaining=100;
  assert.equal(saferHeading(c,from,swarm,[goal,away])[0],goal);
});

test("a journey screens a pair with escorts while keeping an isolated pair available",()=>{
  const from={...pose,x:90,y:90}, goal={...from,kind:"scout",x:138,start:0,journey:"212,246"};
  const away={...goal,x:42};
  const run={challenge:true,target:30,remaining:375};
  const c={now:4000,memory:{seen:{},prospects:{open:run}},goal,
    stats:{level:31,vitals:{1:{current:154,max:154},3:{current:221,max:222}}},
    research:{creatureLevels:{1758:30,1627:30,1756:15,2608:8,51:50}},
    bot:{combat:{locked:0,underAttack:()=>false}},kitUses:22,health:{pressure:0,deficit:0}};
  const rows=[1758,1627,1756,2608].map((wcid,i)=>({...from,kind:"creature",guid:11+i,wcid,x:120+i}));
  const check=(live)=>saferHeading(c,from,live,[goal,away])[0];
  assert.equal(check(rows).avoidLevel,30);
  assert.equal(newThreat(c,from,rows),rows[0]);
  assert.equal(check(rows.slice(0,2)),goal);
  assert.equal(check([...rows.slice(0,3),rows[0]]),goal);
  assert.equal(check([...rows.slice(0,3),{...rows[3],z:from.z+5}]),goal);
  assert.equal(check([...rows.slice(0,2),{...rows[3],wcid:1758}]).avoidLevel,30);
  assert.equal(check([...rows,{...rows[0],wcid:51,guid:22,x:156}]).avoidLevel,50);
  run.remaining=110;
  assert.equal(check(rows),goal);
});

test("a live camp of weaker creatures changes the heading before stamina is exhausted", () => {
  const hunt={...pose,kind:"hunt",x:96,distance:90}, away={...pose,kind:"scout",x:pose.x-48};
  const stamina={current:80,max:199};
  const c={now:100,memory:{seen:{}},stats:{level:26,vitals:{1:{current:130,max:138},3:stamina}},
    research:{creatureLevels:{42:15,43:20}},bot:{combat:{}},goal:hunt};
  const camp=Array.from({length:5},(_,i)=>({...pose,kind:"creature",wcid:43,x:44+i,guid:i+1}));
  const group=camp.slice(0,3);
  const pick=live=>saferHeading(c,pose,live,[hunt,away])[0].avoidLevel;
  assert.equal(pick(group),undefined);
  assert.equal(pick(camp),20);
  stamina.current=55;
  group[1].wcid=42;
  assert.equal(newThreat(c,pose,group),group[0]);
  assert.equal(pick(group),20);
  assert.equal(pick([group[0],group[1],{...group[1]}]),undefined);
  assert.equal(pick([group[0],group[1],{...group[2],z:pose.z+11}]),undefined);
  c.memory.seen.last={...group[2],at:c.now};
  assert.equal(pick(group.slice(0,2)),undefined);
  c.bot.combat.locked=1;
  assert.equal(newThreat(c,pose,group),undefined);
});

test("a distant vendor does not justify walking through a newly observed higher-level group", () => {
  const shop={...pose,kind:"shop",x:116,distance:110}, safe={...pose,kind:"scout",y:60};
  const c={now:100,memory:{seen:{}},stats:{level:28},research:{creatureLevels:{7978:50}},bot:{combat:{}},goal:shop};
  const creature={...pose,kind:"creature",wcid:7978,x:46};
  assert.equal(newThreat(c,pose,[creature]),creature);
  assert.equal(saferHeading(c,pose,[creature],[shop,safe])[0].avoidLevel,50);
  assert.equal(newThreat(c,pose,[{...creature,x:1}]),undefined);
  for (const change of [{quest:"task"},{distance:4},{dungeon:12},{avoidLevel:50}]) {
    c.goal={...shop,...change};
    assert.equal(newThreat(c,pose,[creature]),undefined);
  }
  c.goal=shop;
  c.bot.combat.locked=3;
  assert.equal(newThreat(c,pose,[creature]),undefined);
});

test("a moving scout can finish clearing a stronger pursuer without a new close pull", () => {
  const g={...pose,kind:"scout",start:0,y:60};
  const c={now:0,goal:g,bot:{combat:{},router:{state:"WALK"}},stats:{level:18},research:{creatureLevels:{233:30}}};
  const risk={...pose,y:2,kind:"creature",wcid:233};
  assert.equal(clearingDanger(c,pose,[]),false);
  assert.equal(clearingDanger(c,pose,[{...risk,y:38}]),false);
  assert.equal(clearingDanger(c,pose,[risk]),true);
  for(let i=1;i<=6;i++) {
    c.now+=1000;
    assert.equal(clearingDanger(c,{...pose,y:pose.y+6*i},[]),true);
  }
  c.now+=2100;
  assert.equal(clearingDanger(c,pose,[]),false);
  c.goal={...pose,kind:"scout",start:0,avoidLevel:30};
  c.bot.combat.locked=4;
  assert.equal(clearingDanger(c,pose,[]),false);
  c.bot.combat.locked=0;
  c.now=12500;
  assert.equal(clearingDanger(c,pose,[]),false);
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

test("mixed scans keep peers without volunteering to fight the nearest weak bystander",()=>{
  const {c,m}=rangeFixture();
  m.quests.earlyExit=true;
  c.stats.level=30;
  c.research={creatureLevels:{8:8,44:30}};
  c.bot={combat:{underAttack:()=>false}};
  const skip=(id=123,d=4,level=20)=>passLowerTarget(c,pose,id,d,level);
  assert.equal(skip(),true);
  assert.equal(skip(123,2.5),false);
  assert.equal(skip(123,4,24),false);
  assert.equal(skip(123,5,0),false);
  c.goal={kind:"hunt",guid:123};
  assert.equal(skip(),false);
  assert.equal(skip(124),true);
  c.bot.combat.underAttack=()=>true;
  assert.equal(skip(124),false);
  c.bot.combat.underAttack=()=>false;
  m.prospects.recent=[];
  assert.equal(skip(124),false);
  m.prospects.open={challenge:true,target:30};
  assert.equal(skip(124),true);
  m.assignment={};
  assert.equal(skip(124),false);
  m.assignment={subject:"Mukkir",progress:8,count:15,contact:33805,target:"Small Fledgling Mukkir"};
  c.research.contracts=[{subject:"Mukkir",value:{...m.assignment,minimum:10,quarry:[33804]}}];
  c.research.creatureLevels={223:8,33804:20};
  const pass=(wcid=223,d=10)=>passLowerTarget(c,pose,124,d,c.research.creatureLevels[wcid],wcid);
  assert.equal(pass(),true);
  assert.equal(pass(33804),false);
  assert.equal(pass(99),false);
  assert.equal(pass(223,2.5),false);
  c.bot.combat.underAttack=()=>true;
  assert.equal(pass(),false);
  c.bot.combat.underAttack=()=>false;
  m.assignment.contact++;
  assert.equal(pass(),false);
  m.assignment.contact--;
  m.assignment.progress=15;
  assert.equal(pass(),false);
});

test("the last verified quota advances toward the collector when a bystander prevents recall",()=>{
  const {c,m,study,options,target}=rangeFixture();
  c.stats.level=28;
  m.quests.earlyExit=true;
  m.assignment={subject:"Mukkir",progress:15,count:15,contact:33805,target:"Small Fledgling Mukkir",last:c.now};
  const value={...m.assignment,minimum:10,quarry:[33804],locations:[target]};
  c.research={contracts:[{subject:"Mukkir",value}],creatureLevels:{223:8,44:50}};
  c.bot={combat:{underAttack:()=>false}};
  const mob={...pose,wcid:223,kind:"creature",x:18};
  const first=()=>study.steer(options,pose,[mob])[0];
  assert.equal(first(),options[2]);
  assert.equal(passLowerTarget(c,pose,42,12,8,223),true);
  assert.equal(study.active,false);
  mob.wcid=44;
  assert.equal(first(),options[0]);
  mob.wcid=223;
  c.bot.combat.underAttack=()=>true;
  assert.equal(first(),options[0]);
  c.bot.combat.underAttack=()=>false;
  value.locations=[pose];
  assert.equal(first(),options[0]);
  value.locations=[target];
  m.assignment.progress=14;
  assert.equal(first(),options[0]);
});

test("a bridge hunt that pays six times without peers yields to the next field review",()=>{
  for(const mode of ["dry","seen","paid","early","combat"]) {
    const {c,m,study,s,target,options,events}=rangeFixture();
    c.stats.level=25;
    c.research={creatureLevels:{8:8,44:20,66:25},regional:[]};
    c.bot={combat:{locked:0,underAttack:()=>false}};
    c.pack=()=>({kits:1,kitUses:8});
    assert.ok(study.steer(options,pose)[0].journey);
    m.elapsed+=100000;
    study.observe(target,[]);
    s.open.target=18;
    c.research.creatureLevels[44]=18;
    for(let i=0;i<6;i++) evidence(s,"combat-yield",{at:m.elapsed+2000*i,pose:target,gain:1200,
      wcid:i===4 && mode==="paid" ? 66:44});
    m.elapsed+=mode==="early"?85000:91000;
    if(mode==="combat") c.bot.combat.locked=123;
    study.observe(target,mode==="seen" ? [{...target,kind:"creature",guid:123,wcid:66}]:[]);
    if(mode==="dry") {
      assert.equal(events.at(-1).reason,"below-level");
      assert.equal(events.at(-1).better,false);
    } else assert.ok(s.open,mode);
  }
});

test("an active journey bends around a live lower group without reversing or avoiding its peers", () => {
  for(const level of [8,15,20,undefined]) {
    const {c,study,events}=rangeFixture();
    c.stats.level=25;
    c.research={creatureLevels:{8:8,44:20,99:level},regional:[]};
    c.pack=()=>({kits:1,kitUses:6});
    const walk={...pose,kind:"scout",distance:48};
    const direct={...walk,x:pose.x+48},around={...walk,x:pose.x+34,y:pose.y+34};
    const reverse={...walk,x:pose.x-48};
    const threat={...pose,x:pose.x+25,kind:"creature",wcid:99,guid:21};
    const first=study.steer([direct,around,reverse],pose,[threat])[0];
    assert.ok(first.journey);
    assert.equal(first.y,level===8?around.y:direct.y);
    assert.equal(events.some(e=>e.type==="journey-detour"),level===8);
    assert.equal(study.steer([direct,reverse],pose,[threat])[0].x,direct.x);
  }
});

test("a journey prefers the unsearched side of a fork without walking away from the destination",()=>{
  const {c,m,study}=rangeFixture();
  c.stats.level=25;
  c.research={creatureLevels:{8:8,44:20},regional:[]};
  c.pack=()=>({kits:1,kitUses:6});
  const step={...pose,kind:"scout",distance:48,x:pose.x+44};
  const north={...step,y:pose.y+19}, south={...step,y:pose.y-19}, back={...step,x:pose.x-48};
  const track=g=>({at:m.elapsed-70000,xy:[worldX(g.objCellId,g.x),worldY(g.objCellId,g.y)]});
  for(const [old,fresh] of [[north,south],[south,north]]) {
    m.roaming={recent:[track(old)]};
    assert.equal(study.steer([old,back,fresh],pose)[0].y,fresh.y);
    assert.equal(study.steer([old,back],pose)[0].x,old.x);
  }
});

test("a setback on a peer journey justifies a small detour around the previous approach",()=>{
  for (const mode of ["loop","progress","brief","trial","contract","only","stale","loss"]) {
    const {c,m,study,s}=rangeFixture();
    c.stats.level=25;
    c.research={creatureLevels:{8:8,44:20},regional:[]};
    c.pack=()=>({kits:1,kitUses:6});
    const step={...pose,kind:"scout",distance:48};
    const direct={...step,x:pose.x+48}, around={...step,x:pose.x+34,y:pose.y+34}, back={...step,x:pose.x-48};
    const track=dx=>({at:m.elapsed-(mode==="stale"?605000:40000),xy:[worldX(pose.objCellId,pose.x)+dx,worldY(pose.objCellId,pose.y)]});
    m.roaming={recent:[track(24),track(48)]};
    assert.equal(study.steer([direct,around],pose)[0].x,direct.x);
    if (mode!=="progress") s.open.best-=36;
    if (mode==="trial") s.open.trial=true;
    if (mode==="contract") s.open.contract=true;
    if (mode==="loss") evidence(s,"death",{at:m.elapsed-40000,pose:{...pose,x:pose.x+48,y:pose.y+80}});
    m.elapsed+=mode==="brief"?12000:18000;
    const pick=study.steer(mode==="only"?[direct,back]:[direct,around,back],pose)[0];
    assert.equal(pick.x,mode==="loop"?around.x:direct.x,mode);
    assert.equal(pick.journey,s.open.key);
  }
});

test("a promising distant field can be approached around a recent personal loss", () => {
  for (const age of [600000,1800000]) {
    const {c,m,study,s}=rangeFixture();
    c.stats.level=25;
    c.research={creatureLevels:{8:8,44:20},regional:[]};
    c.pack=()=>({kits:1,kitUses:6});
    evidence(s,"death",{at:m.elapsed-age,pose:{...pose,x:pose.x+130}});
    const walk={...pose,kind:"scout",distance:48};
    const direct={...walk,x:pose.x+48},around={...walk,x:pose.x+34,y:pose.y+34};
    const first=study.steer([direct,around],pose)[0];
    assert.ok(first.journey);
    assert.equal(first.y,age<1800000?around.y:direct.y);
  }
});

test("a long empty walk reopens peer selection despite spell XP and an older good sample",()=>{
  for (const reason of ["dry","recent","rest","burden","danger","live","cooldown","unknown"]) {
    const {c,m,s,target,options,study,events}=rangeFixture();
    c.stats.level=25;
    c.health={deficit:0,pressure:0};
    c.pack=()=>({kits:11,kitUses:208,burdenPercent:reason==="burden"?101:97});
    c.research={creatureLevels:{8:25,44:20,52:55},regional:[]};
    if (reason==="danger") c.research.regional=[{...target,level:55,wcid:52}];
    if (reason==="unknown") delete c.research.creatureLevels[44];
    m.elapsed+=300000;
    m.metrics.lastXpMs=m.elapsed;
    evidence(s,"xp",{at:m.elapsed,gain:2});
    if (reason==="recent") evidence(s,"combat-yield",{wcid:8,gain:5200,pose,at:m.elapsed-500});
    m.roaming={recent:Array.from({length:43},(_,i)=>({at:m.elapsed-(42-i)*5000,
      xy:[reason==="rest"?8:14*i,50]}))};
    s.after=m.elapsed+600000;
    if (reason==="cooldown") s.challengeAfter=m.elapsed+90000;
    const live=reason==="live"?[{...pose,wcid:8,kind:"creature"}]:[];
    const next=study.steer(options.slice(1),pose,live)[0];
    assert.equal(!!next.journey,reason==="dry",reason);
    if (reason==="dry") {
      const review=events.find(r=>r.type==="encounter-review");
      assert.equal(review.low,false);
      assert.equal(review.quiet,true);
      assert.equal(review.target,20);
    }
  }
});

test("a recovered body with vitae can seek a familiar lower group after a strong pre-death hunt",()=>{
  for (const mode of ["clear","placed","worse","recent","sparse","too far","unknown","injured","low","loss","threat","under attack"]) {
    const {c,m,s,target,options,study,events}=rangeFixture();
    c.stats.level=25;
    c.health={deficit:7,pressure:.8,expected:52,vitae:{multiplier:mode==="worse"?.94:Math.fround(.95)}};
    c.pack=()=>({kitUses:120,burdenPercent:92});
    c.routeStock=()=>({active:4,elixirs:mode==="low"?2:6,quest:"free"});
    c.bot={combat:{locked:0,underAttack:()=>mode==="under attack"}};
    c.research={creatureLevels:{8:25,44:20,52:55,1:4},regional:[]};
    m.yields={44:{n:mode==="sparse"?5:6,sum:18000}};
    s.after=c.now+300000; // the last hunt ended in withdrawal
    s.losses=[{at:c.now-150000,here:mode==="loss"?[worldX(target.objCellId,target.x),worldY(target.objCellId,target.y)]:[0,0]}];
    if (mode==="injured") m.injury={at:c.now-3000};
    if (mode==="threat") c.research.regional.push({...target,wcid:52,level:55});
    if (mode==="too far" || mode==="placed")
      for(const p of Object.values(s.places)) for(const q of p.prey[44]||[]) q[1]+=500;
    if (mode==="placed") c.research.regional=[{...target,x:target.x+500,wcid:44,level:20,via:"placed"}];
    // Older receipts show peers. The new life has one recent kill.
    for(const p of s.recent.filter(p=>p.wcid===8)) p.at-=180000;
    evidence(s,"combat-yield",{at:c.now-2000,wcid:mode==="recent"?8:mode==="unknown"?77:1,gain:800,pose});
    const step=study.steer(options.slice(1),pose,[])[0];
    assert.equal(!!step.journey,mode==="clear" || mode==="placed",mode);
    if (step.journey) {
      assert.equal(s.open.recovering,true);
      assert.equal(s.open.target,20);
      assert.equal(events.find(e=>e.type==="encounter-review").recovery,true);
    }
  }
});

test("a below-band lead on an empty walk needs both personal wins and a nearby peer group",()=>{
  const {c,m,s,target}=rangeFixture();
  c.stats.level=26;
  c.health={deficit:0,pressure:0};
  c.pack=()=>({kits:11,kitUses:208,burdenPercent:97});
  c.research={creatureLevels:{8:8,44:20,52:30},regional:[],fieldResults:[]};
  m.yields={44:{n:6,sum:18000}};
  const pick=()=>challengePlan(c,pose,{level:26,quiet:true,typical:5200});
  assert.equal(pick(),undefined);
  c.research.fieldResults.push({...target,wcid:52,samples:3},{...target,x:target.x+2,wcid:52,samples:2});
  assert.equal(pick().target,20);
  m.yields[44].n=2;
  assert.equal(pick(),undefined);
});

test("a long walk can wait for a safe repeated dungeon, but the next hunt still needs live clearance",()=>{
  for(const change of ["soon","sampled","slow","ordinary","short","danger","cold","supplies","old","held","vitae","stale"]) {
    const {c,m,s,study,target,options,events}=rangeFixture();
    c.stats.level=25;
    c.research={creatureLevels:{8:8,44:20},regional:[]};
    c.bot={combat:{underAttack:()=>false}};
    c.pack=()=>({kits:1,kitUses:change==="supplies"?4:12,burdenPercent:93});
    if(change==="vitae")c.health={vitae:{multiplier:.97}};
    const here={...pose,objCellId:pose.objCellId-(change==="short"?0:4)*0x1000000};
    const local=options.map(p=>({...p,objCellId:here.objCellId}));
    const at=c.now-1000,until=c.now+(["slow","ordinary","sampled"].includes(change)?275000:210000);
    const site={encounters:{known:25,near:25},until,closeCall:change==="danger"};
    m.dungeons={fieldSince:at,after:until,sites:{658:site},networkAfter:until+(change==="held"?1000:0)};
    if(change==="slow" || change==="sampled")s.pace={at:change==="slow"?at:at-1800000,msPerMetre:260};
    c.routes={trips:{},edges:{},loops:[],at:change==="stale"?at-30000:at,hunts:{658:{
      safe:true,end:change==="old"?at-30000:at,attempts:change==="cold"?1:8,
      near:55,ms:2813693,xp:277138}}};
    const result=study.steer(local,here);
    const hold=["soon","slow"].includes(change);
    assert.equal(study.active,!hold,change);
    if (hold) {
      assert.equal(result,local);
      const event=events.find(e=>e.type==="journey-deferred");
      assert.equal(event.lb,658);
      assert.ok(event.walkMs>event.waitMs);
      assert.equal(m.dungeons.open,undefined);
      m.elapsed=until;
      study.steer(local,here);
      assert.equal(study.active,true);
    }
  }
});

test("a good income on low tiers motivates a new area, with no credit for merely reaching it", () => {
  const {c,m,study,s,target,options,events} = rangeFixture();
  c.stats.level=25;
  c.research = {creatureLevels:{8:8,44:20,55:60},regional:[]};
  c.pack=()=>({kits:1,kitUses:6});
  const review = encounterReview(c);
  assert.equal(review.low,true);
  assert.equal(review.mean,8);
  assert.equal(review.near,0);
  assert.equal(challengePlan(c,pose,review).target,20);
  c.research.regional=[{...target,level:60,wcid:55}];
  assert.equal(challengePlan(c,pose,review),undefined);
  c.research.regional=[];
  s.after = m.elapsed+100000;
  const [leg] = study.steer(options,pose);
  assert.ok(leg.journey);
  assert.equal(events.at(-1).target,20);
  m.elapsed+=100000;
  study.observe(target);
  const live = {...target,guid:1,kind:"hunt",wcid:44,level:20,distance:50};
  assert.equal(study.steer([...options,live],target)[0],live);
  m.elapsed+=91000;
  study.observe(target);
  assert.equal(events.at(-1).reason,"no-match");
  assert.equal(events.at(-1).matched,0);
  for (let i=0;i<12;i++)
    evidence(s,"combat-yield",{gain:1200,at:m.elapsed,pose:target,wcid:44});
  assert.equal(encounterReview(c).low,false);
});

test("a lock between goals can finish a peer encounter at the sample boundary without inventing a receipt",()=>{
  for (const change of ["paid","expired","lost","lower","other","far","low-health","floor","pending"]) {
    const {c,m,s,target,options,events,study}=rangeFixture();
    c.stats.level=21;
    c.research={creatureLevels:{8:8,44:20},regional:[]};
    c.pack=()=>({kits:1,kitUses:6});
    c.bot={combat:{locked:0}};
    assert.ok(study.steer(options,pose)[0].journey);
    m.elapsed+=90000;
    study.observe(target);
    const p={...target,guid:3,kind:"creature",wcid:44,x:target.x+3};
    if (change==="lower") p.wcid=8;
    if (change==="far") p.x+=25;
    if (change==="floor") p.z+=4;
    if (change==="low-health") c.stats.vitals[1].current=30;
    if (change==="pending") m.pending={kind:"talk"};
    c.bot.combat.locked=change==="other"?4:3;
    m.elapsed+=90000;
    study.observe(target,[p]);
    if (["paid","expired","lost"].includes(change)) {
      assert.ok(study.active);
      assert.equal(s.open.near,0);
      assert.equal(events.at(-1).type,"journey-contact");
      m.elapsed+=change==="expired"?35000:10000;
      if (change==="paid") evidence(s,"combat-yield",{at:m.elapsed,gain:3640,wcid:44,pose:target});
      if (change!=="expired") c.bot.combat.locked=0;
      study.observe(target,[p]);
      if (change==="paid") {
        assert.ok(study.active);
        assert.equal(s.open.near,1);
        continue;
      }
    }
    assert.equal(events.at(-1).reason,"no-match",change);
    assert.equal(events.at(-1).near,0,change);
  }
});

test("a loot tick between locks on the same attacker cannot make a peer search look empty",()=>{
  for (const mode of ["gap","quiet","expired","absent","name","identity","species","far","floor","pending","other","deadline"]) {
    const {c,m,s,target,options,events,study}=rangeFixture();
    c.stats.level=21;
    c.research={creatureLevels:{8:8,44:20,45:20},regional:[]};
    c.pack=()=>({kits:1,kitUses:6});
    c.bot={combat:{locked:0,underAttack:()=>mode!=="quiet"}};
    assert.ok(study.steer(options,pose)[0].journey);
    m.elapsed+=90000;
    study.observe(target);
    m.elapsed+=mode==="deadline"?125000:90000;
    c.opponent={guid:4,name:"Hunter",wcid:44,at:c.now-(mode==="expired"?2001:1400)};
    const p={...target,kind:"creature",guid:mode==="identity"?5:4,wcid:mode==="species"?45:44,
      name:mode==="name"?"Other":"Hunter",x:target.x+(mode==="far"?13:3),z:target.z+(mode==="floor"?4:0)};
    if (mode==="pending") m.pending={kind:"talk"};
    if (mode==="other") c.bot.combat.locked=5;
    study.observe(target,mode==="absent"?[]:[p]);
    assert.equal(study.active,mode==="gap",mode);
    if (mode==="gap") {
      assert.equal(s.open.near,0);
      assert.equal(events.at(-1).type,"journey-contact");
      m.elapsed+=9000;
      evidence(s,"combat-yield",{at:m.elapsed,gain:5000,wcid:44,pose:target});
      study.observe(target,[]);
      assert.equal(s.open.near,1);
    } else assert.equal(events.at(-1).reason,"no-match",mode);
  }
});

test("a dry return closes that field without delaying the next peer hunt",()=>{
  const {c,m,s,target,options,events,study}=rangeFixture();
  c.stats.level=21;
  c.research={creatureLevels:{8:8,44:20},regional:[]};
  c.pack=()=>({kits:1,kitUses:6});
  c.bot={combat:{locked:0}};
  assert.ok(study.steer(options,pose)[0].journey);
  m.elapsed+=100000;
  study.observe(target);
  const reward=()=>{
    evidence(s,"combat-yield",{at:m.elapsed,gain:3000,pose:target,wcid:44});
    m.lastXp+=3000;
  };
  for(let i=0;i<3;i++){m.elapsed+=5000;reward();}
  c.goal={kind:"scout"};
  c.fieldContext=()=>({underAttack:false,within12:0,peers:0,unknown:0,above120:0});
  m.roaming={recent:[{at:m.elapsed,xy:s.open.center}]};
  m.elapsed+=91000;
  assert.equal(productiveGroup(c,target).paid,3);
  study.observe(target,[]);
  assert.equal(events.at(-1).reason,"depleted");
  assert.equal(s.challengeAfter,m.elapsed);
  assert.equal(s.cooldowns[0].until,m.elapsed+900000);
  assert.equal(productiveGroup(c,target),undefined);
  m.elapsed+=1000;
  reward();
  assert.equal(productiveGroup(c,target).paid,4);
});

test("a paid site releases a quiet scout on a dry second pass and keeps fresh fights",()=>{
  for (const mode of ["loop","lower","fresh","near","contact","moving","unknown","unseen",
      "first","brief","old","attack","busy","pending","hunt","quest","recovery"]) {
    const {c,m,s,target,options,events,study}=rangeFixture();
    c.stats.level=21;
    c.research={creatureLevels:{8:8,44:20},regional:[]};
    c.pack=()=>({kits:1,kitUses:6});
    c.bot={combat:{locked:0}};
    assert.ok(study.steer(options,pose)[0].journey);
    m.elapsed+=100000;
    study.observe(target);
    const arrived=m.elapsed;
    evidence(s,"combat-yield",{at:arrived,gain:3000,pose:target,wcid:44});
    m.lastXp+=3000;
    m.elapsed+=100000;
    if (["fresh","lower"].includes(mode)) evidence(s,"combat-yield",{
      at:m.elapsed-89999,gain:500,pose:target,wcid:mode==="lower"?8:44});
    c.goal={kind:mode==="hunt"?"hunt":"scout"};
    c.bot.combat.locked=mode==="busy"?2:0;
    if (mode==="pending") m.pending={kind:"talk"};
    if (mode==="quest") s.open.contract=true;
    if (mode==="recovery") s.open.recovering=true;
    const [x,y]=s.open.center;
    m.roaming={recent:[{at:mode==="brief"?m.elapsed-29999:mode==="old"?arrived-1:arrived,
      xy:[x+(mode==="moving"?25:24),y]}]};
    if (mode==="first") m.roaming.recent=[];
    if (mode!=="unseen") c.fieldContext=()=>({underAttack:mode==="attack",within12:+(mode==="contact"),
      peers:0,unknown:+(mode==="unknown"),above120:0});
    study.observe(target,mode==="near"?[{...target,x:target.x+82,kind:"creature",wcid:44}]:[]);
    const stop=["loop","lower"].includes(mode);
    assert.equal(study.active,!stop,mode);
    if (stop) {
      const result=events.at(-1);
      assert.equal(result.reason,"depleted");
      assert.equal(result.near,1);
      assert.equal(result.duration,200000);
      assert.equal(result.fieldXp,3000);
      assert.ok(s.cooldowns[0].until>m.elapsed);
      assert.equal(s.challengeAfter,m.elapsed);
    }
  }
});

test("a live peer survives a replan mid-approach only during a bounded productive walk", () => {
  const {c,m}=rangeFixture();
  c.stats.level=29;
  c.research={creatureLevels:{233:30}};
  c.pack=()=>({kitUses:3});
  c.bot={combat:{locked:0}};
  m.quests.earlyExit=true;
  const p={...pose,guid:10,wcid:233,kind:"creature",x:pose.x+54};
  const g=c.goal={...p,kind:"hunt",distance:60,start:c.now-1600};
  const check=()=>pursuingPeer(c,pose,[p]);
  assert.equal(check(),true);
  for (const [obj,key,value] of [[c.bot.combat,"locked",11],[g,"guid",0],[p,"wcid",232],
     [m,"withdrawing",true],[g,"distance",55],[g,"start",c.now-35000],
     [c.stats.vitals[1],"current",35],[c.research.creatureLevels,"233",15]]) {
    const old=obj[key];
    obj[key]=value;
    assert.equal(check(),false,key);
    obj[key]=old;
  }
  assert.equal(pursuingPeer(c,pose,[]),false);
});

test("a quiet mixed pull favours the exact planned peer, preserving contact and unknown threats", () => {
  const {c,m}=rangeFixture();
  c.stats.level=31;
  c.research={creatureLevels:{233:30,1632:15}};
  c.pack=()=>({kitUses:3});
  c.bot={combat:{locked:0,underAttack:()=>false}};
  c.facts=new Map([[1632,{name:"Weaker",level:15}]]);
  const p={...pose,guid:0x80001234,wcid:233,name:"Tumerok Warrior",level:30,kind:"creature",x:pose.x+11.8};
  const g=c.goal={...p,kind:"hunt",distance:13.58,start:c.now-500};
  const weak={...pose,guid:11,wcid:1632,name:"Weaker",kind:"creature",x:pose.x+10.8};
  const check=(more=[])=>preferredPeer(c,pose,[weak,p,...more],12);
  assert.equal(check(),p.guid);
  assert.equal(preferredPeer(c,pose,[weak,p],11),undefined);
  assert.equal(check([{...weak,guid:10,wcid:333}]),undefined);
  assert.equal(check([{...weak,guid:10},{...weak,guid:12}]),undefined);
  for (const [obj,key,value] of [[c.bot.combat,"locked",11],[c.bot.combat,"underAttack",()=>true],
      [g,"guid",15],[p,"name","Stranger"],[g,"quest","task"],[m,"danger",{until:c.now+10}],
      [m,"withdrawing",true],[c.stats.vitals[3],"current",11],[weak,"name","Other"],
      [weak,"x",pose.x+2.5],[weak,"z",pose.z+4],[c.research.creatureLevels,"1632",28],
      [c,"pack",()=>({kitUses:1})],[c,"health",{vitae:{multiplier:.95}}]]) {
    const old=obj[key];
    obj[key]=value;
    assert.equal(check(),undefined,key);
    obj[key]=old;
  }
  assert.equal(check(),p.guid);
});

test("a moving creature leaves only one first sighting, even across multiple tiles", () => {
  const {c,m,target}=rangeFixture();
  c.stats.level=26;
  c.research={creatureLevels:{8:8,50:20,51:50}};
  c.pack=()=>({kits:1,kitUses:5});
  c.facts=new Map([[50,{level:20,kind:"creature",name:"Ogre"}]]);
  const review=encounterReview(c);
  const pick=()=>challengePlan(c,pose,review);
  const p={...target,guid:11,wcid:50,kind:"creature",name:"Ogre"};
  for(let i=0;i<7;i++) {
    m.elapsed+=1200;
    const current={...p,x:p.x+24*i};
    m.seen[i]={...current,at:c.now};
    observeGrounds(c,[current]);
  }
  observeGrounds(c,[{...p,guid:12,name:"Other"}]);
  assert.equal(c.fieldSightings.size,1);
  assert.equal(c.fieldSightings.get(11).x,p.x);
  assert.equal(pick(),undefined);
  observeGrounds(c,[{...p,guid:12}]);
  assert.equal(pick().samples,2);
  assert.equal(pick().source,"local");
  m.seen.hazard={...p,wcid:51,at:c.now};
  assert.equal(pick(),undefined);
  m.elapsed+=600001;
  assert.equal(pick(),undefined);
});

test("a scout distinguishes initial and later contacts without journaling actor IDs or old positions",()=>{
  const {c,memory:m}=fixture();
  c.stats={level:17};
  c.research.creatureLevels={11:20,236:15,6:8};
  const a={...pose,kind:"creature",guid:718,wcid:11,x:48};
  const b={...a,guid:719,wcid:236,x:61};
  const weak={...a,guid:720,wcid:6,x:56};
  const high={...a,guid:721,z:pose.z+5};
  const far={...a,guid:722,x:88};
  const vendor={...a,guid:723,kind:"vendor"};
  const inside={...a,guid:724,objCellId:0xabcd0100};
  assert.equal(scoutContacts(c,pose,[a]),undefined);
  c.goal={kind:"scout",start:c.now};
  const watch=scoutContacts(c,pose,[a,a,weak,far,high,inside,vendor]);
  m.elapsed+=4100;
  const live=[a,b,b,far,high,inside,vendor];
  watch.scan({...pose,x:28},live);
  m.elapsed+=2900;
  a.x=47;
  watch.scan({...pose,x:43},live);
  assert.deepEqual(watch.lock(a,live),{firstMs:0,noticeMs:7000,firstMetres:42,atStart:2,nearby:2,peers:2});
  assert.deepEqual(watch.lock(b,live),{firstMs:4100,noticeMs:2900,firstMetres:33,atStart:undefined,nearby:2,peers:2});
  assert.equal(watch.lock({...b,wcid:11},live),undefined);
  c.goal={kind:"scout",start:c.now};
  assert.equal(watch.lock(a,live),undefined);
  assert.equal(scoutContacts(c,pose,[b]).lock(b,[b]).noticeMs,0);
  assert.equal(c.fieldSightings,undefined);
});

test("a field plan waits for the regional map and distinguishes duplicate rows from two placed peers",()=>{
  const {c,target,study,options,events}=rangeFixture();
  c.stats.level=25;
  const a={...target,wcid:51,level:20,via:"placed"};
  c.research={creatureLevels:{8:8,51:20},regional:[a,a],fieldResults:[{...a,samples:2}]};
  c.health={pressure:.1,deficit:0};
  c.pack=()=>({kits:1,kitUses:6});
  const pick=()=>challengePlan(c,pose,encounterReview(c));
  assert.equal(pick().corroborated,undefined);
  c.research.regional[1]={...a,x:a.x+24};
  assert.equal(pick().corroborated,true);
  c.needsGrounds=()=>true;
  study.steer(options,pose);
  assert.ok(!events.some(e=>e.type==="journey"));
  c.needsGrounds=()=>false;
  study.steer(options,pose);
  assert.equal(events.find(e=>e.type==="journey").corroborated,true);
});

test("a peer-rich neighbourhood beats a closer outlier, with separate evidence from real encounters", () => {
  const {c,m,s,target}=rangeFixture();
  c.stats.level=19;
  const a={...target,wcid:51,level:20}, b={...a,objCellId:a.objCellId+0x2000000};
  const extra=Array.from({length:8},(_,i)=>({ ...a,wcid:60+i }));
  c.research={creatureLevels:{8:8,51:20},regional:[a,a,b,b],grounds:[]};
  c.health={pressure:.1,deficit:0};
  c.pack=()=>({kits:1,kitUses:6});
  const pick=()=>challengePlan(c,pose,encounterReview(c));
  const close=pick();
  assert.equal(close.mix.total,0);
  for (const p of extra) c.research.creatureLevels[p.wcid]=8;
  c.research.grounds=extra;
  assert.ok(pick().metres>close.metres);
  c.research.grounds=extra.map(p=>({...p,wcid:60}));
  assert.equal(pick().metres,close.metres);
  assert.equal(pick().mix.total,1);
  for (let i=0;i<3;i++) evidence(s,"combat-yield",{wcid:8,pose:a,at:m.elapsed,gain:1000});
  assert.ok(pick().metres>close.metres);
  for (let i=0;i<6;i++) evidence(s,"combat-yield",{wcid:51,pose:a,at:m.elapsed,gain:3640});
  assert.equal(pick().metres,close.metres);
  assert.equal(pick().mix.matches,18);
});

test("a placement in the same square cannot move a proven group out of its arrival circle",()=>{
  const {c,m,target,s}=rangeFixture();
  c.stats.level=25;
  const placement={...target,wcid:44,level:20,via:"placed",x:120};
  c.research={creatureLevels:{8:8,44:20},regional:[placement]};
  c.health={pressure:.1,deficit:0};
  c.pack=()=>({kits:2,kitUses:6});
  const pick=()=>challengePlan(c,pose,{low:true,level:25,mean:8,typical:1000});
  const result=pick();
  assert.deepEqual(result.localWins,{peers:6,total:6});
  assert.equal(result.center[0],worldX(target.objCellId,target.x));
  assert.equal(result.source,"personal");
  s.cooldowns.push({center:result.center,until:m.elapsed+5000});
  assert.equal(pick(),undefined);
  m.elapsed+=5001;
  c.stats.level=26;
  assert.equal(challengePlan(c,pose,{low:true,level:26,mean:8,typical:1000}).localWins,undefined);
});

test("arrival evidence counts actual positions across tiles, excluding stale wins and duplicate reports",()=>{
  const {c,m,target,s}=rangeFixture();
  m.elapsed=23000000;
  c.stats.level=25;
  const lead={...target,wcid:44,level:20,via:"placed"};
  c.research={creatureLevels:{8:8,44:20,45:21,46:20},regional:[lead,lead],
    fieldResults:[{...lead,samples:60}]};
  c.health={pressure:.1,deficit:0};
  c.pack=()=>({kits:2,kitUses:6});
  const pick=()=>challengePlan(c,pose,{low:true,level:25,mean:8,typical:1000});
  const record=(wcid,x,at=m.elapsed)=>evidence(s,"combat-yield",{wcid,pose:{...target,x},at,gain:1000});
  const x=target.x;
  record(44,x,m.elapsed-21600001);
  record(44,x);
  record(46,x+73);
  record(45,x-15);
  assert.equal(pick().localWins,undefined);
  record(44,x+72);
  assert.deepEqual(pick().localWins,{peers:3,total:3});
  for(let i=0;i<4;i++) record(8,x-3);
  // The personal centre 36 m east still contains all four peers.
  assert.deepEqual(pick().localWins,{peers:4,total:8});
  record(8,x-3);
  assert.equal(pick().localWins,undefined);
  c.research.fieldResults=Array.from({length:4},()=>({...lead,wcid:8,samples:3}));
  assert.equal(pick().sparse,true);
});

test("weak kills cannot refresh, relocate or multiply old peer awards in the same square",()=>{
  const {c,m,target,s}=rangeFixture();
  c.stats.level=25;
  c.research={creatureLevels:{8:8,44:20},grounds:[],regional:[]};
  c.health={pressure:.1,deficit:0};
  c.pack=()=>({kits:1,kitUses:6});
  const pick=()=>challengePlan(c,pose,{low:true,level:25,mean:8,typical:1000});
  assert.equal(pick().personal,6);
  m.elapsed=22000000;
  const record=(wcid,x,at=m.elapsed)=>evidence(s,"combat-yield",{wcid,pose:{...target,x},at,gain:2000});
  record(8,128);
  assert.equal(pick(),undefined);
  record(44,8,m.elapsed-21600001);
  record(44,16);
  assert.equal(pick(),undefined);
  record(44,24);
  const plan=pick();
  assert.equal(plan.personal,2);
  assert.equal(plan.outcomes.peers,2);
  assert.deepEqual(plan.center,[worldX(target.objCellId,20),worldY(target.objCellId,target.y)]);
  for(let x=10;x<40;x++) record(44,x);
  assert.equal(pick().personal,6);
  assert.equal(pick().outcomes.peers,4);
});

test("older campaigns rebuild timestamped votes without rewriting a completed hunt",()=>{
  const {s,target,m}=rangeFixture();
  const group=Object.values(s.places).find(p=>p.prey[44]);
  group.prey={44:70,33:4};
  delete s.timedPrey;
  const before=structuredClone(s);
  restorePrey(s,[{type:"combat-yield",data:JSON.stringify({wcid:44,at:m.elapsed,pose:target,gain:3000})}]);
  assert.deepEqual(group.prey,{44:[[m.elapsed,worldX(target.objCellId,target.x),worldY(target.objCellId,target.y)]]});
  assert.equal(s.timedPrey,true);
  for(const [key,p] of Object.entries(before.places)) p.prey=s.places[key].prey;
  assert.deepEqual(s,{...before,timedPrey:true});
});

test("repeated outdoor awards can suggest a peer area without transferring personal ability",()=>{
  const {c,m,target}=rangeFixture();
  c.stats.level=19;
  const a={...target,wcid:51,level:19,samples:3};
  c.research={creatureLevels:{8:8,51:19},grounds:[],regional:[],fieldResults:[a]};
  c.health={pressure:.1,deficit:0};
  c.pack=()=>({kits:1,kitUses:6});
  const pick=()=>challengePlan(c,pose,encounterReview(c));
  assert.equal(pick().source,"awards");
  assert.equal(pick().mean,0);
  assert.equal(pick().known,undefined);
  assert.equal(pick().outcomes.peers,3);
  assert.equal(pick().target,19);
  a.samples=2;
  assert.equal(pick(),undefined);
  a.samples=500;
  assert.equal(pick().outcomes.total,3);
  c.research.creatureLevels[51]=20;
  assert.equal(pick(),undefined);
  c.research.creatureLevels[51]=19;
  c.health.vitae={multiplier:.96};
  assert.equal(pick(),undefined);
  delete c.health.vitae;
  m.prospects.losses.push({at:m.elapsed,here:pick().center});
  assert.equal(pick(),undefined);
});

test("an empty search across a tile boundary discourages another long walk until new evidence arrives",()=>{
  for (const mode of ["empty","personal","fresh","local","pair","duplicate","short","outside","expired","inner"]) {
    const {c,m,s,target}=rangeFixture();
    c.stats.level=35;
    c.pack=()=>({kits:2,kitUses:26});
    c.health={pressure:.1,deficit:0};
    const a={...target,objCellId:target.objCellId+(mode==="short"?0:0x6000000),wcid:233,samples:3,level:30};
    c.research={creatureLevels:{8:8,233:30},grounds:[a],regional:[]};
    m.yields={233:{n:4,sum:20800}};
    const pick=()=>challengePlan(c,pose,{low:true,level:35,mean:8,typical:1000});
    const [x,y]=pick().center;
    s.cooldowns.push({radius:100,center:[x+(mode==="outside"?144:mode==="inner"?80:96),y+(mode==="outside"?0:48)],
      until:c.now+(mode==="expired"?0:6200000)});
    if (mode==="personal" || mode==="fresh") {
      for(let i=0;i<3;i++) evidence(s,"combat-yield",{pose:a,wcid:233,at:c.now-(mode==="fresh"?1000:2000000)-i*1000,gain:5000});
    }
    if (mode==="local" || mode==="inner") c.fieldSightings=new Map([[12,{...a,at:c.now}]]);
    if (mode==="pair" || mode==="duplicate") c.research.regional=[0,mode==="pair"?12:0].map(dx=>({...a,x:a.x+dx,via:"placed"}));
    assert.equal(!!pick(),["fresh","local","pair","short","outside","expired"].includes(mode),mode);
  }
});

test("one distant sighting in a weak field can be rehabilitated by local XP or a second report",()=>{
  const {c,m,target}=rangeFixture();
  c.stats.level=30;
  c.pack=()=>({kits:2,kitUses:26});
  c.health={pressure:.1,deficit:0};
  const a={...target,objCellId:target.objCellId+0x3000000,wcid:233,samples:1};
  const grounds=[a],fieldResults=[],creatureLevels={8:8,233:30};
  for (let i=0;i<7;i++) {
    creatureLevels[100+i]=8;
    grounds.push({...a,wcid:100+i});
    fieldResults.push({...a,wcid:100+i});
  }
  c.research={creatureLevels,grounds,fieldResults};
  m.yields={233:{n:4,sum:20800}};
  const pick=()=>challengePlan(c,pose,encounterReview(c));
  assert.equal(pick(),undefined);
  a.samples=2;
  assert.equal(pick().target,30);
  a.samples=1;
  fieldResults.push({...a,samples:2});
  assert.equal(pick().outcomes.peers,2);
  assert.equal(pick().source,"sighting");
});

test("a kilometre walk below the band needs personal peer evidence in that field",()=>{
  for (const mode of ["first","repeat","near","boundary","peer","map","shared","paid","old","cluster","vitae"]) {
    const {c,m,s}=rangeFixture();
    c.stats.level=28;
    c.pack=()=>({kits:2,kitUses:20});
    c.health={pressure:.1,deficit:0};
    if (mode==="vitae") c.health.vitae={multiplier:.97};
    const a={...pose,objCellId:pose.objCellId+5*0x1000000,
      x:pose.x+(mode==="near"?39:40),wcid:1760,samples:mode==="repeat"?3:1};
    const levels={8:8,1760:mode==="peer"?25:20,1770:33};
    c.research={creatureLevels:levels,grounds:[a],regional:[]};
    m.yields={1760:{n:4,sum:14560}};
    const pick=()=>challengePlan(c,pose,{level:28,low:true,mean:8,typical:1040});
    if (mode==="map") c.research.regional=[a,{...a,x:a.x+5}].map(q=>({...q,via:"placed",level:20}));
    if (mode==="shared") c.research.fieldResults=[{...a,wcid:1770,samples:3}];
    if (["paid","old","cluster"].includes(mode))
      for(let i=0;i<(mode==="cluster"?3:1);i++)
        evidence(s,"combat-yield",{wcid:1770,gain:5200,pose:a,at:c.now-(mode==="paid"?30000:2000000)-i*1500});
    const plan=pick();
    assert.equal(!!plan,["near","peer","paid","cluster"].includes(mode),mode);
    if (plan) {
      assert.equal(plan.wcid,1760,mode);
      assert.equal(plan.metres,mode==="near"?999:1000);
    }
  }
});

test("a local recovery walk ends on verified vitae clearance without interrupting a fight",()=>{
  const {c,m,s,study,options,events,target}=rangeFixture();
  c.stats.level=34;
  c.pack=()=>({kits:2,kitUses:20,burdenPercent:90});
  c.health={pressure:.2,deficit:0,vitae:{multiplier:.98}};
  c.research={creatureLevels:{8:8,44:30},grounds:[{...target,wcid:44,samples:3}]};
  m.yields={44:{n:6,sum:30000}};
  let state;
  c.bot={combat:{locked:false,underAttack:()=>false},host:{TryGetPortalTraveller:()=>state}};
  study.steer(options,pose);
  assert.equal(s.open.recovering,true);
  delete c.health.vitae;
  study.observe(pose,[]);
  assert.equal(study.active,true,"unknown enchantments");
  state={vitae:true};
  study.observe(pose,[]);
  assert.equal(study.active,true);
  state.vitae=false;
  c.bot.combat.locked=true;
  study.observe(pose,[]);
  assert.equal(study.active,true);
  c.bot.combat.locked=false;
  study.observe(pose,[]);
  assert.equal(events.at(-1).reason,"recovered");
  assert.equal(study.active,false);
  assert.equal(s.challengeAfter,c.now);
});

test("a new ACC peer group en route can replace an intermediate destination before arrival",()=>{
  const {c,m,study,s,options,events}=rangeFixture();
  c.stats.level=29;
  c.research={creatureLevels:{8:8,44:20,55:30},regional:[]};
  c.health={pressure:.1,deficit:0};
  c.pack=()=>({kits:1,kitUses:10});
  study.steer(options,pose);
  assert.equal(s.open.target,20);
  const next={...pose,objCellId:pose.objCellId-0x1000000,wcid:55,level:30};
  c.research.regional=[next,{...next,x:next.x+4}];
  m.elapsed+=44999;
  study.observe({...pose,x:pose.x+50});
  assert.equal(study.canUpgrade,false);
  m.elapsed++;
  c.bot={combat:{locked:17}};
  study.observe(pose);
  assert.ok(study.active);
  c.bot.combat.locked=0;
  study.observe(pose);
  assert.equal(events.at(-2).enRoute,true);
  assert.equal(events.at(-1).reason,"upgrade");
  assert.equal(events.at(-1).wait,120000);
  study.steer(options,pose);
  assert.equal(s.open.target,30);
});

test("a profitable intermediate group yields to a new near-level lead without imposing its cooldown", () => {
  const {c,m,study,s,target,options,events}=rangeFixture();
  c.stats.level=25;
  c.research={creatureLevels:{8:8,44:15,55:20},regional:[]};
  c.pack=()=>({kits:1,kitUses:6});
  study.steer(options,pose);
  assert.equal(s.open.target,15);
  m.elapsed+=100000;
  study.observe(target);
  for(let i=0;i<3;++i) {
    m.elapsed+=5000;
    evidence(s,"combat-yield",{at:m.elapsed,gain:2080,pose:target,wcid:44});
    study.observe(target);
  }
  assert.equal(s.open.matched,3);
  assert.equal(s.open.near,0);
  const next={...target,objCellId:target.objCellId+0x1000000,wcid:55,level:20};
  c.research.regional=[next,{...next,x:next.x+1}];
  m.elapsed+=31000;
  study.observe(target);
  assert.equal(events.at(-1).reason,"upgrade");
  assert.equal(events.at(-1).near,0);
  assert.ok(s.intermediateAfter>m.elapsed && s.challengeAfter<=m.elapsed);
  const legs=options.map(o=>({...o,objCellId:target.objCellId}));
  study.steer(legs,target);
  assert.equal(s.open.target,20);
});

test("one intermediate match cannot hold a recovered traveller for five minutes", () => {
  const {c,m,study,s,target,options,events}=rangeFixture();
  c.stats.level=29;
  c.research={creatureLevels:{8:8,44:20,55:30},regional:[]};
  c.health={pressure:.1,deficit:0};
  c.pack=()=>({kits:1,kitUses:4});
  study.steer(options,pose);
  m.elapsed+=100000;
  study.observe(target);
  evidence(s,"combat-yield",{at:m.elapsed,gain:3640,pose:target,wcid:44});
  const next={...target,objCellId:target.objCellId+0x2000000,wcid:55,level:30};
  c.research.regional=[next,{...next,x:next.x+2}];
  m.elapsed+=59000;
  study.observe(target);
  assert.equal(study.canUpgrade,false);
  m.elapsed+=1000;
  study.observe(target);
  assert.equal(events.at(-1).reason,"upgrade");
  assert.equal(events.at(-1).matched,1);
  assert.equal(s.challengeAfter,m.elapsed);
});

test("a minority of matches still triggers a move, and stamina loss need not blacklist a productive area", () => {
  for (const reason of ["fatigue","withdrawal"]) {
    const {c,m,study,s,target,options,events}=rangeFixture();
    c.stats.level=25;
    c.research={creatureLevels:{8:8,44:20},regional:[]};
    c.pack=()=>({kits:1,kitUses:10});
    for(let i=0;i<4;i++)evidence(s,"combat-yield",{gain:2000,at:m.elapsed,pose,wcid:44});
    // One third near level was previously enough to suppress a move.
    s.recent=s.recent.slice(-12);
    assert.equal(encounterReview(c).low,true);
    study.steer(options,pose);
    m.elapsed+=105000;
    study.observe(target);
    for(const place of [target,target,pose])
      evidence(s,"combat-yield",{gain:2000,at:++m.elapsed,pose:place,wcid:44});
    study.finish(reason);
    assert.equal(events.at(-1).near,2);
    assert.equal(events.at(-1).matched,2);
    assert.equal(s.cooldowns.at(-1).until-m.elapsed,reason==="fatigue"?900000:7200000);
  }
});

test("a witnessed fight on a peer approach buys at most 45 seconds without hiding elapsed travel",()=>{
  for(const mode of ["arrive","stationary","gap","cap","deadline","weak","dry"]){
    const {c,m,s,study,target,options,events}=rangeFixture();
    c.stats.level=25;
    c.research={creatureLevels:{8:8,44:20}};
    c.pack=()=>({kits:1,kitUses:10});
    assert.ok(study.steer(options,pose)[0].journey);
    const part=mode==="stationary" ? pose : {...pose,x:115};
    m.elapsed+=30000;
    study.observe(part);
    if(mode==="deadline") s.open.start-=518000;
    if(mode==="weak") s.open.target=15;
    if(mode==="dry") c.pack=()=>({kits:0,kitUses:0});
    c.bot={combat:{locked:123}};
    study.observe(part);
    const steps=mode==="cap" ? 105:60;
    for(let i=1;i<=steps;i++){
      m.elapsed+=1000;
      if(mode!=="gap" || i===steps) study.observe(part);
    }
    if(mode==="arrive"){
      assert.equal(s.open.combatMs,45000);
      c.bot.combat.locked=0;
      m.elapsed+=1000;
      study.observe(target);
      assert.equal(events.at(-1).type,"journey-arrival");
      assert.equal(events.at(-1).duration,91000);
    } else {
      assert.equal(events.at(-1).reason,"stalled",mode);
      assert.ok((events.at(-1).combatMs || 0)<=45000);
    }
  }
});

test("a healthy traveller can resume a single brief rest without erasing the approach cost", () => {
  for (const state of ["recovered","expired","tired","injured","repeat","motionless","late","arrived"]) {
    const {c,m,s,study,target,options,events}=rangeFixture();
    c.stats.level=25;
    c.research={creatureLevels:{8:8,44:20}};
    c.pack=()=>({kits:1,kitUses:10});
    assert.ok(study.steer(options,pose)[0].journey);
    const part = state==="motionless" ? pose : state==="arrived" ? target : {...pose,x:115};
    m.elapsed+=30000;
    study.observe(part);
    if (state==="late") s.open.start-=555000;
    m.fatigue={start:m.elapsed};
    study.observe(part);
    if (state!=="motionless" && state!=="arrived") {
      assert.equal(events.at(-1).type,"journey-rest",state);
      m.elapsed+=state==="expired" ? 111000 : 28000;
      delete m.fatigue;
      if (state==="tired") c.stats.vitals[3].current=6;
      if (state==="injured") c.stats.vitals[1].current=36;
      study.observe(part);
      if (state==="repeat") {
        m.fatigue={start:++m.elapsed};
        study.observe(part);
      }
    }
    if (state==="recovered") {
      assert.equal(events.at(-1).type,"journey-resume");
      m.elapsed+=59000;
      study.observe(target);
      assert.equal(events.at(-1).duration,117000);
      study.finish("left");
      assert.equal(events.at(-1).restMs,28000);
    } else assert.equal(events.at(-1).reason,"fatigue",state);
    assert.equal(s.open,undefined);
  }
});

test("a stocked final approach waits for health, never crediting the site before arrival",()=>{
  for (const mode of ["ready","hurt","worse","danger","short","repeat"]) {
    const {c,m,s,study,target,options,events}=rangeFixture();
    c.stats.level=21;
    const hp=c.stats.vitals[1]={current:119,max:119};
    c.research={creatureLevels:{8:8,44:20}};
    c.pack=()=>({kits:2,kitUses:mode==="short"?5:21});
    study.steer(options,pose);
    const part={...target,x:target.x-229};
    m.elapsed+=35000;
    study.observe({...target,x:part.x-160});
    m.elapsed+=35000;
    study.observe(part);
    m.elapsed+=30000;
    hp.current=mode==="worse"?82:94;
    if (mode==="danger") m.danger={until:m.elapsed+30000};
    if (mode==="repeat") s.approaches=[{key:s.open.key,at:m.elapsed-45000}];
    m.fatigue={start:m.elapsed};
    study.observe(part);
    if (["ready","hurt","repeat"].includes(mode)) {
      assert.equal(events.at(-1).type,"journey-rest",mode);
      assert.equal(events.at(-1).waiting,true);
      m.elapsed+=46000;
      delete m.fatigue;
      if(mode==="ready") hp.current=117;
      study.observe(part);
    }
    if(mode==="ready") {
      assert.equal(events.at(-1).type,"journey-resume");
      assert.equal(s.open.arrived,undefined);
      m.elapsed+=30000;
      study.observe(target);
      assert.equal(events.at(-1).duration,176000);
    } else {
      assert.equal(events.at(-1).reason,"fatigue",mode);
      assert.equal(events.at(-1).fieldXp,undefined);
      assert.equal(events.at(-1).wait,["hurt","danger"].includes(mode)?300000:7200000,mode);
    }
  }
});

test("fatigue far from a peer site warrants one fresh approach and records the costly ground",()=>{
  for(const repeat of [false,true]){
    const {c,m,s,study,options,events}=rangeFixture();
    c.stats.level=25;
    c.research={creatureLevels:{8:8,44:20}};
    c.pack=()=>({kits:1,kitUses:10});
    study.steer(options,pose);
    const run=s.open;
    if (repeat) s.approaches=[{key:run.key,at:m.elapsed-200000}];
    m.elapsed+=120000;
    m.fatigue={start:m.elapsed};
    const where={...pose,x:pose.x-340};
    study.observe(where);
    const end=events.at(-1);
    assert.equal(end.reason,"fatigue");
    assert.equal(end.wait,repeat ? 7200000 : 300000);
    assert.equal(end.retry,!repeat);
    assert.deepEqual(s.approaches.at(-1).here,end.stopped);
    assert.notDeepEqual(end.stopped,run.center);
    assert.equal(s.losses.length,0);
  }
});

test("a detour well before a proven peer area is one failed approach, never an arrival",()=>{
  for (const mode of ["detour","repeat","single","mixed","near","brief","little","deadline"]) {
    const {c,m,s,study,options,events}=rangeFixture();
    c.stats.level=25;
    c.health={deficit:0,pressure:.1};
    c.research={creatureLevels:{8:8,44:20}};
    c.pack=()=>({kits:1,kitUses:10});
    study.steer(options,pose);
    const run=s.open;
    assert.ok(run.personal>=4 && run.outcomes.peers>=4);
    if(mode==="single")run.personal=1;
    if(mode==="mixed")run.outcomes={peers:5,total:25};
    if(mode==="repeat")s.approaches=[{key:run.key,at:c.now-50000}];
    const where={...pose,x:pose.x+(mode==="near"?418:mode==="little"?50:280)};
    m.elapsed+=mode==="brief"?65000:mode==="deadline"?600000:120000;
    study.observe(where);
    const end=events.at(-1);
    assert.equal(end.reason,"stalled",mode);
    assert.equal(end.fieldXp,undefined);
    assert.equal(end.wait,mode==="detour"?300000:7200000,mode);
    if(mode==="detour") {
      assert.ok(end.retry && end.diverted);
      assert.deepEqual(s.approaches[0].here,end.stopped);
      assert.notDeepEqual(end.stopped,run.center);
      assert.equal(s.losses.length,0);
    }
  }
});

test("restore a detour wait only on an exact journal, time, key and centre match",()=>{
  const plan={key:"214,255",level:32,target:30,challenge:true,at:100000,
    center:[30895.95,36828.4],metres:1515,personal:6,outcomes:{peers:10,total:10}};
  const event={at:343324,duration:243324,travelMs:243324,level:32,target:30,challenge:true,
    remaining:803,reason:"stalled",key:plan.key,wait:7200000};
  const row=e=>({data:JSON.stringify(e)});
  for(const variation of [null,{at:100001},{key:"215,255"},{center:[30893,36828]},
    {level:26},{personal:0},{target:31},{metres:820},{center:[30895.95]}]) {
    const s={cooldowns:[{center:plan.center,until:event.at+event.wait}]};
    reconsiderInterrupted(s,event.at+10000,[row(event)],32,[row({...plan,...variation})]);
    assert.equal(s.cooldowns[0].until,event.at+(variation?7200000:300000));
    assert.equal(s.approaches?.length||0,variation?0:1);
  }
});

test("regional draws preserve unknown mass and count each clamped cell on a route once",()=>{
  const table=[
    "generator 101 1 0.25 1 1 2 10", "generator 101 2 1.25 1 1 2 10",
    "generator 101 3 1.75 1 1 2 1", "generator 101 4 2 1 1 2 10",
    "generator 102 2 1 1 1 2 10", "generator 102 1 0.5 1 1 2 10",
    "point 0 8 0 101", "point 256 2 0 102", "point 256 3 5 101",
    "opener 1 24 20", "opener 2 49 24", "opener 4 30 24","end"
  ].join("\n").replaceAll(" ","\t");
  const map=landscape(table,{1:24,2:50,3:90});
  assert.deepEqual(map.doorRange,{1:20});
  const scan=(x,y,level=20)=>routeExposure(map,x,y,level);
  assert.deepEqual(scan([111.5,.5],[111.5,.5]),{rolls:1,high:.5,peer:.125,unknown:.375,penalty:0});
  assert.equal(scan([111,.5],[111,.5]),undefined);
  assert.deepEqual(scan([300,.5],[0,.5]),{rolls:2,high:.5,peer:.125,unknown:1.375,penalty:0});
  assert.deepEqual(scan([0,.5],[300,.5],45),{rolls:2,high:0,peer:.5,unknown:1.375,penalty:0});
  assert.throws(()=>landscape(table.replace("end",""),{}),/invalid ACE/);
  assert.throws(()=>landscape(table.replace("0\t8","0\t9"),{}),/invalid ACE/);
});

test("a dangerous outdoor route loses to a peer alternative but creates no sites or vetoes",()=>{
  const {c}=rangeFixture();
  c.stats.level=25;
  c.health={pressure:.1,deficit:0};
  c.pack=()=>({kits:1,kitUses:12});
  const levels={8:8,77:25,78:25,79:60};
  c.research={creatureLevels:levels};
  const pair=(wcid,dx)=>[0,12].map(u=>({...pose,x:pose.x+dx+u,wcid,level:25,via:"placed"}));
  const east=pair(77,620),west=pair(78,-720);
  const choose=sites=>challengePlan(c,pose,encounterReview(c),sites,{});
  assert.equal(choose([...east,...west]).wcid,77);
  c.research.landscape=landscape(["generator 101 79 1 1 1 2 10",
    ...[0,1,2,3,4,5,6,7].map(i=>"point "+0xaccd+" "+i+" 1 101"),"end"]
    .join("\n").replaceAll(" ","\t"),levels);
  assert.equal(choose([...east,...west]).wcid,78);
  assert.equal(choose(east).wcid,77);
  assert.equal(choose(east).exposure.penalty,2.5);
  assert.equal(choose([]),undefined);
});

test("a town can sample a proven melee tier with no nearby third creature", () => {
  const {c,m}=rangeFixture();
  c.stats.level=19;
  c.stats.vitals[1].current=c.stats.vitals[1].max;
  c.stats.vitals[3].current=c.stats.vitals[3].max;
  c.health={pressure:.1,deficit:1};
  c.research={creatureLevels:{8:8,50:20,51:20}};
  c.pack=()=>({kits:1,kitUses:9});
  c.facts=new Map([50,51].map(id=>[id,{level:20,behavior:"Melee",difficulty:"Low"}]));
  const a={...pose,x:pose.x+320,wcid:51,level:20,via:"placed"};
  const sites=[a,{...a,x:a.x+8}];
  const pick=()=>challengePlan(c,pose,encounterReview(c),sites,{});
  m.yields={50:{n:2,sum:8000}};
  assert.equal(pick(),undefined);
  m.yields[50].n++;
  assert.equal(pick().target,20);
  c.facts.get(50).behavior="Caster";
  assert.equal(pick(),undefined);
  c.facts.get(50).behavior="Melee";
  sites.push({...a,wcid:50,x:a.x+6});
  assert.equal(pick(),undefined);
});

test("a dry spell with no kit permits only a nearby familiar group with a health reserve", () => {
  const {c,m,s,study,options,events} = rangeFixture();
  c.stats.level=28;
  c.health={pressure:.2,deficit:1};
  c.research={creatureLevels:{8:8,44:20,45:30}};
  c.pack=()=>({kits:0,kitUses:0,free:2,mainFree:1,burdenPercent:92});
  m.elapsed+=800000;
  const review=encounterReview(c);
  assert.ok(review.low);
  const pick=()=>challengePlan(c,pose,review);
  assert.equal(pick(),undefined);
  m.yields={44:{n:1,sum:3000},45:{n:12,sum:61000}};
  assert.equal(pick().short,true);
  assert.equal(pick().target,20);
  c.health.pressure=.5;
  assert.equal(pick(),undefined);
  c.health.pressure=.2;
  m.metrics.lastXpMs=m.elapsed-1000;
  assert.equal(pick(),undefined);
  m.metrics.lastXpMs-=100000;
  assert.ok(study.steer(options,pose)[0].journey);
  c.stats.vitals[1].current=36;
  study.observe(pose);
  assert.equal(events.at(-1).reason,"withdrawal");
  assert.equal(s.open,undefined);
  m.elapsed+=1800000;
  assert.equal(encounterReview(c),undefined);
});

test("a stranded character can revisit proven lower peers only at full strength", () => {
  const {c,m,s,study,events,options}=rangeFixture();
  c.stats.level=18;
  c.health={pressure:.1,deficit:0,expected:51,enduranceReview:{expected:40},vitae:{multiplier:.99}};
  c.research={creatureLevels:{8:8,44:15},regional:[]};
  c.pack=()=>({kits:0,kitUses:0,free:2,mainFree:1,burdenPercent:141});
  m.metrics.lastXpMs=m.elapsed-1000;
  m.markets={shop:{blocked:2,failedAt:m.elapsed-90000}};
  m.yields={44:{n:6,sum:12000}};
  const group=Object.values(s.places).find(p=>p.prey[44]);
  group.center[0]+=960;
  for (const win of group.prey[44]) win[1]+=960;
  const pick=()=>challengePlan(c,pose,encounterReview(c));
  assert.equal(pick().target,15);
  assert.equal(pick().metres,1536);
  assert.equal(pick().short,true);
  for(const [o,k,v] of [[m.yields[44],"n",5],[m.markets.shop,"blocked",1],[c.health,"expected",52],
      [c.health,"pressure",.2],[c.health.vitae,"multiplier",.97],[c.health.enduranceReview,"expected",42],
      [c.stats.vitals[3],"current",31],[c.stats.vitals[1],"current",48],
      [c.research.creatureLevels,44,17],[s,"losses",[{here:[0,0],at:c.now-300000}]],
      [c.research,"regional",[{...pose,x:pose.x+130,wcid:99,level:30}]]]) {
    const old=o[k];o[k]=v;
    assert.equal(pick(),undefined,k);
    o[k]=old;
  }
  assert.ok(study.steer(options,pose)[0].journey);
  c.stats.vitals[3].current=13;
  study.observe(pose);
  assert.equal(events.at(-1).reason,"fatigue");
});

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

test("a short reserve reassessment delays a long field experiment only until its deadline", () => {
  const { m,study,options } = rangeFixture();
  m.dungeons = { preparation:{ until:m.elapsed + 30000 } };
  assert.equal(study.steer(options,pose),options);
  assert.equal(study.active,false);
  m.elapsed += 31000;
  assert.ok(study.steer(options,pose)[0].journey);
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

test("NPC contact XP stays on the sheet and out of both sides of the field comparison",()=>{
  const { m,s,study,target,options,events }=rangeFixture();
  m.lastXp=m.initialXp=0;
  const award=(gain,pending)=>{
    m.pending=pending;
    observeMemory(m,{level:20,totalXp:m.lastXp+gain},100,(type,row)=>
      evidence(s,type,{...row,at:m.elapsed}));
    m.pending=null;
  };
  award(156000,{kind:"talk",sent:true});
  assert.equal(destination(s,pose,m.elapsed).rate,1000);
  assert.ok(study.steer(options,pose)[0].journey);
  m.elapsed+=90000;
  study.observe(target);
  award(750000,{kind:"give",sent:true});
  award(1400,{kind:"talk",sent:false});
  award(1200,{kind:"raise",sent:true});
  award(700,null);
  m.elapsed+=300000;
  study.observe(target);
  const result=events.at(-1);
  assert.equal(m.metrics.xp,909300);
  assert.equal(result.xp,753300);
  assert.equal(result.fieldXp,3300);
  assert.equal(result.contactXp,750000);
  assert.ok(result.rate>result.previousRate && result.comparisonRate<result.previousRate);
  assert.equal(result.better,false);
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

test("a failed shop leaves the first scroll review ahead of a new cross-country hunt",()=>{
  for (const wait of [0,24000]) {
    const {c,m,study,options}=rangeFixture();
    c.research={...c.research,trade:{}};
    c.magic={focus:true,auras:[{}]};
    m.shopAfter=m.elapsed+3000;
    m.dungeons={after:m.elapsed+wait};
    assert.equal(study.steer(options,pose),options);
    assert.equal(study.active,false);
    m.elapsed+=3200;
    if (wait) {
      assert.equal(study.steer(options,pose),options);
      assert.equal(study.active,false);
      m.elapsed+=wait;
    }
    study.steer(options,pose);
    assert.equal(study.travelling,true);
  }
});

test("a verified restock remains available in transit without claiming a completed journey", () => {
  const { study,options,events } = rangeFixture();
  const supplier = {kind:"shop",restock:true,distance:230,priority:141};
  const stocked = [...options,supplier];
  assert.equal(study.steer(stocked,pose)[0],supplier);
  assert.equal(study.active,false);
  study.steer(options,pose);
  assert.equal(study.travelling,true);
  assert.equal(study.steer(stocked,pose)[0],supplier);
  study.finish("resupply");
  assert.equal(events.at(-1).better,false);
  assert.equal(study.active,false);
});

test("a prior sale does not prove a blocked street counter is reachable mid-journey",()=>{
  for (const mode of ["blocked","near","fresh","other","expired","loaded","full","main","kits","supply","expected"]) {
    const {c,m,study,options}=rangeFixture();
    const key="shop:30033:869859590";
    const shop={kind:"shop",key,buyer:"quote",priority:139,distance:mode==="near"?24:128,supplier:mode==="supply"};
    c.pack=()=>({free:mode==="full"?5:13,mainFree:mode==="main"?1:5,kitUses:mode==="kits"?2:232,
      burdenPercent:mode==="loaded"?97:92});
    study.steer(options,pose);
    const failedAt=c.now-(mode==="expired"?900000:123000);
    m.markets={[mode==="other"?"shop:30033:1":key]:{blocked:1,failedAt,quote:{at:mode==="fresh"?c.now:failedAt-97000}}};
    if (mode==="expected") m.saleVisit={key,until:c.now+60000};
    const first=study.steer([shop,...options],pose)[0];
    assert.equal(first===shop,mode!=="blocked",mode);
    if (mode==="blocked") assert.ok(first.journey);
  }
});

test("a short visit across a shop threshold stays on the outbound clock",()=>{
  for (const mode of ["sale","outage","other","far","timeout","stall","death","attack","jump","trial"]) {
    const {c,m,s,options,study,events}=rangeFixture();
    c.stats.level=21;
    c.research={creatureLevels:{8:8,44:20},regional:[]};
    c.pack=()=>({kits:4,kitUses:80,burdenPercent:88});
    c.bot={combat:{locked:0,underAttack:()=>mode==="attack"}};
    const key=study.steer(options,pose)[0].journey;
    assert.ok(key);
    const street={...pose,x:75};
    m.elapsed+=12000;
    study.observe(street,[]);
    m.streetPose={...street,at:c.now};
    const shop={...street,x:mode==="far"?150:79,objCellId:0xabcd0101};
    c.goal={...shop,kind:mode==="other"?"scout":"shop"};
    if (mode==="death") m.recoveringSince=c.now;
    if (mode==="trial") s.open.trial=true;
    if (mode==="outage") m.streetPose.at-=60000;
    if (mode==="stall") s.open.moved-=60000;
    m.elapsed+=500;
    study.observe(shop,[]);
    const entered=["sale","timeout","jump"].includes(mode);
    assert.equal(study.active,entered,mode);
    if (!entered) continue;
    c.goal={kind:"leave"};
    m.elapsed+=mode==="timeout"?45000:8000;
    study.observe(shop,[]);
    if (mode==="timeout") assert.equal(study.active,false);
    else {
      m.elapsed+=1000;
      study.observe({...street,x:mode==="jump"?145:76},[]);
      assert.equal(study.active,mode==="sale",mode);
      if (mode==="sale") {
        assert.ok(study.travelling);
        assert.equal(study.steer(options,street)[0].journey,key);
        assert.equal(s.cooldowns.length,0);
        study.finish("session");
        assert.equal(events.at(-1).travelMs,21500);
      }
    }
  }
});

test("a distant trade lead cannot stall a stocked journey before arrival", () => {
  const { c,study,options,events,target } = rangeFixture();
  const shop = {kind:"shop",key:"shop:88:1",buyer:"title",distance:159,priority:139};
  const pack = {free:1,kitUses:10,burdenPercent:119};
  c.pack = () => pack;
  const first = (override={}) => study.steer([{...shop,...override},...options],pose)[0];
  assert.equal(first().kind,"shop");
  study.steer(options,pose);
  assert.ok(first().journey);
  assert.ok(first().journey);
  assert.equal(events.filter(e=>e.type==="journey-defer-shop").length,1);
  for (const override of [{distance:24},{buyer:"quote"},{supplier:true},{restock:true}])
    assert.equal(first(override).kind,"shop");
  for (const change of [{free:0},{kitUses:1},{burdenPercent:160}]) {
    c.pack = () => ({...pack,...change});
    assert.equal(first().kind,"shop");
  }
  c.pack = () => pack;
  study.observe(target);
  assert.equal(first().kind,"shop");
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
    assert.equal(events.at(-1).wait,reason==="session"?120000:7200000);
    assert.equal(current.active,false);
    assert.equal(m.prospects.open,undefined);
  }
});

test("a near miss can be revisited at the position of subsequent peer wins unless danger followed",()=>{
  for (const change of ["none","far","single","death","stale","low","other","weak","supplies","danger"]) {
    const {c,m,s,target}=rangeFixture();
    c.stats.level=25;
    c.health={deficit:0,pressure:.1};
    c.pack=()=>({kits:1,kitUses:change==="supplies"?3:6});
    c.research={creatureLevels:{8:8,44:20,45:20,99:60}};
    const place=Object.values(s.places).find(r=>r.prey[44]);
    const event={at:m.elapsed-390000,wait:7200000,duration:101000,travelMs:101000,
      reason:change==="other"?"withdrawal":"stalled",challenge:true,target:20,
      key:place.center.map(x=>Math.floor(x/144)).join(","),remaining:187};
    s.cooldowns=[{center:place.center,until:event.at+event.wait}];
    reconsiderInterrupted(s,c.now,[{data:JSON.stringify(event)}],25);
    assert.equal(s.cooldowns[0].until,event.at+event.wait);
    if (change==="weak") c.stats.vitals[3].current=20;
    if (change==="danger") c.fieldSightings=new Map([[1,{...target,wcid:99,at:c.now}]]);
    if (change==="death") evidence(s,"death",{pose:{...target,x:target.x+170},at:c.now-60000});
    for(let i=0;i<(change==="single"?1:2);i++)
      s.recent.push({here:[place.center[0]+(change==="far"?128:0),place.center[1]],
        at:event.at+(change==="stale"?-12000:12000)+30000*i,gain:1000,wcid:change==="low"?45:44});
    assert.equal(challengePlan(c,pose,encounterReview(c))?.target,change==="none"?20:undefined,change);
  }
});

test("a paid interruption needs two more local peer wins and a safe recovery before a return",()=>{
  for(const change of ["live","replay","other","left","far","unpaid","no-match","no-visit","stale",
      "one","outside","early","death","tired","penalty","supplies"]) {
    const {c,m,s,target,study}=rangeFixture();
    c.stats.level=25;
    c.health={deficit:0,pressure:.1,vitae:change==="penalty"?{multiplier:.98}:undefined};
    c.pack=()=>({kits:1,kitUses:change==="supplies"?3:6});
    c.research={creatureLevels:{8:8,44:20}};
    const place=Object.values(s.places).find(r=>r.prey[44]);
    const event={at:m.elapsed-(change==="early"?299999:390000),wait:7200000,
      reason:change==="left"?"withdrawal":"interrupted",challenge:true,target:20,level:25,
      fieldXp:change==="unpaid"?0:5200,matched:change==="no-match"?0:1,near:change==="no-visit"?0:1,
      key:change==="other"?"0,0":place.center.map(x=>Math.floor(x/144)).join(","),
      remaining:change==="far"?119:45};
    if(change==="live") {
      m.elapsed=event.at;
      assert.equal(study.landed({...event,wcid:44,center:place.center,rate:2500},target,c.now-25000,m.lastXp),true);
      study.observe(target,[]);
      m.elapsed+=1000;
      m.lastXp+=5200;
      evidence(s,"combat-yield",{pose:target,at:c.now,wcid:44,gain:5200});
      study.finish("interrupted");
      assert.equal(s.cooldowns[0].paidAt,c.now);
      event.at=c.now;
      m.elapsed+=390000;
    } else {
      s.cooldowns=[{center:place.center,until:event.at+event.wait}];
      reconsiderInterrupted(s,c.now,[{data:JSON.stringify(event)}],25);
    }
    if(change==="tired")c.stats.vitals[3].current=20;
    if(change==="death")evidence(s,"death",{pose:target,at:c.now-45000});
    for(let i=0;i<(change==="one"?1:2);i++)
      s.recent.push({here:[place.center[0]+(change==="outside"?97:12),place.center[1]],
        at:event.at+(change==="stale"?0:11000)+i*9000,gain:5200,wcid:44});
    const plan=challengePlan(c,pose,{low:true,level:25,mean:8,typical:1000});
    assert.equal(plan?.target,["live","replay"].includes(change)?20:undefined,change);
    assert.equal(s.cooldowns[0].until,event.at+7200000);
  }
});

test("a death during withdrawal protects the actual fight location until the original hunt cooldown",()=>{
  for(const mode of ["live","replay","late","unvisited","wrong","remote","quiet","expired"]) {
    const {m,c,s,target}=rangeFixture();
    c.stats.level=25;
    c.health={deficit:0,pressure:.1};
    c.pack=()=>({kits:1,kitUses:6});
    c.research={creatureLevels:{8:8,44:20}};
    const at=m.elapsed-1940000;
    const [x,y]=Object.values(s.places).find(r=>r.prey[44]).center;
    const center=[x+(mode==="remote"?410:267),y];
    const event={at,wait:7200000,reason:mode==="quiet"?"measured":"withdrawal",challenge:true,
      fieldXp:mode==="unvisited"?undefined:35028,
      key:mode==="wrong"?"0,0":center.map(u=>Math.floor(u/144)).join(",")};
    s.cooldowns=[{center,until:at+event.wait,withdrawalAt:mode==="live"?at:undefined}];
    evidence(s,"death",{pose:{...target,x:target.x+10},at:at+(mode==="late"?61000:46000)});
    if (mode!=="live") reconsiderInterrupted(s,c.now,[{data:JSON.stringify(event)}],25);
    const review=encounterReview(c);
    if (mode==="expired") m.elapsed=at+event.wait;
    const avoid=mode==="live" || mode==="replay";
    assert.equal(challengePlan(c,pose,review)?.target,avoid?undefined:20,mode);
    assert.equal(s.cooldowns[0].until,at+event.wait);
    if (avoid) assert.equal(destination(s,pose,c.now),undefined);
  }
});

test("only an exact unvisited restart shortens an old live cooldown",()=>{
  const event={at:3600000,wait:7200000,duration:5100,travelMs:5100,reason:"session",key:"231,245"};
  for (const change of [null,{key:"232,245"},{at:event.at+1},{travelMs:3000},
      {fieldXp:0},{matched:0},{reason:"death"},{reason:"no-match"}]) {
    const until=event.at+event.wait;
    const s={cooldowns:[{center:[231*144+7,245*144+9],until}]};
    reconsiderInterrupted(s,event.at+60000,[{data:JSON.stringify({...event,...change})}]);
    assert.equal(s.cooldowns[0].until,change?until:event.at+120000);
  }
});

test("replay distinguishes a single distant exhaustion from arrival, repeated failure and a low tier",()=>{
  const event={at:3600000,wait:7200000,duration:399800,travelMs:399800,reason:"fatigue",
    remaining:697,key:"216,252",challenge:true,target:30};
  for(const change of [null,{matched:0},{remaining:135},{duration:450000},{target:20},
      {retry:false},{reason:"death"},{travelMs:1100},{at:event.at+1},"twice"]) {
    const s={cooldowns:[{center:[31108,36368],until:event.at+event.wait}]};
    const events=change==="twice"?[event,{...event,at:event.at-500000}]:[{...event,...change}];
    reconsiderInterrupted(s,event.at+60000,events.map(e=>({data:JSON.stringify(e)})),29);
    assert.equal(s.cooldowns[0].until,event.at+(change?event.wait:300000));
    assert.equal(s.approaches?.length||0,change?0:1);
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
  world.exec("CREATE TABLE dungeon(lb,name); INSERT INTO dungeon VALUES(99,'Vault'); INSERT INTO entity VALUES(4,'Vault','portal')");
  world.exec("ALTER TABLE entity ADD COLUMN level; UPDATE entity SET level=8 WHERE wcid=2");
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
    const win={wcid:2,gain:400,level:30,creatureLevel:8,pose:{objCellId:0x12aa0009,x:38,y:4,z:52}};
    add("combat-yield",win);
    add("combat-yield",win);
    add("combat-yield",{...win,creatureLevel:9,pose:{objCellId:0x12aa000a}});
    add("combat-yield",{...win,pose:{objCellId:0x12aa0100}});
    add("combat-yield",{...win,pose:{objCellId:0x12aa000b,cellResolved:false}});
    add("combat-yield",{...win,gain:0,pose:{objCellId:0x12aa000d}});
    add("habitat", { wcid: 2, name: "Mouse", cell: 12 });
    const refusal = { lb:99, wcid:4, at:120, code:0x474, reason:"quest-required" };
    add("dungeon-gate",{lb:99,wcid:4,name:"Vault",min:25,level:23,at:100});
    add("dungeon-refusal",{...refusal,lb:78});
    add("dungeon-refusal",{...refusal,code:0x591});
    add("dungeon-refusal",{...refusal,at:180101});
    add("dungeon-refusal",refusal);
    add("dungeon-refusal",refusal);
    add("dungeon-gate",{lb:99,wcid:4,name:"Wrong",min:10});
    add("dungeon-refusal",refusal);
    add("dungeon-gate",{lb:99,wcid:4,min:30,max:20});
    for (const crowd of [4,12,6,16]) {
      add("dungeon-gate",{lb:99,wcid:4,name:"Vault",at:900});
      add("arrival",{cell:99*65536+258,at:1100});
      add("dungeon-result",{lb:99,name:"Vault",at:30900,entered:true,indoorMs:6800,
        closeCall:crowd!==16,crowd});
    }
    for (const [crowd,change] of [[13,{}],[14,{indoorKills:1}],[15,{indoorXp:20}],
        [16,{landingHp:70}],[17,{recallLoss:1}],[18,{returnMs:0}],[19,{landingHp:0}]]) {
      add("dungeon-gate",{lb:99,wcid:4,name:"Vault",at:32000});
      add("arrival",{cell:99*65536+258,at:34000});
      add("dungeon-result",{lb:99,name:"Vault",at:63000,entered:true,indoorMs:11738,
        closeCall:false,crowd,indoorKills:0,indoorXp:0,exitHp:131,landingHp:62,recallLoss:70,
        reason:"crowded",returnMs:18101,...change});
    }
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
    ["offers", {name:"Key",wcid:100}, 1], ["awardedXp",true,6], ["defeatedIn",0x12aa0009,1],
    ["admission",{min:25,max:275},1],
    ["questGate",true,1], ["entryCrowd",99,1], ["blockedApproach",512,1]]);
  assert.equal(evidence.find(e=>e.predicate==="entryCrowd").maximum,13);
});

test("a paired indoor shop receipt only identifies an observed place to seek a kit",t=>{
  const root=mkdtempSync(join(tmpdir(),"kit-receipt-"));
  const world=new DatabaseSync(":memory:");
  t.after(()=>{world.close();rmSync(root,{recursive:true});});
  world.exec("CREATE TABLE source(sha256); INSERT INTO source VALUES('abc'); CREATE TABLE entity(wcid,name,kind,level); INSERT INTO entity VALUES(12308,'Pawn Shopkeep','vendor',NULL)");
  world.exec("CREATE TABLE placement(wcid,cell,x,y,z,via); INSERT INTO placement VALUES(12308,2847015188,80.5,75,94,'placed')");
  mkdirSync(join(root,"other"));
  const db=new DatabaseSync(join(root,"other","campaign.sqlite"));
  db.exec("CREATE TABLE events(seq INTEGER PRIMARY KEY,type,data,time)");
  const now=Date.now();
  const add=(k,e)=>db.prepare("INSERT INTO events(type,data,time) VALUES(?,?,?)").run(k,JSON.stringify(e),now);
  add("run",{sources:[{sha256:"abc"}]});
  const key="shop:12308:2847015188";
  for(const mode of ["ok","second","different","unresolved","out","other","late","failed","free","reset","spells"]) {
    const from={objCellId:2847015188,x:81.8,y:75,z:94};
    if(mode==="out")from.x+=10;
    if(mode==="different")from.objCellId++;
    if(mode==="unresolved")from.cellResolved=false;
    add("issue",{at:10,key,kind:"shop",guid:11,name:"Pawn Shopkeep",sent:true,from});
    add("confirmed",{at:20,key,kind:"shop"});
    if(mode==="reset")add("session",{});
    add("issue",{at:25,key,kind:"buy",guid:mode==="other"?12:11,wcid:mode==="spells"?99:628,sent:true});
    add(mode==="failed"?"unconfirmed":"confirmed",{at:mode==="late"?15200:30,key,kind:"buy",spent:mode==="free"?0:17});
  }
  for (const mode of ["ok","mismatch","wrong","no-flag","refused","other"]) {
    const from={objCellId:2847015188,x:81.8,y:75,z:94};
    add("issue",{at:40,key,kind:"shop",guid:11,name:"Pawn Shopkeep",sent:true,from});
    add("confirmed",{at:45,key,kind:"shop"});
    const buy={key,kind:"buy",wcid:2470,amount:11,stamina:true,quoted:2805};
    add("issue",{at:50,...buy,guid:mode==="other"?12:11,sent:true});
    add(mode==="refused"?"unconfirmed":"confirmed",{...buy,at:55,spent:mode==="mismatch"?255:2805,
      wcid:mode==="wrong"?628:2470,stamina:mode!=="no-flag"});
  }
  db.close();
  const [row,elixir,...extra]=collectEvidence(root,world,"current");
  assert.equal(extra.length,0);
  assert.deepEqual(elixir,{...row,predicate:"soldElixirInside",samples:1});
  assert.deepEqual(row,{basis:"observation",wcid:12308,name:"Pawn Shopkeep",kind:"vendor",level:null,
    predicate:"soldKitInside",value:2847015188,samples:2,until:(Math.floor(now/3600000)+6)*3600000});
  world.exec("INSERT INTO placement SELECT * FROM placement");
  assert.deepEqual(collectEvidence(root,world,"current"),[]);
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

test("the Royal Guard can finish an older counter on the first visit, without issuing a new task",()=>{
  const {c,memory:m,events}=fixture();
  const contract={subject:"Small Fledgling Mukkir Kill Task",target:"Small Fledgling Mukkir",
    contact:33805,count:15,report:false};
  const order=()=>m.pending={name:"Royal Guard",kind:"talk",contract,sent:true,answered:true,before:6379790};
  const p=order();
  const reply="Royal Guard tells you, \"Excellent! The Queen will be most pleased. With their numbers thinned, we should be able to keep the local infestation of Mukkir in check for a time.\"";
  const award="You've earned 156,000 experience.";
  const sheet={stats:{totalXp:6535790}};
  hearContract(c,reply);
  assert.equal(confirmed(p,sheet),false);
  hearContract(c,award,3);
  assert.equal(confirmed(p,sheet),false);
  hearContract(c,award,0);
  assert.equal(confirmed(p,{stats:{totalXp:p.before+150000}}),false);
  assert.equal(confirmed(p,sheet),true);
  m.lastXp=sheet.stats.totalXp;
  acceptContract(c,p);
  assert.equal(m.assignment,undefined);
  assert.equal(m.metrics.rewards,1);
  assert.equal(p.quest,"report:"+contract.subject);
  assert.equal(m.contractWait[contract.subject],c.now+72000000);
  assert.equal(events.at(-1).gain,156000);
  const late=order();
  hearContract(c,award,0);
  assert.equal(confirmed(late,sheet),false);
  hearContract(c,reply);
  assert.equal(confirmed(late,sheet),true);
  const wait=order();
  hearContract(c,"Royal Guard tells you, You have killed enough Small Mukkir Fledglings for now.");
  assert.equal(confirmed(wait,sheet),false);
  assert.equal(wait.accepted,undefined);
  assert.ok(m.contractWait[contract.subject]>c.now);
  const fresh=order();
  hearContract(c,"Royal Guard tells you, kill 15 of the Small Mukkir Fledglings, I will reward you for your efforts.");
  assert.equal(confirmed(fresh,sheet),true);
  const partial=order();
  hearContract(c,"You've killed 7 out of 15 Small Fledgling Mukkir.");
  assert.equal(confirmed(partial,sheet),false);
  hearContract(c,"Royal Guard tells you, Return to me after you have killed 15 Small Mukkir Fledglings and I will reward you.");
  assert.ok(confirmed(partial,sheet));
  acceptContract(c,partial);
  assert.equal(m.assignment.progress,7);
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

test("the kitless starter clears a slow decline in both vitals before the emergency threshold", () => {
  const {c}=fixture();
  const stamina={current:53,max:150};
  c.stats={level:18,vitals:{3:stamina}};
  c.bot={combat:{}};
  const w=fieldWithdrawal(c), hp={current:48,max:106};
  assert.equal(w.observe(pose,hp,true,true),false);
  stamina.current=49;
  assert.equal(w.observe(pose,hp,true,false),false);
  assert.equal(w.observe(pose,hp,true,true),true);
  stamina.current=54;
  assert.equal(w.observe(pose,hp,true,true),true);
  stamina.current=68;
  assert.equal(w.observe(pose,hp,true,true),false);
});

test("a recovered stamina walk checks the remaining path before contact",()=>{
  for (const mode of ["cross","active","old","future","timeout","retreat","away","pair","locked","assignment","pending"]) {
    const {c,memory:m,events}=fixture();
    const hp={current:123,max:131};
    c.stats={level:25,vitals:{1:hp,3:{current:57,max:189}}};
    c.bot={host:{nearbyRangeM:60},combat:{kills:0,locked:mode==="locked"?4:0,
      underAttack:()=>false},router:{state:"WALK"}};
    c.research.creatureLevels={217:50};
    m.elapsed=60000;
    m.lastFatigue=mode==="old"?55000:mode==="future"?61000:59000;
    if(mode==="timeout")m.fatigueAfter=m.lastFatigue+60000;
    if(mode==="active")m.fatigue={start:2000,early:true};
    if(mode==="assignment")m.assignment={};
    if(mode==="pending")m.pending={};
    c.goal={...pose,kind:"scout",conserve:true,start:55500,retreat:mode==="retreat",
      x:pose.x+(mode==="away"?-22:22)};
    const group=[19,23,26].map((dx,i)=>({...pose,x:pose.x+dx,wcid:217,kind:"creature",guid:i+1}));
    if(mode==="pair")group.pop();
    const w=fieldWithdrawal(c);
    assert.equal(w.observe(pose,hp,true,false,group),mode==="cross",mode);
    if(mode==="cross") {
      assert.equal(events.at(-1).preContact,true);
      assert.equal(events.at(-1).pursuer,50);
      assert.equal(w.clearing(),true);
    }
  }
});

test("an ordinary scout sees a high group before crossing its position after a hunt",()=>{
  for (const mode of ["cross","away","single","old","detached","occupied","dungeon","vendor","task","rest","retreat","level"]) {
    const {c,memory:m,events}=fixture();
    const hp={current:142,max:161};
    c.stats={level:33,vitals:{1:hp,3:{current:80,max:229}}};
    c.bot={host:{nearbyRangeM:60},combat:{kills:0,locked:0,underAttack:()=>false},router:{state:"WALK"}};
    c.research.creatureLevels={217:mode==="level"?39:50};
    m.prospects={};
    m.elapsed=mode==="old"?13000:3000;
    c.goal={...pose,x:pose.x+(mode==="away"?-48:48),kind:"scout",start:0,
      journey:mode==="detached"?"216,252":undefined,dungeon:mode==="dungeon"?644:undefined,
      stallApproach:mode==="vendor"?"shop:1:2":undefined,quest:mode==="task",
      conserve:mode==="rest",retreat:mode==="retreat"};
    if(mode==="occupied")m.prospects.open={key:"216,252",challenge:true};
    const group=[14,18,21].map((dx,i)=>({...pose,x:pose.x+dx,wcid:217,kind:"creature",guid:i+1}));
    if(mode==="single")group.length=1;
    const w=fieldWithdrawal(c);
    assert.equal(w.observe(pose,hp,true,false,group),mode==="cross",mode);
    if(mode==="cross")assert.equal(events.at(-1).preContact,true);
  }
});

test("a detour approaching three much stronger wasps can turn before the first hit",()=>{
  for (const mode of ["turn","away","stale","other","solo","duplicate","lock","shop","normal","short",
      "level","height","distance","unseen","portal","assigned"]) {
    const {c,memory:m,events}=fixture();
    const hp={current:111,max:121};
    c.stats={level:21,vitals:{1:hp,3:{current:118,max:171}}};
    c.bot={host:{nearbyRangeM:mode==="short"?40:60},combat:{kills:0,locked:mode==="lock"?8:0,
      underAttack:()=>false},router:{state:"WALK"}};
    c.research.creatureLevels={217:mode==="level"?30:50};
    m.prospects={open:{challenge:true,key:"211,240",remaining:125,target:20}};
    m.elapsed=mode==="stale"?13000:5000;
    c.goal={...pose,y:pose.y+(mode==="away"?-48:48),kind:mode==="shop"?"shop":"scout",start:0,
      avoidLevel:mode==="normal"?undefined:50,journey:mode==="other"?"211,241":"211,240"};
    const group=[30,38,44].map((dy,i)=>({...pose,kind:"creature",guid:11+i,wcid:217,y:pose.y+dy,z:pose.z-6}));
    if(mode==="solo")group.length=1;
    if(mode==="duplicate")group[2].guid=12;
    if(mode==="height")group[1].z=pose.z-14;
    if(mode==="distance")group[1].y=pose.y+50;
    if(mode==="unseen")group[1].wcid=89;
    if(mode==="portal")group.push({...pose,kind:"portal"});
    if(mode==="assigned")m.assignment={};
    const w=fieldWithdrawal(c);
    assert.equal(w.observe(pose,hp,true,false,group),mode==="turn",mode);
    if(mode==="turn") {
      assert.ok(events.at(-1).preContact);
      assert.equal(events.at(-1).pursuer,50);
      const {objCellId,x,y,z}=group[0];
      assert.deepEqual(m.withdrawalOrigin.threat,{objCellId,x,y,z});
      assert.ok(w.clearing());
      assert.equal(w.observe({...pose,x:pose.x+49},hp,true,false,[]),false);
    }
  }
});

test("keep running across scout legs when a much stronger pursuer catches up at full health",()=>{
  for (const mode of ["wasp","pair","near","duplicate","silent","lock","far","above","trade","assigned","portal","dungeon"]) {
    const {c,memory:m,events}=fixture();
    const hp={current:127,max:133}, st={current:168,max:193};
    c.stats={level:25,vitals:{1:hp,3:st}};
    c.bot={host:{nearbyRangeM:48},combat:{kills:0,locked:mode==="lock"?77:0,underAttack:()=>mode!=="silent"},
      router:{state:"WALK"}};
    c.goal={kind:"scout",avoidLevel:50};
    c.research.creatureLevels={217:["pair","duplicate"].includes(mode)?35:mode==="near"?30:50};
    const p={...pose,x:pose.x+(mode==="far"?26:8),kind:"creature",guid:77,wcid:217};
    if (mode==="above") p.z+=7;
    const live=[p];
    if (mode==="pair" || mode==="duplicate") live.push({...p,guid:mode==="pair"?78:77});
    if (mode==="portal") live.push({...pose,kind:"portal"});
    if (mode==="assigned") m.assignment={subject:"Crab"};
    if (mode==="dungeon") m.dungeons={open:{lb:7}};
    if (mode==="trade") m.pending={kind:"shop"};
    const w=fieldWithdrawal(c);
    const leave=mode==="wasp" || mode==="pair";
    assert.equal(w.observe(pose,hp,true,false,live),leave,mode);
    if (!leave) continue;
    assert.equal(events.at(-1).pursuer,c.research.creatureLevels[217]);
    assert.ok(w.clearing());
    c.goal={kind:"scout",retreat:true};
    for(const dx of [15,30,45,60]) {
      m.elapsed+=2000;
      assert.ok(w.observe({...pose,x:pose.x+dx},hp,true,false,live.map(q=>({...q,x:q.x+dx}))));
      assert.ok(w.clearing());
    }
    m.elapsed+=1000;
    assert.equal(w.observe({...pose,x:pose.x+65},hp,true,false,[]),false);
    assert.equal(w.clearing(),false);
    assert.equal(w.observe(pose,hp,true,false,live),false);
  }
});

test("losing sight of one pursuer at a 48 m boundary cannot make Field relock the other",()=>{
  for (const mode of ["same","higher","lower","far","quiet","expired","shop","limit"]) {
    const {c,memory:m}=fixture();
    const hp={current:150,max:150}, st={current:213,max:213};
    c.stats={level:34,vitals:{1:hp,3:st}};
    c.bot={host:{nearbyRangeM:48},combat:{kills:0,locked:0,underAttack:()=>true},router:{state:"WALK"}};
    c.research.creatureLevels={217:50,2:45,3:55};
    c.goal={kind:"scout"};
    const foe={...pose,kind:"creature",guid:77,wcid:217,x:pose.x+8};
    const w=fieldWithdrawal(c);
    assert.ok(!w.observe(pose,hp,true,false,[foe]));
    assert.ok(w.observe(pose,hp,true,false,[foe,{...foe,guid:78}]));
    c.goal.retreat=true;
    m.elapsed+=mode==="expired"?20000:6600;
    const end={...pose,x:pose.x+(mode==="limit"?109:49)};
    if (mode==="quiet") c.bot.combat.underAttack=()=>false;
    if (mode==="shop") m.pending={kind:"buy"};
    const last={...foe,x:end.x-(mode==="far"?25:14),wcid:mode==="lower"?2:mode==="higher"?3:217};
    const keep=mode==="same" || mode==="higher";
    assert.equal(w.observe(end,hp,true,false,[last]),keep,mode);
    assert.equal(w.clearing(),keep,mode);
    if (keep) assert.ok(!w.observe(end,hp,true,false,[]));
  }
});

test("after a dry break an exhausted pilot can clear the next group without cancelling a lock",()=>{
  for (const mode of ["clear","recovered","expired","not-hit","quiet","quest","trade","missing","planned"]) {
    const {c,memory:m,events}=fixture();
    const st={current:2,max:211};
    c.stats={level:28,vitals:{3:st}};
    c.bot={combat:{kills:2,locked:mode==="quiet"?0:77}};
    m.lastFatigue=c.now;
    m.fatigueAfter=c.now+60000;
    if (mode==="expired") m.elapsed+=60000;
    if (mode==="planned") delete m.lastFatigue;
    if (mode==="quest") m.assignment={subject:"Crab"};
    if (mode==="trade") m.pending={kind:"buy"};
    if (mode==="missing") delete st.current;
    const w=fieldWithdrawal(c),hp={current:mode==="not-hit"?119:130,max:146};
    assert.equal(w.observe(pose,hp,true,false),false);
    m.elapsed+=9000;
    hp.current=115;
    const yes=["clear","recovered"].includes(mode);
    assert.equal(w.observe(pose,hp,true,false),yes,mode);
    if (!yes) continue;
    assert.equal(events.at(-1).afterFatigue,true);
    assert.equal(w.clearing(),false);
    c.bot.combat.locked=0;
    assert.ok(w.clearing());
    m.elapsed+=4000;
    assert.equal(w.clearing(),false);
    assert.ok(w.observe(pose,hp,true,false));
    if (mode==="recovered") st.current=36;
    else m.elapsed+=16000;
    assert.equal(w.observe(pose,hp,true,false),false);
    assert.ok(m.fatigueAfter>m.elapsed);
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

test("a burdened traveller clears a burst before losing the stamina needed to heal", () => {
  for (const mode of ["clear","refill","loaded","missing","steady","stale","light","dungeon","trade","job","interior","reserve"]) {
    const {c,memory:m,events}=fixture();
    const stamina={current:25,max:180};
    c.stats={level:22,vitals:{3:stamina}};
    c.bot={combat:{locked:11,kills:0}};
    c.health={load:{percent:mode==="light"?149:160}};
    if (mode==="missing")delete stamina.max;
    if (mode==="dungeon")m.dungeons={open:{phase:"approach"}};
    if (mode==="trade")m.pending={kind:"sell"};
    if (mode==="job")m.assignment={};
    const w=fieldWithdrawal(c), hp={current:mode==="steady"?99:120,max:126};
    const update=()=>w.observe(mode==="interior"?{...pose,objCellId:0x44220100}:pose,hp,true,false);
    assert.equal(update(),false);
    m.elapsed+=mode==="stale"?10500:9000;
    stamina.current=mode==="reserve"?24:16;
    hp.current=94;
    const start=["loaded","clear","refill"].includes(mode);
    assert.equal(update(),start,mode);
    if (!start)continue;
    assert.equal(events.at(-1).loaded,true);
    assert.equal(w.clearing(),false);
    c.bot.combat.locked=0;
    assert.equal(w.clearing(),true);
    m.elapsed+=2000;
    hp.current=117;
    stamina.current=4;
    assert.equal(update(),true);
    if(mode==="refill")stamina.current=36;
    if(mode==="clear")c.health.load.percent=145;
    if(mode==="loaded")m.elapsed+=13000;
    assert.equal(update(),false,mode);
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

test("a blocked breadcrumb walk cannot hold the traveller under fire until stamina is gone",()=>{
  for(const mode of ["pinned","moving","lock","quiet","recall","ordinary"]) {
    const {c,memory:m,events}=fixture();
    c.research={};
    const calls=[];
    c.bot={combat:{},kernel:{action:"Unwedge"},host:{StopCompletely(){calls.push("stop");}},
      unwedge:{state:"RETREAT",cancel(){calls.push("cancel");return true;}}};
    if (mode!=="ordinary") m.fatigue={start:c.now};
    const w=fieldWithdrawal(c);
    assert.equal(w.observe(pose,{current:90,max:110},true,false),false);
    m.elapsed+=6200;
    if (mode==="recall") c.bot.unwedge.state="RECALL";
    if (mode==="lock") c.bot.combat.locked=1;
    const here=mode==="moving"?{...pose,x:20}:pose;
    assert.equal(w.observe(here,{current:mode==="quiet"?90:83,max:110},true,false),false);
    assert.deepEqual(calls,mode==="pinned"?["cancel","stop"]:[],mode);
    if (calls.length) assert.equal(events.at(-1).type,"fatigue-stall");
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

test("a remembered hunt after a journey still checks personal losses along the whole approach",()=>{
  const {memory:m}=fixture();
  m.elapsed=7200000;
  const loss={here:[worldX(pose.objCellId,pose.x),worldY(pose.objCellId,pose.y)],at:m.elapsed-1150000};
  m.prospects={losses:[loss]};
  const from={...pose,x:pose.x+39,y:pose.y+120};
  const goal={...pose,kind:"hunt",x:pose.x-55,y:pose.y-30,distance:177};
  const away={...from,kind:"scout",x:from.x+48,distance:48};
  observeRoaming(m,from,true,()=>{});
  const pick=g=>roamOptions([g,away],m,from)[0];
  assert.equal(pick(goal).diverted,"recent-loss");
  assert.equal(roamOptions([goal],m,from)[0],goal);
  for(const change of [{guid:12},{quest:"required"},{kind:"scout"},{kind:"shop"},
    {x:from.x+50,y:from.y+20},{distance:10}]) {
    const g={...goal,...change};
    assert.equal(pick(g),g);
  }
  m.assignment={};
  assert.equal(pick(goal),goal);
  delete m.assignment;
  m.prospects.open={challenge:true};
  assert.equal(pick(goal),goal);
  delete m.prospects.open;
  m.elapsed=loss.at+1800000;
  assert.equal(pick(goal),goal);
  loss.until=m.elapsed+500;
  assert.equal(pick(goal).diverted,"recent-loss");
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

test("a sea wall turns a shoreline retreat inland without excluding wading or unknown land", () => {
  const session = { getRenderSet(){} };
  const here = { objCellId:0x36da0001,x:18.405,y:.004,z:-.895 };
  const x = worldX(here.objCellId,here.x), y = worldY(here.objCellId,here.y);
  const south = { objCellId:0x36d90008,x:18.405,y:144,z:0,kind:"scout",distance:48 };
  const north = { ...south,objCellId:0x36da0003,y:48 };
  const coast = new Uint8Array(81).fill(18);
  coast[70] = 11;
  rememberSeaBlock(session,0x36da0000,coast);
  assert.equal(openSea(session,x,y),false);
  const step = { ...south,lb:south.objCellId };
  assert.equal(seaLeg(session,here,step),false);
  rememberSeaBlock(session,0x36d90000,new Uint8Array(80).fill(20));
  assert.equal(seaLeg(session,here,step),false);
  rememberSeaBlock(session,0x36d90000,new Uint8Array(81).fill(20));
  assert.equal(seaLeg({},here,step),false);
  assert.equal(seaLeg(session,here,step),true);
  assert.equal(seaLeg(session,here,{...step,lb:0x36d90119}),false);
  assert.equal(crossesSea(session,x,y,x-24,y-48),true);
  assert.equal(crossesSea(session,x-24,y-48,x,y),true);
  assert.equal(crossesSea(session,x,y,x,y+48),false);
  assert.equal(crossesSea(session,x,y,NaN,y+48),false);
  const skipped = {};
  assert.deepEqual(fieldRoutes([south,north],here,()=>0,[],null,skipped,session),[north]);
  assert.equal(skipped.water,1);
  assert.deepEqual(fieldRoutes([south],here,()=>0,[],null,{},session),[]);
  assert.equal(streetPlan([],here,step,()=>0,[],false,session),null);
  assert.equal(detour(session,here,step,0,()=>({blocked:false})),null);
  rememberSeaBlock(session,0x36d90000,coast);
  assert.equal(seaLeg(session,here,step),false);
});

test("a Yaraq shop detour can rejoin a clear street beyond one blocked corner",()=>{
  const session={getRenderSet:()=>[]},p={objCellId:0x7d640025,x:96.01,y:98.83,z:12.005};
  const turn={lb:0x7d64001d,x:87,y:100,z:12,arriveM:.55};
  const next={lb:0x7d640025,x:118.5,y:99.5,z:12,arriveM:.55};
  const end={lb:0x7d640035,x:155,y:101,z:16,arriveM:1.6};
  const goal={kind:"shop",approachStep:end}, legs=[turn,next,end];
  const run=(at=p,path=legs,route=()=>[],preview=()=>({blocked:false}),g=goal)=>
    rejoinStreet(session,at,g,path,route,preview);
  assert.equal(run(p,legs,(pose,target)=>streetPlan([],pose,target,()=>12,[])),true);
  for(const change of [{x:86},{x:120},{y:96},{z:16},{objCellId:0x7d640104}])
    assert.equal(run({...p,...change}),false);
  for(const change of [{doorway:true},{lb:0x7d640104},{portal:1},{timeoutMs:100},{passage:true},{stitch:true}]) {
    assert.equal(run(p,[{...turn,...change},next,end]),false);
    assert.equal(run(p,[turn,{...next,...change},end]),false);
  }
  assert.equal(run(p,[turn,next]),false);
  assert.equal(run(p,[end]),false);
  assert.equal(run(p,legs,()=>undefined),false);
  assert.equal(run(p,legs,()=>[turn]),false);
  assert.equal(run(p,legs,()=>[],()=>({blocked:true})),false);
  assert.equal(run(p,legs,()=>[],()=>{throw Error("unloaded");}),false);
  assert.equal(run(p,legs,undefined,undefined,{...goal,kind:"scout"}),false);
});

test("replan a stalled intermediate step near Yaraq's scrivener on the way to another building",()=>{
  const p={objCellId:0x7d640035,x:149.07,y:99.77,z:16};
  const step={lb:p.objCellId,x:155,y:98,z:16,arriveM:1.6};
  const shop={kind:"shop",objCellId:0x7e640119,x:111.2,y:104.8,z:12,approachStep:step};
  assert.equal(staleShopStep(shop,p),true);
  const next=approachStep(p,{...shop,lb:0x7e640025},()=>16,shop);
  assert.equal(next.lb>>>16,0x7e64);
  for (const change of [{kind:"talk"},{replannedStep:true},{triedEntrance:step},{doorFrame:{}},
    {counter:{}},{entrance:p},{approachStep:{...step,portal:true}},{approachStep:null}])
    assert.equal(staleShopStep({...shop,...change},p),false);
  assert.equal(staleShopStep(shop,{...p,x:93}),false);
  assert.equal(staleShopStep(shop,{...p,objCellId:0x7d640104}),false);
});

test("a resupply waypoint inside a building can move to a reachable street without moving the vendor", () => {
  const from = { objCellId:0x33d90004,x:6.69,y:86.89,z:52 };
  const dest = { lb:0x32db001c,x:88.83,y:81.75,z:40,arriveM:1.6 };
  const step = approachStep(from, dest);
  const x = worldX(0x32d90000,0), y = worldY(0x32d90000,0);
  const square = [[172,144],[186,144],[186,162],[172,162]].map(([a,b]) => [x+a,y+b]);
  const walls = square.map((p,i) => [p,square[(i+1)%4]]);
  assert.equal(streetPlan(walls,from,step),null);
  const route = streetPlan(walls,from,step,()=>53,[],true);
  assert.ok(route?.length);
  let a = worldX(from.objCellId,from.x), b = worldY(from.objCellId,from.y);
  for (const leg of route) {
    const u = worldX(leg.lb,leg.x), v = worldY(leg.lb,leg.y);
    assert.equal(crossesWall(a,b,u-a,v-b,walls),false);
    a=u; b=v;
  }
  assert.ok(Math.hypot(a-x-step.x,b-y-step.y) <= 24);
  assert.equal(route.at(-1).z,53);
  assert.equal(route.at(-1).arriveM,step.arriveM);
  assert.deepEqual(streetPlan([],from,step,null,[],true),[step]);
  assert.equal(streetPlan(walls,from,step),null);
  const sealed = [[[x+180,y+106],[x+220,y+106]],[[x+180,y+64],[x+220,y+64]],
    [[x+180,y+64],[x+180,y+106]],[[x+220,y+64],[x+220,y+106]]];
  assert.equal(streetPlan(sealed,from,step,null,[],true),null);
});

test("an alternate entrance can require backing out of a street narrower than the coarse grid", () => {
  const id = 0xa9b40004, x = worldX(id,0), y = worldY(id,0);
  const target = {lb:id,x:111,y:65,z:12};
  const wall = (a,b,c,d) => [[x+a,y+b],[x+c,y+d]];
  for (const u of [95,96,97,98]) {
    const from = {objCellId:id,x:u,y:65,z:12};
    const walls = [wall(u-2,57,u-2,74),wall(u-2,74,108,74),wall(u+2,57,u+2,74)];
    const legs = streetPlan(walls,from,target,()=>12,[]);
    assert.ok(legs?.length && legs[0].y < 57);
    let a=x+u, b=y+65;
    for (const p of [...legs,target]) {
      assert.equal(crossesWall(a,b,x+p.x-a,y+p.y-b,walls),false);
      a=x+p.x; b=y+p.y;
    }
    assert.equal(streetPlan([...walls,wall(u-2,57,u+2,57)],from,target,()=>12,[]),null);
  }
});

test("a progressing 250 m report uses short street legs and preserves the final interaction",()=>{
  const from={objCellId:0x7f660019,x:74,y:14,z:20};
  const end={lb:0x7e65001a,x:74,y:45,z:14,arriveM:1.6};
  const guard={kind:"talk",contract:{contact:33805,report:true}};
  const metres=(p,q)=>Math.hypot(worldX(p.objCellId,p.x)-worldX(q.lb,q.x),
    worldY(p.objCellId,p.y)-worldY(q.lb,q.y));
  for (const goal of [guard,{kind:"give",trade:{trophy:10844}},{kind:"shop"},{kind:"revisit"}]) {
    let pose=from;
    for(let i=0;i<3;i++) {
      const step=approachStep(pose,end,()=>16,goal);
      assert.ok(Math.abs(metres(pose,step)-72)<.01);
      pose={...step,objCellId:step.lb};
    }
    assert.ok(metres(pose,end)<40);
    assert.equal(approachStep(pose,end,()=>16,goal),undefined);
  }
  for(const kind of ["hunt","portal","give","talk","scout","retrace"])
    assert.equal(approachStep(from,end,()=>16,{kind}),undefined);
  for(const extra of [{lb:0x7e650101},{portal:true},{stitch:true},{timeoutMs:45000}])
    assert.equal(approachStep(from,{...end,...extra},()=>16,guard),undefined);
});

test("a mapped contract hunt can leave Shoushi without entering the shop in its path",()=>{
  const from={objCellId:0xdb560004,x:1.78125,y:72.41015625,z:20.005};
  const end={lb:0xdc58003b,x:172.55,y:52.23,z:16};
  const hunt={kind:"hunt",name:"Small Fledgling Mukkir",wcid:33804,assigned:true};
  const x=p=>worldX(p.lb ?? p.objCellId,p.x),y=p=>worldY(p.lb ?? p.objCellId,p.y);
  const ox=worldX(from.objCellId,0),oy=worldY(from.objCellId,0);
  const walls=[[[ox+8,oy+81],[ox+28,oy+81]],[[ox+28,oy+81],[ox+28,oy+99]]];
  assert.ok(crossesWall(x(from),y(from),x(end)-x(from),y(end)-y(from),walls));
  for (const extra of [{assigned:false},{guid:832}])
    assert.equal(approachStep(from,end,()=>20,{...hunt,...extra}),undefined);
  let pose=from;
  for(let i=0;i<10;i++) {
    const step=approachStep(pose,end,()=>20,hunt);
    const path=streetPlan(walls,pose,step||end,()=>20,[],!!step);
    assert.ok(path);
    if (!step) path.push(end);
    for(const p of path) {
      assert.equal(crossesWall(x(pose),y(pose),x(p)-x(pose),y(p)-y(pose),walls),false);
      pose={...p,objCellId:p.lb};
    }
    if (!step) break;
  }
  assert.equal(pose.objCellId,end.lb);
  assert.equal(pose.x,end.x);
});

test("a distant task across two seams can use a narrow street before reaching a blind corner",()=>{
  const id=0xda55002e, ox=worldX(id,0), oy=worldY(id,0);
  const from={objCellId:id,x:120.5,y:128.2,z:20};
  const guard={lb:0xdb560004,x:1.79,y:73.63,z:20};
  const wall=(a,b,c,d)=>[[ox+a,oy+b],[ox+c,oy+d]];
  const walls=[wall(0,168,159.5,168),wall(164.5,168,384,168)];
  for (const intermediate of [false,true]) {
    const target=intermediate ? approachStep(from,guard,()=>20) : guard;
    const path=streetPlan(walls,from,target,()=>20,[],intermediate);
    assert.ok(path?.length);
    if (intermediate) assert.deepEqual(path.at(-1),target);
    let x=ox+from.x, y=oy+from.y;
    for (const leg of intermediate?path:[...path,target]) {
      const u=worldX(leg.lb,leg.x), v=worldY(leg.lb,leg.y);
      assert.equal(crossesWall(x,y,u-x,v-y,walls),false);
      assert.ok(Math.hypot(u-x,v-y)<=40.01);
      x=u; y=v;
    }
    const sealed=[...walls,wall(159.5,168,164.5,168)];
    assert.equal(streetPlan(sealed,from,target,()=>20,[],intermediate),null);
  }
});

test("a pinned street departure can retreat out of a wedge but never through its sides or a seal",()=>{
  const id=0xda550038, ox=worldX(id,0), oy=worldY(id,0);
  const from={objCellId:id,x:144.48,y:186.94,z:20},guard={lb:0xdb560004,x:1.79,y:73.63,z:20};
  const wall=(a,b,c,d)=>[[ox+a,oy+b],[ox+c,oy+d]];
  const wedge=[wall(144,171,144,189),wall(144,189,145.1,188.8),wall(145.1,188.8,162,172)];
  const legs=streetPlan(wedge,from,guard,()=>20,[]);
  assert.ok(legs?.length && legs[0].y<from.y && legs[0].x>from.x);
  assert.ok(Math.hypot(legs[0].x-from.x,legs[0].y-from.y)<=8);
  let x=ox+from.x,y=oy+from.y;
  for (const p of [...legs,guard]) {
    const u=worldX(p.lb,p.x),v=worldY(p.lb,p.y);
    assert.equal(crossesWall(x,y,u-x,v-y,wedge),false);
    x=u;y=v;
  }
  for (const seal of [wall(144,171,162,172),wall(144,185,149,185)])
    assert.equal(streetPlan([...wedge,seal],from,guard,()=>20,[]),null);
});

test("a perimeter gate and an inset doorway can require different grid spacings on the same trip",()=>{
  const id=0x32d9003f,x=worldX(id,0),y=worldY(id,0);
  const from={objCellId:id,x:188,y:144,z:52};
  const target={lb:0x32d90036,x:158.64,y:126.26,z:56};
  const inward={lb:0x32d90117,x:160.74,y:126.26,z:56,doorway:true};
  const wall=(a,b,c,d)=>[[x+a,y+b],[x+c,y+d]];
  const walls=[wall(182,90,182,183),wall(157.8,112,157.8,125.8),wall(157.8,127.7,157.8,137),wall(157.8,137,177,137),wall(177,137,177,112),wall(177,112,157.8,112)];
  const legs=streetPlan(walls,from,target,null,[],false,null,inward);
  assert.equal(streetPlan(walls,from,target,null,[]),null);
  assert.ok(legs?.length>2 && legs.at(-1).x<157.8);
  let a=x+from.x,b=y+from.y;
  for(const p of [...legs,target]) {
    assert.equal(crossesWall(a,b,x+p.x-a,y+p.y-b,walls),false);
    a=x+p.x;b=y+p.y;
  }
  const closed=[...walls,wall(157.8,125.8,157.8,127.7)];
  assert.equal(streetPlan(closed,from,target,null,[],false,null,inward),null);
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

test("a productive withdrawal rest can wait for the next HP tick only on an immediate continuation",()=>{
  for (const mode of ["rest","dry","slow","late","drift","task","trade","attack","lock","kit","gain","expired","other"]) {
    const {c,m}=rangeFixture();
    c.stats.level=23;
    const hp=c.stats.vitals[1]={current:54,max:130};
    c.research.vitals={healthRest:{}};
    c.bot={host:{nearbyRangeM:60},combat:{underAttack:()=>false}};
    m.withdrawing=true;
    m.healthRestStudy={lying:{n:33,rate:mode==="slow"?2:7}};
    c.goal={...pose,kind:"recover",key:"recover::field",initialHp:mode==="dry"?54:47,start:c.now-30486};
    const w=fieldWithdrawal(c);
    assert.equal(w.observe(pose,hp,true,true,[]),mode!=="dry");
    c.goal={...c.goal,initialHp:54,start:c.now+(mode==="late"?3100:0)};
    if(mode==="other")c.goal.key="recover::stamina";
    if(mode==="drift")c.goal.x+=3;
    if(mode==="task")m.assignment={};
    if(mode==="trade")m.pending={};
    if(mode==="lock")c.bot.combat.locked=12;
    if(mode==="attack")c.bot.combat.underAttack=()=>true;
    m.elapsed+=mode==="expired"?8000:3499;
    const keep=mode==="rest" || mode==="gain";
    assert.equal(w.observe(pose,hp,true,mode!=="kit",[]),keep,mode);
    if(!keep)continue;
    m.elapsed+=2400;
    if(mode==="gain")hp.current++;
    assert.equal(w.observe(pose,hp,true,true,[]),true,mode);
    m.elapsed+=2200;
    assert.equal(w.observe(pose,hp,true,true,[]),mode==="gain",mode);
  }
});

test("a depleted pilot finishing a withdrawal can start the supply rest without leaving the safe spot",()=>{
  for (const mode of ["stay","no-scan","enemy","short","dry","slow","moving","unknown","attack",
    "trade","no-quote","no-town","kit","busy","cooldown","no-gap","arriving","damage","recovered"]) {
    const {c,m,events}=rangeFixture();
    const hp=c.stats.vitals[1]={current:54,max:97};
    c.stats.level=17;
    c.bot={host:{nearbyRangeM:mode==="short"?35:60},combat:{underAttack:()=>mode==="attack"}};
    c.research={vitals:{healthRest:{}},creatureLevels:{8:mode==="no-gap"?16:8,44:15},
      dungeons:{network:{towns:mode==="no-town"?[]:[{shops:[{}]}]}}};
    c.goal={...pose,kind:"recover",key:"recover::field",initialHp:mode==="dry"?53:51,
      start:c.now-(mode==="unknown"?6000:26000)};
    m.withdrawing=true;
    m.healthRestStudy={lying:{n:7,rate:mode==="slow"?2:6.35}};
    m.markets={vendor:{blocked:1,failedAt:c.now-300000,quote:{kitCost:mode==="no-quote"?0:14}}};
    if (mode==="cooldown") m.supplyRestAfter=c.now+1000;
    if (mode==="trade") m.pending={};
    if (mode==="busy") m.assignment={};
    if (mode==="moving") c.goal.x+=3;
    const w=fieldWithdrawal(c),enemy={...pose,kind:"creature",x:pose.x+40};
    w.observe(pose,hp,true,mode!=="kit",mode==="no-scan"?undefined:mode==="enemy"?[enemy]:[]);
    const start=["stay","arriving","damage","recovered"].includes(mode);
    assert.equal(!!m.supplyRest?.settled,start,mode);
    if (!start) continue;
    assert.equal(m.supplyRest.until,c.now+150000);
    assert.equal(events.find(e=>e.type==="supply-rest").continuing,true);
    m.elapsed+=1000;
    if (mode==="damage") hp.current--;
    if (mode==="recovered") hp.current=79;
    w.observe(pose,hp,true,true,mode==="arriving"?[enemy]:[]);
    assert.equal(!!m.supplyRest,mode==="stay",mode);
  }
});

test("a late productive supply rest can continue once at the same quiet spot",()=>{
  for (const mode of ["quiet","low","early","slow","short","kit","past","no-history",
      "hit","drift","new","unknown","trade","danger","restored","empty","range","repeat"]) {
    const {c,events,memory:m}=fixture();
    const hp={current:48,max:95};
    c.stats={level:16,vitals:{1:hp,3:{current:130,max:140}}};
    c.bot={combat:{underAttack:()=>false},host:{nearbyRangeM:60,snap:{combatMode:1}}};
    c.pack=()=>({kitUses:mode==="kit"?1:0});
    m.withdrawing=true;
    m.healthRestStudy={lying:{n:mode==="no-history"?1:7,rate:mode==="slow"?4:6.35}};
    m.supplyRest={until:mode==="early"?200000:mode==="past"?130000:150000};
    m.supplyRestAfter=900000;
    const w=fieldWithdrawal(c),r=fieldRest(c);
    c.finish=outcome=>{r.finish(c.goal,outcome);c.goal=undefined;};
    m.elapsed=100000;
    r.observe(pose,[],true);
    m.elapsed+=6000;
    c.goal={...r.option(pose),start:c.now};
    assert.equal(c.goal.kind,"recover");
    hp.current=mode==="low"?50:52;
    m.elapsed+=mode==="short"?10000:30000;
    r.observe(pose,[],true);
    if (mode==="short") c.finish("success");
    const extend=!["low","early","slow","short","kit","past","no-history"].includes(mode);
    assert.equal(!!m.supplyRest.settled,extend,mode);
    assert.equal(m.supplyRestAfter,900000);
    if (!extend) continue;
    const end=c.now+150000;
    assert.equal(m.supplyRest.until,end);
    m.elapsed+=20000;
    const here=mode==="drift"?{...pose,x:pose.x+3}:pose;
    if(mode==="hit")hp.current--;
    if(mode==="trade")m.pending={kind:"buy"};
    if(mode==="danger")c.bot.combat.underAttack=()=>true;
    if(mode==="restored")hp.current=77;
    if(mode==="range")c.bot.host.nearbyRangeM=30;
    const live=mode==="unknown"?undefined:mode==="new"?[{...pose,kind:"creature",x:34}]:[];
    const keep=["quiet","repeat"].includes(mode);
    w.observe(here,hp,true,mode!=="empty",live);
    assert.equal(!!m.supplyRest,keep,mode);
    if(!keep)continue;
    if(mode==="repeat"){
      m.elapsed=end-40000;
      c.goal={...r.option(pose),start:c.now};
      m.elapsed+=30000;
      hp.current+=5;
      r.observe(pose,[],true);
      assert.equal(m.supplyRest.until,end);
      assert.equal(events.filter(e=>e.type==="supply-rest-settled").length,1);
    }
    m.elapsed=end;
    w.observe(pose,hp,true,true,[]);
    assert.equal(m.supplyRest,undefined);
  }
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

test("an empty kit reserve can use ACC health rest advice without importing a stamina multiplier", () => {
  const {c,memory:m}=fixture(),keys=[];
  c.research.vitals={healthRest:{refs:["health"]}};
  c.pack=()=>({kitUses:0});
  c.bot={host:{snap:{combatMode:1},TryGetPlayerPoseLive:()=>({isOnGround:true}),
    s:{canJumpNow:()=>true,handleKeyAction:(key,down)=>keys.push([key,down])}}};
  const study=postureStudy(c,{castArbitrationDiag:()=>0});
  const step=(safe,change)=>{
    study.observe(false,true);
    const goal={start:c.now,initialHp:35};
    study.begin(goal);
    for(let i=0;i<30;i++) { m.elapsed+=1000; study.observe(goal,safe); }
    return study.finish(goal,"success",change);
  };
  assert.equal(step(false,5).inputMeasured,false);
  assert.equal(m.healthRestStudy.lying.n,0);
  assert.deepEqual(step(true,7),{requested:"lying",inputMeasured:true,verifiedMs:0});
  assert.deepEqual(keys.slice(-4),[[0x10000097,true],[0x10000097,false],[0x10000094,true],[0x10000094,false]]);
  assert.deepEqual(m.healthRestStudy.lying,{n:1,rate:7});
  assert.equal(step(true,2).requested,"standing");
  assert.equal(m.healthRestStudy.standing.rate,2);
  assert.equal(m.staminaStudy,undefined);
  assert.equal(m.restStudy,undefined);
});

test("a missed posture reports the last live obstacle without recording a trial or replacing an input",()=>{
  const {c,memory:m}=fixture(),keys=[];
  let ready=false;
  c.research.vitals={rest:{refs:["regen"]}};
  c.bot={host:{snap:{combatMode:1},TryGetPlayerPoseLive:()=>({isOnGround:true}),
    s:{canJumpNow:()=>ready,handleKeyAction:id=>keys.push(id)}}};
  const study=postureStudy(c,{castArbitrationDiag:()=>0});
  const goal={start:c.now,initialStamina:20};
  study.observe(goal,false);
  study.begin(goal);
  assert.equal(goal.postureHold,"clearance");
  study.observe(goal,true);
  study.begin(goal);
  assert.equal(goal.postureHold,"movement");
  ready=true;
  m.elapsed+=4000;
  study.begin(goal);
  assert.equal(goal.postureHold,"movement");
  assert.equal(study.finish(goal,"success",12),undefined);
  assert.equal(m.staminaStudy,undefined);
  assert.deepEqual(keys,[]);
  const next={start:c.now,initialStamina:32};
  study.begin(next);
  assert.equal(next.postureHold,undefined);
  study.observe(next,false);
  assert.equal(next.postureHold,"clearance");
  assert.equal(study.finish(next,"success",12).inputMeasured,false);
});

test("an unconfirmed rest input can measure net stamina without claiming a verified posture", () => {
  const { c,memory:m } = fixture(), keys = [];
  let onGround = true, ready = true, word = 0;
  c.research.vitals = { rest:{ refs:["regen"] } };
  c.bot = { host:{ snap:{ combatMode:1 }, TryGetPlayerPoseLive:()=>({isOnGround:onGround}),
    s:{ canJumpNow:()=>ready, handleKeyAction:(id,down)=>keys.push([id,down]) } } };
  const study = postureStudy(c, { castArbitrationDiag:()=>word });
  const trial = (change,condition,seconds=20) => {
    study.observe(false,true);
    const goal = { start:c.now,initialStamina:20 };
    study.begin(goal);
    for (let i=1; i<=seconds; i++) {
      m.elapsed += 1000;
      if (i === 3 && condition === "movement") word = 0x20;
      if (i === 3 && condition === "seen") word = (0x14 << 16) | 0x30;
      study.observe(goal,condition !== "unsafe");
    }
    const result = study.finish(goal,"success",change);
    word = 0;
    return result;
  };
  onGround=false;
  assert.equal(trial(9),undefined);
  onGround=true;
  ready=false;
  assert.equal(trial(9),undefined);
  ready=true;
  assert.equal(trial(8,null,12).inputMeasured,false);
  const early = trial(9,null,16);
  assert.equal(early.requested,"standing");
  assert.equal(early.inputMeasured,true);
  assert.equal(m.staminaStudy.standing.n,1);
  assert.deepEqual(keys,[]);
  assert.equal(trial(0,"unsafe").inputMeasured,false);
  assert.deepEqual(keys.splice(0),[[0x10000097,true],[0x10000097,false],[0x10000094,true],[0x10000094,false]]);
  assert.equal(trial(15,"movement").inputMeasured,false);
  assert.deepEqual(keys.splice(0),[[0x10000097,true],[0x10000097,false]]);
  const input = trial(12);
  assert.deepEqual(input,{requested:"lying",inputMeasured:true,verifiedMs:0});
  assert.equal(trial(12).requested,"standing");
  assert.equal(trial(13,"seen").verifiedMs,17000);
  assert.equal(m.staminaStudy.lying.n,2);
  assert.equal(trial(12).requested,"standing");
  assert.equal(trial(12).requested,"standing");
  assert.equal(m.restStudy,undefined);
});

test("a depleted traveller can stand outside weak awareness after a sustained search",()=>{
  for (const mode of ["clear","passive","advanced","unknown","short","closing","arriving","close","crowd",
    "hungry","busy","under-attack","kitless","recovered","task","planned","range"]) {
    const {c,memory:m}=fixture();
    const pressed=[];
    c.stats={level:22,vitals:{1:{current:105,max:124},3:{current:mode==="recovered"?48:20,max:176}}};
    c.research.creatureLevels={4109:8,216:8,1614:15,19257:8,16:8};
    c.pack=()=>({kitUses:mode==="kitless"?0:24});
    c.bot={combat:{locked:0,underAttack:()=>mode==="under-attack"},
      host:{nearbyRangeM:mode==="range"?48:60,snap:{combatMode:1},s:{handleKeyAction:id=>pressed.push(id)}}};
    m.fatigue={start:c.now-(mode==="short"?1000:30000),before:19};
    if (mode==="planned") m.fatigue.dungeon=9;
    if (mode==="task") m.assignment={};
    if (mode==="busy") m.pending={};
    const mob={...pose,kind:"creature",guid:11,wcid:4109,name:"Carrion Shreth",x:pose.x+(mode==="close"?28:32)};
    if (mode==="passive") Object.assign(mob,{wcid:19257,name:"Drudge Skulker"});
    if (mode==="advanced") Object.assign(mob,{wcid:1614,name:"Jade Gromnie"});
    if (mode==="unknown") mob.name="Other";
    if (mode==="hungry") Object.assign(mob,{wcid:16,name:"Undead"});
    const live=Array.from({length:mode==="crowd"?4:1},(_,i)=>({...mob,guid:11+i}));
    const r=fieldRest(c);
    r.observe(pose,live,false);
    m.elapsed+=5500;
    r.observe(pose,live,false);
    const goal=r.option(pose);
    assert.equal(!!goal,["clear","passive","closing","arriving"].includes(mode),mode);
    if (!goal) continue;
    assert.equal(goal.lookout,1);
    c.goal={...goal,start:c.now,conserve:true};
    c.finish=reason=>{c.goal=null;assert.equal(reason,"superseded");};
    r.tick(c.goal);
    assert.deepEqual(pressed,[]);
    assert.equal(c.goal.postureTrial,undefined);
    if (mode==="closing") live[0].x-=2.1;
    if (mode==="arriving") live.push({...mob,guid:13});
    m.elapsed+=1000;
    r.observe(pose,live,false);
    assert.equal(!c.goal,mode==="arriving" || mode==="closing",mode);
  }
});

test("only a continuously observed weak perimeter permits a stamina posture trial",()=>{
  const original=globalThis.__hbSceneWasm;
  try {
    globalThis.__hbSceneWasm={castArbitrationDiag:()=>0};
    for (const mode of ["clear","close","crowd","unknown","strong","low","hurt","task","walk","change",
        "missing","short","later","attack","approach","dungeon","supply","standing"]) {
      const {c,memory:m}=fixture(), pressed=[];
      c.stats={level:22,vitals:{1:{current:mode==="hurt"?90:119,max:124},3:{current:20,max:176}}};
      c.research.creatureLevels={4109:8,1614:15};
      c.research.vitals={rest:true};
      c.pack=()=>({kitUses:mode==="low"?5:6});
      c.bot={combat:{locked:0,underAttack:()=>false},
        host:{nearbyRangeM:mode==="short"?55:60,snap:{combatMode:1},
          TryGetPlayerPoseLive:()=>({isOnGround:true}),
          s:{canJumpNow:()=>true,handleKeyAction:id=>pressed.push(id)}}};
      m.fatigue={start:c.now-30000,before:19,early:true};
      m.staminaStudy={standing:{n:mode==="standing"?0:1,rate:12},lying:{n:0}};
      if (mode==="dungeon")m.fatigue.dungeon=9;
      if (mode==="supply")m.fatigue.supplier="kit";
      if (mode==="task")m.assignment={};
      const mob={...pose,kind:"creature",guid:11,wcid:4109,name:"Carrion Shreth",x:pose.x+(mode==="close"?48:55)};
      if(mode==="unknown")mob.name="Other";
      if(mode==="strong")Object.assign(mob,{wcid:1614,name:"Jade Gromnie"});
      const live=Array.from({length:mode==="crowd"?4:1},(_,i)=>({...mob,guid:11+i}));
      const r=fieldRest(c);
      for (let i=0;i<6;i++) {
        if(i)m.elapsed+=1000;
        if(i===3 && mode==="missing" || i===4 && mode==="missing")continue;
        if(i===4 && mode==="change")live[0].guid++;
        r.observe(mode==="walk" && i===2?{...pose,y:pose.y+3}:pose,live,false);
      }
      const goal=r.option(pose);
      if(mode==="task"){assert.ok(!goal);continue;}
      assert.ok(goal,mode);
      c.goal={...goal,start:c.now,conserve:true};
      c.finish=()=>{c.goal=null;};
      r.tick(c.goal);
      const ready=["clear","later","attack","approach","standing"].includes(mode);
      assert.equal(!!c.goal.postureTrial,ready,mode);
      assert.equal(!!pressed.length,ready && mode!=="standing",mode);
      if (!ready)continue;
      assert.equal(c.goal.distant,1);
      if(mode==="later")live.push({...mob,guid:13});
      if(mode==="approach")live[0].x-=3;
      if(mode==="attack")c.bot.combat.underAttack=()=>true;
      m.elapsed+=1000;
      const trial=c.goal.postureTrial;
      r.observe(pose,live,false);
      assert.equal(!!trial.invalid,["later","attack","approach"].includes(mode),mode);
    }
  } finally {
    if(original===undefined)delete globalThis.__hbSceneWasm;
    else globalThis.__hbSceneWasm=original;
  }
});

test("a stocked dungeon break can use measured lying inputs beyond two stationary passive neighbours",()=>{
  const original=globalThis.__hbSceneWasm;
  try {
    globalThis.__hbSceneWasm={castArbitrationDiag:()=>0};
    for(const mode of ["still","approach","lost","aggressive","crowd","close","unknown","moved",
      "no-proof","slow","earlier","expired","hurt","pressure","vitae","low","depleted","short-scan"]) {
      const {c,memory:m}=fixture(),pressed=[];
      m.elapsed=10000;
      c.stats={level:23,vitals:{1:{current:mode==="hurt"?110:128,max:128},
        3:{current:mode==="depleted"?25:59,max:183}}};
      c.research.creatureLevels={19257:8,19258:8,7:8};
      c.research.vitals={rest:{refs:["attributes-vitals-20261103h-58"]}};
      c.health={pressure:mode==="pressure"?.56:.51,deficit:2,vitae:mode==="vitae"?{}:undefined};
      c.pack=()=>({kitUses:mode==="low"?5:46});
      c.bot={combat:{locked:0,underAttack:()=>false},
        host:{nearbyRangeM:mode==="short-scan"?55:60,snap:{combatMode:1},
          TryGetPlayerPoseLive:()=>({isOnGround:true}),
          s:{canJumpNow:()=>true,handleKeyAction:id=>pressed.push(id)}}};
      m.fatigue={start:c.now,before:59,dungeon:315,target:144};
      m.dungeons={preparation:{start:mode==="earlier"?0:c.now,until:c.now+(mode==="expired"?4000:170000)}};
      m.staminaStudy={standing:{n:3,rate:11.8},lying:{n:mode==="no-proof"?1:3,rate:mode==="slow"?14:36.84}};
      const live=[
        {...pose,kind:"creature",guid:11,wcid:mode==="aggressive"?7:19257,
          name:"Drudge Skulker",x:pose.x+(mode==="close"?48:58.5)},
        {...pose,kind:"creature",guid:12,wcid:19258,name:"Drudge Slinker",x:pose.x+57}
      ];
      if(mode==="unknown") live[0].name="Other";
      if(mode==="crowd") live.push({...live[1],guid:13});
      const r=fieldRest(c);
      for(let i=0;i<=5;i++) {
        if(i) m.elapsed+=1000;
        if(i===3 && mode==="moved") live[0].x-=3;
        r.observe(pose,live,false);
      }
      const goal=r.option(pose);
      if (mode==="close") {
        assert.equal(goal,undefined);
        assert.equal(pressed.length,0);
        continue;
      }
      assert.equal(goal?.reserve,144,mode);
      c.goal={...goal,start:c.now};
      r.tick(c.goal);
      const ready=["still","approach","lost"].includes(mode);
      assert.equal(c.goal.postureTrial?.choice,ready?"lying":undefined,mode);
      assert.equal(pressed.length,ready?2:0,mode);
      if (!ready) continue;
      assert.equal(c.goal.distant,2);
      if(mode==="approach")live[1].x-=3;
      if(mode==="lost")delete m.dungeons.preparation;
      m.elapsed+=1000;
      r.observe(pose,live,false);
      assert.equal(!!c.goal.postureTrial.invalid,mode!=="still",mode);
      assert.equal(pressed.length,mode==="still"?2:4,mode);
      assert.equal(m.fatigue.target,144);
    }
  } finally {
    if(original===undefined)delete globalThis.__hbSceneWasm;
    else globalThis.__hbSceneWasm=original;
  }
});

test("a recent incomplete kill task can rest after a withdrawal without losing its quota",()=>{
  for (const test of ["rest","done","pending","locked","quest","stale","dead","healthy","none","cooling"]) {
    const {c,memory:m,events}=fixture();
    const st={current:test==="healthy"?70:26,max:209};
    c.stats={level:28,vitals:{1:{current:143,max:145},3:st}};
    c.bot={combat:{locked:test==="locked",underAttack:()=>false},host:{nearbyRangeM:60,snap:{combatMode:1}}};
    m.assignment={subject:"Local",progress:test==="done"?15:test==="none"?0:13,count:15,
      deaths:m.metrics.deaths+(test==="dead"?1:0),last:c.now-(test==="stale"?61000:12000)};
    if (test==="pending") m.pending={};
    if (test==="quest") c.goal={quest:"accept:Local"};
    if (test==="cooling") m.cooldown["recover::stamina"]=c.now+10000;
    const f=fieldFatigue(c),rest=fieldRest(c);
    assert.equal(f.observe(pose,[]),test==="rest",test);
    if (test!=="rest") continue;
    assert.equal(events.at(-1).remaining,2);
    rest.observe(pose,[],false);
    assert.equal(rest.settle(pose,{kind:"scout"}),true);
    m.elapsed+=5500;
    rest.observe(pose,[],false);
    assert.equal(rest.option(pose).reserve,84);
    assert.equal(m.assignment.progress,13);
    m.assignment.progress=15;
    assert.equal(f.observe(pose,[]),false);
    assert.equal(m.fatigue,undefined);
    assert.equal(m.assignment.progress,15);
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

test("recall requires a distant, immobile, exhausted traveller taking continuing damage", () => {
  function run({step=0, last=10, loss=2, stamina=1, home=120, hold, locks=0, patch={}}={}) {
    const {c, memory:m}=fixture();
    const hp={current:85,max:100};
    c.stats={vitals:{1:hp,3:{current:stamina,max:100}}};
    Object.assign(m,{returnPoint:{...pose,x:pose.x+home}},patch);
    const check=trappedTraveller(c);
    for (let i=0;i<=10;i++) {
      c.bot={combat:{locked:i<locks}};
      m.elapsed=i*2000;
      hp.current=85-Math.min(i,last)*loss;
      const result=check({...pose,x:pose.x+step*i},i!==hold);
      if (i===10) return result;
      assert.equal(result,undefined);
    }
  }
  assert.deepEqual(run(),{stalledMs:20000,lost:20,hp:65,stamina:1});
  assert.deepEqual(run({locks:10}),run());
  assert.equal(run({locks:11}),undefined);
  for (const settings of [{step:.2},{last:4,loss:5},{last:1,loss:30},{stamina:8},{home:60},
      {hold:6},{patch:{recallAfter:40000}},{patch:{pending:{}}},{patch:{assignment:{}}},
      {patch:{returnPoint:null}}])
    assert.equal(run(settings),undefined);
});

test("an outdoor tower roof is not a street exit and short walks on it need a separate recovery",()=>{
  const p={objCellId:0xaab3000c,x:33.5,y:80.5,z:124.8};
  const {c,memory:m}=fixture();
  const host={s:{terrainHeightAt:()=>116},nearbyRangeM:60};
  const goal={kind:"leave",z:116};
  assert.ok(elevatedExit(host,p,goal));
  assert.equal(elevatedExit(host,p,{...goal,z:p.z}),false);
  assert.equal(elevatedExit({},p,goal),false);
  c.bot={host,combat:{underAttack:()=>false}};
  c.stats={vitals:{1:{current:73,max:73}}};
  const xy=x=>[170*192+x,179*192+84];
  Object.assign(m,{elapsed:120000,progress:0,returnPoint:{...p,x:p.x+150,at:0},
    roaming:{recent:Array.from({length:14},(_,i)=>({at:55000+5000*i,xy:xy(i%2?39:33)}))}});
  for (let i=0;i<3;i++) m.places["scout::"+i]={outcome:"blocked",at:75000+i*16000};
  const check=(live=[])=>elevatedStall(c,p,live);
  assert.equal(check()?.elevated,true);
  assert.equal(check([{...p,kind:"creature"}]),undefined);
  host.s.terrainHeightAt=()=>124;
  assert.equal(check(),undefined);
  host.s.terrainHeightAt=()=>116;
  m.roaming.recent[6].xy=xy(48);
  assert.equal(check(),undefined);
  m.roaming.recent[6].xy=xy(36);
  assert.ok(check());
  delete m.places["scout::0"];
  assert.equal(check(),undefined);
});

test("a resupply trip leaves a separate escape for a pinned healer under repeated fire",()=>{
  const sample=({moved=false,stamina=20,rescueAfter=0,locked=false,failed=false}={})=>{
    const {c,memory:m}=fixture();
    const hp={current:110,max:115};
    c.stats={level:20,vitals:{1:hp,3:{current:stamina,max:168}}};
    c.bot={combat:{locked}};
    Object.assign(m,{returnPoint:{...pose,x:pose.x+150},recallAfter:600000,rescueAfter});
    if(failed) m.cooldown.recall=25000;
    const check=trappedTraveller(c);
    let result;
    for(const [i,value] of [110,103,95,111,99,90,109].entries()){
      hp.current=value;
      m.elapsed=i*3000;
      result=check({...pose,x:pose.x+(moved?i:0)},true);
    }
    return result;
  };
  assert.deepEqual(sample(),{stalledMs:18000,lost:2,damage:36,hp:109,stamina:20});
  for(const settings of [{moved:true},{locked:true},{stamina:60},{rescueAfter:25000},{failed:true}])
    assert.equal(sample(settings),undefined);
});

test("severe damage while pinned with no kit can trigger recall between locks with stamina left", () => {
  const replay=({moved=0,locked=0,kitless=true,end=51,pending=false}={})=>{
    const {c,memory:m}=fixture();
    const hp={current:84,max:105};
    c.stats={level:18,vitals:{1:hp,3:{current:65,max:152}}};
    m.returnPoint={...pose,x:pose.x+120};
    const observe=trappedTraveller(c);
    c.bot={combat:{locked:1}};
    for (const [at,value] of [[0,84],[3000,80],[6000,70],[9000,end]]) {
      m.elapsed=at;hp.current=value;
      assert.equal(observe(pose,true,kitless),undefined);
    }
    c.bot.combat.locked=locked;
    m.elapsed=9250;
    if (pending) m.pending={};
    return observe({...pose,x:pose.x+moved},true,kitless);
  };
  assert.deepEqual(replay(),{stalledMs:9250,lost:33,hp:51,stamina:65,kitless:true});
  for (const options of [{moved:1},{locked:1},{kitless:false},{end:60},{pending:true}])
    assert.equal(replay(options),undefined);
});

test("a sustained rapid decline clears early with headroom to finish the walk", () => {
  function drain(current, delay, from = 44) {
    const { c, memory:m, events } = fixture();
    const stamina = { current:from, max:198 };
    c.stats = { vitals: { 1:{ current:131, max:136 }, 3:stamina } };
    const fatigue = fieldFatigue(c);
    assert.equal(fatigue.observe(pose),false);
    m.elapsed += delay;
    stamina.current = current;
    return { started:fatigue.observe(pose), m, stamina, fatigue, events };
  }
  // Sanamar field samples, before the last two engagements at 20/198.
  const { started, m, stamina, fatigue, events } = drain(29,15500);
  assert.ok(started && m.fatigue.early && events.at(-1).early);
  m.elapsed += 1000;
  stamina.current=41;
  assert.equal(fatigue.observe(pose),true);
  stamina.current=60;
  assert.equal(fatigue.observe(pose),false);
  assert.equal(drain(29,3000).started,false);
  assert.equal(drain(34,19000).started,false);
  assert.equal(drain(34,20001,60).started,false);
  assert.equal(drain(55,13000,90).started,false);
});

test("rapid stamina loss under attack prepares a retreat before the next corpse or pull",()=>{
  const replay=({current=54,locked=77,delay=10000,prior=65,level=14,quest}={})=>{
    const {c,memory:m,events}=fixture();
    const st={current:prior,max:123};
    c.stats={level,vitals:{1:{current,max:83},3:st}};
    c.bot={combat:{locked}};
    c.goal={kind:"revisit",quest};
    const fatigue=fieldFatigue(c);
    fatigue.observe(pose);
    st.current=40;
    m.elapsed+=delay;
    if(!fatigue.observe(pose)) return;
    assert.equal(fatigue.clearing(),false);
    assert.equal(events.at(-1).stressed,true);
    assert.equal(m.fatigue.target,50);
    m.elapsed+=4000;
    st.current=35;
    c.bot.combat.locked=0;
    assert.ok(fatigue.observe(pose) && fatigue.clearing());
    st.current=49;
    assert.ok(fatigue.observe(pose));
    st.current=50;
    assert.equal(fatigue.observe(pose),false);
    return true;
  };
  assert.ok(replay());
  for(const change of [{current:66},{locked:0},{delay:4000},{delay:15000},{prior:60},{level:8},{quest:"visit"}])
    assert.equal(replay(change),undefined);
});

test("an early stamina retreat keeps its first step through a heal and a confirmed kill", () => {
  const {c,memory:m}=fixture();
  const st={current:106,max:211}, combat={locked:7,kills:3};
  c.stats={level:28,vitals:{1:{current:93,max:141},3:st}};
  c.bot={kernel:{action:"Combat"},router:{state:"IDLE"},combat};
  const f=fieldFatigue(c);
  assert.equal(f.observe(pose),false);
  m.elapsed+=9000;
  st.current=57;
  assert.ok(f.observe(pose) && !f.clearing());
  combat.kills++;
  combat.locked=0;
  st.current=48;
  assert.ok(f.clearing());
  c.goal={kind:"scout",conserve:true};
  c.bot.kernel.action="Supplies";
  for(let i=0;i<6;i++) {
    m.elapsed+=500;
    f.observe(pose);
  }
  st.current=30;
  c.bot.kernel.action="Progression";
  m.elapsed+=1500;
  assert.ok(f.observe(pose) && f.clearing());
  m.elapsed+=3000;
  assert.equal(f.clearing(),false);
  combat.locked=8;
  assert.equal(f.clearing(),false);
  combat.locked=0;
  assert.equal(f.clearing(),false);
  combat.kills++;
  assert.ok(f.clearing());
  m.elapsed+=4000;
  assert.equal(f.clearing(),false);
  m.fatigue.surface=true;
  combat.kills++;
  assert.equal(f.clearing(),false);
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

test("a short supplies pause preserves the remaining retreat, repeated stationary heals cannot keep it", () => {
  const { c, memory:m } = fixture();
  c.stats = { vitals: { 1:{ current:65, max:83 }, 3:{ current:5, max:123 } } };
  c.bot = { kernel:{action:"Progression"}, router:{state:"WALK"}, combat:{locked:0} };
  const fatigue=fieldFatigue(c);
  assert.ok(fatigue.observe(pose) && fatigue.clearing());
  c.goal={kind:"scout",conserve:true};
  const moved={...pose,x:pose.x+19};
  m.elapsed+=3900;
  fatigue.observe(moved);
  c.bot.router.state="IDLE";
  c.bot.kernel.action="Supplies";
  for(let i=0;i<7;i++) {
    m.elapsed+=500;
    fatigue.observe(moved);
  }
  m.elapsed+=1000;
  c.bot.router.state="WALK";
  c.bot.kernel.action="Progression";
  fatigue.observe(moved);
  assert.ok(fatigue.clearing());
  c.bot.kernel.action="Supplies";
  for(let i=0;i<6;i++) {
    m.elapsed+=500;
    fatigue.observe(moved);
  }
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

test("fatigue can finish a quiet break it found near its timeout, once", () => {
  const { c, memory: m, events } = fixture();
  c.stats = { vitals: { 1: { current: 102, max: 130 }, 3: { current: 3, max: 189 } } };
  const fatigue = fieldFatigue(c);
  assert.ok(fatigue.observe(pose));
  m.elapsed += 87000;
  c.goal = { kind:"recover", key:"recover::stamina", start:m.elapsed };
  m.elapsed += 5000;
  assert.ok(fatigue.observe(pose));
  m.elapsed += 15000;
  assert.equal(fatigue.observe(pose),false);
  assert.equal(events.at(-1).reason,"timeout");
});

test("a short interrupted preparation can sample another quiet spot once within its own clock",()=>{
  for (const mode of ["retry","surface","hit","spent","attack","late","long","drink","other","absent","clock","dry"]) {
    const {c,memory:m,events}=fixture();
    const st={current:78,max:211},hp={current:142,max:146};
    c.stats={level:28,vitals:{1:hp,3:st}};
    let attack=false;
    c.bot={host:{nearbyRangeM:60,snap:{combatMode:1}},combat:{underAttack:()=>attack},kernel:{}};
    m.fatigue={start:0,before:64,target:166,...(mode==="surface"?{surface:true}:{dungeon:7})};
    const rest=fieldRest(c);
    c.finish=outcome=>{rest.finish(c.goal,outcome);c.goal=null;};
    const begin=()=>{
      rest.observe(pose,[],false);
      m.elapsed+=4999;
      rest.observe(pose,[],false);
      assert.equal(rest.option(pose),undefined,mode);
      m.elapsed++;
      rest.observe(pose,[],false);
      return rest.option(pose);
    };
    m.elapsed=mode==="late"?58000:44751;
    c.goal={...begin(),start:c.now,conserve:true};
    assert.equal(c.goal.reserve,166);
    m.elapsed+=mode==="long"?5000:1449;
    if(mode==="hit")hp.current--;
    if(mode==="spent")st.current--;
    if(mode==="drink")m.pending={};
    attack=mode==="attack";
    if(mode==="dry")c.finish("dry");
    else rest.observe(pose,[{...pose,kind:"creature"}],false);
    assert.equal(c.goal,null);
    const expected=["retry","surface","other","absent","clock"].includes(mode);
    assert.equal(!!events.at(-1).retry,expected,mode);
    attack=false;
    delete m.pending;
    if(mode==="other")m.fatigue={start:c.now,target:166,dungeon:7};
    if(mode==="absent")delete m.fatigue;
    if(mode==="clock")m.elapsed=76000;
    const next=begin();
    assert.equal(!!next,mode==="retry" || mode==="surface",mode);
    if (!next)continue;
    assert.equal(m.fatigue.start,0);
    c.goal={...next,start:c.now,conserve:true};
    m.elapsed+=1000;
    rest.observe(pose,[{...pose,kind:"creature"}],false);
    assert.equal(!!events.at(-1).retry,false);
    assert.equal(begin(),undefined);
  }
});

test("repeated exhaustion uses a clear spot for at most two productive rests", () => {
  for (const state of ["once","again","travel","dry","late","hit"]) {
    const {c,memory:m,events}=fixture();
    const st={current:5,max:150}, hp={current:92,max:100};
    c.stats={vitals:{1:hp,3:st}};
    c.bot={host:{nearbyRangeM:60,snap:{combatMode:1}},combat:{underAttack:()=>false},kernel:{}};
    const fatigue=fieldFatigue(c),rest=fieldRest(c);
    c.finish=outcome=>{rest.finish(c.goal,outcome);c.goal=null;};
    if (state==="travel") m.prospects={open:{restAt:0}};
    else if (state!=="once") m.lastFatigue=0;
    m.elapsed=10000;
    assert.ok(fatigue.observe(pose));
    rest.observe(pose,[],false);
    m.elapsed+=state==="late"?46000:5000;
    rest.observe(pose,[],false);
    const option=rest.option(pose);
    assert.equal(m.fatigue.target,undefined);
    if (state==="once" || state==="late") {
      assert.equal(option.reserve,undefined);
      continue;
    }
    assert.equal(option.reserve,60);
    c.goal={...option,start:c.now,conserve:true};
    rest.tick(c.goal);
    assert.equal(m.fatigue.target,60);
    m.elapsed+=20000;
    if (state!=="dry") st.current=35;
    if (state==="hit") hp.current--;
    fatigue.observe(pose);
    rest.observe(pose,[],false);
    assert.equal(c.goal,null);
    if (state==="dry" || state==="hit") {
      assert.equal(m.fatigue.target,undefined);
      assert.ok(m.cooldown["recover::stamina"]>c.now);
      continue;
    }
    assert.ok(fatigue.observe(pose));
    m.elapsed+=5000;
    rest.observe(pose,[],false);
    c.goal={...rest.option(pose),start:c.now,conserve:true};
    assert.equal(c.goal.reserve,60);
    rest.tick(c.goal);
    m.elapsed+=20000;
    st.current=52;
    rest.observe(pose,[],false);
    assert.equal(c.goal,null);
    assert.equal(fatigue.observe(pose),false);
    assert.equal(events.at(-1).fieldBreaks,2);
  }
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
  const critical = { ...rest, critical: true, test: { parked: true } };
  assert.deepEqual(retreatOptions([west, healer, critical], start, []), [critical, healer, west]);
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
  assert.equal(fieldRange(24,pose,target,null,false,true),4);
  assert.equal(fieldRange(2,pose,null,null,false,true),2);
  assert.equal(fieldRange(24,pose,{...target,kind:"revisit"}),5);
  assert.equal(fieldRange(2,pose,target),2);
  assert.equal(fieldRange(24,{...pose,objCellId:0xabcd0101},target),3.5);
});

test("a shop without an entrance cannot take every walk out of a town loop",()=>{
  const m=freshMemory(1),from={...pose,objCellId:0x7e640013,x:64,y:61,z:14.66};
  const shop={kind:"shop",priority:145,wcid:20216,objCellId:0x7d640167,x:162.95,y:110.6,z:19.2,distance:106};
  const back={...from,kind:"revisit",score:180};
  const inner={...from,kind:"scout",x:40,score:56,distance:24};
  const outer={...inner,x:112,distance:48,score:50};
  const center=[126*192+35,100*192+61];
  m.elapsed=10000;
  m.roaming={departing:true,center,path:[{xy:center,at:0}]};
  for (const departing of [true,false]) {
    m.roaming.departing=departing;
    m.roaming.avoidUntil=150000;
    const choices=roamOptions([shop,back,inner,outer],m,from);
    assert.equal(choices[0],shop);
    assert.equal(choices.includes(back),false);
    assert.equal(choices.find(g=>route(null,from,g,new Set())),outer);
  }
});

test("repeated empty plans can refresh an idle scene without inventing failed walks or a recall",()=>{
  const m=freshMemory(1);
  m.quests.earlyExit=true;
  for (let t=0;t<=300000;t+=5000) {
    m.elapsed=t;
    observeRoaming(m,pose,true,()=>{});
  }
  const miss={start:230000,at:299000,count:32,pose};
  const hp={current:95,max:100};
  const check=(patch={},nearby=[],attack=false)=>{
    m.roaming.unrouted={...miss,...patch};
    return stalledWalk(m,pose,nearby,hp,attack);
  };
  assert.ok(check());
  assert.equal(fieldStranded(m,pose,[],hp,false),false);
  for (const patch of [{at:290000},{start:280000},{count:1},{at:301000},{pose:{...pose,x:pose.x+5}}])
    assert.equal(check(patch),false);
  assert.equal(check({},[{...pose,kind:"creature"}]),false);
  assert.equal(check({},[],true),false);
  m.fatigue={};
  assert.equal(check(),false);
  delete m.fatigue;
  m.roaming.recent.at(-6).xy[0]+=8;
  assert.equal(check(),false);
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
  const refreshed={...m,lastRefresh:260000,returnPoint:{...pose,x:pose.x+145,at:135000}};
  const near=[{...pose,kind:"creature",x:pose.x+22.7}];
  const healthy={current:94,max:100};
  assert.ok(fieldStranded(refreshed,pose,near,healthy,false));
  assert.equal(fieldStranded(m,pose,near,healthy,false),false);
  assert.equal(fieldStranded(refreshed,pose,near,healthy,true),false);
  assert.equal(fieldStranded(refreshed,pose,near,hp,false),false);
  const recent = m.roaming.recent;
  assert.equal(stuck({ roaming:{ recent:recent.slice(-30) } }), false);
  assert.equal(stuck({ roaming:{ recent:recent.filter(p=>p.at!==180000) } }), false);
  recent.at(-20).xy[0] += 2;
  assert.equal(stuck(), false);
});

test("a level 15 bystander at 9 m cannot block a local refresh indefinitely",()=>{
  const m=freshMemory(1);
  m.quests.earlyExit=true;
  for(let i=0;i<=40;i++) {
    m.elapsed=i*5000;
    observeRoaming(m,pose,true,()=>{});
  }
  for(let i=0;i<4;i++) m.places["scout:"+i]={at:m.elapsed-10000-i*15000,outcome:"blocked"};
  const actor={...pose,guid:25,wcid:29299,kind:"creature",x:pose.x+9.38};
  const hp={max:144,current:144},st={max:206,current:206};
  const scans=[{...actor,at:100000},{...actor,at:190000}];
  const c={memory:m,now:m.elapsed,goal:{kind:"scout"},bot:{host:{nearbyRangeM:48},
    combat:{locked:false,underAttack:()=>false}},stats:{vitals:{1:hp,3:st},level:30},
    research:{creatureLevels:{29299:15,11:28}}};
  const refresh=(live=[actor],tries=scans,change={})=>stalledBystander({...c,...change},pose,live,tries);
  assert.ok(refresh());
  assert.equal(fieldStranded(m,pose,[actor],hp,false),false);
  assert.equal(stalledWalk(m,pose,[actor],hp,false),false);
  for(const tries of [[],[scans[0]],[{...scans[0],guid:1},scans[1]],[scans[0],{...scans[1],at:199000}]])
    assert.equal(refresh(undefined,tries),false);
  for(const live of [[],[{...actor,x:pose.x+6}],[actor,{...actor,kind:"door"}],
    [actor,{...actor,wcid:11,x:pose.x+25}],[actor,{...actor,wcid:31,x:pose.x+18}]])
    assert.equal(refresh(live),false);
  for(const change of [{memory:{...m,injury:{at:m.elapsed-20000}}},{memory:{...m,fatigue:{}}},
    {memory:{...m,prospects:{open:{}}}},{goal:{kind:"shop"}},{goal:{kind:"scout",journey:true}},
    {bot:{...c.bot,combat:{underAttack:()=>true}}},{bot:{...c.bot,host:{nearbyRangeM:12}}}])
    assert.equal(refresh(undefined,undefined,change),false);
  st.current=193;
  assert.equal(refresh(),false);
  st.current=206;
  hp.current=143;
  assert.equal(refresh(),false);
});

test("a recent recall cannot mask an immobile field walk, and one low hop needs a clear path", () => {
  const m = freshMemory(1);
  m.quests.earlyExit = true;
  for (let i=0;i<=25;i++) {
    m.elapsed = i*5000;
    observeRoaming(m,pose,true,()=>{});
  }
  const hp = { current:90,max:100 };
  m.recallAfter = m.elapsed + 600000;
  for (let i=0;i<3;i++) m.places["scout:"+i] = { at:115000-i*10000, outcome:"blocked" };
  assert.ok(stalledWalk(m,pose,[],hp));
  assert.ok(stalledWalk({...m,fatigue:{start:120000,before:0}},pose,[],hp));
  assert.equal(stalledWalk({...m,fatigue:{dungeon:4}},pose,[],hp),false);
  assert.equal(stalledWalk({...m,fatigue:{}},pose,[{...pose,kind:"creature"}],hp),false);
  const distant = [{...pose,kind:"creature",x:pose.x+23.3}];
  assert.ok(stalledWalk({...m,fatigue:{dungeon:4,start:89000}},pose,distant,hp,false));
  assert.equal(stalledWalk({...m,fatigue:{dungeon:4,start:96000}},pose,distant,hp,false),false);
  assert.ok(stalledWalk(m,pose,distant,hp,false));
  assert.equal(stalledWalk(m,pose,distant,{...hp,current:89},false),false);
  assert.equal(stalledWalk(m,pose,distant,hp),false);
  assert.equal(stalledWalk(m,pose,[],hp,true),false);
  const mite = {...pose,kind:"creature",guid:70,x:pose.x+7.4,z:pose.z+1.2};
  const walking = {kind:"scout"};
  const scan = (live,patch={}) => stalledContact({...m,fatigue:{},...patch},pose,walking,live,hp);
  assert.equal(scan([mite]),mite);
  assert.equal(scan([mite],{progress:m.elapsed-40000}),undefined);
  assert.equal(scan([mite],{fatigue:{dungeon:1}}),undefined);
  assert.equal(scan([mite],{pending:{}}),undefined);
  assert.equal(scan([mite],{withdrawing:true}),undefined);
  for (const kind of ["creature","door","portal"])
    assert.equal(scan([mite,{...pose,kind}]),undefined);
  for (const kind of ["shop","recover","talk"])
    assert.equal(stalledContact(m,pose,{kind},[mite],hp),undefined);
  assert.equal(stalledContact(m,pose,walking,[mite],{current:60,max:100}),undefined);
  assert.equal(scan([{...mite,z:pose.z+4}]),undefined);
  assert.equal(scan([{...mite,x:pose.x+15}]),undefined);
  assert.equal(fieldStranded(m,pose,[],hp),false);
  const leg = { ...pose, lb:pose.objCellId, x:pose.x+10 };
  const stamina = { current:80,max:120 }, sends=[];
  let ground = true, height = pose.z, burden=125;
  const host = { snap:{combatMode:1}, TryGetPlayerPoseLive:()=>({ isOnGround:ground }),
    s:{canJumpNow:()=>true,terrainHeightAt:()=>height}, TryGetBurden:()=>burden, Jump:q=>sends.push(q)===1 };
  const c = { bot:{host,combat:{underAttack:()=>false}}, memory:m, stats:{vitals:{1:hp,3:stamina}},
    now:m.elapsed, goal:{kind:"scout"}, research:{}, emit(){} };
  const attempt = (live=[],walls=[]) => tryHop(c,pose,live,leg,()=>walls);
  for (const kind of ["portal","vendor","door","creature"]) assert.ok(!attempt([{ ...pose,kind }]));
  ground = false; attempt(); ground = true;
  height = NaN; attempt(); height = pose.z - 3; attempt(); height = pose.z;
  burden = null; attempt(); burden = 160; attempt(); burden = 109;
  stamina.current = 2; attempt(); stamina.current = 64;
  m.fatigue = {}; attempt(); delete m.fatigue;
  m.pending = {}; attempt(); delete m.pending;
  const x = worldX(pose.objCellId,pose.x), y = worldY(pose.objCellId,pose.y);
  attempt([],[[[x+1,y-1],[x+1,y+1]]]);
  assert.deepEqual(sends,[]);
  assert.ok(attempt());
  assert.ok(!attempt());
  assert.deepEqual(sends,[.25]);
});

test("an indoor hop is planned only for a safe measured ledge above the next floor",()=>{
  const id=0x860201af, leg={lb:0x860201bc,x:15.99,y:-80,z:0};
  const base={objCellId:id,x:13.8,y:-82.4,z:1.61};
  const setup=(patch={})=>{
    const memory={...freshMemory(1),...(patch.memory||{})};
    const host={snap:{combatMode:patch.combatMode??1},CanJumpNow:()=>patch.canJump??true,
      TryGetBurden:()=>patch.burden??14,Jump:()=>{throw Error("planning must not jump");}};
    const c={bot:{host,combat:{locked:patch.locked??0,underAttack:()=>patch.underAttack??false}},
      memory,stats:{vitals:{1:{current:30,max:30},3:{current:patch.stamina??60,max:60}}},
      now:1000,goal:{kind:patch.kind??"scout"},research:patch.research===false?null:{},emit(){}};
    return {c,memory,pose:patch.pose??base,leg:patch.leg??leg,floor:patch.floor??0};
  };
  for (const patch of [
    {floor:-1},{floor:1},{floor:3},{pose:{...base,z:.6}},{leg:{...leg,z:1.61}},
    {leg:{...leg,portal:true}},{leg:{...leg,lb:0x860301bc}},{leg:{...leg,lb:1}},
    {leg:{...leg,x:base.x+.2,y:base.y}},{burden:160},{canJump:false},{combatMode:2},
    {locked:1},{underAttack:true},{stamina:20},{kind:"recover"},{research:false},
    {memory:{fatigue:{}}},{memory:{burdenHold:true}},{memory:{withdrawing:true}},
    {memory:{pending:{}}},{memory:{hopAfter:2000}},
  ]) {
    const s=setup(patch);
    assert.equal(indoorHop(s.c,s.pose,[],s.leg,s.floor),undefined,JSON.stringify(patch));
  }
  const portal={...base,objCellId:id,x:base.x+3,kind:"portal",guid:1};
  for (const live of [[portal],[{...base,kind:"creature",guid:2,x:base.x+3}]]) {
    const s=setup();
    assert.equal(Boolean(indoorHop(s.c,s.pose,live,s.leg,s.floor)),live[0].kind!=="portal");
  }
  const s=setup();
  const plan=indoorHop(s.c,s.pose,[],s.leg,s.floor);
  assert.ok(plan);
  assert.ok(plan.drop>1.6 && plan.drop<1.62);
  assert.ok(plan.headingDeg>0 && plan.headingDeg<90);
  assert.equal(plan.delayMs,250);
  assert.equal(plan.power,.25);
  assert.equal(plan.holdShift,true);
  assert.equal(s.memory.hopAfter,121000);
  assert.equal(indoorHop(s.c,s.pose,[],s.leg,s.floor),undefined);
  const fallback=setup();
  assert.ok(indoorHop(fallback.c,fallback.pose,[],fallback.leg,undefined));
});

test("one settled supply rest is not a series of returns after healing", () => {
  for (const condition of ["settled", "expired", "moving", "searching", "released"]) {
    const m=freshMemory(1), events=[];
    const tick = (elapsed,where=pose) => {
      m.elapsed=elapsed;
      observeRoaming(m,where,true,type=>events.push(type));
    };
    tick(0,{...pose,x:pose.x+60});
    m.withdrawing=condition!=="released";
    m.supplyRest={until:condition==="expired" ? 20000 : 210000};
    if (condition!=="searching")
      m.supplyRest.settled={...pose,x:pose.x+(condition==="moving" ? 3 : 0),hp:65};
    for (let i=1;i<=35;i++) tick(5000*i);
    delete m.supplyRest;
    m.withdrawing=false;
    tick(177000);
    if (condition!=="settled") {
      assert.ok(events.includes("departure"),condition);
      continue;
    }
    assert.deepEqual(events,[]);
    assert.deepEqual(m.roaming.recent.map(p=>p.at),[0,177000]);
    assert.ok(!m.roaming.departing);
    for (let i=1;i<=30;i++) tick(177000+i*5000,{...pose,x:pose.x+10*(i%5)});
    assert.deepEqual(events,["departure"]);
  }
});

test("waiting to recall for supplies does not trigger an immediate departure",()=>{
  const m=freshMemory(1),events=[],tick=ready=>observeRoaming(m,pose,ready,k=>events.push(k));
  for(let i=0;i<25;i++) { m.elapsed=i*5000; tick(true); }
  m.fatigue={supplier:"shop:30039:853082417",target:162};
  for(let i=25;i<37;i++) { m.elapsed=i*5000; tick(false); }
  delete m.fatigue;
  m.elapsed+=5000;
  tick(true);
  assert.deepEqual(events,[]);
  assert.equal(m.roaming.path.length,1);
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

test("ranked departures use the recent trail even when a threat changes the exit",()=>{
  const {lab,inputs,memory:m}=fixture();
  const from={...pose,x:80,y:80},x=worldX(from.objCellId,80),y=worldY(from.objCellId,80);
  const west={...from,x:32,kind:"scout",distance:48,key:"west",score:85};
  const north={...west,x:80,y:128,key:"north",score:77};
  const east={...west,x:128,key:"east",score:90};
  m.elapsed=100000;
  m.roaming={departing:true,center:[x,y],path:[],recent:[{at:30000,xy:[x-24,y]}]};
  const ranked=lab.rank({...inputs,pose:from},[east,west,north]);
  assert.ok(ranked.every(g=>g.test.name==="depart"));
  const choices=ranked.filter(g=>g.key!=="east");
  const choose=list=>roamOptions(list,m,from)[0];
  assert.equal(choose(choices).key,"north");
  assert.equal(choose(choices).avoidedPath,true);
  assert.equal(choose([choices[0],{...choices[1],test:{name:"scout"}}]).key,"west");
  const foe={...from,x:113,kind:"creature",wcid:217};
  const c={memory:m,stats:{level:30},research:{creatureLevels:{217:50}},now:m.elapsed};
  const divert=extra=>saferHeading(c,from,[foe,...extra],ranked)[0].key;
  assert.equal(divert([]),"north");
  assert.equal(divert([{...foe,x:80,y:119}]),"west");
  m.roaming.center=[x+48,y];
  assert.equal(divert([]),"west");
});

test("leaving a loop accounts for the recent approach without sacrificing outward progress",()=>{
  const m=freshMemory(2),now={...pose,x:70,y:70};
  const east={...now,kind:"scout",distance:48,x:118,score:84};
  const north={...east,x:70,y:118,score:76};
  const step=p=>observeRoaming(m,p,true,()=>{});
  step({...now,x:94});
  m.elapsed+=70000;
  step(now);
  const s=m.roaming;
  s.path=[s.path.at(-1)];
  s.departing=true;
  s.center=[...s.path[0].xy];
  const choose=(other=north,divert=false)=>roamOptions([east,other],m,now,divert);
  assert.equal(choose()[0].avoidedPath,true);
  assert.equal(choose()[0].y,north.y);
  assert.equal(choose()[1],east);
  assert.equal(choose(north,true)[0],east);
  assert.equal(choose({...north,y:104,distance:34})[0],east);
  m.assignment={};
  assert.equal(choose()[0],east);
  delete m.assignment;
  s.recent.unshift({at:m.elapsed-160000,xy:[s.center[0],s.center[1]+48]});
  assert.equal(choose()[0],east);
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

test("repeat low awards for an unclassified creature can justify relocation without inventing a level",()=>{
  const memory=freshMemory(12);
  memory.quests.earlyExit=true;
  const recent=Array.from({length:7},(_,at)=>({at,gain:300,wcid:45}));
  memory.prospects={recent};
  memory.yields={45:{n:7,sum:2100},76:{n:5,sum:18000}};
  const c={now:100,memory,stats:{level:26,vitals:{1:{current:130,max:140},3:{current:150,max:200}}},
    bot:{combat:{underAttack:()=>false}},research:{creatureLevels:{76:20,80:30}}};
  const review=encounterReview(c);
  assert.equal(review.low,true);
  assert.equal(review.samples,0);
  assert.equal(review.poorAwards,7);
  assert.equal(review.mean,undefined);
  const p={...pose,x:14,guid:110,wcid:45,kind:"creature",name:"Unclassified"};
  assert.equal(travelRange(c,pose,[p],12),2.5);
  assert.equal(travelRange(c,pose,[p,{...p,wcid:81}],12),12);
  recent.push({at:78,wcid:80,gain:5200});
  assert.equal(encounterReview(c),undefined);
  recent.pop();
  memory.yields[45].n=4;
  assert.equal(encounterReview(c),undefined);
});

test("a good group holds the field only while current, safe, supplied and appropriate",()=>{
  const {c,m,s,study,options}=rangeFixture();
  c.stats.level=25;
  c.research={creatureLevels:{8:8,44:20,99:80},regional:[]};
  c.pack=()=>({kits:1,kitUses:6});
  s.recent=[];
  const win=(p,wcid)=>evidence(s,"combat-yield",{at:m.elapsed,pose:p,gain:2000,wcid});
  for(let i=0;i<8;i++)win(pose,44);
  assert.equal(productiveGroup(c,pose).near,8);
  const live={...pose,guid:9,level:20,wcid:44,distance:12,kind:"hunt"};
  assert.equal(study.steer([...options,live],pose)[0],live);
  assert.equal(productiveGroup(c,pose,[{...pose,kind:"creature",wcid:99}]),undefined);
  const town={...pose,x:pose.x+1000};
  for(let i=0;i<3;i++)win(town,8);
  assert.equal(encounterReview(c).low,false);
  m.elapsed+=61000;
  assert.equal(encounterReview(c).near,8);
  assert.equal(encounterReview(c).leftPeers,true);
  assert.equal(encounterReview(c).low,true);
  assert.equal(productiveGroup(c,town),undefined);
  c.stats.level=26;
  assert.equal(productiveGroup(c,pose),undefined);
  c.stats.level=25;
  c.pack=()=>({kitUses:1});
  assert.equal(productiveGroup(c,pose),undefined);
  c.pack=()=>({kitUses:6});
  m.elapsed+=125000;
  assert.equal(productiveGroup(c,pose),undefined);
});

test("finish one short walk back to a paying group while clearing minor vitae",()=>{
  for (const mode of ["paid","dry","early","strong","stuck","unsafe","burden","supplies","aura","stamina","loss"]) {
    const {c,m,s,study,events}=rangeFixture();
    c.stats.level=34;
    c.health={vitae:{multiplier:mode==="loss"?.95:.98},pressure:.1,deficit:1,expected:51};
    c.bot={combat:{underAttack:()=>false}};
    c.research={creatureLevels:{44:mode==="strong"?35:30,99:80},regional:[]};
    c.routeStock=()=>({active:mode==="aura"?3:4,elixirs:mode==="supplies"?0:4});
    c.pack=()=>({kits:12,kitUses:180,burdenPercent:mode==="burden"?101:88});
    if(mode==="stamina")c.stats.vitals[3].current=15;
    s.recent=[];
    const step=x=>({...pose,kind:"scout",x,distance:48});
    const site=step(206);
    for(let i=0;i<(mode==="early"?4:8);i++)
      evidence(s,"combat-yield",{at:c.now-10000*(8-i),pose:site,gain:5000,wcid:44});
    if(mode==="unsafe")c.research.regional=[{...step(105),wcid:99}];
    const steer=x=>study.steer([step(x-48),step(x+48)],step(x),[])[0].x;
    if(!["paid","stuck","dry"].includes(mode)) {
      assert.equal(steer(6),-42,mode);
      continue;
    }
    assert.equal(steer(6),54);
    m.elapsed+=7000;
    if(mode==="stuck") {
      assert.equal(steer(6),-42);
      continue;
    }
    if(mode==="dry") {
      m.elapsed+=60000;
      assert.equal(steer(54),6);
      continue;
    }
    assert.equal(steer(54),102);
    m.elapsed+=7000;
    assert.equal(steer(102),150);
    m.elapsed+=7000;
    assert.equal(steer(150),102);
    m.elapsed+=31000;
    assert.equal(steer(54),6);
    assert.equal(events.filter(e=>e.type==="field-return" && e.continuing).length,2);
  }
});

test("a mixed mean can conceal a shortage of near-level fights, with no departure in shadow",()=>{
  for (const mode of ["shadow","field","productive","threat","unmeasured","protected"]) {
    const {c,m,study,s,target,options,events}=rangeFixture();
    c.stats.level=25;
    c.research={creatureLevels:{8:8,44:20,55:42},regional:[]};
    c.pack=()=>({kits:3,kitUses:6,burdenPercent:77});
    c.bot={combat:{underAttack:()=>mode==="protected"}};
    for (let i=0;i<6;i++) s.recent.at(-1-i).wcid=55;
    s.after=m.elapsed+90000;
    const review=encounterReview(c);
    assert.equal(review.low,false);
    assert.equal(review.mean,25);
    assert.equal(review.near,0);
    c.routeMode=mode==="shadow" ? mode:"field";
    const near=mode==="productive" ? 8:1,ms=mode==="unmeasured" ? 300000:1500000;
    c.routes={at:c.now,trips:{},edges:{},loops:[],recent:60000*near/ms,activity:{near,matched:18,ms}};
    if (mode==="threat") c.research.regional.push({...target,wcid:55,level:42});
    const step=study.steer(options.slice(1),pose)[0];
    const r=events.find(e=>e.type==="route-choice");
    if (mode==="shadow") {
      assert.equal(r.baseline,"continue");
      assert.equal(r.actual,"continue");
      assert.equal(r.reason,"bounded-trial");
    }
    if (mode==="protected") assert.equal(r.guard,"protected");
    assert.equal(!!step.journey,mode==="field",mode);
    assert.equal(!!m.routeTrialUntil,mode==="field",mode);
  }
});

test("Field keeps moving through a kit heal while a stronger pack pursues him",()=>{
  for (const mode of ["moving","gone","pair","one close","stalled","duplicate","pending","no attack","limit","expired"]) {
    const {c,memory:m,events}=fixture();
    const hp={current:162,max:162},st={current:159,max:230};
    c.stats={level:35,vitals:{1:hp,3:st}};
    c.bot={host:{nearbyRangeM:48},combat:{kills:0,locked:0,underAttack:()=>true},router:{state:"WALK"}};
    c.research.creatureLevels={217:50};
    c.goal={kind:"scout"};
    const w=fieldWithdrawal(c);
    const scan=(dx,gaps=[3,8,13])=>{
      const p={...pose,x:pose.x+dx};
      return w.observe(p,hp,true,false,gaps.map((gap,i)=>({...p,x:p.x+gap,wcid:217,
        kind:"creature",guid:77+(mode==="duplicate"?i%2:i)})));
    };
    assert.ok(scan(0));
    c.goal.retreat=true;
    m.elapsed+=12000;
    hp.current=112;
    assert.ok(scan(mode==="stalled"?0:82));
    m.elapsed+=mode==="expired"?23000:8400;
    hp.current=161;
    if (mode==="pending") m.pending={kind:"shop"};
    if (mode==="no attack") c.bot.combat.underAttack=()=>false;
    const gaps=mode==="gone"?[]:mode==="pair"?[3,8]:mode==="one close"?[5,18,21]:undefined;
    const keep=mode==="moving";
    assert.equal(scan(mode==="stalled"?0:mode==="limit"?205:109,gaps),keep,mode);
    assert.equal(w.clearing(),keep,mode);
    if (keep) {
      m.elapsed+=4000;
      c.goal=null; // between retreat steps
      assert.ok(scan(148));
      assert.equal(events.filter(e=>e.type==="retreat-extended").length,1);
      m.elapsed+=11000;
      assert.equal(scan(169),false);
    }
  }
});

test("a confirmed chase survives a brief gap after healing while all three threats remain in sight",()=>{
  for (const mode of ["running","pair","duplicate","quiet","partial","locked","limit","expired"]) {
    const {c,memory:m,events}=fixture();
    const hp={current:145,max:145};
    c.stats={level:29,vitals:{1:hp,3:{current:194,max:209}}};
    c.bot={host:{nearbyRangeM:48},combat:{kills:0,locked:0,underAttack:()=>true},router:{state:"WALK"}};
    c.research.creatureLevels={217:50};
    c.goal={kind:"scout"};
    const w=fieldWithdrawal(c);
    const scan=(dx,gaps)=>{
      const p={...pose,x:pose.x+dx};
      return w.observe(p,hp,true,false,gaps.map((gap,i)=>({...p,x:p.x-gap,wcid:217,
        kind:"creature",guid:77+(dx>109 && mode==="duplicate"?i%2:i)})));
    };
    assert.ok(scan(0,[3,5,9]));
    c.goal.retreat=true;
    m.elapsed+=19300;
    hp.current=139;
    assert.ok(scan(109,[2,6,8]));
    assert.equal(events.at(-1).type,"retreat-extended");
    m.elapsed+=mode==="expired"?15700:675;
    if (mode==="quiet") c.bot.combat.underAttack=()=>false;
    if (mode==="partial") c.bot.host.nearbyRangeM=24;
    if (mode==="locked") c.bot.combat.locked=77;
    assert.equal(scan(mode==="limit"?204:115,mode==="pair"?[14,17]:[14,17,29]),mode==="running",mode);
    assert.equal(w.clearing(),mode==="running",mode);
    if (mode==="running") assert.equal(scan(120,[]),false);
  }
});

test("Ward keeps a running start when a stronger pack drops just outside melee reach",()=>{
  for (const mode of ["moving","first","sparse","nearby","duplicate","gap","town","quiet","hill","locked","outside"]) {
    const {c,memory:m,events}=fixture();
    const hp={current:143,max:143},st={current:179,max:204};
    c.stats={level:27,vitals:{1:hp,3:st}};
    c.bot={host:{nearbyRangeM:48},combat:{kills:0,locked:0,underAttack:()=>true},router:{state:"WALK"}};
    c.research.creatureLevels={1:60,2:40};
    c.goal={kind:"scout"};
    const w=fieldWithdrawal(c);
    const group=(p,gaps)=>gaps.map((x,i)=>({...p,x:p.x-x,guid:11+i,kind:"creature",wcid:i?2:1}));
    const p={...pose,x:pose.x+109};
    const pack=group(p,[17,23,26,29,31,32,39]);
    if (mode==="first") {
      assert.equal(w.observe(p,hp,true,false,pack.slice(2)),false);
      continue;
    }
    assert.ok(w.observe(pose,hp,true,false,group(pose,[2,4,5])));
    c.goal.retreat=true;
    m.elapsed+=17100;
    if(mode==="sparse") pack.length=3;
    if(mode==="nearby") pack.splice(0,2);
    if(mode==="duplicate") pack.forEach(f=>f.guid=11);
    if(mode==="gap") c.bot.host.nearbyRangeM=24;
    if(mode==="town") pack.push({...p,kind:"portal"});
    if(mode==="quiet") c.bot.combat.underAttack=()=>false;
    if(mode==="hill") pack.forEach(f=>f.z=p.z+14);
    if(mode==="locked") c.bot.combat.locked=11;
    if(mode==="outside") pack.forEach(f=>f.x=p.x-49);
    const keep=mode==="moving" || mode==="nearby";
    assert.equal(w.observe(p,hp,true,false,pack),keep,mode);
    assert.equal(w.clearing(),keep,mode);
    if (keep) {
      assert.equal(events.at(-1).trailing,true);
      m.elapsed+=17900;
      assert.equal(w.observe(p,hp,true,false,pack),false);
    }
  }
});

test("Field can resume withdrawing after a long lock in the same stronger group",()=>{
  for (const mode of ["attacking","gone","single","duplicate","restored","town","supply","unknown"]) {
    const {c,memory:m,events}=fixture();
    const hp={current:161,max:161},st={current:87,max:229};
    c.stats={level:33,vitals:{1:hp,3:st}};
    c.bot={host:{nearbyRangeM:48},combat:{kills:0,locked:0,underAttack:()=>true},router:{state:"WALK"}};
    c.goal={kind:"scout"};
    c.research.creatureLevels={1:50,1608:40,1756:15};
    const group=[1,1608,1756].map((wcid,i)=>({...pose,x:pose.x+2+i,wcid,kind:"creature",guid:31+i}));
    const w=fieldWithdrawal(c);
    const scan=()=>w.observe(pose,hp,true,false,group);
    assert.equal(scan(),true);
    assert.equal(m.withdrawalOrigin.pursuer,50);
    c.goal.retreat=true;
    c.bot.combat.locked=32;
    hp.current=93;
    st.current=mode==="restored"?160:43;
    if (mode==="gone") c.bot.combat.underAttack=()=>false;
    if (mode==="single") group.length=1;
    if (mode==="duplicate") group.splice(1,2,{...group[0]});
    if (mode==="town") group.push({...pose,kind:"portal"});
    if (mode==="supply") m.pending={kind:"sell"};
    if (mode==="unknown") c.bot.host.nearbyRangeM=10;
    m.elapsed+=20598;
    assert.equal(scan(),mode==="attacking",mode);
    if (mode!=="attacking") continue;
    assert.equal(w.clearing(),false);
    assert.equal(c.bot.combat.locked,32);
    m.elapsed+=6000;
    st.current=20;
    c.bot.combat.locked=0;
    c.bot.combat.kills++;
    group.splice(1,1);
    assert.equal(scan(),true);
    assert.equal(w.clearing(),true);
    assert.equal(events.filter(e=>e.type==="retreat-extended").length,1);
    m.elapsed+=9000;
    assert.equal(scan(),false);
  }
});
