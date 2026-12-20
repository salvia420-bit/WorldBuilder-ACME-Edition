import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { admission, vitalGuide, lookupVitals, lookupGrounds, lookupSuppliers, dungeonGuide } from "../rynth/cybernetic/guide.mjs";
import { replayLandings, replayIdleHall, restoreDungeonBuilds, lossesSinceHealth } from "../rynth/cybernetic/store.mjs";
import { evidence, fieldStudy, townTrial, trialContact, encounterReview, approachHazards, productiveGroup } from "../rynth/cybernetic/prospect.js";
import { seasonalSpawns } from "../rynth/cybernetic/knowledge.mjs";
import { dungeonChoices, dungeonStudy, indoorReceipt, populationFit, mixedPeerSite, supplyTown } from "../rynth/cybernetic/dungeons.js";
import { surfaceGuide, nearbyExit, exitArrival } from "../rynth/cybernetic/surface.js";
import { networkGuide } from "../rynth/cybernetic/network.mjs";
import { gateContact, portalRefusal } from "../rynth/cybernetic/access.js";
import { healthAssessment, readiness, loadAssessment, staminaBreak, vitaeCost } from "../rynth/cybernetic/readiness.js";
import { confirmed, transactions } from "../rynth/cybernetic/actions.js";
import { freshMemory, record } from "../rynth/cybernetic/memory.js";
import { observeMarket } from "../rynth/cybernetic/economy.js";
import { approachDoor, senseDoors, examineDoor, passageBearing, crossedDoor, retryStep, doorGraph,
  frameDoor, frameExit, passageEdge, rememberPassage, atThreshold, vendorFromDoor, portalFromDoor } from "../rynth/cybernetic/doors.js";
import { goals, route, hallBypass, stranded } from "../rynth/cybernetic/planner.js";
import { fixtureBypass } from "../rynth/cybernetic/outdoor.js";
import { saferHeading } from "../rynth/cybernetic/roaming.js";
import { portalApproach, rampDetour, roomGoals, roomPressure } from "../rynth/cybernetic/rooms.js";
import { worldX, worldY } from "../rynth/nav_frame.js";
import { edgeKey } from "../rynth/indoor_router.js";
import { development, healthPriority, travelPriority } from "../rynth/cybernetic/development.js";
import { provision, supplyBusy } from "../rynth/cybernetic/provision.js";
import { createSupplies } from "../rynth/vt/support/supplies.js";
import { fieldFatigue, fieldRest, fieldWithdrawal } from "../rynth/cybernetic/recovery.js";
import { tuskerGuide, tuskerTrial } from "../rynth/cybernetic/tusker.js";

const pose = { objCellId: 0x44220001, x: 7, y: 8, z: 8 };
const entry = { objCellId: 0x78220000, x: 4, y: 8, z: 8, name: "Vault", wcid: 92 };
const landing = { ...pose, objCellId: 0x77220039, x: 189 };
const lobby = { ...pose, objCellId: 0x30250101 };
const inside = { ...pose, objCellId: 0x40040100 };
const gate = { ...lobby, name: entry.name, wcid: 573, kind: "portal", guid: 25 };
const hub = { lb: 0x3025, min: 10, gem: { name: "Pass", wcid: 30 }, refs: ["pass"] };
const site = { lb: 0x4004, name: entry.name, min: 10, max: 30, mean: 15, peak: 18, n: 40,
  shortcut: { ...lobby, name: entry.name, wcid: 573 }, entrances: [entry], refs: ["index"],
  population: [{ wcid: 5, level: 15, n: 40 }] };
const items = [{ ...hub.gem, guid: 23 }];
function fixture() {
  const memory = freshMemory(77);
  Object.assign(memory, { elapsed: 800000, lastXp: 1100000, level: 20 });
  memory.quests.earlyExit = true;
  const events = [];
  const c = { memory, get now() { return memory.elapsed; }, emit(type,e) { events.push({ type, ...e }); },
    stats: { level: 20, totalXp: memory.lastXp, vitals: { 1: { current: 112, max: 112, ranks: 60 },
      3: { current: 127, max: 165 } }, attributes: { 2: { base: 103 } } },
    bot: { combat: {}, host: { RecallToLifestone() {}, RequestId() {} } },
    pack: () => ({ kits: 1 }), research: { dungeons: { hub, sites: [site] }, listed: {} } };
  return { c, events, m: memory, d: dungeonStudy(c) };
}

function habitat() {
  const {c,m,events}=fixture();
  const hand={item:1,wcid:3796,damageType:16};
  const bag=[...items,{guid:1,wcid:3796,equipMask:0x100000}];
  const stats=c.stats;
  stats.level=m.level=34;
  stats.skills={6:{current:226},44:{current:246,training:3}};
  stats.vitals={1:{current:161,max:161},3:{current:202,max:220}};
  c.bot.combat.underAttack=()=>false;
  c.health={pressure:0,deficit:1,expected:163};
  const supply={kits:3,kitUses:38,mainFree:4,burdenPercent:93};
  c.pack=()=>supply;
  const stock={conversion:2,active:4,elixirs:3};
  c.routeStock=()=>stock;
  c.tuskerWeapon=()=>hand;
  m.armor={bare:0};
  m.metrics.exitMs=0;
  m.yields={1484:{n:2,sum:20000}};
  m.prospects={losses:[],recent:[]};
  c.research.creatureLevels={1484:50,22519:60};
  const area={...site,name:"Tusker Habitat",lb:23367,peak:60,mean:60,min:25,max:0,
    entrances:[{...entry,wcid:22678,name:"Tusker Habitat"}],shortcut:{...lobby,wcid:42180,section:25},
    population:[{wcid:22519,n:40,level:60}],tusker:{xp:17500,trial:true},exits:[{wcid:10850}]};
  const cell={...pose,objCellId:area.lb*65536+0x177};
  c.research.dungeons.sites=[area];
  const d=dungeonStudy(c);
  return {c,m,d,events,bag,supply,hand,area,stock,stats,cell};
}

test("Tusker trials require corroborated melee templates, gates and a single population",()=>{
  const page={tables:[{rows:[["Tusker Liberator","60","17,500","","Bludgeon / Best: Fire, Pierce"]]}]};
  const index=new Map([[22519,{kind:"creature",family:"tusker",name:"Tusker Liberator",behavior:"Melee",level:60}]]);
  for(const mode of ["ok","mixed","conflict","award","wrongGate","wrongHub","alternate","missing"]) {
    const {area}=habitat();
    delete area.tusker;
    area.min=1;
    const listed=mode==="award"?{22519:30000}:{};
    if(mode==="mixed") area.population.push({wcid:999,level:60,n:1});
    if(mode==="wrongHub") area.shortcut.wcid++;
    if(mode==="wrongGate") area.entrances[0].wcid++;
    if(mode==="alternate") area.alternatePeak=80;
    tuskerGuide(mode==="missing"?null:page,index,new Set(mode==="conflict"?[22519]:[]),[area],listed);
    assert.equal(!!area.tusker?.trial,mode==="ok",mode);
    if(mode==="ok") {
      assert.equal(listed[22519],17500);
      assert.equal(area.min,25);
    }
  }
});

test("a first melee trial cannot skip preparation, a verified exit or a better current hunt",()=>{
  for(const change of [p=>p.stock.active--,p=>p.stock.conversion--,p=>p.stock.elixirs=1,
      p=>p.supply.kitUses=19,p=>p.supply.burdenPercent=96,p=>p.m.armor.bare=1,
      p=>p.stats.skills[6].current=204,p=>p.stats.skills[44].current=219,p=>p.stats.vitals[1].current=150,
      p=>p.c.tuskerWeapon=null,p=>p.area.exits=[],p=>p.m.yields[1484].n--,p=>p.m.assignment={},
      p=>p.m.prospects.losses=[{at:p.c.now-60000}],p=>p.m.dungeons.testAfter=p.c.now+100,
      p=>p.m.prospects.recent=[{at:p.c.now-30000,gain:90000}]]) {
    const p=habitat();
    assert.equal(tuskerTrial(p.c,p.area,[]).forecast,5833);
    change(p);
    assert.equal(tuskerTrial(p.c,p.area,[]),undefined,String(change));
  }
});

test("a witnessed landing can cancel the exact high tier trial up to the entry gate",()=>{
  for (const phase of ["wrong","hub gate","stale","small","before","prepare","hub"]) {
    const {c,m,d,area,bag}=habitat();
    const signal={lb:area.lb,wcid:area.entrances[0].wcid,name:area.name,maximum:5};
    const warn=()=>{c.routes={at:c.now-(phase==="stale"?30001:0),crowds:[signal]};};
    if (phase==="wrong") signal.lb++;
    if (phase==="hub gate") signal.wcid=area.shortcut.wcid;
    if (phase==="small") signal.maximum=3;
    if (!["prepare","hub"].includes(phase)) warn();
    assert.equal(!!d.consider(pose,bag,[]),phase!=="before",phase);
    if (phase==="prepare") {
      warn();
      assert.equal(d.order(pose,bag,true,[]),undefined);
      assert.equal(m.dungeons.open,undefined);
    }
    if (phase==="hub") {
      const run=m.dungeons.open;
      d.sent(d.order(pose,bag,true,[]));
      m.elapsed+=10000;
      d.arrival(lobby.objCellId);
      warn();
      d.observe(lobby,bag,[]);
      assert.equal(run.reason,"preparation");
    }
  }
});

test("a crowded hunter can use the same ready Facility Hub gem once, then still has to recall",()=>{
  for (const mode of ["ready","cooling","swapped","busy","other","missed","quiet"]) {
    const {c,m,bag,cell,area,events}=habitat();
    const hall={...lobby,objCellId:0x8a020112};
    const gem={wcid:49563,name:"Facility Hub Portal Gem"};
    c.research.dungeons.hub={...hub,lb:0x8a02,gem};
    bag[0]={...gem,guid:789};
    area.shortcut={...area.shortcut,objCellId:hall.objCellId};
    c.bot.host.UseObject=()=>true;
    const d=dungeonStudy(c);
    assert.ok(d.consider(pose,bag,[]));
    const run=m.dungeons.open;
    d.sent(d.order(pose,bag,true,[]));
    m.elapsed+=6000;
    d.arrival(hall.objCellId);
    d.observe(hall,bag,[]);
    m.elapsed+=mode==="cooling"?30000:61000;
    d.arrival(cell.objCellId);
    const graph=new Map([[cell.objCellId,{pos:cell,neighbors:[],doors:[]}]]);
    const pack=[1,2,3,4].map(guid=>({...cell,kind:"creature",wcid:22519,guid,x:cell.x+guid}));
    d.observe(cell,bag,pack,graph,new Set());
    assert.equal(run.reason,"crowded");
    if(mode==="swapped") bag[0].guid++;
    if(mode==="busy") m.cooldown["hub-gem"]=m.elapsed+100;
    if(mode==="other") delete run.hubAt;
    if(mode==="quiet") run.reason="sampled";
    const back=d.order(cell,bag,true,pack);
    if (!["ready","missed"].includes(mode)) {
      assert.equal(back.kind,"recall",mode);
      continue;
    }
    assert.equal(back.kind,"travel");
    assert.equal(back.guid,789);
    assert.equal(back.returnTrip,area.lb);
    d.sent(back);
    m.elapsed+=6000;
    const stop=mode==="ready"?hall:cell;
    if (mode==="ready") d.arrival(hall.objCellId);
    d.observe(stop,bag,[]);
    assert.equal(!!run.sheltered,mode==="ready");
    assert.equal(run.phase,"return");
    assert.equal(events.some(e=>e.type==="dungeon-result"),false);
    const recall=d.order(stop,bag,true,[]);
    assert.equal(recall.kind,"recall");
    d.sent(recall);
    m.elapsed+=15000;
    d.arrival(pose.objCellId);
    d.observe(pose,bag,[]);
    assert.equal(events.find(e=>e.type==="dungeon-result")?.returnMs,21000);
  }
});

test("the first higher-level Tusker visit counts real combat, recall and group risk",()=>{
  for (const mode of ["paid","crowd","limited","hold","drop","bottle","loss","swap","slow","wrong","expired"]) {
    const {d,c,m,bag,stock,cell,area,events}=habitat();
    if(mode==="limited") stock.elixirs=2;
    assert.ok(d.consider(pose,bag,[]),mode);
    const run=m.dungeons.open;
    assert.equal(run.trial.quota,1);
    assert.equal(run.trial.hold,mode!=="limited");
    if(mode==="swap") bag[1].equipMask=0;
    const ticket=d.order(pose,bag,true,[]);
    if(mode==="swap") {
      assert.equal(ticket,undefined);
      assert.equal(m.dungeons.open,undefined);
      continue;
    }
    d.sent(ticket);
    m.elapsed+=10000;
    d.arrival(lobby.objCellId);
    if (mode==="expired") stock.active--;
    d.observe(lobby,bag,[]);
    if (mode==="expired") {
      assert.equal(run.reason,"preparation");
      continue;
    }
    assert.equal(run.phase,"hub");
    m.elapsed+=62000;
    d.arrival(cell.objCellId);
    const graph=new Map([[cell.objCellId,{pos:cell,neighbors:[],doors:[]}]]);
    const count=mode==="crowd"?4:mode==="limited"?2:["hold","drop","bottle"].includes(mode)?3:0;
    const pack=[1,2,3,4].slice(0,count).map(guid=>({...cell,kind:"creature",wcid:22519,guid,x:cell.x+guid}));
    d.observe(cell,bag,pack,graph,new Set());
    if (["crowd","limited"].includes(mode)) {
      assert.equal(run.reason,"crowded");
      assert.equal(run.maxPresent,count);
      continue;
    }
    assert.equal(run.phase,"inside");
    c.bot.combat.locked=1;
    m.elapsed+=8000;
    if (mode==="drop") c.stats.vitals[1].current=116;
    if (mode==="bottle") {
      bag.push({wcid:2470,guid:90,stackSize:3});
      // Gradual use can spend the elixir. Sudden loss of a third of
      // the bar in 20 s still triggers normal dungeon recovery.
      m.elapsed+=15000;
      c.stats.vitals[3].current=102;
    }
    d.observe(cell,bag,pack,graph,new Set());
    if (mode==="drop") {assert.equal(run.reason,"reserve");continue;}
    assert.equal(run.phase,"inside");
    if (mode==="bottle") {
      c.stats.vitals[3].current=65;
      d.observe(cell,bag,pack,graph,new Set());
      assert.equal(run.reason,"stamina");
      continue;
    }
    m.elapsed+=mode==="slow"?61000:30000;
    if(mode!=="slow") {
      m.lastXp+=17500;
      m.metrics.kills++;
      indoorReceipt(run,{at:c.now,wcid:mode==="wrong"?1484:22519,creatureLevel:60,level:34,gain:17500,pose:cell});
      if(mode==="hold") {
        c.bot.combat.locked=2;
        d.observe(cell,bag,pack.slice(1),graph,new Set());
        assert.equal(run.phase,"inside");
        assert.equal(run.maxPresent,3);
      }
      c.bot.combat.locked=false;
    }
    d.observe(cell,bag,[],graph,new Set());
    if(mode==="wrong") {
      assert.equal(run.testWins,undefined);
      assert.equal(run.phase,"inside");
      continue;
    }
    assert.equal(run.reason,mode==="slow"?"dry":"sampled");
    if(mode==="slow") continue;
    assert.equal(run.encounters.near,0);
    d.sent({kind:"recall"});
    m.elapsed+=18000;
    if(mode==="loss") c.stats.vitals[1].current=105;
    d.arrival(pose.objCellId);
    d.observe(pose,bag,[]);
    const result=events.find(e=>e.type==="dungeon-result");
    assert.equal(result.test.rate,Math.round(17500*60/128));
    assert.equal(result.test.safe,mode!=="loss");
    assert.equal(result.test.slowestMs,30000);
    assert.deepEqual(m.dungeons.sites[area.lb].test,result.test);
  }
});

test("only one repeat after an empty crowded trip, paying for the failed visit too",()=>{
  const {c,m,area}=habitat();
  const last=m.dungeons.sites[area.lb]={reason:"crowded",entries:1,recallLoss:40,spentUses:0,
    until:c.now-1,test:{wins:0,rate:0,hp:161,stamina:220,duration:74517,damageType:16,safe:false}};
  const trial=()=>tuskerTrial(c,area,[]);
  assert.equal(trial().forecast,Math.round(17500*60000/(180000+74517)));
  for (const [k,v] of [["entries",2],["spentUses",1],["deaths",1],["until",c.now+1000],
    ["reason","reserve"],["recallLoss",41],["closeCall",true]]) {
    const prev=last[k];last[k]=v;
    assert.equal(trial(),undefined,k);
    last[k]=prev;
  }
});

test("level 80 requires two quick safe level 60 wins using the same damage type",()=>{
  const {c,m,area,hand,stats}=habitat();
  const next={...area,lb:23370,peak:80,tusker:{trial:true,xp:30000},population:[{wcid:1628,n:50,level:80}]};
  const previous={tier:60,safe:true,damageType:16,rate:8600,hp:161,stamina:220,wins:2,slowestMs:40000};
  for (const bad of [{wins:1},{safe:false},{hp:170},{slowestMs:60001},{damageType:2},{}]) {
    m.dungeons.sites[area.lb]={entries:1,test:{...previous,...bad}};
    assert.equal(!!tuskerTrial(c,next,[]),!Object.keys(bad).length);
  }
  assert.equal(tuskerTrial(c,next,[]).quota,1);
  assert.equal(tuskerTrial(c,area,[]).quota,3);
  assert.ok(tuskerTrial(c,next,[]).score>tuskerTrial(c,area,[]).score);
  m.dungeons.sites[area.lb].test.rate=11500;
  assert.ok(tuskerTrial(c,next,[]).score<tuskerTrial(c,area,[]).score);
  hand.damageType=2;
  assert.equal(tuskerTrial(c,next,[]),undefined);
  hand.damageType=16;
  stats.skills[6].current=224;
  assert.equal(tuskerTrial(c,next,[]),undefined);
});

function exitFixture() {
  const {c,m,events}=fixture();
  const inside={objCellId:42139993,x:9,y:-10,z:.01,cellResolved:true};
  const portal={...inside,kind:"portal",name:"Surface Exit",wcid:10850,x:4.4,y:-10.08,via:"placed"};
  const lair={...site,lb:643,name:"The Dark Lair",entrances:[{objCellId:0x29b60000,x:176.61,y:35.86,z:22}]};
  lair.exits=surfaceGuide(lair,[portal]);
  const live=[{...portal,guid:812}];
  const graph=new Map([[inside.objCellId,{pos:inside,neighbors:[],doors:[]}]]);
  const run={lb:643,phase:"inside",entry:m.elapsed-30000,start:m.elapsed-60000,at:m.elapsed-30000,
    cells:{},xp:m.lastXp-1000,entryKills:0,entryXp:m.lastXp-1000,name:lair.name,baseline:200,returnFloor:100};
  m.metrics.kills=1;
  m.dungeons.open=run;
  c.stats.vitals[1].current=95;
  c.bot.host.TryGetObjectIntProperty=(_,k)=>k===111 ? 49:0;
  c.bot.combat.underAttack=()=>false;
  c.research.dungeons.sites=[lair];
  c.finish=()=>{c.goal=null;};
  const d=dungeonStudy(c);
  return {c,d,m,run,events,inside,portal,lair,live,graph};
}

test("a safe paid return can reuse its own successful connection at respawn",()=>{
  for(const change of ["return","weak","depleted","wrong-town","earlier","missing","other","damage","prior"]) {
    const {c,m,run,events,lair}=exitFixture();
    const lb=lair.lb=run.lb=658;
    c.pack=()=>({kits:1,kitUses:40});
    c.research.dungeons.network={towns:[{name:"Redspire",gate:{wcid:42836}}]};
    Object.assign(run,{phase:"return",via:"Redspire",reason:"crowded",attempts:1,
      exit:c.now-12000,exitHp:100,minStamina:change==="depleted"?10:100,lowFraction:change==="damage"?.5:.8,
      encounters:{known:8,near:change==="weak"?4:8}});
    const state=m.dungeons;
    if (change==="prior") state.sites[lb]={deaths:1,visits:1,entries:1,value:-1};
    const at=change==="earlier"?run.start-1:run.start+10000;
    state.networkAfter=at+1200000;
    state.transferAfter=state.networkAfter+(change==="other"?1:0);
    state.townUntil={85:at+1900000,42836:at+(change==="wrong-town"?3600000:1800000)};
    const d=dungeonStudy(c);
    if (change!=="missing") d.arrival(pose.objCellId);
    d.observe(pose,items,[]);
    assert.ok(events.some(e=>e.type==="dungeon-result"));
    const soon=["return","wrong-town","earlier","other"].includes(change);
    assert.equal(state.sites[lb].until,c.now+(soon?300000:900000),change);
    assert.equal(state.networkAfter,change==="return"?c.now+300000:at+1200000,change);
    assert.equal(state.townUntil[85],at+1900000);
    if(change==="return") assert.equal(state.townUntil[42836],c.now+300000);
  }
});

test("a dry paid trip credits a verified 90 seconds without XP before recall once",()=>{
  for (const change of ["dry","no-proof","new-xp","recent","earlier","unverified"]) {
    const {c,m,run,lair}=exitFixture();
    lair.lb=run.lb=658;
    c.pack=()=>({kits:2,kitUses:40});
    c.research.dungeons.network={towns:[{name:"Redspire",gate:{wcid:42836}}]};
    Object.assign(run,{phase:"return",via:"Redspire",reason:"dry",attempts:1,
      start:c.now-200000,entry:c.now-155000,exit:c.now-12000,exitHp:100,minStamina:100,lowFraction:.8,
      xp:m.lastXp-50000,entryXp:m.lastXp-50000,exitXp:m.lastXp-(change==="new-xp"?1000:0),
      encounters:{known:8,near:8}});
    m.metrics.lastXpMs=change==="no-proof"?undefined:change==="recent"?run.exit-89999:
      change==="earlier"?run.entry-1:run.exit-90000;
    const state=m.dungeons;
    state.transferAfter=state.networkAfter=c.now+1050000;
    state.townUntil={42836:state.networkAfter+600000};
    const d=dungeonStudy(c);
    if (change!=="unverified") d.arrival(pose.objCellId);
    d.observe(pose,items,[]);
    const expected=c.now+(change==="dry"?210000:300000);
    assert.equal(state.after,expected,change);
    if(change==="unverified")assert.equal(state.networkAfter,c.now+1050000);
    else {
      assert.equal(state.sites[658].until,expected,change);
      assert.equal(state.networkAfter,expected);
      assert.equal(state.townUntil[42836],expected);
    }
  }
});

test("a sparse hunt can more than double near-level throughput while slightly behind on XP",()=>{
  for (const mode of ["paid","slow","unknown","mixed","costly","missing","hurt"]) {
    const {c,m,run,events,lair}=exitFixture();
    lair.lb=run.lb=658;
    m.metrics.kills=3;
    c.pack=()=>({kits:11,kitUses:226});
    Object.assign(run,{level:20,phase:"return",reason:"crowded",via:"Redspire",attempts:1,
      start:c.now-271899,entry:c.now-130997,exit:c.now-18899,exitHp:94,lowFraction:.8,minStamina:150,
      entryXp:m.lastXp-26617,baseline:mode==="costly"?9000:6613,
      sparse:mode==="unknown"?undefined:{near:mode==="slow"?4:2},
      encounters:{known:mode==="mixed"?5:3,near:3},
      viaPassage:{wcid:42836,name:"Portal to Redspire",mask:1,landing}});
    const d=dungeonStudy(c);
    if (mode==="hurt") run.lowFraction=.25;
    if (mode!=="missing") d.arrival(pose.objCellId);
    d.observe(pose,items,[]);
    const result=events.find(e=>e.type==="dungeon-result");
    assert.equal(result.comparisonRate,5874);
    assert.equal(result.won,false);
    assert.ok(result.reward<0);
    assert.equal(result.until-c.now,mode==="paid"?300000:2700000,mode);
    assert.equal(!!m.portalHunts?.[42836],mode==="paid",mode);
  }
});

test("an observed nearby surface portal requires an open route and a confirmed outdoor landing",()=>{
  const {c,d,m,run,events,inside,live,graph}=exitFixture();
  d.observe(inside,items,live,graph,new Set());
  assert.equal(run.phase,"surface");
  const [target]=d.options(inside,live,[],graph,new Set());
  assert.equal(target.guid,812);
  assert.ok(d.admitted(live));
  assert.equal(d.order(inside,items,true,live),undefined);
  const p=target.surface;
  assert.equal(exitArrival(p,0,p),false);
  assert.equal(exitArrival({...p,x:p.x+13},p.objCellId,p),false);
  assert.equal(exitArrival(p,p.objCellId+256,p),false);
  assert.ok(confirmed({...target,sent:true,arrived:p.objCellId},{pose:p}));
  c.goal=target;
  d.arrival(p.objCellId);
  m.elapsed+=3000;
  d.observe(p,items,[]);
  const result=events.find(e=>e.type==="dungeon-result");
  assert.equal(result.surfaceExit,10850);
  assert.equal(result.surfaceArrival,true);
  assert.equal(result.recallLoss,undefined);
  assert.equal(result.reason,"reserve");
  assert.equal(d.active,false);
});

test("a missing, changed, out-of-range or obstructed surface exit never authorises a transfer",()=>{
  for (const mode of ["id","name","level","mask","cell","foreign","height","floor","place","ambiguous",
      "combat","enemy","other-portal","hp","timeout","lost","wrong-landing","no-arrival"]) {
    const {c,d,m,inside,portal,lair,live,graph}=exitFixture();
    const p=live[0];
    if(mode==="id") p.wcid++;
    if(mode==="name") p.name="Surface";
    if(mode==="level") c.bot.host.TryGetObjectIntProperty=(_,k)=>k===111 ? 49:k===86?31:0;
    if(mode==="mask") c.bot.host.TryGetObjectIntProperty=()=>undefined;
    if(mode==="cell") p.objCellId++;
    if(mode==="foreign") lair.exits=surfaceGuide({...lair,lb:644},[portal]);
    if(mode==="height") p.z+=2;
    if(mode==="floor") graph.clear();
    if(mode==="place") p.x-=2;
    if(mode==="ambiguous") live.push({...p,guid:9});
    if(mode==="combat") c.bot.combat.locked=1;
    if(mode==="enemy" || mode==="other-portal")
      live.push({...p,x:7,kind:mode==="enemy" ? "creature":"portal",wcid:123,guid:7});
    if(mode==="hp") c.stats.vitals[1].current=51;
    if (!["timeout","lost","wrong-landing","no-arrival"].includes(mode)) {
      assert.equal(nearbyExit(c,lair,inside,live,graph,new Set(),"reserve"),undefined,mode);
      continue;
    }
    d.observe(inside,items,live,graph,new Set());
    m.elapsed+=mode==="timeout"?10001:500;
    if (mode==="wrong-landing" || mode==="no-arrival") {
      const out={...lair.exits[0].landing};
      if(mode==="wrong-landing") { out.x+=38; d.arrival(out.objCellId); }
      d.observe(out,items,[]);
      assert.equal(m.dungeons.sites[643].reason,"unexpected-landing");
      continue;
    }
    d.observe(inside,items,mode==="lost"?[]:live,graph,new Set());
    assert.equal(d.order(inside,items,true,live)?.kind,"recall",mode);
  }
});

test("only the verified upper rooms can earn a visit and a changed landing or threat ends it", () => {
  const db=new DatabaseSync(":memory:"), name="Blighted Rank Moarsman Tunnels";
  try {
    db.exec(`CREATE TABLE dungeon(lb,name);
      CREATE TABLE placement(lb,cell,x,y,z,wcid,via);
      CREATE TABLE entity(wcid,name,kind,level);
      INSERT INTO dungeon VALUES(193,'Blighted Rank Moarsman Tunnels');
      INSERT INTO entity VALUES(37421,'Blighted Rank Moarsman','creature',40),
        (38146,'Ves the Mad','creature',80),(38154,'Blighted Rank Moarsman Tunnels','portal',NULL);
      INSERT INTO placement VALUES(193,0xc101bf,70,-150,-53.99,38146,'placed'),
        (0x4422,0x44220010,44,10,0,38154,'placed');`);
    const add=db.prepare("insert into placement values(193,0xc10346,?,0,?,37421,'placed')");
    for(let i=0;i<132;i++) add.run(i*18,i<26?-30:-54);
    const guide=()=>dungeonGuide(db,[{name,kind:"dungeon",property:"level_restriction",value:"15+",refs:["limit"]}],new Set()).sites;
    const [area]=guide();
    assert.equal(area.peak,80);
    assert.equal(area.upper.n,26);
    assert.equal(area.upper.peak,40);
    db.exec("update placement set z=-29 where wcid=38146");
    assert.equal(guide()[0].upper,undefined);
    for(const mode of ["departure","below","unproven","buffs","stamina","badGate","wrong","boss","descent","valid"]) {
      const {c,m,stock,stats}=habitat();
      c.research.dungeons.sites=[area];
      stats.level=m.level=mode==="below"?37:38;
      c.research.creatureLevels[1484]=40;
      m.yields[1484].n=mode==="unproven"?2:3;
      if (mode==="buffs") stock.active=2;
      if (mode==="stamina") stats.vitals[3].current=170;
      const d=dungeonStudy(c);
      if (["below","unproven","buffs","stamina"].includes(mode)) {
        assert.deepEqual(dungeonChoices(c,pose,[],false),[],mode);
        continue;
      }
      assert.ok(d.consider(pose,[],[]),mode);
      const run=m.dungeons.open;
      assert.equal(run.minZ,-30);
      assert.equal(run.returnFloor,Math.ceil(.8*stats.vitals[1].max));
      if (mode==="departure") continue;
      if (mode==="badGate") {
        stock.elixirs=2;
        d.observe(pose,[],[]);
        assert.equal(m.dungeons.open,undefined);
        continue;
      }
      const p={...inside,objCellId:area.upper.entry+(mode==="wrong"?1:0),z:0};
      const graph=new Map([[p.objCellId,{pos:p,neighbors:[],floorZMin:0,floorZMax:0}]]);
      d.arrival(p.objCellId);
      d.observe(p,[],[],graph,new Set());
      if (mode==="wrong") assert.equal(run.reason,"unexpected-landing");
      else {
        assert.equal(run.phase,"inside");
        m.elapsed+=4000;
        const threat=[{...p,kind:"creature",guid:99,wcid:mode==="boss"?38146:37421}];
        d.observe({...p,z:mode==="descent"?-31:0},[],threat,graph,new Set());
        if (mode==="valid") { assert.equal(run.phase,"inside"); continue; }
        assert.equal(run.reason,"boundary");
      }
      assert.equal(d.order(p,[],true,[]).kind,"recall");
    }
  } finally { db.close(); }
});

test("a path between upper rooms cannot cross a lower or unverified floor, even after a replan",()=>{
  const id=inside.objCellId,run={lb:id>>>16,cells:{},minZ:-30}, m=freshMemory(3);
  const g=new Map([0,1,2].map(i=>[id+i,{neighbors:[id+i-1,id+i+1].filter(k=>k>=id && k<=id+2),
    pos:{x:worldX(id,inside.x+6*i),y:worldY(id,inside.y),z:0},floorZMin:0,floorZMax:0}]));
  const target={...inside,kind:"hunt",key:"test",distance:12,score:60,x:inside.x+12,z:0,objCellId:id+2};
  const [walk]=roomGoals(g,inside,[target],run,m);
  assert.equal(walk.minZ,-30);
  assert.ok(route(g,inside,walk));
  assert.deepEqual(roomGoals(null,inside,[target],run,m),[]);
  for(const floor of [-31,null,undefined]) {
    g.get(id+1).floorZMin=floor;
    assert.deepEqual(roomGoals(g,inside,[target],run,m),[]);
    assert.equal(route(g,inside,walk),null);
  }
});

test("the guide separates floor count, admission, and unparsed restrictions", () => {
  const restriction = value => ({ property: "level_restriction", value });
  assert.deepEqual(admission([restriction("1 to 20"),restriction("5+"),{ property:"levels",value:"40" }]), {min:5,max:20});
  assert.equal(admission([restriction("10+"),restriction("1 - 9")]),undefined);
  assert.equal(admission([restriction("key needed")]),undefined);
});

test("admission and creature evidence are joined to a real portal by the index", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE dungeon(lb,name);
      CREATE TABLE placement(lb,cell,x,y,z,wcid,via);
      CREATE TABLE entity(wcid,name,kind,level);
      INSERT INTO dungeon VALUES(33,'Vault');
      INSERT INTO placement VALUES(33,2162944,5,5,5,45,'placed'),(88,5767168,6,6,6,51,'placed');
      INSERT INTO entity VALUES(45,'Guardian','creature',12),(51,'Vault','portal',NULL);`);
    const rows = [{ name:"Vault",kind:"dungeon",property:"level_restriction",value:"10+",refs:["limit"] }];
    const index = () => dungeonGuide(db,rows,new Set()).sites;
    const [vault] = index();
    assert.equal(vault.entrances[0].wcid,51);
    assert.equal(vault.min,10);
    assert.equal(vault.peak,12);
    rows.push({ name:"Vault",kind:"dungeon",property:"related_quest",value:"Treasures",refs:["link"] },
      { name:"Treasures",kind:"quest",property:"suggested_level",value:"5 or higher",refs:["guide"] });
    assert.deepEqual(index()[0].recommended,{level:5,quest:"Treasures",refs:["link","guide"]});
    assert.equal(index()[0].min,10);
    rows.push({ name:"Treasures",kind:"quest",property:"suggested_level",value:"50+",refs:["other"] });
    assert.equal(index()[0].recommended,undefined);
    rows.push({ name:"Guardian",kind:"creature",property:"level_wiki",value:"18",refs:["other"] });
    assert.equal(index()[0].alternatePeak,undefined);
    rows.push({ name:"Guardian",kind:"creature",property:"level_world_database",value:"12",refs:["match"] });
    assert.equal(index()[0].alternatePeak,18);
    assert.equal(index()[0].mean,12);
    assert.ok(index()[0].refs.includes("match"));
    db.exec(`INSERT INTO placement VALUES (33,2162945,6,6,5,45,'placed'),
       (33,2162946,6,6,11,45,'placed'),(33,2162947,40,40,5,45,'placed')`);
    assert.deepEqual(index()[0].spacing,[{level:12,n:4,single:2,paired:2}]);
    db.exec("UPDATE placement SET via='generator' WHERE cell=2162947");
    assert.equal(index()[0].spacing,undefined);
    assert.deepEqual(dungeonGuide(db,rows,new Set([45])).sites,[]);
    assert.deepEqual(dungeonGuide(db,rows,new Set([51])).sites,[]);
    db.exec("INSERT INTO dungeon VALUES(34,'Vault')");
    assert.deepEqual(index(),[]);
  } finally { db.close(); }
});

test("an estate shortcut needs explicit access, consistent restrictions and unique endpoints", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE dungeon(lb,name);
      CREATE TABLE placement(lb,cell,x,y,z,wcid,via);
      CREATE TABLE entity(wcid,name,kind,level);
      INSERT INTO dungeon VALUES(33,'Cellar'),(72,'Hub');
      INSERT INTO placement VALUES(33,2162944,5,5,5,45,'placed'),(88,5767427,6,6,6,51,'placed'),
        (72,4718872,10,10,0,90,'placed');
      INSERT INTO entity VALUES(45,'Guardian','creature',12),(51,'Cellar Portal','portal',NULL),
        (90,'Estate','portal',NULL);`);
    const rows = [];
    const add = (kind,name,property,value) => rows.push({kind,name,property,value,refs:[property]});
    add("item","Facility Hub Portal Gem","destination","Hub");
    add("item","Facility Hub Portal Gem","uses","unlimited");
    add("quest","Hub","required_level","10 or higher");
    add("dungeon","Hub","landblock","0048");
    const claim = (key,val) => add("dungeon","Cellar",key,val);
    claim("quest_flag_required","none");
    claim("level_restriction","10+ (lowered from 12+ in Update; 12+ added in Patch)");
    const index = () => dungeonGuide(db,rows,new Set()).sites;
    assert.deepEqual(index(),[]);
    claim("alternate_access","Estate portal in the 10+ section of the Hub");
    assert.deepEqual(index(),[]);
    claim("level_requirement","10+");
    const [found] = index();
    assert.equal(found.shortcut.wcid,90);
    assert.equal(found.shortcut.section,10);
    assert.equal(found.entrances[0].building,true);
    assert.equal(found.entrances[0].objCellId,5767427);
    assert.ok(found.refs.includes("alternate_access"));
    claim("alternate_access","Elsewhere portal in 10+ section of Hub");
    assert.deepEqual(index(),[]);
    rows.pop();
    claim("quest_flag_required","yes");
    assert.deepEqual(index(),[]);
    rows.pop();
    db.exec("INSERT INTO dungeon VALUES(88,'Crypt')");
    assert.deepEqual(index(),[]);
    db.exec("DELETE FROM dungeon WHERE lb=88; INSERT INTO placement VALUES(88,5767426,7,7,7,51,'placed')");
    assert.deepEqual(index(),[]);
  } finally { db.close(); }
});

test("each review reads only the requested level and can respond to a stamina drain", () => {
  const db = new DatabaseSync(":memory:");
  const { c,m,events } = fixture();
  try {
    db.exec("CREATE TABLE claim(kind,name,property,value,refs)");
    const add = db.prepare("INSERT INTO claim VALUES(?,?,?,?,?)");
    for (const [name,property,value,kind = 'attribute'] of [
      ["Health","formula","Endurance / 2"],
      ["Health","formula","Endurance x1 / 2, no additive bonus, rounded half up","mechanic"],
      ["Stamina","formula","Endurance x1 / 1, no additive bonus","mechanic"],
      ["Stamina","endurance","each point of Endurance adds one point of maximum Stamina"],
      ["Vitae","effect","skills and max health, stamina, mana reduced by vitae loss percentage","mechanic"],
      ["Vitae","recovery","gaining experience points","mechanic"],
      ["Vitae","indicator","shown only while multiplier below 1.0","mechanic"],
      ["Burden","carrying_capacity_formula","150 x current Strength","mechanic"],
      ["Burden","movement_modifier","1.0 below 100%, linear 1.0 to 0.0 between 100% and 200%, 0.0 at 200%+","mechanic"],
      ["Healing","out_of_combat_difficulty","twice the amount of health missing","skill"],
      ["Healing","combat_difficulty","twice the missing health multiplied by 1.1 combat modifier","skill"],
      ["Stamina","regeneration","doubles crouching, triples lying down"],
      ["Health","regeneration","slow; faster crouching, fastest lying down"],
      ["Vital rank 40","total_experience_cost","42,160"],
      ["Vital rank 80","total_experience_cost","507,130"],
      ["Table","level_20_cumulative_xp","1,000,000","mechanic"],
      ["Table","level_21_cumulative_experience","1,200,000","mechanic"],
    ]) add.run(kind,name,property,JSON.stringify(value),JSON.stringify([name+"-"+kind]));
    const guide = c.research.vitals = lookupVitals(db,20);
    assert.equal(guide.healing.combat,2.2);
    assert.equal(guide.healing.peace,2);
    assert.deepEqual(guide.rest.refs,["Stamina-attribute"]);
    assert.deepEqual(guide.healthRest.refs,["Health-attribute"]);
    assert.deepEqual(guide.levels,{20:1000000});
    assert.deepEqual(lookupVitals(db,21).levels,{21:1200000});
    assert.equal(lookupVitals(db,NaN),undefined);
    c.stats.vitals[3].ranks = 62;
    c.stats.attributes[1] = { current:80 };
    c.bot.host.TryGetBurden = () => 163;
    const survey = readiness(c);
    survey.observe();
    const initial = c.health.enduranceReview;
    assert.equal(initial.expected,165);
    assert.equal(c.health.load.unaugmentedCapacity,12000);
    assert.equal(c.health.load.modifier,.37);
    assert.ok(c.health.refs.includes("Burden-mechanic"));
    m.elapsed += 22000;
    c.stats.vitals[3].current -= 50;
    c.stats.totalXp = 0;
    survey.observe();
    assert.ok(c.health.enduranceReview.target > initial.target);
    assert.equal(events.at(-1).restored,true);
    assert.ok(c.health.refs.includes("Health-mechanic"));
    assert.ok(c.health.refs.includes("Stamina-mechanic"));
    assert.ok(c.health.refs.includes("Stamina-attribute"));
    assert.equal(c.stats.totalXp,0);
    c.stats.level = 21;
    c.stats.totalXp = 1210000;
    survey.observe();
    assert.equal(events.at(-1).budget,1210000);
    c.research.vitals = lookupVitals(db,21);
    survey.observe();
    assert.equal(events.at(-1).budget,1200000);
    assert.equal(events.at(-1).levelXp,1200000);
    const count = events.length;
    survey.observe();
    assert.equal(events.length,count);
    const before = c.health;
    assert.equal(before.vitae,undefined);
    c.bot.host.TryGetVitae = () => .95;
    c.bot.host.GetPlayerId=()=>101;
    c.bot.host.TryGetObjectIntProperty=(id,k)=>id===101 ? ({129:1000,139:14})[k]:undefined;
    c.stats.vitals[1].max = 106;
    c.stats.vitals[3].max = 157;
    survey.observe();
    assert.deepEqual(c.health.vitae,{multiplier:.95,health:106,stamina:157});
    assert.deepEqual(events.at(-1).vitae,{multiplier:.95,health:106,stamina:157,
      deathLevel:14,nextXp:434,remainingXp:6975});
    assert.deepEqual(vitaeCost(Math.fround(.95),30,0),{deathLevel:30,nextXp:9551,remainingXp:53113});
    for(const args of [[.95,14,1434],[.95,0,0],[.945,14,0],[.95,14],[1,14,0],[.95,14,-1]])
      assert.equal(vitaeCost(...args),undefined);
    assert.equal(c.health.expected,112);
    assert.equal(c.health.targetRank,before.targetRank);
    assert.equal(c.health.deficit,before.deficit);
    assert.equal(c.health.enduranceReview.deficit,before.enduranceReview.deficit);
    assert.ok(events.at(-1).refs.includes("Vitae-mechanic"));
    c.bot.host.TryGetVitae = () => 1;
    survey.observe();
    assert.equal(c.health.vitae,undefined);
    assert.equal(events.length,count+2);
    add.run("mechanic","Vitae","effect",JSON.stringify("different rule"),'["conflict"]');
    assert.equal(lookupVitals(db,21).vitae,undefined);
  } finally { db.close(); }
});

test("a confirmed temporary penalty defers risky revisits while easier field work can restore the build", () => {
  const { c,m } = fixture();
  c.pack = () => ({ kits:1, kitUses:10 });
  c.health = { vitae:{multiplier:.95} };
  assert.equal(dungeonChoices(c,pose,items)[0].lb,site.lb);
  m.dungeons.sites[site.lb] = {reason:"withdrawal",entries:1,value:0};
  assert.equal(dungeonChoices(c,pose,items).length,0);
  delete c.health.vitae;
  assert.equal(dungeonChoices(c,pose,items)[0].lb,site.lb);
});

test("a short carry deficit can reserve one rank while healthy, with a live price and recent income", () => {
  const { c,m } = fixture();
  const s = c.stats.attributes[1] = { base:80, current:80, ranks:19, nextCost:1360 };
  const rule = { perStrength:150 };
  const review = { budget:83511, pressure:.4, deficit:0 };
  const choose = (percent=163) => {
    review.load = loadAssessment(rule,s,percent);
    return travelPriority(c.stats,m,review);
  };
  m.metrics.lastXpMs = m.elapsed;
  c.stats.unspentXp = 900;
  assert.equal(choose().saving,true);
  m.elapsed += 30000;
  assert.equal(choose(),undefined);
  c.stats.unspentXp = 1400;
  assert.equal(choose().key,"attributes:1");
  assert.equal(choose(159),undefined);
  assert.equal(choose(183),undefined);
  assert.equal(choose(null),undefined);
  assert.equal(loadAssessment(undefined,s,163),undefined);
  assert.equal(loadAssessment(rule,s,220).modifier,0);
  s.current = 79;
  assert.equal(choose(),undefined);
  s.current = 80;
  review.deficit = 3;
  assert.equal(choose(),undefined);
  review.deficit = 0;
  c.stats.vitals[1].current = 33;
  assert.equal(choose(),undefined);
  c.stats.vitals[1].current = 100;
  m.travelRaiseAfter = m.elapsed + 45000;
  assert.equal(choose(),undefined);
  m.elapsed += 45000;
  assert.equal(choose().cost,1360);
  s.nextCost = 1777;
  c.stats.unspentXp = 1800;
  assert.equal(choose(),undefined);
});

test("health budgeting uses earned ranks and Endurance even when effective HP is depressed", () => {
  const { c } = fixture();
  const guide = vitalGuide([
    { kind:"attribute", name:"Health", property:"formula", value:"Endurance / 2", refs:["a"] },
    { kind:"mechanic", property:"level_20_cumulative_xp", value:"1,000,000", refs:["b"] },
    ...[50,60,70].map((rank,i) => ({ kind:"attribute", name:"Vital rank " + rank,
      property:"total_experience_cost", value:String(50000*2**i), refs:["v"+rank] })),
  ]);
  c.stats.vitals[1].max = 106;
  const healthy = healthAssessment(guide,c.stats);
  assert.equal(healthy.expected,112);
  assert.equal(healthy.deficit,0);
  assert.equal(healthy.targetRank,60);
  const hurt = healthAssessment(guide,c.stats,1);
  assert.ok(hurt.deficit > 0 && hurt.targetRank <= 70);
  assert.equal(healthAssessment(guide,{ ...c.stats, totalXp:0 }),undefined);
});

test("a fresh trickle of stamina is reserved through a quiet break, with emergency heals still available", () => {
  const { c,m } = fixture();
  let rows;
  c.bot.vt = { support:{ supplies:{ status:() => ({}), setSessionItems:r => rows=r } } };
  c.variant = "adaptive";
  c.health = { healing:{ missing:28, topOffBelow:26 } };
  const update = provision(c);
  const inv = [{ guid:55, wcid:629, name:"Adept Healing Kit", stackSize:1 }];
  function offer(health,stamina) {
    c.stats.vitals[1] = { current:health, max:130 };
    c.stats.vitals[3] = { current:stamina, max:189 };
    update(inv,inv);
    return rows.length;
  }
  assert.equal(offer(102,5),0);
  assert.equal(offer(77,5),1);
  m.fatigue = { start:c.now };
  assert.equal(offer(102,15),0);
  delete m.fatigue;
  c.goal = { kind:"recover", initialStamina:2 };
  assert.equal(offer(102,15),0);
  assert.equal(offer(65,15),1);
  delete c.goal;
  assert.equal(offer(102,15),1);
});

test("only a stocked campaign kit can anticipate a high return floor", () => {
  const {c,m}=fixture();
  c.variant="adaptive";
  c.stats.vitals[1]={current:114,max:138};
  c.stats.vitals[3]={current:158,max:199};
  c.health={healing:{skill:143,missing:24,topOffBelow:27}};
  const inv=[{guid:55,wcid:628,stackSize:1}];
  let uses=12,healAt=60;
  const host=c.bot.host;
  Object.assign(host,{GetPlayerId:()=>51,TryGetPlayerInventory:()=>inv,
    TryGetPlayerStats:()=>c.stats,TryGetObjectIntProperty:(id,k)=>k===92?uses:null});
  const options={getValue:k=>k==="HealAt"?healAt:undefined};
  const supplies=createSupplies({host,options,now:()=>c.now,log(){}});
  c.bot.vt={support:{supplies}};
  const update=provision(c);
  const needed=()=>{update(inv,inv);return supplies.slot.wants({inCombat:true});};
  assert.equal(needed(),false);
  m.dungeons.open={phase:"inside",stepUp:true,returnFloor:111};
  assert.equal(needed(),true);
  uses=5;
  assert.equal(needed(),false);
  uses=6;
  healAt=0;
  assert.equal(needed(),false);
  healAt=70;
  assert.equal(needed(),false);
  healAt=60;
  c.stats.vitals[3].current=50;
  assert.equal(needed(),false);
  c.stats.vitals[3].current=158;
  m.dungeons.open.phase="return";
  assert.equal(needed(),false);
  delete m.dungeons.open;
  c.stats.vitals[1].current=105;
  c.health.healing.missing=33;
  m.prospects={open:{challenge:true,arrived:1,target:20}};
  assert.equal(needed(),true);
  m.prospects.open.left=c.now;
  assert.equal(needed(),false);
  c.stats.vitals[1].current=61;
  assert.equal(needed(),true);
});

test("the observed Healing skill delays a small top-off without masking a large hit", () => {
  const { c, events } = fixture();
  c.stats.skills = { 21: { training:2, current:147 } };
  c.stats.vitals[1] = { current:128,max:141,ranks:76 };
  const guide = { costs:[{ rank:76,xp:100000,ref:"xp" }], levels:{}, refs:[],
    healing:{ combat:2.2, peace:2, refs:["skill"] } };
  let rows;
  c.bot.vt = { support:{ supplies:{ status:() => ({}),setSessionItems:r => rows = r } } };
  const inventory = [{ guid:55, wcid:628, stackSize:1 }];
  const update = provision(c);
  function refresh() {
    c.health = healthAssessment(guide,c.stats);
    update(inventory,inventory);
    return rows.length;
  }
  assert.equal(refresh(),0);
  assert.equal(c.health.healing.combat,29);
  assert.equal(c.health.healing.peace,26);
  assert.ok(c.health.refs.includes("skill"));
  assert.equal(events.at(-1).reason,"small-heal");
  c.stats.vitals[1].current = 76;
  assert.equal(refresh(),1);
  c.stats.vitals[1].current = 128;
  c.stats.skills[21].current = 40;
  assert.equal(refresh(),1);
  c.stats.skills[21].training = 1;
  assert.equal(refresh(),1);
  assert.equal(c.health.healing,undefined);
});

test("vital priority protects only a near, live price and releases when progress stops", () => {
  const { c,m } = fixture();
  const review = { pressure:.9, deficit:6, rank:60, expected:112 };
  const choose = () => healthPriority(c.stats,m,review);
  c.stats.vitals[1].nextCost = 1000;
  c.stats.unspentXp = 850;
  m.metrics.lastXpMs = m.elapsed;
  assert.equal(choose().saving,true);
  m.elapsed += 61000;
  assert.equal(choose(),undefined);
  c.stats.unspentXp = 1100;
  assert.deepEqual(choose(),{ key:"vitals:1", group:"vitals",id:1,before:60,cost:1000 });
  m.creditAfter = m.elapsed + 1500;
  assert.equal(choose(),undefined);
  m.elapsed += 1800;
  review.pressure = 0;
  assert.equal(choose(),undefined);
  review.deficit = 12;
  assert.equal(choose().cost,1000);
  c.stats.vitals[1].ranks++;
  assert.equal(choose(),undefined);
});

test("the reserve counts field and indoor losses only since a confirmed Health raise",()=>{
  const db=new DatabaseSync(":memory:");
  db.exec("CREATE TABLE events(seq INTEGER PRIMARY KEY, type TEXT, data TEXT)");
  const insert=db.prepare("INSERT INTO events(type,data) VALUES (?,?)");
  const raise=JSON.stringify({kind:"raise",key:"vitals:1"});
  insert.run("death",JSON.stringify({at:3000,pose}));
  insert.run("confirmed",raise);
  assert.deepEqual(lossesSinceHealth(db),[]);
  insert.run("death",JSON.stringify({at:70000,pose:inside}));
  insert.run("unconfirmed",raise);
  insert.run("confirmed",JSON.stringify({kind:"raise",key:"vitals:3"}));
  insert.run("death",JSON.stringify({at:180000,pose}));
  assert.deepEqual(lossesSinceHealth(db),[70000,180000]);
  insert.run("death",JSON.stringify({at:280000,pose}));
  assert.deepEqual(lossesSinceHealth(db),[180000,280000]);
  db.close();
});

test("two distinct losses can protect one ACC-budgeted rank without raising travel requirements",()=>{
  const {c,m}=fixture();
  c.research.vitals={levels:{20:1000000},refs:[],costs:[
    {rank:60,xp:100000,ref:"a"},{rank:70,xp:200000,ref:"b"}]};
  m.research={investments:{}};
  const check=readiness(c);
  const growth=development(c,{},{});
  const choose=()=>{check.observe();return healthPriority(c.stats,m,c.health)};
  m.elapsed=4000000;
  m.metrics.lastXpMs=m.elapsed;
  c.stats.vitals[1].nextCost=15000;
  c.stats.vitals[1].max=91;
  c.stats.unspentXp=8600;
  for (const pair of [[3900000],[3900000,3950000],[1200000,3900000],[1300000,2100000],[3500000,4100000]]) {
    m.lossesSinceHealth=pair;
    assert.equal(choose(),undefined);
  }
  m.lossesSinceHealth=[1800000,2900000];
  assert.equal(choose().saving,true);
  assert.equal(c.health.reserve.targetRank,65);
  assert.equal(c.health.expected,112);
  assert.equal(c.health.deficit,0);
  assert.equal(c.health.targetRank,60);
  m.elapsed+=61000;
  assert.equal(choose(),undefined);
  c.stats.unspentXp=25000;
  c.stats.vitals[1].nextCost=20001;
  assert.equal(choose(),undefined);
  c.stats.vitals[1].nextCost=15000;
  c.stats.vitals[1].ranks=65;
  assert.equal(choose(),undefined);
  c.stats.vitals[1].ranks=60;
  growth.confirmed({key:"attributes:2"});
  const order=choose();
  assert.equal(order.cost,15000);
  growth.confirmed(order);
  assert.equal(healthPriority(c.stats,m,c.health),undefined);
  assert.equal(choose(),undefined);
});

test("a controlled return can unlock one trophy inside an independently eligible peer dungeon",()=>{
  const {c,m}=fixture(),db=new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE events(seq INTEGER PRIMARY KEY,type,data)");
    const insert=(type,data)=>db.prepare("INSERT INTO events(type,data) VALUES(?,?)").run(type,JSON.stringify(data));
    const lair={...site,lb:643,name:"The Dark Lair",mean:28,peak:30,max:40,exits:[{wcid:10850}],
      population:[{wcid:11726,level:30,n:30},{wcid:11480,level:20,n:10}]};
    const bag={kits:3,kitUses:42,burdenPercent:91,free:5,mainFree:3};
    const plan={lb:643,name:lair.name,level:31};
    const result={...plan,entered:true,reason:"withdrawal",controlled:true,closeCall:false,exitHp:101,
      minHp:101,minStamina:169,landingHp:128,returnMs:21068,recallLoss:0,entryUses:43,remainingUses:42,
      indoorXp:23400,indoorKills:3,comparisonRate:8977,previousRate:1132};
    insert("dungeon-plan",plan);
    insert("dungeon-result",result);
    const prior=m.dungeons.sites[643]={entries:4,deaths:1,visits:5,reason:"withdrawal",closeCall:true,
      recallLoss:10,value:-.1483,build:{level:31,hp:154,stamina:221},encounters:{known:3,near:0}};
    c.pack=()=>bag;
    c.health={pressure:0,expected:154,deficit:0};
    c.stats.level=m.level=31;
    c.stats.vitals={1:{current:154,max:154},3:{current:221,max:221}};
    c.research.dungeons.sites=[lair];
    c.research.creatureLevels={11726:30,11480:20};
    c.research.dungeons.network={towns:[{name:"Redspire",gate:{wcid:42836}}]};
    c.research.trophies=[{lb:643,wcid:10844,source:11726,level:30,points:[inside],rewards:4,
      town:"Redspire",gate:42836,xp:750000}];
    const pick=()=>dungeonChoices(c,pose,items)[0];
    const regular=pick();
    assert.ok(regular);
    assert.equal(regular.trophy,undefined);
    restoreDungeonBuilds(db,m.dungeons.sites);
    assert.equal(prior.provenReturn,true);
    assert.equal(pick().trophy,10844);
    assert.equal(pick().score,regular.score);
    assert.equal(pick().returnFloor,108);
    for (const [o,key,value] of [[bag,"kitUses",11],[bag,"free",4],[prior,"triedTrophy",true],
      [prior,"deaths",2],[prior,"until",c.now+1],[prior,"recallLoss",33],[lair,"exits",[]],
      [c.health,"vitae",{multiplier:.98}],[c.stats.vitals[3],"current",172],[c.stats.vitals[1],"current",149]]) {
      const old=o[key];o[key]=value;
      assert.equal(pick()?.trophy,undefined,key);
      o[key]=old;
    }
    for (const change of [{landingHp:0},{controlled:false},{entryUses:48},{returnMs:40000},
      {reason:"death"},{trophy:10844},{minStamina:70},{minHp:93},{indoorKills:2}]) {
      insert("dungeon-plan",plan);
      insert("dungeon-result",{...result,...change});
      delete prior.provenReturn;
      restoreDungeonBuilds(db,m.dungeons.sites);
      assert.equal(pick()?.trophy,undefined,JSON.stringify(change));
    }
  } finally {db.close();}
});

test("the previous build comes from the last entered visit and the adjacent character sheet", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE events(seq INTEGER PRIMARY KEY,type,data)");
    const insert = (type,data)=>db.prepare("INSERT INTO events(type,data) VALUES(?,?)").run(type,JSON.stringify(data));
    const visit = (at,entered,level) => {
      insert("dungeon-plan",{lb:10,name:"Vault",at,hp:51,stamina:80,level});
      insert("dungeon-result",{lb:10,name:"Vault",entered});
    };
    const recover = () => {
      const sites = {10:{entries:1}};
      restoreDungeonBuilds(db,sites);
      return sites[10].build;
    };
    insert("sample",{at:1000,maxHp:52,maxStamina:82});
    visit(2000,true,9);
    visit(5000,false,15);
    assert.deepEqual(recover(),{level:9,hp:52,stamina:82});
    visit(40000,true,16);
    assert.equal(recover(),undefined);
  } finally { db.close(); }
});

test("a profitable withdrawal needs a complete, uninterrupted record of the indoor fights and return",()=>{
  for (const mode of ["complete","gap","landing","overrun","wrong-block","late","unpaid"]) {
    const db=new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE events(seq INTEGER PRIMARY KEY,type,data)");
      const insert=(type,data)=>db.prepare("INSERT INTO events(type,data) VALUES(?,?)").run(type,
        JSON.stringify({name:site.name,lb:site.lb,...data}));
      const sites={[site.lb]:{entries:1,reason:"withdrawal",build:{level:19,hp:110,stamina:160}}};
      insert("dungeon-plan",{level:19,at:100});
      insert("dungeon-phase",{phase:"inside",at:1000});
      if(mode==="gap") insert("session",{at:1100});
      const fight={at:2000,gain:50,pose:mode==="wrong-block"?lobby:inside,level:19,creatureLevel:20};
      for (const creatureLevel of [12,12,12,12,20,20]) insert("combat-yield",{...fight,creatureLevel});
      insert("dungeon-phase",{phase:"return",at:11000});
      insert("combat-yield",{...fight,at:12000});
      insert("dungeon-result",{at:31000,reason:"withdrawal",entered:true,closeCall:false,indoorMs:10000,
        minHp:49,landingHp:mode==="landing"?undefined:50,exitHp:75,recallLoss:25,returnMs:20000,crowd:2,
        comparisonRate:mode==="unpaid"?80:150,previousRate:100,indoorXp:300,indoorKills:mode==="overrun"?5:6});
      restoreDungeonBuilds(db,sites);
      assert.deepEqual(sites[site.lb].encounters,["complete","late"].includes(mode)?{known:6,near:2}:undefined,mode);
    } finally { db.close(); }
  }
});

test("a stronger build can take just one shorter sample after a measured withdrawal",()=>{
  const {c,m,d}=fixture();
  const bag={kits:1,kitUses:12,burdenPercent:80};
  c.pack=()=>bag;
  c.health={deficit:2,pressure:.15,expected:114};
  c.stats.vitals[3].current=150;
  c.research.dungeons.sites=[{...site,mean:19,peak:20,population:[{level:20,wcid:12,n:40}]}];
  c.research.creatureLevels={12:20};
  m.yields={12:{n:4,sum:1000}};
  const prior=m.dungeons.sites[site.lb]={reason:"withdrawal",deaths:0,entries:1,value:-.55,visits:1,
    build:{level:19,hp:110,stamina:160},withdrawal:{minHp:49,exitHp:75,rate:150},encounters:{near:2,known:6},
    closeCall:true,recallLoss:25};
  const pick=()=>dungeonChoices(c,pose,items)[0];
  assert.equal(pick().shorter,true);
  assert.equal(pick().returnFloor,90);
  for(const [o,k,v] of [[prior,"withdrawal",undefined],[prior,"entries",2],[prior,"deaths",1],
    [prior,"until",c.now+1],[prior,"recallLoss",34],[prior.build,"level",20],[prior.withdrawal,"minHp",35],
    [prior.encounters,"near",1],[c.health,"pressure",.3],[c.health,"vitae",{multiplier:.99}],
    [bag,"kitUses",9],[m.yields[12],"n",2],[c.stats.vitals[3],"current",131]]) {
    const old=o[k]; o[k]=v;
    assert.equal(pick(),undefined,k);
    o[k]=old;
  }
  d.consider(pose,items);
  d.sent(d.order(pose,items));
  d.arrival(inside.objCellId);
  d.observe(inside,items,[]);
  m.elapsed+=45000;
  m.lastXp+=800;
  m.metrics.kills+=2;
  m.dungeons.open.encounters={known:2,near:2};
  d.observe(inside,items,[]);
  assert.equal(m.dungeons.open.reason,"peer-reserve");
});

test("only an intermediate field trip yields to a ready dungeon containing a majority of peers", () => {
  for(const eligible of [true,false]) {
    const {c,m}=fixture(),results=[];
    const field={active:true,canUpgrade:eligible,finish(reason){this.active=false;results.push(reason);}};
    const d=dungeonStudy(c,field);
    assert.equal(d.consider(pose,items),undefined);
    assert.equal(field.active,true);
    m.elapsed+=16000;
    c.research.dungeons.sites[0]={...site,mean:18,population:[{wcid:5,level:18,n:40}]};
    assert.equal(!!d.consider(pose,items),eligible);
    assert.deepEqual(results,eligible?["upgrade"]:[]);
  }
});

test("growing past a loss reduces the penalty only after all revisit checks pass", () => {
  const { c,m } = fixture();
  c.research.dungeons.sites[0] = {...site,peak:15};
  c.pack = () => ({kits:1,kitUses:12});
  c.health = { expected:112, enduranceReview:{expected:165}, pressure:0 };
  const prior = m.dungeons.sites[site.lb] = {entries:1,deaths:1,reason:"death",value:-.55,
    until:c.now+5000,build:{level:12,hp:70,stamina:106}};
  const choice = () => dungeonChoices(c,pose,items)[0];
  assert.equal(choice(),undefined);
  m.elapsed += 6000;
  const eligible = choice();
  assert.equal(eligible.penaltyWeight,.25);
  assert.ok(eligible.reserve >= .75*165);
  c.stats.vitals[3].current = 120;
  assert.equal(choice(),undefined);
  c.stats.vitals[3].current = 127;
  c.health.expected = 72;
  assert.ok(choice().score < eligible.score);
  c.health.expected = 112;
  prior.deaths++;
  assert.equal(choice().penaltyWeight,undefined);
  prior.deaths--;
  prior.build.level = 19;
  assert.equal(choice().penaltyWeight,undefined);
});

test("a missing gem, admission ceiling, exhaustion or serious injuries rule out unsafe plans", () => {
  const { c, m } = fixture();
  assert.equal(dungeonChoices(c,pose,[{ guid:4,name:"Pass",wcid:31 }]).length,0);
  assert.equal(dungeonChoices(c,pose,items)[0].shortcut,true);
  c.health = { pressure:1 };
  assert.deepEqual(dungeonChoices(c,pose,items),[]);
  delete c.health;
  c.stats.vitals[3].current = 0;
  assert.deepEqual(dungeonChoices(c,pose,items),[]);
  c.stats.vitals[3].current = 110;
  const direct = dungeonChoices(c,landing,[])[0];
  assert.equal(direct.shortcut,false);
  assert.equal(direct.gate.objCellId,0x78220001);
  m.dungeons.bounds[entry.wcid] = { max: 16 };
  assert.deepEqual(dungeonChoices(c,pose,items),[]);
});

test("a personal Hub landing can reach a better outdoor group without claiming a dungeon entry", () => {
  const row=(type,e={})=>({type,data:JSON.stringify(e)});
  const stamp=row("arrival",{goal:"portal:573:hub",cell:0x78220001,at:510000});
  const step=row("dungeon-phase",{phase:"approach",reason:"near-entrance",lb:site.lb,at:511000});
  assert.deepEqual(replayLandings([stamp,row("session"),step]),{});
  assert.deepEqual(replayLandings([row("arrival",{goal:"portal:573:hub",cell:0x78220101,at:510000}),step]),{});
  const landings=replayLandings([stamp,step]);
  assert.equal(landings[site.lb].wcid,573);
  const make=()=>{
    const {c,m,events}=fixture();
    const ground={...entry,objCellId:0x79220001,level:20,wcid:15,via:"placed"};
    const local={...site,peak:30,grounds:[ground,{...ground,x:15}]};
    c.research.dungeons.sites=[local];
    c.health={pressure:0,deficit:1};
    c.pack=()=>({kits:1,kitUses:10,burdenPercent:106});
    c.research.creatureLevels={5:8,15:20,19:50};
    const field=fieldStudy(c),d=dungeonStudy(c,field);
    m.dungeons.landings=landings;
    for(let i=0;i<10;i++)evidence(m.prospects,"combat-yield",{wcid:5,gain:1040,pose,at:m.elapsed-i*5000});
    return {c,m,d,field,local,events};
  };
  for(const change of [({m})=>{m.dungeons.landings={}},({local})=>local.grounds.pop(),
      ({local})=>local.grounds.push({...entry,x:99,wcid:19,level:50}),
      ({m})=>{m.dungeons.bounds[573]={min:21}},({c})=>{c.health.vitae={multiplier:.96}}]) {
    const x=make();
    change(x);
    assert.ok(!x.d.consider(pose,items));
  }
  const {c,m,d,field,events}=make();
  assert.ok(d.consider(pose,items));
  assert.equal(events.at(-2).type,"field-transit-plan");
  d.sent(d.order(pose,items));
  d.arrival(lobby.objCellId);
  m.elapsed+=5000;
  d.observe(lobby,items,[gate]);
  const outside={...entry,objCellId:0x78220001};
  m.elapsed+=30000;
  d.observe(outside,items,[]);
  assert.equal(field.active,false);
  const b=make();
  b.d.consider(pose,items);
  b.d.sent(b.d.order(pose,items));
  b.d.arrival(lobby.objCellId);
  b.d.observe(lobby,items,[gate]);
  b.m.elapsed+=35000;
  b.d.arrival(outside.objCellId);
  b.d.observe(outside,items,[]);
  assert.equal(b.d.active,false);
  assert.equal(b.field.active,true);
  assert.equal(b.m.prospects.open.target,20);
  assert.equal(b.m.prospects.open.transferMs,35000);
  assert.ok(!b.events.some(e=>e.type==="dungeon-plan"||e.type==="dungeon-result"));
  assert.deepEqual(b.m.dungeons.sites,{});
});

test("personal suppliers outside the adjacent blocks require one unambiguous ACC placement", () => {
  const db=new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE placement(cell,x,y,z,wcid,via);
      CREATE TABLE entity(wcid,name,kind);
      CREATE TABLE conflict(wcid);
      INSERT INTO entity VALUES(20,'Merchant','vendor');
      INSERT INTO placement VALUES(2880635138,81,107,65,20,'placed')`);
    const key="shop:20:2880635138", v={bought:10000,blocked:0,quote:{kitCost:16}};
    const report={wcid:20,name:"Merchant",kind:"vendor",basis:"observation",
      predicate:"soldKitInside",value:2880635138,samples:2,until:6000000};
    const seek={elapsed:5000000,markets:{[key]:{blocked:2,failedAt:1200000}}};
    assert.equal(lookupSuppliers(db,seek,[report],5000000)[0].kitLead,true);
    for (const [o,k,v] of [[report,"samples",1],[report,"value",2880635137],[report,"name","Other"],
        [report,"until",5000000],[report,"basis","guide"],[seek.markets[key],"failedAt",1600000],
        [seek.markets[key],"blocked",3],[seek,"noKits",{20:{at:4500000}}]]) {
      const old=o[k];o[k]=v;
      assert.deepEqual(lookupSuppliers(db,seek,[report],5000000),[],k);
      o[k]=old;
    }
    const m={elapsed:2500000,markets:{[key]:v}};
    assert.equal(lookupSuppliers(db,m)[0].supplierKey,key);
    for (const [k,value] of [["blocked",1],["bought",2500001],["quote",{}]]) {
      const old=v[k];v[k]=value;
      assert.deepEqual(lookupSuppliers(db,m),[]);
      v[k]=old;
    }
    const prior={elapsed:5000000,markets:{[key]:{blocked:1,failedAt:200000,quote:{at:50000,kitCost:16}}}};
    const opened={wcid:20,kind:"vendor",basis:"observation",samples:1,predicate:"openedShop",value:2880635138};
    const stocked={...opened,predicate:"stockedKits",value:true};
    assert.equal(lookupSuppliers(db,prior,[opened,stocked])[0].corroborated,true);
    const repeated={elapsed:5000000,markets:{[key]:{blocked:2,failedAt:200000,quote:{at:50000,kitCost:16}}}};
    assert.equal(lookupSuppliers(db,repeated,[opened,stocked])[0].retry,true);
    assert.deepEqual(lookupSuppliers(db,{...repeated,elapsed:3700000},[opened,stocked]),[]);
    assert.deepEqual(lookupSuppliers(db,repeated,[opened,stocked,{...opened,predicate:"blockedApproach",samples:2}]),[]);
    repeated.markets[key].blocked=3;
    assert.deepEqual(lookupSuppliers(db,repeated,[opened,stocked]),[]);
    assert.equal(lookupSuppliers(db,{...m,elapsed:4000000})[0].supplierKey,key);
    assert.deepEqual(lookupSuppliers(db,{...m,elapsed:21610000}),[]);
    for (const evidence of [[opened],[stocked],[{...opened,value:2880635137},stocked],
      [opened,stocked,{...stocked,value:false}],[opened,stocked,{...opened,predicate:"blockedApproach",samples:2}]])
      assert.deepEqual(lookupSuppliers(db,prior,evidence),[]);
    db.exec("INSERT INTO conflict VALUES(20)");
    assert.deepEqual(lookupSuppliers(db,m),[]);
    db.exec("DELETE FROM conflict; INSERT INTO placement SELECT * FROM placement");
    assert.deepEqual(lookupSuppliers(db,m),[]);
  } finally {db.close()}
});

test("Town Network searches around the ACE landings for Nanto and Eastham",()=>{
  const db=new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE entity(wcid,name,kind,level);CREATE TABLE conflict(wcid);
      CREATE TABLE placement(lb,cell,x,y,z,wcid,via);
      INSERT INTO entity VALUES (41,'Portal to Town Network','portal',NULL),
        (42815,'Eastham Portal','portal',NULL),(42820,'Portal to Holtburg','portal',NULL),
        (42843,'Portal to Nanto','portal',NULL),(42835,'Portal to Sanamar','portal',NULL),
        (44,'Hunter','creature',30),(45,'Unrelated','creature',30);
      INSERT INTO placement VALUES(0x32d9,0x32d90034,155.56,83.55,52,41,'placed'),
        (7,459105,86.49,-20.03,-.06,42815,'placed'),(7,459044,53.91,-39.95,-.06,42820,'placed'),
        (7,459125,109.98,-86,-.06,42843,'placed'),(7,459110,86.18,-120.03,-.06,42835,'placed'),
        (0xe63e,0xe63e0022,96.96,37.722,74.542,44,'placed'),(0xe618,0xe6180026,108,132,0,45,'placed')`);
    const claims=[{kind:"dungeon",name:"Town Network",property:"description",refs:["acc"]}];
    const {towns}=networkGuide(db,claims,new Set());
    for(const [wcid,cell,x,y] of [[42815,0xce940035,151.053,112.61],[42843,0xe63e0022,96.96,37.722]]) {
      const {landing,grounds}=towns.find(t=>t.gate.wcid===wcid);
      assert.equal(landing.objCellId,cell);
      assert.ok(Math.hypot(landing.x-x,landing.y-y)<.02);
      if(wcid===42843) assert.deepEqual(grounds.map(g=>g.wcid),[44]);
    }
  } finally {db.close();}
});

test("town routes require distinct map-aligned ACC exits and a creature-free hall", () => {
  const db=new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE entity(wcid,name,kind,level);CREATE TABLE conflict(wcid);
      CREATE TABLE placement(lb,cell,x,y,z,wcid,via);
      INSERT INTO entity VALUES (41,'Portal to Town Network','portal',NULL),(99,'Hunter','creature',20);
      INSERT INTO placement VALUES(0x32d9,0x32d90034,155.56,83.55,52,41,'placed'),
        (0xa9b4,0xa9b40010,111,121,78,99,'placed')`);
    const claims=[{kind:"dungeon",name:"Town Network",property:"description",refs:["acc"]}];
    const lines=["71.9981\t-61.3018\t-96.6833\t-101.6583\tTown Network Portal(North)"];
    for(let i=0;i<4;i++) {
      db.prepare("INSERT INTO entity VALUES(?,?,'portal',NULL)").run(i+1,"Portal to Town"+i);
      db.prepare("INSERT INTO placement VALUES (7,?,?,-40,0,?,'placed')").run(0x70120+i,54+12*i,i+1);
      lines.push("-96.5167\t"+(-101.725+i*.05)+"\t42.0796\t33.6000\tTown Network (N L 1) to Town"+i);
    }
    const read=(lines,conflicts=[])=>networkGuide(db,claims,new Set(conflicts),lines.join("\n"));
    const data=read(lines);
    assert.equal(data.lb,7);
    assert.equal(data.towns.length,4);
    assert.equal(data.towns[0].landing.objCellId,0xa9b40019);
    assert.equal(data.towns[0].grounds.length,1);
    assert.deepEqual(data.occupied,[]);
    db.exec(`INSERT INTO entity VALUES(80,'Keeper','vendor',NULL),(81,'Cook','npc',NULL);
      INSERT INTO placement VALUES(7,0x7013f,69,-17,0,80,'placed'),(7,0x7013f,70,-16,0,81,'placed')`);
    assert.deepEqual(read(lines).occupied,[0x7013f]);
    assert.equal(read(lines,[2]),undefined);
    assert.equal(read(lines.slice(1)),undefined);
    assert.equal(read([...lines.slice(0,4),lines[4].replace("Town3","Town4")]),undefined);
    db.exec("UPDATE entity SET name='Town3' WHERE wcid=4");
    const quiet=read([...lines.slice(0,4),lines[4].replace("42.0796","2.2577")]);
    assert.equal(quiet.towns.find(t=>t.name==="Town3").grounds.length,0);
    db.exec("INSERT INTO placement VALUES(7,0x70130,12,13,0,99,'placed')");
    assert.equal(read(lines),undefined);
  } finally {db.close();}
});

test("only an unused gate entirely within the shopping pause retains the network retry time",()=>{
  const phase=(at,phase,reason)=>({type:"field-transit-phase",data:JSON.stringify({at,name:"Town",phase,reason})});
  for (const change of ["idle","attempt","reset","late","mismatch"]) {
    const state={networkAfter:1000000,townUntil:{7:3700000}};
    const rows=[phase(1000,"approach","home"),phase(31000,"hub","arrival")];
    if (change==="attempt" || change==="reset") rows.push({type:change==="reset"?"session":"decision",data:"{}"});
    rows.push(phase(change==="late"?122000:87000,"return","blocked"));
    rows.push({type:"field-transit-result",data:JSON.stringify({at:100000,wcid:7,reached:false,
      viaTown:change==="mismatch"?"Other":"Town",reason:"blocked"})});
    replayIdleHall(state,rows);
    assert.equal(state.townUntil[7],change==="idle"?1000000:3700000);
  }
});

test("a failed entrance cannot give an unvisited town exit an extra 45 minute delay",()=>{
  const row=(type,e)=>({type,data:JSON.stringify(e)});
  for (const mode of ["entrance","exit","death","reset","timers","other","failure"]) {
    const state={networkAfter:1000000,townUntil:{42836:3700000,9:4000000}};
    const plan={wcid:43065,lb:7,viaTown:"Redspire",exit:42836,at:3000};
    const rows=[row("field-transit-plan",plan)];
    const result={wcid:43065,lb:7,viaTown:"Redspire",at:100000,reason:"unexpected-landing",reached:false};
    if(mode==="exit") result.wcid=42836;
    if(mode==="reset" || mode==="death") rows.push(row(mode==="reset"?"session":"death",{}));
    if(mode==="timers") state.networkAfter++;
    if(mode==="other") result.viaTown="Elsewhere";
    if(mode==="failure") result.reason="gate";
    rows.push(row("field-transit-result",result));
    replayIdleHall(state,rows);
    assert.equal(state.townUntil[42836],mode==="entrance" ? 1000000:3700000,mode);
    assert.equal(state.townUntil[9],4000000);
  }
});

test("only the matching abandoned portal preparation releases a legacy transit delay",()=>{
  const row=(type,e)=>({type,data:JSON.stringify(e)});
  for (const mode of ["cancel","spell","duration","sent","death","exit","timer","key"]) {
    const state={networkAfter:900000+5000,transferAfter:605000,townUntil:{42836:3605000,9:4000000}};
    const key="portal-recall:42836", cooldown={[key]:mode==="key"?604999:605000};
    const plan={wcid:42836,viaTown:"Redspire",lb:7,slot:"last",exit:mode==="exit"?9:42836,at:3000};
    const rows=[row("field-transit-plan",plan),row("field-transit-result",
      {wcid:42836,viaTown:"Redspire",lb:7,at:5000,reason:"link-unconfirmed",reached:false})];
    if (mode==="death") rows.push(row("death",{}));
    if (mode!=="sent") rows.push(row("magic-cancel",{at:5500,spell:mode==="spell"?1635:2645,
      duration:mode==="duration"?4000:1100}));
    if (mode==="timer") state.transferAfter++;
    replayIdleHall(state,rows,cooldown);
    assert.equal(state.townUntil[42836],mode==="cancel"?125500:3605000,mode);
    assert.equal(state.townUntil[9],4000000);
    if (mode==="cancel") assert.deepEqual([cooldown[key],state.transferAfter,state.networkAfter],[125500,125500,125500]);
  }
});

test("a busy hall takes the clear aisle, retaining a sole passage and one measured reroute",()=>{
  const a=lobby.objCellId,b=a+1,f=a+2,d=a+3;
  const cell=(x,y,...neighbors)=>({pos:{x,y,z:8},neighbors});
  const graph=new Map([[a,cell(0,0,b,f)],[b,cell(5,0,a,d)],[f,cell(0,5,a,d)],[d,cell(5,5,b,f)]]);
  const goal={...gate,objCellId:d,dungeon:7,hub:a>>>16,occupied:[b]};
  const legs=route(graph,lobby,goal);
  assert.equal(legs[0].lb,f);
  const bypass=hallBypass(graph,lobby,goal,legs);
  assert.equal(bypass.edge,edgeKey(a,f));
  assert.equal(bypass.legs[0].lb,b);
  assert.equal(hallBypass(graph,lobby,goal,legs,[edgeKey(a,b)]),undefined);
  assert.equal(hallBypass(graph,lobby,{...goal,rerouted:true},legs),undefined);
});

function trialFixture() {
  const {c,m,events}=fixture();
  c.stats.level=m.level=26;
  c.stats.vitals[3].current=156;
  c.health={pressure:.1,deficit:1,expected:112,enduranceReview:{expected:165}};
  const kit={kits:1,kitUses:8,burdenPercent:110};
  c.pack=()=>kit;
  const field=fieldStudy(c);
  const from={...pose,objCellId:0x78220001};
  const high={...pose,objCellId:0x79220001,name:"Upper",level:30,wcid:55,via:"placed"};
  const grounds=[high,{...high,x:14,wcid:56,name:"Other",via:"generator"},
    {...high,x:50,level:20,wcid:44,name:"Base",via:"generator"}];
  c.facts=new Map(grounds.map(p=>[p.wcid,{...p,family:"beast",difficulty:"Low",behavior:"Melee"}]));
  c.research.creatureLevels={5:8,55:30,56:30,44:20,99:60};
  m.yields={44:{n:6,sum:6000}};
  for(let i=0;i<6;i++) m.prospects.recent.push({at:c.now-i,gain:500,wcid:5});
  const plan=()=>townTrial(c,from,encounterReview(c),grounds);
  const begin=()=>field.landed({...plan(),viaTown:"Town"},from,c.now,m.lastXp);
  return {c,m,events,field,kit,plan,begin,grounds,live:{...high,kind:"creature",guid:100}};
}

test("a higher tier needs a familiar family, a corroborated pair and a safe approach",()=>{
  const {plan}=trialFixture();
  assert.equal(plan().target,30);
  assert.equal(plan().trial.receipts,6);
  for(const change of [
    ({grounds:g})=>g[0].via="generator",
    ({grounds:g})=>g.push({...g[0],x:20}),
    ({grounds:g})=>g.push({...g[0],x:-80,level:60,wcid:99}),
    ({grounds:g})=>g[0].name="Unrelated",
    ({c})=>c.facts.get(44).family="other",
    ({m})=>m.yields[44].n=5,
    ({c})=>c.health.vitae={multiplier:.99},
    ({kit})=>kit.kitUses=7,
    ({c})=>c.stats.level=25,
    ({c})=>c.stats.vitals[3].current=128,
    ({m})=>m.prospects.losses.push({at:m.elapsed-1000}),
    ({m})=>m.prospects.trialAfter=m.elapsed+1
  ]) {
    const f=trialFixture();
    change(f);
    assert.equal(f.plan(),undefined,String(change));
  }
});

test("the inert Yaraq gift pile cannot block a scrivener, nearby enemies still can",()=>{
  const {c}=fixture();
  const gift={objCellId:2103705651,x:157.23,y:53.51,z:15.16,wcid:73226,
    name:"Holiday Presents",via:"generator",level:999,kind:"creature"};
  c.research.creatureLevels={73226:999,44629:999};
  const check=(p,live=[])=>approachHazards(c,[p],live,pose).length;
  assert.equal(check(gift),0);
  assert.equal(check(gift,[gift]),1);
  for(const change of [{objCellId:2103705652},{via:"placed"},{wcid:44629},{name:"Shadow Vortex"}])
    assert.equal(check({...gift,...change}),1);
});

test("a seasonal generator cannot veto a quiet landing all year; actual sightings always count",()=>{
  const {c,m}=fixture();
  const p={...pose,via:"generator",name:"Visitor",kind:"creature",level:42,wcid:70};
  const claims=[
    ["item","season","October"],["creature","source","Fair"],["creature","introduced_in","Fair event (October 2005)"]
  ].map(([kind,property,value])=>({name:p.name,refs:["evidence"],kind,property,value}));
  const compile=(rows,ids=[p])=>seasonalSpawns(rows,ids);
  assert.deepEqual(compile(claims.slice(1)),{});
  assert.deepEqual(compile(claims,[p,{...p,wcid:71}]),{});
  assert.deepEqual(compile([...claims,{...claims[0],value:"April"}]),{});
  const rule=compile(claims)[70];
  assert.equal(rule.month,10);
  rule.month=(new Date().getUTCMonth()+1)%12+1;
  c.research.seasonal={70:rule}; c.research.creatureLevels={70:42};
  const check=(q=p,live=[],at=pose)=>approachHazards(c,[q],live,at).length;
  assert.equal(check(),0);
  assert.equal(approachHazards(c,[p]).length,1);
  assert.equal(check({...p,via:"placed"}),1);
  assert.equal(check(p,[],{...pose,x:110}),1);
  assert.ok(check(p,[p])>0);
  c.research.grounds=[p];
  assert.ok(check()>0);
  delete c.research.grounds;
  rule.month=new Date().getUTCMonth()+1;
  assert.equal(check(),1);
});

test("an isolated pair of another family requires a real same-tier win and a second reserve check",()=>{
  for (const mode of ["ready","missing","swarm","generator","injured","kit","wrong-kind","early"]) {
    const {c,m,plan,kit,grounds,field,live}=trialFixture();
    m.level=c.stats.level=27;
    kit.kitUses=mode==="kit"?9:10;
    grounds.length=1;
    grounds.push({...grounds[0],x:31,via:mode==="generator"?"generator":"placed"});
    if (mode==="swarm") grounds.push({...grounds[0],x:110});
    c.facts.set(60,{level:30,behavior:mode==="wrong-kind"?"Caster":"Melee",difficulty:"Low"});
    c.research.creatureLevels[60]=30;
    if (mode!=="missing") m.yields[60]={n:1,sum:5000};
    if (mode==="injured") c.stats.vitals[1].current=105;
    if (mode==="early") c.stats.vitals[3].current=120;
    const trial=plan();
    if (mode!=="ready") { assert.equal(trial,undefined,mode);continue; }
    assert.equal(trial.trial.sameTier,true);
    const from={...pose,objCellId:0x78220001};
    assert.equal(field.landed({...trial,viaTown:"Town"},from,c.now,m.lastXp),true);
    c.stats.vitals[3].current=120;
    field.observe(from,[]);
    assert.ok(m.prospects.open);
    field.observe(live,[live]);
    assert.equal(trialContact(m,live),false);
    assert.equal(m.prospects.open,undefined);
  }
});

test("a four-level gap can use a paid surface pair only with repeat wins and live reserves",()=>{
  for (const mode of ["ready","one-win","one-journal","wrong-id","indoor","far","missing",
      "unbuffed","burden","low-stock","landing","approach","contact","escort",
      "passing","engaged","close","unknown","mismatch"]) {
    const {c,m,plan,kit,grounds,field,live,events}=trialFixture();
    kit.kitUses=12;
    kit.burdenPercent=mode==="burden"?99:98;
    const stock={active:mode==="unbuffed"?3:4,elixirs:mode==="low-stock"?5:6};
    c.routeStock=()=>stock;
    grounds.splice(1,2,{...grounds[0],x:31});
    c.facts.set(60,{level:30,behavior:"Melee",difficulty:"Low",family:"other"});
    c.research.creatureLevels[60]=30;
    m.yields[60]={n:mode==="one-win"?1:2,sum:10400};
    c.research.indoorGroups={[live.objCellId>>>16]:[{...live,n:25}]};
    const cell=mode==="indoor"?0x79220100:live.objCellId;
    if (mode!=="missing") c.research.fieldResults=[{objCellId:cell,wcid:mode==="wrong-id"?56:55,
      x:mode==="far"?120:12,y:12,samples:mode==="one-journal"?1:2}];
    const trial=plan();
    if (!["ready","landing","approach","contact","escort","passing","engaged","close","unknown","mismatch"].includes(mode)) {
      assert.equal(trial,undefined,mode);
      continue;
    }
    assert.equal(trial.trial.fieldWitnesses,2);
    assert.equal(trial.trial.indoorResidents,25);
    assert.equal(trial.reserveUses,12);
    const start={...pose,objCellId:0x78220001};
    if (mode==="landing") stock.active--;
    assert.equal(field.landed({...trial,viaTown:"Town"},start,c.now,m.lastXp),mode!=="landing");
    if (mode==="landing") continue;
    if (mode==="approach") stock.elixirs--;
    field.observe(start,[]);
    if (mode==="approach") { assert.equal(field.active,false); continue; }
    if (mode==="contact") kit.burdenPercent=101;
    const scan=[live];
    c.bot.combat.underAttack=()=>mode==="engaged";
    if (mode==="escort") scan.push({...live,wcid:44,guid:99,x:85});
    if (["passing","engaged","close","unknown","mismatch"].includes(mode)) {
      c.facts.set(5,{name:"Small",level:8,difficulty:"Starter"});
      scan.push({...live,name:mode==="mismatch"?"Other":"Small",wcid:mode==="unknown"?101:5,
        guid:99,x:mode==="close"?55:74});
    }
    field.observe(live,scan);
    assert.equal(trialContact(m,live),mode==="ready" || mode==="passing",mode);
    if (mode==="passing") assert.equal(trialContact(m,scan[1]),false);
    else if (scan.length>1) assert.equal(events.at(-1).escort.wcid,scan[1].wcid);
  }
});

test("accepting a matching hunt preserves the trial's checks and clock without granting quota or XP",()=>{
  for (const change of ["same","other","giver","complete","unconfirmed","unsafe"]) {
    const {begin,field,m,events,live,c}=trialFixture();
    assert.ok(begin());
    const {start,wcid,target}=m.prospects.open;
    const value={minimum:20,contact:98,count:15,quarry:[wcid],target:live.name};
    c.research.contracts=[{subject:"Local",value}];
    m.assignment={subject:"Local",contact:98,count:15,progress:0,target:live.name};
    if (change==="other") value.quarry=[99];
    if (change==="giver") m.assignment.contact=97;
    if (change==="complete") m.assignment.progress=15;
    if (change==="unconfirmed") c.research.contracts=[];
    if (change==="unsafe") c.stats.vitals[1].current=60;
    field.observe(live,[live]);
    if (change==="same") {
      assert.equal(m.prospects.open.start,start);
      assert.equal(m.prospects.open.target,target);
      assert.ok(trialContact(m,live));
      assert.equal(m.assignment.progress,0);
      assert.equal(events.filter(e=>e.type==="journey-contract").length,1);
      field.observe(live,[live]);
      assert.equal(events.filter(e=>e.type==="journey-contract").length,1);
    } else {
      assert.ok(!field.active);
      assert.equal(events.at(-1).reason,change==="unsafe"?"reassess":"interrupted");
    }
  }
});

test("a trial only lifts the cap for a freshly seen resident and ends with a receipt or a hazard",()=>{
  for(const stop of ["award","crowd","hp","unrecognised"]) {
    const {begin,field,m,events,live,c}=trialFixture();
    assert.equal(begin(),true);
    assert.equal(trialContact(m,live),false);
    field.observe(live,[live]);
    assert.equal(trialContact(m,live),true);
    assert.equal(trialContact(m,{...live,guid:102}),false);
    assert.equal(trialContact(m,{...live,x:150}),false);
    m.elapsed+=500;
    assert.equal(trialContact(m,live),false);
    const scan=[live];
    if (stop==="crowd") scan.push({...live,guid:101},{...live,guid:102});
    if (stop==="hp") c.stats.vitals[1].current=107;
    if (stop==="unrecognised") scan.push({...live,wcid:66,guid:104});
    if (stop==="award") m.prospects.recent.push({at:c.now,gain:5200,wcid:55});
    field.observe(live,scan);
    assert.equal(events.at(-1).reason,stop==="award"?"sampled":"reassess");
    assert.equal(trialContact(m,live),false);
    assert.ok(m.prospects.trialAfter>c.now);
  }
});

test("the same higher-tier resident in memory cannot block its own freshly cleared approach",()=>{
  const {begin,field,m,live,c}=trialFixture();
  assert.ok(begin());
  const here={...live,x:48},scan=[live],{guid,...placed}=live;
  c.facts.get(live.wcid).kind="creature";
  const recall={...placed,at:c.now};
  const target={...live,kind:"hunt",distance:41},away={...here,x:97,kind:"scout"};
  const rank=(atlas,live=scan)=>goals({pose:here,live,atlas,items:[],stats:c.stats,memory:m,
    facts:c.facts,adaptive:true,autonomous:true,nearbyRangeM:80,kitUses:12})
    .some(p=>p.kind==="hunt" && p.guid===guid);
  field.observe(here,scan);
  assert.ok(trialContact(m,live));
  assert.ok(rank([]),"isolated resident");
  assert.ok(rank([recall,placed]),"atlas and recent copies");
  assert.equal(rank([recall],[]),false);
  assert.equal(trialContact(m,recall),false);
  m.seen={near:recall};
  const heading=()=>saferHeading(c,here,scan,[target,away])[0].kind;
  assert.equal(heading(),"hunt");
  m.seen.far={...recall,x:67};
  assert.equal(rank([m.seen.far]),false,"a different position remains a risk");
  delete m.seen.far;
  m.elapsed++;
  assert.equal(rank([recall]),false,"clearance is per scan");
  assert.equal(heading(),"scout");
});

test("two independently observed Town Network transfers can start a surface journey without claiming entry", () => {
  const start={...pose,wcid:410,name:"Portal to Town Network",kind:"portal",guid:51};
  const hall={...lobby,objCellId:0x70120};
  const gate={...hall,wcid:411,name:"Portal to East",kind:"portal",guid:54};
  const landing={...entry,objCellId:0x78220001,z:0,town:true};
  const make=(elapsed=800000)=>{
    const {c,m,events}=fixture();
    m.elapsed=elapsed;
    const ground={...entry,objCellId:0x79220001,level:20,wcid:15,via:"placed"};
    const town={gate,name:"East",landing,grounds:[ground,{...ground,x:15}]};
    c.research.dungeons.sites=[{...site,peak:40}];
    c.research.dungeons.network={lb:7,gates:[start],towns:[town],refs:["map"]};
    c.health={pressure:0,deficit:1};
    c.pack=()=>({kits:1,kitUses:10,burdenPercent:106});
    c.research.creatureLevels={5:8,15:20,19:50};
    c.bot.host.TryGetObjectIntProperty=()=>1;
    m.returnPoint={...pose,at:c.now};
    const field=fieldStudy(c),d=dungeonStudy(c,field);
    for(let i=0;i<10;i++)evidence(m.prospects,"combat-yield",{wcid:5,gain:1040,pose,at:m.elapsed-i*5000});
    return {c,m,d,field,town,events};
  };
  // An automatic collision at the Holtburg entrance put the pilot
  // in the correct hall before the arrival event reached the driver.
  for (const mode of ["pose-first","event-first","missing","other"]) {
    const {c,m,d,field,events}=make();
    c.bot.host.TryGetObjectIntProperty=(_,prop)=>prop===87 ? 0:1;
    assert.ok(d.consider(pose,[],[]));
    const goal={...start,dungeon:7};
    d.observe(pose,[],[start]);
    if (mode==="event-first") d.arrival(hall.objCellId);
    d.observe(mode==="event-first" ? pose:hall,[],[]);
    assert.equal(m.dungeons.open.phase,"approach",mode);
    assert.equal(d.awaitingLanding(goal),true,mode);
    assert.equal(d.awaitingLanding({...goal,dungeon:9}),false);
    if (mode!=="event-first") assert.deepEqual(d.options(hall,[gate],[]),[]);
    m.elapsed+=mode==="missing" ? 3001:250;
    if (mode==="other") d.arrival(lobby.objCellId);
    else if (mode==="pose-first") d.arrival(hall.objCellId);
    d.observe(hall,[],[gate]);
    if (mode==="missing" || mode==="other") {
      assert.equal(m.dungeons.open.reason,"unexpected-landing",mode);
      assert.equal(field.active,false);
      m.dungeons.open.attempts=1;
      d.arrival(pose.objCellId);
      d.observe(pose,[],[]);
      assert.equal(m.dungeons.townUntil[gate.wcid],c.now+900000);
      assert.equal(m.dungeons.networkAfter,c.now+900000);
      continue;
    }
    assert.equal(m.dungeons.open.phase,"hub",mode);
    assert.equal(d.awaitingLanding(goal),false);
    m.elapsed+=20000;
    d.observe(landing,[],[]);
    assert.equal(m.dungeons.open.phase,"hub");
    assert.equal(field.active,false);
    d.arrival(landing.objCellId);
    d.observe(landing,[],[]);
    assert.equal(events.find(e=>e.type==="field-transit-result").reached,true);
    assert.ok(field.active);
  }
  for(const change of [({m})=>{m.returnPoint=null},({m})=>{m.dungeons.bounds[410]={min:21}},
    ({m})=>{m.dungeons.bounds[411]={max:17}},({m})=>{m.dungeons.networkAfter=m.elapsed+100},
    ({town})=>town.grounds.pop(),({town})=>town.grounds.push({...landing,wcid:19,level:50}),
    ({c})=>{c.health.vitae={multiplier:.95}}]) {
    const x=make();change(x);assert.ok(!x.d.consider(pose,[]));
  }
  const far={...pose,objCellId:0x4b220001};
  for (const mode of ["moving","still","loop","another","interior","detour","deadline"]) {
    const {d,m,events}=make();
    const initial={...pose,x:77},corner={...initial,y:93};
    const step=p=>({lb:p.objCellId,x:p.x,y:p.y,z:p.z});
    assert.equal(d.consider(initial,[],[]),true);
    d.observe(initial,[],[]);
    const goal={...start,dungeon:7};
    const path=[step(corner),step({...pose,y:93}),step(pose)];
    d.streetProgress(goal,initial,path);
    const at=m.elapsed;
    assert.equal(m.dungeons.open.remaining,70);
    if (mode==="another")goal.wcid++;
    if (mode==="interior")path[0].lb=lobby.objCellId;
    if (mode==="detour")path.at(-1).x+=9;
    const p=mode==="still"?initial:{...initial,y:55};
    m.elapsed+=35000;
    d.streetProgress(goal,p,mode==="still"?path.slice(1):path);
    if(mode==="loop") {
      m.elapsed+=30000;
      d.streetProgress(goal,initial,path);
      m.elapsed+=30000;
      d.streetProgress(goal,p,path);
    } else m.elapsed=at+(mode==="deadline"?361000:58000);
    d.observe(p,[],[]);
    assert.equal(d.active,mode==="moving",mode);
    if (d.active) {
      assert.equal(m.dungeons.open.remaining,70);
      assert.ok(events.some(e=>e.type==="portal-approach" && e.direct>70));
    } else assert.ok(events.some(e=>e.type==="field-transit-result" && e.reason==="blocked"),mode);
  }
  for(const mode of ["shorter","near","peers","repeated","same-walk","hazard","weaker","unknown"]) {
    const {c,d,m,town,events}=make();
    Object.assign(c.research.creatureLevels,{44:20,45:8,46:8});
    m.yields={44:{n:1,sum:2000}};
    const point={...far,wcid:44,samples:mode==="repeated"?2:1,
      objCellId:mode==="near"?0x45220001:mode==="same-walk"?0x48220001:far.objCellId};
    c.research.grounds=[point];
    if(mode!=="peers")c.research.grounds.push({...point,wcid:45},{...point,wcid:46});
    if(mode==="same-walk")for(const p of town.grounds)p.objCellId=0x7c220001;
    if(mode==="hazard")town.grounds.push({...town.grounds[0],level:50,wcid:19});
    if(mode==="weaker") {
      c.research.creatureLevels[15]=18;
      for (const p of town.grounds)p.level=18;
    }
    if(mode==="unknown")town.grounds.pop();
    d.consider(pose,[],[]);
    const plan=events.find(e=>e.type==="field-transit-plan");
    assert.equal(plan?.viaTown,mode==="shorter"?"East":undefined,mode);
    if(plan) {
      assert.equal(plan.replacedSighting.wcid,44);
      assert.equal(plan.samples,2);
      assert.ok(plan.replacedSighting.metres>plan.metres+120);
    }
  }
  // Six peer awards close to a distant sighting. All six were for
  // other creatures. The nearer field has a placed, paid pair.
  for (const mode of ["pair","same","recent","live","unpaid","elsewhere","crowd","shorter","rank","danger"]) {
    const {c,m,d,town,events}=make();
    const point={...far,wcid:44,samples:1};
    c.research.creatureLevels[44]=20;
    c.research.grounds=[point];
    m.yields={44:{n:1,sum:2000}};
    const results=c.research.fieldResults=Array.from({length:6},(_,i)=>{
      const wcid=i+51;
      c.research.creatureLevels[wcid]=20;
      return {...point,wcid};
    });
    if (mode==="same") results[0].wcid=44;
    if (mode==="recent") evidence(m.prospects,"combat-yield",{wcid:51,gain:2000,pose:point,at:c.now-60000});
    if (mode==="live") c.fieldSightings=new Map([[63,{...point,at:c.now}]]);
    if (mode==="shorter") c.research.dungeons.network.gates=[{...start,objCellId:0x47220001}];
    if (mode==="shorter") for (const p of town.grounds) p.objCellId=0x7b220001;
    const a=town.grounds[0];
    if (mode==="crowd") town.grounds.push({...a,x:8},{...a,x:11});
    if (mode==="danger") town.grounds.push({...a,wcid:19,level:50});
    if (mode!=="unpaid") results.push({...a,samples:1,y:mode==="elsewhere"?180:a.y});
    if (mode==="rank") {
      // The first gate has a higher raw score, but a tight crowd.
      const alt={...town,gate:{...town.gate,wcid:477},name:"West",
        landing:{...town.landing,objCellId:0x8a220001},grounds:[4,7,10,12,14,16].map(x=>
          ({...a,x,objCellId:0x8b220001}))};
      results.push({...alt.grounds[0],samples:3});
      c.research.dungeons.network.towns.unshift(alt);
    }
    d.consider(pose,[],[]);
    const plan=events.find(e=>e.type==="field-transit-plan");
    assert.equal(plan?.viaTown,["pair","rank"].includes(mode)?"East":undefined,mode);
    if (plan) {
      assert.equal(plan.replacedSighting.awards.peers,6);
      assert.equal(plan.replacedSighting.awardNearby,false);
      assert.equal(plan.replacedSighting.unconfirmed,true);
    }
  }
  // One old kill pooled with three other reports in a region that
  // repeatedly paid for weak encounters. A real pair is worth a
  // detour until it is contradicted or a local peer reappears.
  for (const mode of ["detour","short","far","second","recent","live","few","paid","danger","empty"]) {
    const {c,d,m,town,events}=make();
    const point={...pose,objCellId:mode==="short"?0x45220001:0x46220001,wcid:44,samples:3};
    const weak=Array.from({length:10},(_,i)=>({...point,wcid:101+i,samples:1}));
    c.research.creatureLevels[44]=20;
    for (const p of weak)c.research.creatureLevels[p.wcid]=8;
    c.research.grounds=[point,...weak];
    c.research.fieldResults=weak.slice(0,mode==="few"?7:10);
    m.yields={44:{n:1,sum:2000}};
    const award=at=>evidence(m.prospects,"combat-yield",{wcid:44,gain:2000,pose:point,at});
    award(m.elapsed-(mode==="recent"?60000:7200000));
    if(mode==="second")award(m.elapsed-6000000);
    if(mode==="live")c.fieldSightings=new Map([[51,{...point,at:m.elapsed}]]);
    if(mode==="paid")c.research.fieldResults.push({...point,samples:1});
    if(mode==="danger")town.grounds.push({...town.grounds[0],level:50,wcid:19});
    if(mode==="empty")c.research.fieldResults.push(...weak.map(p=>({...p,objCellId:0x7a220001})));
    for (const p of town.grounds) p.objCellId=mode==="far"?0x7d220001:0x7a220001;
    d.consider(pose,[],[]);
    const plan=events.find(e=>e.type==="field-transit-plan");
    assert.equal(plan?.viaTown,mode==="detour"?"East":undefined,mode);
    if (plan) {
      assert.equal(plan.replacedSighting.personal,1);
      assert.equal(plan.replacedSighting.awards.peers,0);
      assert.equal(plan.replacedSighting.outlier,true);
      assert.ok(plan.metres+120>plan.replacedSighting.metres);
    }
  }
  for (const mode of ["local-gate","recent","close","far","unproved","missing","depleted","income",
      "second-hit","old","before","in-progress","blocked","price","light","vendor","crowd",
      "coverage","season","placed","encounter","busy","unsafe"]) {
    const {c,m,town}=make();
    const key="shop:22:961,272",stall={...landing,wcid:22,name:"Shopkeeper",kind:"vendor",
      via:"placed",supplierKey:key,samples:mode==="unproved"?2:4};
    town.shops=[stall];
    town.grounds=[];
    m.markets={old:{blocked:1,failedAt:c.now-300000,quote:{kitCost:17}},
      [key]:{blocked:mode==="blocked"?1:0,kitPaid:17,bought:mode==="missing"?undefined:10000,
        quote:{at:9000,kitCost:mode==="price"?18:17}}};
    const death=mode==="old"?c.now-540000:mode==="recent"?c.now-110000:c.now-190000;
    m.danger={pose:mode==="close"?pose:far,until:death+120000};
    m.injury={amount:70,at:mode==="second-hit"?c.now-10000:death-6000};
    m.returnPoint={...pose,at:mode==="before"?death-10:death+7000};
    c.health={pressure:.9,expected:mode==="light"?130:116,deficit:2};
    c.bot.host.nearbyRangeM=mode==="coverage"?32:60;
    c.bot.combat.underAttack=()=>false;
    c.stats.vitals[1].current=mode==="depleted"?88:94;
    c.stats.vitals[3].current=134;
    c.pack=()=>({kits:0,kitUses:0,mainFree:3,free:8,burdenPercent:137,pyreals:mode==="income"?199:250});
    if(mode==="busy")m.assignment={};
    if(mode==="in-progress")m.pending={kind:"buy"};
    if(mode==="encounter")c.research.creatureLevels[5]=20;
    const offMonth=new Date().getUTCMonth()===0?2:1;
    c.research.regional=[{...pose,wcid:19,level:50,via:mode==="placed"?"placed":"generator"}];
    c.research.seasonal={19:{month:mode==="season"?new Date().getUTCMonth()+1:offMonth,refs:["event"]}};
    if(mode==="unsafe")m.yields={19:{n:1,sum:50}};
    const live=mode==="vendor"?[{...pose,kind:"vendor"}]:mode==="crowd"?[{...pose,kind:"creature",x:pose.x+42}]:[];
    const from=mode==="far"?{...pose,objCellId:0x46220001}:pose;
    const route=supplyTown(c,from,live,()=>true);
    assert.equal(!!route,mode==="local-gate",mode);
    if (route) {
      assert.equal(route.plan.afterDeath,true);
      assert.equal(route.plan.supplier,key);
      assert.equal(route.home,undefined);
    }
  }
  // A death left this traveller at 161% with no kit. Evidence for
  // a normal hunting visit cannot relax the load limit.
  for (const mode of ["paid","missing-sale","stale","expensive","changed","blocked","no-market","not-empty",
      "unwell","tired","low","last-slot","busy","hazard","unclear","stressed","no-return","hold","heavy",
      "doors","doors-same","doors-one","doors-stale","doors-mismatch","doors-peer","doors-unknown",
      "doors-active","doors-missing","doors-unproven","doors-poor-awards","doors-few-awards"]) {
    const {c,m,town,d,events}=make();
    const key="shop:22:961,272";
    town.shops=[{...landing,wcid:22,name:"Shopkeeper",kind:"vendor",via:"placed",supplierKey:key,samples:5}];
    town.grounds=[];
    m.metrics.lastXpMs=c.now-(mode==="busy"?10000:300000);
    m.markets={old:{blocked:mode==="no-market"?0:3,failedAt:c.now-150000,quote:{kitCost:16}},
      [key]:{blocked:mode==="blocked"?1:0,kitPaid:mode==="changed"?18:17,
        bought:c.now-600000,sold:mode==="missing-sale"?undefined:c.now-601000,
        quote:{kitCost:mode==="expensive"?900:17,at:mode==="stale"?c.now-21600001:c.now-600500}}};
    if(mode==="expensive")m.markets[key].kitPaid=900;
    if(mode.startsWith("doors")) {
      m.metrics.lastXpMs=c.now-(mode==="doors-active" ? 59500:90000);
      m.prospects.recent=[{wcid:mode==="doors-peer" ? 15:mode==="doors-unknown" || mode.endsWith("awards") ? 101:5,
        at:c.now-90000,gain:1040}];
      if (mode.endsWith("awards")) m.yields={15:{n:5,sum:18200},101:{n:mode==="doors-poor-awards"?5:4,sum:5200}};
      if (mode==="doors-unproven") delete m.markets[key].sold;
      if (mode==="doors-missing") delete m.markets.old;
      for (const id of [1,2]) {
        if (mode==="doors-one" && id===2) break;
        const market="shop:"+id+":"+(0x4b220100+id);
        const at=c.now-300000;
        m.markets[market]={blocked:1,failedAt:at};
        m.places[market]={failedEntrance:{...far,x:mode==="doors-same"?10:12*id,at}};
        if (mode==="doors-stale") m.places[market].failedEntrance.at=m.markets[market].failedAt=c.now-1200001;
        if (mode==="doors-mismatch") m.places[market].failedEntrance.at--;
      }
    }
    m.burdenHold=mode==="hold";
    c.health={expected:118,deficit:1,pressure:mode==="stressed"?.51:.48,vitae:{multiplier:.95}};
    c.stats.vitals[1].current=mode==="unwell"?105:112;
    c.stats.vitals[3].current=mode==="tired"?123:165;
    c.bot.combat.underAttack=()=>false;
    c.bot.host.nearbyRangeM=mode==="unclear"?30:60;
    if(mode==="no-return") delete m.returnPoint;
    c.pack=()=>({kits:0,kitUses:mode==="not-empty"?1:0,mainFree:mode==="last-slot"?1:2,free:7,
      burdenPercent:mode==="heavy"?165:161,pyreals:mode==="low"?199:250,spares:4});
    d.consider(far,[],mode==="hazard"?[{...far,x:far.x+42,kind:"creature"}]:[]);
    const planned=events.find(e=>e.type==="field-transit-plan");
    const stranded=mode==="doors" || mode==="doors-poor-awards";
    assert.equal(planned?.supplier,mode==="paid" || stranded ? key:undefined,mode);
    assert.equal(!!planned?.stranded,stranded,mode);
    if(planned) assert.equal(planned.supplyBurden,161);
    assert.ok(!events.some(e=>e.type==="dungeon-plan"));
  }
  // Failed purchases can justify a visit. Never infer the local
  // stock or a kit price from an inaccessible door or a job title.
  for(const mode of ["walk","long","far","hazard","tired","one","stale","vendor","no-healer",
      "low-samples","poor","stock","wrong-cell","unseen","healthy-field"]) {
    const {c,m,town}=make();
    const from=["long","hazard","tired"].includes(mode)?{...pose,objCellId:0x47220001}:mode==="far"?far:pose;
    const medicine={...from,objCellId:0x44220102,kind:"vendor",observations:2,at:c.now,
      wcid:715,name:"The Healer"};
    const merchant={...medicine,wcid:718,name:"Shopkeeper",objCellId:0x44220103};
    const a="715:"+medicine.objCellId,b="718:"+merchant.objCellId;
    m.seen={[a]:medicine,[b]:merchant};
    m.markets={["shop:"+a]:{blocked:1,failedAt:c.now-5000},["shop:"+b]:{blocked:3,failedAt:c.now-12000}};
    if(from!==pose) {
      m.recallAfter=c.now+600000;
      m.markets.old={blocked:1,failedAt:c.now-30000,quote:{kitCost:16}};
    }
    if(mode==="one") delete m.seen[b];
    if(mode==="stale") medicine.at-=1800001;
    if(mode==="no-healer") medicine.name="Archmage";
    if(mode==="wrong-cell") medicine.objCellId++;
    if(mode==="unseen") merchant.observations=1;
    if(mode==="stock") m.noKits={715:{at:c.now}};
    if(mode==="healthy-field") c.research.creatureLevels[5]=19;
    if(mode==="tired") c.stats.vitals[3].current=95;
    if(mode==="hazard") c.research.regional=[{...pose,objCellId:0x45220001,wcid:19,level:50}];
    town.grounds=[];
    town.shops=[{...landing,wcid:22,name:"Shopkeeper",kind:"vendor",via:"placed",
      supplierKey:"shop:22:961,272",samples:mode==="low-samples"?2:4}];
    c.bot.combat.underAttack=()=>false;
    c.pack=()=>({kits:0,kitUses:0,mainFree:2,free:5,burdenPercent:112,pyreals:mode==="poor"?199:220});
    const plan=supplyTown(c,from,mode==="vendor"?[{...pose,kind:"vendor"}]:[],()=>true);
    assert.equal(!!plan,["walk","long","healthy-field"].includes(mode),mode);
    assert.equal(plan?.home,undefined,mode);
  }
  for (const mode of ["paid","unknown","peer","busy","stale","no-door","wrong-place","no-purchase",
      "changed","unproven","too-few","local","cash","danger","laden","young","old","expired","hurt"]) {
    const {c,m,town}=make();
    const key="shop:22:961,272",other="shop:715:"+0x44220102;
    m.elapsed=mode==="young"?500000:24000000;
    town.shops=[{...landing,wcid:22,name:"Shopkeeper",kind:"vendor",via:"placed",
      supplierKey:key,samples:mode==="too-few"?2:4}];
    town.grounds=[];
    const at=c.now-90000;
    m.metrics.lastXpMs=mode==="busy"?c.now-50000:at;
    m.prospects.recent=[{wcid:mode==="unknown"?404:mode==="peer"?15:5,at,gain:1040}];
    const failedAt=mode==="stale"?c.now-1800001:c.now-120000;
    m.markets={[other]:{blocked:1,failedAt,kitPaid:17,bought:mode==="no-purchase"?undefined:failedAt-60000,
      quote:{kitCost:17}},[key]:{blocked:0,kitPaid:mode==="changed"?18:17,
      bought:mode==="unproven"?undefined:c.now-220000,quote:{kitCost:17,at:c.now-221000}}};
    if(mode==="old")m.markets[other].bought=m.elapsed-21600000;
    if(mode==="expired")m.markets[key].bought=m.markets[key].quote.at=m.elapsed-21600000;
    if(mode!=="no-door")m.places[other]={failedEntrance:{...(mode==="wrong-place"?far:pose),at:m.markets[other].failedAt}};
    c.bot.combat.underAttack=()=>false;
    c.stats.vitals[3].current=140;
    if(mode==="hurt")c.stats.vitals[1].current=94;
    c.pack=()=>({kits:0,kitUses:0,mainFree:2,free:5,burdenPercent:mode==="laden"?152:135,pyreals:mode==="cash"?199:250});
    const live=mode==="danger"?[{...pose,kind:"creature"}]:mode==="local"?[{...pose,kind:"vendor"}]:[];
    const plan=supplyTown(c,pose,live,()=>true)?.plan;
    assert.equal(plan?.supplier,mode==="paid"?key:undefined,mode);
    assert.equal(!!plan?.replacement,mode==="paid",mode);
  }
  // The pilot walked beyond both doors while recovering without a
  // kit. Use its actual visits since landing and its own paid price.
  for (const mode of ["walk","recall","one","short","unseen","no-healer","same","pre-return","elsewhere",
    "injured","hurt","poor","reserve","old","slow","new","unpaid","few","changed","attack","vendor",
    "range","cooling","loaded","near","busy","kit","price","lost","threat"]) {
    const {c,m,d,town,events}=make();
    m.elapsed=24000000;
    m.metrics.lastXpMs=c.now-900000;
    m.prospects.recent=mode==="busy"?[{at:c.now-120000,wcid:15,gain:2200}]:[];
    m.returnPoint={...pose,at:c.now-(mode==="old"?1800000:880000)};
    if (mode==="injured") m.injury={at:c.now-10000};
    if (mode==="cooling") m.recallAfter=c.now+20000;
    const key="shop:22:976,272",paid=c.now-(mode==="new"?21600000:7000000);
    town.shops=[{...landing,objCellId:0x7a220001,kind:"vendor",name:"Shopkeeper",wcid:22,via:"placed",
      supplierKey:key,samples:mode==="few"?2:6}];
    town.grounds=[];
    m.markets={[key]:{blocked:0,kitPaid:mode==="unpaid"?undefined:mode==="reserve"?58:17,
      bought:paid,quote:{at:paid-2000,kitCost:mode==="changed"?18:mode==="reserve"?58:17}}};
    for (const i of [0,1]) {
      const wcid=mode==="same"?715:715+i,objCellId=0x44220102+i;
      const label=wcid+":"+objCellId, id="shop:"+label;
      const at=c.now-(i===1?240000:mode==="pre-return"?881000:690000);
      m.seen[label]={...pose,kind:"vendor",name:i===1 || mode==="no-healer"?"Shopkeeper":"Healer",wcid,
        objCellId,at,observations:mode==="unseen"?1:3};
      m.markets[id]={failedAt:at,blocked:i===1 || mode==="short"?1:2};
      if (i===0 || mode!=="one") m.places[id]={failedEntrance:{...(mode==="elsewhere"?far:pose),at}};
    }
    c.bot.host.nearbyRangeM=mode==="range"?36:60;
    c.bot.combat.underAttack=()=>mode==="attack";
    c.bot.host.TryGetObjectIntProperty=(guid,prop)=>prop===86 ? 1 : 275;
    c.health.expected=112;
    c.stats.vitals[1].current=mode==="hurt"?87:91;
    if (mode==="slow") c.stats.vitals[3].current=101;
    const pack={kits:0,kitUses:0,pyreals:mode==="poor"?99:107,free:16,mainFree:5,
      burdenPercent:mode==="loaded"?150:145};
    c.pack=()=>pack;
    const from=["walk","kit","price","threat","lost"].includes(mode)?pose:far;
    const live=mode==="near"?[{...far,x:49,kind:"creature"}]:mode==="vendor"?[{...far,kind:"vendor"}]:[];
    const route=supplyTown(c,from,live,()=>true);
    const valid=from===pose || mode==="recall";
    assert.equal(!!route?.plan.missedDoors,valid,mode);
    if (!valid) continue;
    assert.equal(!!route.home,mode==="recall");
    assert.equal(route.plan.supplier,key);
    if (mode==="recall") continue;
    const bag=[{guid:312,wcid:273,stackSize:107}];
    assert.ok(d.consider(from,bag,live),mode);
    assert.equal(events.find(e=>e.type==="field-transit-plan").missedDoors,true);
    d.arrival(hall.objCellId);
    d.observe(hall,bag,[gate]);
    m.elapsed+=30000;
    if(mode==="kit")pack.kits=1;
    if(mode==="price")m.markets[key].quote.kitCost=22;
    if(mode==="lost")pack.pyreals=58;
    if(mode==="threat")town.grounds=[{...landing,wcid:19,level:50,via:"placed"}];
    d.arrival(landing.objCellId);
    d.observe(landing,bag,[]);
    assert.equal(m.resupply?.key,mode==="walk"?key:undefined,mode);
  }
  // A field refill can start without a dungeon or missed doors. Zero
  // charges still require the same evidence at the actual landing.
  for (const mode of ["low","spent","empty","price","nearby","danger"]) {
    const {c,m,d,town,events}=make();
    const key="shop:22:976,272",stall={...landing,objCellId:0x7a220001,wcid:22,name:"Shopkeeper",
      kind:"vendor",via:"placed",supplierKey:key,samples:6};
    town.shops=[stall];
    town.grounds=[];
    m.markets={[key]:{blocked:0,kitPaid:17,bought:c.now-60000,quote:{at:c.now-62000,kitCost:17}}};
    c.bot.host.nearbyRangeM=60;
    c.bot.host.TryGetObjectIntProperty=(_,prop)=>prop===86?1:275;
    c.bot.combat.underAttack=()=>mode==="danger";
    c.health.expected=112;
    let uses=mode==="low" ? 4 : mode==="spent" ? 1 : 0;
    c.pack=()=>({kits:uses?1:0,kitUses:uses,pyreals:122,free:12,mainFree:4,burdenPercent:130});
    const live=mode==="nearby"?[{...pose,kind:"vendor"}]:[];
    const offered=d.consider(pose,[],live);
    assert.equal(!!offered,!["nearby","danger"].includes(mode),mode);
    if (!offered) continue;
    assert.equal(events.find(e=>e.type==="field-transit-plan").refill,uses);
    d.arrival(hall.objCellId);
    d.observe(hall,[],[gate]);
    m.elapsed+=30000;
    if (mode==="price") m.markets[key].quote.kitCost=18;
    if (mode==="spent") uses=0;
    d.arrival(landing.objCellId);
    d.observe(landing,[],[]);
    assert.equal(m.resupply?.key,mode==="price"?undefined:key,mode);
  }
  // Fresh had 184 kit charges and hit 5 stamina carrying five bows.
  // A high kit count cannot substitute for a buyer. Require fresh
  // personal terms and appraise the actual load again on arrival.
  for (const mode of ["sale","one","young","stale","no-sale","no-proof","no-fatigue","combat",
    "changed","new-stock","relieved","lost-buyer","regular","no-price","drained","once","late","light",
    "impaired","expired-load","weak-loss","old-reading","repeated-load","same-low"]) {
    const {c,m,d,town,events}=make(4000000);
    const key="shop:22:976,272",stall={...landing,objCellId:0x7a220001,wcid:22,name:"Shopkeeper",
      kind:"vendor",via:"placed",supplierKey:key,samples:6};
    town.shops=[stall]; town.grounds=[];
    const terms={buyAcceptCategories:mode==="regular"?1:256,buyMultiplier:mode==="no-price"?0:.2};
    m.markets={[key]:{blocked:0,kitPaid:17,bought:c.now-60000,sold:mode==="no-sale"?undefined:c.now-59000,
      quote:{at:mode==="stale"?c.now-21600000:c.now-62000,kitCost:17,terms}}};
    m.meleeBuild=mode!=="no-proof";
    m.loot={22:311,44:311};
    m.staminaDemand={n:mode==="no-fatigue"?1:2,at:c.now-60000,low:.2};
    const depleted=["drained","once","late","light"].includes(mode);
    if (depleted) m.staminaDemand={n:mode==="once"?1:3,at:c.now-(mode==="late"?1800001:60000),low:0};
    c.bot.host.nearbyRangeM=60;
    c.bot.combat.underAttack=()=>mode==="combat";
    c.health.expected=112;
    let burden=mode==="young"?119:mode==="light"?100:depleted?107:144;
    if (["impaired","expired-load","weak-loss","old-reading"].includes(mode)) {
      burden=mode==="weak-loss"?103:109;
      c.health.load={percent:mode==="old-reading"?111:burden,modifier:mode==="weak-loss"?.97:.91};
      m.staminaDemand={n:7,at:c.now-(mode==="expired-load"?3600000:2100000),low:.1};
    }
    if (mode==="repeated-load" || mode==="same-low") {
      burden=109;
      c.health.load={percent:burden,modifier:.91};
      m.staminaDemand={n:8,at:c.now-600000,low:.19};
      m.loadLows=[c.now-3300000,c.now-(mode==="same-low"?615000:2100000),c.now-600000];
    }
    c.pack=()=>({kits:10,kitUses:184,pyreals:122,free:12,mainFree:4,burdenPercent:burden});
    c.bot.host.TryGetPackRoom=()=>({main:{free:4},freeItemSlots:12});
    c.bot.host.TryGetBurden=()=>burden;
    c.bot.host.TryGetObjectDescFlags=()=>0;
    c.bot.host.TryGetObjectIntProperty=(_,prop)=>prop===86?1:275;
    const items=[22,44].map(guid=>({guid,wcid:311,name:"Heavy Crossbow",itemType:256,
      validLocations:0x400000,stackSize:1,value:500}));
    if(mode==="one") items.pop();
    d.consider(pose,items,[]);
    const plan=events.find(e=>e.type==="field-transit-plan");
    const offered=["sale","changed","new-stock","relieved","lost-buyer","drained","impaired","repeated-load"].includes(mode);
    assert.equal(plan?.offers,offered ? 2:undefined,mode);
    if (!offered) continue;
    assert.equal(plan.refill,undefined);
    d.arrival(hall.objCellId);
    d.observe(hall,items,[gate]);
    m.elapsed+=30000;
    if(mode==="changed") terms.buyAcceptCategories=1;
    if(mode==="new-stock") m.loot={};
    if(mode==="relieved") burden=100;
    if(mode==="lost-buyer") m.markets[key].blocked=1;
    d.arrival(landing.objCellId);
    d.observe(landing,items,[]);
    assert.equal(m.saleVisit?.key,["sale","drained","impaired","repeated-load"].includes(mode)?key:undefined,mode);
    assert.equal(m.resupply,undefined);
  }
  // Ward reached 83/102 after resting at a clear field stop.
  // A previous injury still affected the pressure score. Recheck
  // threats and the actual recovery at departure.
  for (const mode of ["rested","short","expired","moved","hurt","low","busy","near","sick",
    "door","no-sale","capacity","unknown","price","fresh","loss","low-stamina","pressure","burden"]) {
    const {c,m,d,town,events}=make();
    const key="shop:22:976,272",shop="shop:715:"+0x44220101;
    town.shops=[{...landing,objCellId:0x7a220001,wcid:22,name:"Shopkeeper",
      kind:"vendor",via:"placed",supplierKey:key,samples:6}];
    town.grounds=[];
    const paid=c.now-500000, failed=c.now-300000;
    m.returnPoint={...pose,at:paid};
    if (mode!=="door") m.places[shop]={failedEntrance:{...pose,at:failed}};
    m.markets={[shop]:{blocked:2,failedAt:failed,kitPaid:14,bought:paid,quote:{at:paid,kitCost:14}},
      [key]:{blocked:0,kitPaid:17,bought:mode==="no-sale"?undefined:paid,
        quote:{at:paid,kitCost:mode==="price"?18:17}}};
    c.health={pressure:mode==="pressure"?.91:.83,deficit:mode==="loss"?5:4,expected:105,
      vitae:{multiplier:mode==="sick"?.91:.97},enduranceReview:{expected:mode==="capacity"?170:155}};
    c.stats.vitals[1]={current:mode==="low"?82:83,max:102};
    c.stats.vitals[3]={current:mode==="low-stamina"?130:150,max:150};
    c.bot.combat.underAttack=()=>mode==="busy";
    c.bot.host.nearbyRangeM=mode==="unknown"?35:60;
    c.pack=()=>({kits:0,kitUses:0,pyreals:718,free:15,mainFree:10,burdenPercent:mode==="burden"?120:107});
    const at=c.now,wait=mode==="expired"?30001:1000;
    m.withdrawing=true;
    m.supplyRest={at:at-(mode==="short"?29000:115000),until:at+30000,hp:57,settled:{...far,hp:81}};
    const live=mode==="near"?[{...far,kind:"creature",x:far.x+40}]:[];
    const check=fieldWithdrawal(c);
    check.observe(far,c.stats.vitals[1],true,true,live);
    m.elapsed+=wait;
    if (mode==="hurt") c.stats.vitals[1].current--;
    if (mode==="fresh") m.injury={at:c.now-10000};
    assert.equal(!!m.supplyRecovery,!["short","busy","near","low","unknown"].includes(mode),mode);
    d.consider(mode==="moved"?{...far,x:far.x+15}:far,[],live);
    const plan=events.find(e=>e.type==="field-transit-plan");
    assert.equal(plan?.supplier,mode==="rested"?key:undefined,mode);
    if (plan) assert.ok(plan.recall && plan.refill===0 && plan.recoveredHp===26);
  }
  // A pilot with one use left hit the solid door of its own healer.
  // Test a paid outdoor replacement, including a return to a nearby
  // gate. Losing the last use during travel still warrants the visit.
  for (const mode of ["walk","recall","empty","cooling","stale","no-home","hazard","overloaded",
    "hurt","unknown","no-door","two","weak","bad-price","under-attack","busy","regular"]) {
    const {c,m,d,town,events}=make();
    const key="shop:22:976,272",shop="shop:715:"+0x44220101;
    town.shops=[{...landing,objCellId:0x7a220001,wcid:22,name:"Shopkeeper",
      kind:"vendor",via:"placed",supplierKey:key,samples:6}];
    town.grounds=[];
    m.returnPoint={...pose,at:c.now-300000};
    const blocked=c.now-120000;
    m.places[shop]={failedEntrance:{...pose,at:blocked}};
    m.markets={
      [shop]:{blocked:2,failedAt:blocked,kitPaid:14,bought:c.now-400000,quote:{at:c.now-400000,kitCost:14}},
      [key]:{blocked:0,kitPaid:17,bought:c.now-550000,quote:{at:c.now-552000,kitCost:17}}};
    if (mode==="unknown") delete m.markets[shop].kitPaid;
    if (mode==="no-door") delete m.places[shop].failedEntrance;
    if (mode==="stale") m.returnPoint.at=c.now-7200001;
    if (mode==="no-home") m.returnPoint.x=189;
    if (mode==="cooling") m.recallAfter=c.now+1;
    if (mode==="hazard") c.research.regional=[{...pose,level:50,wcid:19}];
    if (mode==="bad-price") m.markets[key].quote.kitCost=19;
    c.bot.host.nearbyRangeM=60;
    c.bot.combat.underAttack=()=>mode==="under-attack";
    c.health.expected=112;
    const hp=c.stats.vitals[1],empty=mode==="empty";
    if (!empty) {
      hp.max=hp.current=mode==="weak"?99:103;
      c.health.vitae={multiplier:hp.max/112};
    } else {
      hp.current=91;
      delete m.markets[shop];
    }
    if (mode==="hurt") hp.current=90;
    let uses=empty?0:mode==="two"?2:1;
    c.pack=()=>({kits:uses?1:0,kitUses:uses,pyreals:103,free:12,mainFree:4,
      burdenPercent:mode==="overloaded"?150:124});
    const from=mode==="walk"?pose:far;
    const live=mode==="busy"?[{...far,x:47,kind:"creature"}]:[];
    if (mode==="regular") {delete c.health.vitae;hp.max=hp.current=112;uses=4;}
    const offered=d.consider(from,[],live);
    assert.equal(!!offered,["walk","recall","empty"].includes(mode),mode);
    if (!offered) continue;
    const transit=events.find(e=>e.type==="field-transit-plan");
    assert.equal(transit.refill,uses);
    assert.equal(transit.supplier,key);
    assert.equal(transit.recall,mode!=="walk");
    assert.equal(!!transit.replacement,!empty);
    assert.equal(d.order(from,[],true,[])?.kind,mode==="walk"?undefined:"recall");
  }
  // Ask the actual transit planner about a rest with no local price.
  // A recovery forecast is neither an order nor a reservation.
  for (const mode of ["clear","damage","timeout","enemy","no-scan","slow","cooldown","closed","poor",
    "level","attack","door","kit","first","posture","stock","low-stamina","walking","changed"]) {
    const {c,m,d,town,events}=make();
    const key="shop:22:976,272",bag=[{wcid:273,guid:1,stackSize:105}];
    town.shops=[{...landing,objCellId:0x7a220001,wcid:22,name:"Shopkeeper",
      kind:"vendor",via:"placed",supplierKey:key,samples:6}];
    town.grounds=[];
    m.markets={[key]:{blocked:0,kitPaid:17,bought:c.now-60000,quote:{at:c.now-62000,kitCost:17}}};
    c.bot.host.nearbyRangeM=60;
    c.bot.combat.underAttack=()=>mode==="attack";
    c.health.expected=112;
    c.research.vitals={healthRest:{}};
    const hp=c.stats.vitals[1];
    hp.current=38;
    m.healthRestStudy={lying:{n:3,rate:mode==="slow"?5:6}};
    c.pack=()=>({kitUses:0,kits:0,burdenPercent:111,free:12,mainFree:4,pyreals:mode==="poor"?65:105});
    if (mode==="cooldown") m.recallAfter=c.now+1000;
    if (mode==="closed") m.dungeons.networkAfter=c.now+1000;
    if (mode==="level") m.dungeons.bounds[gate.wcid]={min:35};
    if (mode==="door") m.markets[key].blocked=1;
    if (mode==="first") m.healthRestStudy.lying.n=1;
    if (mode==="stock") delete m.markets[key].kitPaid;
    if (mode==="posture") delete c.research.vitals.healthRest;
    if (mode==="low-stamina") c.stats.vitals[3].current=104;
    if (mode==="walking") c.goal={kind:"scout"};
    const enemy={...far,kind:"creature",x:48},withdrawal=fieldWithdrawal(c);
    const scan=live=>withdrawal.observe(far,hp,true,mode!=="kit",live,()=>d.refillAfterRest(far,bag,live));
    scan(mode==="enemy"?[enemy]:mode==="no-scan"?undefined:[]);
    const ok=["clear","damage","timeout","changed"].includes(mode);
    assert.equal(!!m.supplyRest?.settled,ok,mode);
    assert.equal(hp.current,38);
    assert.equal(!!m.dungeons.open,false);
    if (!ok) continue;
    assert.equal(m.supplyRest.until,c.now+300000);
    assert.equal(events.find(e=>e.type==="supply-rest").supplier,key);
    m.elapsed+=mode==="timeout"?300000:1000;
    hp.current=mode==="damage"?37:mode==="timeout"?41:91;
    scan([]);
    assert.equal(m.supplyRest,undefined);
    if (mode==="changed") m.markets[key].quote.kitCost=22;
    assert.equal(!!d.consider(far,bag,[]),mode==="clear",mode);
  }
  // A confirmed return from a costly visit left one kit with four
  // charges. Only a measured refill may use the hunting cooldown.
  for (const mode of ["refill","recent","home","hurt","injury","small","vitae","dark","range","vendor",
    "pressure","cash","burden","space","unpaid","stale","blocked","enough","peer","local",
    "network","gate","lost-cash","new-kit","new-threat","new-price"]) {
    const {c,m,d,town,field,events}=make();
    const stall={...landing,objCellId:0x7a220001,wcid:22,name:"Shopkeeper",kind:"vendor",via:"placed",
      supplierKey:"shop:22:976,272",samples:mode==="small"?2:6};
    town.grounds=[];
    town.shops=[stall];
    m.elapsed=24000000;
    const returned=c.now-(mode==="recent"?119000:129000);
    m.returnPoint={...pose,at:mode==="home"?returned-300000:returned};
    m.dungeons.fieldSince=returned;
    m.dungeons.after=returned+480000;
    if (mode==="network") m.dungeons.networkAfter=c.now+1;
    if (mode==="gate") m.dungeons.bounds[410]={min:21};
    if (mode==="injury") m.injury={at:returned+100};
    const key=stall.supplierKey, paid=c.now-(mode==="stale"?21600000:6200000);
    m.markets={[key]:{blocked:mode==="blocked"?1:0,kitPaid:mode==="unpaid"?undefined:17,
      bought:paid,quote:{at:paid-2000,kitCost:17}}};
    c.bot.host.nearbyRangeM=mode==="range"?36:60;
    c.bot.combat.underAttack=()=>false;
    c.bot.host.TryGetObjectIntProperty=(guid,prop)=>prop===86 ? 1 : 275;
    c.health={pressure:mode==="pressure" ? .9 : .75,deficit:3,expected:112,vitae:mode==="vitae"?{}:undefined};
    if (mode==="hurt") c.stats.vitals[1].current=102;
    if (mode==="local") c.research.regional=[{...pose,wcid:19,level:50,via:"placed"}];
    const pack={kits:1,kitUses:mode==="enough"?5:4,pyreals:mode==="cash"?66:95,
      free:18,mainFree:mode==="space"?1:8,burdenPercent:mode==="burden"?150:144};
    c.pack=()=>pack;
    for (let i=0;i<10;i++) evidence(m.prospects,"combat-yield",{wcid:mode==="peer"?15:5,gain:1000,pose,at:c.now-i*1000});
    const live=mode==="vendor"?[{...pose,kind:"vendor"}]:mode==="dark"?[{...pose,kind:"creature"}]:[];
    const kit={guid:123,wcid:628,name:"Handy Healing Kit",stackSize:1};
    const bag=[kit,{guid:311,wcid:273,stackSize:95}];
    const selected=["refill","lost-cash","new-kit","new-threat","new-price"].includes(mode);
    assert.equal(!!d.consider(pose,bag,live),selected,mode);
    if (!selected) continue;
    assert.equal(events.find(e=>e.type==="field-transit-plan").refill,4);
    assert.equal(m.resupply,undefined);
    d.arrival(hall.objCellId);
    d.observe(hall,bag,[gate]);
    m.elapsed+=30000;
    if (mode==="lost-cash") pack.pyreals=55;
    if (mode==="new-kit") pack.kits=2;
    if (mode==="new-threat") town.grounds=[{...landing,wcid:19,level:50,via:"placed"}];
    if (mode==="new-price") m.markets[key].quote.kitCost=20;
    d.arrival(landing.objCellId);
    d.observe(landing,bag,[]);
    assert.equal(m.resupply?.key,mode==="refill"?key:undefined,mode);
    assert.equal(m.dungeons.after,returned+480000);
    assert.equal(field.active,false);
    assert.ok(!events.some(e=>e.type==="dungeon-enter" || e.type==="journey"));
    if (mode==="refill") {
      const options=goals({pose:landing,live:[],atlas:[stall],items:bag,stats:c.stats,memory:m,
        adaptive:true,autonomous:true,kitUses:4,room:{main:{free:8},freeItemSlots:18}});
      assert.ok(options.some(g=>g.key===key && g.restock && g.supplier));
    }
  }
  // A supply route does not require a hunting spawn and never
  // creates a journey receipt for a creature or a dungeon.
  for (const mode of ["reached","not-empty","one-report","safe-local","hazard","interrupted"]) {
    const {c,m,d,town,field,events}=make();
    const key="shop:22:961,272";
    const stall={...landing,wcid:22,name:"Shopkeeper",kind:"vendor",via:"placed",
      supplierKey:key,samples:mode==="one-report" ? 1:2};
    town.grounds=mode==="hazard" ? [{...landing,wcid:19,level:50}]:[];
    town.shops=[stall];
    m.markets={old:{blocked:mode==="safe-local" ? 0:2,failedAt:m.elapsed-30000,quote:{kitCost:17}}};
    c.bot.combat.underAttack=()=>false;
    c.pack=()=>({kits:mode==="not-empty" ? 1:0,kitUses:mode==="not-empty" ? 5:0,
      mainFree:2,free:2,burdenPercent:95,pyreals:216});
    assert.equal(!!d.consider(pose,[],[]),mode==="reached" || mode==="interrupted",mode);
    if (!d.active) continue;
    assert.equal(m.dungeons.open.outdoor.supplier,key);
    assert.equal(m.resupply,undefined);
    c.bot.host.TryGetObjectIntProperty=(guid,prop)=>prop===86 ? 1 : 275;
    const walk={kind:"portal",dungeon:7};
    assert.equal(d.awaitingLanding(walk),false);
    d.arrival(hall.objCellId);
    assert.equal(d.awaitingLanding(walk),true);
    assert.equal(d.awaitingLanding({...walk,kind:"scout"}),false);
    assert.equal(d.awaitingLanding({...walk,dungeon:8}),false);
    if(mode==="interrupted") {
      m.elapsed+=3000;
      assert.equal(d.awaitingLanding(walk),false);
    }
    assert.equal(m.dungeons.open.phase,"approach");
    d.observe(hall,[],[gate]);
    assert.equal(d.awaitingLanding(walk),false);
    if (mode==="interrupted") c.stats.vitals[1].current=60;
    m.elapsed+=30000;
    d.arrival(landing.objCellId);
    d.observe(landing,[],[]);
    assert.equal(m.resupply?.key,mode==="reached"?key:undefined);
    assert.equal(field.active,false);
    assert.ok(!events.some(e=>e.type==="dungeon-enter" || e.type==="journey"));
  }
  for (const mode of ["pair","loss","rare","third","stamina","hp","distance","landing",
    "peer","tied","duplicate","crowded","distant","unpaid","stronger","unfit","exposed","hazard",
    "lost-hp","better-local","lone","nearby","paid","observed","weaker"]) {
    const {c,m,d,town,field}=make();
    const lower=["pair","loss","rare","third","stamina","hp","distance","landing"].includes(mode);
    m.level=c.stats.level=lower?26:mode==="tied"?20:mode==="stronger"?19:21;
    m.yields={15:{n:mode==="rare" ? 5 : 6,sum:mode==="unpaid"?0:22000}};
    c.health={pressure:.2,deficit:1,vitae:{multiplier:mode==="loss" ? .96 : .969999969},
      expected:116,enduranceReview:{expected:170}};
    c.stats.vitals[3].current=mode==="stamina" ? 128 : 161;
    if (mode==="third" || mode==="crowded") town.grounds.push({...town.grounds[0],x:67,
      via:mode==="third"?"generator":"placed"});
    if (mode==="duplicate") town.grounds[1].x=town.grounds[0].x;
    if (mode==="distance" || mode==="distant") for (const p of town.grounds) p.objCellId=0x7d220001;
    if (mode==="hp") c.health.expected=120;
    if (mode==="unfit") c.stats.vitals[1].current=104;
    if (mode==="hazard") c.research.regional=[{...pose,wcid:19,level:50}];
    if (mode==="exposed") town.grounds.push({...landing,wcid:19,level:50,via:"placed"});
    if (mode==="better-local") c.research.regional=town.grounds.map(p=>({...p,objCellId:0x45220001}));
    if (["lone","nearby","paid","observed","weaker"].includes(mode)) {
      c.research.creatureLevels[44]=mode==="weaker"?21:20;
      m.yields[44]={n:1,sum:4500};
      const p={...far,wcid:44,samples:1,objCellId:mode==="nearby"?0x46220001:far.objCellId};
      c.research.grounds=[p];
      if (mode==="observed") c.fieldSightings=new Map([[44,{...p,at:c.now}]]);
      if (mode==="paid") c.research.fieldResults=[p];
    }
    assert.equal(!!d.consider(pose,[],[]),["pair","peer","landing","lost-hp","lone"].includes(mode),mode);
    if (!d.active) continue;
    assert.ok(m.dungeons.open.outdoor.recovering);
    if (mode==="lone") assert.equal(m.dungeons.open.outdoor.replacedSighting.wcid,44);
    c.bot.host.TryGetObjectIntProperty=(guid,prop)=>prop===86 ? 1 : 275;
    d.arrival(hall.objCellId);
    d.observe(hall,[],[gate]);
    if (mode==="landing" || mode==="lost-hp") c.stats.vitals[1].current=95;
    m.elapsed+=30000;
    d.arrival(landing.objCellId);
    d.observe(landing,[],[]);
    assert.equal(field.active,["pair","peer","lone"].includes(mode));
  }
  for(const mode of ["pair","third","unknown","low","peer"]) {
    const {c,m,d,town}=make();
    c.stats.level=m.level=mode==="peer" ? 24 : 26;
    m.yields={15:{n:mode==="unknown" ? 5 : 6,sum:19000}};
    c.pack=()=>({kits:1,kitUses:mode==="low" ? 4 : 5,burdenPercent:115});
    if (mode==="third") town.grounds.push({...town.grounds[0],wcid:5,level:8});
    d.consider(pose,[],[]);
    assert.equal(d.active,mode==="pair",mode);
    if (d.active) assert.equal(m.dungeons.open.outdoor.reserveUses,5);
  }
  for(const ready of [false,true]) {
    const {c,m,d,events}=make();
    c.research.vitals={rest:{refs:["regen"]}};
    const st=c.stats.vitals[3];
    st.current=80;
    assert.equal(d.consider(pose,[],[]),true);
    assert.equal(st.current,80);
    assert.equal(events.at(-1).type,"field-transit-rest");
    assert.equal(events.at(-1).fieldTarget,20);
    assert.equal(m.fatigue.target,113);
    assert.equal(m.fatigue.prepDoses,undefined);
    assert.equal(d.active,false);
    st.current=m.fatigue.target;
    delete m.fatigue;
    m.elapsed+=66000;
    if (!ready) c.pack=()=>({kitUses:4,kits:1,burdenPercent:106});
    d.consider(pose,[],[]);
    assert.equal(d.active,ready);
    if (ready) assert.equal(events.find(e=>e.type==="field-transit-plan").prepMs,66000);
  }
  // The last physical return is old. A more recent magical landing
  // remains usable for the same gate, including on a surface journey.
  for (const mode of ["repeat","expired","older-bind-proof","future","scarab","cooldown","changed","signal","physical","wrong"]) {
    const {c,m,d,events}=make(28800000);
    m.returnPoint.at=c.now-24000000;
    m.magicLink={...pose,wcid:509,at:c.now-25000000};
    m.magicReturnAt=c.now-21600000;
    if (mode==="expired") m.magicReturnAt--;
    if (mode==="older-bind-proof") m.returnPoint.at=m.magicReturnAt+1;
    if (mode==="future") m.magicReturnAt=c.now+1;
    if (mode==="cooldown") m.cooldown["spell:1635"]=c.now+1000;
    if (mode==="changed") m.magicLink.at=c.now-60000;
    Object.assign(c.bot.host,{CastSelf(){},TryGetKnownSpells:()=>[1635],
      TryGetSpellRecord:id=>({id,power:100,school:3,isSelfTargeted:true})});
    c.research.itemMagic={travel:{recall:1635}};
    c.magic={tier:3,training:2,current:138,mana:80,focus:true,caster:true,recall:true,
      tapers:9,copper:mode==="scarab"?0:3};
    c.bot.combat.underAttack=()=>false;
    const allowed=["repeat","signal","physical","wrong"].includes(mode);
    assert.equal(!!d.consider(far,[],[]),allowed,mode);
    if (!allowed) continue;
    const action=d.order(far,[],true,[]);
    assert.equal(action.spellOnly,true);
    assert.equal(events.find(e=>e.type==="field-transit-plan").spellOnly,true);
    assert.equal(m.returnPoint.spellOnly,undefined);
    d.sent(action);
    m.elapsed+=6000;
    d.arrival(pose.objCellId);
    if (mode==="physical") m.returnPoint.at=c.now;
    if (mode==="repeat" || mode==="wrong") m.magicReturnAt=c.now;
    d.observe(mode==="wrong"?{...pose,x:100}:pose,[],[]);
    assert.equal(d.active,mode==="repeat",mode);
    if (d.active) assert.equal(m.dungeons.open.phase,"approach");
  }
  const threat={...far,kind:"creature",guid:123};
  for(const mode of ["unverified","threat","cooldown","stale","away","signal","weak","home"]) {
    const {c,m,d,field,events}=make();
    if (mode!=="unverified") c.bot.combat.underAttack=()=>false;
    const live=mode==="threat" ? [threat] : [];
    if (mode==="cooldown") m.recallAfter=c.now+12000;
    if (mode==="stale") m.returnPoint.at=c.now-7200001;
    if (["unverified","threat","cooldown","stale"].includes(mode)) {
      assert.ok(!d.consider(far,[],live),mode);
      continue;
    }
    m.returnPoint.at-=120000;
    assert.equal(d.consider(far,[],live),true,mode);
    assert.equal(d.focus(),true);
    assert.equal(d.order(far,[],true,[threat]),undefined);
    const action=d.order(far,[],true,[]);
    assert.equal(action.network,gate.wcid);
    d.sent(action);
    assert.equal(d.order(far,[],true,[]),undefined);
    m.elapsed+=12000;
    const actual=mode==="away" ? {...pose,x:44} : pose;
    d.arrival(actual.objCellId);
    if (mode!=="signal") m.returnPoint={...actual,at:m.elapsed};
    if (mode==="weak") c.stats.vitals[1].current=77;
    d.observe(actual,[],[]);
    assert.equal(d.active,mode==="home",mode);
    assert.equal(field.active,false);
    if (d.active) {
      assert.equal(m.dungeons.open.phase,"approach");
      assert.equal(m.dungeons.open.signal,undefined);
    } else assert.equal(events.at(-1).reason,"home-unconfirmed");
  }
  for(const failure of ["elsewhere","low","success"]){
    const {c,m,d,field,events}=make();
    c.bot.host.TryGetObjectIntProperty=(guid,prop)=>prop===86?1:275;
    assert.equal(d.consider(pose,[]),true);
    assert.equal(d.options(pose,[start],[]).length,0);
    d.observe(pose,[],[start]);
    assert.equal(d.options(pose,[start],[])[0].wcid,start.wcid);
    assert.equal(d.order(pose,[]),undefined);
    d.arrival(hall.objCellId);
    m.elapsed+=5000;
    d.observe(hall,[],[gate]);
    assert.equal(d.options(hall,[gate],[])[0].wcid,gate.wcid);
    assert.equal(field.active,false);
    const outside={...landing,z:128,x:failure==="elsewhere"?85:11};
    delete outside.town;
    d.arrival(outside.objCellId);
    if (failure==="low")c.stats.vitals[3].current=60;
    m.elapsed+=25000;
    d.observe(outside,[],[]);
    assert.equal(field.active,failure==="success");
    if (field.active) {
      assert.equal(m.prospects.open.viaTown,"East");
      assert.equal(m.prospects.open.viaHub,undefined);
    }
    assert.equal(d.active,false);
    assert.deepEqual(m.dungeons.sites,{});
    assert.ok(!events.some(e=>e.type==="dungeon-plan" || e.type==="dungeon-result"));
    assert.ok(m.dungeons.townUntil[411]>c.now);
  }
});

test("a walking trip can prepare for better encounters without committing to a stale group",()=>{
  for(const changed of [false,true]) {
    const {c,m,events}=fixture();
    c.health={pressure:0,deficit:0};
    c.pack=()=>({kits:1,kitUses:10,burdenPercent:106});
    c.research.vitals={rest:{refs:["regen"]}};
    c.research.creatureLevels={5:8,44:21};
    c.research.regional=[1,2,3].map(x=>({...pose,x,wcid:44,objCellId:0x46220001,level:21,via:"placed"}));
    c.research.dungeons.sites=[{...site,peak:35}];
    const field=fieldStudy(c),d=dungeonStudy(c,field);
    const st=c.stats.vitals[3];
    st.current=49;
    for(let i=0;i<10;i++)evidence(m.prospects,"combat-yield",{wcid:5,gain:1040,pose,at:m.elapsed-i*5000});
    const start=c.now;
    assert.ok(d.consider(pose,items,[]));
    assert.equal(events.at(-1).type,"journey-prepare");
    assert.equal(st.current,49);
    assert.ok(m.fatigue.surface);
    assert.equal(m.dungeons.preparation.center,undefined);
    const choices=[{kind:"scout",...pose,x:50}];
    field.steer(choices,pose);
    assert.equal(field.active,false);
    m.elapsed+=60000;
    st.current=m.fatigue.target;
    delete m.fatigue;
    if (changed) c.research.regional=[];
    field.steer(choices,pose);
    assert.equal(field.active,!changed);
    if (field.active) {
      assert.equal(m.prospects.open.target,21);
      assert.equal(m.prospects.open.start,start);
      assert.equal(m.prospects.open.prepMs,60000);
    }
  }
});

test("the Town Network can scout an outgrown region's alternative without inventing a creature",()=>{
  const spawn={...pose,objCellId:0x78220013,x:64,y:64};
  for(const mode of ["clear","dry","active","brief","weak","unknown","threat","empty","stale","crowded","cool","no-gate","observed",
      "mixed-stock","short-stock","slow-stock","outgrown","paying","unrated","peer"]) {
    const {c,m,events}=fixture(),hubGate={...lobby,objCellId:0x70120,wcid:42821,name:"Portal to Uziz"};
    const town={gate:hubGate,landing:{...spawn,town:true},name:"Uziz",grounds:[]};
    c.research.dungeons.network={lb:7,refs:[],gates:[{...pose,wcid:41},
      ...(mode==="no-gate"?[]:[{...spawn,wcid:42}])],towns:[town]};
    c.research.stones=[{...spawn,name:"Life Stone",wcid:509}];
    c.research.dungeons.sites[0]={...site,peak:50};
    c.research.creatureLevels={5:8,44:20,99:60};
    const profile=mode==="threat"?[[20,.7],[60,.3]]:mode==="weak"?[[8,1]]:[[20,1]];
    c.research.landscape={profiles:mode==="unknown"?{}:{1:profile},blocks:{
      [0x7a22]:Array.from({length:16},(_,i)=>[i%4,Math.floor(i/4)+1,1]).flat()}};
    m.returnPoint={...pose,at:c.now};
    c.health={pressure:0,deficit:0};
    c.pack=()=>({kits:2,kitUses:29,burdenPercent:mode==="crowded"?101:92});
    c.routeStock=()=>({active:4,elixirs:mode==="slow-stock"?1:["mixed-stock","short-stock","empty"].includes(mode)?2:5,
      potions:mode==="mixed-stock"?3:mode==="short-stock"?2:mode==="slow-stock"?12:0});
    c.bot.combat.underAttack=()=>false;
    const field=fieldStudy(c),d=dungeonStudy(c,field);
    if (mode==="observed") town.grounds=[{...spawn,wcid:99,level:60,via:"placed"}];
    if (mode==="cool") m.dungeons.townUntil={42821:c.now+100};
    if (["outgrown","paying","unrated","peer"].includes(mode)) {
      m.dungeons.fieldSince=c.now-700000;
      evidence(m.prospects,"combat-yield",{wcid:44,gain:5000,pose,at:c.now-690000});
      evidence(m.prospects,"combat-yield",{wcid:mode==="unrated"?100:mode==="peer"?44:5,
        gain:mode==="paying"?5000:1040,pose,at:c.now-180000});
    } else if (["dry","active","brief"].includes(mode)) {
      m.dungeons.fieldSince=c.now-(mode==="brief"?599000:700000);
      evidence(m.prospects,"combat-yield",{wcid:5,gain:1040,pose,at:c.now-(mode==="active"?5000:650000)});
    } else for(let i=0;i<(mode==="stale"?5:10);i++)
        evidence(m.prospects,"combat-yield",{wcid:5,gain:1040,pose,at:m.elapsed-i*5000});
    const send=["clear","dry","outgrown","mixed-stock"].includes(mode);
    assert.equal(!!d.consider(pose,[],[]),send,mode);
    if(!send) continue;
    const plan=events.find(e=>e.type==="field-transit-plan");
    assert.equal(plan.exit,42821);
    assert.equal(plan.creature,undefined);
    assert.equal(plan.survey.peer,16);
    assert.equal(plan.samples,undefined);
    m.elapsed+=20000;
    d.arrival(hubGate.objCellId);
    d.observe(hubGate,[],[]);
    m.elapsed+=30000;
    d.arrival(spawn.objCellId);
    d.observe(spawn,[],[]);
    assert.equal(m.prospects.open?.source,"generator");
    assert.equal(m.prospects.open.key,plan.fieldKey);
    assert.equal(m.prospects.open.near,undefined);
    field.finish("stalled");
    assert.equal(m.portalHunts?.[42821],undefined);
  }
});

test("a nearby exit is one leg of a peer dungeon trip and cannot establish dungeon entry", () => {
  const outside={...entry,objCellId:0x78220001};
  const hall={...lobby,objCellId:0x70120};
  const entrance={...entry,objCellId:0x7a220000,wcid:212,name:"Undercroft"};
  const insideOther={...inside,objCellId:0x40050100};
  const threat={...outside,objCellId:0x79220001,wcid:99,level:40,kind:"creature"};
  function make(town=false) {
    const {c,m,events}=fixture();
    const source={...site,peak:35,grounds:[{...outside,level:8,wcid:5,via:"placed"}]};
    const other={...site,lb:0x4005,name:entrance.name,shortcut:undefined,entrances:[entrance],
      mean:20,peak:20,population:[{wcid:44,n:40,level:20}]};
    c.research.dungeons.sites=[source,other];
    c.health={pressure:0,deficit:1};
    c.pack=()=>({kits:1,kitUses:10,burdenPercent:106});
    c.research.creatureLevels={5:8,44:20,99:40};
    m.yields={44:{n:4,sum:12000}};
    if (town) {
      const start={...pose,wcid:410,name:"Network"};
      const exit={...hall,wcid:411,name:"East"};
      c.research.dungeons.network={lb:7,gates:[start],refs:[],towns:[
        {gate:exit,name:"East",landing:{...outside,town:true},grounds:source.grounds}]};
      m.returnPoint={...pose,at:c.now};
    } else m.dungeons.landings={[site.lb]:{cell:outside.objCellId,wcid:573,at:c.now-20000}};
    const field=fieldStudy(c),d=dungeonStudy(c,field);
    for(let i=0;i<10;i++)evidence(m.prospects,"combat-yield",{wcid:5,gain:1040,pose,at:m.elapsed-i*5000});
    return {c,m,d,field,source,other,events};
  }
  // A collision with the entrance can teleport without an issue
  // transaction. A failed exit walk then leaves Last Portal in the hall.
  for (const mode of ["cross","no-recall","unread"]) {
    const {c,m,d}=make(true);
    const gate={...c.research.dungeons.network.gates[0],guid:101,kind:"portal"};
    c.bot.host.TryGetObjectIntProperty=(_,p)=>p===111 ? mode==="no-recall"?33:129 : undefined;
    m.portalLinks={primary:{wcid:99},last:{wcid:411}};
    assert.ok(d.consider(pose,items,[]));
    if (mode!=="unread") d.observe(pose,items,[gate]);
    d.arrival(hall.objCellId);
    m.elapsed+=10000;
    d.observe(hall,items,[]);
    assert.equal(m.dungeons.open.phase,"hub");
    assert.equal(m.portalLinks.last?.wcid,mode==="cross"?410:mode==="no-recall"?411:undefined,mode);
    assert.equal(m.portalLinks.primary.wcid,99);
    assert.equal(m.portalHunts,undefined);
  }
  for (const mode of ["walk","walk-block","early","other","pending","delayed","closed","single","unsafe","refusal","latest",
      "spell","old-cast","new-link","wrong-stone","dry","old-home"]) {
    const {c,m,d,other}=make(true);
    m.elapsed+=9000000;
    const net=c.research.dungeons.network,gate=net.gates[0],town=net.towns[0];
    const failed=c.now-2700000,arrived=mode==="early"?failed-300000:c.now-1500000;
    const plan={safe:false,via:mode==="other"?"West":"East",xp:85000,ms:700000,near:17,end:failed,
      attempts:4,[mode==="walk-block"?"blockedAt":"missedLinkAt"]:mode==="latest"?failed-1:failed};
    c.routes={at:c.now,hunts:{[other.lb]:plan}};
    m.returnPoint.at=c.now-1000000;
    m.dungeons.fieldSince=failed;
    m.dungeons.sites[other.lb]={entries:mode==="single"?1:2,encounters:{near:8,known:8},recallLoss:0,
      closeCall:mode==="unsafe"};
    m.dungeons.networkAfter=m.dungeons.transferAfter=arrived+1200000;
    m.dungeons.townUntil={412:arrived+1800000};
    if (mode==="pending") m.dungeons.transferAfter++;
    if (mode==="delayed") delete m.dungeons.townUntil[412];
    if (mode==="closed") m.dungeons.townUntil[411]=c.now+100000;
    if (mode==="refusal") m.dungeons.bounds[411]={min:91,max:200};
    m.prospects.recent=[];
    m.prospects.challengeAfter=c.now+60000;
    c.pack=()=>({kits:4,kitUses:34,burdenPercent:91});
    c.bot.combat.underAttack=()=>false;
    const link={...town.gate,landing:town.landing,mask:129,at:c.now-300000,
      near:5,known:5,level:c.stats.level,dungeon:other.lb,rate:6000};
    m.portalLinks={primary:link,last:{...gate,mask:129,landing:hall,at:c.now-100000}};
    m.portalHunts={[link.wcid]:link};
    Object.assign(c.bot.host,{CastSelf:()=>true,TryGetKnownSpells:()=>[48,2645],
      TryGetSpellRecord:id=>({id,power:100,school:3,isSelfTargeted:true})});
    c.research.itemMagic={travel:{lastRecall:2645,primaryRecall:48}};
    c.magic={tier:3,training:2,current:138,mana:70,focus:true,caster:true,lastRecall:true,primaryRecall:true,
      tapers:9,copper:3};
    const far={...pose,objCellId:0x49220001};
    if (["spell","old-cast","new-link","wrong-stone","dry","old-home"].includes(mode)) {
      m.returnPoint.at=c.now-8000000;
      m.magicLink={...pose,wcid:509,at:c.now-(mode==="new-link"?30000:8500000)};
      if (mode==="wrong-stone") m.magicLink.x+=30;
      if (mode!=="old-home") m.magicReturnAt=c.now-(mode==="old-cast"?8000001:500000);
      c.research.itemMagic.travel.recall=1635;
      c.magic.recall=true;
      c.magic.mana=mode==="dry"?49:70;
      c.bot.host.TryGetKnownSpells=()=>[1635];
    }
    d.consider(far,items,[]);
    const trip=m.dungeons.open;
    assert.equal(!!trip,mode==="walk" || mode==="walk-block" || mode==="spell",mode);
    if (!trip) continue;
    assert.ok(trip.outdoor.paid.walkOnly);
    assert.equal(trip.gate.wcid,410);
    assert.equal(trip.direct,undefined);
    assert.equal(trip.phase,"home");
    assert.equal(!!d.order(far,items,true,[]).spellOnly,mode==="spell");
    if (mode==="spell") assert.equal(m.returnPoint.at,c.now-8000000);
  }
  for (const mode of ["recall","wrong","refused","stale","closed","near","missing","lost","unpaid"]) {
    const {c,m,d,other,events}=make(true);
    const net=c.research.dungeons.network,gate=net.gates[0];
    const here=mode==="near"?pose:{...pose,objCellId:0x47220001};
    const link={...gate,landing:hall,mask:129,at:c.now-(mode==="stale"?21600001:300000)};
    m.portalLinks={last:link};
    if (mode==="closed") m.dungeons.townUntil={411:c.now+1200000};
    if (mode==="refused") m.dungeons.bounds[410]={min:90,max:275};
    if (mode==="wrong") link.landing=insideOther;
    m.dungeons.fieldSince=c.now-300000;
    m.dungeons.sites[other.lb]={entries:2,encounters:{near:8,known:8},recallLoss:0};
    m.prospects.recent=[];
    m.prospects.challengeAfter=c.now+10000;
    c.routes={at:c.now,hunts:{[other.lb]:{safe:mode!=="unpaid",via:"East",xp:80000,ms:600000,
      near:15,end:c.now-300000,attempts:2}}};
    c.pack=()=>({kits:3,kitUses:37,burdenPercent:91});
    c.bot.combat.underAttack=()=>false;
    Object.assign(c.bot.host,{CastSelf:()=>true,TryGetKnownSpells:()=>[2645],
      TryGetSpellRecord:id=>({id,power:100,school:3,isSelfTargeted:true})});
    c.research.itemMagic={travel:{lastRecall:2645}};
    c.magic={tier:3,training:2,current:138,mana:70,focus:true,caster:true,lastRecall:true,
      tapers:9,copper:mode==="missing"?0:3};
    d.consider(here,items,[]);
    const linked=["recall","lost"].includes(mode);
    assert.equal(m.dungeons.open?.phase==="linked",linked,mode);
    if (!linked) continue;
    const cast=d.order(here,items,true,[]);
    assert.equal(cast.wcid,gate.wcid);
    assert.equal(cast.spell,2645);
    d.sent(cast);
    if (mode!=="lost") m.dungeons.confirmedLink=c.now;
    d.arrival(hall.objCellId);
    m.elapsed+=4000;
    d.observe(hall,items,[]);
    assert.equal(m.dungeons.open.phase,mode==="lost"?"return":"hub",mode);
    assert.ok(!events.some(e=>e.type==="dungeon-plan"));
    if(mode==="lost") continue;
    assert.equal(m.dungeons.open.gate.wcid,411);
    assert.equal(m.dungeons.open.passage,undefined);
    const exit={...net.towns[0].gate,kind:"portal",guid:102};
    c.bot.host.TryGetObjectIntProperty=(_,p)=>p===111?1:undefined;
    d.observe(hall,items,[exit]);
    d.arrival(outside.objCellId);
    m.elapsed+=10000;
    d.observe(outside,items,[]);
    assert.equal(m.portalLinks.last.wcid,411);
    assert.equal(m.dungeons.open.phase,"approach");
    assert.equal(m.dungeons.open.lb,other.lb);
  }
  // The town exit is eligible even though the dungeon gate forbids
  // tying. Only the completed round trip can earn a useful link.
  for (const mode of ["paid","unsafe","forbidden","wrong","depleted",
      "blocked","other-block","recent","refusal","missing","unfunded","different",
      "return","unverified","mismatch","unheld","no-tie","no-mana"]) {
    const {c,m,d,other,events}=make(true);
    const town=c.research.dungeons.network.towns[0],host=c.bot.host;
    const exit={...town.gate,kind:"portal",guid:102};
    host.TryGetObjectIntProperty=(guid,prop)=>prop===111 ? guid===102 && mode!=="forbidden" ? 1:49 : undefined;
    assert.ok(d.consider(pose,items,[]));
    d.arrival(hall.objCellId);
    m.elapsed+=10000;
    d.observe(hall,items,[exit]);
    d.observe(hall,items,[exit]);
    m.elapsed+=30000;
    d.arrival(outside.objCellId);
    d.observe(outside,items,[]);
    assert.equal(m.dungeons.open.viaPassage?.wcid,mode==="forbidden"?undefined:exit.wcid);
    assert.equal(m.portalHunts,undefined);
    d.observe(outside,items,[{...entrance,kind:"portal",guid:103}]);
    m.elapsed+=60000;
    d.arrival(insideOther.objCellId);
    d.observe(insideOther,items,[]);
    m.elapsed+=100000;
    m.lastXp+=25000;
    m.metrics.kills+=5;
    m.dungeons.open.encounters={near:5,known:5};
    d.observe(insideOther,items,[]);
    assert.equal(m.dungeons.open.phase,"return");
    d.sent({kind:"recall"});
    m.elapsed+=18000;
    if (mode!=="unsafe") d.arrival(pose.objCellId);
    d.observe(pose,items,[]);
    assert.equal(m.portalHunts?.[entrance.wcid],undefined);
    if (mode==="forbidden" || mode==="unsafe") {
      assert.equal(m.portalHunts?.[exit.wcid],undefined);
      continue;
    }
    const earned=m.portalHunts[exit.wcid];
    assert.equal(earned.dungeon,other.lb);
    assert.equal(earned.rate,Math.round(25000*60000/218000));
    m.portalLinks={primary:{...earned}};
    c.bot.combat.underAttack=()=>false;
    Object.assign(host,{CastSelf:()=>true,TryGetKnownSpells:()=>[48],
      TryGetSpellRecord:id=>({id,power:100,school:3,isSelfTargeted:true})});
    c.research.itemMagic={travel:{primaryRecall:48}};
    c.magic={tier:3,training:2,current:135,mana:50,focus:true,caster:true,primaryRecall:true,
      tapers:3,copper:mode==="depleted"?0:1};
    if (mode==="wrong") earned.dungeon++;
    m.elapsed+=3600000;
    const retry=["return","unverified","mismatch","unheld","no-tie","no-mana"].includes(mode);
    const held=retry || ["blocked","other-block","recent","refusal","missing","unfunded","different"].includes(mode);
    if (held) {
      const failed=c.now-(mode==="recent"?800000:1050000);
      m.dungeons.townUntil[exit.wcid]=failed+3600000;
      m.dungeons.networkAfter=failed+900000;
      m.places["portal:"+exit.wcid+":hub"]={outcome:mode==="refusal"?"denied":"blocked",
        at:failed-(mode==="other-block"?100000:30000)};
      if(mode==="missing")delete m.portalLinks.primary;
      if(mode==="unfunded")c.magic.mana=49;
      if(mode==="different")earned.dungeon++;
      if (retry) {
        c.pack=()=>({kits:2,kitUses:29,burdenPercent:91});
        if (mode!=="unverified") m.dungeons.confirmedLink=failed-900000;
        if (mode==="mismatch") m.dungeons.townUntil[exit.wcid]++;
        if (mode==="unheld") delete m.dungeons.townUntil[exit.wcid];
        if (mode==="no-tie") delete m.portalLinks.primary;
        if (mode==="no-mana") c.magic.mana=49;
        m.dungeons.fieldSince=failed;
        m.prospects.recent=[];
        m.prospects.challengeAfter=c.now+60000;
        c.routes={at:c.now,hunts:{[other.lb]:{safe:false,via:"East",xp:85000,ms:600000,
          near:17,end:failed,attempts:3,blockedAt:failed}}};
      }
    }
    if (!retry) for(let i=0;i<10;i++)evidence(m.prospects,"combat-yield",{wcid:5,gain:1040,pose,at:c.now-i*5000});
    if (held && mode!=="blocked" && mode!=="return") {
      assert.ok(!d.consider(pose,items,[]),mode);
      assert.ok(!m.dungeons.open);
      continue;
    }
    assert.ok(d.consider(pose,items,[]),mode);
    assert.equal(m.dungeons.open.phase,mode==="paid" || held?"linked":"approach",mode);
    if (retry) assert.ok(m.dungeons.open.outdoor.paid?.blockedAt>0);
    if (mode==="paid" || held) {
      assert.equal(d.order(pose,items,true,[]).kind,"portal-recall");
      assert.equal(events.filter(e=>e.type==="portal-yield" && e.keep).length,1);
    }
  }
  // A safe, frequently paid dungeon can clear vitae. The first decision
  // gives authority to take the network only. Recheck at both landings.
  for (const mode of ["paid","penalty","peak","entries","charges","uses","armor","elixirs","auras",
      "injury","capacity","fresh damage","paid once","partial","approach","lost supplies","outside damage"]) {
    const {c,m,d,events,other}=make(true);
    const paid={safe:true,via:"East",xp:85000,ms:600000,near:17,end:c.now-180000,attempts:mode==="paid once"?1:3};
    c.routes={at:c.now,hunts:{[other.lb]:paid}};
    m.dungeons.sites[other.lb]={entries:mode==="entries"?1:3,encounters:{near:mode==="partial"?7:10,known:10},
      spentUses:mode==="uses"?19:3,recallLoss:mode==="injury"?18:4};
    m.dungeons.fieldSince=c.now-300000;
    m.prospects.recent=[];
    m.armor={bare:mode==="armor"?2048:0};
    if (mode==="fresh damage") m.injury={at:c.now-10000};
    m.level=c.stats.level=23;
    if (mode==="peak") other.peak=23;
    c.health={vitae:{multiplier:Math.fround(mode==="penalty"?.94:.95)},expected:mode==="capacity"?120:118,
      enduranceReview:{expected:173},pressure:.5,deficit:4};
    c.bot.combat.underAttack=()=>false;
    c.pack=()=>({kits:2,kitUses:mode==="charges"?19:32,burdenPercent:93});
    const stock={quest:"free",active:mode==="auras"?2:4,elixirs:mode==="elixirs"?2:4};
    c.routeStock=()=>stock;
    d.consider(pose,items,mode==="approach"?[{...pose,kind:"creature",wcid:5}]:[]);
    const trip=events.find(e=>e.type==="field-transit-plan");
    const eligible=["paid","lost supplies","outside damage"].includes(mode);
    assert.equal(!!trip?.paid?.recovering,eligible,mode);
    if (!eligible) continue;
    assert.equal(trip.dungeon,other.lb);
    const exit={...c.research.dungeons.network.towns[0].gate,kind:"portal",guid:102};
    d.arrival(hall.objCellId);
    m.elapsed+=10000;
    d.observe(hall,items,[exit]);
    d.observe(hall,items,[exit]);
    m.elapsed+=30000;
    if (mode==="lost supplies") stock.elixirs=2;
    d.arrival(outside.objCellId);
    d.observe(outside,items,[]);
    if (mode==="lost supplies") {
      assert.equal(m.dungeons.open,undefined);
      continue;
    }
    assert.equal(m.dungeons.open.returnFloor,79);
    if (mode==="outside damage") c.stats.vitals[1].current=97;
    d.observe(outside,items,[{...entrance,kind:"portal",guid:103}]);
    if (mode==="outside damage") {
      assert.equal(m.dungeons.open,undefined);
      assert.equal(events.findLast(e=>e.type==="dungeon-result").reason,"withdrawal");
    } else {
      assert.equal(m.dungeons.open.phase,"approach");
      m.elapsed+=60000;
      d.arrival(insideOther.objCellId);
      d.observe(insideOther,items,[]);
      assert.equal(m.dungeons.open.phase,"inside");
      m.elapsed+=11000;
      c.stats.vitals[1].current=79;
      d.observe(insideOther,items,[]);
      assert.equal(m.dungeons.open.reason,"reserve");
    }
  }
  for (const mode of ["depleted","recent","short","stale","under attack","contract","first minute"]) {
    const {c,m,other,events}=make(true);
    const field={active:true,canUpgrade:false,finish(reason){this.active=false;this.reason=reason;}};
    const study=dungeonStudy(c,field);
    const paid={safe:true,via:"East",xp:277138,ms:2813693,near:55,end:c.now-180000,attempts:8};
    c.routes={at:c.now,hunts:{[other.lb]:paid}};
    m.dungeons.sites[other.lb]={entries:10,encounters:{near:25,known:25},spentUses:3,recallLoss:2};
    m.dungeons.fieldSince=c.now-600000;
    m.prospects.recent=[];
    m.prospects.open={start:c.now-270000,arrived:c.now-(mode==="first minute"?59000:170000),
      recovering:true,challenge:true,contract:mode==="contract",matched:4,near:4,target:20};
    m.armor={bare:0};
    m.level=c.stats.level=23;
    c.health={vitae:{multiplier:.96},expected:118,enduranceReview:{expected:173},pressure:.35,deficit:3};
    c.bot.combat.underAttack=()=>mode==="under attack";
    c.pack=()=>({kits:3,kitUses:34,burdenPercent:93});
    c.routeStock=()=>({quest:"free",active:4,elixirs:3});
    if (mode==="stale") m.returnPoint.at=c.now-7200001;
    const here={...pose,objCellId:mode==="short"?0x45220001:0x47220001};
    for(const ms of [165000,145000,123000,mode==="recent"?75000:104000])
      evidence(m.prospects,"combat-yield",{wcid:44,gain:5200,pose:here,at:c.now-ms});
    study.consider(here,items,[]);
    const trip=events.find(e=>e.type==="field-transit-plan");
    const eligible=["depleted","short","stale"].includes(mode);
    assert.equal(!!trip?.paid?.recovering,eligible,mode);
    assert.equal(field.reason,eligible?"upgrade":undefined,mode);
    if (eligible) assert.equal(trip.recall,mode==="depleted",mode);
  }
  // A distant walk can start just before the reserve for a better
  // town connection is met. Compare again before walking past it.
  for (const mode of ["advance","ordinary","closer","new","poor","few","contact","arrived",
      "transfer","paid-group","recovering","pending","stamina","hazard",
      "unpaid","unpriced","unverified","paid","placed","personal","local","transferred","nearby-peer"]) {
    const {c,m,events,other}=make(true);
    const field={active:true,canUpgrade:false,finish(reason){this.active=false;this.reason=reason;}};
    const d=dungeonStudy(c,field);
    c.bot.combat.underAttack=()=>false;
    c.pack=()=>({kits:2,kitUses:30,burdenPercent:92});
    const paid={safe:true,via:"East",xp:40000,ms:507810,near:8,end:c.now-540000,attempts:mode==="new"?1:2};
    c.routes={at:c.now,hunts:{[other.lb]:paid}};
    m.dungeons.sites[other.lb]={entries:2,encounters:{near:8,known:8},recallLoss:0};
    m.dungeons.fieldSince=c.now-300000;
    m.prospects.recent=[];
    // About 18% better XP. Three field peers in five minutes
    // leave the alternative short of doubling the peer rate.
    for (let i=0;i<4;i++) evidence(m.prospects,"combat-yield",{
      wcid:mode==="few" && i<3 || mode==="contact"?44:5,gain:mode==="poor"?5300:5000,pose,
      at:c.now-(mode==="contact"?1000:30000+i*30000)});
    m.prospects.open={start:c.now-7000,challenge:true,target:20,remaining:mode==="closer"?980:1180,
      sparse:mode!=="ordinary",viaTown:mode==="transfer"?"East":undefined,
      localWins:mode==="paid-group",recovering:mode==="recovering",arrived:mode==="arrived"?c.now:undefined};
    if (["unpaid","unpriced","unverified","paid","placed","personal","local","transferred","nearby-peer"].includes(mode)) {
      Object.assign(m.prospects.open,{sparse:false,source:"sighting",samples:3,recentPeer:true,
        awardNearby:mode==="unverified"?undefined:mode==="paid",placed:mode==="placed"?2:undefined,
        personal:mode==="personal"?1:undefined,local:mode==="local",viaHub:mode==="transferred"});
      if (mode!=="unpriced") paid.xp=50000;
      if (mode==="nearby-peer") evidence(m.prospects,"combat-yield",{wcid:44,gain:3000,pose,at:c.now-2000});
    }
    if (mode==="pending") m.pending={kind:"use"};
    if (mode==="stamina") c.stats.vitals[3].current=100;
    d.consider(pose,[],mode==="hazard"?[{...pose,kind:"creature",wcid:5}]:[]);
    const trip=events.find(e=>e.type==="field-transit-plan");
    const upgrade=mode==="advance" || mode==="unpaid";
    assert.equal(trip?.dungeon,upgrade?other.lb:undefined,mode);
    assert.equal(field.reason,upgrade?"upgrade":undefined,mode);
  }
  // Six out of six peers can still be a very poor current hunt.
  // With no fights left in the sample the same safe route remains valid.
  for (const mode of ["cheaper","near","contact","trial","wins","weak","late","slower","unknown",
      "recall","held","empty","no-link","strong","busy","saw-peer","cold","no-stock","arrived-cold"]) {
    const {c,m,events,other}=make(true);
    const field={active:true,canUpgrade:false,finish(reason){this.active=false;this.reason=reason;}};
    const study=dungeonStudy(c,field);
    const paid={safe:mode!=="weak",via:"East",xp:40000,ms:507810,near:8,end:c.now-540000,attempts:1};
    c.routes={at:c.now,hunts:{[other.lb]:paid}};
    m.dungeons.sites[other.lb]={entries:1,encounters:{near:8,known:8},recallLoss:0};
    m.dungeons.fieldSince=c.now-300000;
    c.bot.combat.underAttack=()=>false;
    c.pack=()=>({kits:1,kitUses:10,burdenPercent:95});
    m.prospects.recent=[];
    m.prospects.open={start:c.now-(mode==="late"?89000:120000),challenge:true,target:20,
      remaining:mode==="near"?450:1800,trial:mode==="trial",localWins:mode==="wins"};
    if (mode==="contact") evidence(m.prospects,"combat-yield",{wcid:44,gain:2000,pose,at:c.now-60000});
    if (mode==="slower") evidence(m.prospects,"combat-yield",{wcid:5,gain:20500,pose,at:c.now-60000});
    const town=c.research.dungeons.network.towns[0];
    if (["recall","held","empty","no-link","strong","busy","saw-peer","cold","no-stock","arrived-cold"].includes(mode)) {
      const link={...town.gate,mask:1,landing:town.landing,dungeon:other.lb,
        level:c.stats.level,at:c.now-300000,near:5,known:5,rate:8000};
      m.portalLinks=mode==="no-link"?{}:{last:link};
      m.portalHunts={[link.wcid]:link};
      Object.assign(c.bot.host,{CastSelf:()=>true,TryGetKnownSpells:()=>[2645],
        TryGetSpellRecord:id=>({id,power:100,school:3,isSelfTargeted:true})});
      c.research.itemMagic={travel:{lastRecall:2645}};
      c.magic={tier:3,training:2,current:135,mana:50,focus:true,caster:true,lastRecall:true,
        tapers:3,copper:mode==="no-stock"?0:1};
      Object.assign(m.prospects.open,{start:c.now-50000,remaining:90,source:"sighting",samples:1,
        mix:{total:10,matches:mode==="strong"?4:1},matched:mode==="saw-peer"?1:0,
        arrived:mode==="recall"?undefined:c.now-9000});
      if (mode==="empty") m.prospects.challengeAfter=c.now+50000;
      if (mode==="cold") m.dungeons.sites[other.lb].until=c.now+1;
      if (mode==="arrived-cold") m.dungeons.networkAfter=c.now+1;
    }
    study.consider(pose,[],mode==="unknown"?undefined:mode==="busy"?[{...pose,wcid:5,kind:"creature"}]:[]);
    const trip=events.find(e=>e.type==="field-transit-plan");
    const expected=["cheaper","recall","held","empty"].includes(mode);
    assert.equal(trip?.dungeon,expected?other.lb:undefined,mode);
    assert.equal(field.reason,expected?"upgrade":undefined,mode);
    if (expected && mode!=="cheaper") {
      const request=study.order(pose,[],true,[]);
      assert.equal(request.spell,2645);
      if (mode!=="empty") study.sent(request);
      m.elapsed+=2000;
      if (mode==="held") m.dungeons.townUntil={411:c.now+1200000};
      study.observe(pose,[],[{...pose,kind:"creature",wcid:5}]);
      assert.equal(m.dungeons.open,undefined);
      const end=events.findLast(e=>e.type==="field-transit-result");
      assert.equal(end.reason,mode==="empty"?"recall-cancelled":"link-unconfirmed");
      assert.equal(m.cooldown[request.key]-c.now,mode==="empty"?120000:600000);
      assert.equal(m.dungeons.townUntil?.[411],mode==="empty"?undefined:c.now+(mode==="held"?1200000:900000));
      assert.equal(m.portalLinks.last.wcid,411);
    }
  }
  for (const mode of ["paid","fresh","fast","busy","nearby","group","uncertain","stale","blocked",
      "injury","changed","death","fewer","burden","door","rest"]) {
    const {c,m,d,events,other,source}=make(true);
    const paid={safe:true,via:"East",xp:40000,ms:507810,near:8,end:c.now-540000,attempts:1};
    c.routes={at:c.now,hunts:{[other.lb]:paid}};
    const prior=m.dungeons.sites[other.lb]={entries:1,encounters:{near:8,known:8},recallLoss:0};
    m.dungeons.fieldSince=c.now-(mode==="fresh"?119999:300000);
    c.bot.combat.underAttack=()=>mode==="busy";
    c.pack=()=>({kits:1,kitUses:10,burdenPercent:mode==="burden"?101:95});
    m.prospects.recent=[];
    for(let i=0;i<(mode==="group"?8:3);i++)
      evidence(m.prospects,"combat-yield",{wcid:44,gain:mode==="fast"?8500:5000,pose:outside,at:c.now-30000-i*30000});
    if(mode==="uncertain") paid.safe=false;
    if(mode==="stale") c.routes.at-=30001;
    if(mode==="blocked") prior.pathMisses=1;
    if(mode==="injury") prior.recallLoss=40;
    if(mode==="changed") paid.via="Other";
    if(mode==="death") prior.deaths=1;
    if(mode==="fewer") prior.encounters.near=2;
    if(mode==="door") source.grounds.push(threat);
    if(mode==="rest") {
      c.stats.vitals[3].current=85;
      c.research.vitals={rest:{refs:["regen"]}};
    }
    d.consider(pose,[],mode==="nearby"?[{...pose,kind:"creature",wcid:44}]:[]);
    const trip=events.find(e=>e.type==="field-transit-plan");
    assert.equal(trip?.dungeon,mode==="paid"?other.lb:undefined,mode);
    if (mode==="paid") {
      assert.equal(trip.paid.tripRate,4726);
      assert.equal(trip.paid.fieldRate,3000);
      assert.equal(trip.sparse,undefined);
      d.arrival(hall.objCellId);
      d.observe(hall,[],[]);
      m.elapsed+=30000;
      d.arrival(outside.objCellId);
      d.observe(outside,[],[]);
      assert.equal(m.dungeons.open.baseline,3000);
      assert.equal(m.dungeons.open.paid.tripRate,4726);
    }
    if (mode==="rest") assert.ok(m.fatigue?.target>120);
  }
  for (const mode of ["gap","empty","few","recent","active","local","young","heavy","danger","cooldown",
      "unknown","low","noHome","noKits","unrecovered","noLive"]) {
    const {c,m,d,events,other,source}=make(true);
    m.dungeons.fieldSince=c.now-(mode==="young"?599999:650000);
    c.bot.combat.underAttack=()=>false;
    c.pack=()=>({kits:1,kitUses:mode==="noKits"?7:10,burdenPercent:mode==="heavy"?101:95});
    m.prospects.recent.length=0;
    const count=mode==="empty"?0:mode==="few"?2:6;
    for (let i=count-1;i>=0;i--)
      evidence(m.prospects,"combat-yield",{wcid:44,gain:1200,pose:outside,
        at:c.now-i*2000-(mode==="recent"?89000:mode==="active" || mode==="few"?150000:240000)});
    if (mode==="danger") source.grounds.push(threat);
    if (mode==="cooldown") m.dungeons.sites[other.lb]={until:c.now+5000};
    if (mode==="unknown") c.research.creatureLevels=undefined;
    if (mode==="low") other.n=other.population[0].n=7;
    if (mode==="noHome") delete m.returnPoint;
    if (mode==="unrecovered") c.health.pressure=.6;
    const near={...pose,kind:"creature",wcid:44,x:15};
    d.consider(pose,[],mode==="noLive"?undefined:mode==="local"?[near]:[]);
    const trip=events.find(e=>e.type==="field-transit-plan");
    const go=["gap","empty","few"].includes(mode);
    assert.equal(trip?.dungeon,go?other.lb:undefined,mode);
    if (go) {
      assert.equal(trip.sparse.near,count);
      assert.ok(trip.sparse.gap>=90000);
      assert.equal(m.dungeons.open.phase,"approach");
      assert.ok(!m.dungeons.open.entry);
    }
  }
  for(const change of [
    ({source})=>source.grounds.push(threat),
    ({other})=>other.entrances.push(entry),
    ({other})=>{other.entrances=[{...entrance,building:true}]},
    ({other})=>{other.peak=21},
    ({other})=>{other.entrances=[{...entrance,objCellId:0x80220000}]},
    ({other,m})=>{m.dungeons.sites[other.lb]={closeCall:true}},
    ({m})=>{m.dungeons.bounds[212]={min:22}},
    ({m})=>{m.dungeons.landings[site.lb].at=m.elapsed-21600001},
    ({c})=>{c.pack=()=>({kits:1,kitUses:7,burdenPercent:100})},
    ({c})=>{c.stats.vitals[3].current=119}]) {
    const x=make();change(x);assert.ok(!x.d.consider(pose,items));
  }
  for(const test of ["hub","town","changed","sheet","danger","reserve","bounds","supplies"]) {
    const town=test==="town";
    const {c,m,d,field,other,events}=make(town);
    const at=m.elapsed;
    assert.ok(d.consider(pose,items),test);
    assert.equal(m.dungeons.open.outdoor.dungeon,other.lb);
    if (!town) d.sent(d.order(pose,items));
    const intermediate=town ? hall : lobby;
    d.arrival(intermediate.objCellId);
    m.elapsed+=10000;
    d.observe(intermediate,items,[]);
    assert.equal(m.dungeons.open.phase,"hub");
    m.elapsed+=30000;
    if (test==="changed") c.stats.level++;
    if (test==="sheet") c.stats.vitals[1].current=96;
    if (test==="bounds") m.dungeons.bounds[212]={max:18};
    if (test==="supplies") c.pack=()=>({kits:1,kitUses:5,burdenPercent:91});
    d.arrival(outside.objCellId);
    d.observe(outside,items,test==="danger" ? [threat] : []);
    assert.equal(field.active,false);
    assert.deepEqual(m.dungeons.sites,{});
    if (!["town","hub","reserve"].includes(test)) {
      assert.equal(d.active,false,test);
      assert.equal(events.at(-1).reason,"reassess");
      continue;
    }
    assert.equal(m.dungeons.open.gate.wcid,entrance.wcid);
    assert.equal(m.dungeons.open.phase,"approach");
    assert.equal(m.dungeons.open.start,at);
    assert.equal(m.dungeons.open.prepMs,undefined);
    assert.equal(m.dungeons.open.signal,undefined);
    if (test==="reserve") {
      c.stats.vitals[3].current=85;
      d.observe(outside,items,[]);
      assert.equal(d.active,false);
      assert.equal(events.at(-1).entered,false);
      continue;
    }
    m.elapsed+=60000;
    d.arrival(insideOther.objCellId);
    d.observe(insideOther,items,[]);
    assert.equal(m.dungeons.open.phase,"inside");
    assert.equal(m.dungeons.open.entry-at,100000);
  }
  for (const mode of ["dungeon","near","repeated","paid","recent","small","split","understocked","unsafe"]) {
    const {c,m,d,other,source,events}=make(true);
    const point={...pose,objCellId:mode==="near"?0x48220001:0x4b220001,wcid:44,
      samples:mode==="repeated"?2:1};
    c.research.grounds=[point];
    if (mode==="paid") c.research.fieldResults=[point];
    if (mode==="recent") {
      c.research.creatureLevels[45]=20;
      evidence(m.prospects,"combat-yield",{wcid:45,gain:2000,pose:point,at:c.now-30000});
    }
    if (mode==="small") other.n=other.population[0].n=7;
    if (mode==="split") {
      other.population[0].n=30;
      other.population.push({wcid:5,level:8,n:10});
    }
    if (mode==="understocked") c.pack=()=>({kits:1,kitUses:7,burdenPercent:100});
    if (mode==="unsafe") source.grounds.push(threat);
    d.consider(pose,[],[]);
    const selected=events.find(e=>e.type==="field-transit-plan");
    assert.equal(selected?.dungeon,mode==="dungeon"?other.lb:undefined,mode);
    if (selected) assert.equal(selected.replacedSighting.unconfirmed,true);
    assert.ok(!events.some(e=>e.type==="dungeon-phase" && e.phase==="inside"));
  }
  // One sighting in easy terrain 384 m away used to veto even an
  // all-peer dungeon. Cross-check the local and destination evidence.
  for (const mode of ["weak","few","recent","small","mixed","unpaid","proven","repeat","near","long","risk","sparse"]) {
    const {c,m,d,other,events}=make(true);
    const point={...pose,objCellId:mode==="near"?0x45220001:0x46220001,wcid:44,
      samples:mode==="repeat"?2:1};
    c.research.grounds=[point];
    for (let i=0;i<(mode==="small"?10:11);i++) {
      c.research.creatureLevels[110+i]=mode==="mixed" && i<2?20:8;
      c.research.grounds.push({...point,wcid:110+i});
    }
    c.research.fieldResults=[{...point,wcid:5,samples:mode==="unpaid"?2:3}];
    if (mode==="proven") c.research.fieldResults.push(point);
    if (mode==="sparse") other.population[0].n=other.n=7;
    if (mode==="long") c.research.dungeons.network.gates[0].objCellId=0x47220001;
    if (mode==="risk") c.research.landscape={profiles:{1:[[40,1]]},blocks:{[0x7922]:[1,0,1,2,0,1,3,0,1]}};
    for(let i=0;i<(mode==="few"?1:2);i++)
      evidence(m.prospects,"combat-yield",{wcid:mode==="recent"?44:5,gain:1040,pose,at:c.now});
    d.consider(pose,[],[]);
    const selected=events.find(e=>e.type==="field-transit-plan");
    assert.equal(selected?.dungeon,mode==="weak"?other.lb:undefined,mode);
    if (selected) assert.equal(selected.replacedSighting.weakArea,true);
  }
  // The elixir healer need not be a known kit counter. Use payment
  // at this exact stop and require the supplies to remain in the pack.
  for (const mode of ["paid","ready","quote","late","refused","partial","wrong","door","old","missing",
      "stock","skill","busy","heavy","weak","changed","threat","other","early","same"]) {
    const {c,m,d,events,other}=make(true),hs=m.dungeons;
    const at=c.now-(mode==="old"?600000:mode==="early"?119999:390000);
    const key="shop:30039:853082417";
    c.bot.combat.underAttack=()=>false;
    c.research.dungeons.network.towns.push({gate:{...hall,wcid:412},name:"West",landing:pose,grounds:[]});
    hs.after=at+120000;
    hs.transferAfter=hs.networkAfter=at+1200000;
    hs.townUntil={412:at+1800000};
    if (mode==="door") hs.townUntil[411]=c.now+60000;
    if (mode==="changed") hs.networkAfter++;
    m.saleVisit={key,elixir:2470,town:mode==="other"?413:mode==="same"?411:412,
      arrivedAt:at,until:at+300000};
    m.markets={[key]:{blocked:0}};
    observeMarket(m,mode==="quote"?"shop-quote":"confirmed",{
      at:at+(mode==="late"?301000:50000),key:mode==="wrong"?"shop:30039:25":key,kind:"buy",
      wcid:2470,stamina:true,amount:4,spent:810,quoted:mode==="refused"?814:810,added:mode==="partial"?2:4});
    assert.equal(m.markets[key].kitPaid,undefined);
    c.routeStock=()=>({active:mode==="skill"?1:4,elixirs:mode==="stock"?2:11,quest:mode==="busy"?"assigned":"free"});
    c.pack=()=>({kits:12,kitUses:172,burdenPercent:mode==="heavy"?101:93});
    if (mode==="missing") delete m.saleVisit.town;
    if (mode==="weak") other.population[0].n=other.n=6;
    if (mode==="paid") {
      hs.fieldSince=at;
      hs.sites[other.lb]={entries:2,encounters:{near:8,known:8},recallLoss:0};
      c.routes={at:c.now,hunts:{[other.lb]:{safe:true,via:"East",xp:72000,ms:507810,near:12,
        end:at-60000,attempts:2}}};
      m.prospects.recent=[];
    }
    d.consider(pose,[],mode==="threat"?[{...pose,kind:"creature",wcid:99}]:[]);
    const trip=events.find(e=>e.type==="field-transit-plan");
    assert.equal(trip?.dungeon,["ready","paid"].includes(mode)?other.lb:undefined,mode);
    if (trip) {
      assert.equal(trip.afterSupply,"West");
      assert.equal(trip.viaTown,"East");
      assert.equal(!!trip.paid,mode==="paid");
    }
  }
  // A completed supply trip can unlock one different, peer-rich
  // dungeon. Replay the 139/156 sheet and the exact 95% threshold.
  for (const mode of ["go","no-local","poor","low","old","unpaid","wrong","stale","held","new-clock",
      "stock","enemy","gate","unsafe","far","recent","paid","surface","near","another"]) {
    const {c,m,d,events,other}=make(true),hs=m.dungeons;
    c.bot.combat.underAttack=()=>false;
    const now=c.now, at=now-(mode==="old"?600000:150000);
    const network=c.research.dungeons.network;
    const key="shop:21:545,272";
    const stall={...pose,x:25,wcid:21,supplierKey:key,samples:mode==="stale"?2:3,kind:"vendor",via:"placed"};
    network.towns.push({gate:{...hall,wcid:412},name:"West",landing:pose,shops:[stall],grounds:[]});
    hs.after=at+120000;
    hs.transferAfter=at+1200000;
    hs.networkAfter=hs.transferAfter+(mode==="new-clock"?1:0);
    hs.townUntil={412:at+1800000};
    if(mode==="held") hs.townUntil[411]=now+300000;
    if(mode==="another") hs.townUntil[412]=now;
    m.resupply={key,stall,arrivedAt:at,until:at+600000};
    m.markets={[key]:{bought:mode==="unpaid"?at-1000:at+60000,kitPaid:17,blocked:0,
      quote:{at:at+59000,kitCost:mode==="wrong"?18:17}}};
    c.pack=()=>({kits:mode==="stock"?1:2,kitUses:39,burdenPercent:106});
    c.stats.vitals[1]={current:mode==="low"?148:mode==="poor"?139:149,max:156};
    const point={...pose,objCellId:mode==="near"?0x48220001:0x4e220001,wcid:44,samples:3};
    if (mode!=="no-local") {
      c.research.grounds=[point,...Array.from({length:7},(_,i)=>{
        c.research.creatureLevels[70+i]=8;
        return {...point,wcid:70+i};
      })];
    }
    if(mode==="gate")m.cooldown["portal:410:approach"]=now+200000;
    if(mode==="unsafe")c.research.regional=[{...pose,level:40,wcid:99}];
    if(mode==="far")network.gates[0].objCellId=0x47220001;
    if(mode==="paid") c.research.fieldResults=[{...point,samples:1}];
    if(mode==="recent")evidence(m.prospects,"combat-yield",{wcid:44,gain:2000,pose:point,at:now-5000});
    if(mode==="surface") {
      c.research.dungeons.sites=[];
      network.towns[0].grounds=[4,7].map(x=>({...outside,objCellId:0x79220001,x,wcid:44,level:20,via:"placed"}));
    }
    const nearby=mode==="enemy"?[{...pose,kind:"creature",wcid:5}]:[];
    d.consider(pose,[],nearby);
    const event=events.find(e=>e.type==="field-transit-plan");
    assert.equal(event?.dungeon,["go","no-local"].includes(mode)?other.lb:undefined,mode);
    if(!event) continue;
    assert.equal(event.afterSupply,"West");
    assert.equal(event.viaTown,"East");
    assert.equal(event.recall,false);
    assert.equal(hs.townUntil[412],at+1800000);
    assert.equal(hs.transferAfter,at+1200000);
    assert.equal(hs.open.phase,"approach");
  }
  // Peer groups in walking range should also win over a low-level
  // dungeon, unless all the evidence is a lone distant outlier.
  for(const sparse of [false,true]) {
    const {c,d,source,m,other}=make();
    source.peak=source.mean=15;
    const point={...pose,objCellId:sparse ? 0x49220001 : 0x45220001,wcid:44};
    c.research.grounds=[point,...Array.from({length:6},(_,i)=>{
      c.research.creatureLevels[60+i]=8;
      return {...point,wcid:60+i};
    })];
    assert.equal(!!d.consider(pose,items),sparse);
    if (sparse) assert.equal(m.dungeons.open.outdoor.dungeon,other.lb);
  }
});

test("an intermediate hunt can yield to a measured break but only live HP authorizes a departure",()=>{
  for (const mode of ["ready","short","no-rule","unmeasured","too-slow","insufficient-time","no-kits",
    "no-proof","death","pressure","ongoing","tired","no-gain","still-low","below-band"]) {
    const {c,m,events}=fixture(),results=[];
    const field={active:true,canUpgrade:mode!=="ongoing",finish(reason){this.active=false;results.push(reason);}};
    const d=dungeonStudy(c,field);
    c.stats.level=m.level=28;
    c.pack=()=>({kits:1,kitUses:mode==="no-kits"?1:18,burdenPercent:130});
    c.health={pressure:mode==="pressure"?.4:.1,deficit:1,expected:144};
    Object.assign(c.stats.vitals[1],{current:mode==="short"?130:132,max:144});
    Object.assign(c.stats.vitals[3],{current:mode==="insufficient-time"?120:mode==="tired"?20:70,max:209});
    c.research.vitals={rest:{refs:["stamina"]},healthRest:mode!=="no-rule" && {refs:["health"]}};
    m.staminaStudy={standing:{n:3,rate:12},lying:{n:5,rate:34}};
    m.healthRestStudy={standing:{n:mode==="unmeasured"?0:1,rate:mode==="too-slow"?2:3},lying:{n:1,rate:7}};
    const tier=mode==="below-band"?20:30;
    c.research.dungeons.sites=[{...site,mean:tier,peak:tier,population:[{wcid:55,level:tier,n:40}]}];
    c.research.creatureLevels={53:30,55:tier};
    m.yields={53:{n:mode==="no-proof"?2:5,sum:10000}};
    if (mode==="death") m.dungeons.sites[site.lb]={entries:1,deaths:1};
    const expected=["ready","no-gain","still-low"].includes(mode);
    assert.equal(!!d.consider(pose,items),expected,mode);
    assert.deepEqual(results,expected?["upgrade"]:[],mode);
    assert.equal(d.active,false);
    if (!expected) continue;
    assert.equal(c.stats.vitals[1].current,132);
    assert.equal(events.at(-1).type,"dungeon-rest");
    assert.equal(events.at(-1).projectedHp,137);
    assert.equal(m.fatigue.target,164);
    assert.equal(m.fatigue.prepDoses,0);
    delete m.fatigue;
    m.elapsed+=90000;
    c.stats.vitals[3].current=mode==="still-low"?155:164;
    if (mode!=="no-gain") c.stats.vitals[1].current=137;
    assert.equal(!!d.consider(pose,items),mode==="ready",mode);
    assert.equal(d.active,mode==="ready",mode);
  }
});

test("a gap between dungeon tiers needs personal receipts, a safe build and room to return", () => {
  const {c,m} = fixture();
  c.stats.level = m.level = 28;
  const bag = {kits:1,kitUses:8,burdenPercent:120};
  c.pack = () => bag;
  c.health = {pressure:.1,deficit:1,expected:112};
  const higher = {...site,mean:30,peak:30,population:[{wcid:55,level:30,n:40}]};
  const easier = {...site,lb:40,mean:20,peak:20,population:[{wcid:56,level:20,n:40}]};
  c.research.dungeons.sites = [easier,higher];
  c.research.creatureLevels = {53:30,54:20,55:30,56:20};
  m.yields = {53:{n:2,sum:10000},54:{n:8,sum:30000}};
  const pick = () => dungeonChoices(c,pose,items)[0];
  assert.equal(pick(),undefined);
  m.yields[53].n = 3;
  const best = pick();
  assert.equal(best.lb,site.lb);
  assert.equal(best.demonstrated,30);
  assert.equal(best.returnFloor,79);
  assert.equal(best.reserve,124);
  higher.spacing=[{level:30,n:40,single:3,paired:6}];
  const sparse={...higher,lb:41,spacing:[{level:30,n:40,single:24,paired:8}]};
  c.research.dungeons.sites.push(sparse);
  assert.equal(pick().lb,41);
  assert.equal(pick().isolation,.7);
  c.research.dungeons.sites.pop();
  delete higher.spacing;
  for (const [o,k,v] of [[bag,"kitUses",5],[bag,"burdenPercent",150],[higher,"min",29],
      [higher,"peak",31],[higher,"alternatePeak",30],[c.health,"deficit",4],
      [c.stats.vitals[3],"current",123],[c.stats.vitals[1],"current",106],
      [c.health,"vitae",{multiplier:.99}],[c.health,"pressure",.4]]) {
    const old = o[k];
    o[k]=v;
    assert.notEqual(pick()?.lb,site.lb,k);
    o[k]=old;
  }
  m.dungeons.sites[site.lb]={deaths:1,reason:"death"};
  assert.equal(pick(),undefined);
  // Accept a fallback in band even when the upper tier is unsafe.
  easier.mean=easier.peak=easier.population[0].level=c.research.creatureLevels[56]=23;
  assert.equal(pick().lb,40);
});

test("a first higher-tier sample needs a familiar resident, isolated peers and an ample return reserve", () => {
  const {c,m,d,events}=fixture();
  c.stats.level=m.level=26;
  c.stats.vitals[3].current=160;
  const bag={kits:1,kitUses:12,burdenPercent:120};
  c.pack=()=>bag;
  c.health={pressure:.1,deficit:1,expected:112};
  const population=[{level:20,wcid:15,n:6},{level:30,wcid:16,n:17}];
  const upper={level:30,n:17,single:9,paired:2};
  const mixed={...site,n:23,peak:30,mean:630/23,population,spacing:[{level:20,n:6,single:2,paired:1},upper]};
  c.research.dungeons.sites=[mixed];
  c.research.creatureLevels={7:8,15:20,16:30};
  c.facts=new Map(population.map(p=>[p.wcid,{...p,family:"mite",difficulty:"Low",behavior:"Melee"}]));
  m.prospects={recent:Array.from({length:8},()=>({at:c.now,wcid:7})),receipts:[]};
  m.yields={15:{n:6,sum:21840}};
  const pick=()=>dungeonChoices(c,pose,items)[0];
  const result=pick();
  assert.equal(result.firstTier.level,20);
  assert.equal(result.firstTier.receipts,6);
  assert.equal(result.demonstrated,undefined);
  assert.equal(result.reserve,132);
  assert.equal(result.returnFloor,90);
  const previous={entries:1,reason:"reserve",value:.2,recallLoss:43,staminaPerKill:41,
    build:{hp:110,stamina:161}};
  m.dungeons.sites[site.lb]=previous;
  assert.ok(pick()?.firstTier);
  for(const change of [{entries:2},{deaths:1},{closeCall:true},{reason:"withdrawal"},{value:0},
    {recallLoss:51},{staminaPerKill:42},{build:{hp:113,stamina:151}},
    {encounters:{near:1,known:1}},{encounters:{known:3,near:0}}]){
    m.dungeons.sites[site.lb]={...previous,...change};
    assert.equal(pick(),undefined);
  }
  delete m.dungeons.sites[site.lb];
  for (const [obj,key,value] of [[m.yields[15],"n",5],[upper,"single",8],[upper,"n",16],
      [c.facts.get(16),"family","other"],[c.facts.get(16),"behavior","Mixed"],
      [c.facts.get(16),"difficulty","Hard"],[bag,"kitUses",9],[mixed,"min",27],
      [c.stats.vitals[3],"current",131],[c.stats.vitals[1],"current",109],
      [c.health,"vitae",{multiplier:.99}],[c.health,"expected",120],[m.prospects,"recent",[]],
      [c.bot.host,"RecallToLifestone",undefined],[m.dungeons.sites,mixed.lb,{entries:1}]]) {
    const old=obj[key]; obj[key]=value;
    assert.equal(pick(),undefined,key);
    obj[key]=old;
  }
  c.research.dungeons.sites.push({...site,lb:33,peak:23,mean:23,population:[{level:23,n:40,wcid:18}]});
  assert.deepEqual(dungeonChoices(c,pose,items).map(p=>p.lb),[33]);
  c.research.dungeons.sites.pop();
  assert.equal(d.consider(pose,items),true);
  assert.ok(m.dungeons.open.stepUp);
  assert.ok(events.some(e=>e.type==="dungeon-plan" && e.firstTier?.wcid===15));
});

test("confirmed indoor encounters use the live level and stop at the return decision",()=>{
  const run={lb:site.lb,entry:12345,phase:"inside"};
  const hit={level:25,creatureLevel:20,pose:inside,gain:3640,at:12346};
  for(const change of [{pose},{pose:lobby},{at:12344},{gain:0},{creatureLevel:undefined}])
    indoorReceipt(run,{...hit,...change});
  assert.equal(run.encounters,undefined);
  indoorReceipt(run,hit);
  indoorReceipt(run,{...hit,level:26});
  run.exit=12347;
  indoorReceipt(run,{...hit,at:12348});
  assert.deepEqual(run.encounters,{known:2,near:1});
});

test("linked quest advice informs a cautious local visit but cannot waive admission or reserves", () => {
  const { c,m } = fixture();
  const place = { ...site, peak:21, recommended:{level:10,quest:"Treasures",refs:["guide"]} };
  c.research.dungeons.sites = [place];
  const bag = { kits:1,kitUses:10,burdenPercent:120 };
  c.pack = () => bag;
  c.health = { deficit:1,pressure:.1 };
  const pick = () => dungeonChoices(c,landing,[])[0];
  assert.equal(pick().reserve,108);
  assert.equal(pick().recommendation.quest,"Treasures");
  assert.equal(dungeonChoices(c,pose,items).length,0);
  for (const [obj,k,v] of [[bag,"kitUses",4],[bag,"burdenPercent",155],[place,"peak",22],
    [place,"mean",18],[place,"min",21],[place,"recommended",undefined],[place.recommended,"level",21],
    [c.stats.vitals[3],"current",100],[c.stats.vitals[1],"current",100],[c.health,"pressure",.3]]) {
    const original = obj[k];
    obj[k] = v;
    assert.equal(pick(),undefined,k);
    obj[k] = original;
  }
  m.dungeons.sites[site.lb] = { entries:1, reason:"withdrawal" };
  assert.equal(pick(),undefined);
  place.peak = 18;
  assert.equal(pick().reserve,124);
  bag.kitUses = 1;
  assert.equal(pick(),undefined);
});

test("periodic reviews explain idle field choices and distinguish risk from distance", () => {
  const { c, d, events, m } = fixture();
  c.stats.vitals[3].current = 10;
  d.consider(pose,items);
  assert.equal(events.at(-1).type,"dungeon-review");
  assert.equal(events.at(-1).hold,"stamina");
  assert.equal(events.at(-1).afterRest.best,site.name);
  assert.equal(events.at(-1).afterRest.shortfall,56);
  assert.equal(events.at(-1).afterRest.candidates,1);
  assert.equal(events.at(-1).candidates,0);
  m.elapsed += 20000;
  d.consider(pose,items);
  assert.equal(events.length,1);
  c.stats.vitals[3].current = 152;
  m.elapsed += 120000;
  d.consider(pose,[]);
  assert.deepEqual(events.at(-1).excluded,{unavailable:1});
  c.health = { pressure:1 };
  m.elapsed += 120000;
  d.consider(pose,items);
  assert.deepEqual(events.at(-1).excluded,{peak:1});
  assert.equal(events.at(-1).candidates,0);
  assert.equal(d.active,false);
});

test("honor gate cooldowns before travelling, without carrying an expired streak into a new trip", () => {
  const { c,d,m } = fixture();
  const key = "portal:573:hub";
  for (let i=0;i<3;i++) record(m,key,"blocked",5000);
  assert.equal(dungeonChoices(c,pose,items).length,0);
  assert.equal(dungeonChoices(c,landing,items)[0].shortcut,false);
  m.cooldown["portal:92:approach"] = m.elapsed + 9000;
  assert.equal(dungeonChoices(c,landing,items).length,0);
  m.elapsed += 120001;
  d.consider(pose,items);
  d.sent(d.order(pose,items));
  d.arrival(lobby.objCellId);
  d.observe(lobby,items,[]);
  const [g] = d.options(lobby,[],[]);
  assert.equal(g.key,key);
  for (let i=1;i<=2;i++) {
    m.elapsed += 4000;
    d.outcome(g,"blocked");
    record(m,key,"blocked",4000);
    assert.equal(m.places[key].streak,i);
    assert.equal(m.places[key].failures,i+3);
    assert.ok(m.cooldown[key] < m.elapsed);
  }
  d.observe(lobby,items,[]);
  assert.equal(m.dungeons.open.phase,"return");
});

test("an unusable Hub route must persist across replans from the same room before leaving", () => {
  const { d,m,events } = fixture();
  d.consider(pose,items);
  d.sent(d.order(pose,items));
  d.arrival(lobby.objCellId);
  d.observe(lobby,items,[]);
  const [g] = d.options(lobby,[],[]);
  const check = (p,found=false) => {
    d.path(g,p,found);
    d.observe(p,items,[]);
    m.elapsed += 3500;
    return m.dungeons.open.phase;
  };
  assert.equal(check(lobby),"hub");
  assert.equal(check(lobby),"hub");
  assert.equal(check(lobby,true),"hub");
  assert.equal(check(lobby),"hub");
  const room = {...lobby,objCellId:lobby.objCellId+1};
  assert.equal(check(room),"hub");
  assert.equal(check(room),"hub");
  assert.equal(check(room),"return");
  assert.equal(events.find(e=>e.type==="dungeon-no-path").checks,3);
  assert.equal(m.dungeons.open.reason,"blocked");
});

test("repeated shared obstructions slow down retries independently of the site's indoor yield", () => {
  const { d,m } = fixture();
  for (const round of [1,2,3]) {
    d.consider(pose,items);
    d.sent(d.order(pose,items));
    d.arrival(lobby.objCellId);
    d.observe(lobby,items,[]);
    m.elapsed += 56000;
    d.observe(lobby,items,[]);
    d.observe(pose,items,[]);
    const prior = m.dungeons.sites[site.lb];
    assert.equal(prior.value,0);
    assert.equal(prior.entries,0);
    assert.equal(prior.until-m.elapsed,600000*2**(round-1));
    const extra = m.dungeons.hubAfter-m.elapsed-360000*round;
    assert.ok(extra>=0 && extra<120000);
    m.elapsed = prior.until+1;
  }
});

test("a blocked final gate can redirect without counting the whole Hub as blocked", () => {
  const { c,m,d,events } = fixture();
  d.consider(pose,items);
  d.sent(d.order(pose,items));
  c.research.dungeons.sites.push({...site,name:"Cellar",lb:0x4011,shortcut:{...site.shortcut,name:"Cellar",wcid:574}});
  d.arrival(lobby.objCellId);
  d.observe(lobby,items,[gate]);
  m.elapsed += 56000;
  d.observe(lobby,items,[gate]);
  assert.equal(m.dungeons.open.phase,"hub");
  assert.equal(m.dungeons.open.gate.wcid,574);
  assert.equal(m.dungeons.hubAfter,undefined);
  assert.equal(events.find(e=>e.type==="dungeon-result").reason,"blocked");
  assert.equal(m.dungeons.sites[site.lb].pathMisses,1);
});

test("a Hub portal just inside a freshly appraised opening can request one ordinary approach", () => {
  const {m} = fixture();
  const id = lobby.objCellId;
  const p = {...lobby,y:lobby.y+.21};
  const door = {...lobby,guid:77,mode:"wait"};
  const object = {...gate,objCellId:id+1,x:lobby.x-2.74,y:lobby.y+4.88};
  const goal = {...object,dungeon:site.lb,destination:site.lb,hub:hub.lb};
  const attempt = {door,from:id,at:m.elapsed-6000,nx:0,ny:1};
  const face = dir => ({lb:dir>0 ? id+1 : id,x:lobby.x,y:lobby.y+dir*.4,z:lobby.z,
    doorway:true,passage:{guid:door.guid}});
  const legs = [face(-1),face(1),{...object,lb:id+1}];
  const row = m.places["door:77"] = {at:m.elapsed-2500,checkUntil:m.elapsed+4000};
  const click = (o={}) => portalFromDoor(p,o.legs||legs,attempt,m,{...goal,...o.goal},
    o.live||[object],[{...door,...o.door}]);
  assert.equal(click(),object);
  assert.equal(click({goal:{guid:undefined}}),object);
  assert.equal(click({goal:{viaDoor:77}}),undefined);
  assert.equal(click({goal:{hub:undefined}}),undefined);
  assert.equal(click({goal:{guid:45}}),undefined);
  assert.equal(click({door:{locked:true}}),undefined);
  assert.equal(click({door:{mode:"blocked"}}),undefined);
  assert.equal(click({legs:[face(-1),{...face(1),passage:{guid:78}},legs[2]]}),undefined);
  assert.equal(click({live:[object,{...object,guid:2}]}),undefined);
  assert.equal(click({live:[object,{...object,guid:2,wcid:94,x:p.x-1,y:p.y+2}]}),undefined);
  assert.equal(click({live:[object,{...object,guid:2,wcid:94,x:p.x+3}]}),object);
  assert.equal(click({live:[{...object,kind:"other"}]}),undefined);
  assert.equal(click({live:[{...object,z:lobby.z+4}]}),undefined);
  m.elapsed -= 1000;
  assert.equal(click(),undefined);
  m.elapsed = row.checkUntil;
  assert.equal(click(),undefined);
});

test("a portal restriction code must belong to a current nearby gate, never ordinary chat or an old order", () => {
  const run = {phase:"hub",gate,lb:site.lb};
  const order = {...gate,dungeon:site.lb,sent:true,at:100};
  const check = (code,p=order,here=lobby) => portalRefusal(code,run,p,order,here,2000);
  assert.equal(check(0x474).reason,"quest-required");
  assert.equal(check(0x446,null).reason,"quest-expired");
  assert.equal(check(0x4ab).reason,"below-minimum");
  assert.equal(check(0x591).reason,"vitae");
  assert.equal(check(0),undefined);
  assert.equal(check(0x3c),undefined);
  assert.equal(check(0x474,{...order,at:-4000}),undefined);
  assert.equal(check(0x474,{...order,kind:"talk"}),undefined);
  assert.equal(check(0x474,{...order,wcid:985}),undefined);
  assert.equal(check(0x474,order,inside),undefined);
  assert.equal(check(0x474,order,{...lobby,x:40}),undefined);
  run.signal = inside.objCellId;
  assert.equal(check(0x474),undefined);
});

test("a refused portal can test one unique nearby quest contact, with no script or assumed admission", () => {
  const id = lobby.objCellId;
  const a = {...lobby,objCellId:id+1,x:lobby.x+6,wcid:123,name:"Warden"};
  const h = {...hub,contacts:[a],contactRefs:["hub-role"]};
  const pos = {x:worldX(id,lobby.x),y:worldY(id,lobby.y),z:lobby.z};
  const graph = new Map([[id,{pos,neighbors:[id+1]}],[id+1,{pos:{...pos,x:pos.x+6},neighbors:[id]}]]);
  const npc = {...a,kind:"other",guid:3};
  const live = [gate,npc];
  assert.equal(gateContact(h,gate,graph,live),npc);
  assert.equal(gateContact(h,gate,graph,live,new Set([edgeKey(id,id+1)])),undefined);
  assert.equal(gateContact({...h,contacts:[a,{...a,wcid:333}]},gate,graph,live),undefined);
  assert.equal(gateContact({...h,contactRefs:[]},gate,graph,live),undefined);
  assert.equal(gateContact(h,gate,graph,[{...npc,kind:"creature"}]),undefined);
  assert.equal(gateContact(h,gate,graph,[{...npc,x:a.x+2}]),undefined);
  for (const outcome of ["success","missing","no-path"]) {
    const {c,m,events} = fixture();
    c.research.dungeons.hub = h;
    c.research.evidence = [{predicate:"questGate",name:gate.name,wcid:gate.wcid,value:true}];
    const d = dungeonStudy(c);
    c.bot.host.snap = {pose:lobby};
    c.bot.host.TryGetObjectIntProperty = (_,prop)=>prop === 86 ? 10 : null;
    d.consider(pose,items);
    d.sent(d.order(pose,items));
    d.arrival(id);
    d.observe(lobby,items,live);
    assert.equal(d.options(lobby,[gate],[],graph)[0].guid,gate.guid);
    const [contact] = d.options(lobby,live,[],graph);
    assert.equal(contact.guid,npc.guid);
    assert.equal(contact.proactive,true);
    const end = route(graph,lobby,contact).at(-1);
    assert.equal(end.lb,npc.objCellId);
    assert.equal(end.arriveM,.6);
    if (outcome === "no-path") {
      for (let i=0;i<3;i++) {
        d.path(contact,lobby,false);
        m.elapsed += 2100;
      }
    } else d.outcome(contact,outcome);
    d.observe(lobby,items,live);
    assert.equal(events.find(e => e.type === "dungeon-contact").outcome,outcome);
    assert.equal(m.dungeons.open.entry,undefined);
    assert.equal(d.options(lobby,live,[],graph)[0].guid,gate.guid);
  }
  for (const mode of ["silent","quest","failed","denied","missing"]) {
    const {c,m,events} = fixture();
    c.research.dungeons.hub = h;
    const d = dungeonStudy(c);
    c.bot.host.snap = {pose:lobby};
    c.bot.host.TryGetObjectIntProperty = (_,id)=>id === 86 ? 10 : null;
    d.consider(pose,items);
    d.sent(d.order(pose,items));
    d.arrival(id);
    d.observe(lobby,items,live);
    const first = d.options(lobby,live,[],graph)[0];
    assert.equal(first.guid,gate.guid);
    m.pending = {...first,sent:true,at:c.now};
    if (mode !== "silent") {
      d.denial(mode === "denied" ? 0x591 : 0x474);
      assert.equal(m.pending.refused,true);
    }
    m.pending = null;
    d.outcome(first,"failure");
    d.observe(lobby,items,live);
    const [contact] = d.options(lobby,mode === "missing" ? [gate] : live,[],graph);
    if (mode === "missing" || mode === "denied") {
      assert.equal(contact,undefined);
    } else {
      assert.equal(contact.kind,"talk");
      assert.equal(contact.inquiry,gate.wcid);
      assert.equal(contact.guid,npc.guid);
      assert.deepEqual(contact.refs,h.contactRefs);
      d.outcome(contact,mode === "failed" ? "failure" : "success");
      assert.equal(events.at(-1).type,"dungeon-contact");
    }
    d.observe(lobby,items,live);
    assert.equal(m.dungeons.open.entry,undefined);
    if (mode === "silent" || mode === "quest") {
      const second = d.options(lobby,live,[],graph)[0];
      assert.equal(second.guid,gate.guid);
      if (mode === "quest") {
        d.arrival(inside.objCellId);
        d.observe(inside,items,[]);
        assert.equal(m.dungeons.open.phase,"inside");
        continue;
      }
      d.outcome(second,"failure");
      d.observe(lobby,items,live);
    }
    assert.equal(m.dungeons.open.phase,"return",mode);
    assert.equal(m.dungeons.portals[gate.wcid].misses,1);
    assert.equal(m.dungeons.hubAfter,undefined);
    d.observe(pose,items,[]);
    assert.equal(events.at(-1).reason,"gate");
    assert.equal(events.at(-1).entered,false);
    m.elapsed += 180000;
    assert.deepEqual(dungeonChoices(c,pose,items),[]);
    assert.equal(dungeonChoices(c,landing,items)[0].shortcut,false);
  }
});

test("a shortcut minimum belongs to that portal and can redirect a trip inside the Hub", () => {
  const { c, m, d, events } = fixture();
  d.consider(pose,items);
  d.sent(d.order(pose,items));
  const other = { ...site, name:"Cellar",lb:0x4011, shortcut:{...site.shortcut,name:"Cellar",wcid:574} };
  c.research.dungeons.sites.push(other);
  c.bot.host.TryGetObjectIntProperty = (guid,id) => guid === gate.guid && id === 86 ? 25 : null;
  d.arrival(lobby.objCellId);
  d.observe(lobby,[],[gate]);
  assert.equal(m.dungeons.open.phase,"hub");
  assert.equal(m.dungeons.open.name,"Cellar");
  assert.equal(m.dungeons.open.redirects,1);
  assert.equal(d.order(lobby,items),undefined);
  assert.equal(events.find(e => e.type === "dungeon-result").reason,"level-limit");
  const next = fixture().c;
  next.research.evidence = [{ ...gate,predicate:"admission",value:{ min:25,max:275 } }];
  assert.deepEqual(dungeonChoices(next,pose,items),[]);
  assert.equal(dungeonChoices(next,landing,items)[0].shortcut,false);
});

test("receipt and post-transfer pose must agree before admitting a nearby exterior landing", () => {
  const p = { kind:"portal", dungeon:site.lb, expected:site.lb, entrances:[entry], arrived:landing.objCellId };
  assert.equal(confirmed(p,{ pose:landing }),true);
  assert.equal(!!confirmed(p,{ pose }),false);
  assert.equal(!!confirmed({ ...p,arrived:null },{ pose:landing }),false);
  assert.equal(!!confirmed(p,{ pose:{ ...landing,x:0 } }),false);
  assert.equal(confirmed({ ...p,arrived:0x77220101 },{ pose:landing }),false);
  assert.equal(confirmed({ ...p,arrived:0x40040001 },{ pose:inside }),false);
});

test("a portal in a surface building keeps its room until an actual dungeon arrival", () => {
  const { c,m,d } = fixture();
  const stair = { ...entry, objCellId:0x78220105, building:true };
  c.research.dungeons.sites[0] = { ...site, entrances:[stair],shortcut:{...site.shortcut,section:25} };
  assert.deepEqual(dungeonChoices(c,pose,items),[]);
  c.research.dungeons.sites[0].shortcut.section = 10;
  assert.equal(d.consider(pose,items),true);
  d.sent(d.order(pose,items));
  d.arrival(lobby.objCellId);
  d.observe(lobby,items,[gate]);
  const hallway = { ...stair, objCellId:0x78220109 };
  const p = { kind:"portal", dungeon:site.lb, expected:site.lb, entrances:[stair], arrived:hallway.objCellId };
  assert.equal(confirmed(p,{ pose:hallway }),true);
  assert.equal(confirmed({ ...p,entrances:[entry] },{ pose:hallway }),false);
  assert.equal(confirmed({ ...p,arrived:0x77220101 },{ pose:{...landing,objCellId:0x77220101} }),false);
  d.arrival(landing.objCellId);
  d.observe(landing,items,[]);
  const [door] = d.options(landing,[],[]);
  assert.equal(door.enter,true);
  assert.equal(door.objCellId,stair.objCellId);
  d.observe(hallway,items,[]);
  assert.equal(m.dungeons.open.phase,"approach");
  assert.equal(m.dungeons.open.entry,undefined);
  d.arrival(inside.objCellId);
  d.observe(inside,items,[]);
  assert.equal(m.dungeons.open.phase,"inside");
});

test("a Hub arrival outside a unique estate can start a longer walk without claiming a dungeon entry", () => {
  const stair={objCellId:0xc1740105,x:90.7,y:129,z:13.66,building:true};
  const drop={objCellId:0xc274001c,x:94.54,y:81.43,z:24.01};
  const ok=(pose,entrances=[stair])=>confirmed({kind:"portal",dungeon:site.lb,expected:site.lb,
    entrances,arrived:drop.objCellId},{pose});
  assert.equal(ok(drop),true);
  assert.equal(ok({...drop,x:130}),false);
  assert.equal(ok({...drop,objCellId:0xc174001d}),false);
  assert.equal(ok({...drop,objCellId:0xc2740102}),false);
  assert.equal(ok(drop,[{...stair,building:false}]),false);
  assert.equal(ok(drop,[stair,{...stair,x:110}]),false);
});

test("a new hall can descend through a paired open shaft only toward a verified landing", () => {
  const a = lobby.objCellId, b = a+10;
  const at = { x:worldX(a,lobby.x),y:worldY(a,lobby.y),z:lobby.z };
  const opening = (other,z) => ({ other, at, height:0, bottom:lobby.z, normal:{x:0,y:0,z} });
  const top = { neighbors:[b],pos:at,doors:[opening(b,-1)] };
  const bottom = { neighbors:[a],pos:{ ...at,z:2 },floorZMin:2,floorZMax:2,doors:[opening(a,1)] };
  const graph = new Map([[a,top],[b,bottom]]);
  const dest = { ...lobby, objCellId:b, z:2, kind:"portal", hub:hub.lb, destination:site.lb, dungeon:site.lb };
  assert.equal(route(graph,lobby,dest).at(-1).lb,b);
  assert.equal(route(graph,lobby,dest,new Set([edgeKey(a,b)])),null);
  assert.equal(route(graph,lobby,{ ...dest,hub:undefined }),null);
  assert.equal(route(graph,dest,{ ...dest,...lobby }),null);
  top.floorZMin = lobby.z;
  assert.equal(route(graph,lobby,dest),null);
  delete top.floorZMin;
  bottom.pos.x += 1;
  assert.equal(route(graph,lobby,dest),null);
  bottom.pos.x -= 1;
  bottom.doors = [];
  assert.equal(route(graph,lobby,dest),null);
});

test("a character pinned in a locked half-metre frame can back out without routing through the lock", () => {
  const id = inside.objCellId, x = worldX(id,inside.x), y = worldY(id,inside.y);
  const door = { ...inside, wx:x,wy:y, guid:44,mode:"blocked" };
  const face = dir => ({ other:id+dir, at:{x,y:y+dir*.25,z:9.5}, normal:{x:0,y:dir,z:0},
    bottom:8, height:3 });
  const room = dir => ({ neighbors:[id], pos:{x,y:y+dir*3,z:8} });
  const graph = new Map([[id,{ neighbors:[id+1,id-1],doors:[face(1),face(-1)] }],
    [id+1,room(1)],[id-1,room(-1)]]);
  const edge = edgeKey(id,id-1);
  const tryBack = (ny,p=door) => frameExit(graph,inside,p,edge,{ nx:0,ny });
  assert.deepEqual(doorGraph(graph,[door]).get(id).neighbors,[]);
  const step = tryBack(-1);
  assert.equal(step.lb,id+1);
  assert.ok(step.y > inside.y + 1 && step.y < inside.y + 2);
  assert.deepEqual(doorGraph(graph,[door]).get(id-1).neighbors,[]);
  assert.equal(tryBack(1),undefined);
  assert.equal(tryBack(-1,{ ...door,mode:"open" }),undefined);
  assert.equal(frameExit(graph,inside,door,"wrong",{ nx:0,ny:-1 }),undefined);
  graph.get(id+1).pos.z = 5;
  assert.equal(tryBack(-1),undefined);
  const reverse = {...face(-1),other:id,at:{x,y:y+.25,z:9.5}};
  const away = {...face(1),other:id+2,at:{x,y:y+.75,z:9.5}};
  graph.set(id+1,{neighbors:[id,id+2],doors:[reverse,away],pos:{x,y:y+.5,z:8}});
  graph.set(id+2,{neighbors:[id+1],pos:{x,y:y+4,z:8}});
  assert.equal(tryBack(-1).lb,id+2);
  assert.equal(tryBack(-1).y,inside.y+2.25);
  assert.equal(frameExit(graph,inside,door,edge,{nx:0,ny:-1},[door,{...door,guid:45}]),undefined);
  reverse.at.x += .2;
  assert.equal(tryBack(-1),undefined);
  reverse.at.x -= .2;
  away.at.x += .6;
  assert.equal(tryBack(-1),undefined);
  away.at.x -= .6;
  graph.get(id+2).pos.z = 5;
  assert.equal(tryBack(-1),undefined);
});

test("a solid threshold stays on the walk until contact or a sustained near stop", () => {
  const { m } = fixture();
  const [door] = senseDoors({ TryGetObjectState: () => 65560 },
    [{ ...lobby, kind:"door", guid:55 }],m);
  const walk = (gap,at,last) => approachDoor({ ...lobby, x:lobby.x-gap },door,at,last);
  const far = walk(3.05,0);
  assert.equal(far.ready,false);
  assert.equal(walk(3.05,3000,far).ready,false);
  const advance = walk(1.19,1500,far);
  assert.equal(advance.ready,false);
  assert.equal(walk(.19,1750,advance).ready,true);
  assert.equal(walk(1.19,2900,advance).ready,true);
  assert.equal(walk(.78,2900,advance).ready,false);
  assert.equal(approachDoor(lobby,{ ...door,mode:"open" },3000,advance),undefined);
});

test("a measured stall beside a placed statue can approach the same door from the side", () => {
  const lb = pose.objCellId, p = {...pose,x:67.85,y:134.13};
  const f = {...p,x:68.11,y:131.61,guid:27,wcid:111,kind:"other",name:"Forge"};
  const row = {...f,guid:undefined,kind:"npc",via:"placed",family:"statue"};
  const session = {getRenderSet(){},terrainHeightAt:()=>pose.z};
  const path = [{lb,x:68,y:132,z:pose.z,arriveM:1.2},
    {lb,x:70.59,y:131.54,z:pose.z,arriveM:1},
    {lb:lb+256,x:72.69,y:131.54,z:pose.z,doorway:true}];
  const preview = () => ({blocked:false});
  const test = (a=[row],b=[f],s=session,probe=preview) => fixtureBypass(s,p,path,a,b,probe);
  const result = test();
  assert.equal(result.skip,1);
  assert.equal(result.arc.length,4);
  assert.equal(result.wcid,f.wcid);
  for (const step of result.arc) assert.ok(Math.hypot(step.x-f.x,step.y-f.y) > result.radius+.5);
  const end = result.arc.at(-1);
  assert.ok(Math.hypot(end.x-path[1].x,end.y-path[1].y) < 1);
  assert.equal(test([]),undefined);
  assert.equal(test([row],[]),undefined);
  assert.equal(test([{...row,name:"Another"}]),undefined);
  assert.equal(test([{...row,family:"human"}]),undefined);
  assert.equal(test([row],[f,{...f,guid:28}]),undefined);
  assert.equal(test([row],[{...f,z:f.z+3}]),undefined);
  assert.equal(test([row],[f],{...session,terrainHeightAt:()=>NaN}),undefined);
  assert.equal(test([row],[f],session,()=>({blocked:true})),undefined);
  path[0].stitch = true;
  assert.equal(test(),undefined);
  delete path[0].stitch;
  path[0].y = 140;
  assert.equal(test(),undefined);
});

test("after a corner waypoint advances, a unique two-face match still identifies the closed door", () => {
  const {m} = fixture();
  const id = inside.objCellId, x = worldX(id,inside.x), y = worldY(id,inside.y);
  const face = dir => ({ other:id+dir, at:{x,y:y+dir*.25,z:9.5}, normal:{x:0,y:dir,z:0},
    bottom:8, height:3 });
  const graph = new Map([[id,{ neighbors:[id+1,id-1],doors:[face(1),face(-1)] }]]);
  const [door] = senseDoors({ TryGetObjectState:()=>65560 },[{...inside,kind:"door",guid:44}],m);
  const turn = {lb:id+1,x:inside.x+4.1,y:inside.y+4.75,z:8,doorway:true};
  for (const [dx,dy] of [[.814,-.244],[-.59,-.127]]) {
    const p = {...inside,x:inside.x+dx,y:inside.y+dy};
    const check = (doors=[door],leg=turn) => frameDoor(graph,p,[leg],doors);
    const found = check();
    assert.equal(found.door,door);
    assert.deepEqual([found.nx,found.ny],[0,1]);
    const first = approachDoor(p,found.door,0);
    assert.equal(first.ready,false);
    assert.equal(approachDoor(p,found.door,1300,first).ready,true);
    assert.equal(check([{...door,mode:"open"}]),undefined);
    assert.equal(check([{...door,mode:"blocked"}]).door.mode,"blocked");
    assert.equal(check([door,{...door,guid:45}]),undefined);
    assert.equal(check([door],{...turn,lb:id+2}),undefined);
    assert.equal(check([door],{...turn,y:inside.y}),undefined);
    assert.equal(check([door],{...turn,lb:id-1,y:inside.y-3}),undefined);
  }
  const beyondPivot = {...inside,x:inside.x-.176,y:inside.y+.118};
  assert.equal(frameDoor(graph,beyondPivot,[turn],[door]).door,door);
  assert.equal(frameDoor(graph,{...beyondPivot,y:inside.y+.242},[turn],[door]),undefined);
  const from = id+3;
  const entry = { ...face(1),other:id,at:{ ...face(-1).at } };
  graph.get(id).neighbors[1] = graph.get(id).doors[1].other = from;
  graph.set(from,{neighbors:[id],doors:[entry]});
  const p = {...inside,x:inside.x+.828,y:inside.y-.254,objCellId:from};
  const match = frameDoor(graph,p,[turn],[door]);
  assert.equal(match.door,door);
  assert.equal(match.through,id);
  assert.deepEqual([match.nx,match.ny],[0,1]);
  entry.at.x += .2;
  assert.equal(frameDoor(graph,p,[turn],[door]),undefined);
  entry.at.x -= .2;
  graph.get(from).doors.push(entry);
  assert.equal(frameDoor(graph,p,[turn],[door]),undefined);
  graph.get(id).doors[1].at.y -= 4;
  assert.equal(frameDoor(graph,inside,[turn],[door]),undefined);
});

test("an open appraisal lets the walk probe the leaf once without toggling or faking a crossing", () => {
  const { c, m, events } = fixture();
  const live = [{ ...lobby, kind:"door", guid:55 }];
  let uses=0, queries=0, physics=65560;
  const host = Object.assign(c.bot.host, { snap:{}, UseObject() { uses++; return true; },
    tryClaimItemAction:()=>true, releaseItemAction(){}, TryGetObjectState:()=>physics,
    TryGetObjectDescFlags:()=>0x1000, RequestId:()=>queries++,
    TryGetObjectAppraisal:guid=>({ guid,identifySuccess:true,properties:{bools:{Open:true}} }) });
  const mode = () => senseDoors(host,live,m)[0].mode;
  const tx = transactions(c);
  const order = { kind:"door",guid:55,key:"door:55" };
  tx.issue(order);
  assert.equal(examineDoor(host,m.pending,55),undefined);
  m.elapsed += 1500;
  tx.reconcile(lobby,[]);
  assert.equal(examineDoor(host,m.pending,56),undefined);
  m.pending.appraisedOpen = examineDoor(host,m.pending,55).open;
  m.elapsed += 1600;
  tx.reconcile(lobby,[]);
  assert.equal(mode(),"wait");
  assert.equal(events.at(-1).type,"door-check");
  assert.equal(tx.issue(order),false);
  assert.equal(queries,1);
  assert.equal(uses,1);
  m.elapsed += 7000;
  assert.equal(mode(),"blocked");
  physics |= 4;
  assert.equal(mode(),"open");
});

test("a fresh appraisal tests the same threshold without backtracking to the street", () => {
  const { m } = fixture();
  const o = { objCellId:0xa9b40036, x:148.109, y:131.328, z:66 };
  const live = [{ ...o, x:148.525, y:131.611, z:66.08, kind:"door", guid:54 }];
  const host = { TryGetObjectState:()=>65544, TryGetObjectBoolProperty:(_,k)=>k===2 };
  m.places["door:54"] = { at:m.elapsed, streak:1,checkUntil:m.elapsed+6500,avoidUntil:m.elapsed+120000 };
  const [door] = senseDoors(host,live,m);
  assert.equal(door.mode,"wait");
  assert.ok(door.cost < 12);
  const passage = { mode:door.mode, guid:54 };
  const leg = (x,y) => ({lb:0xa9b40118,x,y,z:66,doorway:true,passage});
  const legs = [{lb:o.objCellId,x:146.78,y:129.86,z:66},
    leg(148.26,131.35),leg(148.72,131.81),leg(148.72,131.81),leg(149.18,132.27)];
  const attempt = { from:o.objCellId,door,nx:.75155,ny:.65968,at:m.elapsed-3100 };
  assert.equal(atThreshold(o,legs,attempt,m),true);
  assert.equal(atThreshold({ ...o,y:o.y-1.5 },legs,attempt,m),false);
  assert.equal(atThreshold({ ...o,z:o.z+1 },legs,attempt,m),false);
  assert.equal(atThreshold(o,legs,{...attempt,nx:-.75,ny:-.66},m),false);
  assert.equal(atThreshold(o,[legs[0],{...legs[1],passage:{guid:75}},legs[2]],attempt,m),false);
  assert.equal(atThreshold(o,legs,undefined,m),false);
  const vendor = { kind:"vendor",guid:59,wcid:716,name:"Monyra the Jeweler",objCellId:0xa9b40117,
    x:157.19,y:135.3,z:66.12 };
  const goal = { ...vendor,kind:"shop",triedEntrance:legs[0] };
  const entry = [...legs.slice(1,-1), { ...legs.at(-1), lb:vendor.objCellId },
    { lb:vendor.objCellId, x:vendor.x,y:vendor.y,z:vendor.z }];
  const click = (args={}) => vendorFromDoor(o,args.legs || entry,attempt,m,args.goal || goal,
    [args.vendor || vendor],[args.door || door]);
  assert.equal(click(),undefined);
  m.elapsed += 2500;
  assert.equal(click(),vendor);
  assert.equal(click({door:{ ...door, locked:true }}),undefined);
  assert.equal(click({goal:{ ...goal,viaDoor:54 }}),undefined);
  assert.equal(click({vendor:{ ...vendor,name:"Another vendor" }}),undefined);
  assert.equal(click({legs:entry.map((l,i)=>i===2 ? {...l,passage:{ guid:77 }} : l)}),undefined);
  assert.equal(click({legs:entry.map((l,i)=>i===2 ? {...l,y:l.y-1.4} : l)}),undefined);
  assert.equal(click({goal:{...goal,y:130},vendor:{...vendor,y:130}}),undefined);
  assert.equal(click({goal:{...goal,z:67},vendor:{...vendor,z:67}}),undefined);
  m.elapsed += 6501;
  assert.equal(click(),undefined);
  assert.equal(atThreshold(o,legs,attempt,m),false);
  passage.mode = "open";
  assert.equal(atThreshold(o,legs,attempt,m),true);
});

test("measured entry preserves a short way out while a stale physics bit stays unconfirmed", () => {
  const { m } = fixture();
  let locked = false;
  const h = { TryGetObjectState:() => 65544, TryGetObjectBoolProperty:(_,k) => k === 3 && locked };
  const live = [{ ...pose, kind:"door", guid:44 }];
  const sense = () => senseDoors(h,live,m)[0];
  m.places["door:44"] = { at:m.elapsed, streak:1, outcome:"unconfirmed", checkUntil:m.elapsed+6500,
    avoidUntil:m.elapsed+120000 };
  m.cooldown["door:44"] = m.elapsed + 120000;
  const attempt = { from:pose.objCellId, at:m.elapsed-3000, nx:0,ny:1, door:sense() };
  const p = { ...pose, y:pose.y+1.5 };
  m.elapsed += 7200;
  assert.equal(sense().mode,"blocked");
  assert.equal(rememberPassage(m,attempt,p),false);
  assert.equal(rememberPassage(m,attempt,{ ...p,objCellId:0x44220102 }),true);
  assert.equal(sense().mode,"wait");
  assert.equal(sense().cost,2);
  assert.equal(confirmed({ kind:"door",guid:44 },{ host:h }),false);
  locked = true;
  assert.equal(sense().mode,"blocked");
  locked = false;
  m.elapsed += 16000;
  assert.equal(sense().mode,"use");
});

test("an alternating shop exit loop is counted per visit, with recall and quest holds preserved", () => {
  const { m } = fixture();
  const room = { ...pose,objCellId:0x44220102 };
  m.streetPose = { ...pose,at:m.elapsed-95000 };
  m.blockedExit = { ...pose,at:m.elapsed-1000,attempts:3 };
  m.progress = m.elapsed-5000;
  assert.equal(stranded(null,room,m),true);
  for (const patch of [{ assignment:{} },{ pending:{} },{ recallAfter:m.elapsed+10000 },
    { streetPose:{ ...pose,at:m.elapsed-2000 } },{ metrics:{ lastXpMs:m.elapsed-5000 } }])
    assert.equal(stranded(null,room,{ ...m, ...patch }),false);
});

test("a fatal interruption of a field rescue cannot trap the next visit inside a shop",()=>{
  const {m}=fixture();
  const room={...pose,objCellId:0x44220102};
  Object.assign(m,{elapsed:1340000,recallAfter:1900000,rescueAfter:1900000,danger:{until:1139000},
    returnPoint:{...pose,objCellId:0x44230002,at:1024000},streetPose:{...pose,at:1080000},
    blockedExit:{...pose,at:1335000,attempts:8},metrics:{lastXpMs:990000}});
  const check=(patch={},live=[],clear=true)=>stranded(null,room,{...m,...patch},[],live,clear);
  assert.equal(check(),true);
  assert.equal(check({},[],false),false);
  assert.equal(check({},[{kind:"creature"}]),false);
  assert.equal(check({},[{...room,kind:"creature",x:room.x+80}]),false);
  assert.equal(check({},[{...pose,kind:"creature",x:pose.x+15}]),false);
  assert.equal(check({},[{...pose,kind:"creature",x:pose.x+80}]),true);
  for (const patch of [{danger:{}},{recallAfter:2200000,rescueAfter:2200000},
      {returnPoint:{...pose,at:1024000}},{pending:{}},{assignment:{}},{dungeons:{open:{}}},
      {cooldown:{recall:m.elapsed+10}},{blockedExit:{...m.blockedExit,attempts:2}},
      {streetPose:{...pose,at:1260000}},{metrics:{lastXpMs:1330000}}])
    assert.equal(check(patch),false);
});

test("one failed shop departure can exhaust both appraised exits during the same paid visit",()=>{
  const room={...pose,objCellId:0x44220102}, other=0x4422ffff;
  for (const mode of ["checked","alternate","busy","locked","open","another","older","crossing",
    "quest","recent","duplicate","untested","unpaid","unknown","far","missed","active"]) {
    const {m}=fixture();
    const now=m.elapsed;
    m.streetPose={...pose,at:now-104000};
    m.returnPoint={...pose,x:pose.x+80,at:now-145000};
    m.blockedExit={...pose,at:now-10000,attempts:1};
    m.progress=now-86000;
    m.markets={["shop:715:"+room.objCellId]:{bought:now-99000,kitPaid:14}};
    const pos={x:worldX(room.objCellId,room.x),y:worldY(room.objCellId,room.y),z:room.z};
    const door=x=>({other,normal:{x:0,y:-1,z:0},bottom:room.z,height:2.5,
      at:{x:pos.x+x,y:pos.y-3,z:room.z+1.25}});
    const exits=[door(-3),door(3)];
    const graph=new Map([[room.objCellId,{pos,neighbors:[],doors:exits,exits:[other]}]]);
    const doors=exits.map(({at},i)=>({guid:i+1,wx:at.x,wy:at.y,z:room.z,mode:"blocked"}));
    for (const d of doors) m.places["door:"+d.guid]={outcome:"unconfirmed",at:now-20000,
      checkUntil:now-13500,avoidUntil:now+100000};
    if (mode==="alternate") exits.push(door(0));
    if (mode==="busy") m.pending={};
    if (mode==="locked") doors[0].locked=true;
    if (mode==="open") doors[0].mode="open";
    if (mode==="another") m.markets={"shop:715:1234":{bought:now-99000,kitPaid:14}};
    if (mode==="older") m.places["door:1"].at=now-106000;
    if (mode==="crossing") m.blockedExit.at=now-16000;
    if (mode==="quest") m.assignment={};
    if (mode==="recent") m.metrics.lastXpMs=now-30000;
    if (mode==="duplicate") doors[1].guid=1;
    if (mode==="untested") delete m.places["door:1"].checkUntil;
    if (mode==="unpaid") m.markets={};
    if (mode==="unknown") delete m.returnPoint;
    if (mode==="far") m.streetPose.x+=80;
    if (mode==="missed") doors[0].wx+=20;
    if (mode==="active") m.dungeons.open={};
    assert.equal(stranded(graph,room,m,doors),mode==="checked",mode);
  }
});

test("a late door in a half-metre frame uses the directed map edge, not a sideways correction", () => {
  const a = 0x02840213, b = a + 1;
  const door = { guid:71, wx:404, wy:25339, z:0, mode:"use", cost:12 };
  const face = { other:b, at:{x:404,y:25339}, normal:{x:0,y:-1,z:0}, bottom:0, height:3 };
  const raw = new Map([[a, { doors:[face], neighbors:[b] }],
    [b, { doors:[{ ...face, other:a, normal:{x:0,y:1,z:0} }], neighbors:[a] }]]);
  const graph = doorGraph(raw,[door]);
  const match = { door,nx:1,ny:0 };
  // Door first observed after planning. No passage tags on the walk.
  const bearing = passageBearing(match,[],graph,a,b);
  assert.deepEqual(bearing,{nx:0,ny:-1});
  assert.equal(crossedDoor({...match,...bearing},{objCellId:b,x:20,y:-7,z:0}),true);
  assert.deepEqual(passageBearing(match,[],graph,b,a),{nx:0,ny:1});
  for (const view of [undefined,raw,doorGraph(raw,[{...door,guid:99}])])
    assert.deepEqual(passageBearing(match,[],view,a,b),{nx:1,ny:0});
  assert.deepEqual(passageBearing(match,[],graph,a,b+1),{nx:1,ny:0});
});

test("a backward correction inside a thin room preserves the threshold direction", () => {
  const { m } = fixture();
  const [door] = senseDoors({ TryGetObjectState:()=>65560 },[{...lobby,kind:"door",guid:71}],m);
  const legs = [-.65,0,0,.65].map(offset=>({lb:lobby.objCellId,x:lobby.x,y:lobby.y+offset,passage:{guid:71}}));
  const match = { door,nx:0,ny:-1 };
  const bearing = passageBearing(match,legs);
  assert.deepEqual(bearing,{ nx:0,ny:1 });
  assert.equal(crossedDoor({...match,...bearing},{...lobby,y:lobby.y+4}),true);
  assert.equal(crossedDoor({...match,...bearing},{...lobby,y:lobby.y+4,z:13}),false);
  assert.equal(retryStep(door,bearing,[{...lobby,y:lobby.y+3}]),undefined);
  assert.equal(retryStep(door,bearing,[{...lobby,y:lobby.y-3,z:12}]),undefined);
  const prev = {...lobby,y:lobby.y-3};
  assert.equal(retryStep(door,bearing,[prev,lobby]).y,prev.y);
  assert.deepEqual(passageBearing(match,legs.reverse()),{nx:0,ny:-1});
});

test("a missed Hub gate gets a new approach only on the same clear floor", () => {
  const id = 0x8a0201f4;
  const p = { objCellId:id,x:107.86,y:-40.96,z:.005 };
  const gate = { ...p,x:107.26,y:-39.87,z:-.05,kind:"portal",guid:12 };
  const live = [gate, {...gate,x:112.84,guid:13}, {...gate,x:110,y:-37.55,guid:14}];
  const room = { pos:{x:worldX(id,110),y:worldY(id,-40),z:0},floorZMax:0,floorZMin:0 };
  const graph = new Map([[id,room]]);
  const step = portalApproach(graph,p,gate,live);
  assert.equal(step.x,110);
  assert.equal(step.y,-40);
  assert.equal(portalApproach(graph,p,gate,[...live,{...gate,guid:15,x:109}]),undefined);
  assert.equal(portalApproach(graph,p,{...gate,objCellId:id+1},live),undefined);
  assert.equal(portalApproach(graph,{...p,x:109.8},gate,live),undefined);
  room.floorZMin=-3;
  assert.equal(portalApproach(graph,p,gate,live),undefined);
});

test("a stalled climb steps back on the ramp and checks the actual floor height", () => {
  const id=0x5749010d;
  const p={objCellId:id,x:47.98,y:-127.2,z:4.76};
  const leg={lb:id,x:50,y:-125.4,z:6};
  const doors=[-1,1].map(sign=>({other:id+sign,normal:{x:0,y:sign,z:0},height:5,
    at:{x:worldX(id,50),y:worldY(id,-130+5*sign)},bottom:sign>0 ? 6 : 0}));
  const g=new Map([[id,{floorZMin:0,floorZMax:6,neighbors:[id-1,id+1],doors}]]);
  const step=rampDetour(g,p,leg);
  assert.equal(step.x,50);
  assert.equal(step.y,-129);
  assert.ok(Math.abs(step.z-3.6)<.01);
  assert.equal(rampDetour(g,{...p,z:7},leg),undefined);
  assert.equal(rampDetour(g,p,{...leg,y:p.y}),undefined);
  assert.equal(rampDetour(undefined,p,leg),undefined);
  doors[0].passage={cost:12};
  assert.equal(rampDetour(g,p,leg),undefined);
});

test("a recent injury tightens peer room choices before the next pull, preserving a safe exit",()=>{
  const a=inside.objCellId,b=a+1,f=a+2;
  const pos={x:worldX(a,inside.x),y:worldY(a,inside.y),z:inside.z};
  const graph=new Map([[a,{pos,neighbors:[b,f]}],
    [b,{pos:{...pos,x:pos.x+11},neighbors:[a]}],[f,{pos:{...pos,x:pos.x-11},neighbors:[a]}]]);
  const group=[1,2,3,4].map(guid=>({...inside,x:inside.x+11,objCellId:b,kind:"creature",wcid:5,guid}));
  const hunt={...group[0],kind:"hunt",key:"hunt",score:100,distance:11};
  const away={...inside,x:inside.x-11,objCellId:f,kind:"scout",key:"away",score:10,distance:11};
  const {c,d}=fixture();
  c.pack=()=>({kits:10,kitUses:192});
  d.consider(pose,items);
  d.sent(d.order(pose,items));
  d.arrival(a);
  d.observe(inside,items,[],graph);
  c.stats.vitals[1]={current:104,max:121};
  const keys=()=>d.options(inside,group,[hunt,away],graph).map(g=>g.key);
  c.health={pressure:.2};
  assert.deepEqual(keys(),["hunt","away"]);
  c.health.pressure=.32;
  assert.deepEqual(keys(),["away"]);
  c.stats.vitals[1].current=110;
  assert.deepEqual(keys(),["hunt","away"]);
});

test("a live crowd can force a return during a lock but not through a closed door", () => {
  const {c,m,d,events}=fixture();
  const a=inside.objCellId,b=a+1;
  const pos={x:worldX(a,inside.x),y:worldY(a,inside.y),z:inside.z};
  const door={other:b,passage:{cost:3},normal:{x:1,y:0,z:0}};
  const graph=new Map([[a,{pos,neighbors:[b],doors:[door]}],[b,{pos,neighbors:[a]}]]);
  const group=[1,2,3,4].map(guid=>({...inside,objCellId:b,kind:"creature",wcid:5,guid}));
  group.push({...group[0]},{...group[1],guid:6,z:14});
  d.consider(pose,items);
  d.sent(d.order(pose,items));
  d.arrival(a);
  d.observe(inside,items,group,graph);
  c.bot.combat.locked=5;
  m.elapsed+=2000;
  d.observe(inside,items,group,graph);
  assert.equal(m.dungeons.open.maxCrowd,0);
  door.passage.cost=0;
  m.elapsed+=1000;
  d.observe(inside,items,group,graph);
  assert.equal(m.dungeons.open.maxCrowd,4);
  assert.equal(m.dungeons.open.phase,"inside");
  m.elapsed+=1000;
  d.observe(inside,items,group,graph);
  assert.equal(m.dungeons.open.reason,"crowded");
  assert.equal(m.dungeons.open.maxPresent,4);
  assert.equal(m.dungeons.open.crowdSource,"present");
  assert.equal(events.find(e=>e.type==="dungeon-group").combat,true);
});

test("a stocked trophy hunter may finish the current four-way lock once without walking into four",()=>{
  for (const mode of ["finish","switch","injured","stamina","bare","kits","vitae","leveled",
    "elixirs","buffs","ranged","distant","fifth","today","close","trial","no-proof","other-hunt"]) {
    const {c,m,d,events}=fixture();
    const cell=inside.objCellId;
    const pos={x:worldX(cell,inside.x),y:worldY(cell,inside.y),z:inside.z};
    const graph=new Map([[cell,{pos,neighbors:[]}]]);
    const group=[1,2,3,4].map(guid=>({...inside,kind:"creature",wcid:5,guid}));
    d.consider(pose,items);
    d.sent(d.order(pose,items));
    d.arrival(cell);
    d.observe(inside,items,[],graph);
    const run=m.dungeons.open;
    Object.assign(run,{stepUp:true,trophy:10844,returnFloor:101});
    c.stats.skills={6:{current:205},44:{current:225}};
    c.stats.vitals[1]={current:142,max:142};
    c.stats.vitals[3]={current:177,max:201};
    c.facts=new Map([[5,{level:15,behavior:"Melee"}]]);
    m.armor={bare:0};
    m.meleeBuild=true;
    const prior=m.dungeons.sites[run.lb]={recallLoss:25,entries:1};
    const pack={kits:12,kitUses:200,burdenPercent:88},stock={active:4,elixirs:11};
    c.pack=()=>pack;
    c.routeStock=()=>stock;
    c.bot.combat.locked=1;
    const scan=(dt=1000)=>{ m.elapsed+=dt;d.observe(inside,items,group,graph); };
    scan();
    if (mode==="injured") c.stats.vitals[1].current=120;
    if (mode==="stamina") c.stats.vitals[3].current=115;
    if (mode==="bare") m.armor.bare=1;
    if (mode==="kits") pack.kitUses=19;
    if (mode==="vitae") c.health={vitae:{multiplier:.98}};
    if (mode==="leveled") c.facts.get(5).level=24;
    if (mode==="elixirs") stock.elixirs=2;
    if (mode==="buffs") stock.active=3;
    if (mode==="ranged") c.facts.get(5).behavior="Missile";
    if (mode==="distant") group[0].x+=6;
    if (mode==="fifth") group.push({...group[1],guid:5});
    if (mode==="today") prior.deaths=1;
    if (mode==="close") prior.closeCall=true;
    if (mode==="trial") run.trial={hold:true,hand:{item:99,wcid:42}};
    if (mode==="no-proof") delete prior.recallLoss;
    if (mode==="other-hunt") delete run.trophy;
    scan();
    if (mode==="finish" || mode==="switch") {
      assert.equal(run.phase,"inside",mode);
      if (mode==="switch") c.bot.combat.locked=2;
      else {scan(7000);assert.equal(run.phase,"inside");}
      scan();
      assert.equal(events.filter(e=>e.type==="trophy-fight").length,1);
    }
    assert.equal(run.phase,"return",mode);
    if (mode!=="trial") assert.equal(run.reason,"crowded",mode);
  }
});

test("a crowded return can release the current melee owner, then overlap the stillness and kit waits",()=>{
  for (const mode of ["ready","near-kill","other","high","portal","pending","item","supplies","low","stale","thin"]) {
    const {c,m,events}=fixture();
    const run=m.dungeons.open={phase:"return",lb:site.lb,name:site.name,start:m.elapsed-32000,
      at:m.elapsed-1000,entry:m.elapsed-5000,exit:m.elapsed-1000,xp:m.lastXp,
      reason:mode==="other"?"reserve":"crowded",maxCrowd:mode==="thin"?3:6,cells:{}};
    const live=[{...inside,kind:mode==="portal"?"portal":"creature",guid:mode==="stale"?44:43,
      wcid:235,z:mode==="high"?inside.z+5:inside.z}];
    c.bot.kernel={action:"Combat"};
    c.bot.combat.locked=43;
    if (mode==="item") c.bot.host.itemActionToken={};
    if (mode==="supplies") c.supplyAfter=c.now+500;
    if (mode==="pending") m.pending={};
    if (mode==="low") c.killPending=true;
    c.bot.combat.yieldForRetreat=id=>{
      assert.equal(id,43);
      if (mode==="near-kill") return false;
      c.bot.combat.locked=0;
      return true;
    };
    const d=dungeonStudy(c);
    d.observe(inside,items,live);
    assert.equal(!!run.released,mode==="ready",mode);
    assert.equal(d.returnReady(inside),false);
    if (!run.released) continue;
    assert.equal(events.at(-1).state,"Combat");
    c.bot.kernel.action="Supplies";
    c.supplyAfter=c.now+1900;
    for (let i=0;i<5;i++) {
      m.elapsed+=350;
      d.observe(inside,items,live);
      assert.equal(d.order(inside,items),undefined);
      assert.equal(d.returnReady(inside),false);
    }
    m.elapsed+=200;
    c.bot.kernel.action="Progression";
    d.observe(inside,items,live);
    assert.equal(d.returnReady(inside),true);
    assert.equal(d.order(inside,items).returnTrip,site.lb);
    const step={...inside,x:inside.x+.31};
    assert.equal(d.returnReady(step),false);
    d.observe(step,items,live);
    m.elapsed+=1500;
    d.observe(step,items,live);
    assert.equal(d.returnReady(step),false);
    m.elapsed+=750;
    d.observe(step,items,live);
    assert.equal(d.returnReady(step),false);
    m.elapsed+=750;
    d.observe(step,items,live);
    assert.equal(d.returnReady(step),true);
    assert.equal(dungeonStudy(c).returnReady(step),false);
  }
});

test("a step up ends between groups after three peer receipts and a live crowd warning",()=>{
  for(const variant of ["bank","ordinary","quiet","weak","locked","no-gain"]){
    const {c,m,d}=fixture();
    d.consider(pose,items);
    d.sent(d.order(pose,items));
    d.arrival(inside.objCellId);
    d.observe(inside,items,[]);
    const run=m.dungeons.open;
    run.stepUp=variant!=="ordinary";
    run.maxCrowd=variant==="quiet" ? 3 : 4;
    run.encounters={near:variant==="weak" ? 2 : 3,known:4};
    m.metrics.kills+=4;
    if(variant!=="no-gain") m.lastXp+=12000;
    if(variant==="locked") c.bot.combat.locked=2;
    m.elapsed+=30000;
    d.observe(inside,items,[]);
    assert.equal(run.phase,variant==="bank" ? "return":"inside",variant);
    if(variant==="bank") assert.equal(run.reason,"peer-reserve");
  }
});

test("a familiar peer hunt can bypass four ahead while holding a full return reserve",()=>{
  for (const mode of ["small","first","present","ahead","crowded","bleed","winded","kit","ready","time","quota","loss"]) {
    const {c,m,d}=fixture();
    d.consider(pose,items);
    d.sent(d.order(pose,items));
    d.arrival(inside.objCellId);
    const pack={kits:12,kitUses:222,burdenPercent:88};
    c.pack=()=>pack;
    c.health={pressure:.1,deficit:0};
    c.routeStock=()=>({active:4,elixirs:mode==="ready"?2:9,quest:"free"});
    d.observe(inside,items,[]);
    const run=m.dungeons.open;
    Object.assign(run,{stepUp:true,maxPresent:mode==="present"?3:2,maxAhead:mode==="ahead"?5:4,
      maxCrowd:mode==="ahead"?5:4,encounters:{known:4,near:4}});
    m.dungeons.sites[run.lb]={entries:mode==="first"?0:2,deaths:mode==="loss"?1:0};
    if (mode==="kit") pack.kitUses--;
    if (mode==="crowded") run.crowded=c.now;
    if (mode==="bleed") run.lowFraction=.82;
    if (mode==="winded") run.minStamina=100;
    if (mode==="quota") run.encounters={known:6,near:6};
    m.metrics.kills+=4;
    m.lastXp+=25245;
    m.elapsed+=mode==="time"?180000:98000;
    m.metrics.lastXpMs=m.elapsed;
    d.observe(inside,items,[]);
    assert.equal(run.phase,mode==="small"?"inside":"return",mode);
    if (mode!=="small") assert.equal(run.reason,"peer-reserve",mode);
  }
});

test("changing goals at a fixed spot cannot restart the same stalled dungeon walk forever", () => {
  for(const mode of ["xp","moved","stalled"]) {
    const {m,d}=fixture();
    d.consider(pose,items);
    d.sent(d.order(pose,items));
    d.arrival(inside.objCellId);
    d.observe(inside,items,[]);
    d.outcome({dungeon:site.lb,kind:"scout"},"blocked",inside);
    m.elapsed+=13000;
    if(mode==="xp")m.metrics.lastXpMs=m.elapsed;
    const here=mode==="moved" ? {...inside,x:11} : inside;
    d.outcome({dungeon:site.lb,kind:"hunt"},"blocked",here);
    d.observe(here,items,[]);
    assert.equal(m.dungeons.open.phase,mode==="stalled" ? "return" : "inside");
  }
});

test("a group near the high end of a ramp is visible to the room planner", () => {
  const a = inside.objCellId, b = a+1;
  const pos = {x:worldX(a,inside.x), y:worldY(a,inside.y), z:0};
  const g = new Map([[a,{pos,neighbors:[b],floorZMin:0,floorZMax:6,doors:[{other:b,bottom:6}]}],
    [b,{pos:{...pos,x:pos.x+10,z:6},neighbors:[a]}]]);
  const group = [1,2,3].map(guid=>({...inside,kind:"creature",objCellId:b,x:inside.x+10,z:6,wcid:5,guid}));
  assert.equal(roomPressure(g,group,site,20,undefined,true).around(a),3);
  assert.equal(roomPressure(g,group,site,20,new Set([edgeKey(a,b)]),true).around(a),0);
  g.get(a).doors[0].bottom = 0;
  assert.equal(roomPressure(g,group,site,20,undefined,true).around(a),0);
});

test("a populated ramp invites another look on flat ground and yields to two live pursuers", () => {
  const {m}=fixture();
  const id=inside.objCellId, g=new Map();
  const place=i=>({...inside,objCellId:id+i,x:inside.x+4*i,z:i>4?-6:i===4?-3:0});
  for(let i=0;i<7;i++) {
    const p=place(i), pos={x:worldX(id,p.x),y:worldY(id,p.y),z:p.z};
    g.set(id+i,{pos,neighbors:[id+i-1,id+i+1].filter(n=>n>=id && n<=id+6),
      floorZMin:p.z, floorZMax:i===4?0:p.z});
  }
  const floors=[2,3,5,6].map(i=>{
    const p=place(i);
    return [p.objCellId,p.x,p.y,p.z,20];
  });
  const ramp=place(4),run={lb:site.lb,cells:{}},from=place(0);
  const choices=[{...ramp,kind:"scout",key:"ramp",score:50,distance:16}];
  const pair=[2,3].map(i=>({...place(i),kind:"creature",wcid:5,guid:i}));
  function plan(live,blocked,visited) {
    const pressure=roomPressure(g,live,{...site,floors,population:[{wcid:5,level:20,n:4}]},25,blocked,false,visited);
    return [roomGoals(g,from,choices,run,m,blocked,pressure),pressure];
  }
  assert.equal(plan([])[0][0].objCellId,id+2);
  assert.equal(plan([pair[0],pair[0]])[0][0].objCellId,id+2);
  const [options,p]=plan(pair);
  assert.equal(options.length,0);
  assert.equal(p.guarded.live,2);
  assert.ok(p.maximum<=2);
  assert.ok(plan(pair,new Set([edgeKey(id+4,id+5)]))[0].length);
  assert.ok(plan(pair,null,{[id+5]:true})[0].length);
});

test("a side group that can open its own door can catch the next pull around a corner",()=>{
  const id=inside.objCellId, {m}=fixture(), run={cells:{},lb:site.lb};
  const group={...site,population:[{wcid:5,level:20,n:3}]};
  // A junction with two creatures 20 m to the east. Another becomes
  // visible 26 m down the southern path. The western exit stays clear.
  const cells=[[0,0],[0,-6],[0,-16],[0,-26],[0,-36],[0,-46],[10,0],[20,0],[-10,0]];
  const graph=new Map(cells.map(([x,y],i)=>[id+i,{
    pos:{x:worldX(id,inside.x+x),y:worldY(id,inside.y+y),z:inside.z},neighbors:[]}]));
  for (const [a,b] of [[0,1],[1,2],[2,3],[3,4],[4,5],[0,6],[6,7],[0,8]]) {
    graph.get(id+a).neighbors.push(id+b);
    graph.get(id+b).neighbors.push(id+a);
  }
  graph.get(id).doors=[{other:id+6,normal:{x:1,y:0,z:0},height:3,passage:{cost:12}}];
  const point=i=>({...inside,objCellId:id+i,x:inside.x+cells[i][0],y:inside.y+cells[i][1]});
  const hunt={...point(5),kind:"hunt",key:"hunt",guid:3,score:120,distance:46};
  const exit={...point(8),kind:"scout",key:"west",score:25,distance:10};
  for (const mode of ["openers","no-profile","excluded","floor","duplicate","two","short","rested","weak"]) {
    const live=[7,7,5].map((i,j)=>({...point(i),guid:j+1,wcid:5,kind:"creature"}));
    if (mode==="floor") live[1].z+=6;
    if (mode==="duplicate") live[1].guid=1;
    if (mode==="two") live.pop();
    const excluded=mode==="excluded"?new Set([edgeKey(id,id+6)]):undefined;
    const ranges=mode==="no-profile"?undefined:{5:mode==="short"?15:24};
    const pressure=roomPressure(graph,live,group,mode==="weak"?26:23,excluded,mode!=="rested",{},ranges);
    const plans=roomGoals(graph,inside,[hunt,exit],run,m,excluded,pressure);
    assert.equal(pressure.present(inside),0);
    assert.ok(plans.some(p=>p.key==="west"),mode);
    assert.equal(plans.some(p=>p.leadsTo==="hunt"),mode!=="openers",mode);
    assert.equal(pressure.pursuit,mode==="openers"?3:undefined,mode);
  }
});

test("room planning uses reachable live targets and shortens long routes to a new observation", () => {
  const { m } = fixture();
  const run = { cells:{}, lb:site.lb };
  const id = inside.objCellId;
  const g = new Map();
  for (let i=0; i<=6; ++i) {
    const pos = {x:worldX(id,inside.x+i*10), y:worldY(id,inside.y), z:inside.z};
    g.set(id+i,{pos, neighbors:[id+i-1,id+i+1].filter(n=>n>=id && n<=id+6)});
  }
  const hunt = i => ({...inside, kind:"hunt", x:inside.x+i*10, objCellId:id+i,
    distance:i*10, key:"hunt:23:"+(id+i), score:60});
  const distant = hunt(6);
  const near = {...hunt(1), guid:9, score:34};
  const options = roomGoals(g,inside,[distant,near],run,m);
  assert.equal(options[0].guid,9);
  assert.equal(options[1].kind,"scout");
  assert.equal(options[1].leadsTo,distant.key);
  assert.equal(options[1].objCellId,id+2);
  assert.equal(options[1].routeMetres,60);
  const blocked = new Set([edgeKey(id+1,id+2)]);
  assert.equal(roomGoals(g,inside,[distant,near],run,m,blocked).length,1);
  const mob = { ...hunt(4),kind:"creature",wcid:5 };
  const group = [1,2,3,3].map(guid=>({ ...mob,guid }));
  group.push({ ...mob, guid:4, z:mob.z+6 },{ ...mob,guid:5,kind:"vendor" },
    { ...mob,guid:6,objCellId:id+12 },{ ...mob,guid:7,wcid:12 });
  const mixed = { ...site,population:[...site.population,{wcid:12,level:8,n:1}] };
  const pressure = roomPressure(g,group,mixed,20,undefined,true);
  assert.equal(pressure.around(id+4),3);
  assert.equal(pressure.around(id+2),0);
  assert.equal(roomPressure(g,group,mixed,20,new Set([edgeKey(id+3,id+4)]),true).around(id+3),0);
  assert.equal(roomGoals(g,inside,[distant,near],run,m,undefined,pressure).length,1);
  assert.equal(pressure.maximum,3);
  assert.equal(pressure.blocked,1);
  const rested = roomPressure(g,group,mixed,20,undefined,false);
  assert.equal(roomGoals(g,inside,[distant,near],run,m,undefined,rested).length,2);
  run.cells[distant.objCellId] = true;
  assert.deepEqual(roomGoals(g,inside,[distant],run,m),[]);
});

test("rejoining after a transfer still requires an observed arrival", () => {
  const { c, m, d } = fixture();
  d.consider(pose,items);
  d.sent(d.order(pose,items));
  const repeat = dungeonStudy(c);
  repeat.observe(inside,items,[]);
  assert.equal(m.dungeons.open.phase,"transit");
  assert.equal(repeat.order(pose,items),undefined);
  repeat.arrival(inside.objCellId);
  dungeonStudy(c).observe(inside,items,[]);
  assert.equal(m.dungeons.open.phase,"inside");
});

test("a precautionary withdrawal earns limited credit only through a healthy confirmed return", () => {
  const run = (confirm,remaining=8,hp=98) => {
    const { c,m,d,events } = fixture();
    let uses = 12;
    c.pack = () => ({kits:1,kitUses:uses});
    d.consider(pose,items);
    d.sent(d.order(pose,items));
    d.arrival(inside.objCellId);
    d.observe(inside,items,[]);
    m.elapsed += 8500;
    m.lastXp += 3200;
    m.metrics.kills++;
    m.metrics.lastXpMs = m.elapsed;
    c.stats.vitals[1].current = 79;
    d.observe(inside,items,[]);
    assert.equal(m.dungeons.open.reason,"withdrawal");
    d.sent(d.order(inside,items));
    m.elapsed += 16000;
    c.stats.vitals[1].current = hp;
    uses = remaining;
    if (confirm) d.arrival(pose.objCellId);
    d.observe(pose,items,[]);
    return { c,m,result:events.at(-1) };
  };
  const { c,m,result } = run(true);
  assert.equal(result.landingHp,98);
  assert.equal(result.controlled,true);
  assert.equal(result.won,false);
  assert.equal(result.reward,.15);
  assert.equal(result.until,m.elapsed + 2700000);
  m.elapsed = result.until + 100;
  assert.deepEqual(dungeonChoices(c,pose,items),[]);
  c.stats.vitals[1].current = 112;
  assert.equal(dungeonChoices(c,pose,items)[0].entries,1);
  for (const r of [run(false),run(true,1),run(true,55,40)]) {
    assert.equal(r.result.controlled,false);
    assert.equal(r.result.reward,-1);
    assert.equal(r.result.until,r.m.elapsed + 7200000);
  }
});

test("overlapping melee counts and XP receipts set a floor on indoor kills before the return",()=>{
  for(const [locks,awards] of [[1,4],[4,1],[4,4],[0,4]]) {
    const {c,m,d,events}=fixture();
    d.consider(pose,items);
    d.sent(d.order(pose,items));
    m.elapsed+=30000;
    d.arrival(inside.objCellId);
    d.observe(inside,items,[]);
    const run=m.dungeons.open;
    const pay=()=>indoorReceipt(run,{pose:inside,at:c.now,level:20,creatureLevel:18,gain:3100});
    for(let i=0;i<awards;i++) { m.elapsed+=10000;pay(); }
    m.elapsed+=(4-awards)*10000;
    m.lastXp+=12400;
    m.metrics.kills+=locks;
    m.metrics.lastXpMs=m.elapsed;
    c.stats.vitals[3].current=41;
    d.observe(inside,items,[]);
    assert.equal(run.phase,"inside");
    m.elapsed+=5000;
    c.stats.vitals[3].current=31;
    d.observe(inside,items,[]);
    assert.equal(run.phase,"return");
    m.elapsed+=18000;
    m.metrics.kills+=6;
    pay();
    d.observe(pose,items,[]);
    const result=events.at(-1);
    assert.equal(result.encounters.known,awards);
    assert.equal(result.indoorKills,4);
    assert.equal(result.staminaPerKill,24);
  }
});

test("an early stamina return can pay for travel and changes the next admission budget", () => {
  const { c, m, d, events } = fixture();
  d.consider(pose,items);
  d.sent(d.order(pose,items));
  m.elapsed += 30000;
  d.arrival(inside.objCellId);
  d.observe(inside,items,[]);
  m.elapsed += 60000;
  m.lastXp += 12400;
  m.metrics.kills += 3;
  m.metrics.lastXpMs = m.elapsed;
  c.stats.vitals[3].current = 41;
  d.observe(inside,items,[]);
  assert.equal(m.dungeons.open.reason,"stamina");
  m.elapsed += 18000;
  d.observe(pose,items,[]);
  const result = events.at(-1);
  assert.equal(result.indoorKills,3);
  assert.equal(result.won,true);
  assert.equal(result.staminaPerKill,29);
  assert.ok(result.reward > 0);
  m.elapsed += 910000;
  c.stats.vitals[3].current = 103;
  assert.deepEqual(dungeonChoices(c,pose,items),[]);
  c.stats.vitals[3].current = 164;
  assert.equal(dungeonChoices(c,pose,items)[0].entries,1);
});

test("a burst of exertion abandons a pinned loot walk before the Redoubt stamina collapse", () => {
  const {c,m,d,events} = fixture();
  const hp = c.stats.vitals[1], st = c.stats.vitals[3];
  d.consider(pose,items);
  d.sent(d.order(pose,items));
  d.arrival(inside.objCellId);
  Object.assign(hp,{ current:51, max:53 });
  Object.assign(st,{ current:77, max:83 });
  let releases = 0;
  c.bot.kernel = { action:"Loot" };
  c.bot.loot = { yieldForRetreat(owns) {
    assert.ok(owns);
    releases++;
    return "APPROACH";
  } };
  d.observe(inside,items,[]);
  m.elapsed += 16000;
  hp.current = 45;
  st.current = 42;
  d.observe(inside,items,[]);
  assert.equal(m.dungeons.open.phase,"inside");
  m.elapsed += 3000;
  hp.current = 41;
  st.current = 32;
  d.observe(inside,items,[]);
  assert.equal(m.dungeons.open.reason,"stamina");
  assert.equal(releases,1);
  assert.equal(events.at(-1).state,"APPROACH");
  m.pending = d.order(inside,items);
  assert.equal(m.pending.kind,"recall");
  d.observe(inside,items,[]);
  assert.equal(releases,1);
});

test("a stalled retreat may release movement but cannot cancel a recovery cast or item action", () => {
  const { c,m,d,events } = fixture();
  let cancelled = 0, stops = 0;
  d.consider(pose,items);
  d.sent(d.order(pose,items));
  d.arrival(inside.objCellId);
  c.bot.combat.locked = 42;
  c.bot.unwedge = { state:"RETREAT", cancel() { cancelled++; return true; } };
  c.bot.host.StopCompletely = () => stops++;
  const tick = (ms,p) => { m.elapsed += ms; d.observe(p,items,[]); };
  const step = { ...inside, x:inside.x+2 };
  tick(0,inside);
  tick(4200,step);
  assert.equal(cancelled,0);
  m.pending = { kind:"door" };
  tick(4200,step);
  assert.equal(cancelled,0);
  m.pending = null;
  tick(500,step);
  assert.equal(cancelled,1);
  assert.equal(c.bot.combat.locked,42);
  assert.equal(stops,1);
  c.bot.unwedge.state = "RECALL";
  c.stats.vitals[1].current = 76;
  tick(1500,step);
  assert.equal(m.dungeons.open.reason,"withdrawal");
  assert.equal(cancelled,1);
  d.finish("death");
  assert.equal(events.at(-1).minHp,0);
  assert.equal(events.at(-1).closeCall,true);
});

test("a queued kit postpones the gem and optional top-offs wait for landing", () => {
  const {c,m,d} = fixture();
  let offered, inFlight = true;
  const supplies = { status: () => ({ inFlight }), setSessionItems(rows) { offered = rows; } };
  c.bot.vt = { support:{ supplies } };
  c.variant = "adaptive";
  const inventory = [{ guid:5, wcid:628, stackSize:1 }];
  const update = provision(c);
  d.consider(pose,items);
  assert.equal(d.active,false);
  inFlight = false;
  d.consider(pose,items);
  assert.equal(m.dungeons.open.phase,"prepare");
  const count = () => { update(inventory,inventory); return offered.length; };
  assert.equal(count(),0);
  d.sent(d.order(pose,items));
  assert.equal(count(),0);
  c.stats.vitals[1].current = 40;
  assert.equal(count(),1);
  c.stats.vitals[1].current = 110;
  d.arrival(inside.objCellId);
  d.observe(inside,items,[]);
  assert.equal(count(),1);
});

test("a worthwhile site blocked only by stamina can earn a bounded break, never a forced trip", () => {
  for (const version of ["ready","changed","unsafe","active","no-rule","supply","drained","risk","slow"]) {
    const { c,m,d,events } = fixture();
    const fatigue = fieldFatigue(c), st = c.stats.vitals[3];
    st.current = version === "drained" ? 6 : 39;
    c.health = { pressure:version === "risk" ? .8 : 0 };
    if (version !== "no-rule") c.research.vitals = { rest:{refs:["regen"]} };
    if (version === "unsafe") c.stats.vitals[1].current = 91;
    if (version === "active") m.assignment = {};
    if (version === "supply") c.pack = () => ({kits:0});
    assert.deepEqual(dungeonChoices(c,pose,items),[]);
    d.consider(pose,items);
    assert.equal(d.active,false);
    assert.equal(d.order(pose,items),undefined);
    if (!["ready","changed","slow"].includes(version)) {
      assert.equal(m.fatigue,undefined,version);
      continue;
    }
    assert.equal(events.at(-1).type,"dungeon-rest");
    assert.equal(m.fatigue.target,71);
    m.elapsed += 30000;
    st.current = 53;
    assert.equal(fatigue.observe(pose),true);
    m.elapsed += 61000;
    if (version !== "slow") st.current = 71;
    assert.equal(fatigue.observe(pose),false);
    assert.equal(events.at(-1).reason,version === "slow" ? "timeout" : "recovered");
    d.consider(pose,version === "changed" ? [] : items);
    assert.equal(d.active,version === "ready");
    if (d.active) {
      assert.equal(m.dungeons.open.prepMs,91000);
      assert.equal(m.dungeons.preparation,undefined);
      m.elapsed += 1000;
      d.finish("no-transfer");
      assert.equal(events.at(-1).duration,92000);
      assert.equal(events.at(-1).travelMs,1000);
    }
    assert.equal(m.fatigue,undefined);
  }
});

test("a personal measured rest rate can justify preparing a larger reserve", () => {
  for (const n of [0,1]) {
    const {c,m,d,events} = fixture();
    c.stats.vitals[3].current = 6;
    c.research.vitals = {rest:{refs:["regen"]}};
    c.health = {pressure:0};
    m.staminaStudy = {standing:{n,rate:14},lying:{n:0,rate:35}};
    d.consider(pose,items);
    assert.equal(!!m.fatigue,!!n);
    if (!n) continue;
    assert.equal(events.at(-1).budget,70);
    assert.equal(events.at(-1).target,71);
  }
});

test("two measured recovery rates can justify a larger peer reserve without bypassing admission",()=>{
  for (const mode of ["ready","single","slow","unknown","depleted","low"]) {
    const {c,m,d,events}=fixture();
    Object.assign(c.stats.vitals[3],{current:mode==="depleted"?15:40,max:212});
    c.research.vitals={rest:{refs:["regen"]}};
    c.health={pressure:0};
    c.pack=()=>({kits:1,kitUses:mode==="low"?5:15,burdenPercent:90});
    m.staminaStudy={standing:{n:2,rate:12},lying:{n:mode==="single"?1:3,
      rate:mode==="slow"?20:mode==="unknown"?undefined:33}};
    m.dungeons.sites[site.lb]={entries:1,closeCall:true};
    d.consider(pose,items);
    assert.equal(d.active,false);
    assert.equal(!!m.fatigue,mode==="ready",mode);
    if (mode==="ready") {
      assert.equal(events.at(-1).budget,137);
      assert.equal(m.fatigue.target,166);
    }
  }
});

test("a short successful field break can inform the reserve even without a verified posture", () => {
  const report = {at:799999,outcome:"success",change:12,elapsedMs:17900};
  assert.equal(staminaBreak({...report,outcome:"superseded"}),undefined);
  assert.equal(staminaBreak({...report,elapsedMs:8000}),undefined);
  assert.equal(staminaBreak({...report,change:0}),undefined);
  for (const mode of ["recent","stale","cooling"]) {
    const {c,m,d,events} = fixture();
    c.stats.vitals[3].current = 6;
    c.research.vitals = {rest:{refs:["regen"]}};
    c.health = {pressure:0};
    m.lastBreak = staminaBreak(report);
    m.cooldown["recover::stamina"] = m.elapsed+120000;
    if (mode === "stale") m.elapsed += 930000;
    if (mode === "cooling") m.elapsed += 31000;
    d.consider(pose,items);
    assert.equal(!!m.fatigue,mode === "recent");
    if (m.fatigue) assert.equal(events.at(-1).budget,67);
  }
});

test("planned rest gets a first step before new locks and only progress renews that pause", () => {
  const {c,m} = fixture();
  c.stats.vitals[3].current = 83;
  const fatigue = fieldFatigue(c);
  m.fatigue = { start:c.now,before:83,target:91,dungeon:site.lb };
  assert.equal(fatigue.observe(pose),true);
  assert.equal(fatigue.clearing(),true);
  c.bot.combat.locked = true;
  assert.equal(fatigue.clearing(),false);
  c.bot.combat.locked = false;
  c.goal = {kind:"scout",conserve:true};
  c.bot.router = {state:"WALK"};
  m.elapsed += 4010;
  fatigue.observe(pose);
  assert.equal(fatigue.clearing(),false);
  fatigue.observe({...pose,x:pose.x+3});
  assert.equal(fatigue.clearing(),true);
  const resumed = fieldFatigue(c);
  delete c.goal;
  resumed.observe(pose);
  assert.equal(resumed.clearing(),false);
});

test("only a productive dungeon rest within reach can pass the normal cutoff, once", () => {
  for (const mode of ["good","expires","ordinary","dry","slow","locked"]) {
    const {c,m,events} = fixture();
    const fatigue = fieldFatigue(c);
    c.bot.combat.locked = mode === "locked";
    m.fatigue = { start:c.now, before:36, target:84, dungeon:mode !== "ordinary" && site.lb };
    c.goal = { key:"recover::stamina", start:c.now+71000, initialStamina:mode === "dry" ? 72 : 50 };
    c.stats.vitals[3].current = mode === "slow" ? 54 : 72;
    m.elapsed += 91272;
    const extend = mode === "good" || mode === "expires";
    assert.equal(fatigue.observe(pose),extend,mode);
    if (!extend) continue;
    m.elapsed += 18000;
    assert.equal(fatigue.observe(pose),true);
    assert.equal(events.filter(e=>e.type==="dungeon-rest-extended").length,1);
    c.goal = null;
    if (mode === "good") c.stats.vitals[3].current = 85;
    else m.elapsed += 26000;
    assert.equal(fatigue.observe(pose),false);
    assert.equal(events.at(-1).reason,mode === "good" ? "recovered" : "timeout");
  }
});

test("two adjacent measured breaks can earn a bounded extension after an expensive walk to safety", () => {
  for (const mode of ["consecutive","interrupted","slow","no-gain","stale"]) {
    const {c,m,events} = fixture();
    const fatigue = fieldFatigue(c);
    m.fatigue = {start:c.now,before:mode==="no-gain" ? 70 : 62,target:91,dungeon:site.lb};
    c.goal = {key:"recover::stamina",start:c.now+71709,initialStamina:58};
    m.lastBreak = {at:c.goal.start-(mode==="stale" ? 80000 : mode==="interrupted" ? 20000 : 5015),
      rate:mode==="slow" ? 8 : 11.7};
    c.stats.vitals[3].current = 70;
    m.elapsed += 92191;
    assert.equal(fatigue.observe(pose),mode==="consecutive",mode);
    if (mode==="consecutive") {
      assert.equal(events.at(-1).type,"dungeon-rest-extended");
      assert.ok(events.at(-1).forecast>=21);
      m.elapsed += 43000;
      assert.equal(fatigue.observe(pose),false);
      assert.equal(events.at(-1).reason,"timeout");
    }
  }
});

test("a measured stop can fund the next break if the cutoff falls during the quiet check", () => {
  for (const mode of ["ready","slow","lock","loss","energy","moved","missing","arrived","range","other","stale","pending"]) {
    const {c,m,events}=fixture(), fatigue=fieldFatigue(c), rest=fieldRest(c);
    c.bot.combat.underAttack=()=>false;
    c.bot.host.nearbyRangeM=mode==="range"?36:60;
    const st=c.stats.vitals[3];
    Object.assign(st,{current:143,max:217});
    m.fatigue={start:c.now,before:86,target:170,dungeon:7};
    m.elapsed+=86701;
    rest.finish({...pose,key:"recover::stamina",reserve:mode==="other"?175:170,
      start:c.now-20501,initialStamina:mode==="slow"?120:107},"success");
    m.elapsed+=mode==="stale"?7000:3300;
    if (mode==="lock") c.bot.combat.locked=3;
    if (mode==="pending") m.pending={kind:"identify"};
    if (mode==="loss") c.stats.vitals[1].current--;
    if (mode==="energy") st.current-=1;
    const live=mode==="missing"?undefined:mode==="arrived"?[{...pose,kind:"creature"}]:[];
    assert.equal(fatigue.observe(mode==="moved"?{...pose,x:pose.x+4}:pose,live),mode==="ready",mode);
    if (mode!=="ready") continue;
    assert.equal(events.at(-1).type,"dungeon-rest-extended");
    assert.equal(events.at(-1).resuming,true);
    m.elapsed+=21000;
    st.current=171;
    assert.equal(fatigue.observe(pose,live),false);
    assert.equal(events.at(-1).reason,"recovered");
  }
});

test("a new stamina target can follow a successful field break without waiting two minutes", () => {
  for (const state of ["ready","extended","late","ordinary","dry"]) {
    const { c,m } = fixture();
    c.bot.host.nearbyRangeM = 64;
    c.bot.combat.underAttack = () => false;
    const rest = fieldRest(c);
    c.stats.vitals[3].current = 36;
    const extended=state==="extended", ready=state==="ready" || extended;
    rest.finish({ initialStamina:28,start:c.now-15000,key:"recover::stamina",fieldBreak:extended,
      reserve:extended ? 35 : undefined },state === "dry" ? "dry" : "success");
    if (state === "late") m.elapsed += 35000;
    m.fatigue = { start:c.now,before:36 };
    if (state !== "ordinary") Object.assign(m.fatigue,{ dungeon:site.lb,target:71 });
    rest.observe(pose,[],false);
    assert.equal(rest.option(pose),undefined);
    assert.equal(rest.settle(pose,{kind:"scout"}),ready);
    m.elapsed += 5000;
    rest.observe(pose,[],false);
    assert.equal(!!rest.option(pose),ready);
  }
});

test("only a productive and quiet preparation break can continue immediately", () => {
  for (const gain of [0,12]) {
    const { c,m } = fixture();
    c.bot.host.nearbyRangeM = 60;
    c.bot.combat.underAttack = () => false;
    m.fatigue = { dungeon:site.lb, start:c.now, target:74 };
    const rest = fieldRest(c);
    c.stats.vitals[3].current = 42;
    rest.observe(pose,[],false);
    m.elapsed += 5000;
    const goal = c.goal = { ...rest.option(pose), start:c.now, conserve:true };
    assert.equal(goal.critical,true);
    c.finish = why => { rest.finish(goal,why); c.goal = null; };
    m.elapsed += 10000;
    rest.observe(pose,[],false);
    assert.equal(c.goal,goal);
    c.stats.vitals[3].current += gain;
    m.elapsed += 10000;
    rest.observe(pose,[],false);
    assert.equal(c.goal,null);
    assert.equal(rest.option(pose),undefined);
    m.elapsed += 5000;
    rest.observe(pose,[],false);
    assert.equal(!!rest.option(pose),gain > 0);
    rest.observe(pose,[{ ...pose, kind:"creature" }],false);
    assert.equal(rest.option(pose),undefined);
  }
});

test("live Structure distinguishes the last charge from a full kit or incomplete inventory", () => {
  const { c, m, d } = fixture();
  const held = [{ guid:5, wcid:628, stackSize:1 }, ...items];
  c.bot.vt = { support:{ supplies:{ status:()=>({}),setSessionItems(){} } } };
  const update = provision(c);
  let uses;
  c.bot.host.TryGetObjectIntProperty = (_,id) => id === 92 ? uses : undefined;
  c.pack = () => ({ kits:1, kitUses:c.kitUses });
  update(held,held);
  assert.equal(c.kitUses,undefined);
  uses = 1;
  update(held,held);
  assert.equal(c.kitUses,1);
  assert.deepEqual(dungeonChoices(c,pose,held),[]);
  const lower = { ...site,peak:15,mean:13 };
  c.research.dungeons.sites = [lower];
  assert.equal(dungeonChoices(c,pose,held).length,1);
  m.dungeons.sites[site.lb] = { closeCall:true };
  assert.deepEqual(dungeonChoices(c,pose,held),[]);
  uses = 20;
  update(held,held);
  assert.equal(d.consider(pose,held),true);
  d.sent(d.order(pose,held));
  d.arrival(inside.objCellId);
  d.observe(inside,held,[]);
  assert.equal(m.dungeons.open.entryUses,20);
  update([],held);
  assert.equal(c.kitUses,undefined);
  update(items,[]);
  assert.equal(c.kitUses,0);
});

test("running out of kits changes the current exit and the next travel choice", () => {
  const { c, m, d } = fixture();
  d.consider(pose,items);
  d.sent(d.order(pose,items));
  d.arrival(inside.objCellId);
  d.observe(inside,items,[]);
  c.pack = () => ({ kits:0 });
  d.observe(inside,[],[]);
  assert.equal(m.dungeons.open.phase,"inside");
  d.observe(inside,items,[]);
  assert.equal(m.dungeons.open.reason,"supplies");
  const candidate = { ...site, mean:12,peak:12,population:[{wcid:5,level:12,n:40}] };
  c.research.dungeons.sites = [candidate];
  assert.equal(dungeonChoices(c,pose,items).length,1);
  candidate.alternatePeak = 16;
  assert.deepEqual(dungeonChoices(c,pose,items),[]);
  c.pack = () => ({ kits:1 });
  assert.equal(dungeonChoices(c,pose,items).length,1);
});

test("a ceiling wedge off a ramp is not a scouting destination", () => {
  const {m}=fixture(), id=inside.objCellId;
  const high={normal:{z:-.736},height:2.9,other:id+2};
  const slit={normal:{z:0},height:.7,other:id};
  const overhead={doors:[slit,high],neighbors:[id],pos:{x:worldX(id,8),y:worldY(id,8),z:2}};
  const graph=new Map([[id+1,overhead]]);
  const g={...inside,objCellId:id+1,kind:"scout",score:4,distance:12};
  const options=()=>roomGoals(graph,inside,[g],{lb:id>>>16,cells:{}},m);
  assert.equal(options().length,0);
  overhead.floorZMin=0;
  assert.equal(options().length,1);
  delete overhead.floorZMin;
  overhead.doors.push({...slit,height:3.2});
  assert.equal(options().length,1);
  overhead.doors=[];
  assert.equal(options().length,1);
});

test("placement counts distinguish an outgrown dungeon from a group near the current level", () => {
  const { c,m,d } = fixture();
  const old = { ...site,n:10,mean:9.2,peak:20,population:[{level:8,n:9},{level:20,n:1}] };
  assert.deepEqual(populationFit(old,20),{near:.1,outgrown:true});
  assert.equal(populationFit(old,10).outgrown,false);
  c.research.dungeons.sites = [old];
  m.dungeons.sites[old.lb] = {value:1,entries:8};
  d.consider(pose,items);
  assert.equal(d.active,false);
  assert.deepEqual(dungeonChoices(c,pose,items),[]);
});

test("recent paid peers can defer a poor repeat during vitae without authorizing a chase",()=>{
  for(const mode of ["paid","stale","distant","few","loss","low-kits","first","helpful","unknown"]) {
    const {c,m}=fixture();
    c.stats.level=m.level=32;
    c.stats.vitals[1]={current:127,max:149};
    c.stats.vitals[3]={current:139,max:211};
    c.health={pressure:.5886,deficit:4,vitae:{multiplier:.95}};
    c.pack=()=>({kits:1,kitUses:mode==="low-kits"?2:14,burdenPercent:107});
    c.research.creatureLevels={33804:30,19258:8,11480:20,11727:20};
    c.research.dungeons.sites=[{...site,max:undefined,peak:20,mean:20,n:32,
      population:[{wcid:11480,level:20,n:29},{wcid:11727,level:20,n:3}]}];
    if(mode!=="first")m.dungeons.sites[site.lb]={entries:10,value:-.25,
      encounters:{known:mode==="unknown"?2:7,near:mode==="helpful"?1:0},recallLoss:67};
    const s=m.prospects={places:{},losses:[],recent:[],cooldowns:[]};
    const point=mode==="distant"?{...pose,x:pose.x+120}:pose;
    for(const [ago,wcid] of [[74,33804],[46,19258],[42,19258],[25,33804],[10,33804],[0,19258]]) {
      if(mode==="few" && ago===74) continue;
      evidence(s,"combat-yield",{at:m.elapsed-1000*ago,pose:point,gain:wcid===33804?5200:1040,wcid});
    }
    if(mode==="loss")s.losses.push({at:m.elapsed-80000,here:s.recent[0].here});
    if(mode==="stale")m.elapsed+=85000;
    assert.equal(productiveGroup(c,pose),undefined);
    assert.equal(dungeonChoices(c,pose,items).length,mode==="paid"?0:1,mode);
  }
});

test("a higher wiki level affects safety but cannot add peers to a known below-band population",()=>{
  const {c,m}=fixture();
  const burrow={...site,peak:15,alternatePeak:20,n:42,population:[
    {wcid:236,level:15,n:37},{wcid:22589,level:15,n:5}]};
  c.research.dungeons.sites=[burrow];
  c.research.creatureLevels={236:15,22589:15};
  c.stats.level=m.level=21;
  const choices=()=>dungeonChoices(c,pose,items);
  assert.equal(choices().length,0);
  c.health={vitae:{multiplier:.99},pressure:0,deficit:0};
  assert.equal(choices().length,0);
  m.dungeons.sites[site.lb]={entries:1,encounters:{known:4,near:0}};
  assert.equal(choices().length,1);
  delete c.health;
  assert.equal(choices().length,0);
  delete m.dungeons.sites[site.lb];
  // An incomplete link between placement and world must not give
  // the filter authority to suppress an untested destination.
  delete c.research.creatureLevels[22589];
  assert.equal(choices().length,1);
  c.research.creatureLevels[22589]=15;
  delete burrow.alternatePeak;
  assert.equal(choices().length,0);
  c.stats.level=m.level=18;
  assert.equal(choices()[0].nearShare,1);
  burrow.alternatePeak=20;
  assert.equal(choices().length,0);
});

test("complete near-band placement evidence lets a hub dungeon supply a first peer sample", () => {
  const {c,m,d}=fixture();
  const burrow={...site,lb:22344,name:"Tusker Burrow",mean:15,peak:15,alternatePeak:20,n:42,
    min:1,max:275,population:[{wcid:236,level:15,n:37},{wcid:22589,level:15,n:5}],
    spacing:[{level:15,n:42,single:5,paired:21}]};
  c.research.dungeons.sites[0]=burrow;
  c.research.creatureLevels={236:15,22589:15};
  c.stats.level=m.level=13;
  c.stats.vitals[1]={current:69,max:69};
  c.stats.vitals[3]={current:106,max:106};
  c.health={pressure:0,deficit:0,expected:69};
  c.pack=()=>({kits:3,kitUses:30,burdenPercent:90});
  const choices=()=>dungeonChoices(c,pose,items);
  assert.equal(choices()[0]?.lb,22344);
  assert.equal(choices()[0].stablePeer,true);
  assert.equal(d.consider(pose,items),true);
  assert.equal(m.dungeons.open?.stepUp,true);
  delete m.dungeons.open;
  delete burrow.spacing;
  assert.deepEqual(choices(),[]);
  burrow.spacing=[{level:15,n:42,single:5,paired:21}];
  delete c.research.creatureLevels[22589];
  assert.deepEqual(choices(),[]);
  c.research.creatureLevels[22589]=15;
  c.health={pressure:.3,deficit:0,expected:69};
  assert.deepEqual(choices(),[]);
});

test("a near-band-dominant mixed population counts as a peer site despite a higher peak",()=>{
  // Rithwic Crypt shape at level 13: a few level-20 outliers among an
  // overwhelmingly level-15 population.
  const crypt={lb:461,name:"Rithwic Crypt",mean:15.2,peak:20,n:57,
    population:[{wcid:1622,level:15,n:55},{wcid:204,level:20,n:2}]};
  assert.equal(mixedPeerSite(crypt,13),true);
  // Holtburg Dungeon: only ~56% of placements are in band.
  const vault={lb:502,name:"Holtburg Dungeon",mean:12.1,peak:20,n:68,
    population:[{wcid:198,level:15,n:38},{wcid:16,level:8,n:30}]};
  assert.equal(mixedPeerSite(vault,13),false);
  // A wiki-only alternate peak still withholds the visit.
  assert.equal(mixedPeerSite({...crypt,alternatePeak:30},13),false);
  // A mean above the top of the band is not a mixed peer.
  assert.equal(mixedPeerSite({...crypt,mean:16.5},13),false);
});

test("two visits with only lower awards delay a minority-peer room without blocking recovery",()=>{
  for (const mode of ["dry","measured","first","few","priorFew","peer","priorPeer","rich","withdrawal",
      "unknown","trophy","recovery"]) {
    const {c,m,d,events}=fixture();
    const n=mode==="rich" ? 16 : 8;
    c.research.dungeons.sites[0]={...site,n:40,peak:18,mean:15+3*n/40,
      population:[{wcid:5,level:15,n:40-n},{wcid:6,level:18,n}]};
    c.research.creatureLevels={5:15,6:18};
    c.health={pressure:0,deficit:0,expected:112};
    if (mode!=="first") m.dungeons.sites[site.lb]={visits:1,entries:1,deaths:0,value:0,
      encounters:mode==="unknown" ? undefined : {known:mode==="priorFew"?2:3,near:mode==="priorPeer"?1:0}};
    assert.equal(d.consider(pose,items),true,mode);
    d.sent(d.order(pose,items));
    d.arrival(inside.objCellId);
    d.observe(inside,items,[]);
    const run=m.dungeons.open;
    m.elapsed+=40000;
    m.metrics.kills+=3;
    m.lastXp+=20000;
    run.encounters={known:mode==="few"?2:3,near:mode==="peer"?1:0};
    if (mode==="trophy") run.trophy=123;
    if (mode==="recovery") c.health.vitae={multiplier:.97};
    const reason=["withdrawal","measured"].includes(mode)?mode:"dry";
    d.finish(reason);
    const result=events.at(-1), prior=m.dungeons.sites[site.lb];
    if (mode!=="dry" && mode!=="measured") {
      assert.equal(prior.weakUntil,undefined,mode);
      assert.equal(result.weak,false,mode);
      continue;
    }
    assert.ok(result.won && result.weak && result.reward<0);
    assert.equal(prior.weakUntil,m.elapsed+7200000);
    assert.equal(result.weakUntil,prior.weakUntil);
    assert.ok(prior.until<prior.weakUntil);
    m.elapsed=prior.until-1;
    c.health.vitae={multiplier:.97};
    assert.equal(dungeonChoices(c,pose,items).length,0);
    delete c.health.vitae;
    m.elapsed=prior.weakUntil-1;
    assert.equal(dungeonChoices(c,pose,items).length,0);
    c.health.vitae={multiplier:.97};
    assert.equal(dungeonChoices(c,pose,items).length,1);
    delete c.health.vitae;
    c.pack=()=>({kits:3,kitUses:25,free:8,mainFree:3,burdenPercent:90});
    c.research.dungeons.network={towns:[{name:"Port",gate:{wcid:40}}]};
    c.research.trophies=[{lb:site.lb,wcid:123,source:6,level:18,points:[inside],
      town:"Port",gate:40,xp:5000,rewards:1}];
    assert.equal(dungeonChoices(c,pose,items)[0]?.trophy,123);
    prior.triedTrophy=true;
    assert.equal(dungeonChoices(c,pose,items).length,0);
    m.elapsed++;
    assert.equal(dungeonChoices(c,pose,items).length,1);
  }
});

test("a profitable trip below the entire level band is not a reason to farm it repeatedly",()=>{
  for(const mode of ["weak","mixed","small","peer","vitae"]){
    const {c,m,d,events}=fixture();
    c.research.dungeons.sites[0]={...site,peak:mode==="mixed"?18:15};
    d.consider(pose,items);
    d.sent(d.order(pose,items));
    d.arrival(inside.objCellId);
    d.observe(inside,items,[]);
    const run=m.dungeons.open;
    m.metrics.kills+=4;
    m.elapsed+=40000;
    m.lastXp+=20000;
    run.encounters={near:mode==="peer"?1:0,known:mode==="small"?3:4};
    if(mode==="vitae") c.health={vitae:{multiplier:.95}};
    d.observe(inside,items,[]);
    assert.equal(run.phase,mode==="weak"?"return":"inside",mode);
    if(mode==="weak"){
      assert.equal(run.reason,"below-level");
      d.finish(run.reason);
      const e=events.at(-1);
      assert.ok(e.weak && e.won && e.reward<0);
      m.elapsed=e.until+1;
      assert.equal(dungeonChoices(c,pose,items).length,0);
      c.health={vitae:{multiplier:.95}};
      assert.equal(dungeonChoices(c,pose,items).length,1);
    }
  }
});

test("regional ACC refresh keeps higher level hazards with the selected surface generator", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE entity(wcid,name,kind,level);
      CREATE TABLE placement(lb,cell,x,y,z,wcid,via);
      CREATE TABLE conflict(wcid);
      INSERT INTO entity VALUES(1,'Rock','creature',20),(2,'Tree','creature',60),(3,'Plant','creature',25);
      INSERT INTO placement VALUES(0x4422,0x44220010,15,40,1,1,'generator'),
        (0x4422,0x44220010,15,40,1,2,'generator'),(0x4422,0x44220112,15,40,1,2,'placed'),
        (0x4422,0x44220010,11,42,1,3,'placed'),(0x1122,0x11220000,6,9,1,1,'placed');
      INSERT INTO conflict VALUES(3)`);
    assert.deepEqual(lookupGrounds(db,25,pose).map(p => p.level),[20,60]);
    assert.deepEqual(lookupGrounds(db,25,inside),[]);
  } finally { db.close(); }
});

test("a disabled Supplies slot still settles its own item timeout before a recall", () => {
  const { c,m } = fixture();
  const supplies = createSupplies({ now:()=>c.now });
  c.bot.vt = { support:{ supplies } };
  supplies._state.inFlight = { kind:"use", guid:4, at:c.now, seq:0 };
  assert.equal(supplies.slot.enabled(),false);
  assert.equal(supplyBusy(c),true);
  m.elapsed += 5000;
  assert.ok(supplies.status().inFlight);
  assert.equal(supplyBusy(c),false);
  assert.equal(supplies.status().inFlight,null);
  supplies.dispose();
});

test("a field return holds kit orders only from dispatch through arrival or refusal",()=>{
  const {c,m}=fixture();
  let offered;
  c.bot.vt={support:{supplies:{status:()=>({}),setSessionItems:rows=>offered=rows}}};
  c.variant="adaptive";
  const inventory=[{guid:5,wcid:628,stackSize:1}];
  c.stats.vitals[1].current=40;
  const update=provision(c);
  for (const kind of ["recall","portal-recall"]) {
    for (const [flags,n] of [[{},1],[{sent:true},0],[{sent:true,refused:true},1],
        [{sent:false},1],[{sent:true,destination:pose.objCellId},1]]) {
      m.pending={kind,...flags};
      update(inventory,inventory);
      assert.equal(offered.length,n);
    }
  }
});

test("withdrawal permits one early kit and bounds a failed recall in the same dungeon", () => {
  const { c,m,d,events } = fixture();
  let offered, inFlight = false, lastAction;
  c.bot.vt = { support:{ supplies:{ status:()=>({ inFlight,lastAction }),
    setSessionItems:rows => offered = rows } } };
  c.variant = "adaptive";
  const inv = [{ guid:5, wcid:628, stackSize:1 }];
  const update = provision(c);
  d.consider(pose,items);
  d.sent(d.order(pose,items));
  d.arrival(inside.objCellId);
  d.observe(inside,items,[]);
  c.stats.vitals[3].current = 27;
  d.observe(inside,items,[]);
  c.stats.vitals[1].current = 80;
  update(inv,inv);
  assert.equal(offered.length,1);
  lastAction={kind:"use",type:"HealthKit",guid:5};
  update(inv,inv);
  assert.equal(offered.length,0);
  c.stats.vitals[1].current = 40;
  update(inv,inv);
  assert.equal(offered.length,1);
  m.pending = { kind:"recall",sent:true };
  update(inv,inv);
  assert.equal(offered.length,0);
  m.pending.refused = true;
  update(inv,inv);
  assert.equal(offered.length,1);
  m.pending = null;
  inFlight = true;
  assert.equal(d.order(inside,items),undefined);
  lastAction = { kind:"use", type:"HealthKit", guid:5 };
  inFlight = false;
  update(inv,inv);
  assert.equal(d.order(inside,items),undefined);
  m.elapsed += 1600;
  d.sent(d.order(inside,items));
  m.elapsed += 60000;
  d.observe(inside,items,[]);
  assert.equal(events.at(-1).reason,"recall-failed");
  d.observe(inside,items,[]);
  assert.equal(d.active,false);
  m.elapsed += 15000;
  d.observe(lobby,items,[]);
  assert.equal(d.active,false);
  d.observe(inside,items,[]);
  assert.equal(d.order(inside,items).kind,"recall");
  d.sent(d.order(inside,items));
  m.elapsed += 60001;
  d.observe(inside,items,[]);
  assert.equal(events.at(-1).type,"dungeon-escape");
  m.elapsed += 100000;
  d.observe(inside,items,[]);
  assert.equal(d.active,false);
  assert.equal(m.dungeons.sites[site.lb].entries,1);
  assert.equal(events.filter(e=>e.type === "dungeon-result").length,1);
});

test("damage while awaiting recall is part of the safety result", () => {
  const { c,m,d,events } = fixture();
  d.consider(pose,items);
  d.sent(d.order(pose,items));
  d.arrival(inside.objCellId);
  d.observe(inside,items,[]);
  m.elapsed += 100000;
  m.lastXp += 9600;
  m.metrics.kills += 4;
  m.metrics.lastXpMs = m.elapsed;
  c.stats.vitals[3].current = 28;
  d.observe(inside,items,[]);
  m.pending = d.order(inside,items);
  d.sent(m.pending);
  m.elapsed += 15000;
  c.stats.vitals[1].current = 22;
  d.observe(inside,items,[]);
  m.pending = null;
  c.stats.vitals[1].current = 30;
  d.observe(pose,items,[]);
  const last = events.at(-1);
  assert.equal(last.reason,"stamina");
  assert.equal(last.exitHp,112);
  assert.equal(last.minHp,22);
  assert.equal(last.closeCall,true);
  assert.equal(last.won,false);
  assert.ok(last.reward < 0 && m.dungeons.recoverUntil > m.elapsed);
  assert.equal(last.comparisonRate,Math.round(9600*60000/115000));
  assert.equal(m.dungeons.recovery.hp,30);
  m.elapsed += 45000;
  d.observe(pose,items,[]);
  assert.equal(events.at(-1),last);
  c.stats.vitals[1].current = 41;
  d.observe(pose,items,[]);
  assert.equal(m.dungeons.fieldSince,m.elapsed);
  assert.equal(m.dungeons.recovery,undefined);
  assert.equal(events.at(-1).type,"dungeon-recovery");
  assert.equal(events.at(-1).adjustedRate,3600);
  assert.equal(events.at(-1).elapsedMs,45000);
});

test("returning from a dungeon preserves the separate stranded-walk cooldown", () => {
  for (const previous of [undefined,905000]) {
    const {c,m} = fixture();
    m.recallAfter = previous;
    Object.assign(c.bot.host,{snap:{},tryClaimItemAction:()=>true,RecallToLifestone:()=>true});
    assert.equal(transactions(c).issue({kind:"recall",key:"recall",returnTrip:site.lb,from:inside}),true);
    assert.equal(m.recallAfter,previous);
  }
});

test("only a confirmed return teaches an HP reserve, and safer returns reduce it", () => {
  const { c,m,d,events } = fixture();
  const db = new DatabaseSync(":memory:");
  const siteMemory = m.dungeons.sites[site.lb] = { entries:1,build:{hp:105},value:0 };
  try {
    db.exec("CREATE TABLE events(seq INTEGER PRIMARY KEY,type,data)");
    const add = row => db.prepare("INSERT INTO events(type,data) VALUES('dungeon-result',?)")
      .run(JSON.stringify({lb:site.lb,entered:true,exitHp:105,...row}));
    add({minHp:14});
    restoreDungeonBuilds(db,m.dungeons.sites);
    assert.equal(siteMemory.recallLoss,undefined);
    add({landingHp:48,minHp:10});
    add({entered:false,landingHp:95});
    restoreDungeonBuilds(db,m.dungeons.sites);
  } finally { db.close(); }
  assert.equal(siteMemory.recallLoss,57);
  const hp = c.stats.vitals[1];
  siteMemory.recallLoss=98;
  assert.deepEqual(dungeonChoices(c,pose,items),[]);
  siteMemory.recallLoss=57;
  hp.current = 98;
  assert.deepEqual(dungeonChoices(c,pose,items),[]);
  hp.current = hp.max;
  assert.equal(dungeonChoices(c,pose,items)[0].returnFloor,97);
  d.consider(pose,items);
  d.sent(d.order(pose,items));
  d.arrival(inside.objCellId);
  d.observe(inside,items,[]);
  m.elapsed += 25000;
  hp.current = 97;
  d.observe(inside,items,[]);
  assert.equal(m.dungeons.open.reason,"reserve");
  d.sent(d.order(inside,items));
  m.pending = { kind:"recall" };
  hp.current = 91;
  d.observe(inside,items,[]);
  m.elapsed += 18000;
  hp.current = 95;
  m.pending = null;
  d.arrival(pose.objCellId);
  d.observe(pose,items,[]);
  assert.equal(events.at(-1).recallLoss,6);
  assert.equal(siteMemory.recallLoss,28);
});

test("a blocked shared passage defers shortcuts and preserves direct alternatives", () => {
  const { c, m, d, events } = fixture();
  d.consider(pose,items);
  d.sent(d.order(pose,items));
  d.arrival(lobby.objCellId);
  d.observe(lobby,items,[]);
  m.elapsed += 50000;
  d.observe({ ...lobby,objCellId:lobby.objCellId+1 },items,[]);
  m.elapsed += 20000;
  d.observe(lobby,items,[]);
  assert.equal(m.dungeons.open.phase,"hub");
  m.elapsed += 37000;
  d.observe(lobby,items,[]);
  assert.equal(m.dungeons.open.phase,"return");
  d.observe(pose,items,[]);
  assert.equal(events.at(-1).reason,"blocked");
  assert.equal(m.dungeons.sites[site.lb].value,0);
  c.research.dungeons.sites.push({ ...site,lb:0x4005 });
  assert.deepEqual(dungeonChoices(c,pose,items),[]);
  assert.equal(dungeonChoices(c,landing,items)[0].shortcut,false);
  m.elapsed = m.dungeons.hubAfter-1;
  assert.deepEqual(dungeonChoices(c,pose,items),[]);
  m.elapsed++;
  assert.equal(dungeonChoices(c,pose,items)[0].lb,0x4005);
});

test("a shortcut, an adjacent trailhead and a verified indoor hunt are three distinct observations", () => {
  const { c, m, events, d } = fixture();
  assert.equal(d.consider(pose,items),true);
  const order = d.order(pose,items);
  assert.equal(order.guid,23);
  d.sent(order);
  d.arrival(lobby.objCellId);
  d.observe(pose,items,[]);
  assert.equal(m.dungeons.open.phase,"transit");
  m.elapsed += 10000;
  d.observe(lobby,items,[gate]);
  assert.equal(m.dungeons.open.phase,"hub");
  assert.equal(!!d.admitted([gate]),false);
  m.elapsed += 4000;
  d.observe(lobby,items,[gate]);
  assert.equal(d.admitted([gate]),true);
  assert.equal(d.admitted([{...gate,guid:71}]),false);
  assert.equal(d.options(lobby,[gate],[])[0].guid,25);
  d.arrival(landing.objCellId);
  d.observe(landing,items,[]);
  assert.equal(m.dungeons.open.phase,"approach");
  assert.equal(d.options(landing,[],[])[0].wcid,entry.wcid);
  assert.equal(m.dungeons.open.entry,undefined);
  m.lastXp += 500;
  d.arrival(inside.objCellId);
  d.observe(inside,items,[]);
  assert.equal(m.dungeons.open.phase,"inside");
  m.elapsed += 30000;
  m.lastXp += 2800;
  m.metrics.kills++;
  m.metrics.lastXpMs = m.elapsed;
  d.observe({ ...inside,objCellId:inside.objCellId + 1 },items,[]);
  c.stats.vitals[1].current = 33;
  d.observe(inside,items,[]);
  assert.equal(d.order(inside,items).kind,"recall");
  d.observe(pose,items,[]);
  const result = events.at(-1);
  assert.equal(result.reason,"withdrawal");
  assert.equal(result.indoorXp,2800);
  assert.equal(result.comparisonRate,Math.round(2800*60000/44000));
  assert.equal(result.rate,Math.round(3300*60000/44000));
  assert.equal(result.indoorKills,1);
  assert.equal(result.cells,2);
  assert.equal(result.won,false);
  c.stats.vitals[1].current = 112;
  m.elapsed += 600000;
  assert.deepEqual(dungeonChoices(c,pose,items),[]);
});

test("the adjacent edge survives a smoothed leg skipping a doorway cell",()=>{
  const id=inside.objCellId,x=worldX(id,inside.x),y=worldY(id,inside.y);
  const door={...inside,wx:x,wy:y,guid:44,mode:"use",cost:12};
  const face=dir=>({other:id+dir,at:{x,y:y+dir*.25,z:9.5},normal:{x:0,y:dir,z:0},bottom:8,height:3});
  const room=dir=>({neighbors:[id,id+2*dir],pos:{x,y:y+dir*3,z:8}});
  const raw=new Map([[id,{neighbors:[id+1,id-1],doors:[face(1),face(-1)]}],[id+1,room(1)],[id-1,room(-1)]]);
  const graph=doorGraph(raw,[door]),bearing={nx:0,ny:1};
  const edge=passageEdge(graph,id,id+2,door,bearing);
  assert.equal(edge,edgeKey(id,id+1));
  assert.equal(frameExit(raw,inside,{...door,mode:"blocked"},edge,bearing).lb,id-1);
  assert.equal(passageEdge(graph,id,id+2,door,{nx:0,ny:-1}),edgeKey(id,id+2));
  assert.equal(passageEdge(raw,id,id+2,door,bearing),edgeKey(id,id+2));
  assert.equal(passageEdge(graph,id,id-1,door,bearing),edgeKey(id,id-1));
});

test("reassess an unpaid crowd after lowering burden or increasing the recall reserve",()=>{
  const {c,m}=fixture();
  let load=139;
  c.pack=()=>({kits:3,kitUses:40,burdenPercent:load});
  const prior={entries:1,value:-.7,reason:"crowded",recallLoss:57};
  m.dungeons.sites[site.lb]=prior;
  const pick=()=>dungeonChoices(c,landing,[],false).length;
  assert.equal(pick(),0);
  load=100;
  assert.equal(pick(),1);
  load=139;
  c.stats.vitals[1].max=c.stats.vitals[1].current=120;
  assert.equal(pick(),1);
});

test("two separate entrance crowd reports defer a risky first visit but never furnish a portal link",()=>{
  const {c}=fixture();
  c.research.evidence=[{...entry,predicate:"entryCrowd",value:site.lb,samples:1}];
  const pick=()=>dungeonChoices(c,landing,[],false);
  assert.equal(pick().length,1);
  c.research.evidence[0].samples=2;
  assert.equal(pick().length,0);
  c.research.evidence[0].wcid++;
  assert.equal(pick().length,1);
});

test("a single severe entrance report rules out a step up without ruling out a proven safe visit",()=>{
  const {c,m}=fixture();
  const higher={...site,peak:30,mean:30,population:[{wcid:235,level:30,n:63}]};
  c.research.dungeons.sites=[higher];
  c.research.creatureLevels={235:30,33804:30};
  m.yields={33804:{n:5,sum:26000}};
  c.stats.level=m.level=28;
  c.health={pressure:.1,deficit:1,expected:112};
  c.pack=()=>({kits:1,kitUses:9,burdenPercent:133});
  const report={...entry,predicate:"entryCrowd",value:site.lb,samples:1,maximum:12};
  c.research.evidence=[report];
  const pick=()=>dungeonChoices(c,pose,items)[0];
  assert.equal(pick(),undefined);
  report.maximum=6;
  assert.equal(pick().demonstrated,30);
  report.maximum=8;
  assert.equal(pick(),undefined);
  report.wcid++;
  assert.equal(pick().demonstrated,30);
  report.wcid--;
  m.dungeons.sites[site.lb]={entries:1,reason:"reserve",value:.1,encounters:{known:4,near:4}};
  assert.equal(pick().demonstrated,30);
});

function linkedDungeon() {
  const {c,m,events,d}=fixture(),host=c.bot.host;
  const local={...site,mean:18,population:[{wcid:5,level:18,n:40}],shortcut:undefined};
  c.research.dungeons.sites[0]=local;
  c.research.itemMagic={travel:{primaryRecall:48}};
  c.magic={tier:3,training:2,current:135,mana:50,focus:true,caster:true,primaryRecall:true,tapers:3,copper:1};
  c.bot.combat.underAttack=()=>false;
  const sent=[];
  Object.assign(host,{snap:{},tryClaimItemAction:()=>true,releaseItemAction(){},CastSelf:id=>!!sent.push(id),
    TryGetKnownSpells:()=>[48],TryGetSpellRecord:id=>({id,power:100,school:3,isSelfTargeted:true})});
  c.pack=()=>({kits:2,kitUses:9,burdenPercent:110});
  const link={name:entry.name,wcid:entry.wcid,mask:1,landing:inside,at:m.elapsed-1200000,
    level:20,known:6,near:5,rate:4800};
  m.portalHunts={[entry.wcid]:{...link}};
  m.portalLinks={primary:{...link}};
  const tx=transactions(c);
  return {c,m,events,d,tx,sent};
}

test("a successful portal link bypasses distance only after the normal hunt, risk and admission checks",()=>{
  const {c,m,events,tx,sent}=linkedDungeon();
  const d=dungeonStudy(c);
  assert.equal(d.consider(pose,[],[]),true);
  assert.equal(m.dungeons.open.phase,"linked");
  const order=d.order(pose,[],true,[]);
  assert.equal(order.kind,"portal-recall");
  tx.issue(order);
  d.sent(order);
  assert.deepEqual(sent,[48]);
  d.arrival(inside.objCellId);
  d.observe(inside,[],[]);
  assert.equal(m.dungeons.open.phase,"linked");
  m.pending.destination=inside.objCellId;
  m.elapsed+=3900;
  tx.reconcile(inside,[]);
  d.observe(inside,[],[]);
  assert.equal(m.dungeons.open.phase,"inside");
  assert.equal(m.dungeons.open.entry,c.now);
  assert.equal(events.filter(e=>e.type==="magic-recall" && e.ok).length,1);
  assert.equal(m.returnPoint,undefined);
  for(const change of [
    f=>f.c.stats.vitals[1].current=82,
    f=>f.m.portalLinks.primary.mask=49,
    f=>f.m.portalHunts[entry.wcid].near=1,
    f=>f.m.dungeons.bounds[entry.wcid]={min:25},
    f=>f.m.dungeons.sites[site.lb]={until:f.c.now+200},
    f=>f.c.magic.copper=0,
    f=>f.c.bot.combat.underAttack=()=>true
  ]){
    const f=linkedDungeon();
    change(f);
    assert.equal(!!dungeonStudy(f.c).consider(pose,[],[]),false,String(change));
  }
});
