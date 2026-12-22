import { runInNewContext } from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { evaluate } from "../rynth/cybernetic/evaluate.mjs";
import { newExperience, observer } from "../rynth/cybernetic/learning.js";
import { finishPlayerLogout, playerLogout } from "../rynth/cybernetic/player_logout.js";
import { RynthCombatLoop } from "../rynth/combat_loop.js";
import { RynthLootLoop } from "../rynth/loot_loop.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { playerProfile } from "../rynth/cybernetic/profile.mjs";
import { advance, engage, hostile, balance, trade, receipt, inspectItem, packInspector, supplyStock, upgrade } from "../rynth/cybernetic/player_policy.js";
import { drivePlayer } from "../rynth/cybernetic/player.js";
import { skillTraining, trainingPlan } from "../rynth/cybernetic/player_training.js";
import { countResult } from "../rynth/cybernetic/player_encounters.js";
import { playerGraph } from "../rynth/cybernetic/player_stairs.js";
import { roomCrossings, roomPath } from "../rynth/cybernetic/player_path.js";
import { doorGraph } from "../rynth/cybernetic/doors.js";
import { route, tile } from "../rynth/cybernetic/planner.js";
import { RynthRouter } from "../rynth/router.js";
import { freshMemory } from "../rynth/cybernetic/memory.js";
import "./rynth_player_observation_cases.mjs";
import { awards, installController, sheetObserver } from "../rynth/cybernetic/player_controller.js";
import { Store, createCampaign } from "../rynth/cybernetic/store.mjs";
import { RynthWebHost } from "../rynth/webhost.js";
import { combatReceipt } from "../rynth/cybernetic/route_history.mjs";
import { ClientEventKind as K } from "../scene3d/client_event_kinds.js";

const world={world:"islands",revision:"17",host:"127.0.0.1",port:3456,bridge:"ws://127.0.0.1:8080/",manifest:"f".repeat(64)};
const login={name:"Stranger",account:"fixture-account",password:"x".repeat(7)};
test("each character, world, revision, endpoint and asset set owns a separate journal",()=>{
  const {id,digest}=playerProfile(world,login);
  for (const patch of [{revision:"2"},{world:"B"},{manifest:"0".repeat(64)},{port:1234}])
    assert.notEqual(playerProfile({...world,...patch},login).id,id);
  assert.notEqual(playerProfile(world,{...login,name:"Other"}).id,id);
  assert.equal(playerProfile(world,{...login,password:"y".repeat(7)}).id,id);
  assert.throws(()=>playerProfile({...world,bridge:"ws://example.org/"},login));
  assert.throws(()=>playerProfile(world,{...login,name:""}));
  const root=mkdtempSync(join(tmpdir(),"journal-"));
  try {
    createCampaign(root,id,{profile:digest,variant:"player"});
    assert.equal(existsSync(join(root,id,"login.json")),false);
    const s=new Store(root,id);
    assert.equal(s.claim(login),login);
    assert.throws(()=>s.claim(login));
    s.release(); s.db.close();
    assert.throws(()=>createCampaign(root,id,{variant:"player"}));
  } finally {rmSync(root,{force:true,recursive:true});}
});
test("appraisal levels use real client shapes, missing observations stay unknown",()=>{
  for (const ints of [{25:31},{Level:31}]) {
    const h={TryGetObjectIntProperty:()=>0,TryGetObjectAppraisal:()=>({guid:55,properties:{ints}})};
    assert.equal(RynthWebHost.prototype.TryGetCreatureLevel.call(h,55,false),31);
    assert.equal(RynthWebHost.prototype.TryGetCreatureLevel.call(h,56,false),0);
  }
  assert.equal(combatReceipt(null,{wcid:1,level:30,creatureLevel:31}).near,true);
  assert.equal(combatReceipt(null,{wcid:1,level:30}).matched,false);
});
test("an unknown foe requires isolation, readiness, escape and an explicit combat flag",()=>{
  const p={kind:"creature",flags:16,type:16,distance:4};
  const ctx={hp:1,stamina:1,level:10,crowd:1,retreat:true,ready:true};
  assert.equal(engage(p,ctx),true);
  for (const flags of [null,0,8,24,0x210,0x1010,0x40010]) assert.equal(hostile(flags,16),false);
  for (const patch of [{hp:.87},{stamina:.61},{crowd:2},{retreat:false},{escaping:true},{waiting:true}])
    assert.equal(engage(p,{...ctx,...patch}),false);
  assert.equal(engage({...p,level:99},ctx),false);
  assert.equal(engage({...p,level:11},ctx),true);
});
test("only isolated positive XP and kill pairs have attribution",()=>{
  const log=[],pay=awards(e=>log.push(e));
  pay(0,1,{wcid:87},0);pay(1500,0,null,50);
  pay(3000,0,null,2);pay(3100,1,{wcid:12},0);
  pay(3500,1,{wcid:34},0);pay(7000,0,null,23);
  pay(7100,0,null,0,true);pay(7200,1,{wcid:42},0);
  assert.deepEqual(log.map(e=>[e.wcid,e.gain]),[[87,50],[12,2]]);
});
test("separate gains and kills cannot cross known actors even when both have the same type",()=>{
  for (const first of ["gain","kill"]) for (const mode of ["same","quiet","changed","back","changed twice","delayed","late"]) {
    const hits=[],pay=awards(e=>hits.push(e));
    const tick=(now,kill,gain,who)=>pay(now,+kill,kill?{wcid:456}:null,gain,false,undefined,who);
    const before=first==="kill";
    tick(0,before,before?0:37,21);
    if (mode==="back") tick(500,false,0,22);
    if (mode==="quiet") tick(500,false,0,0);
    if (mode==="changed twice") {tick(500,false,0,22);tick(1000,false,0,23);}
    if (mode==="delayed") {tick(500,false,0,22);tick(1000,false,0,0);}
    tick(mode==="late"?2501:2500,!before,before?37:0,mode==="changed"?22:mode==="delayed" && before?0:21);
    assert.deepEqual(hits,["same","quiet"].includes(mode)?[{wcid:456,gain:37,at:2500}]:[],first+" "+mode);
    pay(3000,0,null,0,true);
    tick(3100,true,0,22);
    tick(3600,true,9,23);
    assert.equal(hits.length,["same","quiet"].includes(mode)?1:0);
    tick(4100,true,81,25);
    assert.deepEqual(hits.at(-1),{wcid:456,gain:81,at:4100});
  }
});
test("a second XP change requires independent spendable evidence and a continuous lock",()=>{
  const target={wcid:333}, actor=456;
  for (const mode of ["clear","partial","full","flat","outlay","other","switch","gap","level","prior",
      "missing","nonfinite","late","future","lost","stale","double","unknown","same tick","separate"]) {
    const log=[],pay=awards(e=>log.push(e));
    const tick=(at,n,gain,unspentXp,foe=actor,level=10)=>{
      pay(at,n,n && mode!=="unknown"?target:null,gain,false,{unspentXp,level},foe,n===1);
    };
    tick(0,0,0,mode==="prior"?null:71);
    const partial=mode==="full"?94:mode==="flat"?71:mode==="outlay"?66:75;
    tick(500,0,23,partial,mode==="lost"?0:actor);
    if (mode==="gap") tick(1000,0,0,partial,0);
    if (mode==="switch") tick(1000,0,0,partial,actor+1);
    if (mode==="level") tick(1000,0,0,partial,actor,11);
    if (mode==="stale") tick(1000,0,0,partial+1);
    const after=mode==="missing"?undefined:mode==="nonfinite"?Infinity:
      (mode==="stale"?partial+1:partial)+(mode==="partial"?29:37);
    const when=mode==="same tick"?500:mode==="future"?455:mode==="late"?3001:3000;
    tick(when,mode==="double"?2:mode==="separate"?0:1,37,after,mode==="other"?actor+1:actor);
    if (mode==="separate") tick(3500,1,0,after);
    // After expiry the later gain stands alone.
    assert.deepEqual(log,mode==="clear"?[{...target,gain:37,at:3000,balanceMatch:true}]:
      mode==="late"?[{...target,gain:37,at:3001}]:[],mode);
  }
});
test("a partly spendable gain before a kill can only be displaced by a corroborated next sheet",()=>{
  const target={wcid:347,level:10}, actor=612;
  for (const mode of ["clear","last","unlocked","late","clock","earlier","second kill","actor","swap",
      "interrupted","untracked","flat","missing","extra","level","outlay","partial","stale","empty","reset"]) {
    const log=[],pay=awards(e=>log.push(e));
    const tick=(at,n,gain,unspentXp,foe=actor,level=10,reset=false)=>
      pay(at,n,n?target:null,gain,reset,{unspentXp,level},foe,n===1 && mode!=="untracked");
    tick(100,0,0,81);
    const first=mode==="flat"?81:85;
    tick(600,0,42,first);
    tick(1100,0,0,first,mode==="swap"?actor+1:mode==="interrupted"?0:actor);
    const afterKill=mode==="outlay"?first-1:first;
    tick(2600,1,0,afterKill);
    assert.deepEqual(log,[],mode);
    if (mode==="stale") tick(2900,0,0,afterKill,0);
    const after=mode==="missing"?undefined:afterKill+(mode==="partial"?42:mode==="extra"?74:73);
    const time=mode==="last"?3600:mode==="late"?3601:mode==="clock"?2600:mode==="earlier"?2500:3200;
    tick(time,mode==="second kill"?1:0,mode==="empty"?0:73,after,mode==="actor"?actor+1:
      mode==="unlocked" || mode==="last"?0:actor,mode==="level"?11:10,mode==="reset");
    const valid=["clear","last","unlocked"].includes(mode);
    assert.deepEqual(log,valid?[{...target,gain:73,at:time,balanceMatch:true,nextSheet:true}]:[],mode);
    if (valid || mode==="empty") {
      tick(3700,0,19,after+19,0);
      assert.equal(log.length,valid?1:0,mode);
    }
  }
  const ordinary=[],pay=awards(e=>ordinary.push(e));
  pay(10,0,null,0,false,{level:10,unspentXp:30},actor);
  pay(510,0,null,24,false,{level:10,unspentXp:54},actor);
  pay(1010,1,target,0,false,{level:10,unspentXp:54},actor,true);
  assert.deepEqual(ordinary,[{...target,gain:24,at:1010}]);
});

test("a receipt cannot cross a reset, unknown kill or duplicate, and keeps ordinary packet order",()=>{
  const log=[],pay=awards(e=>log.push(e)),target={wcid:345};
  const sheet=unspentXp=>({unspentXp,level:8});
  pay(0,0,null,0,false,sheet(40),412);
  pay(500,0,null,35,false,sheet(42),412);
  pay(1000,1,target,91,true,sheet(133),412);
  pay(1200,1,null,38,false,sheet(171),415);
  pay(1500,1,target,0);
  pay(1600,1,target,0);
  pay(1700,0,null,41);
  pay(1800,1,target,0);
  pay(1900,1,target,0);
  pay(1950,0,null,73);
  assert.deepEqual(log,[{...target,gain:41,at:1800},{...target,gain:73,at:1950}]);
});
test("sheet drives affordability and gear. Refuse untrained or unmet requirements",()=>{
  const stats={unspentXp:200,skills:{88:{training:2,nextCost:70,ranks:5}},vitals:{1:{nextCost:300,ranks:1}}};
  const item={guid:1,itemType:1,validLocations:0x100000,skill:88,requirements:[],damage:12,variance:.4};
  const known=new Map([[1,item]]);
  assert.equal(advance(stats,88,()=>false).cost,70);
  assert.equal(upgrade([item],known,stats,()=>false).guid,1);
  item.requirements=[[7,0,40]];
  assert.equal(upgrade([item],known,stats,()=>false),undefined);
  stats.skills[88].training=1;
  assert.equal(advance(stats,88,()=>false),undefined);
});
test("small payouts can accumulate for the highest priority valid rank",()=>{
  const stats={unspentXp:50,vitals:{1:{ranks:10,nextCost:120},3:{ranks:4,nextCost:50}},
    skills:{88:{training:2,ranks:4,nextCost:90}}};
  const choose=(blocked=()=>false)=>advance(stats,88,blocked);
  assert.equal(choose(),undefined);
  stats.unspentXp=90;
  assert.equal(choose(),undefined);
  assert.equal(choose(key=>key==="vitals:1").key,"skills:88");
  stats.unspentXp=120;
  assert.equal(choose().key,"vitals:1");
  stats.vitals[1].nextCost=165;
  stats.unspentXp=60;
  assert.equal(choose(),undefined);
  stats.unspentXp=90;
  assert.equal(choose().key,"skills:88");
  stats.skills[88].training=1;
  assert.equal(choose().key,"vitals:3");
  stats.vitals[1].nextCost=Infinity;
  assert.equal(choose().cost,50);
  stats.unspentXp=NaN;
  assert.equal(choose(),undefined);
});

test("pack inspection reuses only identical replies and rechecks live fields",t=>{
  const item={guid:7,wcid:11,itemType:128,stackSize:2};
  const reply={guid:7,identifySuccess:true,properties:{ints:{Structure:8},floats:{HealkitMod:1}}};
  let raw=JSON.stringify(reply),reads=0,charges=6,protectedNow=false;
  const h=new RynthWebHost({getObjectAppraisal:()=>{reads++;return raw;},
    objectIntProperty:(_,id)=>id===92 ? charges : undefined,
    objectBoolProperty:(_,id)=>id===91 && protectedNow,getLastIdTime:()=>100});
  const read=packInspector(h),parse=t.mock.method(JSON,"parse");
  const first=read(item);
  assert.equal(first.charges,6);
  assert.equal(first.role,"kit");
  first.requirements.push([1,2,3]);
  charges=3;
  const next=read({...item,stackSize:1});
  assert.equal(next.stackSize,1);
  assert.equal(next.charges,3);
  assert.deepEqual(next.requirements,[]);
  protectedNow=true;
  assert.equal(read(item).role,undefined);
  protectedNow=false;
  assert.equal(read({...item,bonded:1}).protectedItem,true);
  assert.equal(reads,4);
  assert.equal(parse.mock.callCount(),1);
  raw=JSON.stringify({...reply,properties:{...reply.properties,ints:{Structure:1}}});
  assert.equal(read(item).charges,1);
  assert.equal(parse.mock.callCount(),2);
  for (const bad of [JSON.stringify({...reply,identifySuccess:false}),null,"","{","null",
                     JSON.stringify({...reply,guid:8})]) {
    raw=JSON.stringify(reply);
    assert.equal(read(item).role,"kit");
    raw=bad;
    assert.equal(read(item),undefined);
  }
});

test("pack inspection bounds session state and still reads larger replies",t=>{
  let payload="";
  const h=new RynthWebHost({getObjectAppraisal:guid=>JSON.stringify({guid,identifySuccess:true,payload})});
  const read=packInspector(h),parse=t.mock.method(JSON,"parse");
  for (let guid=1;guid<=161;guid++) assert.equal(read({guid}).guid,guid);
  read({guid:161});
  assert.equal(parse.mock.callCount(),161);
  read({guid:1});
  assert.equal(parse.mock.callCount(),162);
  packInspector(h)({guid:1});
  assert.equal(parse.mock.callCount(),163);
  payload="x".repeat(2048);
  for (let i=0;i<2;i++) assert.equal(read({guid:1}).guid,1);
  assert.equal(parse.mock.callCount(),165);
  const legacy={TryGetObjectAppraisal:g=>({guid:g,identifySuccess:true}),
    TryGetObjectIntProperty:()=>null,TryGetObjectDescFlags:()=>0};
  assert.deepEqual(packInspector(legacy)({guid:1}),inspectItem(legacy,{guid:1}));
});

test("named appraisal restrictions on any of four slots prevent premature wear",()=>{
  const item={guid:50,wcid:22,itemType:2,validLocations:512};
  for (const suffix of ["","2","3","4"]) {
    const ints={ArmorLevel:100,["WieldRequirements"+suffix]:7,["WieldDifficulty"+suffix]:20};
    const h={TryGetObjectAppraisal:()=>({guid:50,identifySuccess:true,properties:{ints}}),
      TryGetObjectIntProperty:()=>undefined,TryGetObjectDescFlags:()=>0};
    const known=new Map([[50,inspectItem(h,item)]]);
    assert.equal(upgrade([item],known,{level:19},()=>false),undefined);
    assert.equal(upgrade([item],known,{level:20},()=>false).guid,50);
    assert.equal(upgrade([item],known,{level:20},k=>k==="wear:512"),undefined);
  }
});

test("custom supplies, alternate currency and two-sided trade receipts",()=>{
  const h={TryGetObjectIntProperty:()=>undefined,TryGetObjectDescFlags:()=>0x8000,GetPlayerId:()=>1,
    TryGetObjectAppraisal:()=>({guid:900,identifySuccess:true,properties:{ints:{89:2,90:15}}})};
  const stock={guid:900,itemGuid:900,itemType:32,wcid:12709,stackSize:1,value:4};
  const supply=inspectItem(h,stock);
  assert.equal(supply.role,"health");
  assert.equal(inspectItem(h,{...stock,bonded:1}).role,undefined);
  const vendor={items:[stock],sellMultiplier:2,alternateCurrencyWcid:88};
  const items=[{wcid:273,stackSize:999},{wcid:88,stackSize:100}];
  const money=balance(h,items,88);
  assert.equal(money,100);
  assert.equal(balance(h,items,0),undefined);
  const offers=new Map([[900,supply]]);
  const buy=trade(vendor,null,items,new Map(),new Set(),money,offers,9);
  assert.equal(buy.cost,8);
  assert.equal(receipt(buy,items,null,null,92),false);
  assert.equal(receipt(buy,[...items,stock],null,null,100),false);
  assert.equal(receipt(buy,[...items,stock],null,null,92),true);
  assert.equal(trade(vendor,null,items,new Map(),new Set(),10,offers,9),undefined);
  assert.equal(trade(vendor,null,items,new Map(),new Set(),100,new Map(),9),undefined);
});
test("private sheet records training changes once without interpreting absent capabilities",()=>{
  const events=[], host={TryGetSkillCredits:()=>0};
  const record=sheetObserver(host,(kind,v)=>events.push({kind,...v}));
  const sheet={level:4,skills:{85:{training:1,base:4,current:3,ranks:0}}};
  record(0,sheet);
  assert.deepEqual(events,[{kind:"capabilities",level:4,credits:0,known:null,skills:[[85,1,4,3,0]]}]);
  host.TryGetKnownSpells=()=>[];
  record(500,sheet);
  record(15000,sheet);
  sheet.skills[85].current=5;
  record(30000,sheet);
  assert.equal(events.length,2);
  assert.equal(events[1].known,0);
  sheet.skills[85].training=2;
  record(45000,sheet);
  assert.deepEqual(events[2].skills,[[85,2,4,5,0]]);
  assert.equal(events[0].skills[0][1],1);
});

test("unfamiliar outdoor spawn, no atlas, no VT, death and restart",()=>{
  let tick,event,walk;
  const pose={objCellId:0x32120001,x:12,y:14,z:1};
  const stats={level:1,totalXp:55,unspentXp:0,vitals:{1:{current:40,max:40},3:{current:33,max:33}}};
  const host={snap:{pose},IsPlayerReady:()=>true,GetPlayerId:()=>4,onEvent:f=>event=f,onTick:f=>tick=f,
    TryGetPlayerStats:()=>stats,TryGetPlayerInventory:()=>[],NearbyGuids:()=>[],GetBusyState:()=>0,
    GetCurrentCombatMode:()=>1,TryGetPackRoom:()=>({freeItemSlots:40})};
  const bot={host,kernel:{aux:{slots:[]},status:{looted:0}},combat:{kills:0,underAttack:()=>false},
    router:{follow:legs=>walk=legs,state:"IDLE"}};
  const c=installController(bot,{seed:1});
  tick(); bot.kernel.aux.slots[0].tick();
  assert.ok(walk?.length);
  assert.equal(c.memory.metrics.xp,0);
  assert.equal(c.sample().events.some(e=>e.type==="error"),false);
  event({kind:K.DEATH,u32:4});c.dispose();
  const next=installController(bot,{memory:c.memory});
  tick();
  assert.equal(next.memory.metrics.deaths,1);
  assert.equal(next.memory.recoveringSince,null);
  assert.equal(next.sample().events.some(e=>e.type==="respawn"),true);
});

test("a live target loses permission when it changes into a vendor, even if already locked",()=>{
  const { _scanTargets, _selectTargetJs } = RynthCombatLoop.prototype;
  assert.equal(typeof _scanTargets,"function");
  let flags=16;
  const pose={objCellId:0x1020001,x:1,y:2,z:0};
  const host={snap:{seq:1},NearbyGuids:()=>[99],TryGetPlayerPose:()=>pose,ObjectIsPlayer:()=>false,
    TryGetObjectIntProperty:(_g,id)=>id===1?16:0,TryGetObjectName:()=>null,
    TryGetObjectPosition:()=>({...pose,x:2}),ObjectIsAttackable:()=>true,TryGetTargetHealthFraction:()=>.8};
  const combat=new RynthCombatLoop(host,{log:()=>{}});
  combat.allowTarget=()=>hostile(flags,16);
  assert.equal(_selectTargetJs.call(combat),99);
  flags=0x210; host.snap.seq++;
  assert.equal(_selectTargetJs.call(combat),0);
});
test("a duplicate can only be sold after looting and a matching credit",()=>{
  const worn={guid:8,wcid:19,itemType:2,equipMask:512,validLocations:512,armor:65};
  const extra={...worn,guid:10,equipMask:0,value:100,stackSize:1,flags:0,armor:50};
  const known=new Map([[8,worn],[10,extra]]);
  const vendor={vendorGuid:123,items:[],alternateCurrencyWcid:0,buyMultiplier:.5};
  const profile={vendorGuid:123,buyAcceptCategories:2,minValue:1,maxValue:200};
  const proposal=ids=>trade(vendor,profile,[worn,extra],known,new Set(ids),90,new Map(),2);
  assert.equal(proposal([]),undefined);
  assert.equal(proposal([8]),undefined);
  const sale=proposal([10]);
  assert.equal(sale.kind,"sell");
  assert.equal(receipt(sale,[worn],known,null,90),false);
  assert.equal(receipt(sale,[worn],known,null,140),true);
  extra.protectedItem=true;
  assert.equal(proposal([10]),undefined);
});
test("an interrupted purchase without both receipts is quarantined and never replayed",()=>{
  let tick;
  const pose={objCellId:0x42010001,x:12,y:14,z:1};
  const h={snap:{pose},IsPlayerReady:()=>true,GetPlayerId:()=>1,onEvent(){},onTick:f=>tick=f,
    TryGetPlayerStats:()=>({level:4,totalXp:100,vitals:{1:{current:40,max:40},3:{current:33,max:33}}}),
    TryGetPlayerInventory:()=>[],NearbyGuids:()=>[],TryGetObjectIntProperty:()=>100,TryGetPackRoom:()=>({freeItemSlots:12})};
  const bot={host:h,kernel:{aux:{slots:[]},status:{looted:0}},combat:{kills:0,underAttack:()=>false},
    router:{state:"IDLE"}};
  const c=installController(bot,{seed:1});
  c.memory.pending={kind:"buy",key:"shop:55",guid:55,wcid:1,cost:5,count:0,money:100,sent:0};
  c.dispose();
  const next=installController(bot,{memory:c.memory});
  tick();
  assert.equal(next.memory.pending,null);
  assert.ok(next.memory.cooldown["trade:55"]>next.now);
  assert.equal(next.memory.metrics.purchases,0);
  assert.ok(next.sample().events.some(e=>e.type==="unconfirmed"));
});

function exitFixture() {
  const calls=[], events=[];
  const f={hp:100,ground:true,attacked:false,threats:[],mode:1,time:0,urgent:false};
  const h={s:{},snap:{pose:{},tMs:Date.now()},IsPlayerReady:()=>true,
    TryGetPlayerStats:()=>({vitals:{1:{current:f.hp,max:100}}}),
    TryGetPlayerPoseLive:()=>({isOnGround:f.ground}),GetBusyState:()=>0,
    GetCurrentCombatMode:()=>f.mode,ChangeCombatMode:m=>{calls.push("peace");f.mode=m;},
    onEvent:fn=>events.push(fn),LogOffCharacter:()=>{calls.push("request");return !f.refused;}};
  const bot={host:h,kernel:{stop:()=>calls.push("stop")},combat:{underAttack:()=>f.attacked,
    disengage:()=>calls.push("disengage")},router:{cancel:()=>calls.push("cancel")}};
  const c=bot.cybernetic={bot,memory:{}};
  const logout=c.logout=playerLogout(c,()=>f.threats,()=>calls.push("retreat"));
  const win={__sessionHandle:h.s,__bot:bot};
  const page={evaluate:fn=>runInNewContext("("+fn.toString()+")()",{window:win,performance:{now:()=>f.time}})};
  const event=kind=>events.forEach(fn=>fn({kind}));
  const close=onSleep=>finishPlayerLogout(page,()=>calls.push("checkpoint"),()=>f.urgent,{
    now:()=>f.time,sleep:async ms=>{f.time+=ms; h.snap.tMs=Date.now(); onSleep?.();}
  });
  return Object.assign(f,{calls,h,bot,win,logout,close,event});
}

test("orderly retirement saves before one request and confirms only a later roster",async()=>{
  const f=exitFixture();
  f.mode=2;
  f.event(K.CHARACTER_LIST_RECEIVED);
  const result=await f.close(()=>{
    if (f.time>=2300) f.event(K.CHARACTER_LIST_RECEIVED);
  });
  assert.deepEqual(result,{reason:"clear",outcome:"confirmed"});
  assert.ok(f.time>=2300);
  assert.equal(f.win.__hbLoggedOff,true);
  assert.equal(f.logout.request(),"confirmed");
  assert.deepEqual(f.calls,["stop","disengage","cancel","peace","checkpoint","request"]);
});

test("damage, nearby threats and low HP delay exit until a quiet interval",()=>{
  const f=exitFixture();
  f.threats=[{}];
  assert.equal(f.logout.prepare(0),"threat");
  f.threats=[]; f.attacked=true;
  assert.equal(f.logout.prepare(1000),"threat");
  f.attacked=false; f.hp=60;
  assert.equal(f.logout.prepare(2000),"threat");
  assert.equal(f.logout.prepare(3000),"low-health");
  f.hp=90;
  assert.equal(f.logout.prepare(4000),"settling");
  assert.equal(f.logout.prepare(5500),"clear");
  assert.equal(f.calls.filter(c=>c==="retreat").length,1);
});

test("no logout packet while airborne, dead, in a portal or on a replaced session",()=>{
  for (const reason of ["ungrounded","no-health","portal","replaced"]) {
    const f=exitFixture();
    if (reason==="ungrounded") f.ground=false;
    if (reason==="no-health") f.hp=0;
    if (reason==="portal") f.h.IsPortalSpaceActive=()=>true;
    if (reason==="replaced") f.h.s={};
    assert.equal(f.logout.prepare(0),reason);
    assert.equal(f.logout.request(),reason);
    assert.equal(f.calls.includes("request"),false);
  }
});

test("pressure at shutdown or during retreat or ACK wait shortens the deadline",async()=>{
  for (const trigger of [0,500,2400]) {
    const f=exitFixture();
    f.urgent=trigger===0;
    f.attacked=trigger<1000;
    const result=await f.close(()=>{if(f.time>=trigger) f.urgent=true;});
    assert.deepEqual(result,{reason:"emergency",outcome:"timeout"});
    assert.ok(f.time<=trigger+1250);
    assert.equal(f.calls.filter(x=>x==="request").length,1);
    assert.equal(f.calls.includes("retreat"),trigger===500);
    assert.equal(f.win.__hbLoggedOff,undefined);
  }
});

test("a server disconnect, expired wait or refused request cannot confirm logout",async()=>{
  for (const outcome of ["disconnected","timeout","refused"]) {
    const f=exitFixture();
    f.attacked=true;
    f.refused=outcome==="refused";
    const result=await f.close(()=>{
      if (outcome==="disconnected" && f.calls.includes("request")) {
        f.event(K.DISCONNECTED);
        f.event(K.CHARACTER_LIST_RECEIVED);
      }
    });
    assert.deepEqual(result,{reason:"threat",outcome});
    assert.equal(f.calls.filter(x=>x==="request").length,1);
    assert.ok(f.time>=13000 && f.time<=43000);
    assert.equal(f.win.__hbLoggedOff,undefined);
  }
});

test("player retreats along a real route only when the observed refuge is still clear",()=>{
  for (const occupied of [false,true]) {
    const f=exitFixture();
    let tick, walk, nearby=[];
    const pose={objCellId:0x32120001,x:10,y:10,z:1};
    f.h.snap.pose=pose;
    Object.assign(f.h,{
      onTick:fn=>tick=fn,GetPlayerId:()=>1,NearbyGuids:()=>nearby,
      TryGetPlayerStats:()=>({level:1,totalXp:0,unspentXp:0,vitals:{1:{current:100,max:100},3:{current:50,max:50}}}),
      TryGetPlayerInventory:()=>[],TryGetPackRoom:()=>({freeItemSlots:30}),
      ObjectIsPlayer:()=>false,TryGetObjectDescFlags:()=>16,TryGetObjectIntProperty:()=>16,
      TryGetTargetHealthFraction:()=>1,TryGetObjectWcid:()=>765,TryGetCreatureLevel:()=>2,
      TryGetObjectPosition:id=>({...pose,x:id===2?35:8})
    });
    Object.assign(f.bot.kernel,{aux:{slots:[]},status:{looted:0}});
    Object.assign(f.bot.combat,{kills:0});
    f.bot.router.follow=legs=>{walk=legs;};
    const c=installController(f.bot,{seed:123});
    tick();
    pose.x=30;
    nearby=occupied?[2,3]:[2];
    c.observe();
    assert.equal(c.logout.prepare(0),"threat");
    assert.equal(f.bot.combat.allowTarget(2,5),false);
    if (occupied) assert.equal(walk,undefined);
    else assert.equal(walk.at(-1).x,10);
    c.dispose();
  }
});

function assessmentFixture(rows, memory=freshMemory(123), loot, realRouter=false) {
  const ids=[],events=[];
  const pose={objCellId:0x32120001,x:10,y:10,z:1};
  const host={snap:{pose},IsPlayerReady:()=>true,NearbyGuids:()=>Object.keys(rows).map(Number),
    TryGetObjectDescFlags:()=>16,ObjectIsPlayer:()=>false,TryGetObjectIntProperty:()=>16,
    TryGetObjectPosition:g=>({...pose,x:pose.x+rows[g].distance}),TryGetObjectWcid:g=>rows[g].type,
    TryGetTargetHealthFraction:g=>rows[g].health ?? 1,TryGetObjectName:g=>String(g),
    TryGetCreatureLevel:(g,request)=>{assert.equal(request,false);return rows[g].level || 0;},
    RequestId:g=>ids.push(g),TryGetPlayerInventory:()=>[]};
  const combat={kills:0,underAttack:()=>!!combat.attacker,recentAttacker:name=>name===String(combat.attacker),
    disengage:()=>{}};
  const router=realRouter ? new RynthRouter(host,{log:()=>{}}) : {state:"IDLE"};
  const bot={host,combat,loot,router,kernel:{aux:{slots:[]}}};
  const stats={level:26,vitals:{1:{current:100,max:100},3:{current:100,max:100}}};
  memory.level=stats.level;
  const c={memory,bot,stats,now:memory.elapsed,emit:(type,data)=>events.push({type,...data})};
  drivePlayer(c);
  const tick=now=>{c.now=now; c.observe();};
  return {c,combat,ids,events,tick,retreated:()=>events.some(e=>e.type==="retreat")};
}

test("level pace starts at a witnessed level-up and counts only consecutive full spans",async t=>{
  const {outcomeReport}=await import("../rynth/cybernetic/player_outcomes.mjs");
  let now=10000, step;
  t.mock.method(Date,"now",()=>now);
  const f=assessmentFixture({}), {bot}=f.c;
  f.c.detach();
  bot.kernel.status={looted:0}; bot.kernel.aux.slots=[];
  const sheet={...f.c.stats,level:7,totalXp:727,unspentXp:80};
  Object.assign(bot.host,{onTick:fn=>step=fn,onEvent:()=>{},GetPlayerId:()=>98,
    TryGetPlayerStats:()=>sheet,GetBusyState:()=>0,TryGetPackRoom:()=>({freeItemSlots:32}),
    GetCurrentCombatMode:()=>1});
  let c=installController(bot,{seed:124});
  const tick=(level,totalXp,dt=500)=>{
    now+=dt;
    Object.assign(sheet,{level,totalXp});
    step();
    assert.ok(!c.sample().events.some(e=>e.type==="error"));
    const {encounters,elapsed}=c.memory;
    return outcomeReport(encounters,level,elapsed).levelPace;
  };
  assert.deepEqual(tick(7,727),[]);
  assert.deepEqual(tick(8,750),[]);
  assert.deepEqual(tick(8,800),[]);
  const save=structuredClone(c.memory);
  c.dispose();
  c=installController(bot,{memory:save});
  assert.deepEqual(tick(8,800,1800000),[]); // logged out
  Object.assign(c.memory.encounters,{paid:3,xp:240});
  Object.assign(c.memory.metrics,{kills:4,deaths:1});
  assert.deepEqual(tick(9,1050,1500),[{from:8,to:9,xp:300,playedSeconds:2,xpPerHour:540000,
    kills:4,deaths:1,paid:3,linkedXp:240}]);
  assert.equal(tick(10,1500).length,2);
  tick(10,2100);
  const last=tick(11,2100);
  assert.deepEqual(last.map(p=>[p.from,p.to,p.xp,p.paid]),[[9,10,450,0],[10,11,600,0]]);
  assert.equal(c.memory.encounters.levelPace.recent.length,2);
  assert.deepEqual(tick(13,4000),[]); // skipped level
  assert.deepEqual(tick(14,5000),[]);
  assert.deepEqual(tick(15,6250,5000),[]); // unobserved gap at a change
  assert.deepEqual(tick(16,7650),[]);
  assert.deepEqual(tick(16,8200,4000),[]); // XP while unsampled
  assert.deepEqual(tick(17,9000),[]);
  assert.equal(tick(18,11000).length,1);
  c.dispose();
});

test("only a tracked win with matching balances can rescue a second sheet change",t=>{
  let now=10000;
  t.mock.method(Date,"now",()=>now);
  for (const mode of ["clear","next","delayed switch","swap","fallback","untracked","pause","unchanged","late"]) {
    const rows={17:{type:322,level:17,distance:3}};
    const f=assessmentFixture(rows),{bot}=f.c,{host,combat}=bot;
    f.c.detach();
    let step;
    bot.kernel.status={looted:0}; bot.kernel.aux.slots=[];
    const sheet={...f.c.stats,totalXp:301,unspentXp:80};
    Object.assign(host,{onTick:fn=>step=fn,onEvent:()=>{},GetPlayerId:()=>99,
      TryGetPlayerStats:()=>sheet,GetBusyState:()=>0,TryGetPackRoom:()=>({freeItemSlots:32}),
      GetCurrentCombatMode:()=>mode==="untracked"?1:2});
    combat.locked=17;
    const c=installController(bot,{seed:123});
    step();
    now+=500;
    step();
    now+=500;
    sheet.totalXp+=37;
    sheet.unspentXp+=mode==="unchanged"?0:3;
    step();
    now+=500;
    if (mode==="swap") combat.locked=18;
    if (mode==="pause") bot.kernel.operatorHeld=true;
    if (mode==="fallback") sheet.totalXp-=50;
    step();
    bot.kernel.operatorHeld=false;
    now+=mode==="late"?4000:500;
    delete rows[17];
    Object.assign(combat,{locked:0,kills:1,lastKillGuid:17});
    if (mode==="next" || mode==="delayed switch") {
      step();
      assert.equal(c.memory.encounters.paid,0);
      if (mode==="delayed switch") combat.locked=18;
      now+=600;
    }
    Object.assign(sheet,{totalXp:378,unspentXp:sheet.unspentXp+40});
    step();
    const {events,memory}=c.sample();
    assert.equal(events.some(e=>e.type==="error"),false,mode);
    const paid=events.filter(e=>e.type==="combat-yield");
    assert.equal(paid.length,mode==="clear" || mode==="next"?1:0,mode);
    if (paid.length) {
      assert.equal(paid[0].gain,40);
      assert.equal(paid[0].balanceMatch,true);
      assert.equal(!!paid[0].nextSheet,mode==="next");
      assert.equal(paid[0].foe,undefined);
      assert.equal(memory.encounters.xp,40);
      assert.equal(memory.discovery.yields[322].mean,40);
    }
    assert.equal(memory.metrics.xp,77);
    c.dispose();
  }
});

for (const entered of [true,false]) test(entered
  ? "indoor scouting ignores disconnected cells and recognises the routed room"
  : "indoor scouting cannot claim a nearby room without entering it",async t=>{
  const {c,tick,events}=assessmentFixture({});
  const {host,router,kernel}=c.bot;
  const here=0x86020299, there=0x860202be;
  host.snap.pose={objCellId:here,x:90.4609375,y:-15.77410888671875,z:.005};
  host.GetBusyState=()=>0;
  host.GetCurrentCombatMode=()=>1;
  c.memory.cooldown["leave:"+here]=5000;
  let legs;
  router.follow=path=>{legs=path; router.state="WALK";};
  const previous=globalThis.__hbSceneWasm;
  t.after(()=>{
    if (previous===undefined) delete globalThis.__hbSceneWasm;
    else globalThis.__hbSceneWasm=previous;
  });
  // Client geometry uses world metres, including the landblock offset.
  globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[
    // Another room is closer but disconnected from this part of the map.
    {cellId:here+1,cellOriginX:25821,cellOriginY:368,cellOriginZ:0,takePortalCellIds:()=>[]},
    {cellId:here,cellOriginX:25818.46,cellOriginY:368.226,cellOriginZ:.005,takePortalCellIds:()=>[there]},
    {cellId:there,cellOriginX:25824.516665286366,cellOriginY:357.48333532268083,cellOriginZ:0,takePortalCellIds:()=>[here]}
  ]};
  const step=now=>{tick(now); kernel.aux.slots[0].tick();};
  step(0);
  await new Promise(resolve=>setImmediate(resolve));
  step(500);
  const goal=events.find(e=>e.type==="decision");
  assert.equal(goal?.kind,"scout");
  assert.equal(goal.objCellId,there);
  assert.ok(Math.abs(goal.distance-12.332)<.001,`unexpected scout distance ${goal.distance}`);
  const {lb,x,y,z}=legs.at(-1);
  assert.deepEqual({lb,x,y,z},{lb:there,x:goal.x,y:goal.y,z:goal.z});
  assert.ok(y<0);
  // The client can stop about a metre from a room centre. Entry is
  // already observable even if the router is still pursuing the point.
  host.snap.pose={objCellId:entered?lb:here,x:x-1.1,y,z};
  router.cancel=()=>{router.state="IDLE";};
  router.route=legs;
  router.leg=legs.length-1;
  if (!entered) router.state="DONE";
  step(1000);
  assert.equal(events.find(e=>e.type==="outcome")?.outcome,entered?"success":"blocked");
  if (entered) assert.equal(router.state,"IDLE");
  else {
    assert.ok(c.memory.cooldown[goal.key]>1000);
    step(1500);
    assert.equal(events.filter(e=>e.type==="decision").length,1);
  }
});

test("a distant estimate earns a paced appraisal before an approach",()=>{
  const rows={1:{...guideNpc(),wcid:442,flags:20,distance:37}};
  const f=scene(rows);
  f.memory.types[442]={level:20,at:0,variable:false};
  f.step(1000);
  assert.deepEqual(f.ids,[1]);
  assert.equal(f.c.goal.kind,"scout");
  f.step(2000);
  assert.deepEqual(f.ids,[1]);
  f.c.finish("blocked");
  rows[1].level=20;
  f.step(3000);
  assert.equal(f.c.goal.kind,"hunt");
  assert.equal(f.c.measured(1),20);
});

test("a stable WCID supplies an estimate across spawns and restarts, never a measured kill",()=>{
  const first=assessmentFixture({1:{type:42,distance:1},2:{type:42,distance:9,level:8}});
  first.tick(0);
  assert.deepEqual(first.ids,[]); // a later instance in this scan already answered
  const rows={3:{type:42,distance:2},4:{type:42,distance:9}};
  const f=assessmentFixture(rows,JSON.parse(JSON.stringify(first.c.memory)));
  f.combat.locked=3;
  f.tick(1000); f.tick(11000); f.tick(12000);
  assert.deepEqual(f.ids,[]);
  assert.equal(f.retreated(),false);
  assert.equal(f.combat.allowTarget(3,2),true);
  assert.equal(f.c.measured(3),undefined);
  const lock=f.events.find(e=>e.type==="field-lock");
  assert.equal(lock.estimate,8);
  assert.equal(lock.probe,false);
  rows[3].level=40;
  f.tick(12500);
  assert.equal(f.c.measured(3),40);
  assert.equal(f.c.memory.types[42].variable,true);
  assert.equal(f.retreated(),true);
  assert.deepEqual(f.ids,[4]);
});

test("a prolonged lock may check an estimate once without promoting it to a measurement",()=>{
  for (const mode of ["confirmed","changed","silent","known","new threat","replaced","busy"]) {
    const rows={3:{type:42,distance:9},4:{type:42,distance:14}};
    const f=assessmentFixture(rows);
    f.c.memory.types[42]={level:7,at:0};
    if (mode==="known") rows[3].level=7;
    f.combat.locked=3;
    f.tick(1000);
    f.tick(12999);
    assert.deepEqual(f.ids,[],mode);
    if (mode==="new threat") {
      rows[12]={type:33,distance:3};
      f.combat.attacker=12;
    }
    if (mode==="replaced") f.combat.locked=4;
    if (mode==="busy") f.c.memory.pending={kind:"recall",sent:13000};
    f.tick(13000);
    if (mode==="busy") {
      assert.deepEqual(f.ids,[]);
      f.c.memory.pending=null;
    }
    if (mode==="new threat") {
      assert.deepEqual(f.ids,[12]);
      rows[12].level=7;
    }
    f.tick(13900);
    const expected=mode==="known" || mode==="replaced"?[]:mode==="new threat"?[12,3]:[3];
    assert.deepEqual(f.ids,expected,mode);
    if (mode==="replaced" || mode==="known") continue;
    assert.equal(f.c.measured(3),undefined);
    if (mode==="confirmed") rows[3].level=7;
    if (mode==="changed") rows[3].level=61;
    f.tick(15000);
    assert.equal(f.c.measured(3),rows[3].level);
    assert.equal(f.retreated(),mode==="changed",mode);
    if (mode==="changed") {
      assert.equal(f.c.memory.types[42].variable,true);
      continue;
    }
    f.tick(21000);
    f.tick(33000);
    assert.deepEqual(f.ids,expected,mode);
    assert.equal(f.c.measured(4),undefined);
  }
});
test("an extended encounter respects a recent appraisal request for the same type",()=>{
  const rows={1:{type:35,distance:44}};
  const f=assessmentFixture(rows);
  f.c.memory.types[35]={level:7,at:0};
  f.tick(1000);
  assert.deepEqual(f.ids,[1]);
  delete rows[1];
  rows[2]={type:35,distance:5};
  f.combat.locked=2;
  f.tick(1500);
  f.tick(20000);
  f.tick(30999);
  assert.deepEqual(f.ids,[1]);
  f.tick(31000);
  assert.deepEqual(f.ids,[1,2]);
  assert.equal(f.c.measured(2),undefined);
});
test("identify attackers first, share cooldown across spawns, then stop when the level arrives",()=>{
  const rows={1:{type:8,distance:1},2:{type:17,distance:2},3:{type:17,distance:3}};
  const f=assessmentFixture(rows);
  f.combat.locked=1; f.combat.attacker=2;
  f.tick(0); f.tick(500); f.tick(1000); f.tick(2000);
  assert.deepEqual(f.ids,[2,1]);
  delete rows[2]; f.combat.attacker=3;
  f.tick(5999);
  assert.deepEqual(f.ids,[2,1]);
  f.tick(6000);
  assert.deepEqual(f.ids,[2,1,3]);
  rows[3].level=8;
  rows[1].level=10;
  f.tick(7000); f.tick(70000);
  assert.deepEqual(f.ids,[2,1,3]);
});

test("no shared WCID means separate ID attempts, with a minute between passive retries",()=>{
  const f=assessmentFixture({1:{type:0,distance:1},2:{type:0,distance:2}});
  for (const at of [0,1000,5000,59999]) f.tick(at);
  assert.deepEqual(f.ids,[1,2]);
  f.tick(60000);
  assert.deepEqual(f.ids,[1,2,1]);
  assert.deepEqual(f.c.memory.types,{});
});

test("a late ID changes an active fight, while real damage can force an early retreat",()=>{
  for (const outcome of ["weak","strong","hurt","no-answer","winning"]) {
    const rows={1:{type:30,distance:1,health:-1},2:{type:7,distance:8,level:4}};
    const f=assessmentFixture(rows);
    f.combat.locked=f.combat.attacker=1;
    f.tick(0);
    assert.equal(f.retreated(),false);
    rows[1].health=1;
    f.tick(500);
    if (outcome==="weak") rows[1].level=8;
    if (outcome==="strong") rows[1].level=50;
    if (outcome==="hurt") f.c.stats.vitals[1].current=82;
    if (outcome==="winning") rows[1].health=.6;
    f.tick(1000);
    assert.equal(f.retreated(),["strong","hurt"].includes(outcome),outcome);
    f.tick(3000); f.tick(9000);
    assert.equal(f.retreated(),!["weak","winning"].includes(outcome),outcome);
    f.tick(17000);
    assert.equal(f.retreated(),outcome!=="weak",outcome);
  }
});

for (const outcome of ["arrival","timeout","changed","stopped-short"]) test("portal contact before use, "+outcome,()=>{
  const rows={1:{type:42,distance:1.18}};
  const {c,tick,events}=assessmentFixture(rows);
  const {host,router,kernel}=c.bot;
  let portal=true,clicks=0,approaches=0;
  host.PursueObject=(guid,radius)=>{assert.equal(guid,1); assert.ok(radius<.6); approaches++; return true;};
  host.TryGetObjectDescFlags=()=>portal?0x40000:0x200;
  host.GetBusyState=()=>0;
  host.GetCurrentCombatMode=()=>1;
  host.UseObject=guid=>{assert.equal(guid,1); clicks++; return true;};
  router.follow=route=>Object.assign(router,{route,leg:0,state:"WALK"});
  router.cancel=()=>{router.state="IDLE";};
  const key="portal:42:"+tile(host.TryGetObjectPosition(1));
  c.goal={...host.TryGetObjectPosition(1),guid:1,wcid:42,kind:"portal",start:0,key};
  const step=now=>{tick(now); kernel.aux.slots[0].tick();};
  step(0);
  assert.equal(clicks,0);
  assert.equal(router.route.at(-1).portal,true);
  step(500);
  step(1000);
  assert.equal(clicks,0);
  assert.equal(approaches,1);
  if (outcome==="stopped-short") {
    rows[1].distance=3;
    router.state="FAILED";
    step(1500);
    assert.equal(events.find(e=>e.type==="outcome").outcome,"blocked");
    assert.equal(clicks,0);
  } else if (outcome==="arrival") {
    c.arrived(0x22220001);
    assert.equal(c.memory.portals[key].cell,0x22220001);
    assert.equal(events.find(e=>e.type==="outcome").outcome,"success");
    assert.equal(clicks,0);
  } else {
    if (outcome==="changed") portal=false;
    step(3500);
    if (outcome==="changed") assert.equal(events.find(e=>e.type==="outcome").outcome,"lost");
    else step(4000); // outstanding use cannot be replayed
    assert.equal(clicks,outcome==="timeout"?1:0);
    assert.equal(c.memory.portals[key],undefined);
    assert.ok(!events.some(e=>e.type==="outcome" && e.outcome==="success"));
  }
});

test("repeated kills without XP defer pursuit of that type, preserving defence and fresh evidence",()=>{
  for (const reset of ["xp","time"]) {
    const rows={1:{type:42,distance:2,level:8},2:{type:7,distance:3,level:8}};
    const {combat,c,tick}=assessmentFixture(rows);
    c.memory.lastXp=100;
    tick(0);
    for (let n=1;n<=3;n++) {
      combat.lastKillGuid=1;
      combat.kills=n;
      tick(n*10000);
    }
    tick(34000);
    assert.equal(combat.allowTarget(1,2),false);
    assert.equal(combat.allowTarget(2,3),true);
    combat.attacker=1;
    assert.equal(combat.allowTarget(1,2),true);
    combat.attacker=0;
    if (reset==="xp") c.memory.lastXp++;
    tick(reset==="xp"?35000:151000);
    assert.equal(combat.allowTarget(1,2),true);
  }
});

function scene(rows, inventory=[], memory=freshMemory(910), loot, realRouter=false) {
  memory.experience ??= {arms:{}};
  const f=assessmentFixture(rows,memory,loot,realRouter);
  const {c,combat}=f, {host:h,kernel,router}=c.bot, calls=[];
  const find=g=>rows[g] || inventory.find(i=>i.guid===g);
  Object.assign(h,{
    GetBusyState:()=>false, GetCurrentCombatMode:()=>1, TryGetPackRoom:()=>({freeItemSlots:9}),
    TryGetObjectName:g=>find(g)?.name, TryGetObjectDescFlags:g=>find(g)?.flags ?? 4,
    TryGetObjectIntProperty:(g,k)=>k===1?find(g)?.itemType ?? 16:undefined,
    TryGetObjectInstanceIdProperty:(g,k)=>k===44?find(g)?.pet:undefined,
    TryGetObjectWcid:g=>find(g)?.wcid, ObjectIsPlayer:g=>!!find(g)?.player,
    TryGetPlayerInventory:()=>inventory, TryGetObjectAppraisal:()=>null,
    UseObject:g=>!!calls.push(["use",g]),GiveObject:(g,i,n)=>!!calls.push(["give",g,i,n]),
    TakeObject:g=>!!calls.push(["take",g]), GetGroundContainerId:()=>0
  });
  if (!realRouter) {
    router.follow=path=>{router.state="WALK";router.route=path;router.leg=0;};
    router.cancel=()=>{router.state="IDLE";};
  }
  const step=ms=>{memory.elapsed=ms; f.tick(ms); kernel.aux.slots[0].tick();};
  const reply=(text,u32=3)=>c.interactions.event({kind:K.CHAT_RECEIVED,u32,text});
  return {...f,h,step,reply,calls,inventory,memory,combat};
}

const questItem=()=>({guid:201,wcid:567,name:"Cloud Shard",itemType:2048,flags:2,equipMask:0,
  validLocations:0,stackSize:1,value:0});
const guideNpc=()=>({name:"Quartz Diver",wcid:199,distance:2});

test("scouts avoid crossing resident walls and release the temporary building meshes",async t=>{
  const previous=globalThis.__hbSceneWasm;
  t.after(()=>{if (previous===undefined) delete globalThis.__hbSceneWasm;
    else globalThis.__hbSceneWasm=previous;});
  let released=0;
  const free=()=>released++;
  globalThis.__hbSceneWasm={
    fetch_landblock_objects:async()=>[{isBuilding:true,x:90,y:10,z:1,
      qx:0,qy:0,qz:0,qw:1,modelId:1,free}],
    fetchBuildingPlacement:async()=>({free,takePartMeshes:()=>[{free,
      positions:[0,0,0,0,0,2,0,150,2,0,0,0,0,150,2,0,150,0]}]})
  };
  const f=scene({});
  Object.assign(f.h.snap.pose,{x:80,y:80});
  f.step(500);
  f.c.finish("interrupted");
  await new Promise(resolve=>setImmediate(resolve));
  f.memory.bearing=0;
  f.step(1600);
  assert.equal(released,3);
  const decision=f.events.filter(e=>e.type==="decision").at(-1);
  assert.ok(decision.wallCrossingsAvoided>=3);
  assert.equal(decision.kind,"scout");
  assert.ok(decision.x<90);
});

test("a free exit search prefers a supported landing while a chosen doorway stays fixed",()=>{
  const pose={objCellId:0x32120101,x:69,y:43,z:12};
  const other=0x3212ffff;
  const door=(x,dir)=>({other,normal:{x:dir,y:0,z:0},at:{x,y:3499,z:13.25},height:2.5,bottom:12});
  const room={pos:{x:9665,y:3499,z:12},exits:[other],neighbors:[],doors:[door(9670,1),door(9660,-1)]};
  const graph=new Map([[pose.objCellId,room]]);
  const leave={...pose,kind:"leave",preferGround:true};
  const terrain=x=>x>9665?8:12;
  assert.ok(route(graph,pose,leave,undefined,terrain).at(-1).x<65);
  assert.ok(route(graph,pose,leave).at(-1).x>65);
  assert.ok(route(graph,pose,{...leave,preferGround:false},undefined,terrain).at(-1).x>65);
  room.doors.pop();
  assert.ok(route(graph,pose,leave,undefined,terrain).at(-1).x>65);
});

test("recall requires sustained failed outdoor walks without a change of floor, discovery or reward",()=>{
  for (const mode of ["short","floor","discovery","reward","threat","dry"]) {
    const f=scene({}), model=f.c.interactions.model;
    let uses=0;
    f.h.RecallToLifestone=()=>!!++uses;
    f.tick(1000);
    for (let i=0;i<(mode==="short"?4:5);i++) {
      const pose=f.h.snap.pose;
      const g={...pose,x:pose.x+24*(i+1),kind:"scout",key:"test"+i,start:215000+15000*i};
      f.c.now=g.start;
      model.selected(g);
      f.c.now+=14000;
      model.outcome(g,"blocked");
    }
    if (mode==="floor") f.h.snap.pose.z-=3;
    if (mode==="discovery") f.memory.metrics.discoveries++;
    if (mode==="reward") f.memory.progress=290000;
    if (mode==="threat") f.combat.attacker=89;
    f.step(300000);
    f.step(301000);
    assert.equal(uses,mode==="dry"?1:0,mode);
    if (mode==="dry") {
      assert.equal(f.memory.pending.kind,"recall");
      assert.equal(f.memory.cooldown.recall,1200000);
      assert.ok(!f.events.some(e=>e.type==="confirmed"));
    }
  }
});

test("return after death uses only nearby successful outdoor history until another gain",()=>{
  for (const recovered of [true,false]) {
    const f=scene({1:guideNpc()});
    const pose=f.h.snap.pose;
    f.c.now=5000;
    f.c.award({pose:{...pose,x:101},gain:40,creatureLevel:23});
    f.memory.lossAt=recovered?null:400000;
    f.step(401000);
    if (recovered) assert.equal(f.c.goal.kind,"talk");
    else {
      assert.ok(["scout","revisit"].includes(f.c.goal.kind));
      assert.ok(f.events.some(e=>e.type==="decision" && e.field));
    }
  }
});

test("retreat can supersede wedged movement and a pending kit without reversing through a pursuer",()=>{
  const rows={}, f=scene(rows);
  let recovering=true, releases=0;
  f.c.bot.kernel.unwedge={active:()=>recovering,cancel:()=>{recovering=false; releases++;}};
  f.tick(0);
  f.h.snap.pose.x+=34;
  rows[1]={name:"1",wcid:433,flags:20,level:20,distance:-4};
  f.c.stats.vitals[1].current=33;
  f.memory.pending={kind:"heal",key:"heal:90",item:90,count:5,kit:true,vital:1,before:33,sent:400};
  f.combat.attacker=1;
  f.step(600);
  assert.equal(releases,1);
  assert.equal(f.c.goal.kind,"scout");
  assert.ok(Math.cos(f.c.goal.bearing)>=-1e-6);
  assert.equal(f.c.bot.router.state,"WALK");
  assert.equal(f.memory.pending.kind,"heal");
  assert.equal(f.calls.length,0);
  const {x,y,z,objCellId}=f.c.goal;
  Object.assign(f.h.snap.pose,{objCellId,x,y,z});
  f.c.bot.router.state="DONE";
  f.step(6000);
  f.step(6600);
  assert.equal(f.c.goal?.kind,"scout");
  assert.equal(releases,1);
});

test("nearby pressure releases a recovery walk and idle loot without interrupting transfers",()=>{
  for (const mode of ["active","idle","distant","reserved","transfer","pinned","other"]) {
    let cancelled=0;
    const calls=[];
    const loot={enabled:true,state:"APPROACH",pendingItem:mode==="transfer"?8:null,
      reservePickup:mode==="reserved"?{}:null,yieldForRetreat:owns=>{
        calls.push(owns);loot.state="SCAN";return "APPROACH";
      }};
    const rows={1:{name:"1",flags:20,wcid:31,level:20,distance:mode==="distant"?20:4}};
    const f=scene(rows,[],freshMemory(7),loot);
    const kernel=f.c.bot.kernel;
    kernel.action=mode==="other"?"Progression":"Loot";
    kernel.unwedge={active:()=>!cancelled,cancel:()=>++cancelled};
    if (mode!=="idle") f.combat.attacker=1;
    if (mode==="pinned") f.combat.locked=1;
    f.c.stats.vitals[1].current=77;
    f.tick(500);
    const close=!["idle","distant"].includes(mode);
    assert.equal(loot.deferNewCorpses,close,mode);
    assert.equal(cancelled,Number(close),mode);
    assert.deepEqual(calls,close && !["transfer","reserved"].includes(mode)?[mode==="active"]:[],mode);
    f.combat.attacker=undefined;
    f.tick(800);
    assert.equal(loot.deferNewCorpses,false);
  }
});

test("an estimated pursuer can prompt one appraisal during rest, never an unmeasured counterattack",()=>{
  for (const mode of ["clear","strong","crowd","far","wrong","quiet","hurt","drained","walking"]) {
    const rows={}, f=scene(rows);
    const {c,combat,memory,ids}=f;
    c.stats.vitals[3].current=mode==="walking"?90:32;
    f.tick(0);
    c.stats.vitals[1].current=mode==="hurt"?78:86;
    c.stats.vitals[3].current=mode==="drained"?51:65;
    memory.types[98]={level:21,at:0};
    rows[1]={name:"1",flags:20,wcid:98,distance:mode==="far"?6:2};
    if (mode==="crowd") rows[2]={...rows[1],name:"2",distance:9};
    if (mode!=="quiet") combat.attacker=mode==="wrong"?2:1;
    f.tick(600);
    f.tick(1550);
    const check=mode==="clear" || mode==="strong";
    assert.deepEqual(ids,check?[1]:[],mode);
    if (!check) continue;
    assert.equal(combat.allowTarget(1,2),false);
    rows[1].level=mode==="strong"?34:21;
    f.tick(2200);
    assert.equal(combat.allowTarget(1,2),mode==="clear");
    assert.deepEqual(ids,[1]);
  }
});

test("recovery allows only a close solitary measured attacker with adequate reserves",()=>{
  for (const mode of ["counter","waiting","crowd","far","hurt","drained","estimate","strong","other","pending","fleeing"]) {
    const rows={}, f=scene(rows);
    const {c,combat}=f;
    c.stats.vitals[3].current=32;
    f.tick(0);
    c.stats.vitals[1].current=mode==="hurt"?78:86;
    c.stats.vitals[3].current=mode==="drained"?51:65;
    const distance=mode==="far"?6:2;
    rows[1]={name:"1",flags:20,wcid:98,level:mode==="strong"?34:21,distance};
    if (mode==="estimate") {
      f.memory.types[98]={level:21,at:0};
      delete rows[1].level;
    }
    if (mode==="crowd") rows[2]={...rows[1],distance:9,name:"2"};
    if (mode!=="waiting") combat.attacker=mode==="other"?2:1;
    if (mode==="fleeing") {
      c.stats.vitals[1].current=48;
      f.tick(400);
      c.stats.vitals[1].current=86;
    }
    f.tick(600);
    if (mode==="pending") f.memory.pending={kind:"heal"};
    assert.equal(combat.allowTarget(1,distance),mode==="counter",mode);
    if (mode==="counter") {
      combat.locked=1;
      f.tick(900);
      assert.ok(f.events.some(e=>e.type==="field-lock" && e.recovering));
      combat.locked=combat.attacker=undefined;
      f.tick(1200);
      assert.equal(combat.allowTarget(1,distance),false);
    }
  }
});

test("outdoor recovery can defend in a crowd only after a stationary failed retreat",()=>{
  for (const mode of ["defend","estimated","distant","wrong","too strong","hurt","drained","pending",
    "timeout","incomplete","moved back","no attack","expired","escaped","lost contact","changed","arrived","interior"]) {
    const rows={1:{name:"1",flags:20,wcid:31,level:15,distance:1},
      2:{name:"2",flags:20,wcid:32,level:mode==="too strong"?34:18,distance:mode==="distant"?3.5:2}};
    const f=scene(rows), {c,combat,h,memory,events,ids}=f;
    const pose=h.snap.pose;
    if (mode==="estimated") {
      memory.types[32]={level:18,at:0};
      delete rows[2].level;
    }
    combat.attacker=mode==="wrong"?3:2;
    c.stats.vitals[1].current=49;
    f.step(1000);
    assert.equal(c.bot.router.state,"WALK",mode);
    c.stats.vitals[1].current=mode==="hurt"?66:82;
    c.stats.vitals[3].current=mode==="drained"?25:43;
    if (mode==="moved back") {
      pose.x+=3;
      f.tick(2000);
      pose.x-=3;
    }
    if (mode!=="timeout") for (const ms of [5300,9600]) f.step(ms);
    if (!["timeout","incomplete"].includes(mode)) for (const ms of [13900,14400]) f.step(ms);
    assert.equal(combat.allowTarget(2,2),false,mode);
    if (mode==="no attack") combat.attacker=undefined;
    if (mode==="interior") pose.objCellId=0x32120103;
    f.tick(16100);
    const blocked=!["timeout","incomplete","moved back","no attack","interior"].includes(mode);
    assert.equal(!!events.find(e=>e.type==="retreat-end")?.blocked,blocked,mode);
    if (mode==="escaped") pose.x+=2;
    if (mode==="lost contact") combat.attacker=undefined;
    if (mode==="arrived") c.arrived(pose.objCellId);
    f.tick(mode==="expired"?47000:16800);
    if (mode==="lost contact") combat.attacker=2;
    if (mode==="pending") memory.pending={kind:"heal"};
    if (mode==="changed") rows[2].wcid=33;
    assert.equal(combat.allowTarget(1,1),false,mode);
    assert.equal(combat.allowTarget(2,rows[2].distance),mode==="defend",mode);
    if (mode==="defend") {
      combat.locked=2;
      f.tick(17400);
      assert.ok(events.some(e=>e.type==="field-lock" && e.cornered && e.recovering));
    }
    if (mode==="estimated") {
      f.tick(17600);
      assert.deepEqual(ids,[2]);
      rows[2].level=18;
      f.tick(18300);
      assert.equal(combat.allowTarget(2,2),true);
    }
  }
});

test("an assessed target can still cause an early retreat when losing on health",()=>{
  for (const winning of [true,false]) {
    const rows={1:{type:77,distance:2,health:1,level:22}};
    const f=assessmentFixture(rows);
    f.combat.locked=1;
    f.tick(0);
    f.c.stats.vitals[1].current=63;
    rows[1].health=winning?.2:.95;
    f.tick(1000);
    assert.equal(f.retreated(),!winning);
  }
});

test("open ground cannot license a pull into a visible group or a walk through it",()=>{
  for (const mode of ["cluster","pair","behind","far","onward","locked","defence","new","near edge","near pair"]) {
    const row=(n,distance)=>({name:String(n),flags:20,wcid:600+n,level:22,distance});
    const rows={1:row(1,mode.startsWith("near")?10:mode==="far" || mode==="onward"?40:mode==="defence"?3:21)};
    if (mode!=="new") {
      const d=mode==="behind"?-30:mode==="far"?40:mode==="onward"?14:rows[1].distance;
      rows[2]=row(2,d+(mode.startsWith("near")?5:2));
      if (mode!=="pair" && mode!=="near pair") rows[3]=row(3,d+4);
      if (["behind","onward"].includes(mode)) rows[4]=row(4,d+5);
    }
    const f=scene(rows);
    f.memory.bearing=0;
    if (mode==="locked") f.combat.locked=1;
    if (mode==="defence") f.combat.attacker=1;
    f.step(500);
    assert.equal(f.combat.allowTarget(1,rows[1].distance),
      ["pair","behind","locked","defence","new","near pair"].includes(mode),mode);
    if (["cluster","far","onward","near edge"].includes(mode)) {
      assert.equal(f.c.goal.kind,"scout",mode);
      const angle=f.c.goal.bearing;
      assert.ok(Math.cos(angle)<=0 || Math.abs(Math.sin(angle))*(mode==="onward"?16:rows[1].distance)>=14,mode);
    }
    if (mode==="new") {
      assert.equal(f.c.goal.kind,"hunt");
      rows[2]=row(2,23);rows[3]=row(3,25);
      f.step(1100);
      assert.equal(f.combat.allowTarget(1,21),false);
      assert.equal(f.c.goal,undefined);
      assert.ok(f.events.some(e=>e.type==="outcome" && e.outcome==="unsafe"));
      delete rows[3];f.tick(1700);
      assert.equal(f.combat.allowTarget(1,21),true);
    }
  }
});

test("a newly visible group changes an optional scout leg without suppressing close defence",()=>{
  const rows={}, f=scene(rows);
  f.memory.bearing=0;
  f.step(500);
  const g=f.c.goal;
  assert.equal(g.kind,"scout");
  const {pose}=f.h.snap;
  f.h.TryGetObjectPosition=id=>({...pose,x:pose.x+(17+id)*Math.cos(g.bearing),y:pose.y+(17+id)*Math.sin(g.bearing)});
  for (let n=1;n<=3;n++) rows[n]={name:String(n),flags:20,wcid:800+n,level:22};
  f.step(1000);
  assert.equal(f.c.goal,undefined);
  f.step(1500);
  assert.equal(f.c.goal.kind,"scout");
  assert.ok(Math.cos(f.c.goal.bearing-g.bearing)<.8);
});

test("a lone threat discovered during an outdoor step can change a free walk without blocking withdrawal",()=>{
  for (const mode of ["scout","revisit","hunt","estimated","warning","behind","offset",
      "underground","unknown","level","return","work","shelter","out of range"]) {
    const rows={}, f=scene(rows);
    const pose=f.h.snap.pose;
    Object.assign(pose,{x:80,y:80});
    f.memory.bearing=0;
    f.step(500);
    const g=f.c.goal,theta=g.bearing;
    assert.equal(g.kind,"scout");
    assert.equal(f.c.bot.router.state,"WALK");
    const at=(d,s=0)=>({...pose,x:pose.x+d*Math.cos(theta)-s*Math.sin(theta),
      y:pose.y+d*Math.sin(theta)+s*Math.cos(theta)});
    rows[7]={flags:20,name:"Stone",wcid:722,level:mode==="estimated" || mode==="unknown"?0:
      mode==="level" || mode==="warning"?24:60};
    if (mode==="estimated") f.memory.types[722]={level:60,at:0};
    if (mode==="warning") f.memory.cooldown["risk:722"]=15000;
    const threat=at(mode==="behind"?-8:mode==="out of range"?g.distance+17:18,mode==="offset"?18:0);
    if (mode==="underground") threat.objCellId=0x32120105;
    f.h.TryGetObjectPosition=id=>id===7?threat:at(g.distance);
    if (mode==="hunt") {
      rows[9]={flags:20,name:"Flint",wcid:724,level:22};
      Object.assign(g,{kind:"hunt",guid:9,wcid:724});
    }
    if (mode==="revisit") g.kind="revisit";
    if (mode==="work") g.interaction=true;
    if (mode==="shelter") g.refuge=true;
    if (mode==="return") g.returnPortal="observed";
    f.step(1100);
    const abort=["scout","revisit","hunt","estimated","warning"].includes(mode);
    const interrupted=f.events.find(e=>e.type==="outcome" && e.key===g.key);
    if (mode==="return" || mode==="work") {
      // Missing links and interactions have their own resolution.
      assert.equal(interrupted?.outcome,"lost");
      continue;
    }
    assert.equal(interrupted?.outcome,abort?"unsafe":undefined,mode);
    if (!abort) {assert.equal(f.c.goal,g,mode);continue;}
    assert.equal(interrupted.reason,"hazard");
    assert.equal(f.c.bot.router.state,"IDLE");
    assert.equal(f.c.goal,undefined);
    assert.equal(f.memory.metrics.deaths,0);
  }
});

test("a new threat is checked against the current outdoor detour and leaves an active defense alone",()=>{
  for (const mode of ["detour","destination","locked","second leg","unknown range"]) {
    const rows={},f=scene(rows),{pose}=f.h.snap;
    Object.assign(pose,{x:90,y:90});
    f.step(500);
    const g=f.c.goal,{router}=f.c.bot;
    const at=(d,a)=>({...pose,x:pose.x+d*Math.cos(a),y:pose.y+d*Math.sin(a)});
    const detour=g.bearing+Math.PI/2;
    const via=at(32,detour);
    const next={lb:pose.objCellId,x:via.x,y:via.y,z:via.z};
    router.route=mode==="unknown range"?[]:[next,...router.route];
    rows[8]={flags:20,wcid:825,level:50,name:"Test"};
    if (mode==="locked") f.combat.locked=12;
    f.h.TryGetObjectPosition=()=>at(21,["destination","unknown range","second leg"].includes(mode)?g.bearing:detour);
    f.step(1100);
    if (mode==="detour" || mode==="unknown range") assert.equal(f.c.goal,undefined,mode);
    else assert.equal(f.c.goal,g,mode);
    if (mode==="second leg") {
      router.leg=1;
      f.step(1700);
      assert.equal(f.c.goal,undefined);
    }
  }
});
test("an already scored crossing cannot force a cycle of stops in all directions",()=>{
  const rows={},f=scene(rows),{pose}=f.h.snap;
  Object.assign(pose,{x:90,y:90});
  for (let i=1;i<=12;i++) rows[i]={flags:20,wcid:880+i,level:60,name:String(i)};
  f.h.TryGetObjectPosition=id=>({...pose,x:pose.x+10*Math.cos(id*Math.PI/6),y:pose.y+10*Math.sin(id*Math.PI/6)});
  f.step(500);
  const g=f.c.goal;
  assert.equal(g?.kind,"scout");
  assert.ok(g.hazard);
  f.step(1100);
  assert.equal(f.c.goal,g);
  assert.equal(f.c.bot.router.state,"WALK");
  assert.ok(!f.events.some(e=>e.type==="outcome"));
});

test("a nearby win does not license a route past a stronger opponent",()=>{
  const rows={1:{...guideNpc(),flags:20,distance:19,level:80},
    2:{...guideNpc(),wcid:333,flags:20,distance:40,level:24}};
  const f=scene(rows);
  f.memory.bearing=0;
  f.step(500);
  assert.equal(f.c.goal.kind,"scout");
  assert.ok(Math.cos(f.c.goal.bearing)<.7);
  assert.equal(f.combat.allowTarget(1,19),false);
});

test("urgent retreat care keeps the current route and waits for peace, readiness and a receipt",()=>{
  const kit={guid:93,wcid:94,itemType:0x400000,stackSize:1,equipMask:0};
  const rows={1:{name:"1",flags:20,wcid:433,level:20,distance:4}};
  const f=scene(rows,[kit]), {c,h,combat}=f, hp=c.stats.vitals[1];
  let mode=2, busy=false, charges=10, changes=0, used=0, cancels=0;
  h.GetPlayerId=()=>91;
  h.GetBusyState=()=>busy;
  h.GetCurrentCombatMode=()=>mode;
  h.ChangeCombatMode=value=>{assert.equal(value,1);changes++;};
  h.TryGetObjectIntProperty=(g,k)=>k===1?(g===93?kit.itemType:16):g===93 && k===92?charges:undefined;
  h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{Structure:10},floats:{HealkitMod:1}}});
  h.UseItemOnTarget=(id,who)=>{assert.deepEqual([id,who],[93,91]);return !!++used;};
  hp.current=39;
  combat.attacker=1;
  f.step(500);
  assert.equal(changes,1);
  assert.equal(c.bot.router.state,"WALK");
  const path=c.bot.router.route;
  c.bot.router.cancel=()=>{cancels++;};
  f.step(1800);
  mode=1; busy=true;
  f.step(2100);
  assert.equal(used,0);
  busy=false;
  f.step(2400);
  assert.equal(used,1);
  assert.equal(f.memory.pending.retreat,true);
  f.step(3000);
  hp.current=55;
  f.step(3300);
  assert.equal(f.memory.pending.count,10);
  charges--;
  f.step(3600);
  assert.equal(f.memory.pending,null);
  assert.equal(f.memory.metrics.recoveries,1);
  assert.equal(cancels,0);
  assert.equal(c.bot.router.route,path);
  assert.equal(used,1);
  hp.current=63;
  f.step(7600);
  assert.equal(used,1);
});

test("healing needs both a vital gain and evidence of a spent charge even with a stale appraisal",()=>{
  const kit={guid:93,wcid:94,itemType:0x400000,stackSize:1,equipMask:0};
  const f=scene({},[kit]);
  const hp=f.c.stats.vitals[1];
  let charges=10, used=0;
  f.h.GetPlayerId=()=>91;
  f.h.TryGetObjectIntProperty=(id,k)=>k===92?charges:k===1?kit.itemType:undefined;
  f.h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{Structure:10},floats:{HealkitMod:1}}});
  f.h.UseItemOnTarget=()=>!!++used;
  hp.current=62;
  f.step(500);
  assert.equal(f.memory.pending.count,10);
  hp.current=95;
  f.step(2100);
  assert.equal(f.memory.pending.kind,"heal");
  assert.deepEqual(f.ids,[93]);
  charges--;
  f.step(2700);
  assert.equal(f.memory.pending,null);
  assert.equal(f.memory.metrics.recoveries,1);
  assert.equal(f.c.pack().kitUses,9);
  assert.equal(used,1);
});

test("pack filtering waits for appraisals, preserves requests, and keeps only useful ordinary drops",()=>{
  const loot={enabled:true,state:"SCAN"};
  const worn={guid:8,wcid:99,itemType:2,validLocations:512,equipMask:512,stackSize:1};
  const f=scene({},[worn],freshMemory(312),loot);
  let room=25, armor, kind=2;
  f.h.TryGetPackRoom=()=>({freeItemSlots:room});
  f.h.TryGetObjectWcid=g=>g===8?99:232;
  f.h.TryGetObjectName=g=>g===8?"Old Plate":"Cloud Shard";
  f.h.TryGetObjectIntProperty=(g,k)=>k===1?(g===8?2:kind):undefined;
  f.h.TryGetObjectAppraisal=g=>g===8 || armor!=null ? {guid:g,identifySuccess:true,
    properties:{ints:{9:512,28:g===8?75:armor,89:2,90:100}}}:null;
  f.step(1000);
  assert.equal(loot.classify(9),"pending");
  assert.equal(loot.allowPickup(9),false);
  armor=55;
  assert.equal(loot.classify(9),"skip");
  armor=100;
  assert.equal(loot.classify(9),"pickup");
  room=11;
  assert.equal(loot.allowPickup(9),false);
  kind=32;
  assert.equal(loot.classify(9),"pickup");
  room=6;
  assert.equal(loot.classify(9),"skip");
  kind=128;
  const model=f.c.interactions.model;
  model.talk({id:"10",requested:true},{...f.h.snap.pose,wcid:10},"request",[],[]);
  model.bind("10",232);
  assert.equal(loot.allowPickup(9),true);
  room=3;
  assert.equal(loot.allowPickup(9),false);
  loot._ownCorpse=true;
  assert.equal(loot.classify(9),undefined);
  f.c.detach();
  assert.equal(loot.classify,undefined);
});

test("interrupted field walks learn from their first lock alone, in play and on journal replay",t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec("CREATE TABLE events(seq INTEGER PRIMARY KEY,type TEXT,data TEXT)");
  const write=db.prepare("INSERT INTO events(type,data) VALUES (?,?)");
  const model=newExperience(), results=[];
  const observe=observer(model,e=>results.push(e));
  let start=0;
  function send(type,delay,fields={}) {
    const e={at:start+delay,...fields};
    write.run(type,JSON.stringify(e));
    observe(type,e);
  }
  function trip(kind,mode) {
    start+=40000;
    const initial=results.length;
    send("session",0,{variant:mode==="other"?"other":"player"});
    send("decision",100,{key:"walk",kind,objCellId:0x41230001,distance:34});
    send("outcome",4100,{key:"walk",kind,outcome:"contact"});
    if (mode!=="other") assert.equal(results.length,initial);
    if (mode!=="absent") send("field-lock",mode==="later"?4200:4100,{wcid:44});
    if (mode==="switch") send("field-lock",5200,{wcid:45});
    if (["death","retreat","session","arrival","decision"].includes(mode)) send(mode,5300);
    send("xp",5400,{gain:22});
    send("combat-yield",mode==="late"?30101:30100,{wcid:mode==="wrong"?45:44,gain:22});
    send("combat-yield",30101,{wcid:44,gain:22});
    if (["session","arrival"].includes(mode)) assert.equal(results.length,initial);
    else {
      assert.equal(results.length,initial+1);
      assert.equal(results.at(-1).reward,mode==="paired"?1:0,mode);
    }
  }
  for (const mode of ["paired","other","later","absent","switch","death","retreat","decision",
    "session","arrival","late","wrong"]) trip("revisit",mode);
  trip("scout","paired");
  assert.equal(model.hits,2);
  assert.deepEqual(evaluate(db).model,model);
});

function armorScene(inventory,memory) {
  const f=scene({},inventory,memory);
  f.h.TryGetPackRoom=()=>({freeItemSlots:10,main:{free:2}});
  f.h.TryGetObjectAppraisal=guid=>{
    const row=inventory.find(i=>i.guid===guid);
    if (!row || row.unknown) return;
    return {guid,identifySuccess:true,properties:{ints:{9:row.validLocations,28:row.armor}}};
  };
  f.h.SetWielded=(guid,mask)=>!!f.calls.push(["equip",guid,mask]);
  f.h.UnwieldItem=guid=>!!f.calls.push(["unwear",guid]);
  return f;
}
const trialArmor=()=>[1,2].map((guid,i)=>({guid,wcid:890+guid,flags:0,itemType:2,stackSize:1,
  name:"Glass Cuff",validLocations:512,armor:60+20*i,equipMask:i?0:512}));

test("a rejected occupied slot can be upgraded only after the exact old piece reaches the pack",()=>{
  const items=trialArmor(),f=armorScene(items);
  f.step(5000);
  assert.deepEqual(f.calls,[["equip",2,512]]);
  f.memory.pending.refused=true;
  f.step(5500);
  assert.deepEqual(f.calls.at(-1),["unwear",1]);
  f.step(6100);
  assert.equal(f.calls.length,2);
  items[0].equipMask=0;
  f.step(6700);
  assert.deepEqual(f.calls.at(-1),["equip",2,512]);
  assert.equal(f.memory.pending.change,"replace");
  f.step(7300);
  assert.equal(f.calls.length,3);
  items[1].equipMask=512;
  f.step(7900);
  assert.equal(f.memory.armorTrial,undefined);
  assert.ok(f.events.some(e=>e.type==="armor-end" && e.reason==="equipped"));
});

test("armor replacement preserves current coverage through a refusal, interruption or missing replacement",()=>{
  for (const mode of ["rejected","restart","lost","reused","different","new requirement","restore retry"]) {
    const items=trialArmor();
    let f=armorScene(items);
    f.step(5000);
    f.memory.pending.refused=true;
    f.step(5500);
    assert.equal(f.memory.pending.kind,"unwear");
    items[0].equipMask=0;
    if (mode==="restart") f=armorScene(items,structuredClone(f.memory));
    if (mode==="lost") items.pop();
    if (mode==="reused") items[1].wcid++;
    if (mode==="new requirement") items[1].attuned=true;
    if (mode==="different") items.push({...items[0],guid:3,wcid:996,equipMask:512});
    f.step(6200);
    if (mode==="different") {
      assert.equal(f.calls.length,2);
      assert.equal(f.memory.armorTrial,undefined);
      continue;
    }
    if (["rejected","restore retry"].includes(mode)) {
      assert.equal(f.memory.pending.change,"replace");
      f.memory.pending.refused=true;
      f.step(6800);
    }
    assert.equal(f.memory.pending.change,"restore",mode);
    assert.deepEqual(f.calls.at(-1),["equip",1,512]);
    if (mode==="restore retry") {
      const count=f.calls.length;
      f.memory.pending.refused=true;
      f.step(7400);
      assert.equal(f.calls.length,count);
      f.step(10500);
      assert.equal(f.calls.length,count+1);
      assert.equal(f.memory.pending.change,"restore");
    }
    items[0].equipMask=512;
    f.step(11100);
    assert.equal(f.memory.armorTrial,undefined);
    assert.ok(f.events.some(e=>e.type==="armor-end" && e.reason==="restored"));
  }
});

test("no armor removal on a timeout, full main pack, low reserves, threats or special gear",()=>{
  for (const mode of ["timeout","full","low","threat","protected","unknown","refusal"]) {
    const items=trialArmor(),f=armorScene(items);
    f.step(5000);
    if (mode!=="timeout") f.memory.pending.refused=true;
    if (mode==="protected") items[1].attuned=true;
    if (mode==="unknown") items[0].unknown=true;
    if (mode==="full") f.h.TryGetPackRoom=()=>({freeItemSlots:8,main:{free:0}});
    if (mode==="low") f.c.stats.vitals[1].current=82;
    if (mode==="threat") f.combat.attacker=20;
    f.step(9000);
    const check=f.events.find(e=>e.type==="armor-check");
    if (mode==="protected") assert.equal(check.candidate,"protected");
    if (mode==="unknown") assert.equal(check.worn,"unknown");
    if (mode==="refusal") {
      assert.equal(f.memory.pending.kind,"unwear");
      f.memory.pending.refused=true;
      f.step(10000);
      assert.equal(f.memory.armorTrial,undefined);
      assert.equal(f.calls.length,2);
    } else assert.deepEqual(f.calls,[["equip",2,512]],mode);
    assert.equal(items[0].equipMask,512);
  }
});

test("a full main pack only permits a confirmed internal move to a verified personal side pack",()=>{
  for (const mode of ["missing","full","denied","wrong","ok"]) {
    const items=trialArmor(), f=armorScene(items);
    items[1].containerId=0;
    if (mode!=="missing") items.push({guid:500,wcid:401,containerId:0,requiresBackpackSlot:true,
      itemsCapacity:6,itemType:512,equipMask:0});
    let free=0;
    f.h.TryGetPackRoom=()=>({freeItemSlots:9,main:{free},packs:[{guid:500,free:mode==="full"?0:3}]});
    f.h.MoveItemToContainer=(...args)=>!!f.calls.push(["pack",...args]);
    f.step(5000);
    f.memory.pending.refused=true;
    f.step(5600);
    if (["missing","full"].includes(mode)) {
      assert.equal(f.calls.length,1);
      continue;
    }
    assert.deepEqual(f.calls.at(-1),["pack",2,500,0]);
    if (mode==="denied") f.memory.pending.refused=true;
    items[1].containerId=mode==="ok"?500:600;
    free=1;
    f.step(6200);
    if (mode==="ok") assert.deepEqual(f.calls.at(-1),["unwear",1]);
    else {
      f.step(10100);
      assert.equal(f.calls.length,2);
      assert.equal(f.memory.armorTrial,undefined);
    }
  }
});

test("protected spares cannot block usable replacements or consume an occupied armor retry",()=>{
  for (const itemType of [2,4]) {
    const items=trialArmor().map(p=>({...p,itemType}));
    const protectedSpare={...items[1],guid:3,wcid:37,armor:230,attuned:true};
    items.push(protectedSpare);
    const f=armorScene(items);
    f.step(5000);
    assert.deepEqual(f.calls,[["equip",2,512]]);
    const g=armorScene([items[0],protectedSpare]);
    g.step(5000);
    assert.deepEqual(g.calls,[]);
    assert.equal(g.memory.cooldown["wear:512"],undefined);
    const empty=armorScene([protectedSpare]);
    empty.step(5000);
    assert.deepEqual(empty.calls,[["equip",3,512]]);
  }
});

test("an unrelated spare never hides an upgrade to another slot during a search",()=>{
  const loot={enabled:true,state:"SCAN"};
  const item=(guid,mask,armor,equipMask=0)=>({guid,wcid:guid+42,name:"Stone Shell",flags:0,
    itemType:2,validLocations:mask,armor,equipMask,stackSize:1});
  const worn=item(9,512,70,512), spare=item(10,1,210), drop=item(11,512,95);
  const f=scene({11:{...drop,distance:1}},[worn,spare],freshMemory(543),loot);
  f.h.TryGetObjectAppraisal=guid=>{
    const row=[worn,spare,drop].find(r=>r.guid===guid);
    return {guid,identifySuccess:true,properties:{ints:{9:row.validLocations,28:row.armor}}};
  };
  f.h.TryGetPackRoom=()=>({freeItemSlots:24});
  f.tick(5000);
  assert.equal(loot.classify(11),"pickup");
  spare.validLocations=512;
  f.tick(5500);
  assert.equal(loot.classify(11),"skip");
  spare.attuned=true;
  f.tick(5700);
  assert.equal(loot.classify(11),"pickup");
  const ordinary=f.h.TryGetObjectAppraisal;
  f.h.TryGetObjectAppraisal=g=>g===11?{...ordinary(g),spellBook:[11]}:ordinary(g);
  f.tick(5800);
  assert.equal(loot.classify(11),"skip");
  f.h.TryGetObjectAppraisal=ordinary;
  spare.validLocations=1;
  worn.attuned=true;
  f.tick(6000);
  assert.equal(loot.classify(11),"skip");
});

test("three unanswered opens briefly defer only older optional searches, without teaching a dry kill",t=>{
  let now=90000;
  t.mock.method(Date,"now",()=>now);
  for (const mode of ["silent","new","no time","fresh","one","refused","busy","picked","complete",
    "interrupted","bad clock","wanted","supply","hurt","drained","arrived","died"]) {
    const loot={enabled:true,state:"SCAN"}, f=scene({},[],freshMemory(46),loot);
    const {c,memory,events}=f;
    f.tick(5000);
    c.pack=()=>({free:15,kitUses:mode==="supply"?5:21});
    const seenAt=mode==="new"?now-1000:mode==="fresh"?now+120:mode==="no time"?undefined:now-20000;
    const entry={seenAt};
    const check=()=>loot.allowSearch(8,entry);
    assert.equal(check(),true);
    const visit={outcome:"openFailed",taken:false,walkMs:500,openMs:18300,contentsMs:0,
      appraiseMs:0,confirmMs:0,uses:3,openTimeouts:3,appraisalTimeouts:0,pickupTimeouts:0};
    if (mode==="one") visit.uses=visit.openTimeouts=1;
    if (mode==="refused") visit.openTimeouts=2;
    if (mode==="busy") visit.uses=4;
    if (mode==="bad clock") visit.openMs=NaN;
    if (mode==="picked") visit.taken=true;
    if (["complete","interrupted"].includes(mode)) visit.outcome=mode;
    loot.onSearchTiming(visit);
    now+=600;
    c.now+=600;
    if (mode==="wanted") c.interactions.lootTask=()=>true;
    if (mode==="hurt") c.stats.vitals[1].current=78;
    if (mode==="drained") c.stats.vitals[3].current=50;
    if (mode==="arrived") c.arrived(f.h.snap.pose.objCellId);
    if (mode==="died") c.died();
    assert.equal(check(),mode!=="silent",mode);
    if (mode==="silent") {
      assert.equal(loot.allowSearch(9,{seenAt:now-24000}),false);
      assert.equal(loot.allowSearch(10,{seenAt:now}),true);
      assert.equal(events.filter(e=>e.type==="search-backoff").length,1);
      c.now+=60000;
      assert.equal(check(),true);
    }
    assert.equal(memory.discovery.searches,undefined);
  }
});

test("a silent group of ordinary drops costs one open cycle and a later drop stays eligible",t=>{
  let now=100000;
  t.mock.method(Date,"now",()=>now);
  const pose={objCellId:0x32120001,x:10,y:10,z:1}, visible=[21,22,23,24,25], opened=[];
  const h={TryGetPlayerPose:()=>pose,TryGetObjectPosition:()=>pose,NearbyGuids:()=>visible,
    TryGetObjectWcid:()=>21,GetPlayerId:()=>1,TryGetObjectName:g=>g===1?"Tester":"Corpse of Amber Quill",
    TryGetObjectStringProperty:()=>"Killed by Tester.",RequestId:()=>{},GetGroundContainerId:()=>0,
    GetContainerContents:()=>[],GetBusyState:()=>0,IsPlayerReady:()=>true,UseObject:g=>!!opened.push(g)};
  const loot=new RynthLootLoop(h,{log:()=>{}});
  const {c,memory,events}=scene({},[],freshMemory(920),loot);
  c.pack=()=>({free:14,kitUses:18});
  const tick=()=>{
    now+=100;
    c.now=now-100000;
    loot.tick();
  };
  for (let i=0;i<220;i++) tick();
  assert.deepEqual(opened,[21,21,21]);
  assert.equal(loot.state,"SCAN");
  assert.equal(memory.encounters.searchTimes.openFailed.openTimeouts,3);
  assert.equal(events.filter(e=>e.type==="search-backoff").length,1);
  assert.equal(memory.discovery.searches,undefined);
  visible.push(26);
  tick();
  assert.deepEqual(opened,[21,21,21,26]);
});

test("older ordinary searches do not interrupt walks unless close, needed or following a fresh kill",()=>{
  const loot={enabled:true,state:"SCAN"}, f=scene({},[],freshMemory(458),loot);
  let kits=20, dist=23;
  f.c.pack=()=>({free:21,kitUses:kits});
  const {pose}=f.h.snap;
  f.h.TryGetObjectPosition=()=>({...pose,x:pose.x+dist});
  const entry={};
  const allowed=()=>loot.allowSearch(87,entry);
  f.step(1000);
  assert.equal(allowed(),true);
  f.c.finish("success");
  f.step(100000);
  assert.ok(f.c.goal.moving);
  assert.equal(allowed(),false);
  assert.equal(allowed(),false);
  assert.equal(f.events.filter(e=>e.type==="search-deferred").length,1);
  dist=3;
  assert.equal(allowed(),true);
  dist=20; kits=4;
  assert.equal(allowed(),true);
  kits=20;
  f.c.interactions.model.kill(undefined,false);
  assert.equal(allowed(),true);
  f.c.now+=12100;
  assert.equal(allowed(),false);
  const prior=f.c.interactions.lootTask;
  f.c.interactions.lootTask=()=>true;
  assert.equal(allowed(),true);
  f.c.interactions.lootTask=prior;
  f.c.goal=undefined;
  assert.equal(allowed(),true);
  assert.deepEqual(Object.keys(f.memory.discovery.searches || {}),[]);
});

test("completed searches teach bounded sampling and live needs override a skipped visit",()=>{
  const loot={enabled:true,state:"SCAN"};
  const f=scene({},[],freshMemory(493),loot);
  const model=f.c.interactions.model;
  let kits=22,guid=80,at=0;
  f.c.pack=()=>({free:22,kitUses:kits});
  const pose=f.h.snap.pose;
  f.h.TryGetObjectPosition=()=>pose;
  f.h.TryGetObjectName=()=>"Cache of Amber Quill";
  f.h.TryGetObjectInstanceIdProperty=()=>guid;
  function next({single=true,objective=false,wcid=247,mismatch=false}={}) {
    f.c.now=at+=16000;
    const entry={};
    model.kill({...pose,label:"amber quill",wcid,at,guid:++guid},single,objective);
    if (mismatch) guid++;
    return entry;
  }
  const search=e=>loot.allowSearch(guid+100,e);
  for (let i=1;i<=4;i++) {
    assert.ok(search(next())); // interrupted approach
    const e=next();
    assert.ok(search(e));
    loot.onSearchComplete(e,false);
    loot.onSearchComplete(e,false);
    assert.equal(f.memory.discovery.searches[247].dry,i);
  }
  for (const opts of [{single:false},{objective:true},{wcid:248},{mismatch:true}])
    assert.ok(search(next(opts)));
  const first=next();
  for (let i=0;i<6;i++) assert.equal(search(first),false);
  assert.equal(search(next()),false);
  const sample=next();
  assert.ok(search(sample));
  assert.equal(f.events.filter(e=>e.type==="search-skipped").length,2);
  loot.onSearchComplete(sample,false);
  const low=next();
  assert.equal(search(low),false);
  kits=4;
  assert.ok(search(low));
  loot.onSearchComplete(low,false);
  kits=22;
  const request=next();
  assert.equal(search(request),false);
  model.talk({id:"91",requested:true},{...pose,wcid:91},"request",[],[]);
  model.bind("91",247,true);
  assert.ok(search(request));
  loot.onSearchComplete(request,true);
  assert.equal(f.memory.discovery.searches[247].dry,0);
  f.c.detach();
  assert.equal(loot.allowSearch,undefined);
});

test("a cluster permits one unique search match but never teaches item sources from ambiguous kills",()=>{
  for (const mode of ["different","same","unknown","victim","older","objective"]) {
    const f=scene({}), model=f.c.interactions.model, pose=f.h.snap.pose;
    let released=0;
    f.h.TryGetObjectName=g=>g===13?"Cache of Amber Quill":"Storm Seed";
    f.h.TryGetObjectPosition=()=>pose;
    f.h.TryGetObjectInstanceIdProperty=()=>mode==="victim" && f.c.now>=81000?8:undefined;
    f.h.GetGroundContainerId=()=>13;
    f.h.GetContainerContents=()=>[333];
    f.h.TryGetObjectWcid=()=>700;
    const kill=(guid,at,label="amber quill",single=true,objective=false)=>{
      f.c.now=at;
      model.kill({guid,at,...pose,label,wcid:245},single,objective);
    };
    for (let i=1;i<=4;i++) {
      kill(9,i*15000);
      const entry={};
      assert.ok(model.search(13,entry,()=>2,()=>released++));
      model.searched(entry,false,false,true);
    }
    kill(7,81000,["different","objective"].includes(mode)?"sky bead":"amber quill",mode!=="unknown");
    kill(8,83000,mode==="older"?"sky bead":"amber quill",true,mode==="objective");
    const entry={},keep=model.search(13,entry,()=>2,()=>released++);
    assert.equal(keep,["same","unknown","objective"].includes(mode),mode);
    assert.equal(released,Number(["different","victim"].includes(mode)),mode);
    assert.ok(model.search(13,entry,()=>0,()=>released++));
    model.pickup(333,13,[]);
    model.observe([{guid:333,wcid:700}]);
    assert.deepEqual(f.memory.discovery.sources,{});
    assert.ok(model.search(13,{},()=>2,()=>released++));
  }
});

test("gear reserves reduce search frequency while a useful pickup resets the interval",()=>{
  const loot={enabled:true,state:"SCAN"};
  const f=scene({},[],freshMemory(312),loot);
  f.c.pack=()=>({free:9,kitUses:20});
  f.h.TryGetObjectPosition=()=>f.h.snap.pose;
  f.h.TryGetObjectName=()=>"Corpse of Jade Reed";
  const next=(i,taken=false)=>{
    const at=f.c.now=i*13000, entry={};
    f.c.interactions.model.kill({...f.h.snap.pose,at,wcid:615,guid:i,label:"jade reed"},true);
    const keep=loot.allowSearch(i+250,entry);
    if (keep) loot.onSearchComplete(entry,taken,taken);
    return keep;
  };
  for (let i=1;i<=4;i++) assert.ok(next(i));
  for (let i=5;i<=8;i++) assert.equal(next(i),false);
  assert.ok(next(9,true));
  assert.ok(next(10));
});

test("ordinary visit filtering preserves ownership, personal recovery, reserved searches, and rare finds",()=>{
  let corpse=0,desc,name,asked=0,done=0;
  const pose={objCellId:0x32120001,x:10,y:10,z:1};
  const h={TryGetPlayerPose:()=>pose,TryGetObjectPosition:()=>pose,NearbyGuids:()=>[corpse],
    TryGetObjectWcid:()=>21,GetPlayerId:()=>1,TryGetObjectName:g=>g===1?"Tester":name,
    TryGetObjectStringProperty:()=>desc,RequestId:()=>{},GetGroundContainerId:()=>corpse,
    GetContainerContents:()=>[],GetBusyState:()=>0,IsPlayerReady:()=>true,UseObject:()=>true};
  const loot=new RynthLootLoop(h,{log:()=>{}});
  loot.optFn=()=>false;
  loot.allowSearch=()=>{asked++;return false;};
  const visit=(d="Killed by Tester.",n="Corpse of Amber Quill")=>{
    corpse+=10; desc=d; name=n;
    return loot._findCorpse()?.guid;
  };
  assert.equal(visit("Killed by Stranger."),undefined);
  assert.equal(visit("Killed by Stranger.","Corpse of Tester"),corpse);
  assert.equal(visit("Killed by Tester. This corpse generated a rare item!"),corpse);
  loot.reservePickup={};
  assert.equal(visit(),corpse);
  loot.reservePickup=null;
  assert.equal(asked,0);
  assert.equal(visit(),undefined);
  assert.equal(asked,1);
  loot.allowSearch=()=>true;
  loot.onSearchComplete=(entry,taken,attempted)=>{
    assert.equal(taken,false);
    assert.equal(attempted,false);
    done++;
  };
  loot.tick();
  loot.tick();
  assert.equal(loot.state,"LOOT");
  assert.equal(done,0);
  loot._openedAt-=10000;
  loot.tick();
  assert.equal(loot.state,"SCAN");
  assert.equal(done,1);
});

test("training after a windfall waits for each receipt and yields after three ranks",()=>{
  const f=scene({}), calls=[];
  f.c.stats.unspentXp=10000;
  const hp=f.c.stats.vitals[1];
  Object.assign(hp,{ranks:2,nextCost:120});
  f.h.RaiseVital=(id,cost)=>!!calls.push([id,cost]);
  f.step(1000);
  f.step(1600);
  assert.deepEqual(calls,[[1,120]]);
  for (const at of [2100,2700,3400]) {
    f.c.stats.unspentXp-=hp.nextCost;
    hp.ranks++; hp.nextCost+=10;
    f.step(at);
  }
  assert.deepEqual(calls,[[1,120],[1,130],[1,140]]);
  assert.equal(f.memory.metrics.raises,3);
  assert.equal(f.c.goal.kind,"scout");
});

test("observed combat gain distinguishes equally safe peers without licensing risky targets",()=>{
  const f=scene({});
  f.c.now=5000;
  for (let i=0;i<4;i++) for (const [wcid,gain] of [[451,25],[452,300]])
    f.c.award({pose:f.h.snap.pose,wcid,creatureLevel:24,gain});
  const rows={1:{...guideNpc(),wcid:451,distance:31,flags:20,level:24},
    2:{...guideNpc(),wcid:452,distance:39,flags:20,level:24}};
  for (const [level,at,id] of [[24,11000,2],[60,11000,1],[24,3610000,1]]) {
    rows[2].level=level;
    // Separating the dangerous opponent leaves the other approach open.
    rows[2].distance=level===60?-39:39;
    const next=scene(rows,[],structuredClone(f.memory));
    next.step(at);
    assert.equal(next.c.goal.kind,"hunt");
    assert.equal(next.c.goal.guid,id);
    if (id===2) assert.ok(next.c.goal.payoff>0);
    assert.equal(next.c.interactions.model.payoff(999),0);
  }
  rows[2].level=60;
  const guarded=scene(rows,[],structuredClone(f.memory));
  guarded.step(11000);
  assert.equal(guarded.c.goal.kind,"scout"); // stronger foe eight metres past the target
});

function familiarField(rows={},count=16,level=15) {
  const f=scene(rows), pose=f.h.snap.pose;
  pose.x=45; pose.y=91;
  f.c.pack=()=>({free:16,kitUses:20});
  f.memory.bearing=0;
  for (let i=1;i<=count;i++) {
    f.c.now=i*21000;
    f.c.award({pose,wcid:318,gain:82,creatureLevel:level});
  }
  return f;
}

test("travel preparation waits for actual stamina and never delays urgent work",()=>{
  for (const mode of ["ready","stall","timeout","attacker","creature","reserves","absent","low"]) {
    const rows={}, f=familiarField(rows), vital=f.c.stats.vitals[3];
    vital.current=mode==="low"?47:60;
    if (mode==="absent") delete f.c.stats.vitals[3];
    f.step(337000);
    assert.equal(f.memory.discovery.outing,undefined,mode);
    if (mode==="low" || mode==="absent") {
      assert.equal(f.memory.cooldown.prepareTrip,undefined,mode);
      continue;
    }
    assert.equal(f.c.goal,undefined,mode);
    if (mode==="ready") {
      vital.current=65;
      f.step(342000);
      assert.equal(f.c.goal,undefined);
      vital.current=75;
      f.step(347000);
      assert.equal(f.c.goal.outing,"out");
    } else if (mode==="timeout") {
      for (const ms of [345000,353000,361000,368000]) {vital.current++;f.step(ms);}
    } else if (mode==="stall") {
      f.step(348000);
      assert.equal(f.c.goal.kind,"scout");
      f.c.finish("interrupted");
      f.step(349000);
      assert.ok(f.c.goal);
    } else {
      if (mode==="attacker") f.combat.attacker=8;
      if (mode==="creature") rows[8]={name:"8",wcid:318,flags:20,level:15,distance:5};
      if (mode==="reserves") f.c.pack=()=>({free:16,kitUses:3});
      f.step(339000);
      if (mode==="creature") assert.equal(f.c.goal?.kind,"hunt");
    }
    assert.equal(!!f.memory.discovery.outing,mode==="ready",mode);
    assert.deepEqual(f.events.filter(e=>e.type==="travel-ready").map(e=>e.reason),
      [({ready:"ready",stall:"stalled",timeout:"timeout"})[mode] || "interrupted"],mode);
  }
});

test("exploration needs a sustained run of outgrown fights, reserves and a free scouting decision",()=>{
  for (const mode of ["few","peer","unsafe","short","recovering","recent death","busy","ready"]) {
    const rows=mode==="unsafe"?{1:{flags:20,wcid:420,name:"Tall Glass",distance:40,level:81}}:
      mode==="busy"?{1:{flags:20,wcid:412,name:"Little Glass",distance:22,level:24}}:{};
    const f=familiarField(rows,mode==="few"?15:16,mode==="peer"?25:15);
    if (mode==="short") f.c.pack=()=>({free:16,kitUses:2});
    if (mode==="recovering") f.memory.lossAt=1000;
    if (mode==="recent death") f.memory.recentDeaths=[301000];
    f.h.snap.pose.x=90;
    f.step(337000);
    assert.equal(!!f.memory.discovery.outing,mode==="ready",mode);
    if (mode==="busy") assert.equal(f.c.goal.kind,"hunt");
    if (mode!=="ready") continue;
    assert.equal(f.c.goal.outing,"out");
    assert.ok(Math.cos(f.c.goal.bearing)>.5);
    f.c.finish("success");
    f.h.snap.pose.x=155;
    f.step(413000);
    assert.equal(f.c.goal.outing,"back");
    assert.ok(Math.cos(f.c.goal.bearing)<-.5);
    f.c.finish("success");
    f.h.snap.pose.x=72;
    f.step(425000);
    assert.equal(f.memory.discovery.outing,undefined);
    assert.ok(f.events.some(e=>e.type==="outing-end" && e.reason==="home"));
  }
});

test("a limited field search stays for repeated returns and gives up on danger or timeout",()=>{
  for (const mode of ["gains","distant","unsafe","expired","interrupted"]) {
    const f=familiarField(), model=f.c.interactions.model;
    f.step(337000);
    const t=f.memory.discovery.outing;
    assert.ok(t);
    f.h.snap.pose.x=mode==="distant"?362:163;
    f.c.now+=20000;
    model.earned(418,190,25);
    assert.equal(f.memory.discovery.outing,t);
    if (mode==="gains") model.earned(418,180,25);
    if (mode==="expired") f.c.now+=130001;
    if (mode==="interrupted") model.reset();
    const next=model.outing(null,true,mode==="unsafe");
    if (mode==="unsafe" || mode==="distant") assert.ok(next.back);
    else {
      assert.equal(next,undefined);
      assert.ok(f.memory.cooldown.outing>f.c.now);
      const end=f.events.find(e=>e.type==="outing-end");
      assert.equal(end.reason,mode==="gains"?"reward":mode);
    }
  }
});

test("two good payments cannot cancel a return triggered by trouble",()=>{
  for (const reason of ["group","health","hazard","retreat","dry","danger tile","ordinary"]) {
    const f=familiarField(), model=f.c.interactions.model;
    f.step(337000);
    const t=f.memory.discovery.outing;
    f.h.snap.pose.x=180;
    f.c.now+=reason==="dry"?91000:25000;
    if (reason==="retreat") model.caution();
    if (reason==="danger tile") f.memory.danger[tile(f.h.snap.pose)]=f.c.now+300000;
    const warning=["group","health","hazard"].includes(reason)?reason:false;
    model.outing(null,true,warning);
    model.earned(418,190,24);
    f.c.now+=6000;
    model.earned(418,180,23);
    const paid=f.events.some(e=>e.type==="outing-end" && e.reason==="reward");
    assert.equal(paid,reason==="ordinary",reason);
    assert.equal(t.total,370);
    if (reason==="ordinary") continue;
    assert.equal(model.outing(null,true,false),t);
    assert.equal(t.back,true,reason);
  }
});

test("repeated rewards can steer a search toward known ground but never issue a long walk",()=>{
  for (const mode of ["ready","danger","loss","single","thin","small","distant","peer","stale","unknown",
      "inside","equivalent","cooling","widening","dry","contact"]) {
    const f=familiarField(), pose=f.h.snap.pose, m=f.memory;
    const model=f.c.interactions.model;
    const cluster=[];
    for (let i=0;i<4;i++) {
      const cell=mode==="distant"?0x2c120001:mode==="inside"?0x30120221:0x30120001;
      const site={...pose,objCellId:cell,x:20+i*26,at:mode==="stale"?-3600000:300000,
        level:mode==="peer"?26:mode==="unknown"?undefined:13,
        kills:mode==="single"?40:mode==="thin"?2:5,xp:mode==="single"?3200:mode==="small"?50:410};
      m.sites[tile(site)]=site;
      cluster.push(site);
      if (mode==="danger") m.danger[tile(site)]=500000;
      if (mode==="single") break;
      if (mode==="equivalent") {
        const other={...site,objCellId:pose.objCellId,y:136};
        m.sites[tile(other)]=other;
      }
    }
    if (mode==="loss") {m.deathSite=cluster[0];m.recentDeaths=[-400000];}
    if (mode==="cooling") m.cooldown.priorField=400000;
    if (mode==="widening") m.discovery.range={at:300000,count:2};
    f.step(337000);
    const trip=m.discovery.outing;
    const selected=["ready","dry","contact"].includes(mode);
    assert.equal(!!trip?.toward,selected,mode);
    if (!selected) continue;
    assert.equal(trip.radius,480);
    assert.ok(m.cooldown.priorField>337000);
    assert.ok(f.events.some(e=>e.type==="outing-start" && e.support===20 && e.local===5));
    assert.equal(f.c.goal.kind,"scout");
    assert.ok(Math.cos(f.c.goal.bearing)<-.7);
    assert.ok(f.c.goal.distance<=55);
    if (mode==="contact") {
      pose.x+=80;
      m.danger[tile(trip.toward)]=600000;
      assert.ok(model.outing(null,true,false).back);
    } else if (mode==="dry") {
      f.c.now+=91000;
      pose.x+=80;
      assert.ok(model.outing(null,true,false).back);
    } else {
      Object.assign(pose,trip.toward);
      assert.equal(model.offCourse({...pose,x:pose.x+20,distance:20,wcid:318},15),false);
      for (let i=0;i<3;i++) {f.c.now+=9500;model.earned(418,82,15);}
      assert.equal(model.outing(null,true,false),undefined);
      assert.ok(f.events.some(e=>e.type==="outing-end" && e.reason==="settled"));
    }
  }
});

test("a wider search can orient to replicated higher pay without extending its own range",()=>{
  for (const mode of ["pay","single","equal","sparse","old","far","danger","near death","uncertain",
      "strong","separate","cooling","local","new area","initial","hurt"]) {
    const f=familiarField(), m=f.memory, model=f.c.interactions.model, pose=f.h.snap.pose;
    if (mode!=="initial") m.discovery.range={at:330000,count:2};
    const first={...pose,objCellId:mode==="far"?0x2e120001:0x30120001,x:37,
      xp:mode==="equal"?172:mode==="sparse"?145:290,kills:mode==="sparse"?1:2,
      at:mode==="old"?-6900000:-4000000,level:mode==="uncertain"?undefined:mode==="strong"?23:19};
    const second={...first,x:mode==="separate"?177:76,kills:1,xp:mode==="equal"?86:145};
    m.sites[tile(first)]=first;
    if (mode!=="single") m.sites[tile(second)]=second;
    if (mode==="danger") m.danger[tile(first)]=440000;
    if (mode==="near death") {
      m.deathSite={...first,x:first.x+170};
      m.recentDeaths=[-2000000];
    }
    if (mode==="cooling") m.cooldown.priorField=400000;
    if (mode==="local") {
      const site={...first,objCellId:pose.objCellId,y:37,kills:4,xp:600};
      m.sites[tile(site)]=site;
    }
    if (mode==="new area") m.discovery.range.at=-2800000;
    f.c.now=337000;
    const trip=model.outing(model.huntingGround(),true,mode==="hurt");
    if (mode==="hurt") {assert.equal(trip,undefined);continue;}
    assert.equal(trip.radius,["initial","new area"].includes(mode)?300:480,mode);
    assert.equal(!!trip.toward,mode==="pay",mode);
    if (mode==="pay") {
      assert.ok(f.events.some(e=>e.type==="outing-start" && e.basis==="yield" && e.support===3));
      assert.equal(trip.outbound,105000);
      assert.equal(trip.duration,200000);
      assert.equal(m.cooldown.priorField,3937000);
      f.step(338000);
      assert.equal(f.c.goal.kind,"scout");
      assert.ok(f.c.goal.distance<=55);
      assert.ok(Math.cos(f.c.goal.bearing)<-.7);
    }
  }
});

test("wider searches need replicated safe but ordinary returns and shrink on stale or adverse evidence",()=>{
  for (const mode of ["safe","danger","dry","payoff","peer","expired","interrupt","unpaid"]) {
    const f=familiarField(), model=f.c.interactions.model, pose=f.h.snap.pose;
    let now=337000;
    const start=()=>{
      f.c.now=now;
      f.memory.metrics.lastXpMs=now;
      const trip=model.outing(model.huntingGround(),true,false);
      assert.ok(trip);
      return trip;
    };
    const rebuild=()=>{
      now+=1300000;
      pose.x=45;
      for (let i=16;i>=0;i--) {
        f.c.now=now-1000-i*21000;
        f.c.award({pose,wcid:318,gain:82,creatureLevel:15});
      }
    };
    for (let n=0;n<2;n++) {
      const trip=start();
      assert.equal(trip.radius,300);
      pose.x=176;
      f.c.now+=30000;
      if (mode!=="unpaid") model.earned(451,82,15);
      f.c.now=now+77000;
      assert.ok(model.outing(null,true,false).back);
      pose.x=45;
      f.c.now=now+80000;
      model.outing(null,true,false);
      rebuild();
    }
    if (mode==="expired") { now+=3000000; rebuild(); }
    const trial=start();
    const wider=!["expired","unpaid"].includes(mode);
    assert.equal(trial.radius,wider?480:300,mode);
    pose.x=180;
    f.c.now=now+40000;
    if (mode==="danger") model.caution();
    if (mode==="interrupt") model.reset();
    if (mode==="payoff") {
      model.earned(682,240,15);
      model.earned(682,240,15);
    } else if (mode!=="dry" && mode!=="unpaid") {
      f.memory.metrics.lastXpMs=f.c.now;
      model.earned(682,82,mode==="peer"?25:15);
    }
    f.c.now=now+92000;
    const t=model.outing(null,true,false);
    if (mode==="safe") assert.ok(!t.back);
    if (mode==="danger" || mode==="dry") assert.ok(t.back);
    if (mode==="payoff" || mode==="interrupt") assert.equal(t,undefined);
    f.c.now=now+109000;
    pose.x=45;
    model.outing(null,true,false);
    rebuild();
    assert.equal(start().radius,mode==="safe"?660:300,mode);
  }
});

function widerField(rows={}) {
  const f=familiarField(rows), model=f.c.interactions.model;
  f.memory.discovery.range={at:f.c.now-30000,count:2};
  f.memory.metrics.lastXpMs=f.c.now=337000;
  const trip=model.outing(model.huntingGround(),true,false);
  assert.equal(trip.radius,480);
  return {...f,trip,model};
}

test("a search can skirt a distant weak group only on a clear leg with ample reserves",()=>{
  for (const mode of ["clear","unknown","peer","pressure","closer","health","stamina","kits","risk","surrounded","new"]) {
    const rows={};
    const n=mode==="surrounded"?16:3;
    for (let i=1;i<=n;i++) rows[i]={name:String(i),flags:20,wcid:400+i,
      level:mode==="unknown"?0:mode==="peer"?24:15,distance:(mode==="closer"?19:35)+i};
    const f=mode==="new"?familiarField(rows):widerField(rows);
    const pose=f.h.snap.pose;
    if (mode!=="new") pose.x+=75;
    if (mode==="surrounded") f.h.TryGetObjectPosition=id=>({...pose,
      x:pose.x+27*Math.cos(id*Math.PI/8),y:pose.y+27*Math.sin(id*Math.PI/8)});
    if (mode==="pressure") f.combat.attacker=1;
    if (mode==="health") f.c.stats.vitals[1].current=89;
    if (mode==="stamina") f.c.stats.vitals[3].current=70;
    if (mode==="kits") f.c.pack=()=>({free:20,kitUses:5});
    if (mode==="risk") f.memory.cooldown["risk:401"]=500000;
    f.step(338000);
    if (mode==="new") {
      assert.equal(f.memory.discovery.outing,undefined);
    } else if (mode==="clear") {
      assert.equal(f.c.goal.outing,"out");
      assert.ok(f.c.goal.skirt);
      assert.ok(Math.cos(f.c.goal.bearing)<=0 || 36*Math.abs(Math.sin(f.c.goal.bearing))>=24);
      assert.ok(!f.trip.back);
    } else {
      assert.ok(f.trip.back,mode);
      assert.ok(f.trip.unsafe,mode);
      assert.equal(f.events.find(e=>e.type==="outing-return")?.reason,
        mode==="risk"?"hazard":mode==="surrounded"?"blocked":"group",mode);
    }
  }
});

test("a long search passes low reward detours while keeping close defence, quests and new opponents",()=>{
  for (const mode of ["behind","forward","defence","close","task","new","peer","rich","dry","threat","back","lock"]) {
    const row={flags:20,wcid:318,name:"8",level:15,distance:-20};
    const f=widerField({8:row});
    f.h.snap.pose.x+=75;
    if (mode==="defence") f.combat.attacker=8;
    if (mode==="forward") row.distance=20;
    if (mode==="close") row.distance=-9;
    if (mode==="new") row.wcid=940;
    if (mode==="peer") row.level=26;
    if (mode==="rich") f.memory.discovery.yields[318].mean=200;
    if (mode==="task") {
      f.model.talk({id:"91",requested:true},{...f.h.snap.pose,wcid:91},"request",[],[]);
      f.model.bind("91",318,true);
    }
    if (mode==="threat") f.model.caution();
    if (mode==="back") f.trip.back=true;
    if (mode==="lock") f.combat.locked=8;
    f.tick(mode==="dry"?386000:338000);
    assert.equal(f.combat.allowTarget(8,Math.abs(row.distance)),mode!=="behind",mode);
  }
});

for (const short of [false,true]) test(short
  ? "a short scout also favors unvisited bearings and keeps a heading across a contact"
  : "an extended scout favors unvisited bearings and keeps a heading across a contact",()=>{
  const f=short?familiarField():widerField(), pose=f.h.snap.pose;
  for (let a=-5;a<=5;a++) for (let d=72;d<=360;d+=48) {
    const point={...pose,x:pose.x+d*Math.cos(a*Math.PI/6),y:pose.y+d*Math.sin(a*Math.PI/6)};
    f.memory.visits[tile(point)]=290000;
  }
  f.step(338000);
  assert.equal(f.c.goal.outing,"out");
  const heading=f.c.goal.bearing;
  assert.ok(Math.cos(heading)<-.85);
  f.c.finish("contact");
  f.h.snap.pose.x-=28;
  f.step(340000);
  assert.equal(f.memory.discovery.outing.heading,heading);
  assert.equal(f.c.goal.outing,"out");
  assert.ok(Math.cos(f.c.goal.bearing)<0);
});

test("a short search stays only for a faster safe cluster of rewards near its limit",()=>{
  for (const mode of ["fast","near","scattered","left","same","late","danger","dry","supplies","few","cheap"]) {
    const f=familiarField(), model=f.c.interactions.model, p=f.h.snap.pose;
    const trip=model.outing(model.huntingGround(),true,false);
    assert.equal(trip.radius,300);
    p.objCellId+=0x01000000;
    p.x=mode==="near"?61:139;
    f.c.now+=41000;
    for (let i=0;i<(mode==="few"?2:3);i++) {
      if (mode==="scattered" && i===1) p.y+=135;
      f.c.now+=mode==="same"?20000:11000;
      f.memory.metrics.lastXpMs=f.c.now;
      f.c.award({pose:p,wcid:618,gain:mode==="cheap"?61:82,creatureLevel:15});
    }
    if (mode==="left") p.y+=130;
    if (mode==="late") f.c.now+=26000;
    if (mode==="dry") trip.dry=true;
    const next=model.outing(null,mode!=="supplies",mode==="danger");
    assert.equal(next==null,mode==="fast",mode);
    assert.equal(f.events.some(e=>e.type==="outing-end" && e.reason==="settled"),mode==="fast",mode);
  }
});

test("a new hunting area requires repeated safe gains near the edge at a comparable rate",()=>{
  for (const mode of ["slow","few","near","unsafe","cheap","sustained"]) {
    const f=widerField(), pose=f.h.snap.pose;
    if (mode!=="near") pose.objCellId+=0x01000000;
    pose.x=140;
    for (let i=0;i<(mode==="few"?2:3);i++) {
      f.c.now=f.memory.metrics.lastXpMs=347000+i*(mode==="slow"?40000:15000);
      f.c.award({pose,wcid:608,gain:mode==="cheap"?39:82,creatureLevel:16});
    }
    f.c.now+=1000;
    const trip=f.model.outing(null,true,mode==="unsafe");
    if (mode==="sustained") {
      assert.equal(trip,undefined);
      assert.ok(f.events.some(e=>e.type==="outing-end" && e.reason==="settled"));
      assert.equal(f.model.huntingGround().objCellId,pose.objCellId);
      assert.equal(f.memory.discovery.range.count,3);
    } else assert.ok(trip,mode);
  }
});

test("nearby rewards attract search briefly while danger and stale evidence release it",()=>{
  for (const mode of ["near","danger","stale"]) {
    const f=scene({});
    const pose=f.h.snap.pose;
    pose.x=132;
    f.c.now=10000;
    f.c.award({pose:{...pose,x:20},gain:100,creatureLevel:24});
    f.memory.bearing=0;
    if (mode==="danger") f.memory.danger[Object.keys(f.memory.sites)[0]]=90000;
    f.step(mode==="stale"?3700000:20000);
    assert.equal(f.c.goal.kind,"scout");
    assert.equal(Math.cos(f.c.goal.bearing)<0,mode==="near",mode);
  }
});

test("a local combat reward protects the next safe pull from incidental enquiries",()=>{
  const rows={1:guideNpc(),2:{...guideNpc(),flags:20,level:24,wcid:421,distance:19}};
  const f=scene(rows);
  f.c.now=50000;
  f.memory.progress=f.memory.metrics.lastXpMs=f.c.now;
  f.c.award({pose:f.h.snap.pose,gain:51,creatureLevel:24});
  const next=scene(rows,[],structuredClone(f.memory));
  next.step(51000);
  assert.equal(next.combat.allowTarget(2,19),true);
  assert.equal(next.c.goal.kind,"hunt");
  assert.deepEqual(next.calls,[]);
  const later=scene(rows,[],structuredClone(f.memory));
  later.step(231000);
  assert.deepEqual(later.calls,[["use",1]]);
  const away=scene(rows,[],structuredClone(f.memory));
  away.h.snap.pose.objCellId=0x51200001;
  away.step(51000);
  assert.deepEqual(away.calls,[["use",1]]);
});

test("a completed outdoor scout on a slope keeps its bearing and still requires horizontal arrival",()=>{
  for (const offset of [0,12]) {
    const f=scene({});
    f.step(1000);
    const g=f.c.goal;
    assert.equal(g.kind,"scout");
    assert.equal(f.c.bot.router.state,"WALK");
    Object.assign(f.h.snap.pose,{objCellId:g.objCellId,x:g.x+offset,y:g.y,z:g.z+15});
    f.c.bot.router.state="DONE";
    f.step(7000);
    assert.equal(f.events.find(e=>e.type==="outcome")?.outcome,offset?"blocked":"success");
    assert.equal(f.memory.bearing,offset?undefined:g.bearing);
    assert.equal(f.memory.discovery.routes[g.fromTile+":"+g.key].misses,offset?1:0);
  }
});

test("a run of dry outdoor stops frees scouting and combat across a restart",()=>{
  const rows={}, f=scene(rows);
  for (let i=1;i<=3;i++) {
    rows[i]={...guideNpc(),wcid:200+i,distance:15};
    f.step(10000*i);
    assert.equal(f.c.goal?.kind,"talk");
    f.c.finish("blocked");
    delete rows[i];
  }
  rows[4]=guideNpc();
  rows[5]={...guideNpc(),flags:0x200,wcid:499,distance:8};
  const resumed=scene(rows,[],structuredClone(f.memory));
  resumed.step(40000);
  assert.equal(resumed.c.goal?.kind,"scout");
  assert.equal(resumed.events.find(e=>e.type==="decision").field,true);
  resumed.step(41000);
  assert.equal(resumed.c.goal?.kind,"scout");
  assert.deepEqual(resumed.calls,[]);
  rows[6]={...guideNpc(),wcid:899,flags:20,level:24,distance:8};
  const fight=scene(rows,[],structuredClone(f.memory));
  fight.step(50000);
  assert.equal(fight.c.goal?.kind,"hunt");
  assert.equal(fight.combat.allowTarget(6,8),true);
  rows[6].level=75;
  fight.step(51000);
  assert.equal(fight.combat.allowTarget(6,8),false);
  delete rows[6];
  f.step(340000);
  assert.deepEqual(f.calls,[["use",4]]);
});

test("curiosity favours a new neutral over a routine hunt, never a player, pet, or enemy",()=>{
  const rows={1:guideNpc(),2:{...guideNpc(),flags:20,level:26},3:{...guideNpc(),player:true},
    4:{...guideNpc(),flags:12},5:{...guideNpc(),pet:87}};
  const {step,calls,c,combat}=scene(rows);
  step(0);
  assert.deepEqual(calls,[["use",1]]);
  assert.equal(c.goal.reason,"unfamiliar");
  assert.equal(combat.allowTarget(2,2),false);
  rows[1].player=true;
  c.interactions.event({kind:K.CHAT_RECEIVED,u32:3,text:"Quartz Diver tells you, Hello"});
  assert.ok(!c.memory.pending.answered);
});

test("conversation waits for the named reply, then a precise request and a matching delivery receipt",()=>{
  const rows={1:guideNpc()};
  const {step,calls,reply,inventory,memory,events}=scene(rows,[questItem(),{...questItem(),guid:302,wcid:898,name:"String"}]);
  step(0);
  reply("A player tells you, Give the Cloud Shard to me.");
  reply("Quartz Diver tells you, Give the Cloud Shard to me.",1);
  assert.ok(!memory.pending.answered);
  reply("Quartz Diver tells you, Welcome.");
  step(1600);
  reply("Quartz Diver tells you, Find your Cloud Shard and drag it to me.");
  step(3100);
  assert.equal(calls.length,1);
  step(4700);
  assert.equal(events.find(e=>e.type==="confirmed").kind,"talk");
  assert.deepEqual(calls[1],["give",1,201,1]);
  reply("You give Quartz Diver Cloud Shard.");
  step(5400);
  assert.equal(memory.pending.kind,"give");
  inventory.shift();
  step(6100);
  assert.equal(events.filter(e=>e.type==="confirmed" && e.kind==="give").length,1);
  assert.equal(calls.length,2);
  assert.doesNotMatch(JSON.stringify({events,memory}),/Diver|Cloud Shard|Welcome/);
});

test("a request cannot spend money, surrender equipment, skip training or replay an uncertain give",()=>{
  for (const patch of [{value:1},{equipMask:1},{itemType:64},{attuned:1},{stackSize:2},{name:"Exit Pass"},{}]) {
    const rows={1:guideNpc()}, item={...questItem(),...patch};
    const {step,reply,calls,memory}=scene(rows,[item]);
    step(0);
    reply("Quartz Diver tells you, Bring me the "+item.name+".");
    step(3500);
    if (Object.keys(patch).length) assert.equal(calls.length,1);
    else {
      assert.equal(calls[1][0],"give");
      const reboot=scene(rows,[item],structuredClone(memory));
      reboot.step(4000);
      reboot.step(910000);
      reboot.reply("Quartz Diver tells you, Bring me the Cloud Shard.");
      reboot.step(914000);
      assert.ok(!reboot.calls.some(a=>a[0]==="give"));
    }
  }
});

test("a local collection request justifies ground armor, then a return visit",()=>{
  const rows={1:guideNpc(),2:{name:"Moon Helm",flags:18,itemType:2,wcid:985,distance:1.2}};
  const {step,calls,reply,inventory,events}=scene(rows);
  step(0);
  reply("Quartz Diver tells you, Find 1 piece of armor. Talk to me again.");
  step(3000);
  assert.deepEqual(calls[1],["take",2]);
  inventory.push({...rows[2],guid:2,stackSize:1});
  delete rows[2];
  step(3700);
  assert.equal(events.find(e=>e.type==="confirmed" && e.kind==="take")?.guid,2);
  assert.deepEqual(calls[2],["use",1]);
});

test("readable scenery needs fresh pages from the selected book, and can suggest an NPC",()=>{
  const rows={1:{flags:276,wcid:10001,name:"A torn sign",distance:1.5,itemType:8192}};
  const {h,step,c,calls,events,memory}=scene(rows);
  let book=6, body="", freed=0;
  h.s={bookData:g=>calls.push(["read",g]),bookPageData:(g,i)=>calls.push(["page",g,i]),
    playerBook:()=>({objectGuid:book, get pages(){return [{text:body,free:()=>freed++}];},free:()=>freed++})};
  step(0);
  assert.deepEqual(calls,[["use",1],["read",1]]);
  c.interactions.event({kind:K.BOOK_UPDATED});
  step(600);
  assert.ok(memory.pending);
  assert.equal(freed,1);
  book=1;
  c.interactions.event({kind:K.BOOK_UPDATED});
  step(1200);
  assert.deepEqual(calls[2],["page",1,0]);
  body="Seek Quartz Diver today.";
  rows[2]=guideNpc();
  c.interactions.event({kind:K.BOOK_UPDATED});
  step(1800);
  assert.equal(freed,5);
  assert.equal(events.find(e=>e.type==="confirmed")?.kind,"read");
  assert.equal(c.goal.reason,"mentioned");
  assert.doesNotMatch(JSON.stringify({events,memory}),/Diver|Seek/);
});

test("quest loot interest comes from local dialogue and expires after obtaining one",()=>{
  const {h,step,c,reply,inventory}=scene({1:guideNpc()});
  const item=questItem();
  const name=h.TryGetObjectName, template=h.TryGetObjectWcid;
  h.TryGetObjectName=g=>g===99?item.name:name(g);
  h.TryGetObjectWcid=g=>g===99?item.wcid:template(g);
  step(0);
  assert.ok(!c.interactions.wantsLoot(99));
  reply("Quartz Diver tells you, Retrieve the Cloud Shard. Bring it back to me.");
  step(3500);
  assert.ok(c.interactions.wantsLoot(99));
  inventory.push(item);
  step(4000);
  assert.ok(!c.interactions.wantsLoot(99));
});

test("social follow-up routes back to a sighting but a replacement cannot receive an item",()=>{
  const rows={1:guideNpc()}, {step,c,reply,calls,h,inventory}=scene(rows);
  step(0);
  reply("Quartz Diver tells you, Bring me the Cloud Shard.");
  step(3500);
  delete rows[1];
  h.snap.pose.x+=24;
  inventory.push(questItem());
  step(4000);
  assert.equal(c.goal.kind,"contact");
  assert.equal(c.goal.guid,undefined);
  rows[3]={...guideNpc(),player:true};
  step(4500);
  rows[3].player=false;
  step(5000);
  step(5500);
  assert.equal(calls.length,1);
  assert.ok(!calls.some(a=>a[0]==="give"));
});

test("chest interaction rejects corpses, locks, other containers and depleted pack space",()=>{
  for (const fail of ["corpse","lock","space","owner","swapped",null]) {
    const rows={1:{name:"Old Coffer",wcid:38,flags:fail==="corpse"?0x2015:21,itemType:512,distance:1.1}};
    const {h,step,calls,inventory,events}=scene(rows);
    const name=h.TryGetObjectName, type=h.TryGetObjectIntProperty, template=h.TryGetObjectWcid;
    let open=0;
    Object.assign(h,{GetGroundContainerId:()=>open,GetPlayerId:()=>234,
      TryGetPackRoom:()=>({freeItemSlots:fail==="space"?4:10}),
      TryGetObjectBoolProperty:()=>fail==="lock",TryGetObjectOwnershipInfo:()=>({container:fail==="owner"?2:1}),
      TryGetObjectName:g=>g===5?"Juice":name(g),TryGetObjectWcid:g=>g===5?101:template(g),
      TryGetObjectIntProperty:(g,k)=>g===5?({1:32,89:2,90:20})[k]:type(g,k),
      GetContainerContents:()=>[5],CloseContainer:g=>{calls.push(["close",g]);open=0;},
      MoveItemToContainer:(...args)=>!!calls.push(["retrieve",...args])});
    step(0);
    if (["corpse","lock","space"].includes(fail)) {
      assert.equal(calls.length,0);
      continue;
    }
    assert.deepEqual(calls,[["use",1]]);
    open=fail==="swapped"?2:1;
    step(1600);
    if (fail) {
      assert.ok(!calls.some(a=>a[0]==="retrieve"));
      if (fail==="swapped") assert.equal(open,2);
    } else {
      assert.deepEqual(calls[1],["retrieve",5,234,0]);
      inventory.push({guid:5,wcid:101,itemType:32,stackSize:1});
      step(2100);
      assert.deepEqual(calls[2],["close",1]);
      assert.ok(events.some(e=>e.type==="confirmed" && e.kind==="retrieve"));
    }
  }
});

test("interaction uses only a uniquely labelled, compatible key on an observed lock",()=>{
  for (const fail of ["mismatch","ambiguous","incompatible",null]) {
    const key={name:"Map Room Key",guid:81,wcid:399,equipMask:0,itemType:0x4000};
    const rows={1:{name:"Map Room Door",flags:0x1000,wcid:646,itemType:0x20000,distance:1.7}};
    if (fail==="mismatch") key.name="West Vault Key";
    const {h,step,calls,events}=scene(rows,fail==="ambiguous"?[key,{...key,guid:82}]:[key]);
    let lock=true;
    Object.assign(h,{TryGetObjectBoolProperty:(g,k)=>k===3 && lock,TryGetObjectState:()=>0,
      CanUseWith:()=>fail!=="incompatible",UseItemOnTarget:(...args)=>!!calls.push(["key",...args])});
    step(0);
    if (fail) assert.equal(calls.length,0);
    else {
      assert.deepEqual(calls,[["key",81,1]]);
      step(500);
      assert.ok(!events.some(e=>e.type==="confirmed"));
      lock=false;
      step(1100);
      assert.ok(events.some(e=>e.type==="confirmed" && e.kind==="unlock"));
    }
  }
});

test("interaction yields to incoming attacks and a stale reply cannot restart it",()=>{
  const {step,memory,combat,reply,calls}=scene({1:guideNpc()});
  step(0);
  combat.attacker=22;
  step(500);
  assert.equal(memory.pending,null);
  reply("Quartz Diver tells you, Bring me the Cloud Shard.");
  step(4500);
  assert.equal(calls.length,1);
});

test("curiosity grows during a dry spell but a confirmed conversation stays quiet",()=>{
  const first=scene({1:guideNpc()});
  const late=scene({1:guideNpc()});
  first.step(0);
  late.step(240000);
  const score=f=>f.c.goal.score;
  assert.ok(score(late)>score(first));
  first.reply("Quartz Diver tells you, Welcome!");
  first.step(3600);
  first.step(4600);
  assert.deepEqual(first.calls,[["use",1]]);
  const reboot=scene({1:guideNpc()},[],structuredClone(first.memory));
  reboot.step(5100);
  assert.equal(reboot.calls.length,0);
});

test("interactions approach loose armor closely and skip filled slots and containers",()=>{
  for (const mode of ["filled","carried","too far","missing"]) {
    const rows={4:{flags:18,distance:mode==="too far"?2.4:1.2,itemType:2,wcid:880,name:"Twine Hat"}};
    const bag=mode==="filled"?[{itemType:2,wcid:900,guid:10,validLocations:1,equipMask:1}]:[];
    const {h,step,c,calls}=scene(rows,bag), property=h.TryGetObjectIntProperty;
    h.TryGetObjectIntProperty=(g,k)=>k===9?1:property(g,k);
    h.TryGetObjectInstanceIdProperty=(g,k)=>k===2 && mode==="carried"?8:undefined;
    step(0);
    if (mode==="too far") assert.equal(c.goal.kind,"take");
    assert.deepEqual(calls,mode==="missing"?[["take",4]]:[]);
  }
});

test("an observed handover can justify one fresh interaction with a previously refused portal",()=>{
  for (const outcome of ["unconfirmed","success"]) {
    const m=freshMemory(12);
    m.progress=50000;
    const key="portal:902:400,144";
    m.places[key]={at:25000,failures:18,streak:18};
    m.places["give:166:100:2"]={at:50000,outcome};
    const {c,step}=scene({1:{wcid:902,flags:0x40000,itemType:65536,distance:4}},[],m);
    step(51000);
    assert.equal(c.goal?.kind,outcome==="success"?"portal":"scout");
  }
});

test("combat during an outdoor walk leaves the route unjudged and keeps the retry delay",()=>{
  for (const kind of ["scout","revisit"]) {
    const {c,memory:m,step,events}=scene({});
    step(51000);
    const g=c.goal;
    assert.equal(g.region,"outside");
    const key=kind+":walk";
    Object.assign(g,{key,kind});
    const before={at:2000,success:1,failures:2,streak:2,cost:3600,outcome:"blocked"};
    m.places[key]={...before};
    c.finish("contact");
    assert.equal(c.goal,undefined);
    assert.deepEqual(m.places[key],before);
    assert.equal(m.cooldown[key],111000);
    assert.ok(events.some(e=>e.type==="outcome" && e.key===key && e.outcome==="contact"));
    c.goal={...g};
    c.finish("blocked");
    assert.equal(m.places[key].failures,3);
    assert.equal(m.places[key].streak,3);
    assert.equal(m.cooldown[key],171000);
  }
});

test("a first encounter preserves outdoor exploration without claiming arrival",()=>{
  const {c,memory:m,step,events}=scene({});
  step(51000);
  const {key,kind}=c.goal;
  assert.equal(kind,"scout");
  c.finish("contact");
  assert.equal(m.places[key],undefined);
  assert.equal(m.cooldown[key],111000);
  assert.equal(events.filter(e=>e.type==="outcome" && e.key===key).length,1);
});

test("combat on an interaction route does not count as a refusal or waive travel safety",()=>{
  const m=freshMemory(12), key="portal:902:400,144";
  m.progress=50000;
  m.places[key]={at:25000,failures:2,streak:2};
  m.places["give:166:100:2"]={at:50000,outcome:"success"};
  const {c,step,combat}=scene({1:{wcid:902,flags:0x40000,itemType:65536,distance:4}},[],m);
  step(51000);
  assert.ok(c.goal.recheck);
  c.finish("contact");
  assert.deepEqual(m.places[key],{at:25000,failures:2,streak:2});
  combat.attacker=5;
  step(60000);
  assert.notEqual(c.goal?.kind,"portal");
  c.finish("success");
  combat.attacker=0;
  step(61000);
  assert.equal(c.goal?.kind,"portal");
  c.finish("unconfirmed");
  step(200000);
  assert.ok(!c.goal?.recheck);
});

test("interaction status counts receipts and separates a handover from XP during a handover",()=>{
  const root=mkdtempSync(join(tmpdir(),"player-contact-"));
  const {id,digest}=playerProfile(world,login);
  let s;
  try {
    createCampaign(root,id,{profile:digest,variant:"player"});
    s=new Store(root,id);
    s.claim(login);
    const memory=freshMemory(1);
    memory.quests["old-objective"]=true;
    memory.elapsed=12000;
    s.save({memory,events:[
      {type:"confirmed",kind:"talk",sent:1000,at:4000},
      {type:"xp",gain:100,contact:true,at:4500},
      {type:"confirmed",kind:"give",sent:5000,at:5500},
      {type:"unconfirmed",kind:"take",at:6000},
      {type:"xp",gain:15,contact:true,at:8000},
      {type:"confirmed",kind:"give",sent:7400,at:8000}
    ]});
    assert.deepEqual(s.summary().objectives,{talk:1,give:2});
    assert.equal(s.summary().rewards,1);
  } finally {
    s?.release();
    s?.db.close();
    rmSync(root,{recursive:true,force:true});
  }
});

// A prior crossing stored by a controller that predates life numbers.
// Killing something since respawn has already cleared lossAt and reset progress.
const oldEntrance="portal:902:400,144";
function afterDeath(distance=4) {
  const m=freshMemory(216);
  m.elapsed=m.progress=800000;
  m.recentDeaths=[20000];
  m.metrics.deaths=2;
  m.lossAt=null;
  const from={objCellId:0x32120001,x:10+distance,y:10,z:1};
  m.portals={[oldEntrance]:{at:12000,from,cell:0x32120121}};
  m.visits[0x32120121]=12501;
  const portal={wcid:902,flags:0x40000,itemType:65536,distance};
  return {portal,m};
}

test("return to a known portal after respawn survives XP and restart, once per life",()=>{
  const {portal,m}=afterDeath();
  const f=scene({19:portal},[],m);
  f.step(800000);
  assert.equal(f.c.goal?.key,oldEntrance);
  assert.equal(f.c.goal?.guid,19);
  assert.ok(f.c.bot.router.route.at(-1).portal);
  assert.equal(m.portals[oldEntrance].at,12000);
  f.h.snap.pose.x+=2;
  portal.distance=2;
  f.step(800500);
  assert.equal(f.c.goal?.contactAt,800500);
  f.c.arrived(0x32120121);
  assert.equal(m.portals[oldEntrance].life,2);
  portal.distance=4;
  const resumed=scene({83:portal},[],structuredClone(m));
  resumed.step(1000000);
  assert.notEqual(resumed.c.goal?.kind,"portal");
  // The host increments the death counter before invoking the death handler.
  resumed.memory.metrics.deaths++;
  resumed.h.snap.pose={...resumed.h.snap.pose,objCellId:0x32120129};
  resumed.c.died();
  resumed.c.arrived(0x32120001);
  resumed.h.snap.pose={...resumed.h.snap.pose,objCellId:0x32120001};
  resumed.step(1000600);
  assert.equal(resumed.c.goal?.key,oldEntrance);
  assert.equal(resumed.c.goal?.guid,83);
  assert.equal(resumed.memory.portals[oldEntrance].life,2);
  assert.equal(resumed.calls.length,0);
});

test("a remembered portal location is approached without using or guessing an object",()=>{
  const {portal,m}=afterDeath(12);
  const rows={}, f=scene(rows,[],m);
  f.step(800000);
  assert.equal(f.c.goal?.kind,"revisit");
  assert.equal(f.c.goal?.guid,undefined);
  const last=f.c.bot.router.route.at(-1);
  assert.ok(!last.portal && last.arriveM>=5);
  rows[42]=portal;
  f.step(800500);
  f.step(801000);
  assert.equal(f.c.goal?.guid,42);
  assert.equal(f.c.goal?.kind,"portal");
  rows[42].flags=0x200;
  f.step(801500);
  assert.equal(f.c.goal,undefined);
  assert.equal(m.portals[oldEntrance].at,12000);
  assert.ok(m.cooldown[oldEntrance]>801500);
  assert.deepEqual(f.calls,[]);
});

test("a missing return portal times out as a lead without inventing a crossing",()=>{
  const {m}=afterDeath(12);
  const f=scene({},[],m);
  f.step(800000);
  f.h.snap.pose.x+=7;
  f.step(800500);
  assert.ok(m.cooldown["revisit:"+oldEntrance]>800500);
  assert.ok(!m.places[oldEntrance]);
  assert.ok(!f.calls.length);
  assert.equal(m.portals[oldEntrance].at,12000);
});

test("return portal eligibility respects danger, health, cooldowns and arrival history",()=>{
  for (const reason of ["no-death","already-there","unsafe-landing","unsafe-source","cooling","global","hurt","tired","attacked","other-site"]) {
    const {portal,m}=afterDeath();
    m.danger={};
    if (reason==="no-death") delete m.recentDeaths;
    if (reason==="already-there") m.visits[0x32120121]=21000;
    if (reason==="unsafe-landing") m.danger[0x32120121]=810000;
    if (reason==="unsafe-source") m.danger["400,144"]=810000;
    if (reason==="cooling") m.cooldown[oldEntrance]=810000;
    if (reason==="global") m.cooldown.portal=810000;
    if (reason==="other-site") portal.distance=11;
    const f=scene({9:portal},[],m);
    if (reason==="attacked") f.combat.attacker=8;
    if (reason==="hurt") f.c.stats.vitals[1].current=90;
    if (reason==="tired") f.c.stats.vitals[3].current=70;
    f.step(800000);
    assert.ok(!f.c.goal?.returnPortal,reason);
    assert.notEqual(f.c.goal?.kind,"portal",reason);
    assert.deepEqual(f.calls,[],reason);
  }
});

test("a return portal takes precedence over another pull while allowing close defence",()=>{
  const {portal,m}=afterDeath();
  const f=scene({1:portal,2:{flags:20,itemType:16,wcid:134,level:26,distance:3,name:"2"}},[],m);
  f.tick(800000);
  assert.equal(f.combat.allowTarget(2,3),false);
  f.step(800500);
  assert.equal(f.c.goal?.kind,"portal");
  f.combat.attacker=2;
  assert.equal(f.combat.allowTarget(2,3),true);
});

test("respawn in a fully explored interior can lead back through a live portal",async t=>{
  const here=0x32120101, there=here+1, landing=here+8;
  const key="portal:677:"+there;
  const m=freshMemory(41);
  m.metrics.deaths=1;
  m.recentDeaths=[41000];
  m.visits={[here]:12000,[there]:19000,[landing]:22000};
  m.portals={[key]:{from:{objCellId:there,x:20,y:10,z:1},at:20000,cell:landing,life:0}};
  const rows={}, f=scene(rows,[],m);
  f.h.snap.pose.objCellId=here;
  f.h.TryGetObjectPosition=()=>({...m.portals[key].from});
  const previous=globalThis.__hbSceneWasm;
  t.after(()=>{
    if (previous===undefined) delete globalThis.__hbSceneWasm;
    else globalThis.__hbSceneWasm=previous;
  });
  globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[
    {cellId:here,cellOriginX:9610,cellOriginY:3466,cellOriginZ:1,takePortalCellIds:()=>[there]},
    {cellId:there,cellOriginX:9620,cellOriginY:3466,cellOriginZ:1,takePortalCellIds:()=>[here]}
  ]};
  f.step(45000);
  await new Promise(resolve=>setImmediate(resolve));
  f.step(45500);
  assert.equal(f.c.goal?.returnPortal,key);
  assert.equal(f.c.bot.router.route.at(-1).lb,there);
  assert.ok(!f.c.bot.router.route.at(-1).portal);
  rows[501]={wcid:677,flags:0x40000,itemType:65536};
  f.step(46000);
  f.step(46500);
  assert.equal(f.c.goal?.guid,501);
  assert.ok(f.c.bot.router.route.at(-1).portal);
  assert.equal(m.portals[key].life,0);
  Object.assign(f.h.snap.pose,{...m.portals[key].from,x:19});
  f.c.bot.router.leg=f.c.bot.router.route.length-1;
  f.step(47000);
  assert.equal(f.c.goal?.contactAt,47000);
  f.c.arrived(landing);
  f.h.snap.pose.objCellId=landing;
  f.step(47500);
  assert.equal(m.portals[key].life,1);
  assert.notEqual(f.c.goal?.key,key);
  assert.deepEqual(f.calls,[]);
});

// Completely synthetic client placements. None of the identifiers or
// directions have a meaning to the player.
const lower=0x32120113, upper=lower+10;
function panel(x,y,w,d,z,end=z) {
  const a=[x,y,z],b=[x+w,y,end],c=[x+w,y+d,end],e=[x,y+d,z];
  return [...a,...b,...c,...a,...c,...e];
}
function turn() {
  return [...Array.from({length:4},(_,i)=>panel(-3+.75*i,0,.75,2,.3*(i+1))),
    panel(0,0,2,2,1.5),...Array.from({length:5},(_,i)=>panel(0,2+.6*i,2,.6,1.8+.3*i))];
}
function stairScene(parts,{angle=0,reverse=true,empty=false,broken=false}={}) {
  const freed=[],fetches=[];
  const row=(id,other,z)=>({
    cellId:id,cellOriginX:9610,cellOriginY:3466,cellOriginZ:z,
    takePortalCellIds:()=>[other],
    takePortalDoorways:()=>id===upper && !reverse ? [] :
      [other,9610,3466,3,0,0,id===upper?-1:1,0,3],
    takeMesh:()=>empty && id===upper ? null : {
      bbox:[-6,-6,0,6,6,5],positions:panel(-6,-6,12,12,0),
      normals:Array(6).fill([0,0,1]).flat(),free:()=>freed.push("floor")},
    takeStaticObjects:()=>id===upper?[]:[{
      did:987654,x:9610,y:3466,z:0,qw:Math.cos(angle/2),qx:0,qy:0,qz:Math.sin(angle/2),
      aabbLocal:[-3,-1,0,3,5,3],free:()=>freed.push("object")
    }],free:()=>freed.push("room")
  });
  const wasm={fetchEnvCellsInLandblock:async()=>[row(lower,upper,0),row(upper,lower,3)],
    fetch_model_mesh:async id=>{
      fetches.push(id);
      return {get positions(){if (broken) throw Error("unavailable"); return parts.flat();},
        free:()=>freed.push("model")};
    }};
  return {wasm,freed,fetches};
}
const upPose={objCellId:upper,x:11,y:16,z:3},downPose={objCellId:lower,x:6,y:11,z:0};

test("unknown turning stairs route up and down through the platform and confirm the landing",async()=>{
  const {wasm,freed,fetches}=stairScene(turn());
  const graph=await playerGraph(lower,wasm);
  const up=route(graph,downPose,{...upPose,kind:"talk"}).filter(l=>l.stair);
  const down=route(graph,upPose,{...downPose,kind:"portal"}).filter(l=>l.stair);
  assert.deepEqual(up,down.slice().reverse());
  assert.ok(up.some(l=>l.x===11 && l.y===11 && l.z===1.5));
  assert.deepEqual([up[0].lb,up.at(-1).lb],[lower,upper]);
  assert.equal(graph.get(lower).floorZMax,0);
  assert.deepEqual(fetches,[987654]);
  assert.deepEqual(freed.sort(),["floor","floor","model","object","room","room"]);
  const pose={...downPose},router=new RynthRouter({TryGetPlayerPose:()=>pose,MoveToPosition:()=>true,
    GetPursuitStatus:()=>({now:2}),StopCompletely:()=>{}},{log:()=>{}});
  router.follow(up);
  for (const [index,leg] of up.entries()) {
    Object.assign(pose,{x:leg.x,y:leg.y,z:leg.z+3,objCellId:leg.lb});
    router.tick();
    assert.equal(router.leg,index);
    pose.z=leg.z;
    if (leg.landing) {
      pose.objCellId=leg.lb===upper?lower:upper;
      router.tick();
      assert.equal(router.leg,index);
      pose.objCellId=leg.lb;
    }
    router.tick();
    assert.equal(router.leg,index+1);
  }
  assert.equal(router.state,"DONE");
});

test("a rotated ramp uses client orientation and retains the real destination",async()=>{
  const angle=.713,{wasm}=stairScene([panel(-3,-1,6,2,0,3)],{angle});
  const graph=await playerGraph(upper,wasm);
  const legs=route(graph,downPose,{...upPose,kind:"portal"});
  const last=legs.filter(l=>l.stair).at(-1);
  assert.ok(Math.abs(last.x-10-4*Math.cos(angle))<.001);
  assert.ok(Math.abs(last.y-10-4*Math.sin(angle))<.001);
  assert.equal(legs.at(-1).lb,upper);
  assert.equal(legs.at(-1).stair,undefined);
});

test("a stair ending at an open wall aligns on the adjoining floor and honours a live lock",async()=>{
  const {wasm}=stairScene(turn(),{empty:true}),adjacent=upper+5;
  const rows=await wasm.fetchEnvCellsInLandblock();
  const top=rows[1],seam=top.takePortalDoorways();
  top.takePortalCellIds=()=>[lower,adjacent];
  top.takePortalDoorways=()=>[...seam,adjacent,9610,3471,5,0,1,0,4,3];
  rows.push({...rows[0],cellId:adjacent,cellOriginY:3476,cellOriginZ:3,
    takeStaticObjects:()=>[],takePortalDoorways:()=>[upper,9610,3471,5,0,-1,0,4,3]});
  wasm.fetchEnvCellsInLandblock=async()=>rows;
  const graph=await playerGraph(upper,wasm);
  const pose={...upPose,objCellId:adjacent,y:18};
  const legs=route(graph,pose,downPose);
  assert.ok(legs[0].landing && legs[0].lb===adjacent);
  assert.equal(legs[0].x,11);
  assert.equal(legs[0].y,16);
  assert.ok(!legs.some(l=>l.doorway));
  const locked=doorGraph(graph,[{guid:123,wx:9610,wy:3471,z:3,mode:"blocked"}]);
  assert.equal(route(locked,pose,downPose),null);
  assert.equal(route(locked,downPose,upPose),null);
  assert.ok(route(graph,downPose,pose).at(-2).landing);
});

test("replanning on a landing follows the remaining treads in either direction",async()=>{
  const {wasm}=stairScene(turn()),graph=await playerGraph(lower,wasm);
  for (const objCellId of [lower,upper]) {
    const mid={objCellId,x:11,y:11,z:1.5};
    const up=route(graph,mid,upPose),down=route(graph,mid,downPose);
    assert.ok(up[0].stair && up.every(l=>l.z>=mid.z));
    assert.ok(down[0].stair && down.every(l=>l.z<=mid.z));
    assert.ok(up.some(l=>l.landing && l.lb===upper));
    assert.ok(down.some(l=>l.landing && l.lb===lower));
  }
});

test("drops stay blocked without a continuous, supported, body-wide flight",async()=>{
  for (const [parts,opts] of [
    [turn().filter((_,i)=>i!==2)], [turn(),{reverse:false}], [turn(),{empty:true}],
    [turn(),{broken:true}], [[panel(-3,-1,6,.55,0,3)]], [[panel(-1,-1,2,2,0,3)]],
    [[panel(-3,-1,6,2,0),panel(-3,-1,6,2,3)]], [[]]
  ]) {
    const {wasm,freed}=stairScene(parts,opts);
    const graph=await playerGraph(upper,wasm);
    assert.equal(route(graph,upPose,downPose),null);
    assert.equal(route(graph,downPose,upPose),null);
    assert.equal(freed.filter(k=>k==="room").length,2);
    if (opts?.broken) assert.ok(freed.includes("model"));
  }
});

test("scouting continues after entering the lower cell mid-flight and never sidesteps off a stair",async t=>{
  const f=scene({}), {wasm}=stairScene(turn()), previous=globalThis.__hbSceneWasm;
  t.after(()=>{if(previous===undefined) delete globalThis.__hbSceneWasm; else globalThis.__hbSceneWasm=previous;});
  globalThis.__hbSceneWasm=wasm;
  f.h.snap.pose={...upPose};
  f.memory.cooldown["leave:"+upper]=30000;
  f.step(0);
  await new Promise(resolve=>setImmediate(resolve));
  f.step(500);
  const router=f.c.bot.router;
  assert.equal(f.c.goal?.objCellId,lower);
  assert.equal(router.route[0].stair,true);
  router.leg=1;
  Object.assign(f.h.snap.pose,{objCellId:lower,z:2});
  f.step(1000);
  assert.equal(router.state,"WALK");
  f.step(6000);
  assert.equal(f.events.filter(e=>e.type==="detour").length,0);
  assert.equal(f.events.find(e=>e.type==="outcome")?.outcome,"blocked");
});

test("a new path restores ordinary interest only after instant planning failures",async t=>{
  const previous=globalThis.__hbSceneWasm;
  t.after(()=>{if(previous===undefined) delete globalThis.__hbSceneWasm; else globalThis.__hbSceneWasm=previous;});
  for (const mode of ["connected","actual attempt","cooldown","unreachable"]) {
    const m=freshMemory(29),key="portal:448:"+lower;
    const history={at:30000,failures:20,streak:20,cost:mode==="actual attempt"?1000:0,outcome:"blocked"};
    m.places[key]={...history};
    if (mode==="cooldown") m.cooldown[key]=250000;
    const rows={},f=scene(rows,[],m);
    f.h.snap.pose={...upPose};
    f.h.TryGetObjectPosition=()=>({...downPose});
    globalThis.__hbSceneWasm=stairScene(mode==="unreachable"?[]:turn()).wasm;
    f.step(0);
    await new Promise(resolve=>setImmediate(resolve));
    rows[123]={flags:0x40000,itemType:65536,wcid:448};
    f.step(200000);
    assert.equal(f.c.goal?.key===key,mode==="connected",mode);
    if (mode==="connected") {
      assert.ok(f.c.bot.router.route.some(leg=>leg.stair));
      assert.ok(f.c.bot.router.route.at(-1).portal);
    }
    assert.deepEqual(m.places[key],history);
  }
});

function errand(inventory=[]) {
  const rows={1:guideNpc()},f=scene(rows,inventory);
  f.step(0);
  f.reply("Quartz Diver tells you, The cavern held a collection of Ember Pearls.");
  f.step(1100);
  f.reply("Quartz Diver tells you, Find the Frost Drake and kill it. Bring back one of those pearls!");
  f.step(4300);
  return {...f,rows};
}
const pearl=()=>({...questItem(),itemType:128,name:"Ember Pearl",bonded:1,attuned:1});
const instructions="The guild needs these pearls. Return this pearl to the Quartz Diver so that she can light the beacons.";
const assessed=(LongDesc=instructions)=>({guid:201,identifySuccess:true,properties:{strings:{LongDesc}}});

test("a plural request precedes loot, survives a return walk and requires a confirmed handover",()=>{
  const f=errand(),{rows,c,h,events,inventory,calls,step,reply}=f;
  const talk=events.find(e=>e.type==="confirmed" && e.kind==="talk");
  assert.equal(talk.requests,0);
  assert.equal(talk.requested,true);
  assert.ok(c.interactions.seeking());
  rows[45]={name:"Frost Drake",wcid:919,flags:20,itemType:16,distance:6,level:26};
  rows[46]={name:"Ice Drake",wcid:920,flags:20,itemType:16,distance:5,level:26};
  rows[201]=pearl();
  assert.ok(c.interactions.wantsHunt(45));
  assert.ok(!c.interactions.wantsHunt(46));
  assert.ok(c.interactions.wantsLoot(201));
  delete rows[45]; delete rows[46]; delete rows[201]; delete rows[1];
  inventory.push(pearl());
  h.TryGetObjectAppraisal=guid=>guid===201?assessed():null;
  h.snap.pose.x+=25;
  step(4900);
  assert.equal(c.goal.kind,"contact");
  h.snap.pose.x-=25;
  rows[1]=guideNpc();
  step(5500); step(6100);
  assert.deepEqual(calls.at(-1),["give",1,201,1]);
  assert.ok(!c.interactions.wantsLoot(201));
  reply("Quartz Diver tells you, Thank you!");
  step(6700);
  assert.equal(f.memory.pending.kind,"give");
  inventory.splice(0,1,{...questItem(),guid:301,wcid:900,name:"Pebble"});
  step(7300);
  assert.equal(events.filter(e=>e.type==="confirmed" && e.kind==="give").length,1);
  assert.doesNotMatch(JSON.stringify({events,memory:f.memory}),/Diver|Pearl|Drake|guild|beacon/);
});

test("an unfinished request survives restart but needs a fresh reply and a complete appraisal",()=>{
  const memory=structuredClone(errand().memory);
  assert.ok(Object.values(memory.enquiries).some(e=>e.pending));
  assert.doesNotMatch(JSON.stringify(memory),/Diver|Pearl|Drake/);
  const f=scene({1:guideNpc()},[pearl()],memory);
  f.h.TryGetObjectAppraisal=()=>assessed("");
  f.step(5100);
  assert.deepEqual(f.calls,[["use",1]]);
  assert.deepEqual(f.ids,[]);
  f.reply("Quartz Diver tells you, I lost several Ember Pearls. Bring back one of those pearls.");
  f.step(8500); f.step(9500);
  assert.deepEqual(f.ids,[201]);
  assert.ok(!f.calls.some(a=>a[0]==="give"));
  f.h.TryGetObjectAppraisal=()=>assessed();
  f.step(10500);
  assert.deepEqual(f.calls.at(-1),["give",1,201,1]);
});

test("a bound delivery needs matching live appraisal, recipient, item and safe conditions",()=>{
  for (const mode of ["wrong npc","longer name","denied","two recipients","stale","failed","other item",
    "inscribed","retained","worn","magic","duplicate","price","player","pet","attacked","sticky","no appraisal"]) {
    const item=pearl(),f=errand([item]),answer=assessed();
    if (mode==="wrong npc") answer.properties.strings.LongDesc="Give this pearl to the Moon Captain.";
    if (mode==="longer name") answer.properties.strings.LongDesc="Return this pearl to the Quartz Diver Captain.";
    if (mode==="denied") answer.properties.strings.LongDesc="Do not return this pearl to the Quartz Diver.";
    if (mode==="two recipients") answer.properties.strings.LongDesc+=" Bring this pearl to the Captain.";
    if (mode==="stale") answer.guid=222;
    if (mode==="failed") answer.identifySuccess=false;
    if (mode==="other item") answer.properties.strings.LongDesc="Return this key to the Quartz Diver.";
    if (mode==="inscribed") answer.properties.strings.Inscription="personal";
    if (mode==="retained") answer.properties.bools={Retained:true};
    if (mode==="worn") item.equipMask=1;
    if (mode==="magic") answer.spellBook=[123];
    if (mode==="duplicate") f.inventory.push({...item,guid:210});
    if (mode==="price") item.value=30;
    if (mode==="player") f.rows[1].player=true;
    if (mode==="pet") f.rows[1].pet=50;
    if (mode==="attacked") f.combat.attacker=2;
    if (mode==="sticky") item.attuned=2;
    if (mode!=="no appraisal") f.h.TryGetObjectAppraisal=()=>answer;
    f.step(4900);
    assert.ok(!f.calls.some(a=>a[0]==="give"),mode);
  }
});

test("an inventory reserve suppresses only searches for which no item could be accepted",()=>{
  const loot={enabled:true,state:"SCAN"};
  const f=scene({1:guideNpc()},[],freshMemory(484),loot);
  let free=8;
  f.h.TryGetPackRoom=()=>({freeItemSlots:free});
  f.step(0);
  const entry={};
  for (let i=0;i<4;i++) assert.equal(loot.allowSearch(15,entry),false);
  assert.equal(f.events.filter(e=>e.type==="search-reserve").length,1);
  f.reply("Quartz Diver tells you, Retrieve the Cloud Shard. Bring it back to me.");
  f.step(3500);
  assert.ok(f.c.interactions.lootTask());
  assert.ok(loot.allowSearch(15,entry));
  const freshLoot={enabled:true,state:"SCAN"};
  const resumed=scene({},[],structuredClone(f.memory),freshLoot);
  resumed.h.TryGetPackRoom=()=>({freeItemSlots:free});
  resumed.step(4300);
  const j=resumed.c.interactions.model.active()[0];
  assert.ok(j);
  assert.equal(freshLoot.allowSearch(16,entry),false);
  free=9;
  resumed.tick(5200);
  assert.ok(freshLoot.allowSearch(16,entry));
  free=8;
  resumed.tick(6000);
  resumed.c.interactions.model.bind(j.id,564);
  assert.ok(freshLoot.allowSearch(16,entry));
});

test("at the reserve an unbound memory never holds a new fight while a live hunt still does",()=>{
  for (const objective of [false,true]) {
    const f=errand(), job=f.c.interactions.model.active()[0];
    if (objective) f.c.interactions.model.bind(job.id,315,true);
    const rows={5:{name:"Frost Drake",flags:20,itemType:16,wcid:315,level:26,distance:5}};
    const loot={enabled:true,state:"SCAN",corpseWorkPending:()=>false};
    const g=scene(rows,[],structuredClone(f.memory),loot);
    g.h.TryGetPackRoom=()=>({freeItemSlots:8});
    g.step(5000);
    g.combat.lastKillGuid=5;
    g.combat.kills=1;
    rows[6]={...rows[5],name:"Glass Drake",wcid:316};
    delete rows[5];
    g.tick(5500);
    assert.equal(g.combat.allowTarget(6,5),!objective);
    loot.state="CONFIRM";
    assert.equal(g.combat.allowTarget(6,5),false);
  }
});

test("a confirmed peace change releases the action wait while busy and unconfirmed changes stay gated",()=>{
  for (const scenario of ["confirmed","busy","late"]) {
    const f=scene({});
    let mode=2, busy=false, requests=0;
    f.h.GetCurrentCombatMode=()=>mode;
    f.h.GetBusyState=()=>busy;
    f.h.ChangeCombatMode=m=>{assert.equal(m,1);requests++;};
    f.step(1000);
    assert.equal(f.c.goal,undefined);
    if (scenario!=="late") mode=1;
    busy=scenario==="busy";
    f.step(1500);
    assert.equal(!!f.c.goal,scenario==="confirmed");
    assert.equal(requests,1);
    mode=1; busy=false;
    f.step(3000);
    assert.equal(f.c.goal.kind,"scout");
  }
});

test("only relevant quests and pending corpse work extend the quiet period after a kill",()=>{
  for (const mode of ["unrelated","objective","processing","pickup"]) {
    const f=errand(), job=f.c.interactions.model.active()[0];
    assert.ok(job);
    if (mode==="objective") f.c.interactions.model.bind(job.id,315,true);
    const rows={5:{name:"Frost Drake",flags:20,itemType:16,wcid:315,level:26,distance:5}};
    const loot={enabled:true,state:"SCAN",corpseWorkPending:()=>mode==="processing"};
    const g=scene(rows,[],structuredClone(f.memory),loot);
    g.step(5000);
    assert.equal(g.c.goal?.kind,"hunt");
    g.combat.lastKillGuid=5;
    g.combat.kills=1;
    rows[6]={...rows[5],name:"Other Drake",wcid:316};
    delete rows[5];
    g.step(5500);
    assert.equal(g.combat.allowTarget(6,5),false);
    if (mode==="pickup") loot.state="CONFIRM";
    g.step(7500);
    assert.equal(g.combat.allowTarget(6,5),mode==="unrelated",mode);
    g.step(10000);
    assert.equal(g.combat.allowTarget(6,5),mode!=="pickup",mode);
  }
});

test("only an empty optional search from the latest kill can release the pickup animation wait",()=>{
  for (const mode of ["empty","failed","picked","quest","another","unknown"]) {
    const f=errand(), job=f.c.interactions.model.active()[0];
    if (mode==="quest") f.c.interactions.model.bind(job.id,315,true);
    const rows={5:{name:"Frost Drake",flags:20,itemType:16,wcid:315,level:26,distance:5}};
    const loot={enabled:true,state:"SCAN",corpseWorkPending:()=>true};
    const g=scene(rows,[],structuredClone(f.memory),loot);
    g.step(5000);
    g.combat.lastKillGuid=5;
    g.combat.kills=1;
    rows[6]={...rows[5],name:"Other Drake",wcid:316};
    delete rows[5];
    g.step(5500);
    assert.equal(g.combat.allowTarget(6,5),false);
    const entry={};
    rows[7]={name:"Corpse of Frost Drake",distance:5};
    assert.ok(loot.allowSearch(7,entry));
    if (mode==="another") g.c.interactions.model.kill(null,false);
    loot.onSearchComplete(entry,mode==="picked",
      mode==="unknown"?undefined:mode==="failed" || mode==="picked");
    assert.equal(g.combat.allowTarget(6,5),mode==="empty",mode);
    if (mode==="failed") assert.equal(g.memory.discovery.searches,undefined);
    if (mode==="picked") assert.equal(g.memory.discovery.searches[315].dry,0);
  }
});

test("ordinary search timing stays bounded and never teaches the player what was inside",async()=>{
  const {outcomeReport}=await import("../rynth/cybernetic/player_outcomes.mjs");
  let calls=0;
  function listener() { assert.equal(this,loot); calls++; }
  const loot={enabled:true,state:"SCAN",onSearchTiming:listener};
  const {c,memory}=scene({},[],undefined,loot);
  const db=memory.encounters;
  const report=()=>outcomeReport(db,10,120000).searchTimes;
  assert.deepEqual(report(),{});
  const timing={outcome:"interrupted",taken:false,walkMs:300,openMs:7700,contentsMs:0,appraiseMs:0,
    confirmMs:0,uses:2,openTimeouts:1,appraisalTimeouts:0,pickupTimeouts:0,guid:713,name:"private"};
  for (let i=0;i<1000;i++) loot.onSearchTiming(timing);
  loot.onSearchTiming({...timing,outcome:"complete",taken:true,openMs:250,openTimeouts:0});
  loot.onSearchTiming({...timing,outcome:"__proto__"});
  loot.onSearchTiming({...timing,openMs:-1});
  assert.equal(calls,1003);
  assert.equal(memory.discovery.searches,undefined);
  const result=report();
  assert.equal(result.interrupted.visits,1000);
  assert.equal(result.interrupted.openMs,7700000);
  assert.equal(result.interrupted.openTimeouts,1000);
  assert.equal(result.interrupted.slow,1000);
  assert.equal(result.interrupted.longestMs,8000);
  assert.equal(result.complete.taken,1);
  assert.equal(result.complete.slow,0);
  assert.equal(JSON.stringify(db.searchTimes).includes("private"),false);
  assert.equal(Object.keys(db.searchTimes).length,2);
  db.searchTimes.complete.name="private";
  db.searchTimes.private={};
  assert.deepEqual(report(),result);
  c.detach();
  assert.equal(loot.onSearchTiming,listener);
});

test("the combat scan can prefer an explicit objective and stops once its item is carried",()=>{
  const {h,combat,rows,step,inventory,c}=errand();
  rows[5]={name:"Frost Drake",flags:20,itemType:16,wcid:315,level:26,distance:9};
  rows[6]={name:"Ash Drake",flags:20,itemType:16,wcid:316,level:26,distance:6};
  Object.assign(h,{TryGetPlayerPose:()=>h.snap.pose,ObjectIsAttackable:id=>id!==1});
  const loop=new RynthCombatLoop(h,{log:()=>{}});
  loop.allowTarget=combat.allowTarget;
  loop.preferredTargetFn=combat.preferredTargetFn;
  step(5000);
  assert.equal(loop._scanTargets()[0]?.guid,5);
  combat.attacker=6;
  assert.equal(loop._scanTargets()[0]?.guid,6);
  combat.attacker=0;
  inventory.push(pearl());
  step(5600);
  assert.equal(loop._scanTargets()[0]?.guid,6);
  c.detach();
  assert.equal(combat.preferredTargetFn,undefined);
});

test("a named hunt cannot bypass danger checks or divert to an unrelated noun",()=>{
  const f=errand();
  f.rows[5]={name:"Frost Drake",flags:20,itemType:16,wcid:315,level:80,distance:6};
  f.rows[24]={name:"Forest Pearl",wcid:711,flags:2,itemType:128,distance:1};
  f.step(5000);
  assert.equal(f.combat.allowTarget(5,6),false);
  assert.notEqual(f.c.goal?.guid,5);
  assert.ok(!f.c.interactions.wantsLoot(24));
  assert.ok(!f.calls.some(x=>x[0]==="take"));
});

test("quest requests can lead to a loose task item without taking owned or unrelated objects",()=>{
  const f=errand();
  for (const [guid,name] of [[41,"Other Pearl"],[42,"Ember Pearl"],[43,"Ember Pearl"]])
    f.rows[guid]={name,flags:2,itemType:128,wcid:1000+guid,distance:1};
  f.h.TryGetObjectInstanceIdProperty=(guid,id)=>guid===42 && id===2?31:undefined;
  f.step(5000);
  assert.deepEqual(f.calls.at(-1),["take",43]);
});

test("an indirect request cannot authorize another quantity, recipient or negative instruction",()=>{
  for (const line of ["Bring back one of those stones!","Bring back one of those pearls to the captain!",
    "I also saw Frost Pearls. Bring back one of those pearls!","Bring me the Ember Pearls.",
    "Do not bring back one of those pearls.","Bring me two of those pearls.","Bring a gift instead."]) {
    const f=scene({1:guideNpc()},[pearl()]);
    f.h.TryGetObjectAppraisal=()=>assessed();
    f.step(0);
    f.reply("Quartz Diver tells you, I saw Ember Pearls. "+line);
    f.step(3500);
    assert.equal(f.calls.length,1,line);
    assert.equal(f.c.interactions.wantsLoot(201),undefined,line);
  }
});

function gateFixture() {
  const rows={5:{wcid:411,flags:0x40000,itemType:65536,distance:1}};
  const f=scene(rows),{h,c:{bot},memory}=f;
  f.c.detach();
  bot.kernel.status={looted:0};
  let event,activate;
  Object.assign(h,{onTick:fn=>activate=fn,onEvent:fn=>event=fn,GetPlayerId:()=>91,
    TryGetPlayerStats:()=>({...f.c.stats,totalXp:0,unspentXp:0})});
  memory.elapsed=200000;
  const c=installController(bot,{memory});
  activate();
  const step=time=>{memory.elapsed=time;c.observe();bot.kernel.aux.slots[0].tick();};
  step(200000);
  assert.equal(c.goal.kind,"portal");
  const key=c.goal.key;
  return {...f,step,rows,event,c,key};
}

test("an inventory failure must identify the pending item, and dry retries back off across a slot",()=>{
  const {event,memory,c}=gateFixture();
  const equip=guid=>memory.pending={kind:"equip",key:"equip:"+guid,wcid:77,guid,mask:512,sent:c.now};
  equip(42);
  event({kind:K.INVENTORY_ACTION_FAILED,u32:98,u32b:11});
  c.observe();
  assert.equal(memory.pending.guid,42);
  event({kind:K.INVENTORY_ACTION_FAILED,u32:42,u32b:11});
  c.observe();
  assert.equal(memory.pending,null);
  assert.equal(memory.cooldown["wear:512"],c.now+30000);
  assert.equal(memory.cooldown["equip:42"],c.now+120000);
  assert.equal(c.sample().events.find(e=>e.type==="unconfirmed").errorCode,11);
  memory.elapsed+=31000;
  equip(99);
  memory.elapsed+=4000;
  c.observe();
  assert.equal(memory.pending,null);
  assert.equal(memory.cooldown["wear:512"],c.now+60000);
  assert.equal(memory.places["wear:512"].streak,2);
  equip(100).interrupted=true;
  event({kind:K.INVENTORY_ACTION_FAILED,u32:100,u32b:2});
  assert.ok(!memory.pending.refused);
  c.observe();
  assert.equal(memory.places["wear:512"].streak,2);
  memory.elapsed+=121000;
  equip(99);
  event({kind:K.INVENTORY_ACTION_FAILED,u32:99,u32b:0});
  c.observe();
  assert.equal(memory.cooldown["wear:512"],c.now+120000);
  assert.equal(memory.cooldown["equip:99"],c.now+480000);
});

test("a portal-specific system error on contact stops movement before a click and leaves other gates usable",()=>{
  const {c,calls,event,memory,key,rows,step}=gateFixture();
  event({kind:K.CHAT_RECEIVED,u32:3,u32b:7,text:"You must complete a quest to interact with that portal."});
  event({kind:K.CHAT_RECEIVED,u32:0x474,u32b:3});
  event({kind:K.CHAT_RECEIVED,u32:0x4a1,u32b:7});
  assert.equal(c.goal.key,key);
  event({kind:K.CHAT_RECEIVED,u32:0x474,u32b:7,text:"arbitrary localized response"});
  assert.equal(c.goal,undefined);
  assert.equal(memory.places[key].outcome,"quest-required");
  assert.equal(memory.portals[key],undefined);
  assert.ok(!calls.length);
  const events=c.sample().events;
  assert.equal(events.find(e=>e.type==="outcome")?.errorCode,0x474);
  assert.doesNotMatch(JSON.stringify({events,memory}),/localized/);
  rows[9]={...rows[5],wcid:445};
  step(205000);
  assert.equal(c.goal.guid,9);
});

test("portal denials resolve an outstanding use without a timeout, duplicate result or false arrival",()=>{
  for (const [kind,code,reason] of [[K.CHAT_RECEIVED,0x474,"quest-required"],
    [K.USE_FAILED,0x446,"quest-expired"],[K.CHAT_RECEIVED,0x4ab,"level-low"]]) {
    const {step,event,memory,key,c,calls}=gateFixture();
    step(200500); step(203500);
    assert.deepEqual(calls,[["use",5]]);
    assert.equal(memory.pending.kind,"portal");
    event({kind,u32:code,u32b:0});
    event({kind,u32:code,u32b:7});
    assert.equal(memory.pending,null);
    assert.equal(memory.places[key].outcome,reason);
    assert.equal(memory.portals[key],undefined);
    assert.ok(memory.cooldown.portal<=memory.elapsed+10000);
    const events=c.sample().events;
    assert.equal(events.filter(e=>e.type==="refused" && e.errorCode===code).length,1);
    assert.equal(events.filter(e=>e.type==="outcome").length,1);
    assert.ok(!events.some(e=>e.type==="unconfirmed"));
  }
});

test("a distant, mismatched or stale portal error cannot cancel another action",()=>{
  for (const mode of ["distant","changed","elsewhere","unrelated","interrupted"]) {
    const {event,c,key,rows,memory}=gateFixture();
    if (mode==="distant") rows[5].distance=12;
    if (mode==="changed") rows[5].wcid++;
    if (mode==="elsewhere") c.bot.router.route[0].portal=false;
    if (mode==="unrelated") memory.pending={kind:"door",key:"door:2",guid:2};
    if (mode==="interrupted") memory.pending={kind:"portal",key,guid:5,interrupted:true};
    event({kind:K.USE_FAILED,u32:0x474});
    assert.equal(c.goal.key,key);
    assert.equal(memory.pending?.refused,undefined);
    assert.equal(memory.places[key],undefined);
  }
});

test("a quest denial survives restart and only a later confirmed handover lifts its delay",()=>{
  for (const [outcome,at,eligible] of [["success",50000,true],["unconfirmed",50000,false],["success",23000,false]]) {
    const m=freshMemory(12),key="portal:902:400,144";
    m.progress=50000;
    m.places[key]={at:25000,outcome:"quest-required",failures:1,streak:1};
    m.cooldown[key]=925000;
    m.places["give:101:100:2"]={at,outcome};
    const f=scene({1:{wcid:902,flags:0x40000,itemType:65536,distance:4}},[],m);
    f.step(51000);
    assert.equal(f.c.goal?.kind==="portal",eligible);
    assert.equal(m.cooldown[key]>51000,!eligible);
    assert.deepEqual(f.ids,[1]);
  }
});

test("a quest refusal survives field history turnover, fresh ID and a restart",()=>{
  const {event,memory:m,key,step,c,rows}=gateFixture();
  m.discovery.openings={[key]:{at:191000,min:2}};
  event({kind:K.CHAT_RECEIVED,u32:0x474,u32b:7});
  assert.equal(m.discovery.openings[key],undefined);
  for (let i=0;i<1100;i++) m.places["scout:"+i]={outcome:"success",at:210000+i};
  step(230001);
  assert.equal(m.places[key],undefined);
  assert.equal(c.portalBook.allows(key),false);
  const saved=structuredClone(m);
  const fresh=scene(rows,[],saved);
  fresh.h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:2}}});
  fresh.step(2000000);
  assert.equal(saved.portalFacts[key].min,2);
  assert.equal(fresh.c.portalBook.allows(key),false);
  assert.notEqual(fresh.c.goal?.key,key);
  assert.equal(fresh.c.portalBook.allows(key+":other"),true);
  assert.equal(fresh.c.portalBook.allows(key.replace("411","412")),true);
  const changed=structuredClone(m);
  changed.places["give:101:100:2"]={at:1999000,outcome:"success"};
  const retry=scene(rows,[],changed);
  retry.step(2000000);
  assert.equal(retry.c.goal?.key,key);
  assert.ok(retry.c.goal.recheck);
  retry.c.goal.contactAt=retry.c.now;
  retry.c.arrived(0x37100101);
  assert.equal(changed.portalDenials[key],undefined);
  assert.equal(retry.c.portalBook.allows(key),true);
});

test("a refusal and a missing description do not restart identification on the same sighting",()=>{
  for (const identified of [false,true]) {
    const m=freshMemory(12),key="portal:902:400,144";
    m.places[key]={at:25000,outcome:"quest-required",failures:1,streak:1};
    const f=scene({1:{wcid:902,flags:0x40000,itemType:65536,distance:4}},[],m);
    f.h.autoIdentifiesPortals=true;
    if (identified) f.h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true});
    f.step(51000);
    assert.deepEqual(f.ids,[]);
    for(let t=52000;t<=119000;t+=1000) f.step(t);
    assert.deepEqual(f.ids,identified?[]:[1]);
  }
});

test("saved quest refusals keep the 128 most recent and ignore crossings and other failures",()=>{
  const m=freshMemory(9),key=i=>"portal:"+i+":1";
  m.elapsed=500000;
  for (let i=130;i>=1;i--) m.places[key(i)]={at:i,outcome:"quest-expired",failures:1};
  m.places[key(20)]={at:1000,outcome:"blocked",failures:1};
  m.portals={[key(50)]:{wcid:50,cell:47,at:56}};
  m.places["scout:xx"]={at:900,outcome:"quest-required"};
  const {c}=scene({},[],m);
  assert.equal(Object.keys(m.portalDenials).length,128);
  assert.equal(c.portalBook.allows(key(20)),true);
  assert.equal(c.portalBook.allows(key(50)),true);
  assert.equal(c.portalBook.allows(key(130)),false);
  c.portalBook.deny(key(140),"quest-required",2000);
  assert.equal(Object.keys(m.portalDenials).length,128);
  assert.equal(c.portalBook.allows(key(1)),true);
  assert.equal(c.portalBook.allows(key(140)),false);
});

test("a nearby quest denial can be revisited once after a confirmed turn-in",()=>{
  const {event,c,key,rows,inventory,step,h,calls}=gateFixture();
  event({kind:K.CHAT_RECEIVED,u32:0x474,u32b:7});
  h.TryGetObjectStringProperty=(id,n)=>id===5 && n===16?"Complete the Quartz Diver's task to enter.":undefined;
  rows[1]=guideNpc();
  inventory.push(questItem(),{...questItem(),guid:220,wcid:670,name:"Rock"});
  step(201000);
  assert.equal(c.goal.reason,"mentioned");
  event({kind:K.CHAT_RECEIVED,u32:3,text:"Quartz Diver tells you, Please give me the Cloud Shard."});
  step(204500);
  assert.deepEqual(calls.at(-1),["give",1,201,1]);
  event({kind:K.CHAT_RECEIVED,u32:3,text:"Quartz Diver tells you, Thanks!"});
  inventory.shift();
  step(205500);
  assert.equal(c.goal?.key,key);
  assert.ok(c.goal.recheck);
  event({kind:K.CHAT_RECEIVED,u32:0x474,u32b:7});
  step(210000);
  assert.notEqual(c.goal?.key,key);
});

// Two rooms with a half-metre vestibule. Only the host knows whether
// there is a physical door at the opening.
async function passageScene(t) {
  const here=0x32120141, frame=here+1, far=here+2;
  const rows={25:{wcid:812,flags:0x1000,itemType:0}};
  const f=scene(rows),{h,step,memory,c}=f;
  const door={objCellId:frame,x:12,y:10,z:1};
  h.snap.pose.objCellId=here;
  h.TryGetObjectPosition=()=>({...door});
  h.TryGetObjectState=()=>rows[25]?.state || 0;
  h.TryGetObjectBoolProperty=(_,id)=>id===3 && !!rows[25]?.locked;
  h.CanUseObject=()=>rows[25]?.usable!==false;
  memory.visits[frame]=1;
  const row=(id,x,edges)=>({cellId:id,cellOriginX:9600+x,cellOriginY:3466,cellOriginZ:1,
    takePortalCellIds:()=>edges.map(([other])=>other),
    takePortalDoorways:()=>edges.flatMap(([other,at,nx])=>[other,9600+at,3466,2.5,nx,0,0,3,1])});
  const prev=globalThis.__hbSceneWasm;
  t.after(()=>{if(prev===undefined) delete globalThis.__hbSceneWasm; else globalThis.__hbSceneWasm=prev;});
  globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[
    row(here,10,[[frame,12,1]]),row(frame,12.25,[[here,12,-1],[far,12.5,1]]),row(far,16,[[frame,12.5,-1]])]};
  step(0);
  await new Promise(resolve=>setImmediate(resolve));
  step(500);
  assert.equal(c.goal?.objCellId,far);
  assert.ok(c.bot.router.route.some(l=>l.passage?.guid===25));
  return {...f,router:c.bot.router,rows,door,here,frame,far};
}

test("an indoor door waits for contact, stops first, then resumes after a confirmed opening",async t=>{
  const {router,h,step,calls,memory,rows,far,events}=await passageScene(t);
  step(1000);
  assert.equal(router.state,"WALK");
  h.snap.pose.x=11.8;
  step(1500);
  assert.equal(router.state,"WALK");
  step(2000);
  assert.equal(router.state,"IDLE");
  step(2500);
  assert.deepEqual(calls,[]);
  step(3000);
  assert.deepEqual(calls,[["use",25]]);
  assert.ok(memory.pending.range<.3);
  assert.equal(memory.pending.source,"portal");
  rows[25].state=4;
  step(3500);
  assert.equal(router.state,"WALK");
  assert.ok(events.some(e=>e.type==="confirmed" && e.kind==="door"));
  assert.ok(!events.some(e=>e.type==="outcome"));
  Object.assign(h.snap.pose,{x:14,objCellId:far});
  step(4000);
  assert.equal(events.find(e=>e.type==="outcome")?.outcome,"success");
  assert.ok(!events.some(e=>e.type==="error"));
});

test("a stopped door approach rechecks object identity, opening, position, permission and danger",async t=>{
  for (const mode of ["gone","replaced","open","locked","moved","permission","attack","late"]) {
    const {step,h,rows,calls,router,door,combat,events}=await passageScene(t);
    h.snap.pose.x=11.85;
    step(1000);step(1500);
    assert.equal(router.state,"IDLE");
    if (mode==="gone") delete rows[25];
    if (mode==="replaced") rows[25].wcid++;
    if (mode==="open") rows[25].state=4;
    if (mode==="locked") rows[25].locked=true;
    if (mode==="moved") door.y+=3;
    if (mode==="permission") rows[25].usable=false;
    if (mode==="attack") combat.attacker=5;
    step(mode==="late"?5000:2500);
    assert.deepEqual(calls,[],mode);
    assert.ok(!events.some(e=>e.type==="error"),mode);
  }
});

test("a missed door gets one retry without a lateral detour, then blocks only that crossing",async t=>{
  const {step,h,calls,memory,router,events,rows,far,c}=await passageScene(t);
  h.snap.pose.x=11.75;
  step(1000);step(1500);step(2500);
  step(4000);
  assert.equal(memory.pending.examined,true);
  step(6500);
  assert.equal(memory.pending,null);
  assert.equal(router.state,"WALK");
  step(11000);
  assert.equal(calls.length,1);
  assert.ok(!events.some(e=>e.type==="detour"));
  step(12500);step(13000);step(14000);
  assert.equal(memory.pending.retry,true);
  step(18000);step(19000);
  assert.deepEqual(calls,[["use",25],["use",25]]);
  assert.ok(memory.cooldown["door:25"]>100000);
  assert.ok(!events.some(e=>e.kind==="leave" || e.type==="error"));
  delete rows[25];
  step(80000);
  assert.equal(c.goal,undefined);
  rows[25]={flags:0x1000,itemType:0,wcid:812,state:4};
  step(81000);
  assert.equal(c.goal?.objCellId,far);
  assert.equal(calls.length,2);
});

test("a nearby scout waypoint cannot advance on pursuit completion outside the requested cell",()=>{
  const here=0x32120141,there=here+1,pose={objCellId:here,x:6,y:10,z:1},moves=[];
  const r=new RynthRouter({TryGetPlayerPose:()=>pose,MoveToPosition:(...a)=>!!moves.push(a),
    GetPursuitStatus:()=>({now:2}),StopCompletely:()=>{}},{log:()=>{}});
  r.follow([{lb:there,x:7,y:10,z:1,arriveM:1.65,enterCell:true}]);
  r.tick();
  assert.equal(r.state,"WALK");
  assert.ok(moves[0][1]>7);
  pose.objCellId=there;
  r.tick();
  assert.equal(r.state,"DONE");
});

test("a thin doorway keeps the far leg until crossing even when the door pivot falls behind",async t=>{
  const {router,h,step,calls,door,far,frame}=await passageScene(t);
  const legs=router.route.filter(l=>l.passage?.guid===25);
  assert.equal(legs.length,4);
  assert.deepEqual(legs.filter(l=>l.enterCell).map(l=>l.lb),[far]);
  assert.equal(legs[1].lb,frame);
  const moves=[];
  const r=new RynthRouter({TryGetPlayerPose:()=>h.snap.pose,MoveToPosition:(...a)=>!!moves.push(a),
    GetPursuitStatus:()=>({now:2}),StopCompletely:()=>{}},{log:()=>{}});
  door.x=11.75;
  h.snap.pose.x=11.9;
  r.follow(legs);
  for (let n=0;n<6;n++) r.tick();
  assert.equal(r.leg,3);
  assert.ok(moves.at(-1)[1]>legs[3].x);
  router.leg=3;
  step(1000);step(1500);step(2500);
  assert.deepEqual(calls,[["use",25]]);
  Object.assign(h.snap.pose,{x:12.75,objCellId:far});
  r.tick();
  assert.equal(r.state,"DONE");
});

test("a losing portal hint does not cancel and restart the same productive walk",()=>{
  const {m}=afterDeath(14),key="revisit:"+oldEntrance;
  m.places[key]={at:700000,streak:11,cost:12000,outcome:"blocked"};
  m.sites={source:{objCellId:0x32120001,x:35,y:10,z:1,at:710000,kills:2,level:26}};
  const f=scene({},[],m);
  for (const ms of [800000,800500,801000,801500,802000]) f.step(ms);
  assert.equal(f.c.goal.kind,"revisit");
  assert.ok(!f.c.goal.returnPortal);
  assert.equal(f.events.filter(e=>e.type==="decision").length,1);
  assert.equal(f.c.bot.router.state,"WALK");
});

test("a long walk earns time only by entering new rooms on its route",async t=>{
  for (const mode of ["progress","loop","off-route","stationary","limit"]) {
    const {step,h,router,events,rows,frame,here,far,c}=await passageScene(t);
    rows[25].state=4;
    const key=c.goal.key;
    const enter=(ms,id,x)=>{
      Object.assign(h.snap.pose,{objCellId:id,x});
      step(ms);
    };
    router.leg=1;
    enter(30000,mode==="off-route"?here+10:mode==="stationary"?here:frame,12.2);
    if (mode==="progress") enter(37000,far,15);
    if (mode==="loop") {
      enter(47000,here,10);
      enter(61000,frame,12.2);
      enter(68000,here,10);
    }
    if (mode==="limit") {
      for (let i=1;i<=3;i++) {
        router.route[1].lb=far+i;
        enter(30000+29000*i,far+i,i%2?15:12);
      }
      enter(121000,far,16);
    }
    if (mode==="off-route" || mode==="stationary") enter(37000,here,10);
    assert.equal(events.find(e=>e.type==="outcome" && e.key===key)?.outcome,
      mode==="progress"?"success":"timeout",mode);
    assert.ok(!events.some(e=>e.type==="error"),mode);
  }
});

test("an indoor retreat rests in a clear room, drops a newly occupied refuge and never scouts while hurt",async t=>{
  for (const occupied of [false,true]) {
    const {step,h,c,events,rows,door,here,far}=await passageScene(t);
    rows[25].state=4;
    rows[40]={flags:16,itemType:16,wcid:544,level:20};
    h.TryGetObjectPosition=id=>id===25?{...door}:{objCellId:far,x:id===40?24:10,y:10,z:1};
    Object.assign(h.snap.pose,{objCellId:far,x:16});
    c.stats.vitals[1].current=25;
    step(1000);
    assert.equal(c.goal?.objCellId,here);
    assert.ok(c.goal.refuge);
    if (occupied) rows[41]={...rows[40]};
    else Object.assign(h.snap.pose,{objCellId:here,x:10});
    step(1500);step(4000);
    assert.equal(c.goal,undefined);
    assert.equal(events.some(e=>e.type==="retreat-end"),!occupied);
    assert.equal(events.filter(e=>e.type==="decision" && e.retreat).length,1);
    assert.ok(!events.some(e=>e.type==="error"));
  }
});

test("only a fresh appraisal of the pending door can resolve silence, never a use acknowledgement",()=>{
  for (const mode of ["open","locked","stale","failed","wrong","interrupted"]) {
    const {step,memory,event,h,c,rows,ids}=gateFixture();
    c.finish("contact");
    delete rows[5];
    rows[9]={distance:1,wcid:43,itemType:0,flags:0x1000};
    h.TryGetObjectState=()=>0;
    h.TryGetObjectBoolProperty=()=>false;
    h.TryGetObjectAppraisal=()=>({identifySuccess:mode!=="failed",guid:mode==="stale"?6:9,
      properties:{bools:{Open:true,Locked:mode==="locked"}}});
    memory.pending={kind:"door",key:"door:9",guid:9,wcid:43,sent:200000};
    event({kind:K.USE_DONE});
    event({kind:K.OBJECT_APPRAISED,u32:9});
    step(200500);
    assert.ok(memory.pending.acknowledged && !memory.pending.appraisedOpen);
    step(201500);
    assert.deepEqual(ids,[9]);
    if (mode==="interrupted") memory.pending.interrupted=true;
    event({kind:K.OBJECT_APPRAISED,u32:mode==="wrong"?8:9});
    step(202000);
    const events=c.sample().events;
    assert.equal(events.some(e=>e.type==="confirmed" && e.kind==="door"),mode==="open",mode);
    if (mode==="locked") assert.ok(memory.cooldown["door:9"]>300000);
    if (["stale","failed","wrong"].includes(mode)) assert.ok(memory.pending);
  }
});

function specimen(n) {
  return {name:"Shardwear "+n,itemType:2,flags:18,wcid:820+n,distance:1.2};
}
function received(f,rows,n,at) {
  assert.deepEqual(f.calls.at(-1),["take",n]);
  f.inventory.push({...rows[n],guid:n,stackSize:1});
  delete rows[n];
  f.step(at);
}
const again=memory=>JSON.parse(JSON.stringify(memory));
test("the outdoor budget preserves live requests and expires on actual progress",()=>{
  const rows={1:guideNpc()},f=scene(rows);
  f.step(0);
  f.reply("Quartz Diver tells you, Gather 1 piece of armor.");
  f.step(3400);
  const model=f.c.interactions.model;
  for (let i=0;i<3;i++) {
    const g={kind:"open",key:"open:"+i,wcid:312+i,start:4000};
    f.c.now=6000+i;
    model.selected(g);
    model.outcome(g,"blocked");
  }
  assert.equal(model.exploreField(),true);
  rows[2]=specimen(2);
  const resumed=scene(rows,[],again(f.memory));
  resumed.step(10000);
  assert.equal(resumed.c.interactions.model.exploreField(),true);
  assert.deepEqual(resumed.calls,[["take",2]]);
  received(resumed,rows,2,11000);
  assert.equal(resumed.c.interactions.model.exploreField(),false);
  assert.equal(resumed.memory.pending.reason,"report");
});

test("an indoor collection survives a checkpoint, death, expiry and a different reminder",()=>{
  const rows={1:guideNpc(),2:specimen(2)}, f=scene(rows);
  const room=0x30010131;
  f.h.snap.pose.objCellId=room;
  f.step(0);
  f.reply("Quartz Diver tells you, Gather 3 different pieces of armor.");
  f.step(3500);
  received(f,rows,2,4100);
  const job=Object.values(f.memory.discovery.jobs)[0];
  assert.equal(job.needed,3);
  assert.deepEqual(job.found,[822]);
  assert.equal(f.memory.discovery.skills["inside:talk"].n,1);
  // No fabricated completion when the NPC changes the subject.
  f.c.interactions.model.talk({id:job.id,collect:0},job,"nearly there",f.inventory,[]);
  f.c.died();
  const root=mkdtempSync(join(tmpdir(),"player-learn-"));
  const {id,digest}=playerProfile(world,login);
  let db;
  try {
    createCampaign(root,id,{profile:digest,variant:"player"});
    db=new Store(root,id);
    db.claim(login);
    db.save({memory:f.memory,events:f.events},true);
    assert.equal(db.summary().learning.open,1);
    db.release(); db.db.close(); db=new Store(root,id);
    const bag=again(f.inventory);
    bag[0].equipMask=16;
    const scene2={9:guideNpc(),3:specimen(3),4:specimen(4)};
    const resumed=scene(scene2,bag,db.memory);
    resumed.h.snap.pose.objCellId=room;
    resumed.step(1810000);
    resumed.step(1810600);
    const plan=resumed.events.find(e=>e.type==="plan");
    assert.deepEqual(plan?.steps,["take","take","report"]);
    received(resumed,scene2,resumed.calls.at(-1)[1],1811200);
    received(resumed,scene2,resumed.calls.at(-1)[1],1811800);
    assert.deepEqual(resumed.calls.at(-1),["use",9]);
    assert.equal(resumed.memory.pending.reason,"report");
    resumed.reply("Quartz Diver tells you, Very well done.");
    resumed.step(1815200);
    const d=resumed.memory.discovery;
    assert.equal(d.jobs[job.id].status,"reported");
    assert.ok(d.skills["collect:take"].n>=3);
    assert.ok(d.plans>=3);
    assert.doesNotMatch(JSON.stringify([resumed.memory,resumed.events]),/Diver|Shardwear|nearly|Gather|very well/i);
  } finally {db?.db.close();rmSync(root,{force:true,recursive:true});}
});

test("lost, duplicated and missing pieces cannot trigger a collection report",()=>{
  const rows={1:guideNpc(),2:specimen(2)},f=scene(rows);
  f.step(0);f.reply("Quartz Diver tells you, Find 2 pieces of armor.");f.step(3100);
  received(f,rows,2,3900);
  f.inventory.pop();
  rows[3]=specimen(3);
  const r=scene(rows,[],again(f.memory));
  r.step(28000);
  received(r,rows,3,29000);
  assert.ok(!r.calls.some(([op])=>op==="use"));
  assert.equal(Object.values(r.memory.discovery.jobs)[0].status,"open");
});

test("a pickup from a matching corpse needs a receipt and replication to predict a hunt",()=>{
  const f=scene({}), model=f.c.interactions.model, loot=questItem(), items=[];
  let corpse=10;
  const pose=f.h.snap.pose;
  f.h.TryGetObjectName=g=>g===corpse?"Cache of Wild Plume":loot.name;
  f.h.GetGroundContainerId=()=>corpse;
  f.h.GetContainerContents=()=>[loot.guid];
  f.h.TryGetObjectWcid=()=>loot.wcid;
  f.h.TryGetObjectPosition=()=>pose;
  function trial(at,single,confirmed) {
    f.c.now=at;
    model.kill({...pose,label:"wild plume",wcid:521,at},single);
    model.pickup(loot.guid,++corpse,items);
    f.c.now+=2000;
    model.observe(confirmed?[loot]:[]);
    model.reset();
  }
  trial(1000,true,false); trial(21000,false,true);
  assert.deepEqual(f.memory.discovery.sources,{});
  const request={prey:[],wanted:[loot.wcid]};
  trial(41000,true,true);
  assert.ok(!model.leads(request,521));
  trial(61000,true,true);
  assert.ok(model.leads(request,521));
  assert.ok(!model.leads(request,522));
  const s=scene({1:guideNpc()},[],again(f.memory));
  s.step(65000);s.reply("Quartz Diver tells you, Bring me the Cloud Shard.");s.step(68100);
  const j=Object.values(s.memory.discovery.jobs)[0];
  assert.equal(j.lead,loot.wcid);
  assert.deepEqual(j.wanted,[],"a statistical lead must not authorize a pickup");
  const hunter={kind:"hunt",score:40,wcid:521,distance:5};
  s.c.interactions.model.plan([hunter],[]);
  assert.deepEqual(hunter.plan.steps,["hunt","loot","talk"]);
  const independent=scene({});
  assert.deepEqual(independent.memory.discovery.sources,{});
  assert.doesNotMatch(JSON.stringify(s.memory),/Shard|Plume|Diver/);
});

test("learning a dialogue pattern never gives an item on an inferred request",()=>{
  let memory=freshMemory(3);
  for (let n=0;n<2;n++) {
    const item={...questItem(),wcid:570+n,name:"Sky Stone "+n};
    const f=scene({1:{...guideNpc(),wcid:900+n}},[item],memory);
    f.step(n*10000);
    f.reply("Quartz Diver tells you, Bring me the "+item.name+".");
    f.step(n*10000+3100);
    assert.deepEqual(f.calls.at(-1),["give",1,201,1]);
    f.reply("You give Quartz Diver "+item.name+".");
    f.inventory.splice(0,1,{guid:98,wcid:871,name:"Pebble"});
    f.step(n*10000+3800);
    memory=again(f.memory);
  }
  assert.ok(Object.values(memory.discovery.patterns).some(p=>p.wins===2));
  const other=scene({1:guideNpc()},[questItem()],memory);
  other.step(30000);
  other.reply("Quartz Diver tells you, Show me the Cloud Shard.");
  other.step(33500);
  assert.deepEqual(other.calls,[["use",1]]);
  assert.ok(Object.values(memory.discovery.responses).some(r=>r.hint===567));
  assert.doesNotMatch(JSON.stringify(memory),/Cloud|Sky Stone|Show|Diver/);
});

test("unproductive replies lose novelty and approach failures stay distinct from use failures",()=>{
  const original=scene({1:guideNpc()});
  original.step(0); original.reply("Quartz Diver tells you, Hello."); original.step(3200);
  const f=scene({1:guideNpc()},[],again(original.memory));
  f.step(960000);
  assert.equal(f.c.goal.reason,"recheck");
  f.reply("Quartz Diver tells you, Hello."); f.step(963200);
  const d=f.memory.discovery;
  assert.equal(Object.values(d.responses)[0].repeats,1);
  assert.ok(d.episodes.some(e=>e.kind==="effect" && e.action==="talk" && !e.changed));
  const model=f.c.interactions.model;
  const g={kind:"portal",key:"portal:88:4",wcid:88,start:963200};
  model.selected(g);model.outcome(g,"blocked");
  assert.ok(model.adjust(g,g.fromTile,0)<model.adjust(g,"another",0));
  assert.equal(d.effects["outside:portal:88"],undefined);
  const attempt={...g,learned:false,issued:true};
  model.outcome(attempt,"unconfirmed");
  model.outcome(attempt,"unconfirmed");
  assert.equal(d.effects["outside:portal:88"].tries,1);
  for (let i=0;i<400;i++) model.outcome({...g,learned:false,wcid:1000+i,key:"k"+i},"unconfirmed");
  assert.ok(Object.keys(d.effects).length<=192 && Object.keys(d.routes).length<=160);
  assert.equal(d.episodes.length,96);
});

test("repeated dry walks back off locally and reopen when the player discovers a new room",()=>{
  const f=scene({}),model=f.c.interactions.model;
  f.c.now=5000;
  const goal={kind:"leave",key:"leave:110",start:5000};
  for (let n=0;n<2;n++) {
    const g={...goal};
    model.selected(g);
    model.outcome(g,"blocked");
    assert.equal(model.exhausted(g,g.fromTile),n===1);
    assert.ok(!model.exhausted(g,"other-side"));
  }
  f.memory.metrics.discoveries++;
  assert.ok(!model.exhausted(goal,f.memory.discovery.episodes.at(-1).from));
});

test("a repeated instruction is not completion, and a second live reply is paced",()=>{
  const rows={1:guideNpc(),2:specimen(2)},f=scene(rows);
  const request="Quartz Diver tells you, Gather 1 piece of armor.";
  f.step(0);f.reply(request);f.step(3300);
  received(f,rows,2,4300);
  assert.equal(f.memory.pending.reason,"report");
  f.reply(request); f.step(7500);
  assert.equal(Object.values(f.memory.discovery.jobs)[0].status,"open");
  assert.equal(f.calls.length,3);
  assert.ok(Object.values(f.memory.discovery.responses)[0].retry>7500);
});

test("the same planner works with new identities, quantities and categories",()=>{
  for (const [n,type,name] of [[1,1,"weapons"],[4,4,"clothing"],[6,2,"armor"]]) {
    const speaker="Witness "+n;
    const rows={11:{name:speaker,wcid:1200+n,distance:1}};
    for (let k=1;k<=n;k++) rows[k]={...specimen(k),itemType:type,wcid:7300+n*10+k};
    const f=scene(rows);
    f.step(0);
    f.reply(speaker+" tells you, Collect "+n+" different pieces of "+name+".");
    f.step(3400);
    assert.deepEqual(f.events.find(e=>e.type==="plan").steps,[...Array(n).fill("take"),"report"]);
    for (let k=0;k<n;k++) received(f,rows,f.calls.at(-1)[1],4400+1000*k);
    assert.deepEqual(f.calls.at(-1),["use",11]);
  }
});

test("an indoor loop spans distinct targets, ends on evidence and cannot follow a player across rooms",()=>{
  const f=scene({}), model=f.c.interactions.model;
  const base=0x43210121;
  f.h.snap.pose.objCellId=base;
  for (let n=0;n<5;n++) {
    f.c.now=200000+15000*n;
    const g={kind:n%2?"scout":"talk",key:"route:"+n,wcid:n+10,start:f.c.now-14000};
    model.selected(g);
    f.h.snap.pose.objCellId=base+n%2;
    model.outcome(g,"blocked");
    if (n<4) assert.equal(model.loop(String(base)),undefined);
  }
  assert.ok(model.loop(String(base)).has("talk:10"));
  assert.equal(model.loop(String(base+7)),undefined);
  const saved=again(f.memory);
  for (const event of ["progress","discovery","door","outside","timeout","restart"]) {
    const r=scene({},[],again(saved));
    r.h.snap.pose.objCellId=event==="outside"?0x43210011:base;
    r.c.now=event==="timeout"?610000:264000;
    if (event==="progress") r.memory.progress=261000;
    if (event==="discovery") r.memory.metrics.discoveries++;
    if (event==="door") r.c.interactions.model.receipt({kind:"door",wcid:581},true);
    assert.equal(!!r.c.interactions.model.loop(String(base)),event==="restart",event);
  }
});

test("a nearby vendor on another floor cannot earn a visit without a vendor response",()=>{
  for (const state of ["DONE","FAILED"]) {
    const rows={81:{flags:516,wcid:903,itemType:16,distance:4,name:"Stranger"}};
    const f=scene(rows),pose=f.h.snap.pose;
    f.h.TryGetObjectPosition=()=>({...pose,z:pose.z+4});
    f.step(195000);
    assert.equal(f.c.goal?.kind,"shop");
    f.c.bot.router.state=state;
    f.step(196000);
    assert.deepEqual(f.calls,[]);
    const effect=f.events.find(e=>e.type==="player-learning");
    assert.equal(effect.result,"blocked");
    assert.equal(effect.approach,true);
    assert.equal(f.memory.discovery.effects["outside:shop:903"],undefined);
  }
});

test("checking for a lesson near reserve is limited to a matching fresh kill within reach",()=>{
  const loot={enabled:true,state:"SCAN"};
  const f=scene({},[],freshMemory(923),loot);
  const model=f.c.interactions.model, pose=f.h.snap.pose;
  let victim=44,range=5;
  Object.assign(f.h,{
    TryGetPackRoom:()=>({freeItemSlots:8}),CanUseObject:()=>true,
    TryGetKnownSpells:()=>[818],TryGetSpellRecord:id=>({id,components:[]}),
    TryGetObjectPosition:()=>({...pose,x:pose.x+range}),
    TryGetObjectName:()=>"Remains of a bird",TryGetObjectInstanceIdProperty:()=>victim
  });
  f.step(1000);
  const observe=()=>model.kill({...pose,label:"bird",wcid:55,at:f.c.now,guid:victim},true);
  observe();
  assert.equal(loot.allowSearch(88,{}),false);
  range=1;
  victim=45;
  assert.equal(loot.allowSearch(88,{}),false);
  victim=44;
  const first={};
  assert.equal(loot.allowSearch(88,first),true);
  assert.equal(loot.allowSearch(88,first),true);
  f.c.now+=4100;
  assert.equal(loot.allowSearch(88,first),false);
  victim=46;
  observe();
  assert.equal(loot.allowSearch(90,{}),false);
  f.c.now+=90000;
  victim=47;
  observe();
  assert.equal(loot.allowSearch(97,{}),true);
  assert.equal(f.events.filter(e=>e.type==="lesson-search").length,2);
});

test("a profitable safe run can prompt a fresh, appraised, untried crossing",()=>{
  for(const mode of ["ready","short","returning","supply","recent","entered","blocked","missing","restricted","quest","threat"]) {
    const rows={1:{wcid:701,flags:0x40000,itemType:65536,distance:14}};
    const f=widerField(rows), p=f.h.snap.pose;
    const key="portal:701:"+tile({...p,x:p.x+14});
    f.memory.progress=335000;
    const ints={MinLevel:mode==="restricted"?40:3};
    const strings=mode==="quest"?{QuestRestriction:"condition"}:{};
    if (mode!=="missing") f.h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints,strings}});
    f.trip.lowCost=mode!=="short";
    if (mode==="returning") f.trip.back=true;
    if (mode==="supply") f.c.pack=()=>({free:15,kitUses:2});
    if (mode==="recent") f.memory.cooldown.untriedPortal=400000;
    if (mode==="entered") f.memory.portals[key]={at:119000,life:0};
    if (mode==="blocked") f.memory.places[key]={at:129000,failures:1};
    if (mode==="threat") rows[2]={name:"A",flags:20,wcid:321,distance:10,level:15};
    f.step(338000);
    assert.equal(f.c.goal?.kind==="portal",mode==="ready",mode);
    if (mode!=="ready") continue;
    assert.equal(f.c.goal.key,key);
    assert.ok(f.c.goal.untried);
    assert.ok(f.memory.cooldown.untriedPortal>338000);
    assert.equal(f.memory.portals[key],undefined);
    ints.MaxLevel=2;
    f.step(338600);
    assert.equal(f.c.goal,undefined);
    assert.equal(f.memory.portals[key],undefined);
    assert.equal(f.calls.length,0);
  }
});

test("an entrance sighting is only a bounded direction, never a remote crossing",()=>{
  const f=familiarField(), m=f.memory, model=f.c.interactions.model;
  const p=f.h.snap.pose;
  f.combat.mode=2;
  const study=f.c.encounters;
  f.c.now=320000;
  for(let i=0;i<12;i++) {
    const actor={guid:81,wcid:236,level:15,at:f.c.now};
    study.begin();study.see(actor,"a");study.track(actor);
    for (const e of [{type:"evadedAttacker",attackerName:"A"},{type:"damageDealt",defenderName:"A",damage:8}])
      study.event({kind:K.COMBAT_EVENT,text:JSON.stringify(e)});
    f.c.now+=1000;
    study.kill(actor.guid,1);study.award({wcid:236,gain:82});
  }
  f.h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MaxLevel:43}}});
  p.objCellId+=0x01000000;
  const seen={...p,kind:"portal",distance:15,x:p.x+15};
  for(let i=1;i<=45;i++) {
    seen.guid=i+30;
    seen.wcid=i;
    assert.ok(model.opening(seen,"portal:"+i+":"+tile(seen)));
    f.c.now+=1;
  }
  p.objCellId-=0x01000000;
  assert.equal(Object.keys(m.discovery.openings).length,32);
  const row=Object.values(m.discovery.openings)[0];
  assert.equal(row.guid,undefined);
  assert.equal(row.wcid,undefined);
  f.c.now=337000;
  f.memory.metrics.lastXpMs=f.c.now;
  f.step(f.c.now);
  assert.equal(f.c.goal.kind,"scout");
  assert.ok(f.c.goal.distance<=55);
  assert.equal(f.c.goal.guid,undefined);
  assert.ok(m.discovery.outing.entrance);
  assert.equal(m.discovery.outing.toward.objCellId,seen.objCellId);
  assert.ok(Math.cos(f.c.goal.bearing)>.5);
  f.c.finish("success");
  p.objCellId=seen.objCellId;
  f.step(358000);
  assert.equal(m.discovery.outing.entrance,undefined);
  assert.notEqual(f.c.goal?.kind,"portal");
  assert.equal(f.calls.length,0);
});

test("the player asks for one safe stack merge, waits for quantities, then releases the slot",()=>{
  const make=(guid,stackSize)=>({guid,stackSize,name:"Test",wcid:182,itemType:64,maxStackSize:20,
    containerId:0,equipMask:0,flags:2});
  const f=scene({},[make(300,3),make(301,14)]);
  f.h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{}}});
  f.h.MergeStacks=(src,dst,amount)=>!!f.calls.push(["merge",src,dst,amount]);
  f.step(1500);
  assert.deepEqual(f.calls,[["merge",300,301,3]]);
  f.inventory.shift();
  f.step(2150);
  assert.equal(f.memory.pending?.kind,"merge");
  assert.equal(f.calls.length,1);
  f.inventory[0].stackSize=17;
  f.step(3100);
  assert.equal(f.memory.metrics.merges,1);
  assert.equal(f.events.filter(e=>e.type==="confirmed" && e.kind==="merge").length,1);
  f.inventory.push(make(302,2));
  f.step(4200);
  assert.equal(f.calls.length,1);
});

test("a full main pack can recover space below practice health only at a quiet reserve",()=>{
  const item=(guid,wcid,containerId)=>({guid,stackSize:3,name:"Test",wcid,itemType:64,maxStackSize:20,
    containerId,equipMask:0,flags:2});
  const cases=["clear","healthy","side","low","tired","threat","guard","outing","main","unknown","room","missing","gear"];
  for (const mode of cases) {
    const f=scene(mode==="threat"?{3:{name:"Synthetic",wcid:20,level:6,distance:40,flags:16,itemType:16}}:{},
      [item(101,78,1),item(102,78,2),item(103,79,1),item(104,79,0)]);
    if (mode==="side") f.inventory.pop();
    f.c.stats.vitals[1].current=mode==="healthy"?95:mode==="low"?84:85;
    f.c.stats.vitals[3].current=mode==="tired"?74:75;
    f.h.TryGetPackRoom=()=>({freeItemSlots:mode==="missing"?undefined:mode==="room"?9:8,
      main:mode==="unknown"?undefined:{free:mode==="main"?1:0}});
    if (mode==="guard") f.combat.attacker=3;
    if (mode==="outing") f.memory.discovery.outing={home:{...f.h.snap.pose},start:1000,radius:300,kills:0,peak:0};
    if (mode==="gear") f.memory.armorTrial={mask:2,sent:1500};
    f.h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{}}});
    f.h.MergeStacks=(src,dst,n)=>!!f.calls.push(["merge",src,dst,n]);
    f.step(2000);
    const expected=mode==="side"?[["merge",102,101,3]]:
      ["clear","healthy"].includes(mode)?[["merge",104,103,3]]:[];
    assert.deepEqual(f.calls.filter(a=>a[0]==="merge"),expected,mode);
    if (expected.length) {
      assert.equal(f.calls.length,1);
      assert.equal(f.memory.pending?.kind,"merge");
      assert.equal(f.c.goal,undefined);
    }
  }
});

test("stack work defers to safety, appraisals and a previous refusal",()=>{
  const item=guid=>({guid,stackSize:5,name:"Test",wcid:218,itemType:64,maxStackSize:20,
    containerId:0,equipMask:0,flags:2});
  for (const mode of ["unsupported","busy","reserve","retained","refused","outing","foe"]) {
    const f=scene(mode==="foe"?{3:{name:"Synthetic",wcid:20,level:6,distance:4,flags:16,itemType:16}}:{},
      [item(801),item(802)]);
    if (mode==="reserve") f.h.TryGetPackRoom=()=>({freeItemSlots:13});
    if (mode==="busy") f.h.GetBusyState=()=>true;
    if (mode==="unsupported") f.h.has=name=>name!=="MergeStacks";
    if (mode==="outing") f.memory.discovery.outing={home:{...f.h.snap.pose},start:1000,radius:300,kills:0,peak:0};
    f.h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,
      properties:{ints:{},bools:{Retained:mode==="retained" && guid===801}}});
    f.h.MergeStacks=(src,dst,n)=>{f.calls.push(["merge",src,dst,n]);return false;};
    f.step(2000);
    if (mode==="refused") {
      assert.equal(f.memory.pending,null);
      assert.ok(f.memory.cooldown["merge:218"]>32000);
      f.step(36000);
    }
    assert.equal(f.calls.filter(a=>a[0]==="merge").length,mode==="refused"?1:0,mode);
    assert.equal(f.memory.metrics.merges || 0,0);
  }
});

test("an observed access refusal still permits one exact local lead on a productive hunt",()=>{
  const f=gateFixture();
  f.event({kind:K.CHAT_RECEIVED,u32:0x474,u32b:7});
  f.h.TryGetObjectStringProperty=(id,n)=>id===5 && n===16?"Consult the Quartz Diver before entering.":undefined;
  f.rows[1]=guideNpc();
  f.memory.sites.home={...f.h.snap.pose,kills:15,level:8,xp:15000,at:200100};
  f.memory.progress=200100;
  f.step(201000);
  assert.equal(f.c.goal?.kind,"talk");
  assert.equal(f.c.goal?.reason,"mentioned");
  assert.equal(f.c.goal?.accessLead,true);
  assert.deepEqual(f.calls.at(-1),["use",1]);
  assert.ok(f.memory.cooldown[f.key]>201000);
  assert.equal(JSON.stringify(f.memory).includes("Quartz Diver"),false);
});

test("an access hint cannot promote ambiguous, stale, unsafe or unrelated encounters",()=>{
  for (const mode of ["stale","unrelated","ambiguous","distance","threat","budget","partial","travel-delay"]) {
    const f=gateFixture();
    f.event({kind:K.CHAT_RECEIVED,u32:mode==="travel-delay"?0x4a7:0x474,u32b:7});
    const hint=mode==="unrelated"?"A nearby task.":mode==="partial"?"Speak with Quartz Divers.":"Seek Quartz Diver.";
    f.h.TryGetObjectStringProperty=(id,n)=>id===5 && n===16?hint:undefined;
    f.rows[1]={...guideNpc(),distance:mode==="distance"?42:3};
    if (mode==="ambiguous") f.rows[2]={...guideNpc(),wcid:709};
    if (mode==="threat") f.combat.underAttack=()=>true;
    if (mode==="budget") f.memory.cooldown.accessLead=300000;
    const now=mode==="stale"?1200000:201000;
    f.memory.sites.home={...f.h.snap.pose,kills:15,level:8,xp:15000,at:now-900};
    f.memory.progress=now-900;
    f.step(now);
    assert.notEqual(f.c.goal?.kind,"talk",mode);
  }
});

test("a lost or unsafe lead is abandoned en route without penalizing the contact",()=>{
  for (const mode of ["missing","ambiguous","revoked","nearby"]) {
    const f=gateFixture();
    f.event({kind:K.CHAT_RECEIVED,u32:0x446,u32b:7});
    f.h.TryGetObjectStringProperty=(id,n)=>id===5 && n===16?"Ask Quartz Diver.":undefined;
    f.rows[1]={...guideNpc(),distance:8};
    f.memory.sites.home={...f.h.snap.pose,kills:15,level:8,xp:15000,at:200100};
    f.memory.progress=200100;
    f.step(201000);
    assert.equal(f.c.goal?.accessLead,true);
    const goal=f.c.goal.key;
    assert.equal(f.calls.length,0);
    f.rows[1].distance=2;
    if (mode==="missing") delete f.rows[1];
    if (mode==="ambiguous") f.rows[2]={...guideNpc(),wcid:357};
    if (mode==="revoked") f.memory.places[f.key].outcome="success";
    if (mode==="nearby") f.rows[3]={flags:16,wcid:721,itemType:16,distance:17,level:7};
    f.step(202100);
    assert.notEqual(f.c.goal?.key,goal,mode);
    assert.equal(f.calls.some(call=>call[0]==="use"),false,mode);
    assert.equal(f.memory.places[goal],undefined,mode);
  }
});

test("a merge can be refused by either stack while unrelated inventory errors are ignored",()=>{
  for (const guid of [81,82]) {
    const {event,memory,c}=gateFixture();
    memory.pending={kind:"merge",key:"merge:91",src:81,dst:82,wcid:91,itemType:64,amount:2,dstSize:3,sent:c.now};
    event({kind:K.INVENTORY_ACTION_FAILED,u32:83,u32b:11});
    c.observe();
    assert.equal(memory.pending?.refused,undefined);
    event({kind:K.INVENTORY_ACTION_FAILED,u32:guid,u32b:11});
    c.observe();
    assert.equal(memory.pending,null);
    assert.equal(memory.cooldown["merge:91"],c.now+120000);
    assert.equal(memory.metrics.merges || 0,0);
  }
});

test("player status reads a legacy journal and rolls up only newer receipts across checkpoints",()=>{
  const root=mkdtempSync(join(tmpdir(),"player-receipts-"));
  const {id,digest}=playerProfile(world,login);
  let s,reader;
  try {
    createCampaign(root,id,{profile:digest,variant:"player"});
    s=new Store(root,id);
    s.claim(login);
    const memory=freshMemory(1);
    const save=(elapsed,events,final=false)=>{
      memory.elapsed=elapsed;
      s.save({memory,events,action:"test"},final);
    };
    const counts=()=>s.db.prepare("SELECT * FROM player_receipts").all();
    save(1000,[{type:"confirmed",kind:"talk",at:900}]);
    s.db.exec("DROP TABLE IF EXISTS player_receipts"); // journal from before the rollup
    reader=new Store(root,id);
    reader.db.exec("PRAGMA query_only=ON");
    assert.deepEqual(reader.summary().objectives,{talk:1});
    assert.equal(s.db.prepare("SELECT 1 FROM sqlite_master WHERE name='player_receipts'").get(),undefined);
    save(2000,[{type:"xp",gain:11,contact:true,at:1800},{type:"confirmed",kind:"open",at:1900}],true);
    const first=counts();
    assert.equal(first.length,1);
    assert.deepEqual(JSON.parse(first[0].objectives),{talk:1,open:1});
    save(3000,[{type:"confirmed",kind:"give",sent:1500,at:2600},
      {type:"confirmed",kind:"give",sent:2700,at:3000},{type:"unconfirmed",kind:"take",at:3000}]);
    const expected={talk:1,open:1,give:2};
    for (const db of [s,reader,s]) {
      const result=db.summary();
      assert.deepEqual(result.objectives,expected);
      assert.equal(result.rewards,1);
    }
    assert.deepEqual(counts(),first);
    save(4000,[{type:"confirmed",kind:"cast",at:3900}],true);
    assert.equal(counts().length,1);
    assert.ok(counts()[0].through_seq>first[0].through_seq);
    assert.deepEqual(JSON.parse(counts()[0].objectives),expected);
    s.release();
    s.db.close();
    s=new Store(root,id);
    s.claim(login);
    save(5000,[{type:"confirmed",kind:"read",at:4900}]);
    assert.deepEqual(reader.summary().objectives,{...expected,read:1});
    assert.equal(s.summary().rewards,1);
  } finally {
    reader?.db.close();
    s?.release();
    s?.db.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test("a rolled back player save retries the checkpoint and its receipt totals together",()=>{
  const root=mkdtempSync(join(tmpdir(),"player-receipt-retry-"));
  const {id,digest}=playerProfile(world,login);
  let s;
  try {
    createCampaign(root,id,{profile:digest,variant:"player"});
    s=new Store(root,id);
    s.claim(login);
    const memory=freshMemory(1);
    memory.elapsed=1000;
    s.save({memory,events:[{type:"confirmed",kind:"talk"}]});
    memory.elapsed=121000;
    const sample={memory,events:[{type:"confirmed",kind:"unlock"}]};
    s.db.exec("CREATE TRIGGER abort_counts BEFORE INSERT ON player_receipts BEGIN SELECT RAISE(ABORT, 'simulated failure'); END");
    assert.throws(()=>s.save(sample),/simulated failure/);
    assert.equal(s.summary().seconds,1);
    assert.deepEqual(s.summary().objectives,{talk:1});
    s.db.exec("DROP TRIGGER abort_counts");
    s.save(sample);
    assert.equal(s.db.prepare("SELECT count(*) n FROM checkpoints").get().n,2);
    assert.deepEqual(JSON.parse(s.db.prepare("SELECT objectives FROM player_receipts").get().objectives),{talk:1,unlock:1});
    assert.equal(s.summary().seconds,121);
  } finally {
    s?.release();
    s?.db.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test("pack appraisal prefers possible healing and worn gear, but only verified usable charges count",()=>{
  const items=[{guid:20,wcid:21,itemType:2},{guid:30,wcid:31,itemType:2,equipMask:2},
    {guid:40,wcid:41,itemType:0x400000,flags:0x10000}];
  const f=scene({},items);
  f.tick(1500);
  assert.deepEqual(f.ids,[40]);
  assert.equal(f.c.pack().kitUses,0);
  f.tick(2000);
  assert.deepEqual(f.ids,[40]);
  f.tick(2300);
  assert.deepEqual(f.ids,[40,30]);
  f.tick(3100);
  assert.deepEqual(f.ids,[40,30,20]);
  let protectedItem=true;
  f.h.TryGetObjectAppraisal=guid=>guid!==40?null:{guid,identifySuccess:true,properties:{
    bools:{Retained:protectedItem},ints:{Structure:7},floats:{HealkitMod:1}}};
  f.tick(3900);
  assert.equal(f.c.pack().kitUses,0);
  protectedItem=false;
  f.tick(4700);
  assert.equal(f.c.pack().kitUses,7);
  assert.deepEqual(f.ids,[40,30,20]);
});

test("an unknown attacker still takes the first appraisal ahead of kit checks",()=>{
  const f=scene({12:{flags:16,itemType:16,distance:7,wcid:231}},
    [{guid:40,wcid:41,itemType:0x400000,flags:0x10000}]);
  f.combat.attacker=12;
  f.h.TryGetObjectName=guid=>String(guid);
  f.tick(1500);
  assert.deepEqual(f.ids,[12]);
  f.tick(2200);
  assert.deepEqual(f.ids,[12,40]);
});

test("recent pressure defers a fast edge result until a clear observation near the same fights",()=>{
  for (const mode of ["ready","pressure","distant","expired","hazard","supplies","low","danger","locked","nearby"]) {
    const rows={}, f=widerField(rows), pose=f.h.snap.pose;
    pose.objCellId+=0x01000000;
    pose.x=140;
    for (let i=0;i<3;i++) {
      f.c.now=f.memory.metrics.lastXpMs=350000+i*20000;
      f.c.award({pose,wcid:608,gain:82,creatureLevel:16});
    }
    assert.ok(f.model.promisingGround());
    f.combat.underAttack=()=>true;
    f.tick(391000);
    assert.ok(f.memory.discovery.outing);
    assert.equal(f.model.outing(null,false,false),f.trip);
    // The next safe look can be inside the radius and between decisions.
    pose.x=mode==="distant"?10:100;
    if (mode==="danger") f.memory.danger[tile(f.trip.edge.center)]=500000;
    if (mode==="hazard") f.model.caution();
    if (mode==="supplies") f.c.pack=()=>({free:16,kitUses:2});
    if (mode==="low") f.c.stats.vitals[3].current=61;
    if (mode==="locked") f.combat.locked=700;
    if (mode==="nearby") rows[33]={wcid:44,flags:16,itemType:16,level:7,distance:21};
    f.combat.underAttack=()=>mode==="pressure";
    f.tick(mode==="expired"?416000:410000);
    assert.equal(!f.memory.discovery.outing,mode==="ready",mode);
    assert.equal(f.events.filter(e=>e.type==="outing-end" && e.reason==="settled").length,mode==="ready"?1:0);
  }
});

test("one high reward among many ordinary gains preserves only safe, low-return search experience",()=>{
  for (const mode of ["ordinary","few","high","repeat","danger","peer"]) {
    const f=widerField(), pose=f.h.snap.pose;
    pose.x=180;
    for (let i=0;i<(mode==="few"?9:10);i++) {
      f.c.now=f.memory.metrics.lastXpMs=346000+i*9000;
      const gain=i===0?(mode==="high"?200:135):i===9 && mode==="repeat"?101:82;
      f.c.award({pose,wcid:701,gain,creatureLevel:mode==="peer"?25:16});
    }
    f.c.now=448000;
    if (mode==="danger") f.model.caution();
    assert.ok(f.model.outing(null,true,false)?.back,mode);
    pose.x=45;
    f.c.now+=19000;
    f.model.outing(null,true,false);
    assert.equal(f.memory.discovery.range?.count,mode==="ordinary"?3:undefined,mode);
  }
});

test("a stationary corpse search yields to sustained distant pressure, never a pending transfer",()=>{
  for (const mode of ["loss","ongoing","moving","brief","gap","transfer","reserved","pending","quiet"]) {
    const calls=[];
    const loot={enabled:true,state:"APPROACH",pendingItem:mode==="transfer"?8:null,reservePickup:mode==="reserved"?{}:null,
      yieldForRetreat:owns=>{calls.push(owns);loot.state="SCAN";return "APPROACH";}};
    const f=scene({3:{name:"3",flags:20,wcid:31,level:19,distance:22}},[],freshMemory(1),loot);
    const kernel=f.c.bot.kernel;
    kernel.action="Loot";
    let releases=0;
    kernel.unwedge={active:()=>!releases,cancel:()=>++releases};
    f.combat.attacker=mode==="quiet"?undefined:3;
    for (let i=0;i<=12;i++) {
      if (mode==="gap" && i>3 && i<10) continue;
      if (mode==="brief" && i===9) f.combat.attacker=undefined;
      if (mode==="moving") f.h.snap.pose.x+=2;
      if (mode==="loss" && i===2) f.c.stats.vitals[1].current=96;
      if (mode==="pending") f.memory.pending={kind:"heal",sent:i*1000,key:"heal:90",item:90,vital:1,before:100};
      f.tick(i*1000);
      const expected=Number(mode==="loss" && i>=4 || mode==="ongoing" && i>=12);
      assert.equal(calls.length,expected,mode);
      assert.equal(releases,expected,mode);
    }
    if (calls.length) assert.deepEqual(calls,[true]);
  }
});

test("a nearby ineligible opponent cannot repeatedly cancel a healthy recovery walk",()=>{
  const f=scene({1:{name:"1",flags:20,wcid:31,level:11,distance:8}});
  let cancelled=0;
  f.memory.cooldown["risk:31"]=90000;
  f.c.bot.kernel.unwedge={active:()=>true,cancel:()=>cancelled++};
  f.combat.attacker=1;
  f.tick(1000); f.tick(1900);
  assert.equal(cancelled,0);
  f.c.stats.vitals[1].current=74;
  f.tick(2900);
  assert.equal(cancelled,1);
});

test("a late appraisal localizes a harmless timeout and reports just that lock's exchanges",()=>{
  for (const mode of ["confirmed","unanswered","hurt"]) {
    const row={type:712,distance:8},f=assessmentFixture({11:row}), {c,combat}=f,study=c.encounters;
    c.memory.types[712]={level:12,at:0};
    combat.mode=2;
    const actor={wcid:712,guid:9,level:12};
    const send=data=>study.event({kind:K.COMBAT_EVENT,text:JSON.stringify(data)});
    for (let i=0;i<3;i++) {
      c.now=i*4000;
      study.begin();study.see({...actor,at:c.now},"other");study.track(actor);
      send({type:"damageDealt",defenderName:"other",damage:5});
      c.now+=2500;
      study.kill(actor.guid,1);
      study.award({wcid:712,gain:37});
    }
    combat.locked=combat.attacker=11;
    f.tick(12000);
    f.tick(24500);
    assert.deepEqual(f.ids,[11]);
    if (mode!=="unanswered") row.level=12;
    f.tick(25500);
    assert.equal(study.exchange(actor),undefined);
    send({type:"evadedAttacker",attackerName:"11"});
    send({type:"evadedAttacker",attackerName:"11"});
    send({type:"evadedTarget",defenderName:"unmatched"});
    if (mode==="hurt") send({type:"damageTaken",attackerName:"11",damage:2});
    f.tick(48000);
    const r=f.events.find(e=>e.type==="retreat");
    assert.equal(!!r?.local,mode==="confirmed",mode);
    assert.deepEqual(r.exchange,{ms:36000,mode:2,left:100,measured:mode!=="unanswered",landed:0,damage:0,
      stop:"bar",replyMs:22500,
      received:mode==="hurt"?1:0,taken:mode==="hurt"?2:0,defended:2,failed:0,terrain:0,fizzles:0});
    assert.equal(study.exchange({...actor,guid:11}),undefined);
  }
});
test("a harmless timeout after repeated paid wins parks the opponent and site without avoiding the type",()=>{
  for (const mode of ["local","few","different-mode","loss","regained","debit","prior-retreat","peer","reserve"]) {
    const actor={guid:11,wcid:647,itemType:16,flags:16,level:mode==="peer"?26:12,distance:8,health:1};
    const rows={11:actor}, f=scene(rows), study=f.c.encounters;
    f.combat.mode=mode==="different-mode"?4:2;
    for (let i=0;i<(mode==="few"?2:3);i++) {
      f.c.now=i*5000;
      study.track(actor);
      f.c.now+=2000;
      study.kill(11,1);
      study.award({wcid:647,gain:90});
    }
    if (mode==="prior-retreat") {study.track(actor);study.finish("retreats");}
    f.combat.mode=2;
    f.combat.locked=11;
    f.combat.disengage=()=>{f.combat.locked=undefined;};
    f.tick(16000);
    if (mode==="loss" || mode==="regained") {
      f.c.stats.vitals[1].current=95;
      f.tick(23000);
      if (mode==="regained") f.c.stats.vitals[1].current=100;
    }
    if (mode==="debit") study.event({kind:K.VITAL_HEALTH,u32:98,u32b:100,f32:100});
    if (mode==="reserve") f.c.stats.vitals[3].current=66;
    f.tick(52000);
    const local=mode==="local";
    assert.ok(f.retreated(),mode);
    assert.equal(!!f.events.find(e=>e.type==="retreat")?.local,local,mode);
    assert.equal(f.memory.cooldown["risk:647"]>52000,!local,mode);
    assert.ok(Object.values(f.memory.danger).some(t=>t>52000));
    if (!local) continue;
    f.h.snap.pose.x+=70;
    rows[12]={...actor,guid:12,distance:11};
    f.tick(69000);
    f.tick(70000);
    assert.equal(f.combat.allowTarget(11,8),false);
    assert.equal(f.combat.allowTarget(12,11),true);
    f.tick(83000);
    assert.equal(f.combat.allowTarget(11,8),true);
  }
});

test("player reconnect can restore a committed observer and still agree exactly with full replay",()=>{
  const root=mkdtempSync(join(tmpdir(),"player-observer-"));
  const {id,digest}=playerProfile(world,login);
  let s;
  try {
    createCampaign(root,id,{profile:digest,variant:"player"});
    const open=()=>{
      if (s) {s.release();s.db.close();}
      s=new Store(root,id);
      s.claim(login);
    };
    open();
    const memory=freshMemory(3);
    const revision="test-observer-1";
    const run=events=>{
      const teach=observer(memory.experience,()=>{},memory.metrics.lastXpMs);
      for (const e of events) {
        teach(e.type,e);
        if (e.type==="xp") memory.metrics.lastXpMs=e.at;
        memory.elapsed=e.at;
      }
      s.save({memory,events,emitted:events.length,action:"test"});
    };
    const session=at=>({type:"session",variant:"player",at});
    const choose=at=>({type:"decision",key:"walk",kind:"scout",source:"geometry",objCellId:0x12120001,distance:28,at});
    const contact=at=>({type:"outcome",key:"walk",outcome:"contact",at});
    const lock=at=>({type:"field-lock",wcid:11,at});
    const xp=at=>({type:"xp",gain:90,at});
    const win=at=>({type:"combat-yield",wcid:11,gain:90,at});
    memory.experience=s.playerExperience(revision);
    run([session(100),choose(300),contact(500),lock(500),xp(1400),win(1400),
      choose(1800),contact(1900),lock(1900)]);
    s.log("end",{at:2000});
    assert.equal(memory.experience.count,1);
    const mark=JSON.parse(s.row().sample).observer;
    assert.equal(mark.seq,s.db.prepare("SELECT max(seq) seq FROM events WHERE type='sample'").get().seq);
    assert.equal(s.db.prepare("SELECT count(*) n FROM events WHERE data->'observer' IS NOT NULL").get().n,0);
    open();
    const stored=s.playerExperience(revision);
    assert.equal(stored,s.memory.experience);
    assert.deepEqual(stored,evaluate(s.db).model);
    // A session censors an interrupted pull. It does not reset the XP clock.
    memory.experience=stored;
    run([session(2000),xp(2300),win(2300),choose(2800),xp(3000),choose(3100),{type:"death",at:4100}]);
    open();
    assert.equal(s.memory.experience.count,3);
    assert.deepEqual(s.playerExperience(revision),evaluate(s.db).model);
    assert.equal(s.playerExperience(revision),s.memory.experience);
    assert.notEqual(s.playerExperience("revision-2"),s.memory.experience);
    assert.deepEqual(s.playerExperience("revision-2"),evaluate(s.db).model);
  } finally {
    s?.release();
    s?.db.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test("legacy, altered, incomplete and out-of-date player observers fall back to journal replay",()=>{
  const root=mkdtempSync(join(tmpdir(),"player-fallback-"));
  const {id,digest}=playerProfile(world,login);
  let s;
  try {
    createCampaign(root,id,{profile:digest,variant:"player"});
    s=new Store(root,id);
    s.claim(login);
    const memory=freshMemory(3);
    memory.experience=newExperience();
    let at=1000;
    const save=(emitted=1)=>{
      memory.elapsed=++at;
      s.save({memory,emitted,events:[{type:"session",variant:"player",at}]});
    };
    const fallback=()=>{
      const result=s.playerExperience("rev-1");
      assert.notEqual(result,memory.experience);
      assert.deepEqual(result,evaluate(s.db).model);
    };
    save(); // previous format
    fallback();
    save();
    assert.equal(s.playerExperience("rev-1"),memory.experience);
    memory.experience.count++;
    fallback();
    memory.experience.count--;
    memory.elapsed+=1000;
    fallback();
    save(3); // two events missing from the transfer
    assert.equal(JSON.parse(s.row().sample).observer,undefined);
    save(4);
    assert.equal(JSON.parse(s.row().sample).observer,undefined);
    fallback();
    save();
    s.log("decision",{key:"walk",kind:"scout",source:"geometry",objCellId:0x12120001,distance:28,at:++at});
    s.log("xp",{gain:400,at:++at});
    fallback();
    assert.equal(s.playerExperience("rev-1").count,1);
  } finally {
    s?.release();
    s?.db.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test("a dropped player event stays detectable across subsequent reads of the bounded queue",()=>{
  const {c}=gateFixture();
  const initial=c.sample();
  assert.equal(initial.emitted,initial.events.length);
  for (let i=0;i<=1000;i++) c.emit("survey",{i});
  const sample=c.sample();
  assert.equal(sample.events.length,1000);
  assert.equal(sample.emitted-initial.emitted,1001);
  assert.equal(c.sample().emitted,sample.emitted);
});

test("repeated silent losses can defer selection but never drop a lock or stand down under attack",()=>{
  for (const mode of ["optional","engaged","close","pressure","other","updated","later"]) {
    const row={wcid:316,flags:20,level:mode==="updated"?16:0,name:"1",itemType:16,distance:mode==="close"?4:9};
    const f=scene({1:row});
    f.combat.mode=2;
    f.memory.types={316:{level:16}};
    for (let i=0;i<3;i++) {
      f.c.encounters.track({guid:24,wcid:mode==="other"?415:316});
      f.c.now+=2300;
      f.c.encounters.track(null);
    }
    if (mode==="engaged") f.combat.locked=1;
    if (mode==="pressure") f.combat.attacker=1;
    f.tick(mode==="later"?39000:8000);
    assert.equal(f.combat.allowTarget(1,row.distance),mode!=="optional",mode);
    assert.equal(f.memory.cooldown["risk:316"],undefined);
  }
});

import { fieldPressure, longerTrail, occupyLandblock, onwardChoice, openHeading } from "../rynth/cybernetic/player_field.js";

// A short, cheap run built through the ordinary fight and reward observers.
// Each victory is on the same side of the current position.
function paidField(angle=0,level=12,rows={},mode=2,start=1000000,loot) {
  const f=scene(rows,[],undefined,loot),{c,h,combat,memory:m}=f, study=c.encounters;
  const pose=h.snap.pose;
  pose.x=pose.y=96;
  const at=(along,across=0)=>({...pose,x:96+along*Math.cos(angle)-across*Math.sin(angle),
    y:96+along*Math.sin(angle)+across*Math.cos(angle)});
  c.pack=()=>({free:16,kitUses:12});
  combat.mode=mode;
  for (let i=0;i<14;i++) {
    c.now=start+i*10000;
    const actor={guid:8,wcid:318,level,at:c.now};
    study.begin(); study.see(actor,"actor"); study.track(actor);
    for (const data of [{type:"evadedAttacker",attackerName:"Actor"},
        {type:"damageDealt",defenderName:"Actor",damage:7}])
      study.event({kind:K.COMBAT_EVENT,text:JSON.stringify(data)});
    c.now+=1800;
    study.kill(actor.guid,1);
    c.award({wcid:318,creatureLevel:level,gain:81,pose:at(i%2?-38:-64,(i%3-1)*24)});
  }
  m.metrics.lastXpMs=c.now;
  const now=c.now+1000;
  const field=(threats=[],time=now,ready=true)=>fieldPressure(m,pose,time,threats,ready,c.interactions.model.siteLevel);
  return {...f,at,pose,now,field};
}

test("outdoor pressure favours the margin between repeated easy wins and excessive danger at any angle",()=>{
  for (const angle of [0,.71,Math.PI/2,-2.8]) for (const mode of [2,4,8]) {
    const {at,field}=paidField(angle,12,{},mode);
    const danger={...at(60),level:41};
    const value=(p,x,y)=>p.shift({...at(x,y),kind:"scout"});
    const easy=field(), both=field([danger]);
    assert.equal(easy.drive,1);
    assert.ok(value(easy,48,0)>value(easy,-48,0));
    for (const side of [-48,48]) {
      assert.ok(value(both,0,side)>value(both,48,0));
      assert.ok(value(both,0,side)>value(both,-48,0));
    }
    assert.equal(value(field(Array(40).fill(danger)),48,0),value(both,48,0));
  }
});

test("outdoor pressure requires evidence, fades on a dry walk and respects recovery and supplies",()=>{
  for (const missing of ["contact","fresh","local","loss","death","kits","health","stamina","indoors"]) {
    const f=paidField(), {memory:m,pose,now}=f;
    if (missing==="contact") m.encounters.baselines={};
    if (missing==="fresh") m.metrics.lastXpMs=now-60000;
    if (missing==="local") pose.x+=320;
    if (missing==="loss") m.lossAt=now-8000;
    if (missing==="death") m.recentDeaths=[now-10000];
    if (missing==="kits") f.c.pack=()=>({free:12,kitUses:5});
    if (missing==="health") f.c.stats.vitals[1].current=86;
    if (missing==="stamina") f.c.stats.vitals[3].current=63;
    if (missing==="indoors") pose.objCellId=0x32120101;
    f.step(now);
    assert.equal(f.c.goal?.coverageDrive,undefined,missing);
  }
});

test("outdoor pressure steers actual walks and still accepts an eligible hunt on uniformly easy ground",()=>{
  for (const kind of ["walk","threat","cooling","trial","hunt","return","lead"]) {
    const rows={},f=paidField(0,12,rows),{memory:m,now}=f;
    // Level 41 is exactly the first trial ceiling for this history.
    if (["threat","cooling","trial"].includes(kind))
      rows[9]={name:"9",wcid:808,level:kind==="threat"?42:41,flags:20,distance:60};
    if (kind==="cooling") m.cooldown.challenge=now+1000;
    if (kind==="hunt") rows[9]={name:"9",wcid:318,level:12,flags:20,distance:-16};
    if (kind==="return" || kind==="lead") m.discovery.outing={start:now-10000,home:f.at(-100),
      radius:480,peak:100,lowCost:true,back:kind==="return",...(kind==="lead" && {toward:f.at(-140)})};
    m.bearing=0;
    f.step(now);
    const g=f.c.goal;
    if (kind==="trial") {
      assert.equal(g.kind,"hunt");
      assert.equal(g.challenge.limit,41);
    } else if (kind==="walk" || kind==="threat" || kind==="cooling") {
      assert.equal(g.kind,"scout",kind);
      assert.equal(g.coverageDrive,100);
      assert.ok(kind==="walk"?Math.cos(g.bearing)>.7:Math.abs(Math.cos(g.bearing))<.3);
    } else {
      assert.equal(g.coverageDrive,undefined,kind);
      if (kind==="hunt") assert.equal(g.kind,"hunt");
      else assert.equal(g.outing,kind==="return"?"back":"out");
    }
  }
});

test("outdoor pressure distinguishes repeated coverage from easy opponents and expires warnings",()=>{
  const {memory:m,at,field,now}=paidField(0,24);
  assert.equal(field(),undefined);
  for (let i=-3;i<=1;i++) for (let j=-2;j<=2;j++) m.visits[tile(at(24*i,24*j))]=now-90000;
  const old=field();
  assert.ok(old.drive>0 && old.drive<=.55);
  assert.ok(old.shift({...at(54),kind:"scout"})>old.shift({...at(-54),kind:"scout"}));
  const key=tile(at(54));
  m.danger[key]=now+600000;
  const risk=field([],now,false);
  assert.ok(risk.shift({...at(54),kind:"scout"})<risk.shift({...at(-54),kind:"scout"}));
  assert.equal(field([],now+600001,false),undefined);
  assert.equal(field([{...at(50),objCellId:0x32120101,level:99}],now+600001,false),undefined);
});

import { worldXY } from "../rynth/nav_frame.js";

test("outdoor pressure can follow a strip across cell boundaries without oscillating",()=>{
  for (const angle of [0,Math.PI/2,.47]) {
    const rows={9:{name:"9",wcid:808,level:41,flags:20}};
    const {c,h,memory:m,step,pose,now}=paidField(angle,12,rows);
    const [u,v]=worldXY(pose.objCellId,pose.x,pose.y),a=Math.cos(angle),b=Math.sin(angle);
    let along=0,across=0;
    const offset=d=>({...pose,x:pose.x+a*(d-along),y:pose.y+b*(d-along)});
    h.TryGetObjectPosition=()=>offset(64);
    m.bearing=angle;
    m.cooldown.outing=now+600000;
    for (let i=0;i<10;i++) {
      step(now+i*7500);
      const g=c.goal;
      assert.equal(g?.kind,"scout");
      const [x,y]=worldXY(g.objCellId,g.x,g.y);
      along=(x-u)*a+(y-v)*b;
      across=(y-v)*a-(x-u)*b;
      assert.ok(Math.abs(along)<44,JSON.stringify({angle,i,along,across,g}));
      Object.assign(pose,{objCellId:g.objCellId,x:g.x,y:g.y});
      c.finish("success");
      c.award({wcid:318,creatureLevel:12,gain:81,pose:offset(-42)});
      m.metrics.lastXpMs=c.now;
    }
    assert.ok(Math.abs(across)>320);
  }
});

function observedEntrance(start=1000000,advertised) {
  const gate={wcid:705,flags:0x40000,itemType:65536,distance:15};
  const rows={11:gate};
  const f=paidField(0,12,rows,2,start), {h,pose,now}=f;
  const key="portal:705:"+tile(h.TryGetObjectPosition(11));
  h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:2},
    ...(advertised && {strings:{AppraisalPortalDestination:advertised}})}});
  f.memory.progress=now-2000;
  return {...f,gate,rows,key,landing:0x47010123,street:{...pose}};
}

test("a portal inspection keeps WCID, displayed limits and restrictions apart from actual travel",()=>{
  const gate={name:"Same label",flags:0x40000,itemType:65536,distance:12};
  const rows={71:{...gate,wcid:912},72:{...gate,wcid:913},73:{...gate,wcid:914}};
  const {h,combat,tick,memory:m,ids,events}=scene(rows);
  combat.attacker=89;
  h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:guid===71?
    {ints:{MinLevel:7,MaxLevel:19,PortalBitmask:32},strings:{QuestRestriction:"secret A",AppraisalPortalDestination:"A"}}:
    guid===72?{ints:{86:5,87:0,111:16,369:8},strings:{33:"flag B",38:"B"}}:{}});
  tick(2000);
  tick(2500);
  const key=wcid=>"portal:"+wcid+":"+tile(h.TryGetObjectPosition(71));
  const a=m.portalFacts[key(912)], b=m.portalFacts[key(913)], unknown=m.portalFacts[key(914)];
  assert.deepEqual([a.wcid,a.min,a.max,a.flags,a.requiresQuest],[912,7,19,32,true]);
  assert.deepEqual([b.wcid,b.min,b.max,b.flags,b.use,b.quest,b.requiresQuest],[913,5,0,16,8,true,undefined]);
  assert.notEqual(a.advertised,b.advertised);
  assert.deepEqual(unknown,{wcid:914,at:2000});
  assert.ok(!/Same label|secret A|flag B|guid|cell/.test(JSON.stringify(m.portalFacts)));
  assert.equal(events.filter(e=>e.type==="portal-appraisal").length,3);
  assert.deepEqual(m.portals,{});
  assert.deepEqual(ids,[]);
});

test("a current portal appraisal veto applies to trials and dry walks while flags retain their meanings",()=>{
  for (const [ints,strings,status,allow] of [
    [{MinLevel:27},{},2,false],[{MaxLevel:25},{},2,false],[{UseRequiresLevel:28},{},2,false],
    [{86:25,87:26,369:26},{},2,true],[{},{37:"Condition"},2,false],[{},{33:"Marker"},2,true],
    [{111:2},{},4,false],[{111:4},{},64,false],[{111:8},{},2,false],
    [{111:2},{},2,true],[{111:8},{},4,true],[{111:4},{},undefined,false],[{111:48},{},2,true]]) {
    for (const dry of [true,false]) {
      const f=dry?scene({6:{wcid:841,itemType:65536,flags:0x40000,distance:10}}):observedEntrance();
      f.h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints,strings}});
      f.h.TryGetPortalTraveller=()=>({pkStatus:status});
      f.step(dry?160000:f.now);
      const key=Object.keys(f.memory.portalFacts)[0];
      assert.equal(f.c.portalBook.allows(key),allow);
      if (strings[37]) assert.equal(f.c.portalBook.allows(key,true),true);
      if (!dry || !allow) assert.equal(f.c.goal?.kind==="portal",allow,JSON.stringify({ints,strings,status,dry}));
    }
  }
});

test("a reused portal handle needs a fresh response and never transfers its former occupant's record",()=>{
  const rows={2:{wcid:901,flags:0x40000,itemType:65536,distance:6}};
  const {c,memory:m,h,tick,events}=scene(rows);
  const read=()=>Object.values(m.portalFacts || {}).map(r=>[r.wcid,r.min]);
  let min=34;
  h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:min}}});
  tick(2000);
  rows[2].wcid=902;
  tick(3000);
  assert.deepEqual(read(),[[901,34]]);
  min=11;
  c.portalBook.forget(2);
  tick(4000);
  tick(5000);
  assert.deepEqual(read(),[[901,34],[902,11]]);
  min=22;
  c.portalBook.forget(2);
  tick(6000);
  assert.deepEqual(read(),[[901,34],[902,22]]);
  assert.equal(events.filter(e=>e.type==="portal-appraisal").length,3);
});

test("portal records ignore invalid responses, keep distinct locations and cap retained observations",()=>{
  const {c,memory:m,h}=scene({});
  const read=wcid=>c.portalBook.read({kind:"portal",wcid,guid:wcid+4},"portal:"+wcid+":1");
  for (const reply of [guid=>({guid,identifySuccess:false}),guid=>({guid:guid+1,identifySuccess:true}),
    guid=>({guid,wcid:900,identifySuccess:true}),guid=>({guid,identifySuccess:true,properties:{ints:{86:7,87:5}}})]) {
    h.TryGetObjectAppraisal=reply;
    assert.equal(read(52),false);
  }
  assert.ok(!m.portalFacts);
  h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{86:2}}});
  for (let i=100;i<=230;i++) { c.now+=500; read(i); }
  c.portalBook.read({kind:"portal",wcid:230,guid:873},"portal:230:2");
  assert.equal(Object.keys(m.portalFacts).length,128);
  assert.ok(!m.portalFacts["portal:100:1"]);
  assert.ok(m.portalFacts["portal:230:1"] && m.portalFacts["portal:230:2"]);
});

test("the normal portal identification gets a head start and at most one fallback per sighting",()=>{
  for (const auto of [true,false]) {
    const f=paidField(0,12,{20:{wcid:818,flags:0x40000,itemType:65536,distance:40}});
    const {h,ids,c,memory:m,events}=f, tick=ms=>f.tick(f.now+ms);
    h.autoIdentifiesPortals=true;
    tick(1000);
    const reply=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:11}}});
    if (auto) h.TryGetObjectAppraisal=reply;
    tick(2500);
    assert.deepEqual(ids,[]);
    for (let t=3000;t<=36000;t+=500) tick(t);
    assert.deepEqual(ids,auto?[]:[20]);
    h.TryGetObjectAppraisal=reply;
    tick(36500);
    const key=Object.keys(m.portalFacts)[0];
    assert.equal(m.portalFacts[key].min,11);
    c.portalBook.forget(20);
    tick(37000);
    assert.equal(events.filter(e=>e.type==="portal-appraisal").length,1);
    assert.deepEqual(ids,auto?[]:[20]);
  }
});

function passingEntrance(range=92) {
  const gate={wcid:722,flags:0x40000,itemType:65536,distance:range};
  const rows={41:gate},f=paidField(0,12,rows),{h,memory:m,c,now,pose}=f;
  const key="portal:722:"+tile(h.TryGetObjectPosition(41));
  const model=c.interactions.model;
  m.progress=now-500;
  const begin=(when=now+2000)=>{
    // Extend the synthetic low-cost run past the ordinary outing threshold.
    c.now=when;
    for (let i=0;i<2;i++) c.award({pose,wcid:318,creatureLevel:12,gain:81});
    m.discovery.smaller.start=when-302000;
    m.metrics.lastXpMs=when;
    return model.outing(pose,true,false);
  };
  return {...f,gate,rows,key,model,begin};
}

test("a passing glimpse offers a later look, never remote use or permission to enter",()=>{
  const {c,h,memory:m,pose,tick,step,gate,rows,key,model,begin,now,events,ids,calls}=passingEntrance();
  tick(now);
  assert.deepEqual(ids,[]);
  assert.equal(events.find(e=>e.type==="survey").closestPortal,92);
  assert.ok(!m.discovery.openings?.[key] && !m.portals[key]);
  delete rows[41];
  const t=begin();
  assert.equal(t.entrance,key);
  assert.equal(t.inspect,true);
  assert.ok(!t.toward.guid && !t.toward.wcid);
  assert.ok(m.cooldown.inspectEntrance>c.now && !m.cooldown.untriedPortal);
  assert.equal(model.canTryPortal({...t.toward,...gate,kind:"portal",guid:41,distance:30},key),false);
  // Stop the directed walk at appraisal range. Later the real object
  // streams back in with a new GUID and no appraisal.
  pose.x+=31;
  c.now+=6000;
  model.outing(null,true,false);
  assert.equal(t.entrance,undefined);
  assert.equal(t.toward,undefined);
  assert.equal(t.sought,key);
  rows[73]={...gate,distance:61};
  tick(now+9200);
  assert.deepEqual(ids,[73]);
  pose.x+=46;
  rows[73].distance=15;
  step(now+15000);
  assert.notEqual(c.goal?.kind,"portal");
  assert.deepEqual(calls,[]);
  if (c.goal) c.finish("success");
  h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:5}}});
  step(now+16000);
  assert.equal(c.goal?.guid,73);
  assert.equal(c.goal?.untried,true);
  assert.equal(m.portals[key],undefined);
  pose.x+=13;
  rows[73].distance=2;
  step(now+18200);
  c.now=now+18500;
  c.arrived(0x48110112);
  assert.equal(events.find(e=>e.type==="interior-start").travel,16500);
});

test("an outdoor appraisal received in combat can guide a later search after a restart",()=>{
  for (const mode of ["ready","old check","denied","danger","cooling","death","locked","levelled","missing"]) {
    const f=passingEntrance(), {now,combat,h,memory:m,rows,pose,ids,key}=f;
    combat.attacker=88;
    const min=mode==="locked" || mode==="levelled"?m.level+1:1;
    h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:min}}});
    f.tick(now);
    const record=m.discovery.openings[key];
    assert.equal(record.min,min);
    assert.equal(record.guid,undefined);
    assert.deepEqual(ids,[]);
    delete rows[41];
    const later=now+10800000;
    const copy=scene({},[],structuredClone(m)), memory=copy.memory;
    Object.assign(copy.h.snap.pose,pose);
    if (mode==="old check") delete memory.portalFacts[key];
    if (mode==="denied") copy.c.portalBook.deny(key,"quest-required",later-500);
    if (mode==="danger") memory.danger[tile(record)]=later+30000;
    if (mode==="cooling") memory.cooldown["seek:"+key]=later+1000;
    if (mode==="death") memory.recentDeaths=[now+600000];
    if (mode==="levelled") memory.level=copy.c.stats.level=min;
    memory.discovery.smaller={start:later-310000,at:later-500,kills:20,lower:20,high:12,total:1620};
    memory.metrics.lastXpMs=later-500;
    memory.encounters.baselines[2].at=later-500;
    copy.c.now=later;
    const model=copy.c.interactions.model;
    const t=model.outing(pose,true,false);
    const expected=["ready","levelled","missing"].includes(mode);
    assert.equal(t.entrance,expected?key:undefined,mode);
    if (!expected) continue;
    assert.ok(t.lowCost && t.toward && !t.toward.guid && memory.cooldown["seek:"+key]>later);
    assert.equal(memory.portals[key],undefined);
    copy.h.snap.pose.x+=78;
    copy.c.now+=9000;
    model.outing(null,true,false);
    assert.equal(t.toward,undefined);
    assert.equal(t.sought,key);
    assert.deepEqual(copy.calls,[]);
    if (mode==="missing") {
      assert.equal(model.canTryPortal({...record,kind:"portal",guid:41,wcid:722,distance:14},key),false);
      assert.equal(memory.portals[key],undefined);
    }
  }
});

test("unexamined entrances expire, respect stronger evidence and never direct a return",()=>{
  for (const mode of ["stale","too far","risk","refused","blocked","restarted","cooling","restricted",
      "mismatched","other direction","heading home"]) {
    const f=passingEntrance(mode==="too far"?160:93);
    const {memory:m,model,begin,now,tick,h,key,rows,gate,pose}=f;
    if (mode==="restricted") h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:90}}});
    if (mode==="mismatched") h.TryGetObjectAppraisal=()=>({guid:177,identifySuccess:true});
    if (mode==="heading home") m.discovery.outing={home:{...pose,x:pose.x-140},start:now-20000,
      back:true,lowCost:true,kills:0,peak:140,radius:480};
    tick(now);
    if (mode==="heading home") {
      const t=model.outing(null,true,false);
      assert.ok(t.back && !t.toward && !t.entrance);
      continue;
    }
    if (mode==="stale") {
      // Keep a fresh run to isolate the age of the sighting.
      m.discovery.smaller.at=now+1201000;
      m.encounters.baselines[2].at=now+1201000;
    }
    if (mode==="risk") m.danger[tile(h.TryGetObjectPosition(41))]=now+30000;
    if (mode==="refused") m.places[key]={failures:1};
    if (mode==="blocked") m.cooldown[key]=now+18000;
    if (mode==="cooling") m.cooldown.inspectEntrance=now+60000;
    if (mode==="other direction") {
      rows[83]={...gate,wcid:771,distance:123};
      h.TryGetObjectAppraisal=guid=>guid===83?{guid,identifySuccess:true}:null;
      tick(now+1000);
    }
    delete rows[41];
    if (mode==="restarted") {
      assert.equal(begin().entrance,key);
      const restored=scene({},[],structuredClone(m));
      Object.assign(restored.h.snap.pose,pose);
      restored.c.now=now+3000;
      const t=restored.c.interactions.model.outing(null,true,false);
      assert.ok(t && !t.entrance && !t.toward && !t.inspect);
      assert.ok(!m.discovery.openings?.[key]);
      continue;
    }
    const t=begin(now+(mode==="stale"?1202000:2000));
    assert.ok(t.lowCost,mode);
    assert.equal(t.inspect,undefined,mode);
    if (mode==="other direction") assert.match(t.entrance,/^portal:771:/);
    else assert.equal(t.entrance,undefined,mode);
  }
});

test("a passing glimpse is capacity limited and loses direction at expiry even mid-trip",()=>{
  const {c,pose,gate,model,begin,now}=passingEntrance();
  for (let i=0;i<9;i++) {
    c.now=now+i;
    const distance=81+3*i;
    const p={...pose,...gate,x:pose.x+distance,distance,kind:"portal",guid:50+i,wcid:610+i};
    assert.equal(model.opening(p,"portal:"+p.wcid+":"+tile(p),()=>assert.fail("too far")),false);
  }
  c.memory.discovery.smaller.at=now+1190000;
  c.memory.encounters.baselines[2].at=now+1190000;
  const t=begin(now+1199000);
  assert.match(t.entrance,/^portal:611:/);
  c.now+=2000;
  model.outing(null,true,false);
  assert.equal(t.toward,undefined);
  assert.equal(t.entrance,undefined);
});

test("a fleeting entrance can be examined before ordinary pack items but after safety checks",()=>{
  for (const mode of ["pack","kit","equipped","attacker","far","under attack"]) {
    const {tick,now,ids,inventory,rows,combat}=passingEntrance(mode==="far"?95:56);
    inventory.push({guid:136,wcid:514,itemType:2,equipMask:mode==="equipped"?4:0,
      flags:mode==="kit"?0x10000:4});
    if (mode==="attacker") rows[3]={flags:20,itemType:16,wcid:231,distance:8};
    if (mode==="under attack") combat.attacker=12;
    tick(now);
    assert.deepEqual(ids,[mode==="attacker"?3:mode==="pack"?41:136],mode);
    if (mode==="pack") {
      tick(now+1200);
      assert.deepEqual(ids,[41,136]);
    }
  }
});

function interior(mode="normal",advertised) {
  const f=observedEntrance(undefined,advertised);
  if (mode==="measured") f.h.TryGetVitae=()=>1;
  const {step,gate,now,c,rows,key,pose,landing,tick}=f;
  step(now);
  assert.equal(c.goal?.key,key);
  assert.equal(c.goal.untried,true);
  assert.equal(f.memory.discovery.outing,undefined);
  assert.equal(f.memory.portals[key],undefined);
  if (mode!=="distant") {
    pose.x+=13;
    gate.distance=2;
    step(now+2400);
    assert.equal(c.goal?.contactAt,now+2400);
  }
  c.now=now+(mode==="stale"?6000:3000);
  c.arrived(landing);
  delete rows[11];
  pose.objCellId=landing;
  tick(c.now+500);
  return f;
}

test("interior visit needs an actual nearby crossing and a matching landing before a payment counts",()=>{
  for (const mode of ["normal","distant","stale"]) {
    const {events,c,pose,now,memory:m,key}=interior(mode);
    assert.equal(events.filter(e=>e.type==="interior-start").length,mode==="normal"?1:0);
    if (mode!=="normal") {
      assert.equal(m.portals[key],undefined,mode);
      assert.equal(m.places[key],undefined,mode);
      assert.ok(!events.some(e=>e.type==="outcome" && e.outcome==="success" && e.key===key));
    }
    c.now=now+60000;
    c.award({pose,wcid:441,creatureLevel:23,gain:930});
    c.award({pose:{...pose,objCellId:0x47020001},wcid:441,creatureLevel:23,gain:3000});
    c.arrived(0x47020112);
    const r=events.find(e=>e.type==="interior-result");
    if (mode==="normal") {
      assert.equal(r.paid,1);
      assert.equal(r.xp,930);
      assert.equal(r.reason,"interrupted");
    } else assert.equal(r,undefined);
  }
});

function returnedField(mode="good") {
  const f=interior();
  const {memory:m,c,now,tick,pose,street,key}=f;
  for (let i=0;i<(mode==="single"?1:4);i++) {
    c.now=now+18000+i*12000;
    c.award({pose,wcid:441,creatureLevel:23,gain:mode==="slow"?45:mode==="recover"?200:510});
  }
  if (mode==="danger") {
    c.stats.vitals[1].current=54;
    tick(now+57000);
    c.stats.vitals[1].current=96;
  }
  if (mode==="death") {
    m.metrics.deaths++;
    c.died();
    c.arrived(street.objCellId);
  } else {
    if (mode==="retreat") c.voyages.caution();
    c.now=now+70000;
    c.arrived(street.objCellId);
    Object.assign(pose,street);
    if (mode==="recover" || mode==="depleted") c.stats.vitals[3].current=64;
    tick(now+71000);
    if (mode==="recover" || mode==="depleted") {
      assert.equal(m.portals[key].visit,undefined);
      c.stats.vitals[3].current=mode==="recover"?92:64;
      tick(now+(mode==="recover"?186000:192000));
    }
  }
  return f;
}

test("interior visit measures approach and recovery, excludes lucky single wins and unsafe outcomes",()=>{
  for (const mode of ["good","danger","retreat","death","single","slow","recover","depleted"]) {
    const {key,c,memory:m}=returnedField(mode);
    const v=m.portals[key].visit;
    assert.ok(v,mode);
    assert.equal(v.duration,mode==="death"?54000:mode==="recover"?186000:mode==="depleted"?192000:71000);
    assert.ok(v.baseline>0);
    assert.equal(c.voyages.profitable(key),mode==="good",mode);
    if (mode==="good") {
      assert.equal(v.inside,67000);
      assert.equal(v.paid,4);
      assert.equal(v.xp,2040);
      assert.equal(v.rate,Math.round(2040*60000/71000));
      assert.ok(v.rate>v.baseline);
    }
    if (mode==="recover") {
      assert.equal(v.recovery,116000);
      assert.ok(60000*v.xp/v.inside>v.baseline && v.rate<v.baseline);
    }
  }
});

test("an earned return can guide a search without a visible portal or a recent sighting",()=>{
  const {memory:original,street,key,now}=returnedField();
  for (const mode of ["good","aged","life","wrong","moved","poor","risk","level","cooling","denied","warning"]) {
    const m=structuredClone(original), row=m.portals[key];
    const f=scene({},[],m), pose=f.h.snap.pose, later=now+(mode==="aged"?7800000:5400000);
    Object.assign(pose,street,{objCellId:street.objCellId-0x01000000});
    delete m.discovery.openings;
    if (mode==="life") m.metrics.deaths++;
    if (mode==="wrong") row.wcid++;
    if (mode==="moved") row.from.x+=50;
    if (mode==="poor") row.visit.rate=row.visit.baseline;
    if (mode==="risk") row.visit.risk=true;
    if (mode==="level") m.portalFacts[key].min=m.level+1;
    if (mode==="cooling") m.cooldown["seek:"+key]=later+5000;
    if (mode==="denied") f.c.portalBook.deny(key,"quest-required",later-600);
    if (mode==="warning") m.danger[row.cell]=later+30000;
    m.discovery.smaller={start:later-310000,at:later-500,kills:20,lower:20,high:12,total:1620};
    m.metrics.lastXpMs=m.encounters.baselines[2].at=later-500;
    f.c.now=later;
    const t=f.c.interactions.model.outing(pose,true,false);
    assert.equal(t?.entrance,mode==="good"?key:undefined,mode);
    assert.deepEqual(f.calls,[]);
    if (mode!=="good") continue;
    assert.equal(f.events.find(e=>e.type==="outing-start").basis,"return");
    assert.deepEqual(t.toward,row.from);
    assert.ok(!t.toward.guid && !t.toward.wcid);
    assert.ok(m.cooldown["seek:"+key]>later);
    row.visit.risk=true;
    f.c.now+=1000;
    f.c.interactions.model.outing(null,true,false);
    assert.ok(!t.entrance && !t.toward);
  }
});

test("interior visit only repeats through a freshly seen safe appraised entrance in the same life",()=>{
  const {memory:original,street,key,gate,now}=returnedField();
  for (const mode of ["repeat","unseen","wrong","moved","missing","restricted","threat","death","supply",
      "stale","level","cooldown","warning","other entrance","stopped","since resolved","new refusal"]) {
    const m=structuredClone(original),distance=mode==="moved"?19:15;
    const rows=mode==="unseen"?{}:{82:{...gate,distance,wcid:mode==="wrong"?923:gate.wcid}};
    if (mode==="threat") rows[24]={flags:20,wcid:900,distance:10,level:13};
    const f=scene(rows,[],m),time=now+(mode==="stale"?7800000:2100000);
    Object.assign(f.h.snap.pose,street);
    f.c.pack=()=>({kitUses:mode==="supply"?3:9,free:14});
    m.elapsed=m.progress=time-100;
    if (mode==="death") m.metrics.deaths++;
    if (mode==="level") f.c.stats.level=m.level=39;
    if (mode==="cooldown") m.cooldown.untriedPortal=time+5000;
    if (mode==="warning") m.danger[m.portals[key].cell]=time+5000;
    if (mode==="since resolved") m.places[key].failures++;
    if (mode==="new refusal") Object.assign(m.places[key],{failures:1,streak:1,outcome:"quest-required"});
    if (mode==="other entrance") m.discovery.outing={start:time-10,radius:480,home:street,
      toward:{...street,x:street.x+180},entrance:"portal:993:12,52",lowCost:true,outbound:120000,peak:0};
    const ints=mode==="restricted"?{MaxLevel:8}:{};
    if (mode!=="missing") f.h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints}});
    f.step(time);
    const repeat=["repeat","stopped","since resolved"].includes(mode);
    assert.equal(f.c.goal?.kind==="portal",repeat,mode);
    if (repeat) {
      assert.ok(f.c.goal.repeatVisit);
      assert.equal(f.c.goal.guid,82);
      assert.equal(f.c.goal.key,key);
      if (mode==="stopped") {
        ints.MinLevel=60;
        f.step(time+600);
        assert.equal(f.c.goal,undefined);
        assert.deepEqual(f.calls,[]);
      }
    }
  }
});

test("interior visit waits for a clear landing, excludes surface XP, and compares current opportunity cost",()=>{
  const {c,pose,street,rows,now,tick,memory:m,key}=interior();
  for (let i=1;i<=4;i++) {
    c.now=now+10000*i;
    c.award({pose,wcid:44,creatureLevel:22,gain:460});
  }
  c.now=now+60000;
  c.arrived(street.objCellId);
  Object.assign(pose,street);
  rows[66]={flags:20,wcid:777,level:13,distance:19};
  tick(c.now+1000);
  assert.equal(m.portals[key].visit,undefined);
  c.award({pose,wcid:777,creatureLevel:13,gain:30000});
  delete rows[66];
  tick(now+70000);
  assert.ok(c.voyages.profitable(key));
  assert.equal(m.portals[key].visit.xp,1840);
  tick(now+71000);
  for(let i=1;i<=6;i++) {
    c.now=now+71000+i*20000;
    c.award({pose,wcid:777,creatureLevel:13,gain:1500});
  }
  assert.ok(!c.voyages.profitable(key));
});

test("interior visit respects active fights, recovery and recall cooldown on a quiet exit",async()=>{
  for (const mode of ["dry","low rate","retreat","paying","attacked","blocked","crowded","low","stale"]) {
    const f=interior(mode==="stale"?"stale":"normal"),{c,h,pose,now,rows,step,memory:m}=f;
    let recalls=0;
    h.RecallToLifestone=()=>!!++recalls;
    const time=now+260000;
    if (mode==="paying" || mode==="low rate") {
      c.now=time-60000;
      c.award({pose,wcid:75,creatureLevel:20,gain:mode==="paying"?9000:20});
    }
    if (mode==="attacked") f.combat.attacker=8;
    if (mode==="blocked") m.cooldown.recall=time+40000;
    if (mode==="crowded") rows[9]={name:"9",wcid:987,flags:20,distance:16,level:50};
    if (mode==="retreat") c.voyages.caution();
    if (mode==="low") c.stats.vitals[3].current=58;
    m.progress=time-5000;
    step(time);
    await new Promise(resolve=>setImmediate(resolve));
    step(time+1200);
    const reason={dry:"dry interior","low rate":"slow interior",retreat:"costly interior"}[mode];
    assert.equal(recalls,reason?1:0,mode);
    if (reason) {
      assert.equal(m.pending.reason,reason);
      assert.equal(m.pending.kind,"recall");
      assert.ok(m.cooldown.recall>time);
    }
  }
});

test("interior visit loses active credit across a restart or an unrelated arrival",()=>{
  const f=interior(), {key,pose,c,memory:m,street,now}=f;
  c.award({pose,wcid:144,creatureLevel:19,gain:2300});
  const copy=scene({},[],structuredClone(m));
  Object.assign(copy.h.snap.pose,pose);
  for(let i=0;i<4;i++) copy.c.award({pose,wcid:144,creatureLevel:19,gain:2300});
  copy.c.arrived(street.objCellId);
  Object.assign(copy.h.snap.pose,street);
  copy.tick(now+20000);
  assert.ok(!copy.memory.portals[key].visit);
  assert.ok(!copy.c.voyages.profitable(key));
  c.arrived(0x99110100);
  assert.equal(m.portals[key].visit.reason,"interrupted");
  assert.ok(!c.voyages.profitable(key));
});

test("interior visit requires a matching portal use if last contact is missing",()=>{
  for (const mode of ["used","interrupted","stale","other","refused","old","no landing","different landing"]) {
    const {now,c,step,memory:m,landing,pose,key,tick,rows}=observedEntrance();
    step(now);
    c.now=now+9000;
    m.pending={kind:"portal",guid:mode==="other"?12:11,key,refused:mode==="refused",
      sent:mode==="stale"?now-3000:mode==="old"?now-1:now+2000,interrupted:mode==="interrupted"};
    c.arrived(mode==="no landing"?0:landing);
    const accepted=mode==="used" || mode==="different landing";
    assert.equal(m.pending.arrived,accepted,mode);
    assert.equal(!!m.portals[key],accepted,mode);
    if (!accepted) {
      assert.equal(m.pending.interrupted,true,mode);
      assert.equal(m.places[key],undefined,mode);
    }
    delete rows[11];
    pose.objCellId=mode==="different landing"?0x53110111:landing;
    tick(now+15000);
    c.award({pose,wcid:64,creatureLevel:24,gain:830});
    if (mode==="different landing") {
      assert.equal(m.portals[key].visit.reason,"interrupted");
      assert.equal(m.portals[key].visit.paid,0);
    }
    c.arrived(0x32120001);
    pose.objCellId=0x32120001;
    tick(now+26000);
    assert.equal(m.portals[key]?.visit?.paid || 0,mode==="used"?1:0,mode);
  }
});

test("later conflicting evidence voids recent portal contact without overwriting a known route",()=>{
  for (const mode of ["refusal","other use","interrupted use","stepped away","new object"]) {
    const {step,now,c,gate,pose,key,memory:m,landing}=observedEntrance();
    step(now);
    pose.x+=13;
    gate.distance=2;
    step(now+2400);
    assert.equal(c.goal.contactAt,now+2400);
    if (mode==="stepped away") {
      gate.distance=7;
      pose.x-=5;
      step(now+2900);
    } else if (mode==="new object") {
      gate.wcid++;
      step(now+2900);
      assert.equal(c.goal,undefined);
    } else {
      m.pending={kind:"portal",key,guid:mode==="other use"?23:11,sent:now+2450,
        interrupted:mode==="interrupted use",refused:mode==="refusal"};
    }
    const prior={cell:0x72010003,at:23000,life:0};
    m.portals[key]={...prior};
    c.now=now+3200;
    c.arrived(landing);
    c.award({pose:{...pose,objCellId:landing},wcid:42,gain:350});
    assert.deepEqual(m.portals[key],prior,mode);
  }
});

test("interior visit requires current, consistent evidence for a chance crossing between trips",()=>{
  for (const mode of ["few","stale","costly","supply","rest","danger","death","missing","restricted","cooldown","ready"]) {
    const {now,step,memory:m,c,h,rows}=observedEntrance();
    if (mode==="few") m.discovery.smaller.lower=2;
    if (mode==="stale") m.discovery.smaller.at=now-90000;
    if (mode==="costly") m.encounters.baselines={};
    if (mode==="supply") c.pack=()=>({kitUses:4,free:15});
    if (mode==="rest") c.stats.vitals[3].current=79;
    if (mode==="danger") rows[24]={flags:20,wcid:900,distance:22,level:54};
    if (mode==="death") m.recentDeaths=[now-300000];
    if (mode==="missing") h.TryGetObjectAppraisal=()=>null;
    if (mode==="restricted") h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:71}}});
    if (mode==="cooldown") m.cooldown.untriedPortal=now+60000;
    step(now);
    assert.equal(c.goal?.kind==="portal",mode==="ready",mode);
  }
});

async function streetHunt(t,mode="clear") {
  const indoor=0x32120123,exit=0x3212ffff;
  const rows={71:{name:"71",flags:20,itemType:16,wcid:502,level:24}};
  const f=scene(rows),{h,c,combat,step}=f,pose=h.snap.pose;
  const change={};
  c.pack=()=>({free:12,kitUses:mode==="kits"?2:12});
  h.TryGetObjectPosition=id=>id===71 ? {...pose,objCellId:change.cell ?? indoor,x:64,y:10,z:1} :
    {...pose,x:rows[id].x,y:10,z:1,objCellId:rows[id].cell || pose.objCellId};
  const before=globalThis.__hbSceneWasm;
  t.after(()=>{if(before===undefined) delete globalThis.__hbSceneWasm;else globalThis.__hbSceneWasm=before;});
  globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[
    {cellId:indoor,cellOriginX:9664,cellOriginY:3466,cellOriginZ:1,takePortalCellIds:()=>[exit],
      takePortalDoorways:()=>mode==="sealed"?[]:[exit,9655,3466,2.5,-1,0,0,mode==="window"?1.2:3,1]}]};
  if (mode==="small") rows[71].level=3;
  if (mode==="large") rows[71].level=40;
  if (mode==="unknown") rows[71].level=0;
  if (mode==="hurt") c.stats.vitals[1].current=85;
  if (mode==="warning" || mode==="grace") combat.attacker=99;
  if (mode==="grace") f.memory.metrics.lastXpMs=999000;
  if (mode==="crowd") for (const id of [81,82])
    rows[id]={name:String(id),flags:20,itemType:16,wcid:id,level:5,x:67,cell:indoor};
  step(1000000);
  await new Promise(resolve=>setImmediate(resolve));
  step(1000600);
  return {...f,rows,pose,change,indoor,router:c.bot.router};
}

test("street hunt stops outside a measured doorway and acquires a target only after entering",async t=>{
  const f=await streetHunt(t);
  const {c,pose,router,combat,step,indoor}=f;
  assert.equal(c.goal?.kind,"hunt");
  assert.ok(c.goal.enter);
  assert.ok(c.goal.streetStep);
  assert.equal(router.route.length,1);
  assert.equal(router.route[0].x,52.5);
  Object.assign(pose,c.goal.streetStep);
  assert.equal(combat.allowTarget(71,11.5),false);
  router.state="DONE";
  step(1007500);
  assert.equal(router.state,"WALK");
  assert.ok(router.route.some(l=>l.lb===indoor));
  assert.equal(combat.allowTarget(71,11.5),false);
  pose.objCellId=indoor;pose.x=60;
  step(1008100);
  assert.equal(combat.allowTarget(71,4),true);
});

for (const mode of ["window","sealed","kits","small","large","unknown","hurt","warning","crowd"]) {
  test("street hunt refuses an unsafe or unproved entrance, "+mode,async t=>{
    const {c,router,combat,indoor,calls}=await streetHunt(t,mode);
    assert.notEqual(c.goal?.kind,"hunt");
    assert.ok(!router.route?.some(l=>l.lb===indoor));
    assert.equal(combat.allowTarget(71,4),false);
    assert.deepEqual(calls,[]);
  });
}

for (const mode of ["moved","crowd","threat","stronger","missing","injured","grace","clear"]) {
  test("street hunt reassesses the target and surroundings at the door, "+mode,async t=>{
    const f=await streetHunt(t,mode==="clear" || mode==="grace"?"grace":"clear");
    const {c,rows,change,router,pose,step,indoor,combat}=f;
    assert.ok(c.goal?.streetStep);
    Object.assign(pose,c.goal.streetStep);
    router.state="DONE";
    if (mode==="moved") change.cell=indoor+1;
    if (mode==="crowd") for (const id of [81,82])
      rows[id]={name:String(id),flags:20,wcid:id,level:5,x:67,cell:indoor};
    if (mode==="threat") rows[90]={name:"90",flags:20,wcid:743,level:61,x:53};
    if (mode==="stronger") rows[71].level=45;
    if (mode==="missing") delete rows[71];
    if (mode==="injured") c.stats.vitals[1].current=81;
    if (mode==="clear") delete combat.attacker;
    step(1007500);
    if (mode==="clear") {
      assert.ok(router.route.some(l=>l.lb===indoor));
      return;
    }
    assert.equal(c.goal,undefined);
    assert.ok(!router.route?.some(l=>l.lb===indoor));
    assert.deepEqual(f.calls,[]);
  });
}

test("street hunt leaves close defence available to a measured attacker",async t=>{
  const {combat,pose,step}=await streetHunt(t);
  pose.x=61;
  combat.attacker=71;
  step(1005000);
  assert.equal(combat.allowTarget(71,3),true);
});

function student() {
  const skills={};
  for (const id of [111,112,113,114]) skills[id]={training:2,ranks:12};
  for (const id of [900,901,902,903,904,905]) skills[id]={training:1,ranks:0};
  const stats={level:14,totalXp:100000,skills,vitals:{1:{max:110},5:{max:30}}};
  const memory={cooldown:{},metrics:{},magic:{spells:{50:{at:9000,success:20,paidSamples:18,paidMana:270}}},
    encounters:{paid:210,xp:315000,pools:{1:{spent:900,drops:32}},streams:{}}};
  const panel=[
    {id:111,cost:3,description:"Helps you heal wounds."},
    {id:902,cost:11,description:"Cast magical protections to restore health."},
    {id:900,cost:5,description:"Reduces mana used by spells."},
    {id:904,cost:4,description:"Avoid missile attacks."},
    {id:901,cost:7,description:"Cast spells affecting attributes."},
    {id:905,cost:1,description:"Enhance ornamental trinkets."},
    {id:903,cost:9,description:"Cast spells on equipment."}
  ];
  let credits=13, source="property", live=stats;
  const calls=[], events=[];
  const host={GetPlayerId:()=>123,TryGetTrainingOptions:()=>panel,TryGetPlayerStats:()=>live,
    TryGetSkillCredits(){this.skillCreditSource=source;return credits;},
    TrainSkill(id,cost){calls.push([id,cost]);return true;}};
  const c={memory,bot:{host},stats,now:10000,emit:(t,p)=>events.push([t,p])};
  const issue=(order,send)=>{memory.pending={...order,sent:c.now};send();};
  const gear=[{equipMask:1},{equipMask:2},{equipMask:4}];
  const known=new Set();
  const attach=()=>skillTraining(c,issue,()=>known);
  const policy=attach();
  function review(t=5000) {c.now+=t;policy.observe(gear);}
  function step(t=2000) {c.now+=t;return policy.step(gear);}
  return {panel,c,skills,stats,memory,host,policy,known,gear,calls,events,attach,review,step,
    balance(n,from="property"){credits=n;source=from;},sheet(s){live=s;}};
}

test("skill choices depend on observed need, coverage and panel quotes",()=>{
  const {panel,c,skills,stats,memory,known}=student();
  const plan=()=>trainingPlan(panel,stats,memory,c.now,4,known)?.id;
  assert.equal(plan(),900);
  panel.reverse();
  assert.equal(plan(),900);
  const s=memory.magic.spells[50];
  s.paidMana=18;
  assert.equal(plan(),901);
  skills[901].training=2;
  assert.equal(plan(),903);
  skills[903].training=2;
  assert.equal(plan(),902);
  skills[902].training=3;
  assert.equal(plan(),undefined);
  memory.encounters.streams["in.missile"]={hit:22,damage:800};
  assert.equal(plan(),904);
  memory.encounters.streams["in.missile"].evade=500;
  assert.equal(plan(),undefined);
  delete memory.encounters.streams["in.missile"];
  known.add(901);
  assert.equal(plan(),undefined);
  skills[901].training=1;
  delete memory.magic.spells[50];
  assert.equal(plan(),901);
  known.clear();
  assert.equal(plan(),undefined);
  memory.magic.spells[50]={...s,paidMana:270,at:c.now-3600001};
  assert.equal(plan(),undefined);
  memory.magic.spells[50].at=c.now;
  const row=panel.find(r=>r.id===900);
  row.id=955;skills[955]=skills[900];delete skills[900];
  assert.equal(plan(),955);
  panel.push({...row,cost:1});
  assert.equal(plan(),undefined);
});

test("skill quote requires independent fresh readings and saves for a useful option",()=>{
  for (const change of [f=>f.balance(15),f=>f.balance(13,"session"),
    f=>f.panel.find(r=>r.id===900).cost++,f=>f.skills[900].training=2,
    f=>f.host.GetPlayerId=()=>456,f=>f.sheet({...f.stats,level:1,totalXp:0}),
    f=>f.host.TryGetTrainingOptions=()=>null,f=>f.memory.pending={kind:"cast"}]) {
    const f=student();
    f.review();
    assert.equal(f.events.length,1);
    assert.equal(f.step(50),false);
    change(f);
    assert.equal(f.step(),false);
    assert.deepEqual(f.calls,[]);
  }
  const f=student();
  f.balance(4);
  f.review();
  assert.equal(f.events[0][1].saving,true);
  assert.equal(f.events[0][1].id,900);
  assert.equal(f.step(),false);
  f.balance(13,"session");f.review(20000);
  f.balance(13);assert.equal(f.step(),false);
  f.review(20000);assert.equal(f.step(),true);
  assert.deepEqual(f.calls,[[900,5]]);
});

test("skill training needs both receipts, survives a restart and waits for new practice",()=>{
  const f=student(), {memory,policy,c,skills}=f;
  f.balance(5);
  f.review();f.step();
  const p=memory.pending;
  assert.equal(policy.confirmed(p),false);
  f.balance(0);
  assert.equal(policy.confirmed(p),false);
  f.balance(0,"snapshot");
  skills[p.id].training=2;
  assert.equal(policy.confirmed(p),false);
  f.balance(5);
  assert.equal(policy.confirmed(p),false);
  policy.result(p,false);
  memory.pending=null;
  const reloaded=f.attach();
  c.now+=60000;
  reloaded.observe(f.gear);
  assert.equal(reloaded.step(f.gear),false);
  assert.ok(memory.training.awaiting);
  f.balance(0);
  c.now+=20000;reloaded.observe(f.gear);
  assert.equal(memory.training.awaiting,undefined);
  assert.equal(memory.metrics.trained,1);
  assert.equal(f.events.at(-1)[0],"confirmed");
  f.balance(20);
  c.now+=61000;reloaded.observe(f.gear);
  assert.equal(reloaded.step(f.gear),false);
  assert.equal(reloaded.needs(),undefined);
  const cast={kind:"cast",debit:10,sent:c.now};
  reloaded.result(cast,false);reloaded.result(cast,true);
  assert.equal(reloaded.needs(),undefined);
  reloaded.result(cast,true);
  assert.equal(reloaded.needs(),undefined);
  c.now+=5000;
  reloaded.result({...cast,sent:c.now},true);
  assert.ok(reloaded.needs()["skills:900"]>0);
  skills[900].ranks+=3;
  assert.equal(reloaded.needs(),undefined);
  memory.encounters.paid+=3;
  c.now+=20000;reloaded.observe(f.gear);
  c.now+=2000;assert.ok(reloaded.step(f.gear));
  assert.deepEqual(f.calls,[[900,5],[901,7]]);
});

test("rank demand uses distinct recent post-training costs and never renews old full-price casts",()=>{
  const f=student(),{skills,c,policy,memory}=f;
  skills[900].training=2;
  memory.training={practice:{id:900,since:c.now-500,newCasts:2}};
  const a=memory.training.practice;
  const cast=(debit,extra={},ok=true)=>{c.now+=5000;policy.result({kind:"cast",sent:c.now,debit,...extra},ok);};
  assert.equal(policy.needs(),undefined);
  cast(20,{sent:a.since-1});cast(20,{sent:c.now+6000});cast(20,{refused:true});
  cast(20,{interrupted:true});cast(20,{},false);cast(0);cast(-1);
  assert.equal(a.costs,undefined);
  cast(1);cast(2);
  assert.equal(policy.needs(),undefined);
  cast(20);cast(20);
  assert.ok(policy.needs()["skills:900"]>1);
  assert.equal(a.until,3);
  skills[900].ranks=3;
  assert.equal(f.attach().needs(),undefined);
  cast(1);cast(2);
  assert.equal(policy.needs(),undefined);
  cast(25);cast(25);
  assert.ok(policy.needs()["skills:900"]>1);
  assert.equal(a.until,6);
  for (let i=0;i<25;i++) cast(2);
  assert.equal(a.costs.length,16);
  assert.equal(policy.needs(),undefined);
  c.now+=3600001;
  memory.magic.spells[50].at=c.now;
  cast(12);
  assert.equal(f.attach().needs(),undefined);
  cast(12);
  assert.ok(policy.needs()["skills:900"]>1);
  assert.equal(a.until,6);
});

test("the host offers only real skill descriptions and rejects a conflicting credit quote",()=>{
  const entry={skillId:802,description:"Cast a spell on a weapon",trainedCost:8,retired:false,name:"omit"};
  let price=8;
  const catalog=new Map([["skills",[new Map(Object.entries(entry)),{...entry,skillId:805,retired:true}]],
    ["starterAreas",["omit"]]]);
  const h=new RynthWebHost({playerGuid:()=>104,objectIntProperty:(g,id)=>id===188?4:undefined,
    getCharacterGenCatalog:()=>catalog,
    getSkillCostsForHeritage:(heritage,skill)=>heritage===4 && skill===802 && {trainedCost:price}
  },{noEventTap:true});
  assert.deepEqual(h.TryGetTrainingOptions(),[{id:802,description:entry.description,cost:8}]);
  price=9;
  assert.equal(h.TryGetTrainingOptions(),null);
  catalog.get("skills").push({...entry,skillId:803});
  assert.equal(h.TryGetTrainingOptions(),null);
  price=8;
  assert.deepEqual(h.TryGetTrainingOptions(),[
    {id:802,description:entry.description,cost:8},
    {id:803,description:entry.description,cost:8,disputed:true}
  ]);
  catalog.clear();
  assert.equal(h.TryGetTrainingOptions(),null);
});

test("a different heritage price only blocks spending on the selected skill",()=>{
  for (const when of ["unrelated","first","second","covered","duplicate"]) {
    const f=student(), wanted=f.panel.find(r=>r.id===900);
    if (when==="first") wanted.disputed=true;
    if (when==="unrelated") f.panel.find(r=>r.id===901).disputed=true;
    if (when==="covered") f.panel.find(r=>r.id===111).disputed=true;
    if (when==="duplicate") f.panel.push({...wanted,disputed:true});
    f.review();
    if (when==="second") wanted.disputed=true;
    const allowed=when==="unrelated" || when==="covered";
    assert.equal(f.step(),allowed,when);
    assert.deepEqual(f.calls,allowed ? [[900,5]] : [],when);
    if (when==="first" || when==="second")
      assert.ok(f.events.some(([t,d])=>t==="training-wait" && d.reason==="price"));
    if (when==="second") {
      delete wanted.disputed;
      f.review(15000);
      assert.equal(f.events.at(-1)[0],"training-interest");
      assert.equal(f.step(1000),false);
      assert.equal(f.step(1000),true);
      assert.deepEqual(f.calls,[[900,5]]);
    }
  }
});

test("new skill credits wait for a quiet turn and confirm independently of rank XP",()=>{
  for (const mode of ["free","threat","walking","attack","stale","unavailable","unsent"]) {
    const f=student();
    const rows=mode==="threat"?{20:{wcid:206,flags:20,distance:25,level:14}}:{};
    const {tick,step,h,c,memory,combat,events}=scene(rows);
    Object.assign(h,f.host);
    f.stats.vitals={...c.stats.vitals,5:{current:30,max:30}};
    Object.assign(c.stats,f.stats);
    Object.assign(memory.encounters,f.memory.encounters);
    Object.assign(memory.magic,f.memory.magic);
    memory.level=c.stats.level;
    if (mode==="stale") f.balance(13,"session");
    if (mode==="unavailable") h.has=cap=>cap!=="TrainSkill";
    if (mode==="attack") combat.attacker=8;
    if (mode==="unsent") h.TrainSkill=()=>false;
    tick(10000);
    if (mode==="walking") c.goal={kind:"scout",key:"test",start:11000};
    step(12000);
    if (mode==="unsent") {
      assert.equal(memory.pending,null);
      assert.equal(memory.training.awaiting,undefined);
      assert.ok(memory.cooldown["train:900"]>c.now);
    }
    if (mode!=="free") {
      assert.deepEqual(f.calls,[],mode);
      continue;
    }
    assert.deepEqual(f.calls,[[900,5]]);
    assert.equal(memory.pending.kind,"train");
    f.balance(8);
    tick(12400);
    assert.equal(memory.pending.kind,"train");
    f.skills[900].training=2;
    tick(13100);
    assert.equal(memory.pending,null);
    assert.equal(memory.metrics.trained,1);
    assert.equal(memory.metrics.raises,0);
    assert.equal(events.filter(e=>e.type==="confirmed" && e.kind==="train").length,1);
  }
});

test("a touch between surveys still requires this object on this portal leg",()=>{
  for (const mode of ["crossed","distant","other type","other leg","blocked","lost contact"]) {
    const {c,now,h,gate,pose,step,key,landing,memory}=observedEntrance();
    step(now);
    pose.x+=13;
    gate.distance=2;
    if (mode==="other leg") c.bot.router.route[c.bot.router.leg].portal=false;
    if (mode==="other type") gate.wcid++;
    if (mode==="blocked") h.CanUseObject=()=>false;
    if (mode==="distant") {pose.x-=4;gate.distance=6;}
    c.observeContact();
    if (mode==="lost contact") {
      assert.equal(c.goal.contactAt,now);
      pose.x-=4;gate.distance=6;
      c.observeContact();
    }
    c.now+=400;
    c.arrived(landing);
    assert.equal(memory.portals[key]?.cell,mode==="crossed"?landing:undefined,mode);
  }
});

test("a portal walk or a separate room defers optional pulls and keeps defence",()=>{
  for (const mode of ["walk","different room","same room"]) {
    const {c,step,tick,rows,h,now,combat,pose}=observedEntrance();
    if (mode==="walk") step(now);
    else {delete rows[11];pose.objCellId=0x51060101;}
    rows[90]={name:"90",level:15,wcid:560,distance:8,flags:20};
    const position=h.TryGetObjectPosition;
    if (mode==="different room") h.TryGetObjectPosition=id=>({...position(id),objCellId:0x51060102});
    tick(now+1000);
    assert.equal(combat.allowTarget(90,8),mode==="same room",mode);
    combat.attacker=90;
    assert.equal(combat.allowTarget(90,3),true,mode);
    combat.attacker=undefined;combat.locked=90;
    assert.equal(combat.allowTarget(90,8),true,mode);
  }
});

test("an unexplained landing can go dry without teaching a portal route",()=>{
  const {c,tick,pose,street,now,key,memory,events}=interior("distant");
  tick(now+150000);
  assert.equal(c.voyages.leave(),undefined);
  c.award({pose,wcid:200,creatureLevel:17,gain:470});
  tick(now+180000);
  assert.equal(c.voyages.leave(),undefined);
  tick(now+272000);
  assert.equal(c.voyages.leave(),"dry interior");
  c.voyages.caution();
  assert.equal(c.voyages.leave(),"costly interior");
  c.arrived(street.objCellId);
  assert.equal(c.voyages.leave(),undefined);
  assert.equal(memory.portals[key],undefined);
  assert.ok(!events.some(e=>e.type==="interior-start" || e.type==="interior-result"));
});

test("a quiet dry interior considers an inspected portal without assuming it is an exit",async t=>{
  const before=globalThis.__hbSceneWasm;
  t.after(()=>{if(before===undefined) delete globalThis.__hbSceneWasm;else globalThis.__hbSceneWasm=before;});
  for (const mode of ["clear","unread","high level","nearby","denied","interior loop"]) {
    const {c,h,pose,now,rows,step,memory}=interior("distant");
    globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[
      {cellId:pose.objCellId,cellOriginX:pose.x,cellOriginY:pose.y,cellOriginZ:pose.z,
        takePortalCellIds:()=>[],takePortalDoorways:()=>[]}]};
    c.award({pose,wcid:145,creatureLevel:15,gain:500});
    rows[72]={distance:16,wcid:520,flags:0x40000,itemType:65536};
    const key="portal:520:"+tile(h.TryGetObjectPosition(72));
    if (mode==="nearby") rows[51]={flags:20,itemType:16,wcid:55,level:35,distance:7};
    if (mode==="unread") h.TryGetObjectAppraisal=()=>null;
    if (mode==="high level") h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:52}}});
    if (mode==="denied") c.portalBook.deny(key,"quest-required");
    if (mode==="interior loop") memory.portals[key]={cell:pose.objCellId,from:{...pose},at:c.now};
    const time=now+140000;
    memory.progress=time-2000;
    step(time);
    await new Promise(resolve=>setImmediate(resolve));
    step(time+1000);
    assert.equal(c.goal?.departure,mode==="clear"?"dry interior":undefined,mode);
    if (mode==="clear") {
      assert.equal(c.goal.key,key);
      assert.equal(memory.portals[key],undefined);
    }
  }
});

test("a dry interior can retrace an occupied room but only a newly visible portal can be approached",async t=>{
  const before=globalThis.__hbSceneWasm;
  t.after(()=>{if(before===undefined) delete globalThis.__hbSceneWasm;else globalThis.__hbSceneWasm=before;});
  for (const mode of ["found","gone","attack","expired","denied","closed","threat","warning","loop","path warning",
      "too close","unread","other landing","death","restart","revoked","unavailable","paid"]) {
    const f=interior("distant"), {h,pose,c,rows,now,memory:m,step,calls,combat}=f;
    const spot={...pose}, a=spot.objCellId, b=a+1, key="portal:520:"+a;
    const door=mode!=="closed", middle=a+2, detour=mode==="path warning";
    globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[
      {cellId:a,cellOriginX:spot.x,cellOriginY:spot.y,cellOriginZ:spot.z,takePortalCellIds:()=>door?[detour?middle:b]:[]},
      {cellId:b,cellOriginX:spot.x-20,cellOriginY:spot.y,cellOriginZ:spot.z,takePortalCellIds:()=>door?[detour?middle:a]:[]},
      {cellId:middle,cellOriginX:spot.x-10,cellOriginY:spot.y,cellOriginZ:spot.z,takePortalCellIds:()=>detour?[a,b]:[]}
    ]};
    const gate={distance:mode==="too close"?2:16,wcid:520,flags:0x40000,itemType:65536};
    const location={...spot,x:spot.x+gate.distance};
    const position=h.TryGetObjectPosition;
    h.TryGetObjectPosition=guid=>rows[guid]===gate?location:position(guid);
    if (mode==="unread") h.TryGetObjectAppraisal=()=>null;
    rows[72]=gate;
    f.tick(now+5000);
    delete rows[72];
    if (mode==="other landing") c.arrived(b);
    if (mode==="death") c.died();
    Object.assign(pose,{objCellId:b,x:spot.x-20});
    f.tick(now+6000);
    c.award({pose,wcid:145,creatureLevel:15,gain:500});
    const time=now+(mode==="expired"?1900000:140000);
    if (mode==="denied") c.portalBook.deny(key,"quest-required");
    if (mode==="warning") m.danger[a]=time+30000;
    if (detour) m.danger[middle]=time+30000;
    if (mode==="threat") rows[51]={flags:20,itemType:16,wcid:55,level:35,distance:7};
    if (mode==="loop") m.portals[key]={cell:b,from:spot,at:c.now};
    if (mode==="restart") {
      const copy=scene({},[],structuredClone(m));
      assert.equal(copy.c.voyages.view(key,pose),undefined);
      continue;
    }
    m.progress=time-2000;
    step(time);
    await new Promise(resolve=>setImmediate(resolve));
    step(time+1000);
    const expected=["found","gone","attack","revoked","unavailable","paid"].includes(mode);
    assert.equal(c.goal?.lookForPortal,expected?key:undefined,mode);
    assert.deepEqual(calls,[],mode);
    if (!expected) continue;
    assert.equal(c.goal.departure,"dry interior");
    assert.equal(c.goal.kind,"revisit");
    assert.equal(c.goal.x,spot.x);
    assert.equal(c.goal.objCellId,spot.objCellId);
    assert.ok(!c.goal.guid && !c.bot.router.route.some(l=>l.portal));
    assert.equal(m.portals[key],undefined);
    if (mode==="gone") Object.assign(pose,spot);
    else if (mode==="attack") combat.attacker=89;
    else if (mode==="paid") c.award({pose,wcid:145,creatureLevel:15,gain:500});
    else rows[82]=gate;
    step(time+2000);
    assert.equal(c.goal?.lookForPortal,undefined,mode);
    if (rows[82]) {
      step(time+3000);
      assert.equal(c.goal?.guid,82,mode);
      assert.equal(c.goal?.key,key);
      assert.equal(c.goal?.departure,"dry interior");
      assert.ok(c.bot.router.route.at(-1).portal);
      if (mode==="revoked" || mode==="unavailable") {
        h.TryGetObjectAppraisal=guid=>mode==="unavailable"?null:
          {guid,identifySuccess:true,properties:{ints:{MinLevel:m.level+1}}};
        step(time+4000);
        assert.equal(c.goal?.guid,undefined);
      }
    } else if (mode==="gone") assert.equal(c.voyages.view(key,pose),undefined);
    assert.deepEqual(calls,[]);
    assert.equal(m.portals[key],undefined);
  }
});

test("an isolated measured challenge can be approached and engaged above the ordinary limit",()=>{
  for (const mode of [2,4,8]) {
    const row={name:"39",level:38,distance:39,flags:20,wcid:775};
    const f=paidField(0,10,{39:row},mode),{step,tick,c,pose,now,combat,events}=f;
    step(now);
    assert.equal(c.goal?.guid,39,mode);
    assert.ok(c.goal?.challenge);
    assert.equal(combat.allowTarget(39,39),false);
    pose.x+=20;row.distance=19;
    tick(now+2000);
    assert.equal(combat.allowTarget(39,19),true);
    combat.locked=39;combat.attacker=39;
    pose.x+=16;row.distance=3;
    tick(now+3900);
    assert.ok(events.some(e=>e.type==="field-lock" && e.challenge));
    assert.ok(!f.retreated());
    row.health=.5;
    tick(now+5500);
    assert.ok(!f.retreated());
    c.stats.vitals[1].current=80;
    tick(now+6100);
    assert.ok(f.retreated());
    assert.equal(events.find(e=>e.type==="retreat")?.challenge,"reserves");
    assert.equal(combat.allowTarget(39,3),false);
  }
});

import { challengeRange, challengeFor } from "../rynth/cybernetic/player_challenge.js";

test("a harder opponent cannot bypass the first trial requirements",()=>{
  for (const mode of ["unproven","too high","recent loss","no room","estimate","cooling","other mode",
    "risk","crowd","crossing","tired","out of kits","wounded","attacked","changing type","previous death","stale"]) {
    const row={name:"39",level:38,distance:39,flags:20,wcid:775};
    const rows={39:row}, f=paidField(0,10,rows),{step,c,pose,now,combat,memory:m}=f;
    if (mode==="unproven") m.encounters.baselines={};
    if (mode==="too high") row.level=65;
    if (mode==="recent loss") m.lossAt=now-5500;
    if (mode==="previous death") m.recentDeaths=[now-300000];
    if (mode==="no room") row.distance=9;
    if (mode==="cooling") m.cooldown.challenge=now+1;
    if (mode==="other mode") combat.mode=8;
    if (mode==="risk") m.cooldown["risk:775"]=now+8000;
    if (mode==="crowd") rows[40]={name:"40",level:12,distance:45,flags:20,wcid:773};
    if (mode==="crossing") {
      row.distance=58;
      rows[40]={name:"40",level:12,distance:29,flags:20,wcid:773};
    }
    if (mode==="estimate") {m.types[775]={level:38};row.level=0;}
    if (mode==="tired") c.stats.vitals[3].current=74;
    if (mode==="out of kits") c.pack=()=>({free:15,kitUses:3});
    if (mode==="wounded") c.stats.vitals[1].current=94;
    if (mode==="attacked") combat.attacker=3;
    if (mode==="changing type") m.types[775]={level:37};
    step(now+(mode==="stale"?130000:0));
    assert.ok(!f.events.some(e=>e.type==="error"),mode);
    assert.ok(!c.goal?.challenge,mode);
    assert.equal(combat.allowTarget(39,16),false,mode);
    if (mode==="estimate") assert.ok(f.ids.includes(39));
  }
});

test("a tougher trial stops on a changed target, company, stalled progress or repeated misses",()=>{
  for (const mode of ["changed","missing","crowd","mode","missed","stalled","winning","late crowd"]) {
    const row={name:"39",level:38,distance:39,flags:20,wcid:775};
    const rows={39:row}, f=paidField(0,10,rows),{step,tick,c,pose,now,combat,events}=f;
    step(now);
    assert.ok(c.goal?.challenge);
    pose.x+=20;row.distance=19;
    if (mode==="late crowd") {
      rows[40]={name:"40",level:10,distance:29,flags:20,wcid:553};
      step(now+1500);
      assert.ok(!c.goal?.challenge);
      assert.equal(combat.allowTarget(39,19),false);
      continue;
    }
    combat.locked=39;tick(now+2000);
    if (mode==="changed") row.level++;
    if (mode==="missing") row.level=0;
    if (mode==="mode") combat.mode=4;
    if (mode==="crowd") rows[40]={name:"40",level:10,distance:29,flags:20,wcid:553};
    if (mode==="missed") for (let i=0;i<3;i++) c.encounters.event({
      kind:K.COMBAT_EVENT,text:JSON.stringify({type:"evadedTarget",defenderName:"39"})});
    if (mode==="winning") row.health=.48;
    tick(now+ (mode==="stalled" || mode==="winning" ? 10800:3200));
    assert.equal(f.retreated(),mode!=="winning",mode);
    if (mode==="winning") {
      tick(now+23000);
      assert.ok(f.retreated());
    }
    assert.ok(events.find(e=>e.type==="retreat")?.challenge,mode);
    assert.ok(f.memory.cooldown["risk:775"]>c.now,mode);
  }
});

test("only replicated measured and profitable wins raise the next challenge limit",()=>{
  for (const mode of ["fair","unpaid","estimated","cheap","injury","different style","too few"]) {
    const {c,memory:m,combat,now}=paidField(),study=c.encounters;
    const candidate={level:42,wcid:990,guid:56};
    assert.equal(challengeFor(challengeRange(m,now),candidate,m),undefined);
    if (mode==="different style") combat.mode=8;
    for (let i=0;i<3;i++) {
      c.now+=2500;
      const actor={guid:55,wcid:777,level:(mode==="estimated" && i>0)?undefined:39,at:c.now};
      study.begin();study.see(actor,"other");study.track(actor);
      study.event({kind:K.COMBAT_EVENT,text:JSON.stringify({type:"damageDealt",defenderName:"Other",damage:45})});
      if (mode==="injury") study.event({kind:K.VITAL_HEALTH,u32:64,u32b:100,f32:100});
      c.now+=2000;study.kill(actor.guid,1);
      if (mode!=="unpaid" && !(mode==="too few" && i===2))
        study.award({wcid:777,gain:mode==="cheap"?20:520});
    }
    if (mode==="different style") {combat.mode=2;m.encounters.mode=2;}
    const range=challengeRange(m,c.now);
    assert.equal(!!challengeFor(range,candidate,m),mode==="fair",mode);
    const repeat=challengeFor(range,{...candidate,wcid:777,level:39},m);
    assert.equal(!!repeat?.proven,mode==="fair",mode);
    if (mode==="cheap") assert.equal(repeat,undefined);
  }
});

test("a first measured success can be revisited without raising unrelated opponents after a low-level run",()=>{
  const f=paidField(),{c,memory:m,now,pose}=f,study=c.encounters;
  const p={wcid:512,guid:301,level:39,at:now};
  c.now=now;study.begin();study.see(p,"tested");study.track(p);
  study.event({kind:K.COMBAT_EVENT,text:JSON.stringify({type:"damageDealt",defenderName:"Tested",damage:45})});
  c.now+=3000;study.kill(p.guid,1);
  c.award({wcid:512,gain:480,creatureLevel:39,pose});
  assert.equal(m.discovery.smaller,undefined);
  m.cooldown.challenge=c.now+30000;
  assert.equal(challengeFor(challengeRange(m,c.now),p,m),undefined);
  c.now+=35000;
  const r=challengeRange(m,c.now);
  assert.ok(r.limit<p.level);
  assert.equal(challengeFor(r,{...p,guid:302},m)?.proven,false);
  assert.equal(challengeFor(r,{...p,guid:302,wcid:513},m),undefined);
  assert.equal(challengeFor(r,{...p,guid:302,level:40},m),undefined);
});

test("a fresh credit window can pause a voluntary outdoor walk without touching travel or combat",()=>{
  for (const mode of ["quiet","threat","interaction","refuge","paid trip","guid","stale","new quote","inside"]) {
    const f=student();
    const rows=mode==="threat"?{20:{wcid:206,flags:20,distance:25,level:14}}:{};
    const {tick,step,h,c,memory:m,events}=scene(rows);
    Object.assign(h,f.host);
    f.stats.vitals={...c.stats.vitals,5:{current:30,max:30}};
    Object.assign(c.stats,f.stats);
    Object.assign(m.encounters,f.memory.encounters);
    Object.assign(m.magic,f.memory.magic);
    m.magic.spells[50].at=0;
    m.level=c.stats.level;
    f.balance(13,"session");
    let panelReads=0;
    h.TryGetTrainingOptions=()=>{panelReads++;return f.panel;};
    tick(1000);tick(2000);tick(3000);
    assert.equal(panelReads,0);
    assert.equal(events.filter(e=>e.type==="training-wait").length,1);
    f.balance(13);
    tick(4010);
    assert.equal(panelReads,1);
    const pose=h.snap.pose, router=c.bot.router;
    if (mode==="inside") pose.objCellId=0x51001101;
    const g=c.goal={...pose,x:pose.x+45,kind:"scout",key:"scout:example",moving:true,start:4200};
    if (mode==="interaction") g.contact=true;
    if (mode==="guid") g.guid=441;
    if (mode==="refuge") g.refuge=true;
    if (mode==="paid trip") m.discovery.outing={home:{...pose},start:4300,radius:300};
    if (mode==="stale") f.balance(13,"session");
    if (mode==="new quote") f.panel.find(r=>r.id===900).cost++;
    router.follow([{lb:g.objCellId,x:g.x,y:g.y,z:g.z}]);
    step(5650);
    assert.equal(f.calls.length,mode==="quiet"?1:0,mode);
    if (mode==="quiet") {
      assert.equal(m.pending.kind,"train");
      assert.equal(c.goal,g);
      assert.equal(g.moving,false);
      assert.equal(router.state,"IDLE");
      f.skills[900].training=2;f.balance(8);
      step(6800);
      assert.equal(m.pending,null);
      assert.equal(router.state,"WALK");
      assert.equal(c.goal,g);
    }
  }
});

function windingField(angle=0,count=24,options={},start) {
  const f=paidField(angle,10,{},2,start), {at,now,memory:m}=f;
  for (let i=0; i<count; i++) {
    const p=at(-240-40*(i%6),40*(Math.floor(i/6)-1.5));
    m.sites[tile(p)]={...p,at:now-160000,level:10,kills:1,xp:81,...options};
  }
  m.bearing=angle;
  m.cooldown.outing=now+600000;
  return f;
}

test("paid ground beyond the current patch can influence the next free walk in any direction",()=>{
  for (const angle of [0,.7,Math.PI/2,-2.67]) {
    const {at,now,pose,field,step,c,events}=windingField(angle);
    const r=field();
    assert.equal(r.area(at(48)),12);
    assert.equal(r.area(at(-48)),-12);
    assert.ok(Math.abs(r.area(at(0,54)))<=1);
    assert.equal(r.area(pose),0);
    step(now);
    assert.equal(c.goal.kind,"scout");
    assert.ok(c.goal.areaShift>0 && c.goal.areaShift<=12);
    assert.equal(c.goal.fieldShift,r.shift(c.goal)+c.goal.areaShift);
    assert.equal(events.find(e=>e.type==="decision").areaShift,c.goal.areaShift);
  }
});

test("a broad preference needs sustained weak evidence and yields to danger, pay and travel",()=>{
  for (const o of [{level:0},{level:25},{at:-900000},{xp:0},{xp:140},{objCellId:0x32120101}]) {
    assert.equal(windingField(0,24,o).field()?.area,undefined);
  }
  assert.equal(windingField(0,11,{kills:100,xp:8100}).field().area,undefined);
  for (const mode of ["paid","mixed","symmetric","danger","death","remote","injured","dry","warning",
                      "back","toward","peer","unsafe","no history","too far"]) {
    const f=windingField(), {at,now,memory:m,field}=f;
    if (mode==="paid") m.sites[tile(at(-288))]={...at(-288),at:now-1000,level:12,kills:5,xp:486};
    if (mode==="mixed" || mode==="symmetric") {
      for (let i=0;i<24;i++) {
        const p=at(240+40*(i%6),40*(Math.floor(i/6)-1.5));
        m.sites[tile(p)]={...p,at:now-160000,level:mode==="mixed"?26:10,kills:1,xp:81};
      }
    }
    if (mode==="death") m.recentDeaths=[now-100000];
    if (mode==="warning") m.danger[tile(at(66))]=now+10000;
    if (mode==="no history") delete m.discovery.smaller;
    if (mode==="too far") for (const p of Object.values(m.sites)) if (p.x<0) p.x-=1000;
    if (["back","toward","peer","unsafe","remote"].includes(mode))
      m.discovery.outing={lowCost:mode!=="remote",mean:81,[mode]:true};
    const threats=mode==="danger"?[{...at(55),level:40}]:[];
    assert.equal(field(threats,now+(mode==="dry"?61000:0),mode!=="injured")?.area,undefined,mode);
  }
});

function historicalTrailField(angle=0,mode="known") {
  const f=windingField(angle,24,{},36000000),{at,memory:m,now}=f;
  const age=mode==="old"?21600001:mode==="future"?-600000:10800000;
  for (let i=1;i<=4;i++) for (let j=-4;j<=4;j++) for (let k=-3;k<=3;k++) {
    const x=mode==="single"?-192:-192*i;
    const p=at(x+(mode==="thin"?0:k*24),mode==="single"?0:j*192);
    if (mode==="inside") p.objCellId=0x32000104;
    m.visits[tile(p)]=now-age;
  }
  return f;
}

test("a longer trail favours less visited directions over repeated weak fields in any orientation",()=>{
  for (const angle of [0,.65,Math.PI/2,Math.PI,-2.7]) {
    const f=historicalTrailField(angle), {field,at,now,pose,step,c,events}=f;
    const r=field();
    assert.ok(r.trail(at(48))>0 && r.trail(at(-48))<0,String(angle));
    assert.equal(r.trail(pose),0);
    for (let j=-18;j<=18;j++) assert.ok(Math.abs(r.trail(at(48,8*j)))<=20);
    assert.equal(r.trail(at(48)),r.trail(at(96)));
    assert.ok(windingField(angle).field().trail===undefined);
    step(now);
    assert.ok(c.goal.trailShift>0);
    assert.equal(c.goal.fieldShift,r.shift(c.goal)+r.area(c.goal)+c.goal.trailShift);
    assert.equal(events.find(e=>e.type==="decision").trailShift,c.goal.trailShift);
  }
});

test("the longer trail needs sustained evidence, enough different ground and a safe free walk",()=>{
  for (const mode of ["inside","old","future","single","thin","paid","mixed","warning","dry",
      "back","toward","peer","unsafe","injury","danger","death"]) {
    const f=historicalTrailField(0,mode), {at,memory:m,now,field}=f;
    if (mode==="paid") m.sites[tile(at(-288))]={...at(-288),at:now-1000,level:10,kills:4,xp:480};
    if (mode==="mixed") for (const p of Object.values(m.sites)) p.level=30;
    if (mode==="warning") m.danger[tile(at(66))]=now+50000;
    if (mode==="death") m.recentDeaths=[now-100000];
    if (["back","toward","peer","unsafe"].includes(mode))
      m.discovery.outing={lowCost:true,mean:81,[mode]:true};
    const r=field(mode==="danger"?[{...at(56),level:45}]:[],now+(mode==="dry"?62000:0),mode!=="injury");
    assert.equal(r?.trail,undefined,mode);
  }
});

test("a coarse trail stays local to one player and fades out without persistent writes",()=>{
  const f=historicalTrailField(),{memory:m,pose:p,now}=f;
  const x=(p.objCellId>>>24)*192+p.x,y=(p.objCellId>>>16&255)*192+p.y;
  const trail=(visits,t=now)=>longerTrail(visits,t,x,y,1);
  const copy=structuredClone(m.visits);
  assert.ok(trail(m.visits));
  assert.equal(trail({}),undefined);
  assert.deepEqual(m.visits,copy);
  assert.equal(trail(copy,now+10800000),undefined);
  assert.ok(trail(copy,now));
  const uniform={};
  for (let u=-4;u<=4;u++) for (let v=-4;v<=4;v++) for (let i=0;i<5;i++)
    uniform[tile(f.at(u*192+i*24-48,v*192))]=now-60000;
  assert.equal(trail(uniform),undefined);
  Object.assign(m.visits,uniform);
  assert.ok(trail(m.visits,now+500));
  assert.equal(trail(m.visits,now+60000),undefined);
});

test("a personal landblock history records occupation, survives a restart and never counts interiors",()=>{
  const f=paidField(),{pose,now,memory:m}=f;
  for (const x of [0,25,50,75]) m.visits[tile({...pose,x})]=now-500;
  m.visits[tile({...pose,x:pose.x+192})]=now-1200;
  m.visits[0x65110101]=now-2000;
  const inside={...pose,objCellId:0x62010111};
  occupyLandblock(m,inside);
  assert.equal(m.discovery.blocks,undefined);
  f.tick(now);
  const map=m.discovery.blocks;
  assert.equal(map.count,2);
  assert.equal(openHeading(map,pose),undefined);
  for (let i=1;i<=64;i++) occupyLandblock(m,{...pose,objCellId:0x32120000+i});
  for (let i=0;i<32;i++) occupyLandblock(m,{...pose,objCellId:((0xae00+i)*65536+1)>>>0});
  assert.equal(map.count,34);
  assert.equal(map.words[0xae00>>>5],0xffffffff);
  const copy=JSON.parse(JSON.stringify(m));
  copy.visits={};
  const g=scene({},[],copy);
  g.tick(now+2000);
  assert.deepEqual(copy.discovery.blocks,map);
  occupyLandblock(copy,inside);
  occupyLandblock(copy,{...pose,objCellId:0xae000000});
  occupyLandblock(copy,{...pose,objCellId:0x13ff0001});
  occupyLandblock(copy,{...pose,objCellId:0xff720001});
  assert.deepEqual(copy.discovery.blocks,map);
  assert.equal(openHeading(map,{...pose,objCellId:0x55550001}),undefined);
  occupyLandblock(copy,{...pose,objCellId:0xaf000001});
  assert.equal(copy.discovery.blocks.count,35);
  assert.equal(map.count,34);
});

test("one complete outdoor grid fits in the bounded personal landblock record",()=>{
  const m={discovery:{},visits:{}}, pose={};
  for (let block=0;block<65536;block++) {
    pose.objCellId=block*65536+1;
    occupyLandblock(m,pose);
  }
  const map=m.discovery.blocks;
  assert.equal(map.count,255*255);
  assert.equal(Object.keys(map.words).length,255*8);
  assert.ok(JSON.stringify(map).length<40*1024);
  assert.equal(openHeading(map,{objCellId:0x81810001,x:95,y:23,z:0}),undefined);
});

test("a free outing aims for less explored landblocks and only issues a local walk",()=>{
  for (const angle of [0,Math.PI,Math.PI/2,-Math.PI/2]) {
    const f=paidField(angle),{at,c,now,pose,memory:m}=f;
    for (let x=-4;x<=0;x++) for (let y=-4;y<=4;y++) m.visits[tile(at(192*x,192*y))]=now-400000;
    m.bearing=angle+Math.PI;
    m.discovery.smaller={start:now-301000,at:now-500,kills:18,lower:18,high:12,total:1458};
    f.step(now);
    assert.ok(m.discovery.outing?.exploring);
    assert.ok(Math.cos(m.discovery.outing.heading-angle)>.85);
    assert.equal(c.goal.kind,"scout");
    assert.ok(c.goal.distance<=55);
    assert.ok(Math.cos(c.goal.bearing-angle)>.5);
    assert.equal(c.bot.router.route.length,1);
    assert.ok(!c.goal.guid && !c.goal.returnPortal);
    const n=m.discovery.blocks.count;
    assert.ok(n>=8);
    c.finish("contact");
    assert.equal(m.discovery.blocks.count,n);
    assert.ok(!f.calls.length);
  }
});

test("outdoor scouts stay within the terrain edge even when the address byte would fit",()=>{
  const f=scene({}),{memory:m,c,h}=f;
  Object.assign(h.snap.pose,{objCellId:0xfefe0040,x:190,y:190,z:0});
  m.bearing=Math.PI/4;
  f.step(5000);
  assert.equal(c.goal.kind,"scout");
  assert.ok((c.goal.objCellId>>>24)<255 && (c.goal.objCellId>>>16&255)<255);
});

function expandingField(mode="clear") {
  const f=paidField(),{memory:m,c,pose,at,now}=f,model=c.interactions.model;
  for (let x=-4;x<=0;x++) for (let y=-4;y<=4;y++) m.visits[tile(at(192*x,192*y))]=now-400000;
  occupyLandblock(m,pose);
  m.bearing=Math.PI;
  m.discovery.smaller={start:now-300100,at:now-500,kills:20,lower:20,high:12,total:1620};
  m.metrics.lastXpMs=now-500;
  m.encounters.baselines[2].at=now-500;
  c.now=now;
  const origin={...pose};
  function move(d) {
    const x=origin.x+d;
    Object.assign(pose,{objCellId:origin.objCellId+Math.floor(x/192)*0x01000000,x:x%192});
    occupyLandblock(m,pose);
  }
  const trip=model.outing(pose,true,false);
  assert.ok(trip.exploring && trip.lowCost && !trip.toward);
  assert.equal(trip.radius,480);
  assert.ok(Math.cos(trip.heading)>.8);
  assert.equal(f.events.find(e=>e.type==="outing-start").basis,"coverage");
  for (const [i,d] of [110,225,355,420].entries()) {
    if (mode==="few" && i<2) continue;
    move(mode==="near" ? 120+i*20 : d);
    c.now=m.metrics.lastXpMs=now+15000+20000*i;
    if (mode==="late") c.now=m.metrics.lastXpMs=now+1000+5000*i;
    c.award({pose,wcid:318,gain:mode==="cheap"?40:81,creatureLevel:mode==="peer"?24:12});
  }
  const edge={...pose};
  move(mode==="time"?460:485);
  c.now=now+(mode==="time"?106000:87000);
  m.encounters.baselines[2].at=c.now-500;
  return {...f,origin,edge,move,model,trip};
}

test("a paid moving hunt can establish a new return point only once, with the same local safety limits",()=>{
  for (const mode of ["clear","time","few","cheap","peer","late","near","lost","fixed","injured","warning",
      "weak","danger","not ready","dry","distant","slow"]) {
    const f=expandingField(mode),{memory:m,c,model,move,trip,origin,edge,now,events}=f;
    if (mode==="lost") m.lossAt=c.now-1000;
    if (mode==="fixed") trip.sought="already pursued";
    if (mode==="injured") model.caution();
    if (mode==="warning") m.danger[tile(edge)]=c.now+50000;
    if (mode==="weak") m.encounters.baselines={};
    if (mode==="dry") {m.metrics.lastXpMs=0;c.now=now+96000;}
    if (mode==="distant") move(600);
    if (mode==="slow") trip.rate=.02;
    const oldDeadline=trip.duration;
    const t=model.outing(null,mode!=="not ready",mode==="danger");
    const extend=mode==="clear" || mode==="time";
    assert.equal(!!t?.extended,extend,mode);
    assert.deepEqual(t.home,extend?edge:origin,mode);
    assert.equal(!!t.back,!extend,mode);
    if (!extend) continue;
    assert.equal(t.start,now);
    assert.equal(t.outbound,210000);
    assert.equal(t.duration,oldDeadline+105000);
    assert.equal(t.radius,480);
    if (mode==="clear") {
      move(820);
      c.now=now+138000;
      m.metrics.lastXpMs=c.now;
      model.earned(318,81,12);
      move(905);
    } else {
      move(550);
      model.caution();
    }
    assert.ok(model.outing(null,true,false).back);
    assert.equal(events.filter(e=>e.type==="outing-extend").length,1);
    move(420);
    assert.equal(model.outing(null,true,false),undefined);
    assert.equal(events.filter(e=>e.type==="outing-end").at(-1).reason,"home");
  }
});

function progressPair(angle=0,rows={},loot) {
  const f=paidField(angle,10,rows,2,3600000,loot),{at,pose,now,memory:m,c}=f;
  for (let x=-4;x<=0;x++) for (let y=-4;y<=4;y++) m.visits[tile(at(192*x,192*y))]=now-1000000;
  occupyLandblock(m,pose,now-940000);
  const old={...at(-36),at:now-76000,kills:8,xp:648,level:10};
  m.sites[tile(old)]=old;
  const first={...at(-36),kind:"revisit",at:old.at,distance:36,score:62,forecast:{adjustment:2}};
  const other={...at(48),kind:"scout",distance:48,score:47,forecast:{adjustment:-1}};
  const choose=(options=[first,other])=>onwardChoice(options,m,pose,now,c.interactions.model.siteLevel);
  return {...f,old,first,other,choose};
}

test("a familiar low return can yield to an eligible step toward less visited country",()=>{
  for (const angle of [0,Math.PI/2,-Math.PI/2,Math.PI]) {
    const {first,other,choose}=progressPair(angle);
    assert.equal(choose(),other);
    assert.deepEqual(other.course,{compared:1,bonus:24,changed:true});
    assert.equal(first.score,62);
    assert.equal(other.score,47);
  }
  for (const kind of ["hunt","revisit","scout"]) {
    const {other,first,choose}=progressPair();
    other.kind=kind;
    if (kind==="hunt") Object.assign(other,{guid:40,level:10,wcid:320});
    const far={...other,score:30};
    assert.equal(choose([first,far]),first);
    assert.deepEqual(first.course,{compared:1,bonus:0,changed:false});
    assert.equal(choose(),other);
  }
});

test("a course comparison protects earnings, safety, tasks, recent discoveries and time limits",()=>{
  for (const mode of ["young","richer","peer","loot","mixed","unknown","stale","future","site",
      "contact","foreign","recover","death","pressure","danger","warning","lost","unready","first",
      "indoor","bad estimate","challenge","interaction","objective","crowd","hazard","turn","plan","lateral"]) {
    const {first,other,old,memory:m,now,at,pose,choose}=progressPair();
    if (mode==="young") occupyLandblock(m,{...pose,objCellId:0x41130001},now-10000);
    if (mode==="richer") old.xp=800;
    if (mode==="peer") old.level=21;
    if (mode==="loot") first.returnPortal="pending";
    if (mode==="mixed") m.discovery.smaller.lower=10;
    if (mode==="unknown") delete old.level;
    if (mode==="stale") m.metrics.lastXpMs=now-46000;
    if (mode==="future") m.discovery.smaller.at=now+6000;
    if (mode==="site") first.at-=10;
    if (mode==="contact") first.contact=true;
    if (mode==="foreign") delete m.sites[tile(old)];
    if (mode==="recover") m.lossAt=now-300000;
    if (mode==="death") m.recentDeaths=[now-210000];
    if (mode==="pressure") m.encounters.baselines={};
    if (mode==="danger") m.danger[tile(pose)]=now+3000;
    if (mode==="warning") m.danger[tile(other)]=now+3000;
    if (mode==="lost") other.kind="hunt";
    if (mode==="unready") other.kind="shop";
    if (mode==="first") first.kind="scout";
    if (mode==="indoor") other.objCellId=0x34440123;
    if (mode==="bad estimate") Object.assign(other,{kind:"hunt",guid:876,estimate:9});
    if (mode==="challenge") other.challenge={};
    if (mode==="interaction") other.interaction=true;
    if (mode==="objective") other.objective=true;
    if (mode==="crowd") other.crowded=true;
    if (mode==="hazard") other.hazard=true;
    if (mode==="turn") Object.assign(other,at(-48));
    if (mode==="plan") first.plan={};
    if (mode==="lateral") Object.assign(other,at(0,48));
    assert.equal(choose(),first,mode);
  }
});

test("a paid outing keeps a destination across routine choices but never steers against its return",()=>{
  for (const mode of ["forward","directed","near","back","unsafe","peer","dry","sought","poor","late"]) {
    const {first,other,memory:m,at,now,choose}=progressPair();
    const t=m.discovery.outing={start:now-5000,outbound:105000,lowCost:true,mean:81,heading:0};
    m.discovery.blocks.last=now-100;
    delete m.discovery.smaller;
    if (mode==="directed") {t.heading=Math.PI;t.toward=at(160);}
    if (mode==="near") t.toward=at(65);
    if (mode==="poor") t.lowCost=false;
    if (mode==="late") t.start=now-106000;
    if (["back","unsafe","peer","dry","sought"].includes(mode)) t[mode]=true;
    assert.equal(choose(),["forward","directed"].includes(mode)?other:first,mode);
  }
});

test("an actual outdoor ranking can favour a live hunt over returning to a familiar cheap site",()=>{
  for (const mode of ["quiet","recent","attacked","kit","injured","tired","danger","valuable"]) {
    const f=progressPair(0,{71:{wcid:709,flags:20,level:10,distance:48}});
    const {memory:m,c,now,pose,combat,old,step}=f;
    if (mode==="recent") occupyLandblock(m,{...pose,objCellId:0x44150002},now-20000);
    if (mode==="attacked") combat.attacker=71;
    if (mode==="kit") c.pack=()=>({free:15,kitUses:4});
    if (mode==="injured") c.stats.vitals[1].current=89;
    if (mode==="tired") c.stats.vitals[3].current=67;
    if (mode==="danger") m.danger[tile(pose)]=now+80000;
    if (mode==="valuable") old.xp=1450;
    step(now);
    assert.equal(!!c.goal?.course?.changed,mode==="quiet",mode);
    if (mode==="quiet") assert.equal(c.goal.guid,71);
    if (mode==="recent" || mode==="valuable") assert.equal(c.goal.kind,"revisit",mode);
  }
});

test("a broken combat lock cannot restart a harder trial or extend its clock",()=>{
  for (const result of ["lost","switched","won"]) {
    const row={name:"39",level:38,distance:39,flags:20,wcid:775},rows={39:row};
    const {step,tick,c,pose,now,combat,events,memory}=paidField(0,10,rows);
    step(now);
    assert.ok(c.goal?.challenge);
    const old=c.goal.key;
    pose.x+=20;row.distance=19;
    combat.locked=39;tick(now+2000);
    assert.equal(combat.allowTarget(39,19),true);
    combat.locked=0;
    if (result==="switched") {
      rows[41]={name:"41",level:10,distance:3,flags:20,wcid:784};
      combat.locked=41;
    }
    if (result==="won") {combat.kills=1; combat.lastKillGuid=39;delete rows[39];}
    tick(now+5100);
    assert.ok(!c.goal?.challenge,result);
    const end=events.find(e=>e.type==="outcome" && e.key===old);
    assert.equal(end?.outcome,result==="won"?"success":"lost",result);
    if (result!=="won") {
      assert.equal(combat.allowTarget(39,19),false);
      assert.ok(memory.cooldown[old]>c.now);
    }
  }
});

function collisionRoom(mode) {
  const pose={objCellId:0x32120123,x:10,y:10,z:1}, to=pose.objCellId+1;
  const leg={lb:to,x:18,y:10,z:1,enterCell:true};
  const ox=9610, oy=3466, count={made:0,freed:0,probes:0};
  const hit=(t,z=0)=>{
    count.made++;
    let free=false;
    return {t,normalZ:z,normalX:0,normalY:1,free(){assert.ok(!free);free=true;count.freed++;}};
  };
  const world=(x,y)=>{assert.ok(Math.abs(x-ox)<15 && Math.abs(y-oy)<15);};
  const gap=(x,y)=>Math.abs(x-ox-2)<.45 && Math.abs(y-oy)<1.3;
  function sweep(kind,x,y,z,X,Y,Z,r) {
    world(x,y);
    world(X,Y);
    if (mode==="throw") throw Error("unloaded");
    if (mode==="solid" && kind==="prop" && (x-ox<3 && X-ox>=3 || x-ox>=3 && X-ox<3)) return hit(.5);
    if (kind!==mode && !(kind==="room" && mode==="high" && z>2)) return;
    const u=X-x,v=Y-y;
    const f=Math.min(1,Math.max(0,((ox+2.5-x)*u+(oy-y)*v)/(u*u+v*v)));
    if (Math.hypot(x+u*f-ox-2.5,y+v*f-oy)<r+.42) return hit(f);
  }
  const s={
    getRenderSet:n=>n===0?[pose.objCellId]:[pose.objCellId,to],
    resolveViewerCell:(x,y,z,X,Y)=>mode==="outside" && Math.abs(Y-oy)>.1 ? to+1 :
      X>ox+5 ? to : pose.objCellId,
    clipCameraToCellSpace:()=>undefined,
    sweepSphereAgainstCellMesh(x,y,z,X,Y,Z,r,ids) {
      assert.ok(ids instanceof Uint32Array && ids.includes(pose.objCellId));
      if (z>Z) {
        if (mode==="missing" || mode==="floor" && gap(x,y)) return;
        return hit(.5,1);
      }
      count.probes++;
      return sweep("room",x,y,z,X,Y,Z,r);
    },
    sweepSphereAgainstCellStatics:(...a)=>sweep("prop",...a),
    sweepSphereAgainstEntities:(...a)=>sweep("entity",...a),
    sweepSphereAgainstObjects:(...a)=>{
      assert.equal(a[7],0);assert.equal(a[8],true);
      return sweep("body",...a);
    }
  };
  return {s,pose,leg,count,to,sweep};
}

test("local indoor A* detours around loaded physics at foot and head height and frees every hit",()=>{
  for (const mode of ["room","prop","entity","body","high","floor"]) {
    const {s,pose,leg,count,sweep}=collisionRoom(mode);
    const plan=roomPath(s,pose,leg);
    assert.equal(plan?.kind,mode==="high"?"room":mode,mode);
    assert.ok(plan.via.length && plan.via.length<=10,mode);
    assert.ok(plan.probes<=96);
    let p=pose;
    for (const l of [...plan.via,leg]) {
      if (l!==leg) {
        assert.equal(l.lb,pose.objCellId);
        assert.ok(l.localStep && !l.stair && !l.portal && !l.enterCell);
      }
      if (mode!=="floor")
        assert.ok(!sweep(plan.kind,p.x+9600,p.y+3456,2.35,l.x+9600,l.y+3456,2.35,.5));
      p=l;
    }
    assert.ok(count.made>0 && count.freed===count.made,mode);
    assert.equal(leg.enterCell,true);
  }
});

test("local indoor A* cannot authorize an unloaded or unsupported route or skip a protected step",()=>{
  for (const mode of ["clear","throw","missing","solid","outside","portal","stitch","stair","doorway",
      "passage","localStep","rise","wrong room","not loaded","old session","outside start","long","dangerous floor","unresolved"]) {
    const {s,pose,leg,count,to}=collisionRoom(["clear","throw","solid"].includes(mode)?mode:"prop");
    if (mode==="missing") s.sweepSphereAgainstCellMesh=()=>undefined;
    if (mode==="dangerous floor") s.clipCameraToCellSpace=()=>.2;
    if (mode==="outside") s.resolveViewerCell=()=>to+1;
    if (mode==="wrong room") s.getRenderSet=n=>n?[pose.objCellId,to]:[to];
    if (mode==="not loaded") s.getRenderSet=()=>[pose.objCellId];
    if (mode==="old session") delete s.sweepSphereAgainstCellStatics;
    if (mode==="rise") leg.z+=.4;
    if (mode==="unresolved") pose.cellResolved=false;
    if (mode==="long") leg.x+=30;
    if (mode==="outside start") pose.objCellId=0x32120008;
    if (["portal","stitch","stair","doorway","passage","localStep"].includes(mode)) leg[mode]=true;
    const result=roomPath(s,pose,leg);
    if (mode==="unresolved") assert.equal(count.probes,0);
    assert.ok(!result?.via.length,mode);
    assert.ok((result?.probes??0)<=96);
    assert.equal(count.freed,count.made,mode);
  }
});

test("only repeat stalls on one flat adjacent crossing influence the next optional walk",()=>{
  for (const mode of ["hold","reset","elapsed","moving","door","low","stairs","different goal","one","other cell",
      "other edge","different floor","portal","task","retreat","departure","body"]) {
    const {pose,leg,to}=collisionRoom("clear"), here=pose.objCellId;
    const doorway={other:to,at:{x:9614,y:3465,z:2.5},normal:{x:1,y:0,z:0},bottom:1,height:3};
    const a={cellId:here,pos:{x:9610,y:3466,z:1},neighbors:[to],doors:[doorway]};
    const b={cellId:to,pos:{x:9618,y:3466,z:1},neighbors:[here],doors:[]};
    const graph=new Map([[here,a],[to,b]]);
    if (mode==="door") doorway.passage={guid:3};
    if (mode==="low") doorway.height=.65;
    if (mode==="stairs") a.stairs=new Map([[to,[{cell:here},{cell:to}]]]);
    if (mode==="different floor") b.pos.z+=1.5;
    const goal={kind:"read",objCellId:to,interaction:true};
    if (mode==="portal") goal.kind="portal";
    if (mode==="task") goal.objective=true;
    if (mode==="retreat") goal.refuge=true;
    if (mode==="departure") goal.departure=true;
    const c={goal,now:0,emit:()=>{}}, r=roomCrossings(c);
    r.entered(here);
    const first=r.stall(graph,pose,[leg],0);
    if (mode==="hold") {
      assert.equal(first.length,2);
      assert.ok(first.every(p=>p.doorway));
      assert.equal(first[0].lb,here);
      assert.equal(first[1].lb,to);
    }
    if (mode==="moving") pose.y+=4;
    if (mode==="different goal") c.goal={...goal};
    if (mode==="other edge") leg.lb=to+4;
    if (mode==="body") c.goal.bodyBlocked=true;
    if (mode!=="one") r.stall(graph,pose,[leg],1);
    c.now=9000;
    r.stall(graph,pose,[leg],2);
    if (mode==="reset") r.entered();
    if (mode==="other cell") {r.entered(to);r.entered(here);}
    if (mode==="elapsed") c.now+=60000;
    assert.equal(r.excluded()?.size??0,Number(mode==="hold"),mode);
    if (mode==="hold") {
      assert.equal(route(graph,pose,{...pose,kind:"scout",objCellId:to},r.excluded()),null);
      assert.ok(route(graph,pose,{...pose,kind:"scout",objCellId:to})?.length);
    }
  }
});

test("an occupied room can use local physics and a different branch for another destination",async t=>{
  const prev=globalThis.__hbSceneWasm;
  t.after(()=>{if(prev===undefined) delete globalThis.__hbSceneWasm;else globalThis.__hbSceneWasm=prev;});
  for (const mode of ["prop","blocked","culdesac","direct","escorted","gap","platform"]) {
    const {pose,s,to}=collisionRoom(mode), here=pose.objCellId, side=to+1, far=to+2;
    const f=scene({}), {h,c,step,memory,events}=f;
    Object.assign(h.snap.pose,pose);
    if (mode==="prop") h.s=s;
    if (mode==="gap" || mode==="platform") {
      h.s=s;
      const mesh=s.sweepSphereAgainstCellMesh;
      s.sweepSphereAgainstCellMesh=(...args)=>args[2]>args[5] && args[0]>9611 ? undefined : mesh(...args);
      if (mode==="platform") s.sweepSphereAgainstCellStatics=(...args)=>mesh(...args);
    }
    const row=(cellId,x,y,links)=>({cellId,cellOriginX:9600+x,cellOriginY:3456+y,cellOriginZ:1,
      takePortalCellIds:()=>links,takePortalDoorways:()=>[]});
    const alt=mode==="blocked";
    memory.visits[side]=1;
    globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[
      row(here,10,10,[to,side]),row(to,18,10,[here,far]),
      row(side,10,26,alt?[here,far]:[here]),row(far,24,10,alt?[to,side]:[to])]};
    step(0);
    await new Promise(resolve=>setImmediate(resolve));
    step(500);
    const router=c.bot.router;
    if (mode==="gap") {
      assert.equal(c.goal,undefined);
      assert.equal(router.state,"IDLE");
      assert.ok(events.some(e=>e.type==="room-path" && e.obstacle==="floor" && !e.steps));
      assert.equal(events.find(e=>e.type==="room-path").probes,1);
      assert.ok(events.some(e=>e.type==="outcome" && e.outcome==="unsafe"));
      continue;
    }
    if (mode==="platform") {
      assert.equal(router.state,"WALK");
      assert.equal(router.route[0].lb,to);
      assert.ok(!events.some(e=>e.type==="room-path"));
      continue;
    }
    assert.equal(c.goal?.objCellId,to,mode);
    if (mode==="prop") {
      assert.ok(router.route[0].localStep);
      assert.equal(router.route.at(-1).lb,to);
      assert.equal(router.route.at(-1).enterCell,true);
      assert.ok(events.some(e=>e.type==="room-path" && e.obstacle==="prop" && e.steps>0));
      s.sweepSphereAgainstCellStatics=()=>undefined;
      step(4800);
      assert.equal(router.route.length,1);
      assert.equal(router.route[0].lb,to);
      assert.ok(router.route[0].enterCell);
      continue;
    }
    if (mode==="direct") {
      h.snap.pose.objCellId=to;
      step(1400);
      assert.equal(c.goal,undefined);
      assert.ok(!events.some(e=>e.type==="crossing-blocked"));
      continue;
    }
    if (mode==="escorted") c.goal.objective=true;
    for (const ms of [4800,9100,13400,14000]) step(ms);
    assert.equal(events.some(e=>e.type==="crossing-blocked"),mode!=="escorted",mode);
    if (mode==="culdesac") {
      assert.equal(c.goal,undefined);
      step(19000);
      assert.equal(c.goal,undefined);
      step(22500);
      assert.equal(c.goal?.objCellId,far);
      assert.equal(router.route[0].lb,to);
    } else {
      assert.equal(c.goal?.objCellId,far,mode);
      assert.equal(router.route[0].lb,mode==="escorted"?to:side,mode);
    }
  }
});

test("local indoor A* stops before an interactive prop and does not assume a fresh sweep is still clear",()=>{
  const {s,pose,leg,count}=collisionRoom("prop");
  leg.lb=pose.objCellId;
  s.resolveViewerCell=()=>pose.objCellId;
  const plan=roomPath(s,pose,leg,true);
  assert.ok(plan?.via.length>1);
  const stop=plan.via.at(-1);
  assert.equal(stop.x,16.5);assert.equal(stop.y,10);
  assert.equal(leg.x,18);
  s.sweepSphereAgainstCellStatics=()=>undefined;
  assert.equal(roomPath(s,pose,leg,true),undefined);
  assert.equal(count.made,count.freed);
});

test("local indoor A* bounds total live queries even when the expected crossing never resolves",()=>{
  const {s,pose,leg,count}=collisionRoom("clear");
  s.resolveViewerCell=()=>pose.objCellId;
  let calls=0;
  const api=Object.fromEntries(Object.entries(s).map(([k,fn])=>[k,(...args)=>{calls++;return fn(...args);}]));
  const plan=roomPath(api,pose,leg);
  assert.ok(plan && !plan.via.length);
  assert.equal(plan.queries,calls);
  assert.ok(calls<=1024 && plan.probes<96);
  assert.equal(count.made,count.freed);
});

test("local indoor A* waypoints survive the real router stopping margin and require an actual entry",()=>{
  for (const stop of [.6,1,1.05,1.2788225]) for (const mode of ["prop","body","floor"]) {
    const {s,pose,leg,to}=collisionRoom(mode);
    const moves=[],plan=roomPath(s,pose,leg);
    const router=new RynthRouter({TryGetPlayerPose:()=>pose,MoveToPosition:(...a)=>!!moves.push(a),
      GetPursuitStatus:()=>({now:0}),StopCompletely:()=>{}},{log:()=>{}});
    router.follow([...plan.via,leg]);
    for (let n=0;n<100 && router.state==="WALK";n++) {
      const [,x,y]=moves.at(-1);
      const d=Math.hypot(x-pose.x,y-pose.y);
      // MoveToPosition uses a cylinder distance, which can include
      // the player's own radius in addition to the 0.6 m margin.
      const k=Math.min(.16,Math.max(0,d-stop))/(d||1);
      pose.x+=k*(x-pose.x);pose.y+=k*(y-pose.y);
      if (mode==="floor") assert.ok(Math.abs(pose.x-12)>=.45 || Math.abs(pose.y-10)>=1.3);
      else assert.ok(Math.hypot(pose.x-12.5,pose.y-10)>=.92,mode);
      if (pose.x>15) pose.objCellId=to;
      if (pose.objCellId!==to) assert.notEqual(router.state,"DONE");
      router.tick();
    }
    assert.equal(router.state,"DONE",mode);
    assert.equal(pose.objCellId,to);
  }
});

test("a motionless interior with repeated failed walks can recover despite changing distant sightings",async t=>{
  const prev=globalThis.__hbSceneWasm;
  t.after(()=>{if(prev===undefined) delete globalThis.__hbSceneWasm;else globalThis.__hbSceneWasm=prev;});
  const here=0x321201d2, there=here+1;
  const row=(id,x,n)=>({cellId:id,cellOriginX:9600+x,cellOriginY:3466,cellOriginZ:1,
    takePortalCellIds:()=>[n],takePortalDoorways:()=>[]});
  globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[row(here,10,there),row(there,19,here)]};
  for (const mode of ["quiet","distant","other room","few","same target","short","moved","height","door",
      "new room","fresh gain","attack","damaged","tired","unresolved","gap","clock","active","close","same room",
      "needed","cooldown","success","different origin","lost","no service","unwedge"]) {
    const rows={}, f=scene(rows), {h,step,c,tick,combat,memory:m}=f, pose=h.snap.pose;
    let calls=0, cancellations=0;
    pose.objCellId=here;
    if (mode!=="no service") h.RecallToLifestone=()=>!!++calls;
    step(200000);
    await new Promise(resolve=>setImmediate(resolve));
    step(200600);
    c.finish("interrupted");
    const model=c.interactions.model;
    for (let i=0;i<6;i++) {
      const now=201000+12000*i;
      tick(now);
      const g={kind:i%2 && mode!=="same target"?"hunt":"scout",objCellId:there,key:"route:"+i,
        wcid:mode==="same target"?5:i+8,start:now};
      if (mode==="different origin" && i===4) pose.objCellId=there;
      model.selected(g);
      pose.objCellId=here;
      for (let j=1;j<=4;j++) tick(now+3000*j);
      if (mode==="short") g.start=c.now-500;
      m.metrics.discoveries++;
      if (mode!=="few" || i<4) model.outcome(g,i===4 && mode==="success"?"success":i===4 && mode==="lost"?"lost":"blocked");
    }
    assert.equal(model.loop(String(here)),undefined);
    if (mode==="door") model.receipt({kind:"door"},true);
    if (mode==="moved") pose.x+=3;
    if (mode==="height") pose.z+=1;
    if (mode==="new room") pose.objCellId=there;
    if (mode==="fresh gain") m.metrics.lastXpMs=c.now-200;
    if (mode==="attack") combat.attacker=8;
    if (mode==="active") combat.locked=88;
    if (mode==="damaged") c.stats.vitals[1].current=83;
    if (mode==="tired") c.stats.vitals[3].current=60;
    if (mode==="unresolved") pose.cellResolved=false;
    if (mode==="clock") m.progress=c.now-1000;
    if (mode==="needed") c.interactions.lootTask=()=>true;
    if (mode==="cooldown") m.cooldown.recall=c.now+40000;
    if (["close","other room","same room","distant"].includes(mode)) {
      rows[3]={flags:20,level:16,wcid:100,distance:mode==="close"?3:mode==="distant"?40:9};
      h.TryGetObjectPosition=()=>({...pose,objCellId:mode==="same room"?here:there,x:pose.x+rows[3].distance});
    }
    if (mode==="unwedge") {
      c.goal={kind:"scout",key:"unused",objCellId:there,start:c.now-50000};
      c.bot.kernel.unwedge={active:()=>true,cancel:()=>cancellations++};
    }
    step(c.now+(mode==="gap"?6500:600));
    const expected=["quiet","distant","other room","unwedge"].includes(mode);
    assert.equal(calls,Number(expected),mode);
    if (mode==="unwedge") assert.equal(cancellations,1);
    if (expected) {
      assert.equal(m.pending.reason,"blocked room");
      assert.equal(m.pending.kind,"recall");
      assert.ok(m.cooldown.recall>c.now);
      assert.equal(m.pending.destination,undefined);
    }
  }
});

test("local indoor A* checks newly loaded physics before starting the next room",async t=>{
  const prev=globalThis.__hbSceneWasm;
  t.after(()=>{if(prev===undefined) delete globalThis.__hbSceneWasm;else globalThis.__hbSceneWasm=prev;});
  for (const mode of ["gap","prop","floor","clear","task","defence"]) {
    const {pose,s,to,count}=collisionRoom(mode==="task" || mode==="defence"?"prop":mode);
    const here=pose.objCellId, start=here-1, moves=[];
    const {h,c,step,memory,events,combat}=scene({},[],undefined,undefined,true);
    Object.assign(h.snap.pose,{...pose,objCellId:start,x:4});
    Object.assign(h,{TryGetPlayerPose:()=>h.snap.pose,MoveToPosition:(...a)=>!!moves.push(a),
      StopCompletely:()=>moves.push(["stop"]),GetPursuitStatus:()=>({now:2})});
    const router=c.bot.router;
    if (mode==="gap") {
      const mesh=s.sweepSphereAgainstCellMesh;
      s.sweepSphereAgainstCellMesh=(...a)=>a[2]>a[5] && a[0]>9611 ? undefined : mesh(...a);
    }
    const row=(cellId,x,links)=>({cellId,cellOriginX:9600+x,cellOriginY:3466,cellOriginZ:1,
      takePortalCellIds:()=>links,takePortalDoorways:()=>[]});
    memory.visits[here]=1;
    globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[
      row(start,4,[here]),row(here,10,[start,to]),row(to,18,[here])]};
    step(0);
    await new Promise(resolve=>setImmediate(resolve));
    step(500);
    assert.equal(c.goal?.objCellId,to,mode);
    assert.deepEqual(router.route.map(l=>l.lb),[here,to],mode);
    assert.equal(moves.at(-1)[0],here);
    assert.equal(count.probes,0);
    if (mode==="task") c.goal.objective=true;
    if (mode==="defence") combat.attacker=99;
    h.s=s;
    Object.assign(h.snap.pose,pose);
    router.tick();
    const paths=()=>events.filter(e=>e.type==="room-path");
    if (mode==="gap") {
      assert.equal(router.state,"FAILED");
      assert.equal(moves.at(-1)[0],"stop");
      assert.ok(!moves.some(a=>a[0]===to));
      step(1100);
      assert.ok(events.some(e=>e.type==="outcome" && e.outcome==="unsafe"));
    } else if (mode==="prop" || mode==="floor") {
      const turn=router.route[router.leg];
      assert.ok(turn.localStep);
      assert.equal(moves.at(-1)[0],here);
      assert.equal(router.route.at(-1).lb,to);
      assert.ok(router.route.at(-1).enterCell);
      assert.ok(paths()[0].steps>0);
      // Even a fresh movement completion cannot double a checked turn.
      Object.assign(h.snap.pose,{x:turn.x-1.1,y:turn.y});
      router.tick();
      assert.equal(router.route[router.leg],turn);
      for (const p of router.route.filter(l=>l.localStep)) {
        Object.assign(h.snap.pose,{x:p.x,y:p.y});
        router.tick();
      }
      assert.equal(moves.at(-1)[0],to);
      assert.equal(paths().length,1);
      assert.equal(router.state,"WALK");
      Object.assign(h.snap.pose,{x:17,y:10,objCellId:to});
      router.tick();
      assert.equal(router.state,"DONE");
    } else {
      assert.equal(moves.at(-1)[0],to);
      assert.equal(paths().length,0);
      assert.equal(count.probes>0,mode==="clear");
    }
    assert.equal(count.made,count.freed);
    // An unrelated route has no preview installed.
    router.cancel();
    router.follow([{lb:here,x:10,y:10,z:1},{lb:to,x:18,y:10,z:1}]);
    const before=count.probes;
    Object.assign(h.snap.pose,pose);
    router.tick();
    assert.equal(count.probes,before);
    assert.equal(moves.at(-1)[0],to);
  }
});

test("a timed out walk only holds older optional drops out of reach",t=>{
  let now=170000;
  t.mock.method(Date,"now",()=>now);
  for (const mode of ["far","near","before","during","fresh","unknown","short","invalid","started",
      "busy","picked","interrupted","wanted","supply","hurt","drained","arrived","died"]) {
    const loot={enabled:true,state:"SCAN"}, f=scene({},[],freshMemory(52),loot);
    const {c,h,memory,events}=f;
    f.tick(5000);
    c.pack=()=>({free:15,kitUses:mode==="supply"?5:21});
    const entry={seenAt:mode==="fresh"?now+50:mode==="during"?now-30000:mode==="before"?now-40000:now-45000};
    const pos={...h.snap.pose,x:h.snap.pose.x+(mode==="near"?1.5:8)};
    const check=()=>loot.allowSearch(9,entry,mode==="unknown"?undefined:pos);
    const visit={outcome:"walkTimeout",taken:false,walkMs:21000,openMs:0,contentsMs:0,appraiseMs:0,
      confirmMs:0,uses:0,openTimeouts:0,appraisalTimeouts:0,pickupTimeouts:0};
    if (mode==="short") visit.walkMs=11999;
    if (mode==="invalid") visit.walkMs=NaN;
    if (mode==="started") visit.openMs=100;
    if (mode==="busy") visit.uses=1;
    if (mode==="picked") visit.taken=true;
    if (mode==="interrupted") visit.outcome="interrupted";
    loot.onSearchTiming(visit,now-40000);
    now+=500;
    c.now+=500;
    if (mode==="wanted") c.interactions.lootTask=()=>true;
    if (mode==="hurt") c.stats.vitals[1].current=78;
    if (mode==="drained") c.stats.vitals[3].current=50;
    if (mode==="arrived") c.arrived(h.snap.pose.objCellId);
    if (mode==="died") c.died();
    assert.equal(check(),!["far","before"].includes(mode),mode);
    if (mode==="far") {
      pos.x=h.snap.pose.x+1;
      assert.equal(check(),true);
      pos.x=h.snap.pose.x+12;
      assert.equal(check(),false);
      assert.deepEqual(events.filter(e=>e.type==="search-backoff").map(e=>e.reason),["walk"]);
      c.now+=60000;
      assert.equal(check(),true);
    }
    assert.equal(memory.discovery.searches,undefined);
  }
});

test("an unreachable batch gets one ordinary loot walk before exploration resumes",t=>{
  let now=100000;
  t.mock.method(Date,"now",()=>now);
  const visible=[21,22,23], moves=[], opens=[];
  const pose={objCellId:0x32120101,x:10,y:10,z:1};
  const h={TryGetPlayerPose:()=>pose,TryGetObjectPosition:g=>({...pose,x:g===24?11:g-2}),
    NearbyGuids:()=>visible,TryGetObjectWcid:()=>21,GetPlayerId:()=>1,TryGetObjectName:g=>g===1?"Tester":"Corpse of Amber Quill",
    TryGetObjectStringProperty:()=>"Killed by Tester.",RequestId:()=>{},GetGroundContainerId:()=>0,
    GetContainerContents:()=>[],GetBusyState:()=>0,IsPlayerReady:()=>true,UseObject:g=>!!opens.push(g),
    MoveToPosition:(cell,x)=>!!moves.push(x),StopCompletely:()=>{}};
  const loot=new RynthLootLoop(h,{log:()=>{}});
  const f=scene({},[],freshMemory(956),loot);
  Object.assign(f.h.snap.pose,pose);
  const {c,memory,events}=f;
  c.pack=()=>({free:14,kitUses:18});
  const tick=()=>{now+=100;c.now=now-100000;loot.tick();};
  for (let i=0;i<220;i++) tick();
  assert.deepEqual([...new Set(moves)],[19]);
  assert.deepEqual(opens,[]);
  assert.equal(loot.state,"SCAN");
  assert.equal(memory.encounters.searchTimes.walkTimeout.visits,1);
  assert.equal(events.filter(e=>e.type==="search-backoff" && e.reason==="walk").length,1);
  assert.equal(memory.discovery.searches,undefined);
  visible.push(24);
  tick();
  assert.deepEqual(opens,[24]);
});

test("local indoor A* can step away from shallow wall contact without clearing another obstacle",()=>{
  for (const mode of ["room","prop","body","entity","deep","reversed","second","other surface","no point"]) {
    const {s,pose,leg,count}=collisionRoom("clear");
    const layer=mode==="prop"?"sweepSphereAgainstCellStatics":mode==="body"?"sweepSphereAgainstObjects":
      mode==="entity"?"sweepSphereAgainstEntities":"sweepSphereAgainstCellMesh";
    const original=s[layer], wall=3466-(mode==="deep" ? .43 : .48);
    let contacts=0;
    s[layer]=(...args)=>{
      const [x,y,z,X,Y,Z,r]=args;
      // A short wall beside the start, ending well before the goal.
      if (Z!==z || Math.min(y,Y)-r>wall || Math.min(x,X)>9611 ||
          Math.max(x,X)>9611 && y+(Y-y)*(9611-x)/(X-x)>wall+r) return original(...args);
      const back=y>wall+r;
      const t=back?(y-wall-r)/(y-Y):0;
      const point=x+(X-x)*t;
      contacts++;
      return {t:back && mode==="second" ? .65 : t,
        x:mode==="no point"?undefined:point+(mode==="other surface" && back?1:0),y:wall,z,
        normalX:0,normalY:mode==="reversed" && back?-1:1,normalZ:0,free(){contacts--;}};
    };
    const plan=roomPath(s,pose,leg);
    assert.ok(plan?.touching,mode);
    assert.equal(plan.via.length>0,mode==="room" || mode==="prop",mode);
    if (plan.via.length) assert.ok(plan.via[0].y>pose.y);
    assert.equal(contacts,0);
    assert.equal(count.freed,count.made);
    assert.ok(plan.queries<=1024);
  }
});

test("a doorway approach can end in its original room without expanding a grid",async()=>{
  const {toLegs}=await import("../rynth/indoor_router.js");
  for (const mode of ["clear","gap","other","enter"]) {
    const {pose,s,to,count}=collisionRoom("clear"), here=pose.objCellId;
    const node=x=>({pos:{x,y:3466,z:1},doors:[]});
    const graph=new Map([[here,node(9610)],[to,node(9618)]]);
    const steps=toLegs(graph,[here,to],{doorways:true,lastCentre:false});
    assert.equal(steps.length,2);
    if (mode==="other") s.resolveViewerCell=()=>to+1;
    const mesh=s.sweepSphereAgainstCellMesh;
    if (mode==="gap") s.sweepSphereAgainstCellMesh=(...a)=>a[2]>a[5] && a[0]>9611 ? undefined : mesh(...a);
    for (const leg of steps) {
      assert.equal(leg.lb,to);
      const before=count.probes;
      const plan=roomPath(s,pose,{...leg,enterCell:mode==="enter"});
      if (mode==="clear") {
        assert.equal(plan,undefined);
        assert.equal(count.probes-before,2);
      } else {
        assert.equal(plan.kind,mode==="gap"?"floor":"boundary");
        assert.equal(plan.via.length,0);
      }
    }
    assert.equal(count.made,count.freed);
  }
});

test("a stationary scout can finish an observed thin crossing but must actually enter",async t=>{
  const old=globalThis.__hbSceneWasm;
  t.after(()=>{if(old===undefined) delete globalThis.__hbSceneWasm;else globalThis.__hbSceneWasm=old;});
  for (const stop of [1.04,1.2788225]) {
    const {pose,s,to,count}=collisionRoom("clear"), here=pose.objCellId, moves=[];
    const {c,h,step,events}=scene({},[],undefined,undefined,true);
    const router=c.bot.router,p=h.snap.pose;
    Object.assign(p,pose);
    s.resolveViewerCell=(x,y,z,X)=>X>9617.8?to:here;
    Object.assign(h,{s,TryGetPlayerPose:()=>p,GetPursuitStatus:()=>({now:2}),StopCompletely:()=>{},
      MoveToPosition:(...a)=>!!moves.push(a)});
    const row=(cellId,x,links)=>({cellId,cellOriginX:9600+x,cellOriginY:3466,cellOriginZ:1,
      takePortalCellIds:()=>links,takePortalDoorways:()=>[]});
    globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[row(here,10,[to]),row(to,18,[here])]};
    step(0);
    await new Promise(resolve=>setImmediate(resolve));
    step(500);
    assert.equal(c.goal?.objCellId,to);
    assert.equal(moves.length,1);
    p.x=moves[0][1]-stop;
    assert.ok(p.x<17.8 && p.x>17.25);
    router.tick();
    step(1000); step(1650);
    assert.equal(moves.length,1);
    step(2100);
    assert.equal(moves.length,2);
    const arrived=moves[1][1]-stop;
    assert.ok(Math.abs(arrived-18)<1e-6);
    assert.equal(router.route[0].x,18);
    assert.equal(router.state,"WALK");
    step(2600); step(3600);
    assert.equal(moves.length,2);
    assert.equal(c.goal?.objCellId,to);
    assert.equal(events.filter(e=>e.type==="entry-retry").length,1);
    p.x=arrived;p.objCellId=to;
    router.tick();
    step(4100);
    assert.ok(events.some(e=>e.type==="outcome" && e.outcome==="success"));
    assert.equal(count.made,count.freed);
  }
});

test("entry corrections require a stable close goal and current collision evidence",()=>{
  for (const mode of ["clear","gap","prop","body","same","other","moved","pause","hunt","task","threat","far",
      "unresolved","rise","stair","doorway","portal","passage","localStep","missing","stale","unloaded","blind"]) {
    const {s,pose,leg,to,count}=collisionRoom("clear"), here=pose.objCellId;
    const c={now:100,goal:{kind:"scout",objCellId:to},emit:()=>{}};
    const r=roomCrossings(c);
    r.entered(here);
    pose.x=mode==="far"?16.7:17.55;
    if (mode==="rise") pose.z+=.17;
    if (mode==="unresolved") pose.cellResolved=false;
    if (mode==="task") c.goal.objective=true;
    if (mode==="hunt") c.goal.kind="hunt";
    if (["stair","doorway","portal","passage","localStep"].includes(mode)) leg[mode]=true;
    s.resolveViewerCell=(x,y,z,X)=>mode==="other"?to+1:mode!=="same" && X>9617.8?to:here;
    assert.equal(r.finishEntry(s,pose,leg,true),undefined);
    if (mode==="gap") s.sweepSphereAgainstCellMesh=()=>undefined;
    if (mode==="prop") s.sweepSphereAgainstEntities=()=>({t:.7});
    if (mode==="body") s.sweepSphereAgainstObjects=()=>({t:.4});
    if (mode==="missing") delete s.clipCameraToCellSpace;
    if (mode==="moved") pose.x+=.08;
    if (mode==="stale") c.goal={...c.goal};
    if (mode==="unloaded") s.getRenderSet=()=>[here];
    if (mode==="blind") s.resolveViewerCell=()=>{throw Error("no scene");};
    c.now+=mode==="pause"?4000:1200;
    const retry=r.finishEntry(s,pose,leg,mode!=="threat");
    assert.equal(!!retry,mode==="clear",mode);
    if (retry) {
      assert.ok(Math.abs(retry.entryGap-.45)<1e-6);
      assert.equal(leg.entryGap,undefined);
      c.now+=1200;
      assert.equal(r.finishEntry(s,pose,leg,true),undefined);
    }
    assert.equal(count.made,count.freed);
  }
});

test("stalled loot walks use active time since progress and the player's completed searches",t=>{
  let now=100000;
  t.mock.method(Date,"now",()=>now);
  for (const mode of ["stuck","slow","new","none","advance","held","arrived","rare","pending",
      "reserve","recover","hurt","drained","task","supplies","suspended","previous"]) {
    const pose={objCellId:0x32120101,x:10,y:10,z:1};
    let far=18, moves=0, stopped=0, opened=0;
    const h={TryGetPlayerPose:()=>pose,TryGetObjectPosition:()=>({...pose,x:far}),NearbyGuids:()=>[21],
      TryGetObjectWcid:()=>21,GetPlayerId:()=>1,TryGetObjectName:g=>g===1?"Tester":"Corpse of Amber Quill",
      TryGetObjectStringProperty:()=>"Killed by Tester.",RequestId:()=>{},GetGroundContainerId:()=>0,
      GetContainerContents:()=>[],GetBusyState:()=>0,IsPlayerReady:()=>true,UseObject:()=>{opened++;return true;},
      MoveToPosition:()=>{moves++;return true;},StopCompletely:()=>stopped++};
    const loot=new RynthLootLoop(h,{log:()=>{}});
    const previous=ms=>mode==="previous" && ms>=10000;
    loot.stopSearchWalk=previous;
    const {c,memory,events}=scene({},[],freshMemory(953),loot);
    Object.assign(c.bot.host.snap.pose,pose);
    c.pack=()=>({free:14,kitUses:mode==="supplies"?10:18});
    if (mode!=="none") memory.encounters.searchTimes={
      complete:{visits:mode==="new"?11:12,walkMs:mode==="slow"?24000:12000}};
    const tick=(n=1)=>{for(let i=0;i<n;i++){now+=100;c.now+=100;loot.tick();}};
    tick(91);
    assert.equal(loot.state,"APPROACH");
    assert.ok(moves>=3);
    if (mode==="advance") pose.x+=.75;
    if (mode==="held") {now+=45000;c.now+=45000;}
    if (mode==="suspended") {now+=1500;c.now+=1500;}
    if (mode==="rare") loot._book.get(21).rareHint=true;
    if (mode==="pending") loot.pendingItem=57;
    if (mode==="reserve") loot.reservePickup={started:true};
    if (mode==="recover") loot._ownCorpse=true;
    if (mode==="task") c.interactions.lootTask=()=>true;
    if (mode==="hurt") c.stats.vitals[1].current=75;
    if (mode==="drained") c.stats.vitals[3].current=50;
    tick(29);
    if (mode==="arrived") far=pose.x+1;
    tick();
    const ended=mode==="stuck" || mode==="previous";
    if (mode==="arrived") {
      assert.equal(loot.state,"OPEN");
      assert.equal(opened,1);
    } else assert.equal(loot.state,ended?"SCAN":"APPROACH",mode);
    assert.equal(events.some(e=>e.type==="search-stall"),ended && mode!=="previous",mode);
    if (ended) {
      assert.equal(memory.encounters.searchTimes.walkTimeout.visits,1);
      assert.equal(memory.encounters.searchTimes.walkTimeout.walkMs,mode==="previous"?10000:12000);
      assert.equal(stopped,1);
      assert.equal(memory.discovery.searches,undefined);
    }
    if (mode==="held" || mode==="suspended") {
      tick();
      assert.equal(loot.state,"SCAN");
      assert.equal(memory.encounters.searchTimes.walkTimeout.walkMs,12000);
    }
    if (mode==="slow") {
      tick(39);
      assert.equal(loot.state,"APPROACH");
      tick();
      assert.equal(loot.state,"SCAN");
      assert.equal(memory.encounters.searchTimes.walkTimeout.walkMs,16000);
    }
    c.detach();
    assert.equal(loot.stopSearchWalk,previous);
  }
});

test("physical portal contact needs a fresh matching walk-in and never clicks an unusable object",()=>{
  for (const mode of ["cross","no hop","unknown","solid","ignored","invisible","restriction","stale","other portal","wrong floor"]) {
    const {c,h,rows,now,step,gate,pose,calls,landing,key,memory,events}=observedEntrance();
    const walks=[];
    h.CanUseObject=()=>false;
    h.PursueObject=id=>!!walks.push(id);
    h.TryGetObjectState=()=>({unknown:0,solid:8,ignored:0x1c,invisible:0x2c}[mode] ?? 0x0c);
    step(now);
    assert.equal(c.goal?.key,key,mode);
    pose.x+=13;
    gate.distance=2;
    if (mode==="wrong floor") {
      const position=h.TryGetObjectPosition;
      h.TryGetObjectPosition=id=>({...position(id),z:pose.z+.8});
    }
    if (mode==="restriction") h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MaxLevel:1}}});
    if (mode==="stale") h.TryGetObjectAppraisal=()=>null;
    if (mode==="other portal") rows[12]={...gate,wcid:710};
    step(now+2400);
    const expected=mode==="cross" || mode==="no hop";
    assert.deepEqual(walks,expected?[11]:[],mode);
    if (expected) {
      step(now+3100);
      assert.equal(walks.length,1);
      const contacts=events.filter(e=>e.type==="portal-contact");
      assert.equal(contacts.length,1);
      assert.ok(contacts[0].walk && contacts[0].usable===false);
      if (mode==="no hop") {
        step(now+5100);
        assert.ok(events.some(e=>e.type==="outcome" && e.reason==="no-crossing"));
      }
    }
    c.now+=200;
    c.arrived(landing);
    assert.equal(memory.portals[key]?.cell,mode==="cross"?landing:undefined,mode);
    assert.ok(!memory.pending);
    assert.deepEqual(calls,[],mode);
  }
});

test("a single blocked or unsafe portal approach can be reconsidered only from fresh collision evidence",()=>{
  for (const outcome of ["blocked","unsafe"])
  for (const mode of ["seen","early","twice","rejected","absent","denied","restricted","missing physics","death"]) {
    const {h,c,now,gate,memory:m,key}=observedEntrance();
    const p={...h.TryGetObjectPosition(11),...gate,kind:"portal",guid:11};
    m.places[key]={failures:mode==="twice"?2:1,at:now,deaths:mode==="death"?1:0,
      outcome:mode==="rejected"?"unconfirmed":outcome};
    c.now=now+(mode==="early"?1799999:1800000);
    h.TryGetObjectState=()=>mode==="missing physics"?0:0x0c;
    if (mode==="absent") delete p.guid;
    if (mode==="denied") m.portalDenials={[key]:{at:now}};
    if (mode==="restricted") h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:99}}});
    assert.equal(c.interactions.model.opening(p,key),mode==="seen",mode);
  }
});

import { emptyTrail } from "../rynth/cybernetic/trail.js";

test("empty trail measures continuous passes across block borders with time and height limits",()=>{
  const rows=Array.from({length:33},(_,i)=>({xy:[384+72-i*9,64],z:3,at:2000*i}));
  const site={objCellId:0x0100003b,x:191,y:64,z:2,at:0};
  const checked=emptyTrail(rows,64000,0);
  assert.ok(checked(site));
  assert.ok(checked({...site,x:171}));
  assert.ok(!checked({...site,x:191,z:12}));
  assert.ok(!checked({...site,at:4000}));
  assert.ok(!checked({...site,objCellId:0x01000100}));
  assert.ok(!checked({...site,y:99}));
  assert.ok(!checked({...site,objCellId:0x0000003b,x:168}));
  assert.ok(!checked({...site,objCellId:0x02000001,x:72}));
  assert.ok(!emptyTrail(rows,59999,0));
  assert.ok(!emptyTrail(rows,64000,15000));
  assert.ok(!emptyTrail(rows,64000,undefined));
  assert.ok(!emptyTrail(rows.slice(0,20),64000,0));
  assert.ok(!emptyTrail(rows.slice(0,2).concat(rows.slice(12)),64000,0));
  assert.ok(!emptyTrail(rows,250000,0));
});

function emptyField(mode,prepare) {
  const rows={},f=paidField(0,12,rows),{now,memory:m,step,tick,pose,c}=f;
  const site={...pose,x:45,y:80,kills:8,xp:8000,level:12,at:now-5000};
  m.sites={[tile(site)]:site};
  m.metrics.lastXpMs=now-5000;
  m.progress=now-5000;
  m.bearing=0;
  const path=[];
  for (let i=0;i<=5;i++) path.push([96-12*i,24]);
  for (let i=1;i<=11;i++) path.push([36,24+12*i]);
  for (let i=1;i<=7;i++) path.push([36+12*i,156]);
  for (let i=1;i<=6;i++) path.push([120,156-12*i]);
  for (const [i,[x,y]] of path.entries()) {
    pose.x=x;pose.y=y;
    if (i===22 && mode==="sighting") rows[38]={level:15,wcid:200,flags:20,distance:40};
    if (i===23) delete rows[38];
    tick(now+i*3000);
  }
  const end=now+90000;
  if (mode==="gain") m.metrics.lastXpMs=end-14000;
  if (mode==="kit") c.pack=()=>({free:11,kitUses:3});
  if (mode==="tired") c.stats.vitals[3].current=64;
  if (mode==="hurt") c.stats.vitals[1].current=86;
  if (mode==="danger") m.danger[tile(pose)]=end+50000;
  if (mode==="loss") m.lossAt=end-40000;
  if (mode==="recent") m.recentDeaths=[end-250000];
  if (mode==="pressure") f.combat.attacker=88;
  if (mode==="first") {site.y=20;site.x=140;m.sites={[tile(site)]:site};}
  if (mode==="hunt") rows[76]={level:15,wcid:208,flags:20,distance:19};
  prepare?.({f,rows,site,end});
  step(end);
  return f;
}

test("empty field stops circling a checked site only on a safe and uninterrupted local search",()=>{
  for (const mode of ["empty","first","gain","kit","tired","hurt","danger","loss","recent","pressure","sighting","hunt"]) {
    const {c}=emptyField(mode);
    if (mode==="empty") {
      assert.equal(c.goal?.kind,"scout");
      assert.deepEqual(c.goal.emptySearch,{passed:1,cleared:true});
    } else assert.ok(!c.goal?.emptySearch,mode);
  }
});

import { escapeTurn } from "../rynth/cybernetic/outdoor.js";

function flightFixture() {
  const hits={made:0,freed:0,probes:0};
  const hit=(t=.3,normalX=-1)=>{hits.made++;return {t,normalX,normalY:0,free(){hits.freed++;}};};
  const pose={objCellId:0x3212003c,x:190,y:90,z:5},leg={lb:0x33120004,x:15,y:90,z:5};
  const live=[{...pose,x:188,distance:2,kind:"creature"}];
  const s={terrainHeightAt:()=>5,getRenderSet:()=>[],sweepSphereAgainstStatics:()=>{},
    sweepSphereAgainstBuildingMesh:()=>{},sweepSphereAgainstEntities:()=>{},sweepSphereAgainstObjects:()=>{}};
  return {s,hits,hit,pose,leg,live,turn:(misses=[])=>escapeTurn(s,pose,leg,live,misses)};
}

test("escape turns check both heights, world axes, local body exemption and cleanup",()=>{
  for (const kind of ["body","entity","static","building","crowd"]) {
    const {s,hit,hits,turn,live,pose}=flightFixture();
    assert.equal(turn(),undefined);
    let args;
    const key={body:"sweepSphereAgainstObjects",entity:"sweepSphereAgainstEntities",
      static:"sweepSphereAgainstStatics",building:"sweepSphereAgainstBuildingMesh"}[kind];
    if (kind==="crowd") live[0].x=pose.x+2;
    else s[key]=(...a)=>{
      if (a[2]>6 && a[3]>a[0]+4.4 && Math.abs(a[4]-a[1])<.1) {args=a;return hit();}
    };
    const result=turn();
    assert.equal(result.reason,kind);
    assert.ok(result.step?.escapeStep && result.step.arriveM===1);
    assert.ok(result.queries<=192);
    if (key) {
      assert.equal(hits.made,1);
      assert.equal(hits.freed,1);
      assert.equal(args[0],0x32*192+190);
      assert.equal(args[1],0x12*192+90);
      assert.equal(args[6],.48);
      if (kind==="body") assert.deepEqual(args.slice(7),[0,true]);
      if (kind==="entity") assert.equal(args[7],18);
      if (kind==="building" || kind==="static") assert.equal(args[7]>>>24,0x33);
    }
  }
});

test("the first escape turn cannot depend on missing ground or bypass a second obstruction",()=>{
  for (const mode of ["touch","masked","cliff","midpoint","unavailable","broken","indoors","empty","raised","distant"]) {
    const {s,hit,hits,turn,live,pose,leg}=flightFixture();
    const x0=0x32*192+190;
    if (mode==="touch" || mode==="masked") {
      s.sweepSphereAgainstObjects=(x,y,z,u,v)=>{
        if (Math.abs(x-x0)<.01 && Math.abs(y-(0x12*192+90))<.01) return hit(0,1);
        return hit(mode==="touch"?.999:.7);
      };
    }
    if (mode==="cliff") s.terrainHeightAt=(x,y)=>x===x0 && y===0x12*192+90?5:18;
    if (mode==="midpoint") s.terrainHeightAt=(x,y)=>Math.abs(Math.hypot(x-x0,y-0x12*192-90)-1.5)<.1?3:5;
    if (mode==="unavailable") delete s.sweepSphereAgainstObjects;
    if (mode==="broken") s.sweepSphereAgainstEntities=()=>{throw Error("scene gone");};
    if (mode==="indoors") leg.lb=0x33120104;
    if (mode==="raised") pose.z+=5;
    if (mode==="distant") live[0].distance=13;
    if (mode==="empty") live.length=0;
    const result=turn([0]);
    assert.equal(!!result?.step,mode==="touch",mode);
    if (mode==="touch") {
      assert.equal(result.reason,"stalled");
      assert.ok(Math.abs(result.step.y-90)>3);
    }
    assert.equal(hits.freed,hits.made);
  }
});

test("an outdoor retreat hands off a chase and tries fresh escape turns under active pressure",()=>{
  for (const mode of ["released","pending kill","quiet","moved","no opening"]) {
    const f=scene({1:{name:"1",flags:20,wcid:119,level:15,distance:2}});
    const {combat,c,h,events,step}=f;
    const {s}=flightFixture();
    s.terrainHeightAt=()=>1;
    h.s=s;
    combat.locked=1;
    combat.attacker=1;
    let yielded=0,paused=0;
    combat.yieldForRetreat=id=>{
      assert.equal(id,1);
      yielded++;
      if (mode==="pending kill") return false;
      combat.locked=0;
      return true;
    };
    combat.disengage=()=>paused++;
    c.stats.vitals[1].current=48;
    step(1000);
    assert.equal(yielded,1);
    assert.equal(paused,mode==="pending kill"?1:0);
    const turns=()=>events.filter(e=>e.type==="escape-turn" && e.reason==="stalled");
    step(2000);
    assert.equal(turns().length,0);
    const original=c.bot.router.route;
    if (mode==="no opening") s.sweepSphereAgainstObjects=()=>({t:.4});
    if (mode==="quiet") combat.attacker=undefined;
    if (mode==="moved") h.snap.pose.x-=3;
    step(2500);
    if (mode==="quiet" || mode==="moved") {assert.equal(turns().length,0); continue;}
    assert.equal(turns().length,1);
    if (mode==="no opening") {
      assert.equal(turns()[0].found,false);
      step(4000);
      assert.equal(turns().length,1);
      assert.equal(c.bot.router.route,original);
      continue;
    }
    assert.ok(turns()[0].found);
    const route=c.bot.router.route;
    assert.ok(route[0].escapeStep);
    step(4000);
    const next=c.bot.router.route;
    assert.equal(turns().length,2);
    assert.equal(next.length,route.length);
    assert.deepEqual(next.at(-1),route.at(-1));
    assert.notDeepEqual(next[0],route[0]);
    step(5500);
    assert.equal(turns().length,2);
  }
});

test("retreat stalls count walking time outside bounded healing waits, including a receipt",()=>{
  for (const mode of ["confirmed","pending","moving"]) {
    const kit={guid:93,wcid:94,itemType:128,flags:0x10000,stackSize:1,equipMask:0};
    const f=scene({1:{name:"1",flags:20,wcid:433,level:20,distance:2}},[kit]);
    const {c,h,combat,events,step}=f, hp=c.stats.vitals[1];
    const {s}=flightFixture();
    s.terrainHeightAt=()=>1;
    h.s=s;
    let charges=10;
    h.GetPlayerId=()=>91;
    h.TryGetObjectIntProperty=(g,k)=>k===1?(g===93?kit.itemType:16):g===93 && k===92?charges:undefined;
    h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{Structure:10},floats:{HealkitMod:1}}});
    h.UseItemOnTarget=()=>true;
    hp.current=39;
    combat.attacker=1;
    step(500);
    assert.ok(f.memory.pending.retreat);
    const route=c.bot.router.route;
    const turns=()=>events.filter(e=>e.type==="escape-turn" && e.reason==="stalled");
    step(2100);
    if (mode==="moving") h.snap.pose.x+=3;
    if (mode!=="pending") { hp.current=98;charges--; }
    step(2500);
    assert.equal(!!f.memory.pending,mode==="pending");
    const due=mode==="pending"?5000:4000;
    step(due-300);
    assert.equal(turns().length,0,mode);
    assert.equal(c.bot.router.route,route,mode);
    step(due);
    assert.equal(turns().length,1,mode);
    assert.ok(c.bot.router.route[0].escapeStep,mode);
    hp.current=98;
    step(15600);
    assert.equal(events.filter(e=>e.type==="retreat-end").length,1,mode);
  }
});

test("a pursuer after a long retreat permits only measured close defence during recovery",()=>{
  for (const mode of ["defend","estimated","distant","wrong","too strong","hurt","drained","pending",
    "short","no attack","expired","moved","lost contact","arrived","interior"]) {
    const rows={1:{name:"1",flags:20,wcid:31,level:15,distance:1},
      2:{name:"2",flags:20,wcid:32,level:mode==="too strong"?34:18,distance:mode==="distant"?3.5:2}};
    const f=scene(rows), {c,combat,h,memory,events}=f;
    const pose=h.snap.pose;
    if (mode==="estimated") {
      memory.types[32]={level:18,at:0};
      delete rows[2].level;
    }
    combat.attacker=mode==="wrong"?3:2;
    c.stats.vitals[1].current=49;
    f.step(1000);
    pose.x+=mode==="short"?24:45;
    c.stats.vitals[1].current=mode==="hurt"?77:87;
    c.stats.vitals[3].current=mode==="drained"?40:60;
    if (mode==="no attack") combat.attacker=undefined;
    if (mode==="interior") pose.objCellId=0x32120103;
    f.tick(16100);
    const end=events.find(e=>e.type==="retreat-end");
    assert.equal(!!end?.followed,!["short","no attack","interior"].includes(mode),mode);
    assert.ok(!end?.blocked,mode);
    f.tick(17800);
    assert.equal(combat.allowTarget(2,2),false,mode);
    if (mode==="moved") pose.x+=2;
    if (mode==="lost contact") combat.attacker=undefined;
    if (mode==="arrived") c.arrived(pose.objCellId);
    f.tick(mode==="expired"?47000:18300);
    if (mode==="lost contact") combat.attacker=2;
    if (mode==="pending") memory.pending={kind:"heal"};
    assert.equal(combat.allowTarget(1,1),false,mode);
    assert.equal(combat.allowTarget(2,rows[2].distance),mode==="defend",mode);
    if (mode==="defend") {
      combat.locked=2;
      f.tick(19000);
      assert.ok(events.some(e=>e.type==="field-lock" && e.followed && !e.cornered && e.recovering));
    }
  }
});

test("a public healer flag is an appraisal lead even on miscellaneous or unfamiliar drops",()=>{
  for (const mode of ["misc","other","ordinary","unknown","protected","empty","missing","carried","room","learned"]) {
    const loot={enabled:true,state:"SCAN"};
    const held={guid:11,wcid:43,itemType:128,flags:0x10000,equipMask:0,stackSize:1};
    const f=scene({},[held],freshMemory(91),loot);
    const {h}=f;
    h.TryGetPackRoom=()=>({freeItemSlots:mode==="room"?8:11});
    h.TryGetObjectWcid=g=>g===11 || mode==="learned"?43:44;
    h.TryGetObjectDescFlags=g=>g===11 || !["ordinary","learned"].includes(mode)?0x10000:4;
    h.TryGetObjectIntProperty=(g,k)=>k===1?g!==11 && mode==="other"?2048:128:undefined;
    h.TryGetObjectAppraisal=guid=>guid!==11 && mode==="unknown"?null:{guid,identifySuccess:true,properties:{
      ints:{Structure:guid===11?(mode==="carried"?12:3):mode==="empty"?0:16},
      bools:{Retained:guid!==11 && mode==="protected"},
      floats:{HealkitMod:guid!==11 && mode==="missing"?0:1}
    }};
    f.tick(1000);
    assert.deepEqual(f.memory.kitTypes,[43]);
    assert.equal(loot.classify(9),["misc","other","learned","carried"].includes(mode)?"pickup":
      mode==="unknown"?"pending":"skip",mode);
    assert.equal(loot.allowPickup(9),["misc","other","learned","carried"].includes(mode),mode);
  }
});

test("a safe supply stop can compete with a productive hunt but yields to danger and reserves",()=>{
  for (const mode of ["clear","pressured","foe","reserve","space","early","stale","range","busy","cooldown","cancel"]) {
    const rows={81:{flags:516,wcid:903,itemType:16,distance:mode==="range"?31:18,name:"Stranger"}};
    const held={guid:11,wcid:43,itemType:128,flags:0x10000,equipMask:0,stackSize:1};
    const f=scene(rows,[held]), {c,h,combat,memory}=f;
    const now=mode==="early"?80000:101000;
    if (mode==="foe") rows[2]={flags:20,wcid:65,distance:33,name:"2",level:19};
    if (mode==="pressured") combat.attacker=1;
    if (mode==="busy") c.stats.vitals[3].current=65;
    if (mode==="space") h.TryGetPackRoom=()=>({freeItemSlots:4});
    h.TryGetObjectAppraisal=guid=>mode==="stale"?null:{guid,identifySuccess:true,properties:{
      ints:{Structure:mode==="reserve"?6:4},floats:{HealkitMod:1}}};
    memory.sites.here={...h.snap.pose,x:50,at:now-1000,kills:1,xp:100};
    memory.progress=now-1000;
    if (mode==="cooldown") memory.cooldown.market=now+1500;
    f.step(now);
    const win=mode==="clear" || mode==="cancel" || mode==="reserve";
    assert.equal(c.goal?.kind==="shop",win,mode);
    if (!win) continue;
    assert.ok(f.events.some(e=>e.kind==="shop" && e.field && e.resupply),mode);
    rows[81].distance=2;
    if (mode==="cancel") rows[2]={flags:20,wcid:35,distance:15,name:"2",level:25};
    f.step(now+750);
    assert.deepEqual(f.calls,mode!=="cancel"?[["use",81]]:[],mode);
  }
});

test("stock from an opened vendor still needs its own appraisal, price and two receipts",()=>{
  for (const mode of ["flag","learned","unknown","ignored","protected","empty","expensive","threat","reserve"]) {
    const rows={81:{flags:516,wcid:903,itemType:16,distance:2,name:"Stranger"}};
    const held={guid:11,wcid:43,itemType:128,flags:0x10000,equipMask:0,stackSize:1};
    const money={guid:12,wcid:88,itemType:64,stackSize:100};
    const f=scene(rows,[held,money]), {h,memory,ids,step,calls}=f;
    const stock={itemGuid:83,wcid:mode==="learned"?43:906,itemType:2048,stackSize:1,value:mode==="expensive"?12:4};
    const other={itemGuid:82,wcid:904,itemType:128,stackSize:1,value:5};
    const vendor={vendorGuid:81,alternateCurrencyWcid:88,sellMultiplier:2,items:[other,stock]};
    const flag=h.TryGetObjectDescFlags;
    h.TryGetObjectDescFlags=g=>g===83 && mode!=="learned" && mode!=="ignored"?0x10000:flag(g);
    h.TryGetVendorState=()=>vendor;
    h.TryGetVendorProfile=()=>null;
    h.BuyFromVendor=(guid,items,currency)=>!!calls.push(["buy",guid,items,currency]);
    let appraised=false;
    h.TryGetObjectAppraisal=guid=>guid===11 || (guid===83 && appraised)?{guid,identifySuccess:true,properties:{
      ints:{Structure:guid===11?(mode==="reserve"?12:4):mode==="empty"?0:16},
      bools:{Retained:guid===83 && mode==="protected"},floats:{HealkitMod:1}}}:null;
    step(101000);
    assert.equal(memory.pending?.kind,"shop",mode);
    assert.deepEqual(calls,[["use",81]]);
    memory.pending.opened=true;
    step(101500);
    assert.equal(ids[0],mode==="ignored"?82:83,mode);
    assert.equal(memory.pending,null);
    appraised=mode!=="unknown";
    if (mode==="threat") f.combat.attacker=1;
    step(102500);
    const buys=["flag","learned","reserve"].includes(mode);
    assert.equal(memory.pending?.kind==="buy",buys,mode);
    if (!buys) {assert.equal(calls.length,1);continue;}
    assert.deepEqual(calls[1],["buy",81,[{itemGuid:83,amount:1}],88]);
    f.inventory.push({...stock,guid:96});
    step(103000);
    assert.equal(memory.metrics.purchases,0);
    money.stackSize-=8;
    f.tick(103500);
    assert.equal(memory.metrics.purchases,1);
    assert.equal(memory.pending,null);
  }
});

test("one cooling type cannot mask a different distant appraisal or authorize a chase",()=>{
  const rows={1:{type:31,distance:29},2:{type:31,distance:36},3:{type:64,distance:59}};
  const f=assessmentFixture(rows), {c,tick,ids,events}=f;
  c.memory.types[31]={level:14,at:0};
  c.memory.types[64]={level:17,at:0};
  tick(0);
  tick(599);
  assert.deepEqual(ids,[1]);
  tick(600);
  assert.deepEqual(ids,[1,3]);
  assert.equal(c.measured(3),undefined);
  assert.equal(f.combat.allowTarget(3,59),false);
  rows[3].level=17;
  tick(1200);
  tick(14999);
  assert.equal(c.measured(3),17);
  assert.deepEqual(ids,[1,3]);
  delete rows[1];
  tick(15000);
  assert.deepEqual(ids,[1,3,2]);
  tick(30001);
  const totals=events.filter(e=>e.type==="survey" && e.distant).reduce((sum,e)=>{
    for (const [key,n] of Object.entries(e.distant)) sum[key]=(sum[key]||0)+n;
    return sum;
  },{});
  assert.deepEqual(totals,{checks:4,answers:1,alternatives:1,alternativeAnswers:1});
});

test("an appraisal prefers a clear possible peer, respects priority and measures only its own response",()=>{
  for (const mode of ["clear","crowd","beyond","avoid","changed","travel","late","failure","attacker","unknown"]) {
    const rows={1:{type:11,distance:31},2:{type:12,distance:mode==="beyond"?81:57}};
    if (mode==="crowd") {rows[3]={type:22,level:9,distance:62};rows[4]={type:23,level:9,distance:65};}
    if (mode==="unknown") rows[3]={type:100,distance:58};
    const {c,combat,tick,events,ids}=assessmentFixture(rows);
    c.memory.types[11]={level:9,at:0};
    c.memory.types[12]={level:25,at:0};
    if (mode==="attacker") combat.attacker=7;
    if (mode==="avoid") c.memory.cooldown["risk:12"]=9000;
    if (mode==="failure") c.bot.host.RequestId=g=>{ids.push(g);return false;};
    tick(0);
    const near=["crowd","beyond","avoid"].includes(mode);
    assert.deepEqual(ids,mode==="attacker"?[]:[mode==="unknown"?3:near?1:2],mode);
    if (mode==="changed") rows[2].type=14;
    if (mode==="travel") c.arrived(0x45230001);
    rows[2].level=25;
    tick(mode==="late"?15000:500);
    tick(31000);
    const answers=events.reduce((n,e)=>n+(e.distant?.answers||0),0);
    assert.equal(answers,mode==="clear"?1:0,mode);
  }
});

import { approach, clearHop } from "../rynth/cybernetic/outdoor.js";

test("a low escape hop rechecks the facing, terrain, bodies and extra headroom",()=>{
  for (const mode of ["clear","wrong yaw","no heading","ceiling","body","slope","portal","lost","ordinary"]) {
    const {s,pose,leg,hit,hits,live}=flightFixture();
    pose.heading=-Math.PI/2;
    leg.escapeStep=true;
    if (mode==="ordinary") delete leg.escapeStep;
    if (mode==="wrong yaw") pose.heading=Math.PI/2;
    if (mode==="no heading") delete pose.heading;
    if (mode==="ceiling") s.sweepSphereAgainstBuildingMesh=(x,y,z)=>z>6.7?hit():undefined;
    if (mode==="body") s.sweepSphereAgainstObjects=()=>hit();
    if (mode==="slope") s.terrainHeightAt=x=>5+(x-0x32*192-190)*.18;
    if (mode==="portal") live.push({...pose,kind:"portal",x:189});
    if (mode==="lost") delete s.sweepSphereAgainstStatics;
    assert.equal(clearHop(s,pose,leg,live),mode==="clear",mode);
    assert.equal(hits.made,hits.freed);
    if (mode==="ceiling" || mode==="body") assert.equal(hits.made,1);
  }
});

test("two stationary escape turns can prompt one ordinary jump without extending the route or retreat",()=>{
  for (const mode of ["sent","refused","moved","cooldown","quiet","stamina","burden","unknown","airborne",
    "unavailable","busy","locked","turning","stale","closed"]) {
    const {c,h,memory,combat,events,step}=scene({1:{name:"1",flags:20,wcid:43,level:46,distance:2}});
    const {s}=flightFixture(),pose=h.snap.pose;
    s.terrainHeightAt=()=>1;
    s.canJumpNow=()=>mode!=="unavailable";
    const jumps=[];
    Object.assign(h,{s,TryGetBurden:()=>mode==="burden"?150:mode==="unknown"?undefined:100,
      Jump:power=>{jumps.push(power);return mode!=="refused";}});
    combat.attacker=1;
    c.stats.vitals[1].current=48;
    step(1000);
    step(2500);
    step(4000);
    const route=c.bot.router.route,leg=route[0];
    assert.ok(leg.escapeStep);
    const yaw=Math.atan2(pose.x-leg.x,leg.y-pose.y);
    h.TryGetPlayerPoseLive=()=>({...pose,isOnGround:mode!=="airborne",landblockId:pose.objCellId,
      heading:mode==="turning"?yaw+1:yaw,x:mode==="stale"?pose.x+1:pose.x});
    if (mode==="stamina") c.stats.vitals[3].current=39;
    if (mode==="quiet") combat.attacker=undefined;
    if (mode==="cooldown") memory.cooldown.flightHop=7000;
    if (mode==="busy") h.GetBusyState=()=>true;
    if (mode==="moved") pose.x+=2;
    if (mode==="locked") combat.locked=1;
    if (mode==="closed") s.sweepSphereAgainstObjects=()=>({t:.7});
    step(5200);
    assert.equal(jumps.length,0,mode);
    step(5500);
    step(6250);
    const tried=mode==="sent" || mode==="refused";
    assert.deepEqual(jumps,tried?[.01]:[],mode);
    // Taking a new combat lock independently interrupts the walk.
    if (mode!=="locked") assert.equal(c.bot.router.route,route,mode);
    if (tried) {
      assert.equal(memory.cooldown.flightHop,125500);
      assert.equal(events.find(e=>e.type==="escape-hop").sent,mode==="sent");
    }
    if (mode==="sent") pose.y+=3;
    step(16250);
    const end=events.find(e=>e.type==="retreat-end");
    assert.ok(end,mode);
    assert.equal(end.afterHop,mode==="sent"?3:undefined,mode);
  }
});

import { drySearch, interruptedApproaches } from "../rynth/cybernetic/player_field.js";
import { worldToOutdoorCell } from "../rynth/nav_frame.js";

function leanWalk(mode,start) {
  const rows={},f=paidField(0,12,rows,2,start),{now,memory:m,pose,c,step,tick}=f;
  const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
  const spot=(east,north)=>{
    const p=worldToOutdoorCell(x+east,y+north,1);
    return {...p,objCellId:p.lb};
  };
  m.sites={};
  const end=now+191000;
  for (let j=0;j<4;j++) {
    const p=spot(-590-j*32,0);
    m.sites[tile(p)]={...p,kills:2,xp:4600,level:17,at:now-30000};
  }
  for (let i=0;i<4;i++) {
    const p=spot(250,i*27);
    m.sites[tile(p)]={...p,kills:2,xp:300,level:11,at:now-30000};
  }
  m.metrics.lastXpMs=m.progress=end-3000;
  m.bearing=0;
  const track=[];
  for (let i=0;i<32;i++) {
    const p=spot(0,-372+i*12);
    Object.assign(pose,p);
    tick(now+i*6000);
    track.push({xy:[x,y-372+i*12],z:p.z,at:c.now});
  }
  if (mode==="hunt") rows[90]={level:18,wcid:241,flags:20,distance:18};
  if (mode==="pressure") f.combat.attacker=90;
  if (mode==="hurt") c.stats.vitals[1].current=87;
  if (mode==="drained") c.stats.vitals[3].current=67;
  if (mode==="low") c.pack=()=>({free:10,kitUses:4});
  if (mode==="danger") m.danger[tile(pose)]=end+40000;
  if (mode==="recover") m.lossAt=now;
  if (mode==="cooldown") m.cooldown.dryReturn=end+5000;
  if (mode==="recent") m.recentDeaths=[now];
  if (mode==="kill") c.award({wcid:318,creatureLevel:15,gain:700,pose});
  if (mode==="hop") c.arrived(pose.objCellId);
  if (mode!=="fixture") step(end);
  return {...f,end,spot,track};
}

test("a long unpaid search weighs local scouts using only confirmed combat income",()=>{
  for (const mode of ["dry","hunt","pressure","hurt","drained","low","danger","recover","recent","cooldown","kill","hop"]) {
    const {events,memory:m,c,end,pose,spot}=leanWalk(mode);
    const turn=events.find(e=>e.type==="dry-turn");
    assert.equal(!!turn,mode==="dry",mode);
    if (!turn) continue;
    assert.ok(turn.unpaid>=180000);
    assert.equal(turn.sites,4);
    assert.equal(m.cooldown.dryReturn,end+900000);
    assert.equal(c.goal.kind,"scout");
    assert.ok(c.goal.distance<=55 && c.goal.x<pose.x);
    assert.equal(c.goal.guid,undefined);
    c.award({wcid:44,creatureLevel:16,gain:500,pose:spot(0,0)});
    assert.equal(events.find(e=>e.type==="dry-end").reason,"reward");
  }
});

test("a dry return needs multiple distinct safe paid tiles and continuous recent steps",()=>{
  for (const mode of ["ok","old pass","missing","stale","unknown","danger","hard","dead","inside","passed","few","jump","brief","broke","wrong tile"]) {
    const {c,track,end,spot,memory:m}=leanWalk("fixture");
    c.now=end-200000;
    const dry=drySearch(c,track,p=>p.level);
    const last=spot(0,0);
    m.sites={};
    for (let i=0;i<(mode==="few"?2:4);i++) {
      const p=spot(-360,i*26);
      if (mode==="inside") p.objCellId=(p.objCellId&0xffff0000|0x108+i)>>>0;
      const key=tile(p);
      m.sites[key]={...p,kills:4,xp:mode==="missing"?0:3000,
        level:mode==="unknown"?0:mode==="hard"?42:16,at:mode==="stale"?end-3700000:end-205000};
      if (mode==="wrong tile") m.sites[key].x+=70;
      if (mode==="passed") m.visits[key]=end-50000;
      if (mode==="old pass") {
        m.sites[key].at=end-650000;
        m.visits[key]=end-300000;
      }
      if (mode==="danger") m.danger[key]=end+5000;
    }
    if (mode==="dead") {m.deathSite=spot(-390,23);m.recentDeaths=[end-610000];}
    if (mode==="jump") track[10].xy[0]+=64;
    if (mode==="brief") track.splice(0,26);
    c.now=end;
    if (mode==="broke") dry.end("travel");
    assert.equal(!!dry.direction(last,true),mode==="ok" || mode==="old pass",mode);
  }
});

test("return direction expires on pressure, a poor approach, nearby ground or another activity",()=>{
  for (const reason of ["near","pressure","stalled","interrupted","travel","timeout","death"]) {
    const {c,track,end,spot,events}=leanWalk("fixture");
    c.now=end-205000;
    const dry=drySearch(c,track,p=>p.level);
    c.now=end;
    const p=spot(0,0),site=dry.direction(p,true);
    assert.ok(site);
    c.now+=19000;
    dry.observe(spot(-35,0),false);
    assert.equal(dry.direction(spot(-35,0),true),site);
    if (reason==="timeout") {
      for (let i=2;i<=8;i++) {
        c.now=end+i*19000;
        dry.observe(spot(-35*i,0),false);
      }
    }
    if (reason==="pressure") dry.observe(p,true);
    if (reason==="interrupted") dry.direction(p,false);
    if (reason==="travel") dry.observe({...p,objCellId:0x32120125},false);
    if (reason==="death") dry.end("death");
    if (reason==="near") dry.observe(spot(-570,0),false);
    if (reason==="stalled") {c.now+=31000;dry.observe(p,false);}
    assert.deepEqual(events.filter(e=>e.type==="dry-end").map(e=>e.reason),[reason]);
    assert.equal(dry.direction(p,true),undefined);
    assert.equal(events.filter(e=>e.type==="dry-turn").length,1);
  }
});

test("an unsafe hunt records a lost appraisal separately from a new group",()=>{
  for (const reason of ["unmeasured","group"]) {
    const rows={8:{wcid:480,level:24,flags:20,distance:37}};
    const {c,events,step}=scene(rows);
    step(20000);
    assert.equal(c.goal?.kind,"hunt");
    if (reason==="unmeasured") rows[8].level=0;
    else for (const i of [9,10]) rows[i]={wcid:480,level:24,flags:20,distance:30+i};
    step(21100);
    assert.ok(events.some(e=>e.type==="outcome" && e.kind==="hunt" && e.outcome==="unsafe" &&
      e.reason===reason),reason);
    assert.equal(c.goal,undefined);
  }
});

import { streetStep } from "../rynth/cybernetic/player_path.js";
import { playerPassage } from "../rynth/cybernetic/player_passage.js";

function streetDoorFixture() {
  const f=scene({}),{c,h,memory,events,combat}=f,pose=h.snap.pose;
  const room=0x32120136,door={...pose,kind:"door",guid:60,wcid:263,x:11.5};
  const [wx,wy]=worldXY(door.objCellId,door.x,door.y);
  Object.assign(door,{wx,wy});
  const passage={guid:60,mode:"use"};
  const legs=[11.1,11.9].map(x=>({x,y:10,z:1,lb:room,doorway:true,passage}));
  legs.push({x:15,y:10,z:1,lb:room});
  c.goal={kind:"shop",guid:99,objCellId:room};
  const state={open:false,permission:true,ground:true,made:0,freed:0};
  const hit=(t=.5)=>{state.made++;return {t,normalZ:1,free(){state.freed++;}};};
  const s={terrainHeightAt:()=>1,
    sweepSphereAgainstEntities:(x,y,z,u,v,w,r)=>!state.open && x<=wx && u>=wx &&
      r===.28 ? hit((wx-x)/(u-x)) : undefined,
    sweepSphereAgainstObjects:()=>{},sweepSphereAgainstStatics:()=>{},sweepSphereAgainstBuildingMesh:()=>{},
    sweepSphereAgainstCellMesh:(x,y,z,u,v,w)=>z>w?hit():undefined,
    sweepSphereAgainstCellStatics:()=>{},resolveViewerCell:(x,y,z,u)=>u>=wx+.1?room:pose.objCellId};
  Object.assign(h,{s,TryGetObjectState:()=>0x10000|(state.open?4:0),
    TryGetObjectDescFlags:()=>0x1000, TryGetObjectWcid:()=>door.wcid, CanUseObject:()=>state.permission,
    TryGetPlayerPoseLive:()=>({...pose,isOnGround:state.ground,landblockId:pose.objCellId})});
  const api=playerPassage(c),router=c.bot.router;
  const sense=()=>api.observe([door]);
  let use;
  const handle=ms=>{
    c.now=memory.elapsed=ms;
    return api.handle(null,pose,sense(),()=>{api.reset();router.cancel();},p=>{use=p;});
  };
  const send=()=>{
    handle(1000);
    handle(1750);
    assert.ok(use?.street?.early);
    state.open=true;
    c.now=memory.elapsed=2250;
    api.result(use,true);
    pose.x=11.24;
  };
  router.follow(legs);
  return {...f,c,h,pose,room,door,legs,state,hit,s,api,router,sense,events,combat,handle,send,use:()=>use};
}

test("a usable street door can stop short only after physical contact and two live checks",()=>{
  for (const mode of ["clear","missing","stale","open","lost","ambiguous","wrong","busy","late","unrelated"]) {
    const {c,h,s,pose,legs,door,state,combat,router,handle,use}=streetDoorFixture();
    if (mode==="missing") state.permission=null;
    if (mode==="unrelated") legs[0].passage.guid=44;
    if (mode==="ambiguous") s.sweepSphereAgainstEntities=()=>undefined;
    handle(1000);
    if (["missing","unrelated","ambiguous"].includes(mode)) {
      assert.equal(router.state,"WALK",mode);
      continue;
    }
    assert.equal(router.state,"IDLE",mode);
    handle(1650);
    assert.equal(use(),undefined);
    if (mode==="wrong") door.wcid++;
    if (mode==="lost") pose.y+=1;
    if (mode==="busy") combat.locked=88;
    if (mode==="stale") state.permission=null;
    if (mode==="open") state.open=true;
    handle(mode==="late"?4250:1750);
    assert.equal(!!use(),mode==="clear",mode);
    if (mode==="clear") {
      assert.deepEqual(use().street,{nx:1,ny:0,early:true,rooms:[legs[0].lb]});
      assert.ok(use().range>=1.4);
    }
    assert.equal(state.made,state.freed);
  }
});

test("joining an open threshold needs a supported, unobstructed approach into the intended room",()=>{
  for (const mode of ["clear","offset","prop","body","entity","static","building","ceiling","wrong","gap","unknown",
    "stair","stitch","portal","locked","slope","missing","different","near side","reversal","support","two rooms"]) {
    const f=streetDoorFixture(),{s,pose,state,legs,door,hit,room}=f;
    state.open=true;pose.x=11.2;
    door.mode="open";
    if (mode==="offset") s.sweepSphereAgainstBuildingMesh=(x,y,z,u,v)=>Math.abs(y-v)<.1?hit():undefined;
    if (mode==="prop") s.sweepSphereAgainstCellStatics=()=>hit();
    if (mode==="body") s.sweepSphereAgainstObjects=()=>hit();
    if (mode==="entity") s.sweepSphereAgainstEntities=()=>hit();
    if (mode==="static") s.sweepSphereAgainstStatics=()=>hit();
    if (mode==="building") s.sweepSphereAgainstBuildingMesh=()=>hit();
    if (mode==="ceiling") s.sweepSphereAgainstCellMesh=(x,y,z,u,v,w)=>z>2.2?hit():undefined;
    if (mode==="wrong") s.resolveViewerCell=()=>room+5;
    if (mode==="near side") s.resolveViewerCell=()=>pose.objCellId;
    if (mode==="reversal") s.resolveViewerCell=(x,y,z,u)=>u>door.wx+.7?pose.objCellId:room;
    if (mode==="gap") s.sweepSphereAgainstCellMesh=()=>undefined;
    if (mode==="support") {
      s.sweepSphereAgainstCellMesh=()=>undefined;
      s.sweepSphereAgainstCellStatics=(x,y,z,u,v,w)=>z>w?hit():undefined;
    }
    if (mode==="missing") delete s.sweepSphereAgainstObjects;
    if (mode==="unknown") pose.cellResolved=false;
    if (mode==="different") legs[0].passage.guid=77;
    if (mode==="locked") door.locked=true;
    if (mode==="slope") legs[1].z+=1;
    if (["portal","stitch","stair"].includes(mode)) legs[0][mode]=true;
    if (mode==="two rooms") {
      legs[0].lb=room-1;
      s.resolveViewerCell=(x,y,z,u)=>u>door.wx+.7?room:room-1;
    }
    const plan=streetStep(s,pose,legs,door,{nx:1,ny:0});
    assert.equal(!!plan?.step,["clear","offset","support","two rooms"].includes(mode),mode);
    if (plan?.step) {
      assert.ok(plan.step.enterCell);
      assert.equal(plan.skip,2);
      assert.equal(plan.step.lb,room);
      assert.ok(plan.step.x>12 && plan.step.x<14);
      assert.equal(plan.step.y!==pose.y,mode==="offset");
    }
    if (plan) assert.ok(plan.queries<=108);
    assert.equal(state.made,state.freed,mode);
  }
});

test("opening a street door proves no crossing and allows only one local retry on fresh evidence",()=>{
  for (const mode of ["cross","closed","moved","different","room","lost","pressure","locked","busy","airborne",
    "receipt","interrupted","stale","unresolved","outside","expired"]) {
    const {c,h,pose,room,door,legs,state,send,api,events,combat,sense}=streetDoorFixture();
    send();
    api.measure(pose,false);
    c.now=c.memory.elapsed=7000;
    if (mode==="pressure") combat.attacker=99;
    if (mode==="locked") combat.locked=99;
    if (mode==="moved") door.x+=.7;
    if (mode==="different") door.wcid++;
    if (mode==="room") legs[0].lb++;
    if (mode==="lost") door.guid++;
    if (mode==="closed") state.open=false;
    if (mode==="busy") h.snap.castBusy=true;
    if (mode==="airborne") state.ground=false;
    if (mode==="receipt") c.memory.pending={kind:"equip"};
    if (mode==="stale") h.TryGetPlayerPoseLive=()=>({...pose,x:pose.x-1,landblockId:pose.objCellId,isOnGround:true});
    if (mode==="interrupted") c.goal={...c.goal};
    if (mode==="expired") c.now+=20000;
    const retry=api.retry(pose,legs,sense());
    assert.equal(!!retry,["cross","outside","unresolved"].includes(mode),mode);
    if (retry) {
      assert.equal(retry.length,2);
      assert.equal(retry.at(-1),legs.at(-1));
      assert.ok(retry[0].enterCell);
      assert.equal(api.retry(pose,legs,sense()),undefined);
    }
    assert.ok(!events.some(e=>e.type==="street-entry"));
    const arrival={...pose,x:13.1,objCellId:mode==="outside"?pose.objCellId:room,
      cellResolved:mode!=="unresolved"};
    if (retry) api.measure(arrival,false);
    else api.measure(pose,combat.locked || combat.underAttack());
    c.now+=20000;
    api.measure(pose,false);
    const results=events.filter(e=>e.type==="street-entry");
    assert.equal(results.length,1,mode);
    assert.equal(results[0].reason==="entered",mode==="cross",mode);
    assert.equal(results[0].adjusted,!!retry);
    assert.equal(state.made,state.freed);
  }
});

import { outdoorLanding } from "../rynth/cybernetic/player_visits.js";

test("a remembered outdoor landing resolves to the same visit key as the player's feet",()=>{
  for (const id of [0x32120000,0xa5630000,0xfe160000]) for (let i=1;i<=64;i++) {
    const cell=(id+i)>>>0,p=outdoorLanding(cell);
    const [x,y]=worldXY(cell,p.x,p.y);
    assert.equal(worldToOutdoorCell(x,y).lb,cell);
    assert.equal(tile(p),tile({...p,x:p.x-11.9,y:p.y+11.9}));
  }
  for (const cell of [0,0x12340041,0x32120123,0x3212ffff]) assert.equal(outdoorLanding(cell),undefined);
});

test("after death, recovery defers a short round trip only while the new interior is worth sampling",()=>{
  for (const mode of ["near","short","short end","slow","danger","recent death","recovering","paid","onward",
      "already visited","unsafe landing","different floor","unconfirmed"]) {
    const f=interior(mode==="unconfirmed"?"distant":"normal");
    const {memory:m,rows,c,landing,h,now,events,step,pose}=f;
    const cell=["onward","already visited","unsafe landing"].includes(mode)?0x34120034:0x32120035;
    const key="portal:854:"+landing;
    m.metrics.deaths=2;
    m.recentDeaths=[now-(mode==="recent death"?5000:700000)];
    rows[16]={wcid:854,flags:0x40000,itemType:65536,distance:9};
    m.portals[key]={from:h.TryGetObjectPosition(16),cell,wcid:854,at:now-800000,life:1};
    if (mode==="different floor") pose.objCellId=0x47120123;
    if (mode==="already visited") m.visits[tile(outdoorLanding(cell))]=now-500;
    if (mode==="unsafe landing") m.danger[tile(outdoorLanding(cell))]=now+500000;
    if (mode==="recovering") m.lossAt=now-50000;
    if (mode==="danger") c.voyages.caution();
    if (mode.startsWith("short")) c.pack=()=>({kitUses:0,free:7});
    if (mode==="paid") {
      c.now=now+103000;
      c.award({wcid:992,creatureLevel:21,gain:3400,pose});
    }
    step(now+(mode==="short end"?49000:["paid","slow"].includes(mode)?124000:9000));
    const deferred=["near","short","paid"].includes(mode);
    if (mode==="onward") {
      // Six seconds after arrival the room is still being compared.
      // With a single exit the original route must win at eight.
      assert.equal(c.goal,undefined);
      assert.equal(events.filter(e=>e.type==="transfer-wait").length,1);
      step(now+11000);
    }
    assert.equal(events.some(e=>e.type==="interior-survey"),deferred,mode);
    const returning=!deferred && !["already visited","unsafe landing","different floor"].includes(mode);
    assert.equal(c.goal?.returnPortal===key,returning,mode);
  }
});

test("low supplies allow a limited local preference only after a sustained easy run",()=>{
  for (const mode of ["plain","too soon","unmeasured","hazard","portal","shop","hungry","winded","loss",
    "recent","no baseline","pressure","near","mixed"]) {
    const rows={},f=paidField(0,12,rows),{c,memory:m,pose,now,step,combat}=f;
    c.pack=()=>({free:9,kitUses:0});
    const run=m.discovery.smaller;
    Object.assign(run,{start:now-240000,kills:19,lower:19,total:19*81});
    if (mode==="too soon") run.start=now-150000;
    if (mode==="unmeasured") run.high=0;
    if (mode==="mixed") run.high=23;
    if (mode==="hazard") m.danger[tile(pose)]=now+25000;
    if (mode==="portal") rows[10]={wcid:732,flags:0x40000,itemType:65536,distance:28};
    if (mode==="shop") rows[10]={wcid:733,flags:0x200,itemType:16,distance:40};
    if (mode==="hungry") c.stats.vitals[1].current=95;
    if (mode==="winded") c.stats.vitals[3].current=80;
    if (mode==="loss") m.lossAt=now-39000;
    if (mode==="recent") m.recentDeaths=[now-300000];
    if (mode==="no baseline") m.encounters.baselines={};
    if (mode==="pressure") combat.attacker=45;
    if (mode==="near") rows[10]={wcid:734,level:18,flags:20,itemType:16,distance:12};
    step(now);
    assert.equal(!!c.goal?.limited,mode==="plain",mode);
    assert.equal(m.discovery.outing,undefined);
    if (mode==="plain") {
      assert.ok(c.goal.coverageDrive>0 && c.goal.coverageDrive<=45);
      assert.ok(!c.goal.areaShift && !c.goal.trailShift && !c.goal.challenge);
    }
  }
});

test("a shop can spare two inspections for unfamiliar singles but needs the exact supply appraisal to buy",()=>{
  for (const mode of ["verified","missing","changed","protected","too expensive","stack","equipped","no money",
    "threat","stocked","failed request"]) {
    const worn={guid:15,wcid:377,itemType:mode==="stocked"?128:1,equipMask:mode==="stocked"?0:1,stackSize:1};
    const cash={guid:20,wcid:166,itemType:64,stackSize:100};
    const stock=Array.from({length:5},(_,i)=>({itemGuid:90-i,wcid:900-i,itemType:2048,stackSize:1,value:6-i}));
    const item=stock.at(-1);
    const vendor={vendorGuid:34,alternateCurrencyWcid:166,sellMultiplier:2,items:stock};
    const f=scene({34:{wcid:231,distance:1,flags:516,itemType:16}},[worn,cash]);
    const {h,memory:m,step,ids,events,calls,combat}=f;
    let exposed=false;
    if (mode==="no money") cash.stackSize=0;
    if (mode==="stack") item.stackSize=2;
    if (mode==="equipped") item.packSlot=true;
    if (mode==="too expensive") vendor.sellMultiplier=30;
    if (mode==="failed request") h.RequestId=()=>false;
    h.TryGetVendorState=()=>vendor;
    h.TryGetVendorProfile=()=>null;
    h.TryGetObjectAppraisal=guid=>{
      if (!(guid===15 || guid===86 && exposed)) return;
      const kit=guid===86 || mode==="stocked";
      return {guid,identifySuccess:true,properties:{ints:{Structure:kit?20:0},
        floats:{HealkitMod:kit?1:0},bools:{Retained:mode==="protected"}}};
    };
    h.BuyFromVendor=(g,orders)=>!!calls.push(["buy",orders]);
    step(100000);
    assert.equal(m.pending?.kind,"shop");
    m.pending.opened=true;
    step(100500);
    assert.equal(calls.length,1);
    exposed=mode!=="missing";
    if (mode==="changed") item.wcid++;
    if (mode==="threat") combat.attacker=5;
    step(101500);
    assert.equal(m.pending?.kind==="buy",mode==="verified",mode);
    assert.equal(m.metrics.purchases,0,mode);
    if (mode==="verified") {
      assert.deepEqual(calls[1],["buy",[{itemGuid:86,amount:1}]]);
      continue;
    }
    for (let i=0;i<12;i++) step(102500+1000*i);
    assert.equal(m.metrics.purchases,0);
    assert.ok(ids.filter(id=>id>=86).length<=2);
    const summaries=events.filter(e=>e.type==="shop-survey");
    assert.equal(summaries.length,1,mode);
    const [report]=summaries;
    assert.equal(report.stock,5);
    assert.equal(report.extra,["stocked","failed request"].includes(mode)?0:mode==="threat"?1:2,mode);
    assert.equal(report.requests,report.extra);
    assert.equal(report.orders,0);
    if (mode==="changed" || mode==="missing") assert.equal(report.supplies,0);
  }
});

test("a blocked shop walk uses one measured street step and still requires reaching the merchant",async t=>{
  const f=streetDoorFixture(),{c,h,step,room,pose,router,door,events,calls,state,memory:m}=f;
  c.goal=undefined;
  router.cancel();
  const seller={x:17,y:10,z:1,objCellId:room};
  h.NearbyGuids=()=>[60,99];
  h.TryGetObjectPosition=g=>g===60?{...door}:seller;
  h.TryGetObjectWcid=g=>g===60?door.wcid:131;
  h.TryGetObjectDescFlags=g=>g===60?0x1000:0x204;
  h.TryGetObjectIntProperty=(_,k)=>k===1?16:undefined;
  const prior=globalThis.__hbSceneWasm;
  t.after(()=>{if(prior===undefined) delete globalThis.__hbSceneWasm;else globalThis.__hbSceneWasm=prior;});
  globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[
    {cellId:room,cellOriginX:9616,cellOriginY:3466,cellOriginZ:1,
      takePortalCellIds:()=>[0x3212ffff],
      takePortalDoorways:()=>[0x3212ffff,door.wx,door.wy,2.5,-1,0,0,3,1]}]};
  step(155000);
  await new Promise(resolve=>setImmediate(resolve));
  step(155500);
  assert.equal(c.goal?.kind,"shop");
  const doorLeg=()=>router.route.findIndex(l=>l.doorway && l.passage?.guid===60);
  assert.ok(doorLeg()>=0);
  router.leg=doorLeg();
  step(156000);
  assert.equal(router.state,"IDLE");
  step(157000);
  assert.ok(m.pending?.street.early);
  assert.deepEqual(calls,[["use",60]]);
  state.open=true;
  pose.x=11.24;
  step(157500);
  assert.equal(m.pending,null);
  assert.ok(doorLeg()>=0 && router.state==="WALK");
  router.leg=doorLeg();
  step(162000);
  assert.ok(events.some(e=>e.type==="street-step" && e.found));
  assert.equal(router.route[0].lb,room);
  assert.ok(router.route[0].enterCell);
  assert.equal(router.route.at(-1).x,17);
  assert.equal(c.goal.detours,1);
  Object.assign(pose,{objCellId:room,x:13.2});
  step(162500);
  assert.equal(events.find(e=>e.type==="street-entry")?.reason,"entered");
  assert.deepEqual(calls,[["use",60]]);
  pose.x=16;
  step(163000);
  assert.deepEqual(calls,[["use",60],["use",99]]);
  assert.equal(state.made,state.freed);
});

test("a walk steers wide of a visible peer group even when the centre misses the usual margin",()=>{
  for (const mode of ["peer","estimate","pair","small","unknown","separated","behind","far side",
      "inner room","shelter","interaction","objective","locked","threat","bend"]) {
    const rows={},f=scene(rows),{pose}=f.h.snap;
    Object.assign(pose,{x:80,y:80});
    f.memory.bearing=0;
    f.step(500);
    const g=f.c.goal,angle=g.bearing;
    const at=(d,s)=>({...pose,x:pose.x+d*Math.cos(angle)-s*Math.sin(angle),
      y:pose.y+d*Math.sin(angle)+s*Math.cos(angle)});
    const bodies={};
    const offset=mode==="far side"?29:17;
    for (let i=1;i<=(mode==="pair"?2:3);i++) {
      rows[i]={name:String(i),flags:20,wcid:770+i,level:i!==1 || mode==="small"?8:
        mode==="estimate" || mode==="unknown"?0:25};
      bodies[i]=at(mode==="behind"?-16:mode==="separated" && i===3?55:19+i,offset+i-1);
      if (mode==="inner room") bodies[i].objCellId=0x32120100;
    }
    if (mode==="estimate") f.memory.types[771]={level:25,at:400};
    if (mode==="shelter") g.refuge=true;
    if (mode==="interaction") g.contact=true;
    if (mode==="objective") g.objective=true;
    if (mode==="locked") f.combat.locked=2;
    if (mode==="threat") f.combat.attacker=2;
    if (mode==="bend") {
      Object.assign(g,at(32,-35));
      f.c.bot.router.route[0]={...at(36,0),lb:pose.objCellId};
    }
    f.h.TryGetObjectPosition=id=>bodies[id];
    f.step(1100);
    const blocked=f.events.some(e=>e.type==="outcome" && e.reason==="company");
    const risk=["peer","estimate","bend"].includes(mode);
    assert.equal(blocked,risk,mode);
    if (!risk) continue;
    assert.equal(f.c.goal,undefined);
    f.memory.bearing=angle;
    f.step(1650);
    const next=f.c.goal;
    assert.equal(next.kind,"scout",mode);
    assert.equal(next.crowded,undefined,mode);
    const unit=[Math.cos(next.bearing),Math.sin(next.bearing)];
    for (const p of Object.values(bodies)) {
      const x=p.x-pose.x,y=p.y-pose.y;
      const along=Math.min(next.distance,x*unit[0]+y*unit[1]);
      assert.ok(along<=0 || Math.hypot(x-unit[0]*along,y-unit[1]*along)>=24,mode);
    }
    // Splitting up releases the additional margin on the next survey.
    delete rows[2];
    f.tick(2400);
    assert.equal(f.c.fieldContext().peerGroup,undefined);
  }
});

test("a peer on the edge of a loose group changes optional pursuit only while the group is visible",()=>{
  const foe=(id,distance,level)=>({name:String(id),flags:20,wcid:800+id,level,distance});
  for (const mode of ["edge","measured later","weak","two","far","lock","defend"]) {
    const rows={1:foe(1,mode==="defend"?3:21,mode==="weak"?8:mode==="measured later"?0:26),
      2:foe(2,37,8)};
    if (mode!=="two") rows[3]=foe(3,mode==="far"?58:53,8);
    const f=scene(rows);
    if (mode==="lock") f.combat.locked=1;
    if (mode==="defend") f.combat.attacker=1;
    f.step(500);
    assert.equal(f.combat.allowTarget(1,rows[1].distance),!["edge","measured later"].includes(mode),mode);
    if (mode==="measured later") {
      rows[1].level=26;
      f.tick(1100);
      assert.equal(f.combat.allowTarget(1,21),false);
    }
    if (mode!=="edge" && mode!=="measured later") continue;
    assert.equal(f.c.fieldContext().peerGroup,3);
    delete rows[3];
    f.tick(1700);
    assert.equal(f.combat.allowTarget(1,21),true);
    assert.equal(f.c.fieldContext().peerGroup,undefined);
  }
});

test("a spent but ineffective retreat kit can have one emergency retry without claiming recovery",()=>{
  for (const mode of ["success","again","consumed twice","unchanged","refused","interrupted","quiet",
      "different type","different count","gone","rallied","busy","fresh supply","earlier block","last charge",
      "appraisal only","stale appraisal","death","travel","fresh threat","lost retry","swap retry","stale retry",
      "final use","expired","no stamina","failed retry"]) {
    const kit={guid:93,wcid:94,itemType:0x400000,stackSize:1,equipMask:0};
    const rows={1:{name:"1",flags:20,wcid:433,level:20,distance:4}};
    const f=scene(rows,[kit]),{c,h,combat,memory}=f, hp=c.stats.vitals[1];
    let charges=mode==="last charge"?1:mode==="final use"?2:10,snapshot=charges,busy=false;
    const sent=[];
    h.GetPlayerId=()=>91;
    h.GetBusyState=()=>busy;
    h.TryGetObjectIntProperty=(g,k)=>k===1?(g===93 || g===95?kit.itemType:16):
      k===92?(g===95?5:mode==="appraisal only"?undefined:charges):undefined;
    h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{
      ints:{Structure:guid===95?5:snapshot},floats:{HealkitMod:1}}});
    h.UseItemOnTarget=(id,who)=>{assert.equal(who,91);sent.push(id);return true;};
    hp.current=20;
    combat.attacker=1;
    f.step(500);
    assert.deepEqual(sent,[93],mode);
    f.step(2500);
    if (mode==="earlier block") memory.cooldown["heal:93"]=160000;
    if (mode==="refused") memory.pending.refused=true;
    if (mode==="interrupted") memory.pending.interrupted=true;
    if (mode!=="unchanged" && mode!=="stale appraisal") charges-=mode==="consumed twice"?2:1;
    if (mode==="appraisal only" || mode==="stale appraisal") snapshot--;
    hp.current=18;
    f.step(4900);
    f.step(9700);
    assert.equal(memory.pending,null,mode);
    assert.equal(memory.metrics.recoveries,0,mode);
    assert.ok(memory.cooldown["heal:93"]>=120000,mode);
    assert.deepEqual(sent,[93],mode);
    if (mode==="quiet") combat.attacker=undefined;
    if (mode==="different type") kit.wcid++;
    if (mode==="different count") charges--;
    if (mode==="gone") f.inventory.length=0;
    if (mode==="rallied") hp.current=55;
    if (mode==="busy") busy=true;
    if (mode==="fresh supply") f.inventory.push({...kit,guid:95});
    if (mode==="death") c.died();
    if (mode==="travel") c.arrived(0x32130001);
    if (mode==="fresh threat") combat.attacker=undefined;
    if (mode==="expired") busy=true;
    if (mode==="no stamina") c.stats.vitals[3].current=9;
    f.step(12000);
    assert.deepEqual(sent,mode==="fresh supply"?[93,95]:[93],mode);
    if (mode==="fresh threat") combat.attacker=1;
    if (mode==="expired") {
      for (let ms=13000;ms<=41000;ms+=1000) f.step(ms);
      busy=false;f.step(42000);
      assert.deepEqual(sent,[93]);
      continue;
    }
    f.step(13200);
    const invalid=["lost retry","swap retry","stale retry","failed retry"].includes(mode);
    const eligible=invalid || ["success","again","appraisal only","final use"].includes(mode);
    assert.deepEqual(sent,eligible?[93,93]:mode==="fresh supply"?[93,95]:[93],mode);
    if (!eligible) continue;
    assert.equal(memory.pending.retry,true);
    assert.equal(memory.pending.count,mode==="final use"?1:9);
    assert.equal(f.events.filter(e=>e.type==="unconfirmed" && e.chargeSpent).length,1);
    charges--;
    if (mode==="appraisal only") snapshot--;
    if (mode==="lost retry" || mode==="final use") f.inventory.length=0;
    if (mode==="swap retry") kit.wcid++;
    if (mode==="stale retry") {charges++;snapshot=charges-1;}
    if (mode==="failed retry") memory.pending.refused=true;
    if (mode!=="again") hp.current=76;
    f.step(14100);
    if (invalid) {
      f.step(23200);
      assert.equal(memory.metrics.recoveries,0,mode);
      assert.ok(memory.cooldown["heal:93"]>23200,mode);
    } else if (mode!=="again") {
      assert.equal(memory.metrics.recoveries,1);
      assert.equal(memory.pending,null);
      assert.ok(!(memory.cooldown["heal:93"]>14100));
    } else {
      for (let ms=15000;ms<42000;ms+=1000) f.step(ms);
      assert.deepEqual(sent,[93,93]);
      assert.equal(memory.metrics.recoveries,0);
      assert.ok(memory.cooldown["heal:93"]>42000);
    }
  }
});

test("a stationary indoor body just past a door pivot needs a unique opposing hit on both checks",()=>{
  for (const mode of ["straight","angled","too far","lateral","no collision","glancing","behind normal",
      "corridor wall","unknown","open","ignored","outdoor","other cell","unresolved","other leaf","stairs",
      "portal","moved","missed again","lost permission","identity","busy","second leaf","not solid","rising"]) {
    const {pose,c,room,door,legs,router,h,s,state,api,hit,combat,memory}=streetDoorFixture();
    const a=mode==="angled"?2.09:0,x=Math.cos(a),y=Math.sin(a);
    const past=mode==="too far"?.31:.22, side=mode==="lateral"?.4:.03;
    if (mode!=="outdoor") pose.objCellId=room;
    if (mode==="unresolved") pose.cellResolved=false;
    Object.assign(door,{objCellId:mode==="other cell"?room+3:pose.objCellId,
      x:pose.x-past*x-side*y,y:pose.y-past*y+side*x});
    c.goal={kind:"portal",guid:94,wcid:95,objCellId:room+2,returnPortal:"portal"};
    legs.splice(0,legs.length,
      {x:pose.x+2*x,y:pose.y+2*y,z:pose.z+(mode==="rising"?1:0),lb:room+1,
        stair:mode==="stairs",portal:mode==="portal",...(mode==="other leaf" && {passage:{guid:92}})},
      {x:pose.x+4*x,y:pose.y+4*y,z:pose.z,lb:room+2,portal:true});
    router.follow(legs);
    let collision=mode!=="no collision",attempt;
    if (mode==="not solid") h.TryGetObjectState=()=>0;
    if (mode==="ignored") h.TryGetObjectState=()=>0x10010;
    if (mode==="open") state.open=true;
    if (mode==="unknown") state.permission=undefined;
    s.sweepSphereAgainstEntities=(x0,y0,z,u,v,w,r)=>{
      assert.equal(r,.28);
      if (!collision) return;
      const depth=mode==="corridor wall"?.75:.19, normal=mode==="behind normal"?1:mode==="glancing"?-.1:-1;
      return {...hit(depth/Math.hypot(u-x0,v-y0)),normalX:normal*x,normalY:normal*y,normalZ:0};
    };
    const run=ms=>{
      c.now=memory.elapsed=ms;
      const others=mode==="second leaf"?[{...door,guid:93,y:door.y+.18}]:[];
      return api.handle(null,pose,api.observe([door,...others]),()=>{api.reset();router.cancel();},p=>{attempt=p;});
    };
    run(500);
    assert.equal(router.state,"WALK",mode);
    run(1000);
    assert.equal(attempt,undefined,mode);
    if (mode==="moved") pose.y+=.15;
    if (mode==="missed again") collision=false;
    if (mode==="lost permission") state.permission=false;
    if (mode==="identity") door.wcid++;
    if (mode==="busy") combat.attacker=85;
    run(1600);
    assert.equal(attempt,undefined,mode);
    run(1850);
    assert.equal(!!attempt,["straight","angled"].includes(mode),mode);
    if (attempt) {
      assert.equal(attempt.guid,door.guid);
      assert.equal(attempt.source,"physics");
      assert.equal(attempt.pressed,true);
      assert.equal(attempt.street,undefined);
    }
    assert.equal(state.freed,state.made,mode);
  }
});

test("an actual interior exit walk defers distant ordinary searches with the usual exceptions",()=>{
  for (const mode of ["depart","previous","fresh","task","close","needed","hurt","low stamina",
      "still paying","unknown","entrance","other landing","pending","only seen"]) {
    const loot={enabled:true,state:"SCAN"},f=scene({},[],freshMemory(794),loot);
    const {c,h,memory,events}=f,{pose}=h.snap;
    pose.objCellId=0x55120102;
    f.tick(1000);
    c.pack=()=>({free:18,kitUses:mode==="needed"?5:15});
    const key="portal:66:"+pose.objCellId;
    const p={...pose,kind:"portal",key,guid:50,wcid:66,moving:true};
    memory.portals[key]={from:{...pose},wcid:66,cell:mode==="other landing"?pose.objCellId+1:0x44120002};
    if (mode==="unknown") delete memory.portals[key];
    c.award({pose,wcid:83,creatureLevel:12,gain:660});
    c.now=memory.elapsed=mode==="still paying"?98000:150000;
    c.goal={...p,returnPortal:key};
    if (mode==="depart") c.goal={...p,departure:"dry interior"};
    if (mode==="entrance") c.goal={...p,objCellId:0x44120001};
    if (mode==="pending") c.goal.issued=true;
    if (mode==="only seen") c.goal.moving=false;
    if (mode==="fresh") c.interactions.model.kill(undefined,false);
    if (mode==="task") c.interactions.lootTask=()=>true;
    if (mode==="hurt") c.stats.vitals[1].current=77;
    if (mode==="low stamina") c.stats.vitals[3].current=50;
    const e={},position={...pose,x:pose.x+(mode==="close"?1:9)};
    h.TryGetObjectPosition=()=>position;
    const skip=mode==="depart" || mode==="previous";
    for (let n=0;n<2;n++) assert.equal(loot.allowSearch(77,e,position),!skip,mode);
    assert.equal(events.filter(e=>e.type==="search-deferred" && e.exit).length,skip?1:0,mode);
    assert.equal(c.goal.key,key);
  }
});

test("a blocked exit approach can be reconsidered after actually entering its room",()=>{
  for (const mode of ["arrival","not there","nearby room","denied","identity","moved","vanished",
      "use sent","contact","blocked use","timeout","new warning","hurt","attacked","paid","expired",
      "changed delay","unknown landing","indoor landing","same cell","wrong goal","second miss",
      "near","unresolved","another portal"]) {
    const rows={},f=scene(rows),{memory:m,h,c,combat,events}=f,{pose}=h.snap;
    const here=0x44330111,there=here+1;
    pose.objCellId=here;
    f.tick(500);
    c.award({pose,wcid:52,creatureLevel:8,gain:500});
    c.now=m.elapsed=145000;
    assert.equal(c.voyages.leave(),"dry interior");
    const p={...pose,objCellId:there,x:pose.x+6},key="portal:713:"+there;
    rows[20]={wcid:713,flags:0x40000,itemType:65536};
    h.TryGetObjectPosition=()=>({...p});
    h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:1}}});
    if (mode!=="unknown landing") m.portals[key]={from:{...p},cell:mode==="indoor landing"?here:0x1107000a,wcid:713,at:500};
    const goal={...p,key,guid:20,wcid:713,kind:"portal",moving:true,
      returnPortal:key,start:c.now-21000,distance:35,xp:m.lastXp};
    if (mode==="same cell") pose.objCellId=there;
    if (mode==="wrong goal") delete goal.returnPortal;
    if (mode==="use sent") goal.issued=true;
    if (mode==="contact") goal.contactReported=true;
    c.goal={...goal};
    c.finish(mode==="timeout"?"timeout":"blocked",mode==="blocked use"?"no-contact":undefined);
    const until=m.cooldown[key];
    assert.equal(until,205000,mode);
    f.tick(146000);
    assert.equal(m.cooldown[key],until,mode);
    if (mode==="denied") c.portalBook.deny(key,"quest-required");
    if (mode==="identity") rows[20].wcid++;
    if (mode==="moved") p.x+=4;
    if (mode==="vanished") delete rows[20];
    if (mode==="new warning") m.danger[there]=188000;
    if (mode==="hurt") c.stats.vitals[1].current=57;
    if (mode==="attacked") combat.attacker=57;
    if (mode==="paid") c.award({pose,wcid:52,creatureLevel:8,gain:500});
    if (mode==="changed delay") m.cooldown[key]+=30000;
    if (mode!=="not there") pose.objCellId=mode==="nearby room"?there+1:there;
    if (mode==="near" || mode==="another portal") pose.x=p.x-2;
    if (mode==="unresolved") pose.cellResolved=false;
    if (mode==="another portal") rows[21]={...rows[20],wcid:714};
    c.now=m.elapsed=mode==="expired"?206000:151000;
    f.tick(c.now);
    const retry=mode==="arrival" || mode==="second miss" || mode==="near";
    assert.equal(events.filter(e=>e.type==="exit-room").length,retry?1:0,mode);
    assert.equal(m.cooldown[key],retry || mode==="expired"?undefined:mode==="changed delay"?235000:until,mode);
    assert.deepEqual(f.calls,[],mode);
    if (mode==="second miss") {
      pose.objCellId=here;
      c.goal={...goal};
      c.finish("blocked");
      pose.objCellId=there;
      f.tick(160000);
      assert.equal(m.cooldown[key],211000);
      assert.equal(events.filter(e=>e.type==="exit-room").length,1);
    }
  }
});

test("a cooling exit approach leaves time to explore its room before another failed chest or recall",async t=>{
  const old=globalThis.__hbSceneWasm;
  t.after(()=>{if(old===undefined) delete globalThis.__hbSceneWasm;else globalThis.__hbSceneWasm=old;});
  for (const mode of ["defer","new chest","short","not leaving","different","previous use","missing"]) {
    const {c,h,pose,now,rows,step,memory:m}=interior("distant");
    const a=pose.objCellId,b=a+1,key="portal:711:"+b;
    globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[
      {cellId:a,cellOriginX:pose.x,cellOriginY:pose.y,cellOriginZ:pose.z,takePortalCellIds:()=>[b]},
      {cellId:b,cellOriginX:pose.x+10,cellOriginY:pose.y,cellOriginZ:pose.z,takePortalCellIds:()=>[a]}
    ]};
    c.award({pose,wcid:145,creatureLevel:15,gain:700});
    const portal={...pose,objCellId:b,x:pose.x+12};
    const position=h.TryGetObjectPosition;
    h.TryGetObjectPosition=id=>id===73?portal:position(id);
    if (mode!=="missing") rows[73]={wcid:mode==="different"?713:711,flags:0x40000,itemType:65536};
    rows[82]={name:"Blank Coffer",wcid:724,flags:21,itemType:512,distance:14};
    const when=now+(mode==="not leaving"?65000:150000);
    c.now=m.elapsed=when;
    m.progress=when-5000;
    if (mode==="short") c.pack=()=>({free:20,kitUses:4});
    if (mode!=="new chest") m.places["open:724:"+a]={outcome:"unconfirmed",at:when-121000,
      failures:1,streak:1,success:0,cost:1500};
    m.portals[key]={from:{...portal},wcid:711,cell:0x44550003,at:now-5000};
    c.goal={...portal,key,guid:73,wcid:711,kind:"portal",moving:true,issued:mode==="previous use",
      returnPortal:key,start:when-21000,distance:35,xp:m.lastXp};
    c.finish("blocked");
    let recalled=0;
    h.RecallToLifestone=()=>!!++recalled;
    step(when+500);
    await new Promise(resolve=>setImmediate(resolve));
    step(when+1500);
    assert.equal(recalled,0,mode);
    assert.equal(c.goal?.kind,mode==="defer"?"scout":"open",mode);
    if (mode==="defer") {
      assert.equal(c.goal.objCellId,b);
      assert.equal(m.cooldown[key],when+60000);
      Object.assign(pose,{objCellId:b,x:portal.x-6});
      step(when+4500);
      assert.equal(m.cooldown[key],undefined);
    }
  }
});

test("room A* can correct a departure, chest or shop walk without issuing the final action",async t=>{
  const old=globalThis.__hbSceneWasm;
  t.after(()=>{if(old===undefined) delete globalThis.__hbSceneWasm;else globalThis.__hbSceneWasm=old;});
  for (const mode of ["chest","departure","street","defence","task","issued","contact","approach",
      "shop","shop issued","shop reassigned","shop pending","shop hurt","shop danger"]) {
    const {pose,s,to,count}=collisionRoom("prop");
    const here=pose.objCellId,start=here-1,end=to+1,moves=[];
    const portal=["departure","contact","approach"].includes(mode);
    const street=mode==="street", shop=mode.startsWith("shop");
    const rows=street?{}:{17:shop?{name:"Vendor",flags:0x204,wcid:64}:portal?{wcid:81,flags:0x40000,itemType:65536}:
      {name:"Unused Chest",wcid:55,flags:21,itemType:512}};
    const inventory=shop?[{guid:29,wcid:76,itemType:128,stackSize:1,equipMask:0}]:[];
    const {h,c,step,memory,events,combat,calls}=scene(rows,inventory,undefined,undefined,true);
    const position={...pose,x:shop?33:23,objCellId:end};
    Object.assign(h.snap.pose,{...pose,objCellId:start,x:4});
    Object.assign(h,{TryGetPlayerPose:()=>h.snap.pose,TryGetObjectPosition:()=>position,
      TryGetObjectAppraisal:guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:1}}}),
      MoveToPosition:(...a)=>!!moves.push(a),StopCompletely:()=>moves.push(["stop"]),
      GetPursuitStatus:()=>({now:2})});
    const row=(cellId,x,links)=>({cellId,cellOriginX:9600+x,cellOriginY:3466,cellOriginZ:1,
      takePortalCellIds:()=>links,takePortalDoorways:()=>[]});
    memory.visits[here]=1;
    const finalRoom=row(end,street?40:position.x,street?[to,0x3212ffff]:[to]);
    if (street) {
      memory.visits[to]=memory.visits[end]=1;
      finalRoom.takePortalDoorways=()=>[0x3212ffff,9642,3466,2.5,-1,0,0,3,1];
    }
    globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[
      row(start,street?8:4,[here]),row(here,10,[start,to]),row(to,street?36:shop?30:18,[here,end]),finalRoom]};
    if (portal) c.voyages.leave=()=>"dry interior";
    const now=shop?180000:0;
    step(now);
    await new Promise(resolve=>setImmediate(resolve));
    step(now+500);
    const {router}=c.bot;
    assert.equal(c.goal?.kind,street?"leave":shop?"shop":portal?"portal":"open",mode);
    assert.equal(c.goal.guid,street?undefined:17,mode);
    const last={...router.route.at(-1)};
    if (street || shop) router.leg=1; // second half of the first open crossing
    assert.deepEqual(router.route.slice(router.leg,router.leg+2).map(l=>l.lb),[here,to],mode);
    if (mode==="task") c.goal.objective=true;
    if (mode==="defence") combat.attacker=91;
    if (mode==="issued") c.goal.issued=true;
    if (mode==="contact") c.goal.contactReported=true;
    if (mode==="approach") delete c.goal.departure;
    if (mode==="shop issued") c.goal.issued=true;
    if (mode==="shop reassigned") c.goal.wcid++;
    if (mode==="shop pending") memory.pending={kind:"equip",sent:c.now};
    if (mode==="shop hurt") c.stats.vitals[1].current=80;
    if (mode==="shop danger") combat.attacker=91;
    h.s=s;
    Object.assign(h.snap.pose,pose);
    router.tick();
    const use=mode==="departure" || mode==="chest" || street || mode==="shop";
    assert.equal(events.some(e=>e.type==="room-path" && e.shop),mode==="shop",mode);
    assert.equal(!!router.route[router.leg].localStep,use,mode);
    assert.equal(events.filter(e=>e.type==="room-path" && e.steps>0).length,use?1:0,mode);
    assert.deepEqual(last,router.route.at(-1),mode);
    assert.equal(c.goal.guid,street?undefined:17);
    assert.deepEqual(calls,[]);
    assert.equal(count.freed,count.made);
  }
});

test("an experienced, stocked search can skip a final unanswered use with occasional full retries",t=>{
  let now=100000;
  t.mock.method(Date,"now",()=>now);
  for (const mode of ["silent","probe","few","unproven","slow","replied","busy","refused","rare",
      "details","ownership","recovery","pending","wanted","short","hurt","drained","held","preempted",
      "fallback","previous"]) {
    const pose={objCellId:0x32120001,x:10,y:10,z:1}, visible=[21,22], opened=[];
    let container=0;
    const h={TryGetPlayerPose:()=>pose,TryGetObjectPosition:()=>pose,NearbyGuids:()=>visible,
      TryGetObjectWcid:()=>21,GetPlayerId:()=>1,TryGetObjectName:g=>g===1?"Tester":"Corpse of Amber Quill",
      TryGetObjectStringProperty:()=>"Killed by Tester.",RequestId:()=>{},GetGroundContainerId:()=>container,
      GetContainerContents:()=>[],GetBusyState:()=>0,IsPlayerReady:()=>true,UseObject:g=>!!opened.push(g)};
    const loot=new RynthLootLoop(h,{log:()=>{}});
    const previous=ms=>mode==="previous" && ms>=12000;
    loot.stopSearchOpen=previous;
    const {c,memory,events}=scene({},[],freshMemory(963),loot);
    c.pack=()=>({free:14,kitUses:mode==="short"?10:18});
    const counts={taken:false,walkMs:500,contentsMs:0,appraiseMs:0,confirmMs:0,appraisalTimeouts:0,pickupTimeouts:0};
    for (let i=0;i<(mode==="few"?47:48);i++)
      loot.onSearchTiming({...counts,outcome:"complete",openMs:mode==="slow"?12000:300,uses:1,openTimeouts:0});
    const failed=mode==="probe"?7:mode==="unproven" || mode==="previous"?3:4;
    for (let i=0;i<failed;i++)
      loot.onSearchTiming({...counts,outcome:"openFailed",openMs:18300,uses:3,openTimeouts:3});
    now+=61000;
    c.now=now;
    const tick=(n=1)=>{for(let i=0;i<n;i++){now+=100;c.now+=100;loot.tick();}};
    tick(62);
    assert.deepEqual(opened,[21,21],mode);
    assert.equal(loot.state,"OPEN");
    if (mode==="busy") loot._lastBusyAt=now;
    if (mode==="refused") loot._openFailedAt=now;
    if (mode==="rare") loot._book.get(21).rareHint=true;
    if (mode==="details") loot._book.get(21).desc={rare:true};
    if (mode==="ownership") loot._book.get(21).kind="other";
    if (mode==="recovery") loot._ownCorpse=true;
    if (mode==="pending") loot.pendingItem=34;
    if (mode==="wanted") c.interactions.lootTask=()=>true;
    if (mode==="hurt") c.stats.vitals[1].current=60;
    if (mode==="drained") c.stats.vitals[3].current=47;
    if (mode==="held") c.suspended=true;
    if (mode==="preempted") {now+=40000; c.now+=40000;}
    if (mode==="fallback") loot.stopSearchOpen=null;
    tick(60);
    assert.equal(loot.state,"OPEN",mode);
    if (mode==="replied") container=21;
    tick();
    if (mode==="preempted") {
      assert.equal(loot.state,"OPEN");
      tick();
    }
    const early=["silent","previous","preempted"].includes(mode);
    assert.equal(events.some(e=>e.type==="search-retry-skipped"),early && mode!=="previous",mode);
    assert.equal(loot.state,early?"SCAN":mode==="replied"?"LOOT":"OPEN",mode);
    const row=memory.encounters.searchTimes.openFailed;
    assert.equal(row.visits,failed+Number(early),mode);
    if (early) {
      assert.equal(row.uses,failed*3+2);
      assert.equal(row.openTimeouts,row.uses);
      assert.equal(row.openMs,failed*18300+12200);
      tick();
      assert.deepEqual(opened,[21,21]);
      assert.equal(events.filter(e=>e.type==="search-backoff").length,1);
      visible.push(26);
      tick();
      assert.deepEqual(opened,[21,21,26]);
    } else assert.equal(opened.length,mode==="replied"?2:3,mode);
    assert.equal(memory.discovery.searches,undefined);
    c.detach();
    assert.equal(loot.stopSearchOpen,previous);
  }
});

function earlierDefence(f,mode,id) {
  const {policy,skills,c}=f;
  if (skills[id]) Object.assign(skills[id],{base:18,current:23});
  // Simulate a prior group of uniquely identified outcomes. The short
  // pressure counter in each case below is deliberately independent.
  for (let i=0;i<12;i++) {
    c.now+=10;
    policy.attack({dir:"in",mode,outcome:i===0?(mode==="magic"?"resist":"evade"):"hit",damage:i?20:0},
      {wcid:31,level:16},100);
  }
}

test("fresh damage can invite limited XP practice for a defence identified on the live panel",()=>{
  for (const [mode,description] of [["magic","Helps you resist spells."],
      ["missile","Evade incoming missiles."],["melee","Avoid melee attacks."]]) {
    const f=student(),{c,skills,panel,policy,stats,events,memory}=f;
    panel.splice(panel.findIndex(s=>s.id===904),1);
    const id=701+description.length;
    panel.push({id,cost:5,description});
    skills[id]={training:2,ranks:9,nextCost:250};
    earlierDefence(f,mode,id);
    stats.unspentXp=249;
    const db=memory.encounters;
    const hit=(outcome,damage)=>countResult(db,{dir:"in",mode,outcome,damage},45,100,c.now+=30);
    hit(mode==="magic"?"resist":"evade",0);
    hit("hit",20);hit("hit",20);
    assert.equal(policy.needs(),undefined);
    hit("hit",20);
    const need=policy.needs(), key="skills:"+id;
    assert.equal(need[key],1.75);
    assert.deepEqual(events,[["defence-practice",{id,mode,hits:3,attempts:4,loss:600,ranks:5,
      budget:1500,price:250}]]);
    assert.equal(advance(stats,undefined,()=>false,need),undefined);
    stats.unspentXp=500;
    assert.equal(advance(stats,undefined,()=>true,need),undefined);
    assert.equal(advance(stats,undefined,()=>false,need).id,id);
    assert.equal(db.exposure[mode],undefined);
    assert.equal(db.streams["in."+mode].damage,60);
    const saved=structuredClone(memory);
    c.memory=saved;
    const next=f.attach();
    assert.deepEqual(next.needs(),need);
    skills[id].ranks+=4;
    assert.equal(next.needs(),undefined);
    assert.equal(events.length,1);
    for (let n=0;n<3;n++)
      countResult(saved.encounters,{dir:"in",mode,outcome:"hit",damage:25},90,100,c.now+=1000);
    assert.equal(next.needs()[key],2);
    assert.equal(events.length,2);
    assert.deepEqual(f.calls,[]);
    c.now+=1800000;
    assert.equal(next.needs(),undefined);
  }
});

test("old, unclear or light damage cannot select a defence by itself",()=>{
  for (const reason of ["stale","expired","backwards","unknown","physical","out","untrained","missing",
      "unpriced","uncertain","two modes","two skills","duplicate","denied","small","rare","no avoidance",
      "interrupted","wrong","no max","cast","no reading"]) {
    const f=student(),{c,skills,panel,policy,events,memory}=f;
    const db=memory.encounters;
    const entry={id:772,description:"Resist harmful magic.",cost:4};
    const row=skills[772]={training:3,ranks:1,nextCost:8};
    panel.push(entry);
    if (reason==="unknown") entry.description="A mysterious effect.";
    if (reason==="untrained") row.training=1;
    if (reason==="missing") delete skills[772];
    if (reason==="unpriced") row.nextCost=0;
    if (reason==="uncertain") entry.disputed=true;
    if (reason==="two modes") entry.description="Avoid melee and magic.";
    if (reason==="two skills") {panel.push({...entry,id:773});skills[773]={...row};}
    if (reason==="duplicate") panel.push({...entry});
    if (reason==="denied") f.host.TryGetTrainingOptions=()=>null;
    if (reason==="cast") entry.description="Cast magic to resist injury and restore health.";
    earlierDefence(f,"magic",772);
    const record=(outcome,damage,mode="magic")=>countResult(db,{dir:"in",mode,outcome,damage},20,100,c.now);
    if (reason!=="no avoidance") record("resist",0,reason==="wrong"?"melee":"magic");
    if (reason==="rare") for (let n=0;n<20;n++) record("resist",0);
    for(let n=0;n<3;n++) {
      c.now+=100;
      if (reason==="interrupted" && n===1) c.now+=1800000;
      countResult(db,{dir:reason==="out"?"out":"in",mode:reason==="physical"?"physical":"magic",
        outcome:"hit",damage:reason==="small"?9:20},10,reason==="no max"?undefined:100,
        reason==="no reading"?undefined:c.now);
    }
    if (reason==="stale") c.now+=600000;
    if (reason==="expired") {c.now+=1800000;record("hit",20);}
    if (reason==="backwards") c.now-=2000;
    assert.equal(policy.needs(),undefined,reason);
    assert.deepEqual(events,[],reason);
  }
});

test("delivery practice is bounded and a live skill change closes the allowance",()=>{
  const f=student(),{skills,c,memory,policy,panel}=f;
  const db=memory.encounters;
  const row=skills[904]={training:2,ranks:1,nextCost:310};
  let reads=0;
  f.host.TryGetTrainingOptions=()=>{reads++;return panel;};
  const record=(outcome,damage)=>countResult(db,{dir:"in",mode:"missile",outcome,damage},70,100,c.now+=10);
  for (let i=0;i<3200;i++) {record("evade",0);policy.needs();}
  assert.equal(reads,0);
  assert.equal(db.exposure.missile.attempts,32);
  assert.equal(db.streams["in.missile"].evade,3200);
  earlierDefence(f,"missile",904);
  record("hit",18);record("hit",18);record("hit",18);
  assert.ok(policy.needs()["skills:904"]>1);
  for (let i=0;i<100;i++) assert.ok(policy.needs()["skills:904"]>1);
  assert.equal(reads,1);
  row.training=1;
  assert.equal(policy.needs(),undefined);
  row.training=2;
  c.now+=60000;
  panel.find(s=>s.id===904).description="Quiet step.";
  assert.equal(policy.needs(),undefined);
  assert.equal(reads,2);
  assert.deepEqual(f.calls,[]);
});

test("a quiet jump requires a short safe outdoor detour with clearance along both bearings",()=>{
  for (const mode of ["flat","slope","drop","turning","ceiling","facing","path","missing","short",
      "far","door","portal","retreat","indoor","near","uncertain"]) {
    const {s,pose,hit,hits}=flightFixture();
    pose.heading=-Math.PI/2+.1;
    const live=[],leg={lb:0x33120004,x:4,y:90,z:5};
    if (mode==="slope") s.terrainHeightAt=x=>5+(x-0x32*192-190)*.18;
    if (mode==="drop") s.terrainHeightAt=x=>Math.abs(x-0x32*192-191.5)<.1?4:5;
    if (mode==="turning") pose.heading+=.3;
    if (mode==="ceiling") s.sweepSphereAgainstBuildingMesh=(x,y,z)=>z>6.7?hit():undefined;
    if (mode==="facing") s.sweepSphereAgainstStatics=(x,y,z,a,b)=>b>y?hit():undefined;
    if (mode==="path") s.sweepSphereAgainstObjects=(x,y,z,a,b)=>b===y?hit():undefined;
    if (mode==="missing") delete s.sweepSphereAgainstEntities;
    if (mode==="short") leg.x=1;
    if (mode==="far") leg.x=11;
    if (mode==="door") live.push({...pose,x:189,kind:"door"});
    if (mode==="portal") leg.portal=true;
    if (mode==="retreat") leg.escapeStep=true;
    if (mode==="indoor") leg.lb=0x33120101;
    if (mode==="near") live.push({...pose,x:169,distance:21,kind:"creature"});
    if (mode==="uncertain") live.push({kind:"creature"});
    assert.equal(clearHop(s,pose,leg,live,true),mode==="flat",mode);
    assert.equal(hits.made,hits.freed);
  }
});

test("two failed outdoor turns permit one quiet hop without extending a scout",()=>{
  for (const mode of ["sent","refused","brief movement","preempted","cooldown","travelling","hazard",
      "objective","repairs","locked","necessary","stamina","health","weight","airborne","unknown","ceiling","lost pose"]) {
    const f=scene({}),{c,h,memory,combat,events,step}=f,{pose}=h.snap;
    const {s}=flightFixture(),jumps=[];
    Object.assign(pose,{x:89,y:89});
    s.terrainHeightAt=()=>pose.z;
    s.canJumpNow=()=>true;
    Object.assign(h,{s,TryGetBurden:()=>mode==="weight"?170:90,
      Jump:power=>{jumps.push(power);return mode!=="refused";}});
    for (let ms=500;ms<=9500;ms+=500) {
      if (mode==="brief movement" && ms===6500) pose.x+=.5;
      if (mode==="brief movement" && ms===7000) pose.x-=.5;
      if (mode==="preempted" && ms>5500 && ms<7500) continue;
      step(ms);
    }
    const g=c.goal,{router}=c.bot,route=router.route,leg=route[0];
    assert.equal(g.detours,2,mode);
    assert.equal(jumps.length,0);
    const yaw=Math.atan2(pose.x-leg.x,leg.y-pose.y);
    h.TryGetPlayerPoseLive=()=>({...pose,isOnGround:mode!=="airborne",landblockId:pose.objCellId,
      heading:yaw,z:mode==="lost pose"?pose.z+.27:pose.z});
    if (mode==="cooldown") memory.cooldown.walkHop=13000;
    if (mode==="travelling") g.outing="out";
    if (mode==="hazard") g.hazard=true;
    if (mode==="objective") g.objective=true;
    if (mode==="repairs") memory.lossAt=8000;
    if (mode==="locked") combat.locked=2;
    if (mode==="necessary") c.interactions.lootTask=()=>true;
    if (mode==="stamina") c.stats.vitals[3].current=62;
    if (mode==="health") c.stats.vitals[1].current=85;
    if (mode==="unknown") delete s.sweepSphereAgainstStatics;
    if (mode==="ceiling") s.sweepSphereAgainstBuildingMesh=()=>({t:.7});
    step(10000);step(10500);
    assert.equal(jumps.length,0,mode);
    step(11000);step(11500);
    const tried=mode==="sent" || mode==="refused";
    assert.deepEqual(jumps,tried?[.01]:[],mode);
    if (tried) {
      assert.equal(events.filter(e=>e.type==="walk-hop").length,1);
      assert.equal(events.find(e=>e.type==="walk-hop").sent,mode==="sent");
      assert.equal(memory.cooldown.walkHop,131000);
      assert.equal(memory.cooldown.flightHop,undefined);
      assert.equal(router.route,route);
      assert.equal(g.start,500);
      step(14000);
      const result=events.find(e=>e.type==="outcome");
      assert.equal(result.outcome,"blocked");
      assert.equal(result.afterHop,mode==="sent"?0:undefined);
    }
  }
});

test("a second outdoor approach avoids both measured failures and checks the first edge against live bodies",()=>{
  for (const mode of ["free","actor","body","thrown","overlap","unknown","same","inside"]) {
    const {s,pose,leg,hit,hits}=flightFixture();
    const failedStep={lb:pose.objCellId,x:pose.x,y:pose.y+6,z:pose.z};
    let checks=0,previews=0;
    const preview=()=>{previews++;return {blocked:false};};
    const bodies=(x,y,z,u,v,r,skip,me)=>{
      checks++;
      if (mode==="thrown") throw new Error("unloaded");
      if (mode==="overlap") {
        const leaving=Math.abs(x-(0x32*192+190))<.01 && Math.abs(y-(0x12*192+90))<.01;
        return leaving?hit(0,(u-x)/6,(v-y)/6):hit(1);
      }
      if (mode==="body" || mode==="actor" && z>6) return hit(.25);
    };
    if (mode==="actor") s.sweepSphereAgainstEntities=bodies;
    else s.sweepSphereAgainstObjects=bodies;
    if (mode==="unknown") delete s.sweepSphereAgainstStatics;
    if (mode==="same") failedStep.y=pose.y;
    if (mode==="inside") failedStep.lb=0x32120101;
    const result=approach(s,pose,leg,{preview,stalled:true,failedStep});
    if (mode==="free" || mode==="overlap") {
      assert.ok(result?.length,mode);
      const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
      const [a,b]=worldXY(result[0].lb,result[0].x,result[0].y);
      assert.ok(a<=x && b<=y,mode);
      assert.ok(checks>0);
      assert.ok(previews<=216);
    } else assert.equal(result,null,mode);
    assert.ok(checks<=32);
    assert.equal(hits.freed,hits.made);
  }
});

test("a stationary replan retires only the exact failed detour and preserves the original route",()=>{
  for (const mode of ["retry","occupied","changed","advanced","stale","interrupted"]) {
    const f=scene({}),{c,h,events,step}=f,{pose}=h.snap;
    const {s,hit,hits}=flightFixture();
    Object.assign(pose,{x:89,y:89});
    s.terrainHeightAt=()=>pose.z;
    h.s=s;
    step(500);
    const {router}=c.bot, before=router.route.slice();
    for (let ms=1000;ms<=5000;ms+=500) step(ms);
    const first=router.route[0], prefix=router.route.length-before.length;
    assert.ok(prefix>0);
    if (mode==="changed") router.route[0]={...first};
    if (mode==="advanced") pose.x+=.6;
    if (mode==="occupied") s.sweepSphereAgainstEntities=()=>hit(.3);
    for (let ms=5500;ms<=9500;ms+=500) {
      if (mode==="stale" && ms<7000) continue;
      if (mode==="interrupted") c.goal.objective=ms===6000;
      step(ms);
    }
    const log=events.find(e=>e.type==="field-replan");
    if (mode==="retry") {
      assert.equal(log?.retired,prefix);
      assert.ok(log.steps>0);
      assert.equal(router.route.length,log.steps+before.length);
      assert.equal(router.route.includes(first),false);
      assert.ok(before.every((p,i)=>p===router.route[i+log.steps]));
    } else if (mode==="occupied") {
      assert.equal(log?.steps,0);
      assert.equal(events.find(e=>e.type==="outcome")?.reason,"no alternate step");
      assert.ok(hits.made>0);
    } else assert.equal(log,undefined,mode);
    assert.equal(hits.freed,hits.made);
  }
});

test("a naturally opened shop can supply one appraised unfamiliar lesson for ordinary coins",()=>{
  for (const mode of ["learn","missing","swapped","different","price","expensive","currency","room","main","kit",
      "quest","role","reserved","failed","duplicate","known","owned","appraisal","threat","cooldown","refused","timeout"]) {
    const held={guid:15,wcid:377,itemType:128,equipMask:0,stackSize:1};
    held.flags=0x10000;
    const money={guid:20,wcid:166,itemType:64,stackSize:160,value:mode==="expensive"?159:160};
    const stock={itemGuid:90,wcid:900,itemType:0x2000,stackSize:1,value:4};
    const vendor={vendorGuid:34,alternateCurrencyWcid:mode==="currency"?166:0,sellMultiplier:2,items:[stock]};
    const f=scene({34:{wcid:231,distance:1,flags:516,itemType:16}},[held,money]);
    const {h,c,memory:m,step,ids,events,calls,combat}=f;
    let known=[],appraised=false,usable=false;
    if (mode==="owned") f.inventory.push({...stock,guid:60});
    if (mode==="duplicate") vendor.items.push({...stock,wcid:404});
    if (mode==="failed") h.RequestId=()=>false;
    if (mode==="cooldown") m.cooldown.marketLesson=600000;
    if (mode==="reserved") c.interactions.lootTask=()=>true;
    h.GetPlayerId=()=>39;
    h.TryGetPackRoom=()=>({freeItemSlots:mode==="room"?8:12,main:{free:mode==="main"?1:4}});
    h.TryGetVendorState=()=>vendor;
    h.TryGetVendorProfile=()=>null;
    h.TryGetKnownSpells=()=>known;
    h.CanUseObject=guid=>usable && guid===96;
    h.TryGetObjectAppraisal=guid=>{
      if (guid===15) return {guid,identifySuccess:true,properties:{ints:{Structure:mode==="kit"?11:17},floats:{HealkitMod:1}}};
      if (guid===60) return {guid,identifySuccess:true,properties:{}};
      if ((guid!==90 || !appraised) && guid!==96) return;
      return {guid:mode==="appraisal"?91:guid,identifySuccess:true,properties:{dids:{Spell:522},
        strings:{Quest:mode==="quest"?"reserved":undefined},
        ints:{Structure:4},floats:{HealkitMod:mode==="role"?1:0}}};
    };
    h.BuyFromVendor=(g,rows,currency)=>{calls.push(["buy",g,rows,currency]);return mode!=="refused";};
    step(100000);
    assert.equal(m.pending?.kind,"shop",mode);
    m.pending.opened=true;
    step(100500);
    assert.equal(calls.length,1,mode);
    appraised=mode!=="missing";
    if (mode==="known") known=[522];
    if (mode==="swapped") stock.wcid=901;
    if (mode==="different") h.TryGetObjectWcid=guid=>guid===90?818:undefined;
    if (mode==="price") vendor.sellMultiplier=1;
    if (mode==="threat") combat.attacker=5;
    step(101500);
    const purchase=["learn","refused","timeout"].includes(mode);
    assert.equal(calls.some(r=>r[0]==="buy"),purchase,mode+" requests="+ids.join(","));
    assert.equal(m.metrics.purchases,0);
    if (!purchase) continue;
    assert.deepEqual(calls[1],["buy",34,[{itemGuid:90,amount:1}],0]);
    assert.equal(m.cooldown.marketLesson,3701500);
    if (mode==="learn") {
      f.inventory.push({...stock,guid:96,equipMask:0});
      step(102500);
      assert.equal(m.metrics.purchases,0);
      money.value-=8;
      step(103000);
      assert.equal(m.metrics.purchases,1);
      assert.equal(m.pending,null);
      assert.equal(events.some(e=>e.type==="confirmed" && e.kind==="study"),false);
    }
    step(113000);
    assert.equal(calls.filter(r=>r[0]==="buy").length,1);
    assert.equal(calls.some(r=>r[0]==="use" && r[1]===96),false);
    if (mode!=="learn") {assert.equal(m.metrics.purchases,0);continue;}
    assert.equal(events.find(e=>e.type==="shop-survey").lessonRequests,1);
    usable=true;
    step(132000);
    assert.equal(m.pending?.kind,"study");
    assert.equal(calls.at(-1)[1],96);
    step(132500);
    assert.equal(m.pending?.kind,"study");
    known=[522];step(133000);
    assert.ok(events.some(e=>e.type==="confirmed" && e.kind==="study" && e.id===522));
  }
});

test("lesson quotes are limited to two inexpensive inspections after supply checks",()=>{
  for (const mode of ["no replies","declined","known","food","late"]) {
    const kit={guid:15,wcid:377,itemType:128,flags:0x10000,equipMask:0,stackSize:1};
    const money={guid:20,wcid:166,itemType:64,stackSize:400,value:400};
    const stock=Array.from({length:8},(_,i)=>({itemGuid:90+i,wcid:900+i,itemType:0x2000,stackSize:1,value:9-i}));
    const vendor={vendorGuid:34,alternateCurrencyWcid:0,sellMultiplier:2,items:stock};
    if (mode==="food") stock.push({itemGuid:200,itemType:32,wcid:781,stackSize:1,value:3});
    const f=scene({34:{wcid:231,distance:1,flags:516,itemType:16}},[kit,money]);
    const {h,memory,step,calls,events}=f;
    const asked=[];
    h.RequestId=id=>{asked.push(id);return mode!=="declined";};
    h.GetPlayerId=()=>39;
    h.TryGetPackRoom=()=>({freeItemSlots:12,main:{free:4}});
    h.TryGetVendorState=()=>vendor;
    h.TryGetVendorProfile=()=>null;
    h.TryGetKnownSpells=()=>[235];
    h.CanUseObject=()=>true;
    h.TryGetObjectAppraisal=guid=>{
      if (guid===15) return {guid,identifySuccess:true,properties:{ints:{Structure:17},floats:{HealkitMod:1}}};
      if (guid===200 && asked.includes(guid)) return {guid,identifySuccess:true,properties:{ints:{BoosterEnum:2,BoostValue:14}}};
      if (mode==="known" || mode==="declined" || mode==="late" && asked.length===2)
        return {guid,identifySuccess:true,properties:{dids:{Spell:mode==="known"?235:256}}};
    };
    h.BuyFromVendor=(g,r)=>!!calls.push(["buy",r[0].itemGuid]);
    step(100000);
    memory.pending.opened=true;
    for (let ms=100500;ms<=113500;ms+=1000) step(ms);
    if (mode==="food") {
      assert.deepEqual(asked,[200]);
      assert.deepEqual(calls[1],["buy",200]);
    } else {
      assert.deepEqual(asked,[97,96],mode);
      assert.equal(calls.length,mode==="late"?2:1,mode);
      if (mode==="late") assert.deepEqual(calls[1],["buy",97]);
    }
    const summary=events.find(e=>e.type==="shop-survey");
    assert.equal(summary.written,8);
    assert.equal(summary.lessonRequests || 0,["declined","food"].includes(mode)?0:2,mode);
  }
});

import { crossesOpening, portalDisk } from "../rynth/cybernetic/outdoor.js";

test("voluntary pulls check the live portal corridor before walking and before a client chase",()=>{
  for (const mode of ["line","offset","floor","inside","behind","other side","defend","locked"]) {
    const d=mode==="defend"?3:21;
    const rows={1:{name:"1",flags:20,wcid:881,level:15,distance:d},
      2:{wcid:875,itemType:65536,flags:0x40000,distance:10}};
    const f=scene(rows),p=f.h.snap.pose;
    const gate={...p,x:p.x+(mode==="behind"?-1:mode==="other side"?33:d/2),
      y:p.y+(mode==="offset"?4:1.8),z:p.z+(mode==="floor"?9:0)};
    if (mode==="inside") gate.objCellId=0x32120105;
    if (mode==="defend") f.combat.attacker=1;
    if (mode==="locked") f.combat.locked=1;
    f.h.TryGetObjectPosition=g=>g===1?{...p,x:p.x+d}:gate;
    f.step(500);
    assert.equal(f.combat.allowTarget(1,d),mode!=="line",mode);
    if (mode!=="line") continue;
    assert.notEqual(f.c.goal?.kind,"hunt");
    delete rows[2];
    f.tick(1100);
    assert.equal(f.combat.allowTarget(1,d),true);
  }
});

test("outdoor A* checks all edges against visible portals, including the next landblock",()=>{
  const {s,pose,leg}=flightFixture();
  const gate=x=>portalDisk({objCellId:leg.lb,x,y:leg.y,z:leg.z});
  const portals=[gate(6)],preview=()=>({blocked:false});
  assert.equal(crossesOpening(pose,leg,portals),true);
  const path=approach(s,pose,leg,{preview,portals});
  assert.ok(path?.length);
  let a=pose;
  for (const b of [...path,leg]) {
    assert.equal(crossesOpening(a,b,portals),false);
    a=b;
  }
  assert.deepEqual(approach(s,pose,leg,{preview}),[]);
  assert.equal(approach(s,pose,leg,{preview,portals:[gate(leg.x)]}),null);
  assert.equal(crossesOpening({...leg,x:7},leg,portals),false);
  assert.equal(crossesOpening({...leg,x:7},pose,portals),true);
  assert.equal(crossesOpening(pose,{...leg,lb:0x33120110},portals),false);
});

test("a portal streamed into a free walk cancels only the affected leg",()=>{
  for (const mode of ["crossing","out of reach","shelter","attacked","other room","behind"]) {
    const rows={},f=scene(rows),pose=f.h.snap.pose;
    Object.assign(pose,{x:80,y:80});
    f.memory.bearing=0;
    f.step(500);
    const g=f.c.goal,angle=g.bearing,d=mode==="behind"?-1:13;
    rows[3]={wcid:877,itemType:65536,flags:0x40000};
    if (mode==="shelter") g.refuge=true;
    if (mode==="attacked") f.combat.attacker=1;
    const p={...pose,x:pose.x+d*Math.cos(angle),y:pose.y+d*Math.sin(angle)};
    if (mode==="out of reach") {p.x-=6*Math.sin(angle);p.y+=6*Math.cos(angle);}
    if (mode==="other room") p.objCellId=0x32120100;
    f.h.TryGetObjectPosition=()=>p;
    f.step(1100);
    assert.equal(f.events.some(e=>e.type==="outcome" && e.reason==="portal path"),mode==="crossing",mode);
    assert.deepEqual(f.calls,[]);
  }
});

test("a free walk routes around a visible portal or stops if it cannot verify a way around",()=>{
  for (const mode of ["visible","missing geometry","goal occupied"]) {
    const rows={},f=scene(rows),{c,h,events}=f,{pose}=h.snap,{router}=c.bot;
    Object.assign(pose,{x:80,y:80});
    const {s}=flightFixture();
    s.terrainHeightAt=()=>pose.z;
    if (mode!=="missing geometry") h.s=s;
    f.step(500);
    const g=c.goal;
    const p={...pose,x:(pose.x+g.x)/2,y:(pose.y+g.y)/2};
    if (mode==="goal occupied") Object.assign(p,{x:g.x,y:g.y});
    rows[52]={flags:0x40000,itemType:65536,wcid:879};
    h.TryGetObjectPosition=()=>p;
    router.cancel();
    g.moving=false;
    f.step(1100);
    if (mode==="visible") {
      const bypass=events.find(e=>e.type==="portal-detour");
      assert.ok(bypass?.steps>0);
      assert.equal(router.route.length,bypass.steps+1);
      assert.equal(router.route.at(-1).x,g.x);
      assert.equal(router.route.at(-1).y,g.y);
      assert.ok(router.route.every((leg,i)=>!crossesOpening(i?router.route[i-1]:pose,leg,[portalDisk(p)])));
    } else {
      assert.equal(router.state,"IDLE");
      assert.ok(events.some(e=>e.type==="outcome" && e.reason==="portal path"));
    }
    assert.deepEqual(f.calls,[]);
  }
});

import { smallShare } from "../rynth/cybernetic/player_field.js";

function longLevel(f) {
  const {memory:m,now}=f, db=m.encounters;
  db.levelPace={start:{at:now-3600000,level:m.level,paid:10,linkedXp:900},recent:[]};
  db.paid=260;
  db.xp=900+250*81;
  return db;
}

test("a small reward is relative to credited combat XP and time on this or the last full level",()=>{
  const f=progressPair(), db=longLevel(f), {memory:m,now}=f;
  const cheap=(price=81)=>smallShare(db,m.level,now,price);
  assert.equal(cheap(),true);
  assert.equal(cheap(162),false);
  assert.equal(cheap(0),false);
  db.paid=30;
  assert.equal(cheap(),false);
  db.paid=260;
  db.levelPace.start.at=now-30000;
  assert.equal(cheap(),false);
  db.levelPace.recent=[{from:m.level-1,to:m.level,ms:4500000,paid:250,linkedXp:250*81}];
  assert.equal(cheap(),true);
  assert.equal(cheap(150),false);
  db.levelPace.recent[0].from--;
  assert.equal(cheap(),false);
  delete db.levelPace;
  assert.equal(cheap(),false);
});

test("known low returns stop voluntary pulls at either range without a recent winning streak",()=>{
  for (const mode of ["ready","unknown","close","peer","paid","few","recent danger","low","hurt",
      "tired","variable","weak evidence","expired","no clock","new level","trip","attacked","locked"]) {
    const rows={1:{name:"1",flags:20,wcid:318,distance:39,level:10}};
    const f=progressPair(0,rows),{memory:m,c,combat,now,step,events}=f;
    const db=longLevel(f);
    if (mode==="unknown") rows[1].wcid=319;
    if (mode==="close") rows[1].distance=18;
    if (mode==="peer") rows[1].level=22;
    if (mode==="paid") m.discovery.yields[318].mean=141;
    if (mode==="few") m.discovery.yields[318].n=2;
    if (mode==="recent danger") m.recentDeaths=[now-30000];
    if (mode==="low") c.pack=()=>({free:14,kitUses:4});
    if (mode==="hurt") c.stats.vitals[1].current=91;
    if (mode==="tired") c.stats.vitals[3].current=72;
    if (mode==="variable") m.types[318]={variable:true};
    if (mode==="weak evidence") db.baselines={};
    if (mode==="expired") m.discovery.smaller.at=now-24000;
    if (mode==="no clock") delete db.levelPace;
    if (mode==="new level") db.levelPace.start.level--;
    if (mode==="trip") m.discovery.outing={home:{...f.pose},start:now-500,radius:300,mean:81};
    if (mode==="attacked") combat.attacker=1;
    if (mode==="locked") combat.locked=1;
    step(now);
    const skipped=events.some(e=>e.type==="decision" && e.passedChases===1);
    const keep=["unknown","peer","paid","few","variable","no clock","new level","locked"].includes(mode);
    assert.equal(skipped,!keep,mode);
    if (!keep) assert.notEqual(c.goal?.kind,"hunt",mode);
    assert.equal(combat.allowTarget(1,20),keep,mode);
  }
});

test("cheap rewards keep a new direction competitive immediately after entering a new block",()=>{
  for (const mode of ["cheap","fast","large","recovering"]) {
    const f=progressPair(),{memory:m,now,first,other,choose}=f;
    const db=longLevel(f);
    m.discovery.blocks.last=now-1000;
    if (mode==="fast") db.levelPace.start.at=now-10000;
    if (mode==="large") m.discovery.smaller.total*=2;
    if (mode==="recovering") m.lossAt=now-20000;
    assert.equal(choose()===other,mode==="cheap",mode);
    assert.equal(first.score,62);
  }
});

test("a cheap patch has to improve rate or pay before it can end a wider search",()=>{
  for (const mode of ["same","faster","better","ordinary","peer"]) {
    const f=progressPair(),{memory:m,pose,now,c}=f;
    if (mode!=="ordinary") longLevel(f);
    const model=c.interactions.model;
    m.discovery.smaller={start:now-300100,at:now-500,kills:20,lower:20,high:10,total:1620};
    c.now=now;
    const trip=model.outing(pose,true,false);
    assert.ok(trip?.lowCost);
    pose.objCellId+=0x02000000;
    for (let i=0;i<3;i++) {
      c.now=m.metrics.lastXpMs=now+40000+i*(mode==="faster"?9000:15000);
      c.award({pose,wcid:601,gain:mode==="better"?95:81,creatureLevel:mode==="peer"?22:10});
    }
    assert.equal(model.promisingGround(),mode!=="same",mode);
    if (mode==="same") {
      assert.equal(model.outing(null,true,false),trip);
      assert.equal(trip.back,undefined);
    }
  }
});

test("three unchanged returns discount only cheap ground actually checked since the last fight",()=>{
  for (const mode of ["ready","two","same","fight","new area","unknown","large","peer","later","miss",
      "fresh gain","unpaid","arrival","level","late","short","different height","stale"]) {
    const start=4000000;
    const {c,memory:m}=scene({});
    c.now=m.metrics.lastXpMs=start;
    longLevel({memory:m,now:start});
    const rows=Array.from({length:33},(_,i)=>({xy:[384+72-i*9,64],z:3,at:start+2000*i}));
    const site={objCellId:0x0100003b,x:191,y:64,z:2,at:start-10000,kills:3,xp:243,level:10};
    const dry=drySearch(c,rows,p=>p.level);
    for (let i=0;i<(mode==="two"?2:3);i++) {
      const p={...site,x:site.x-i*40};
      m.sites[tile(p)]=i?p:site;
      m.discovery.episodes.push({at:start+12000+i*20000,kind:"effect",action:"revisit",
        result:i===2 && mode==="miss"?"blocked":"success",changed:i===1 && mode==="new area",
        target:mode==="same"?tile(site):tile(p),duration:3000});
    }
    c.now=start+64000;
    if (mode==="fight") dry.observe(site,true);
    if (mode==="arrival") dry.end("travel");
    if (mode==="fresh gain") m.metrics.lastXpMs=c.now-3000;
    if (mode==="unknown") delete site.level;
    if (mode==="large") site.xp=3000;
    if (mode==="peer") site.level=m.level;
    if (mode==="later") site.at=c.now-4000;
    if (mode==="unpaid") site.xp=0;
    if (mode==="level") m.level++;
    if (mode==="late") c.now+=160000;
    if (mode==="short") rows.length=20;
    if (mode==="different height") site.z+=10;
    const checked=dry.rechecked();
    const p=mode==="stale"?{...site,at:site.at-300}:site;
    assert.equal(!!checked?.(p),mode==="ready",mode);
  }
});

test("old low-pay returns can lose priority despite a distant sighting only after repeated clear visits",()=>{
  for (const mode of ["ready","two","near","better","active","threat","unknown","supplies","loss","trip"]) {
    const {c}=emptyField("sighting",({f,rows,site,end})=>{
      const {c,memory:m,now}=f, db=longLevel(f);
      db.levelPace.start.at=now-90000;
      db.levelPace.recent=[{from:m.level-1,to:m.level,ms:4200000,paid:270,linkedXp:270*81}];
      site.xp=8*(mode==="better"?270:81);
      for (let i=0;i<(mode==="two"?2:3);i++) {
        const p=i?{...site,x:36,y:i===1?24:146}:site;
        m.sites[tile(p)]=p;
        m.discovery.episodes.push({at:now+14000+i*22000,kind:"effect",action:"revisit",changed:false,
          result:"success",target:tile(p),duration:3000});
      }
      if (mode==="active") rows[99]={flags:20,wcid:991,level:12,distance:40};
      if (mode==="near" || mode==="unknown") rows[99]={flags:20,wcid:991,level:0,distance:mode==="near"?18:35};
      if (mode==="threat") f.combat.attacker=98;
      if (mode==="supplies") c.pack=()=>({free:13,kitUses:3});
      if (mode==="loss") m.lossAt=end-2000;
      if (mode==="trip") m.discovery.outing={home:{...f.pose},start:end-1500,mean:81,radius:300};
    });
    if (mode==="ready") {
      assert.equal(c.goal?.kind,"scout");
      assert.ok(c.goal.emptySearch?.rechecked);
      assert.equal(c.goal.emptySearch.cleared,true);
      assert.ok(c.goal.emptySearch.passed>=1);
    } else assert.ok(!c.goal?.emptySearch?.rechecked,mode);
  }
});

test("a trained skill with zero credit price can compete for XP without a new skill order",()=>{
  for (const mode of ["trained","free only","untrained","unknown cost","ambiguous","retired","no rank price","no player"]) {
    const f=student(),{skills,host,c,memory,stats,policy,calls}=f;
    const id=587,description="Helps you resist magic from harmful spells.";
    const row={skillId:id,trainedCost:0,description,retired:mode==="retired",name:"omit"};
    const rows=[row];
    const paid={skillId:803,trainedCost:9,description:"Allows casting on equipment.",retired:false};
    if (mode!=="free only") rows.push(paid);
    if (mode==="unknown cost") delete row.trainedCost;
    if (mode==="ambiguous") {
      rows.push({...row,skillId:588});
      skills[588]={training:2,ranks:7,nextCost:900};
    }
    const h=new RynthWebHost({playerGuid:()=>mode==="no player"?0:321,
      objectIntProperty:(guid,k)=>k===188?4:undefined,
      getCharacterGenCatalog:()=>new Map([["skills",rows.map(r=>new Map(Object.entries(r)))]]),
      getSkillCostsForHeritage:(heritage,skill)=>skill===803?{trainedCost:9}:undefined
    },{noEventTap:true});
    host.TryGetPracticeSkills=()=>h.TryGetPracticeSkills();
    host.TryGetTrainingOptions=()=>h.TryGetTrainingOptions();
    const purchase=host.TryGetTrainingOptions();
    assert.deepEqual(purchase,mode==="free only" || mode==="no player"?null:
      [{id:803,cost:9,description:paid.description}]);
    const record=host.TryGetPracticeSkills()?.find(r=>r.id===id);
    assert.deepEqual(record,["unknown cost","retired","no player"].includes(mode)?undefined:{id,description});
    skills[id]={training:mode==="untrained"?1:2,ranks:mode==="untrained"?0:7,nextCost:mode==="no rank price"?0:900};
    earlierDefence(f,"magic",id);
    stats.unspentXp=950;
    for (const outcome of ["resist","hit","hit","hit"])
      countResult(memory.encounters,{dir:"in",mode:"magic",outcome,damage:outcome==="hit"?20:0},90,100,c.now+=500);
    const want=policy.needs();
    if (mode==="trained" || mode==="free only") {
      assert.ok(want["skills:"+id]>0);
      assert.equal(advance(stats,undefined,()=>false,want).id,id);
    } else assert.equal(want,undefined,mode);
    assert.deepEqual(calls,[]);
  }
});

test("a steady resting player can answer an appraised close attacker after a group catches up",()=>{
  for (const mode of ["ready","estimated","wrong","quiet","pause","injury","far","gap","move","change","more",
      "peer","hurt","winded","pending","room","travel","mixed","ambiguous","danger","walking","delay"]) {
    const rows={},f=scene(rows),{h,c,combat,events,ids,memory:m}=f;
    const vitals=c.stats.vitals;
    vitals[3].current=31;
    f.tick(0);
    vitals[3].current=mode==="winded"?63:96;
    vitals[1].current=mode==="hurt"?79:87;
    combat.attacker=mode==="quiet"?undefined:mode==="wrong"?15:2;
    for (let i=1;i<=(mode==="more"?5:4);i++)
      rows[i]={name:String(i),flags:20,wcid:30+i,level:mode==="peer" && i===3?22:14,distance:i===2?(mode==="far"?4:1.5):3+i};
    if (mode==="estimated") {m.types[32]={level:14,at:50};delete rows[2].level;}
    if (mode==="ambiguous") delete rows[1].level;
    if (mode==="danger") rows[2].level=39;
    if (mode==="room") h.snap.pose.objCellId=0x32120101;
    if (mode==="mixed") {
      const position=h.TryGetObjectPosition;
      h.TryGetObjectPosition=i=>i===1?{...position(i),objCellId:0x32120101}:position(i);
    }
    for (let t=1000;t<=9000;t+=1000) {
      if (t===6000) {
        if (mode==="gap") continue;
        if (mode==="move") h.snap.pose.x+=3;
        if (mode==="pause") combat.attacker=undefined;
        if (mode==="injury") vitals[1].current--;
        if (mode==="change") rows[1].wcid++;
        if (mode==="travel") c.arrived(h.snap.pose.objCellId);
        if (mode==="walking") c.bot.router.state="WALK";
      }
      if (t===7000 && mode==="pause") combat.attacker=2;
      f.tick(t);
      if(t<9000) assert.equal(combat.allowTarget(2,rows[2].distance),false,mode);
    }
    if (mode==="pending") m.pending={kind:"heal"};
    if (mode==="delay") c.now+=850;
    assert.equal(combat.allowTarget(2,rows[2].distance),mode==="ready",mode);
    assert.equal(combat.allowTarget(1,2),false,mode);
    if (mode==="estimated") {
      assert.deepEqual(ids,[2]);
      rows[2].level=14;
      f.tick(9500);
      assert.equal(combat.allowTarget(2,1.5),true);
      assert.equal(events.filter(e=>e.type==="rest-pressure").length,1);
      combat.attacker=undefined;
      f.tick(10000);
      assert.equal(combat.allowTarget(2,1.5),false);
    }
    if (mode==="ready") assert.ok(events.some(e=>e.type==="rest-pressure" && e.nearby===4));
  }
});

function paidRank(f,p,change,ok=true) {
  const {stats,c,policy}=f;
  const r=stats[p.group][p.id];
  const order={kind:"raise",sent:c.now,before:r.ranks,cost:r.nextCost,key:p.group+":"+p.id,...p};
  policy.beforeRaise(order);
  c.now+=500;
  if (ok) {
    r.ranks++; r.base++; r.current++;
    stats.unspentXp-=order.cost;
  }
  change?.(r,order);
  policy.result(order,ok);
}

test("indirect advancement counts zero returns, uses fresh prices and ignores temporary bonuses",()=>{
  const f=student(),{stats,memory,skills}=f;
  const target=skills[709]={base:4,current:9,ranks:2,training:2,nextCost:650};
  const control=skills[710]={...target};
  const a={base:15,current:20,ranks:0,nextCost:80};
  stats.attributes={35:a};
  stats.unspentXp=50000;
  const choose=(id=709,block=()=>false)=>advance(stats,undefined,block,{["skills:"+id]:2},memory.training?.returns);
  for (let i=1;i<=14;i++) {
    paidRank(f,{group:"attributes",id:35},()=>{
      if (i%7===0) target.base++;
      control.current+=2;
      stats.totalXp+=10; stats.unspentXp+=10;
    });
    if (i<14) assert.equal(choose().id,709);
  }
  const link=memory.training.returns["attributes:35"].links[709];
  assert.deepEqual(link,{training:2,n:14,gain:2,xp:1120});
  assert.equal(choose().key,"attributes:35");
  assert.equal(choose().perPoint,560);
  assert.equal(choose(710).id,710);
  assert.equal(choose(709,k=>k==="attributes:35").id,709);
  a.nextCost=100;
  assert.equal(choose().id,709);
  a.nextCost=80;
  target.training=3;
  assert.equal(choose().id,709);
  target.training=2;
  stats.unspentXp=79;
  assert.equal(choose(),undefined);
});

test("rank learning requires one confirmed rank, the exact debit and a consistent sheet",()=>{
  for (const reason of ["good","bad debit","wrong class","jump","refused","mixed","level","late","fail","no gain"]) {
    const f=student(),{stats,memory,skills}=f;
    stats.attributes={42:{base:11,current:11}};
    stats.unspentXp=5000;
    skills[833]={base:10,current:14,training:3,ranks:4,nextCost:150};
    paidRank(f,{group:"skills",id:833},(r,p)=>{
      if (reason==="bad debit") stats.unspentXp++;
      if (reason==="wrong class") r.training--;
      if (reason==="jump") r.ranks++;
      if (reason==="refused") p.refused=true;
      if (reason==="mixed") stats.attributes[42].base++;
      if (reason==="level") stats.level++;
      if (reason==="late") f.c.now+=10000;
      if (reason==="no gain") r.base--;
    },reason!=="fail");
    const row=memory.training?.returns?.["skills:833"];
    if (reason==="good") assert.deepEqual(row,{training:3,n:1,gain:1,xp:150});
    else if (reason==="no gain") assert.equal(row.gain,0);
    else assert.equal(row,undefined,reason);
  }
});

function exposureFixture() {
  const f=student(),{c,stats,memory,skills,panel,policy}=f;
  stats.unspentXp=12000;
  memory.encounters.xp=210000;
  const row=skills[776]={training:2,ranks:5,nextCost:450,current:15,base:11};
  panel.push({id:776,cost:2,description:"Helps you resist spells."});
  const fire=(blocked,wcid=56,level=24,damage=24)=>{
    const a={dir:"in",mode:"magic",outcome:blocked?"resist":"hit",damage:blocked?0:damage};
    c.now+=100;
    countResult(memory.encounters,a,100,100,c.now);
    policy.attack(a,{level,wcid},100);
  };
  const raise=()=>paidRank(f,{group:"skills",id:776});
  return {...f,fire,raise,row};
}

test("damage cannot buy unlimited ranks, even after a reload or several new windows",()=>{
  for (const reason of ["expensive","no pay","few","raise","flat","different","level","bonus","mixed","worse","improved"]) {
    const f=exposureFixture(),{c,memory,fire,policy,row,raise}=f;
    if (reason==="expensive") row.nextCost=1001;
    if (reason==="no pay") delete memory.encounters.xp;
    for (let i=0;i<20;i++) fire(i<3);
    const demand=policy.needs();
    if (reason==="expensive" || reason==="no pay") {
      assert.equal(demand,undefined);
      assert.equal(memory.encounters.exposure.magic.hits,17);
      continue;
    }
    assert.ok(demand["skills:776"]);
    raise();
    assert.ok(policy.needs()["skills:776"]);
    raise();
    assert.equal(policy.needs(),undefined);
    const prior=memory.training.reviews.magic;
    assert.deepEqual([prior.spent,prior.gain],[900,2]);
    const count=reason==="few"?11:20;
    if (reason==="bonus") row.current+=7;
    if (reason==="mixed") row.base++,row.current++;
    if (reason==="raise") row.nextCost=6000;
    for (let i=0;i<count;i++)
      fire(i<(reason==="flat"?3:reason==="few"?8:13),reason==="different"?57:56,reason==="level"?25:24,
        reason==="worse"?80:24);
    const saved=c.memory=structuredClone(memory), next=f.attach();
    if (reason==="improved") {
      assert.ok(next.needs()["skills:776"]);
      assert.ok(f.events.some(([t,v])=>t==="defence-review" && v.pairs===20 && v.saved>0));
    } else {
      assert.equal(next.needs(),undefined,reason);
      c.now+=1800001;
      for (let i=0;i<10;i++)
        countResult(saved.encounters,{dir:"in",mode:"magic",outcome:"hit",damage:50},100,100,c.now+=100);
      assert.equal(next.needs(),undefined,reason);
    }
  }
});

test("renewed damage after treatment can dislodge a stationary outdoor player before the kit is drained",()=>{
  for (const mode of ["renewed","moved","returned","small","quiet","old","stale","different max","refused",
      "flight","inside","earlier","miss","other","unconfirmed"]) {
    const f=scene({}),{c,h,memory,events}=f, v=c.stats.vitals[1];
    const hit=()=>c.encounters.event({kind:K.CHAT_RECEIVED,u32b:7,text:mode==="miss"?
      "You resist the spell cast by Someone.":"Someone burns you for 33 points with heat."});
    if (mode==="inside") h.snap.pose.objCellId=0x32120102;
    f.tick(100);
    if (mode==="earlier") hit();
    memory.pending={kind:"heal",key:"heal:90",item:90,count:2,kit:true,vital:mode==="other"?3:1,
      before:mode==="unconfirmed"?100:62,sent:200,retreat:mode==="flight",refused:mode==="refused"};
    f.tick(1400);
    if (mode==="returned") {
      h.snap.pose.x+=4;
      f.tick(1900);
      h.snap.pose.x-=4;
    }
    if (mode==="moved") h.snap.pose.x+=4;
    c.now=mode==="old"?34000:3000;
    if (!["earlier","quiet"].includes(mode)) hit();
    if (mode==="different max") v.max=106;
    v.current=mode==="small"?94:67;
    f.step(c.now+(mode==="stale"?4000:200));
    const withdrawal=events.find(e=>e.type==="retreat");
    assert.equal(!!withdrawal?.exposedCare,mode==="renewed",mode);
    if (mode==="renewed") {
      assert.equal(c.bot.router.state,"WALK");
      assert.equal(c.goal.kind,"scout");
    }
    c.detach();
  }
});

test("a cheap attribute experiment spends only spare earnings and preserves the selected rank",()=>{
  const f=student(),{stats,skills,policy,memory}=f;
  skills[922]={base:20,current:20,ranks:10,training:3,nextCost:3000};
  stats.unspentXp=3200;
  const a={base:12,current:12,ranks:1,nextCost:190};
  stats.attributes={44:a,67:{...a,nextCost:320}};
  const first=advance(stats,922,()=>false);
  assert.equal(first.id,922);
  const ask=(p=first)=>policy.explore(p,()=>false);
  assert.equal(ask().key,"attributes:44");
  assert.equal(policy.explore(first,k=>k==="attributes:44"),undefined);
  assert.equal(ask({...first,basis:"practice"}),undefined);
  stats.unspentXp=3189;
  assert.equal(ask(),undefined);
  stats.unspentXp=3500;
  paidRank(f,ask());
  assert.equal(stats.unspentXp,3310);
  assert.equal(ask(),undefined);
  const next=f.attach();
  memory.encounters.paid+=12;
  assert.equal(next.explore(first,()=>false).id,44);
  memory.encounters.xp=50000;
  assert.equal(ask(),undefined);
  memory.encounters.xp=360000;
  a.ranks=16;
  assert.equal(ask(),undefined);
});

test("ordinary defence spending follows measured usefulness and frequency without fixed defence ids",()=>{
  const {skills,memory,policy,stats,panel}=student();
  skills[709]={training:3,nextCost:250,ranks:55};
  panel.push({id:709,cost:4,description:"Resist spells."});
  stats.vitals[1]={max:120,nextCost:1000,ranks:40};
  stats.unspentXp=3000;
  const row=memory.encounters.streams["in.magic"]={hit:12,resist:140};
  const best=()=>advance(stats,null,()=>false,{},undefined,policy.upkeep()).key;
  assert.equal(best(),"skills:709");
  row.hit=120;
  assert.equal(best(),"vitals:1");
  row.hit=400;
  assert.deepEqual(policy.upkeep(),{});
  row.hit=12;
  memory.encounters.paid=10000;
  assert.equal(best(),"vitals:1");
  memory.encounters.paid=210;
  memory.training={reviews:{magic:{id:709,spent:800}}};
  assert.deepEqual(policy.upkeep(),{});
});

test("a fresh comparison requires a measurable baseline and cannot use ambiguous or unobserved attackers",()=>{
  for (const reason of ["yes","remembered","mixed","few","unknown","variable","conflict","expired","bonus","no max","miss"]) {
    const f=exposureFixture(),{c,policy,memory,row}=f;
    if (["remembered","variable","conflict"].includes(reason))
      memory.types={73:{level:reason==="conflict"?25:24,variable:reason==="variable"}};
    const attack=(i,damage=20)=>{
      const a={dir:"in",mode:"magic",outcome:i===0?"resist":"hit",damage:i===0?0:damage};
      countResult(memory.encounters,a,100,100,c.now+=10);
      const actor={wcid:reason==="mixed"?i+1:73,level:["unknown","remembered"].includes(reason)?undefined:24};
      policy.attack(reason==="miss"?{...a,outcome:"miss"}:a,actor,reason==="no max"?0:100);
    };
    for (let n=0;n<(reason==="few"?11:12);n++) attack(n);
    if (reason==="expired") {
      c.now+=610000;
      for (let j=0;j<3;j++)
        countResult(memory.encounters,{dir:"in",mode:"magic",outcome:"hit",damage:23},80,100,c.now+=10);
    }
    if (reason==="bonus") row.current++;
    assert.equal(!!policy.needs(),["yes","remembered"].includes(reason),reason);
  }
});

test("a defence trial counts indirect costs, confirmed gains and zero returns against both limits",()=>{
  const f=exposureFixture(),{stats,memory,policy,fire,row}=f;
  stats.attributes={51:{base:10,current:10,ranks:1,nextCost:160}};
  for (let i=0;i<20;i++) fire(i<4);
  memory.training.returns={"attributes:51":{links:{776:{training:2,n:4,gain:2}}}};
  for (let i=0;i<6;i++) {
    const demand=policy.needs();
    const chosen=advance(stats,null,()=>false,demand,memory.training.returns);
    if (i===5) {
      assert.equal(chosen,undefined);
      break;
    }
    if (i<3) {
      assert.equal(chosen.key,"attributes:51");
      paidRank(f,chosen,()=>{if (i===1) {row.base++;row.current++;}});
    } else {
      // No path can continue once the next direct quote exceeds the
      // remainder, even if there is another cheap attribute.
      assert.equal(chosen?.key,i===3?"attributes:51":undefined);
      if (chosen) paidRank(f,chosen);
    }
  }
  const review=memory.training.reviews.magic;
  assert.equal(review.spent,640);
  assert.equal(review.gain,1);
});

test("only a later level with doubled linked returns can fund another inconclusive trial",()=>{
  for (const reason of ["both","same level","same pay","cost","unverified"]) {
    const f=exposureFixture(),{c,stats,memory,policy,fire,raise,row}=f;
    for (let i=0;i<18;i++) fire(i<2);
    assert.ok(policy.needs());
    raise();
    if (reason==="unverified") paidRank(f,{group:"skills",id:776},()=>stats.unspentXp++);
    else raise();
    assert.equal(policy.needs(),undefined);
    c.now+=7200001;
    if (reason!=="same level") stats.level++;
    if (reason!=="same pay") memory.encounters.xp*=2;
    if (reason==="cost") row.nextCost=1101;
    for (let i=0;i<18;i++) fire(i<2);
    assert.equal(!!policy.needs(),reason==="both",reason);
    if (reason==="both") {
      assert.equal(memory.training.defence.magic.remaining,1100);
      raise();
      assert.equal(memory.training.reviews.magic.total,1350);
    }
  }
});

test("paired avoidance does not credit an opponent switch, a damage roll or lost perfect defences",async()=>{
  const {avoidedLoss}=await import("../rynth/cybernetic/player_growth.js");
  const a={id:7,level:18,bonus:3,training:2,base:19,start:100,at:200,
    sources:{a:[40,4,7200],b:[30,30,0]}};
  const compare=sources=>avoidedLoss(a,{...a,start:300,at:600,base:20,sources});
  assert.equal(compare({other:[100,100,0]}),undefined);
  assert.equal(compare({a:[40,4,2000]}).saved,0);
  assert.equal(compare({a:[40,26,2800],b:[30,2,5600]}).saved,0);
  assert.ok(compare({a:[40,26,2800],b:[30,30,0]}).saved>0);
  assert.equal(compare({a:[10,1,1800],b:[45,45,0]}).saved,0);
});

test("an indirect attribute purchase also consumes an outstanding casting practice opportunity",()=>{
  const f=student(),{stats,skills,memory}=f;
  stats.attributes={68:{ranks:8,base:14,current:14,nextCost:150}};
  stats.unspentXp=3000;
  memory.magic.goals={"skills:111":{until:skills[111].ranks+1}};
  memory.training={practice:{id:111,until:skills[111].ranks+1}};
  const p={group:"attributes",id:68,via:111};
  paidRank(f,p,undefined,false);
  assert.equal(memory.training.practice.until,13);
  paidRank(f,p);
  assert.equal(memory.training.practice.until,12);
  assert.equal(memory.magic.goals["skills:111"].until,12);
  assert.equal(skills[111].ranks,12);
});

test("materialized rank measurements reprice a direct skill and keep the evidence bounded",()=>{
  const f=student(),{stats,skills,memory}=f;
  stats.unspentXp=200000;
  stats.vitals[1]={ranks:6,nextCost:600};
  skills[131]={base:20,current:28,ranks:12,training:3,nextCost:220};
  const best=()=>advance(stats,131,()=>false,{},memory.training?.returns).key;
  assert.equal(best(),"skills:131");
  for (let i=0;i<3;i++) paidRank(f,{group:"skills",id:131},r=>r.base--);
  assert.equal(best(),"vitals:1");
  for (let i=0;i<90;i++) paidRank(f,{group:"skills",id:131});
  assert.equal(best(),"skills:131");
  const actual=memory.training.returns["skills:131"];
  assert.ok(actual.n<=32 && actual.gain<=actual.n);
});

test("measured vitae reopens weak fights only during serious recovery and clears on a fresh reading",()=>{
  for (const [value,mayFight] of [[1,false],[.95,false],[.81,false],[.8,true],[.80000001,true],[.6,true],
      [null,false],[undefined,false],[0,false],[-.7,false],[NaN,false],[1.2,false]]) {
    const rows={1:{name:"One",flags:20,wcid:318,distance:18,level:10}};
    const f=progressPair(0,rows),{c,h,now,memory:m,combat}=f;
    longLevel(f);
    m.vitae=40;
    h.TryGetVitae=()=>value;
    f.tick(now);
    assert.equal(combat.allowTarget(1,18),mayFight,String(value));
    if (mayFight) {
      h.TryGetVitae=()=>.81;
      f.tick(now+4001);
      assert.equal(m.vitae,19);
      assert.equal(combat.allowTarget(1,18),false);
      h.TryGetVitae=()=>.7;
      f.tick(now+8002);
      assert.equal(combat.allowTarget(1,18),true);
      h.TryGetVitae=()=>null;
      f.tick(now+12003);
      assert.equal(m.vitae,undefined);
      assert.equal(combat.allowTarget(1,18),false);
    }
    c.detach();
  }
});

test("weak encounters protect active locks, actual attackers and requests without chasing unrelated swings",()=>{
  for (const mode of ["locked","defended","hit","evaded","elsewhere","stale","unrelated","quiet","seeking","wanted"]) {
    const d=mode==="defended" || mode==="unrelated" || mode==="quiet"?3:19;
    const f=progressPair(0,{1:{name:"1",flags:20,wcid:318,distance:d,level:10}});
    const {combat,c,now}=f;
    longLevel(f);
    if (mode==="locked") combat.locked=1;
    if (mode==="seeking") c.interactions.seeking=id=>id===318;
    if (mode==="wanted") c.interactions.wantsHunt=id=>id===1;
    if (["defended","hit","evaded","stale"].includes(mode)) combat.attacker=1;
    if (mode==="elsewhere" || mode==="unrelated") combat.attacker=2;
    if (["hit","stale","elsewhere"].includes(mode)) {
      c.now=now-(mode==="stale"?4000:20);
      c.encounters.event({kind:K.COMBAT_EVENT,text:JSON.stringify({type:"damageTaken",attackerName:String(combat.attacker),damage:8})});
    }
    f.tick(now);
    assert.equal(combat.allowTarget(1,d),["locked","defended","hit","seeking","wanted"].includes(mode),mode);
    c.detach();
  }
});

test("a current penalty tempers new fights before it becomes severe",()=>{
  for (const [reading,level,ok] of [[1,30,true],[.95,30,false],[.95,24,true],[.8,22,false],[.6,16,false],[.6,15,true]]) {
    const f=progressPair(0,{1:{name:"1",flags:20,wcid:701,distance:18,level}});
    longLevel(f);
    f.h.TryGetVitae=()=>reading;
    f.tick(f.now);
    assert.equal(f.combat.allowTarget(1,18),ok,reading+" "+level);
    f.c.detach();
  }
});

test("remembered low return sites lose their attraction through gaps, while good pay and recovery remain",()=>{
  for (const mode of ["ordinary","isolated","aged","exceptional","peer","unknown","unearned","recovery"]) {
    const f=progressPair(),{memory,c,now,h,old,events}=f;
    const db=longLevel(f);
    memory.sites={[tile(old)]:old};
    if (mode==="isolated") delete memory.discovery.smaller;
    if (mode==="aged") {memory.metrics.lastXpMs=now-400000; old.at=now-590000;}
    if (mode==="exceptional") old.xp=8*300;
    if (mode==="peer") old.level=24;
    if (mode==="unknown") delete old.level;
    if (mode==="unearned") db.levelPace.start.at=now-1000;
    h.TryGetVitae=()=>mode==="recovery"?.75:1;
    f.step(now);
    const decline=["ordinary","isolated","aged"].includes(mode);
    assert.equal(c.interactions.model.weakSite(old),decline,mode);
    assert.equal(events.some(e=>e.type==="decision" && e.passedSites>0),decline,mode);
    if (decline) assert.equal(c.goal?.kind,"scout",mode);
    c.detach();
  }
});

test("a small share still protects unusually good returns on lower opponents",()=>{
  const f=progressPair(),{memory:m,c,now,old}=f;
  const db=longLevel(f);
  db.paid=1210;db.xp=900+1200*81;
  old.xp=old.kills*243;
  c.now=now;
  assert.equal(smallShare(db,m.level,now,243),true);
  assert.equal(c.interactions.model.weakSite(old),false);
  old.xp=old.kills*80;
  assert.equal(c.interactions.model.weakSite(old),true);
  c.detach();
});

test("declining weak kills still leaves room to inspect a visible portal without a fresh kill streak",()=>{
  for (const mode of ["yes","sparse","valuable","weak baseline","expired","recovery","vitae","restricted","unappraised"]) {
    const f=observedEntrance(3600000),{memory:m,h,now,step,c}=f;
    const db=longLevel(f);
    delete m.discovery.smaller;
    if (mode==="weak baseline") db.baselines={};
    if (mode==="sparse") m.sites=Object.fromEntries(Object.entries(m.sites).slice(0,2));
    if (mode==="valuable") for (const s of Object.values(m.sites)) s.xp*=4;
    if (mode==="expired") for (const s of Object.values(m.sites)) s.at-=600000;
    if (mode==="recovery") m.lossAt=now-60000;
    if (mode==="vitae") h.TryGetVitae=()=>.95;
    if (mode==="restricted") h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:60}}});
    if (mode==="unappraised") h.TryGetObjectAppraisal=()=>null;
    step(now);
    assert.equal(c.goal?.kind==="portal",mode==="yes",mode);
    if (mode==="unappraised") assert.ok(f.ids.includes(11));
    c.detach();
  }
});

test("the host keeps a missing vitae reading distinct from a readable empty list",()=>{
  const h=new RynthWebHost({},{noEventTap:true});
  h.TryGetSelfEnchantments=()=>null;
  assert.equal(h.TryGetVitae(1),null);
  h.TryGetSelfEnchantments=()=>[];
  assert.equal(h.TryGetVitae(),null);
  assert.equal(h.TryGetVitae(1),1);
  h.TryGetSelfEnchantments=()=>[{spellId:666,statValue:.78}];
  assert.equal(h.TryGetVitae(1),.78);
});

test("a recovery walk ignores unassessed and over-budget sites even across a missing effect read",()=>{
  for (const level of [undefined,10,20,21,27]) {
    const f=progressPair(),{c,h,old,memory:m,now}=f;
    longLevel(f);
    old.level=level;
    m.sites={[tile(old)]:old};
    const model=c.interactions.model;
    h.TryGetVitae=()=>.8;
    f.step(now);
    const ok=level===10 || level===20;
    assert.equal(!!model.huntingGround(),ok,String(level));
    if (!ok) assert.notEqual(c.goal?.kind,"revisit");
    h.TryGetVitae=()=>null;
    f.tick(now+4001);
    assert.equal(model.beyondRecovery(level),!ok,String(level));
    assert.equal(!!model.huntingGround(),ok,String(level));
    h.TryGetVitae=()=>1;
    f.tick(now+8002);
    assert.equal(model.beyondRecovery(level),false);
    c.detach();
  }
});

test("a long dry spell alone cannot send a weakened player through a new entrance",()=>{
  for (const weakened of [false,true]) {
    const {now,h,step,c,memory:m}=observedEntrance();
    m.sites={};
    delete m.discovery.smaller;
    m.progress=now-160000;
    m.metrics.lastXpMs=m.progress;
    h.TryGetVitae=()=>weakened?.95:1;
    step(now);
    assert.equal(c.goal?.kind==="portal",!weakened);
    c.detach();
  }
});

test("unreadable native enchantments do not report a cleared penalty",()=>{
  for (const value of [null,undefined,{},42,[]]) {
    const h=new RynthWebHost({playerEnchantments:()=>value},{noEventTap:true});
    assert.equal(h.TryGetVitae(1),Array.isArray(value)?1:null);
  }
});

test("a clean close defensive exchange may use the remaining probe time even without a health bar",()=>{
  for (const mode of ["clear","recheck","distant","unrelated","no attack","hit","hurt","drop","no damage",
    "no defence","crowded name","drained","penalty","recent death","retarget","switched"]) {
    const rows={1:{name:"1",flags:20,wcid:491,distance:mode==="distant"?5:2,health:-1},
      2:{name:mode==="crowded name"?"1":"2",flags:20,wcid:492,distance:3}};
    const {c,h,tick,events,memory,combat,retreated}=scene(rows);
    combat.attacker=mode==="no attack"?undefined:mode==="unrelated"?2:1;
    combat.locked=1;
    combat.mode=2;
    h.TryGetVitae=()=>mode==="penalty"?.95:1;
    if (mode==="recent death") memory.lossAt=500;
    const action=p=>c.encounters.event({kind:K.COMBAT_EVENT,text:JSON.stringify(p)});
    tick(1000);
    if (mode!=="no damage") action({type:"damageDealt",defenderName:"1",damage:9});
    if (mode!=="no defence") action({type:"evadedAttacker",attackerName:"1"});
    if (mode==="hit") action({type:"damageTaken",attackerName:"2",damage:1});
    if (mode==="hurt") c.stats.vitals[1].current=89;
    if (mode==="drop") c.stats.vitals[1].current=99;
    if (mode==="drained") c.stats.vitals[3].current=58;
    if (mode==="retarget") combat.locked=2;
    if (mode==="switched") rows[1].wcid=493;
    tick(1500);
    if (mode==="drop") c.stats.vitals[1].current=100;
    tick(3999);
    assert.equal(retreated(),false,mode);
    tick(4000);
    if (["retarget","switched"].includes(mode)) tick(4500);
    const continued=["clear","recheck"].includes(mode);
    assert.equal(retreated(),!continued,mode);
    assert.equal(events.filter(e=>e.type==="defence-window").length,continued?1:0,mode);
    if (continued) {
      tick(5500);
      assert.equal(retreated(),false);
      if (mode==="recheck") action({type:"damageTaken",attackerName:"2",damage:1});
      tick(6000);
      assert.equal(retreated(),mode==="recheck");
      if (mode==="clear") {
        tick(8999);
        assert.equal(retreated(),false);
        tick(9000);
        assert.ok(retreated());
      }
      assert.equal(events.filter(e=>e.type==="defence-window").length,1);
    }
    c.detach();
  }
});

test("fresh creature replies separate measured levels, explicit refusals and missing replies",async()=>{
  const {outcomeReport}=await import("../rynth/cybernetic/player_outcomes.mjs");
  for (const mode of ["answered","number","denied","no level","invalid","duplicate","stale","late","other",
      "changed","malformed","reset","unsent","far","combat","rollback","unrelated","known"]) {
    const row={name:"n",flags:20,wcid:398,distance:mode==="far"?63:12};
    if (mode==="known") row.level=6;
    const f=scene({1:row}),{c,h,combat,memory:m,tick,ids}=f;
    const r={guid:mode==="other"?2:1,identifySuccess:mode!=="denied",properties:{ints:{Level:12}}};
    if (mode==="no level") delete r.properties.ints.Level;
    if (mode==="invalid") r.properties.ints.Level=-3;
    if (mode==="number") r.properties.ints={25:7};
    if (mode==="malformed") delete r.identifySuccess;
    if (mode==="combat") combat.attacker=1;
    if (mode==="unsent") h.RequestId=()=>false;
    h.TryGetObjectAppraisal=g=>r;
    tick(1000);
    const db=m.encounters,study=c.encounters;
    assert.equal(db.assessments,undefined);
    if (mode==="changed") row.wcid++;
    if (mode==="reset") study.reset();
    c.now=mode==="rollback"?999:mode==="late"?6001:1250;
    const answer=()=>study.event({kind:K.OBJECT_APPRAISED,u32:mode==="unrelated"?2:1});
    if (mode!=="stale") answer();
    if (mode==="duplicate") answer();
    c.now=6002;
    study.begin();
    if (mode==="unsent" || mode==="known") {
      assert.equal(db.assessments,undefined);
      c.detach();
      continue;
    }
    const group=mode==="far"?"far":mode==="combat"?"combat":"near";
    const outcome=["reset","changed","rollback"].includes(mode)?"interrupted":
      ["malformed","stale","late","other","unrelated"].includes(mode)?"unanswered":
      mode==="denied"?"limited":["no level","invalid"].includes(mode)?"noLevel":"identified";
    assert.deepEqual(ids,[1],mode);
    const results=outcomeReport(db,m.level,c.now).assessments;
    assert.deepEqual(Object.keys(results),[group],mode);
    const totals=results[group];
    assert.equal(totals[outcome],1,mode);
    assert.equal(totals.replies+totals.unanswered+totals.interrupted,1,mode);
    assert.equal(totals.meanReplyMs,totals.replies?250:null,mode);
    assert.equal(totals.levelPerReply,totals.replies?Number(outcome==="identified"):null,mode);
    c.detach();
  }
});

test("assessment counters stay bounded and never hold target details or stale replies",()=>{
  const f=scene({}),{c,h,memory:m}=f,study=c.encounters;
  const finish=guid=>study.event({kind:K.OBJECT_APPRAISED,u32:guid});
  h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:false,properties:{ints:{Level:80}}});
  h.TryGetObjectWcid=g=>g+2000;
  c.now=456;
  for(let i=1;i<=80;i++) study.checking({kind:"creature",guid:i,wcid:i+2000,at:456,distance:3},false);
  for(let i=1;i<=80;i++) finish(i);
  assert.deepEqual(m.encounters.assessments,{near:{identified:0,limited:12,noLevel:0,unanswered:0,interrupted:68,replyMs:0}});
  c.detach();
});

test("an older price may discourage routine fights without inflating fresh rankings",()=>{
  const hour=3600000;
  for (const mode of ["recent","limit","longer","backwards","few","better","one better","variable","recovery"]) {
    const f=progressPair(),{memory:m,now,c}=f,row=m.discovery.yields[318];
    longLevel(f);
    const model=c.interactions.model, decline=()=>model.routineChase({wcid:318},10);
    if (mode==="few") row.n=2;
    if (mode==="variable") m.types[318]={variable:true};
    if (mode==="recovery") m.vitae=20;
    if (mode==="one better") row.latest=125;
    c.now=row.at+({"recent":hour,"limit":6*hour-1,"longer":6*hour,"backwards":-1}[mode] ?? 2*hour);
    const cheap=["recent","limit","better"].includes(mode);
    assert.equal(decline(),cheap,mode);
    if (mode==="backwards") c.now=now;
    else assert.equal(model.payoff(318),0,mode);
    const price=mode==="better"?155:81;
    model.earned(318,price,10);
    if (mode!=="backwards") {
      assert.equal(row.n,1,mode);
      assert.equal(row.mean,price,mode);
      assert.equal(decline(),["recent","limit","few","one better"].includes(mode),mode);
      if (mode==="longer") assert.equal(row.earlier,undefined);
      for (let i=0;i<7;i++) {c.now+=5000;model.earned(318,81,10);}
      assert.equal(row.earlier,undefined);
    }
    c.detach();
  }
});

test("a long lock gets one bounded finish only on fresh unhurt personal progress",()=>{
  for (const mode of ["extend","estimated","late bar","no bar","regain","slow","pending","crowd","too late","low",
    "tired","changed","no reply","miss","hit","small drop","single","stale hit","stale bar","vitae","recent loss",
    "expires","counter","joins","frozen","fast","long cap"]) {
    const p={name:"1",flags:20,wcid:424,level:14,distance:8,health:mode==="late bar" || mode==="no bar"?-1:1};
    const rows={1:p};
    const f=scene(rows),{c,combat,h,tick,memory:m,events,retreated}=f;
    if (mode==="estimated") {m.types[424]={level:14,at:0};delete p.level;}
    combat.mode=2;
    combat.locked=combat.attacker=1;
    if (mode==="changed") rows[2]={...p,name:"1",distance:16};
    h.TryGetVitae=()=>mode==="vitae"?.95:1;
    const send=data=>c.encounters.event({kind:K.COMBAT_EVENT,text:JSON.stringify(data)});
    const hit=()=>send({type:"damageDealt",defenderName:"1",damage:9});
    tick(1000);
    if (mode==="late bar") p.health=1;
    tick(3000);
    if (mode!=="no reply") send({type:"evadedAttacker",attackerName:"1"});
    if (mode!=="single" && mode!=="miss") {hit();hit();}
    if (mode==="hit") send({type:"damageTaken",attackerName:"other",damage:2});
    if (mode==="small drop") {
      c.encounters.event({kind:K.VITAL_HEALTH,f32:100,u32:98,u32b:100});
      c.encounters.event({kind:K.VITAL_HEALTH,f32:98,u32:100,u32b:100});
    }
    const bar=mode==="slow"?.49:mode==="fast"?.05:mode==="no bar"?-1:.39;
    p.health=mode==="stale bar"?bar:mode==="regain"?.32:mode==="no bar"?-1:.65;
    tick(31000);
    if (mode==="stale hit") hit();
    p.health=bar;
    tick(35000);
    if (mode!=="stale hit" && mode!=="miss") hit();
    if (mode==="pending") m.pending={kind:"heal",item:0,sent:35000,key:"hold"};
    if (mode==="crowd") rows[5]={...p,name:"5",distance:7,wcid:999};
    if (mode==="low") c.stats.vitals[1].current=84;
    if (mode==="tired") c.stats.vitals[3].current=57;
    if (mode==="recent loss") m.lossAt=31000;
    const extended=["extend","estimated","late bar","expires","counter","joins","frozen","fast","long cap"].includes(mode);
    tick(mode==="too late"?39600:36100);
    const windows=()=>events.filter(e=>e.type==="fight-progress");
    assert.equal(windows().length,Number(extended),mode);
    assert.equal(retreated(),!extended,mode);
    if (extended) {
      const w=windows()[0];
      assert.equal(w.left,Math.round(bar*100));
      assert.ok(w.ms+w.extra<=60000);
      if (mode==="counter") send({type:"damageTaken",attackerName:"other",damage:5});
      if (mode==="joins") rows[6]={...p,name:"6",distance:8,wcid:999};
      tick(36500);
      assert.equal(retreated(),mode==="joins" || mode==="counter",mode);
      if (mode==="frozen" || mode==="expires") {
        tick(39100);
        if (mode==="frozen") hit();
        else p.health=.3;
        tick(40000);
        assert.ok(retreated(),mode);
      }
      if (mode==="long cap" || mode==="fast") {
        for (let t=37000;t<36100+w.extra;t+=1000) {
          p.health-=.005;
          tick(t);
          assert.equal(retreated(),false,mode);
          hit();
        }
        tick(36100+w.extra);
        assert.ok(retreated(),mode);
        if (mode==="long cap") assert.equal(w.ms+w.extra,60000);
        else assert.equal(w.extra,4000);
        assert.equal(windows().length,1);
      }
    }
    c.detach();
  }
});

test("an old request with no identifiable target stays open without blocking a free walk",()=>{
  const f=errand(),{c,rows,tick}=f;
  const j=c.interactions.model.active()[0];
  assert.ok(c.interactions.seeking());
  assert.ok(c.interactions.lootTask());
  assert.deepEqual(j.wanted,[]);
  assert.deepEqual(j.prey,[]);
  delete rows[1];
  tick(920000);
  assert.equal(c.interactions.lootTask(),false);
  assert.equal(c.interactions.seeking(),false);
  assert.equal(c.interactions.model.requestFor(j.id),j);
  const next=scene({},[],structuredClone(f.memory));
  const social=next.c.interactions;
  next.tick(922000);
  assert.equal(social.seeking(),false);
  const old=social.model.requestFor(j.id);
  assert.ok(old);
  old.lead=608;
  assert.equal(social.seeking(),true);
  delete old.lead;
  social.model.bind(j.id,610,true);
  assert.equal(social.seeking(),true);
  assert.equal(social.seeking(610),true);
  assert.equal(social.seeking(611),false);
  social.model.bind(j.id,612);
  next.inventory.push({wcid:612,guid:801,flags:2});
  next.tick(923000);
  assert.equal(social.seeking(),false);
  assert.equal(social.lootTask(),true);
  c.detach();next.c.detach();
});

test("a dormant request leaves direction and challenge checks available until the player finds a lead",()=>{
  for (const mode of ["stale","wanted","prey","lead","second","supplies","loss","penalty"]) {
    for (const chance of [false,true]) {
      const f=chance?paidField(0,10,{39:{name:"39",level:38,distance:39,flags:20,wcid:775}}):progressPair();
      const {memory:m,now,c,h,step}=f;
      if (!chance) longLevel(f);
      for (let i=1;i<=2;i++) {
        const job={id:"unknown-"+i,start:10,at:30,status:"open",prey:[],wanted:[],found:[]};
        m.discovery.jobs[job.id]=job;
        if (mode==="wanted" || mode==="second" && i===2) job.wanted.push(72);
        if (mode==="prey") job.prey.push(73);
        if (mode==="lead") job.lead=74;
      }
      if (mode==="supplies") c.pack=()=>({free:16,kitUses:5});
      if (mode==="loss") m.lossAt=now-1000;
      if (mode==="penalty") h.TryGetVitae=()=>.94;
      step(now);
      assert.equal(c.interactions.model.active().length,2);
      assert.equal(!!(chance?c.goal?.challenge:c.goal?.freshHeading),mode==="stale",mode+" "+chance);
      c.detach();
    }
  }
});

test("a voluntary test of an unidentified contact needs separation on both sides",()=>{
  for (const mode of ["alone","behind","around target","following","late","gone","identified","defence",
      "different attacker","distant","bystander"]) {
    const rows={}, f=scene(rows);
    const {c,h,combat,ids,tick}=f;
    h.snap.pose.x=80;
    tick(1000);
    h.snap.pose.x=96;
    rows[1]={name:"1",flags:20,wcid:401,distance:4};
    tick(1600);
    assert.ok(ids.includes(1));
    if (!["alone","late"].includes(mode)) {
      rows[2]={name:"2",flags:20,player:mode==="bystander",wcid:402,
        distance:mode==="behind"?-16:mode==="distant"?28:21};
      if (mode==="following") {
        rows[3]={name:"3",flags:20,wcid:403,distance:16,level:30};
        rows[4]={name:"4",flags:20,wcid:404,distance:19};
      }
    }
    tick(4400);
    if (mode==="late") rows[2]={name:"2",flags:20,wcid:402,distance:16};
    if (mode==="gone") delete rows[2];
    if (mode==="identified") rows[1].level=c.stats.level;
    if (mode==="defence") combat.attacker=1;
    if (mode==="different attacker") combat.attacker=2;
    tick(4900);
    const expected=["alone","distant","bystander","gone","identified","defence"].includes(mode);
    assert.equal(combat.allowTarget(1,4),expected,mode);
    assert.equal(f.retreated(),false);
    c.detach();
  }
});

test("close defence can finish a productive exchange when a different attacker takes the next swing",()=>{
  for (const mode of ["steady","chip","unpaid","unfamiliar","miss","retreat","no attack","ambiguous",
      "new arrival","expensive","accumulated","health debit","loss","low health","low stamina","stamina debit",
      "high","blocked","unassessed","beyond reach","old hit","long","changed mode","other","no contact",
      "interrupted","recheck","cool","changed level","penalty","no defence","recovered","sustained"]) {
    const foe=(i,d)=>({name:String(i),flags:20,wcid:600+i,level:18,distance:d});
    const rows={1:foe(1,2),2:foe(2,3),3:foe(3,6)};
    const f=scene(rows);
    const {c,combat,tick,h,memory:m,events}=f,study=c.encounters;
    combat.mode=2;
    const event=p=>study.event({kind:K.COMBAT_EVENT,text:JSON.stringify(p)});
    const attack=(id,n)=>event({type:"damageTaken",attackerName:String(id),damage:n});
    const evade=id=>event({type:"evadedAttacker",attackerName:String(id)});
    const strike=id=>event({type:"damageDealt",defenderName:String(id),damage:5});
    for (const guid of [2,3]) {
      if (guid===3 && mode==="unfamiliar") continue;
      c.now=guid*2500;
      const actor={...rows[guid],guid,at:c.now};
      study.begin();study.see(actor,String(guid));study.track(actor);
      if (mode==="expensive" && guid===2) attack(guid,17);
      else if (mode!=="no contact") evade(guid);
      strike(guid);
      c.now+=2000;
      if (mode==="retreat" && guid===3) study.finish("retreats");
      else {
        study.kill(guid,1);
        if (mode!=="unpaid") study.award({wcid:actor.wcid,gain:388});
      }
    }
    if (mode==="ambiguous") rows[3].name="1";
    if (mode==="blocked") m.cooldown["risk:603"]=30000;
    if (mode==="high") rows[2].level=37;
    if (mode==="unassessed") delete rows[3].level;
    if (mode==="changed level") rows[3].level=16;
    if (mode==="penalty") h.TryGetVitae=()=>.6;
    combat.attacker=combat.locked=1;
    tick(10000);
    assert.equal(combat.allowTarget(1,2),true,mode);
    if (mode!=="no defence") evade(1);
    if (mode!=="miss") strike(1);
    if (mode==="chip" || mode==="recheck") attack(3,2);
    if (mode==="loss") attack(2,6);
    if (mode==="accumulated") {attack(2,3);attack(3,3);}
    if (mode==="health debit") study.event({kind:K.VITAL_HEALTH,f32:100,u32:94,u32b:100});
    if (mode==="stamina debit") study.event({kind:K.VITAL_STAMINA,f32:100,u32:70,u32b:100});
    if (mode==="low health") c.stats.vitals[1].current=84;
    if (mode==="low stamina") c.stats.vitals[3].current=56;
    if (mode==="beyond reach") rows[1].distance=6;
    if (mode==="new arrival") rows[4]=foe(4,14);
    if (mode==="long") {
      tick(17500);
      strike(1);
    }
    if (mode==="sustained") {
      tick(13500);
      strike(1);
    }
    if (mode==="recovered") {
      c.stats.vitals[1].current=94;
      tick(10500);
      c.stats.vitals[1].current=100;
    }
    if (mode==="changed mode") combat.mode=4;
    if (mode==="other") combat.locked=2;
    if (mode==="cool") m.cooldown["risk:601"]=33000;
    if (mode==="interrupted") m.pending={kind:"heal",sent:10900,item:11,vital:1,before:100,count:1};
    combat.attacker=mode==="no attack"?undefined:2;
    tick(mode==="long"?18000:["old hit","sustained"].includes(mode)?14000:11000);
    const keep=["steady","chip","unpaid","recheck","sustained"].includes(mode);
    assert.equal(combat.allowTarget(1,rows[1].distance),keep,mode);
    assert.equal(combat.allowTarget(1,rows[1].distance),keep,mode);
    assert.equal(events.filter(e=>e.type==="defence-focus").length,keep?1:0,mode);
    if (mode==="recheck") {
      attack(3,5);
      tick(11500);
      assert.equal(combat.allowTarget(1,2),false);
    }
    c.detach();
  }
});

test("mild recovery lets a dry walk favor new ground after a priced refusal without expanding combat",()=>{
  for (const mode of ["dry","one","more","serious","current danger","loss","fresh","short","unknown",
      "near","hazard","unreadable","injured","tired","supplies","alone","busy","other","pressure"]) {
    const rows={1:{name:"1",flags:20,wcid:318,distance:19,level:10}};
    const f=progressPair(0,rows),{memory:m,c,combat,h,now,step}=f;
    longLevel(f);
    let value=mode==="more"?.94:mode==="serious"?.8:mode==="one"?.99:.95;
    h.TryGetVitae=()=>value;
    m.metrics.lastXpMs=now-(mode==="short"?12000:150000);
    m.recentDeaths=[now-(mode==="fresh"?400000:760000)];
    m.sites={};
    if (mode==="current danger") m.danger[tile(h.snap.pose)]=now+10000;
    if (mode==="loss") m.lossAt=now-120000;
    if (mode==="near") rows[1].distance=9;
    if (mode==="unknown") rows[2]={name:"2",flags:20,wcid:800,distance:35};
    if (mode==="other" || mode==="hazard") rows[2]={name:"2",flags:20,wcid:800,distance:36,
      level:mode==="hazard"?50:27};
    if (mode==="alone") delete rows[1];
    if (mode==="injured") c.stats.vitals[1].current=92;
    if (mode==="tired") c.stats.vitals[3].current=77;
    if (mode==="supplies") c.pack=()=>({free:16,kitUses:5});
    if (mode==="pressure") combat.attacker=1;
    if (mode==="busy") c.interactions.seeking=()=>true;
    if (mode==="unreadable") {f.tick(now-5000);value=null;}
    step(now);
    const permitted=mode==="dry" || mode==="one";
    assert.equal(!!c.goal?.recoveryHeading,permitted,mode);
    if (permitted) {
      assert.ok(c.goal.freshHeading);
      assert.equal(c.goal.kind,"scout");
      assert.equal(combat.allowTarget(1,19),false);
      assert.equal(c.interactions.model.beyondRecovery(26),true);
      assert.equal(m.discovery.outing,undefined);
    }
    c.detach();
  }
});

test("an appraised stamina kit refills its own pool and cannot stand in for emergency health",()=>{
  for (const mode of ["stamina","numeric","health","unknown","undisclosed","mana","depleted","protected",
      "tired","full","injured","low both","refused","no charge","no rise","ordinary"]) {
    const tool={guid:93,wcid:44,flags:0x10000,itemType:0x400000,stackSize:1,equipMask:0};
    const f=scene({},[tool]),{c,h,memory:m,step}=f;
    let charges=mode==="depleted"?0:16,boost=mode==="health"?2:mode==="mana"?6:
      mode==="unknown"?88:mode==="undisclosed"?undefined:4;
    const hp=c.stats.vitals[1],st=c.stats.vitals[3],calls=[];
    hp.current=["injured","health","low both","mana","unknown","undisclosed"].includes(mode)?69:100;
    st.current=mode==="tired"?6:mode==="full" || mode==="injured"?100:40;
    if (mode==="ordinary") {tool.flags=0x8000;tool.itemType=32;tool.stackSize=2;}
    h.GetPlayerId=()=>91;
    h.TryGetObjectIntProperty=(g,k)=>k===1?tool.itemType:k===92?charges:undefined;
    h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{
      ints:mode==="numeric"?{89:3,92:16}:{BoosterEnum:boost,Structure:16,BoostValue:12},
      floats:mode==="ordinary"?{}:{HealkitMod:1.5},bools:{Retained:mode==="protected"}}});
    h.UseItemOnTarget=(id,who)=>{calls.push([id,who]);return true;};
    h.UseObject=id=>{calls.push([id]);return true;};
    step(1000);
    const health=["health","undisclosed"].includes(mode);
    assert.equal(c.pack().kitUses,health?16:0,mode);
    const expected=health || ["stamina","numeric","refused","no charge","no rise","ordinary"].includes(mode);
    assert.deepEqual(calls,expected?[mode==="ordinary"?[93]:[93,91]]:[],mode);
    if (expected) {
      assert.equal(m.pending.vital,health?1:3,mode);
      assert.equal(m.pending.kit,mode!=="ordinary",mode);
      if (mode==="refused") m.pending.refused=true;
      if (mode!=="no charge") {charges--;tool.stackSize--;}
      if (health) hp.current=90;
      else if (mode!=="no rise") st.current=75;
      step(1500);
      const ok=!["refused","no charge","no rise"].includes(mode);
      assert.equal(f.events.some(e=>e.type==="confirmed" && e.kind==="heal"),ok,mode);
    }
    c.detach();
  }
});

test("a new kit receipt needs one use from the right tool and a gain in the intended vital",()=>{
  const order={kind:"heal",item:35,toolWcid:52,kit:true,vital:3,before:20,count:5};
  const tool={guid:35,wcid:52,role:"stamina",targetedKit:true,charges:4};
  const stats={vitals:{1:{current:100},3:{current:50}}};
  const check=(p,entry)=>receipt({...order,...p},entry?[entry]:[],new Map([[35,entry]]),stats);
  assert.equal(check({},tool),true);
  for (const patch of [{interrupted:true},{refused:true},{errorCode:4},{count:6},{vital:1},{before:51}])
    assert.equal(check(patch,tool),false);
  for (const patch of [{wcid:56},{role:"kit"},{targetedKit:false},{charges:2},{charges:5}])
    assert.equal(check({},{...tool,...patch}),false);
  assert.equal(check({}),false);
  assert.equal(check({count:1}),true);
  assert.equal(check({count:1},{...tool,charges:0,targetedKit:false,role:undefined}),true);
});

test("stamina charges count toward stamina stock while emergency health kits retain purchase priority",()=>{
  const stock={guid:301,wcid:201,itemType:128,stackSize:1,targetedKit:true,role:"stamina",charges:8};
  const v={vendorGuid:691,sellMultiplier:1,alternateCurrencyWcid:0,items:[]},offers=new Map();
  for (let i=1;i<=2;i++) {
    const item={itemGuid:100+i,wcid:80+i,itemType:128,stackSize:1,value:2};
    v.items.push(item);
    offers.set(item.itemGuid,{...item,role:i===1?"stamina":"kit",targetedKit:true,charges:12});
  }
  const buy=(stock=[])=>trade(v,undefined,stock,new Map(stock.map(i=>[i.guid,i])),
    new Set(),1000,offers,10);
  assert.equal(buy().item,102);
  assert.equal(buy([stock]).item,102);
  v.items.pop();
  assert.equal(buy([stock]),undefined);
  assert.equal(buy([{...stock,charges:1}]).item,101);
  offers.get(101).charges=0;
  assert.equal(buy(),undefined);
});

function freeExplorer(penalty=0,rows={}) {
  const f=progressPair(0,rows),{h,memory:m,now}=f;
  m.sites={};
  m.metrics.lastXpMs=now-240000;
  delete m.discovery.smaller;
  h.TryGetVitae=()=>1-penalty/100;
  m.bearing=Math.PI;
  return f;
}

test("a free scout crosses familiar ground toward the nearest unknown landblock without a kill streak",()=>{
  for (const penalty of [0,4,12]) {
    const f=freeExplorer(penalty),{h,step,now,memory:m,c}=f;
    const visited=m.discovery.blocks.count;
    const start=h.snap.pose.objCellId>>>16;
    step(now);
    const g=c.goal;
    assert.equal(g.kind,"scout");
    assert.equal(g.frontier?.block,start+256);
    assert.ok(g.x>h.snap.pose.x);
    assert.equal(g.objCellId>>>16,start);
    assert.equal(m.discovery.blocks.count,visited);
    assert.equal(m.discovery.outing,undefined);
    c.finish("success");
    Object.assign(h.snap.pose,{x:180});
    step(now+6000);
    assert.equal(c.goal.frontier.block,start+256);
    assert.equal(c.goal.objCellId>>>16,start+256);
    assert.ok(c.goal.frontier.crossing);
    assert.equal(m.discovery.blocks.count,visited);
    const target=c.goal;
    c.finish("success");
    Object.assign(h.snap.pose,{x:target.x,y:target.y,objCellId:target.objCellId});
    step(now+12000);
    assert.equal(m.discovery.blocks.count,visited+1);
    assert.notEqual(c.goal?.frontier?.block,start+256);
    c.detach();
  }
});

test("a free scout abandons a blocked frontier without crediting a visit or snapping back",()=>{
  const f=freeExplorer(),{step,now,memory:m,c}=f;
  const n=m.discovery.blocks.count;
  step(now);
  const first=c.goal.frontier.block;
  c.finish("blocked");
  step(now+80000);
  assert.ok(c.goal.frontier);
  assert.notEqual(first,c.goal.frontier.block);
  assert.equal(m.discovery.blocks.count,n);
  c.detach();
});

test("fresh land does not displace survival, an actual target, a return, or a task",()=>{
  for (const mode of ["attack","injured","loss","died","serious","danger","quest","peer","tired","travel"]) {
    const rows=mode==="peer"?{1:{name:"1",flags:20,wcid:780,distance:20,level:26}}:{};
    const {step,now,memory:m,c,combat,pose}=freeExplorer(mode==="serious"?20:0,rows);
    if (mode==="attack") combat.attacker=1;
    if (mode==="injured") c.stats.vitals[1].current=68;
    if (mode==="tired") c.stats.vitals[3].current=28;
    if (mode==="loss") m.lossAt=now-30000;
    if (mode==="died") m.recentDeaths=[now-50000];
    if (mode==="danger") m.danger[tile(pose)]=now+60000;
    if (mode==="quest") c.interactions.seeking=()=>true;
    if (mode==="travel") m.discovery.outing={start:now-9000,home:{...pose,x:25},back:true,radius:300};
    step(now);
    assert.equal(c.goal?.frontier,undefined,mode);
    c.detach();
  }
});

function stoneScene(distance=2) {
  const rows={};
  const f=scene(rows), {memory:m,h,c:{bot}}=f;
  f.c.detach();
  bot.kernel.status={looted:0};
  let event,tick;
  Object.assign(h,{onTick:fn=>tick=fn,onEvent:fn=>event=fn,GetPlayerId:()=>91,
    TryGetPlayerStats:()=>({...f.c.stats,totalXp:0,unspentXp:0})});
  m.elapsed=800000;
  const c=installController(bot,{memory:m});
  // Bootstrap the sheet before the first sighting. Each test sets the
  // flags, competing goals and previous home before the live survey.
  tick();
  rows[7]={name:"any label",itemType:0x10000000,flags:0x4004,wcid:7841,distance};
  const step=ms=>{m.elapsed=ms; c.observe(); bot.kernel.aux.slots[0].tick();};
  const confirm=(u32b=7,text="You have attuned your spirit to this Lifestone. You will resurrect here after you die.")=>
    event({kind:K.CHAT_RECEIVED,u32:7,u32b,text});
  return {...f,c,rows,step,event,confirm};
}

test("a fixed lifestone can carry attackable even before the item type arrives",()=>{
  for (const mode of ["untyped","typed","creature","ambiguous","player","bind","portal","hidden"]) {
    const {step,h,rows,c,calls,memory:m}=stoneScene();
    rows[7].flags|=16;
    if (mode!=="typed") h.TryGetObjectIntProperty=()=>mode==="creature"?16:undefined;
    if (mode==="ambiguous") rows[7].flags&=~4;
    if (mode==="player") rows[7].flags|=8;
    if (mode==="bind") rows[7].flags|=0x08000000;
    if (mode==="portal") rows[7].flags|=0x40000;
    if (mode==="hidden") rows[7].flags|=0x80;
    step(800000);
    assert.deepEqual(calls,["untyped","typed"].includes(mode)?[["use",7]]:[],mode);
    assert.equal(m.sanctuary,undefined);
    c.dispose();
  }
});

test("a fresh visible lifestone can replace a distant binding only after a personal confirmation",()=>{
  for (const mode of ["first","distant","ordinary chat","click","refusal","conflict","interrupted","stale","moved","travel"]) {
    const {step,memory:m,rows,c,h,event,calls,confirm}=stoneScene(38);
    const old=mode==="first"?undefined:m.sanctuary={...h.snap.pose,wcid:rows[7].wcid,x:850,at:100000};
    step(800000);
    assert.equal(c.goal.kind,"attune",mode);
    assert.equal(calls.length,0);
    confirm();
    Object.assign(h.snap.pose,{x:46});
    rows[7].distance=2;
    step(807000);
    assert.deepEqual(calls,[["use",7]],mode);
    assert.equal(m.pending.kind,"attune");
    assert.equal(m.sanctuary,old);
    event({kind:K.USE_DONE});
    if (mode==="refusal") event({kind:K.USE_FAILED,u32:123});
    if (mode==="conflict") rows[7].wcid++;
    if (mode==="interrupted") m.pending.interrupted=true;
    if (mode==="moved") h.snap.pose.x+=20;
    if (mode==="travel") c.arrived(h.snap.pose.objCellId);
    if (mode==="stale") m.elapsed+=12000;
    if (mode!=="click") confirm(mode==="ordinary chat"?3:7);
    step(mode==="stale"?820000:807600);
    if (mode==="first" || mode==="distant") {
      assert.equal(m.sanctuary.wcid,7841);
      assert.equal(m.sanctuary.x,48);
      assert.equal(m.sanctuary.guid,undefined);
      assert.equal(m.pending?.kind,undefined);
      c.finish("interrupted");
      step(1200000);
      assert.equal(calls.length,1);
    } else {
      assert.equal(m.sanctuary,old,mode);
      step(821000);
      assert.equal(m.sanctuary,old,mode);
    }
    c.dispose();
  }
});

test("attunement accepts exposure but rejects misleading names, current homes, bind stones and replaced objects",()=>{
  for (const mode of ["name","type","bind","player","current","near","recent","denied","unclear","danger","hurt","busy",
      "combat","crowd","distant","changed","incoming","no route"]) {
    const {step,memory:m,rows,c,h,calls,combat}=stoneScene(["changed","incoming"].includes(mode)?23:2);
    if (mode==="name") {rows[7].flags=4;rows[7].name="Lifestone";}
    if (mode==="type") rows[7].itemType=16;
    if (mode==="bind") rows[7].flags|=0x08000000;
    if (mode==="player") rows[7].player=true;
    if (["current","near","recent"].includes(mode))
      m.sanctuary={...h.snap.pose,wcid:9000,x:mode==="current"?12:mode==="near"?45:600,at:mode==="recent"?792000:5000};
    if (mode==="denied") h.CanUseObject=()=>false;
    if (mode==="unclear") rows[7].wcid=0;
    if (mode==="danger") m.danger[tile(h.snap.pose)]=900000;
    if (mode==="hurt") c.stats.vitals[1].current=55;
    if (mode==="busy") c.interactions.seeking=()=>true;
    if (mode==="combat") combat.attacker=1;
    if (mode==="crowd") rows[3]={name:"3",flags:20,wcid:300,distance:26,level:10};
    if (mode==="distant") rows[7].distance=130;
    if (mode==="no route") rows[4]={flags:0x40000,wcid:880,distance:1};
    step(800000);
    if (mode==="changed" || mode==="incoming") {
      assert.equal(c.goal.kind,"attune");
      h.snap.pose.x+=21;
      rows[7].distance=2;
      if (mode==="changed") rows[7].flags=0;
      else combat.attacker=3;
      step(804000);
    }
    const reached=["near","recent","danger","hurt","busy","combat","crowd","incoming"].includes(mode);
    assert.equal(calls.filter(a=>a[0]==="use" && a[1]===7).length,Number(reached),mode);
    assert.equal(m.pending?.kind==="attune",reached,mode);
    c.dispose();
  }
});

function searchField(penalty=0,d=450) {
  const rows={};
  const f=freeExplorer(penalty,rows),{h,now,pose,memory:m,c}=f;
  const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
  const p=worldToOutdoorCell(x-d,y,pose.z);
  const record={objCellId:p.lb,x:p.x,y:p.y,z:1,min:0,max:0,at:now-900000};
  const key="portal:371:"+tile(record);
  h.RecallToLifestone=()=>true;
  h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:10}}});
  m.progress=now;
  m.portalFacts={[key]:{wcid:371,at:record.at}};
  m.discovery.openings={[key]:record};
  const visible=(distance=23)=>rows[81]={flags:0x40000,itemType:65536,wcid:371,distance};
  const view=(time=now)=>{m.elapsed=time;f.tick(time);};
  return {...f,rows,key,record,visible,view};
}

test("a free traveller can appraise and try an actual entrance without a sequence of weak kills",()=>{
  for (const mode of ["clear","mild","worse","stale","death","short","tired","recall","restricted","missing",
      "quest","enemy","bad","hold","moved","reset"]) {
    const f=searchField(mode==="worse"?6:mode==="mild" || mode==="stale"?5:0);
    const {h,step,c,memory:m,rows,now,visible,calls}=f;
    visible();
    if (mode==="stale") {f.tick(now-6000);h.TryGetVitae=()=>null;}
    if (mode==="death") m.recentDeaths=[now-240000];
    if (mode==="short") c.pack=()=>({kitUses:4,free:20});
    if (mode==="tired") c.stats.vitals[3].current=73;
    if (mode==="recall") m.cooldown.recall=now+60000;
    if (mode==="restricted") h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:60}}});
    if (mode==="missing") h.TryGetObjectAppraisal=()=>null;
    if (mode==="quest") h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{strings:{QuestRestriction:"proof"}}});
    if (mode==="enemy") rows[14]={flags:20,wcid:120,distance:33,level:8};
    if (mode==="bad") m.lossAt=now-30000;
    if (mode==="hold") m.cooldown.untriedPortal=now+10000;
    step(now);
    const valid=["clear","mild","moved","reset"].includes(mode);
    assert.equal(c.goal?.kind==="portal",valid,mode);
    if (valid) {
      assert.equal(c.goal.untried,true);
      if (mode==="moved") rows[81].wcid=878;
      if (mode==="reset") h.TryGetVitae=()=>.9;
      step(now+5000);
      assert.equal(c.goal?.kind==="portal",!["moved","reset"].includes(mode),mode);
      assert.equal(calls.length,0);
      assert.equal(Object.keys(m.portals).length,0);
    }
    c.detach();
  }
});

test("an old appraisal gives a direction only until a local search finds the same portal again",()=>{
  for (const mode of ["approach","dry","unknown","denied","wrong","distant","failing","danger","cooldown",
      "costly","stale","too strong","penalty","lost","changed","late"]) {
    const f=searchField(mode==="penalty"?12:1,mode==="distant"?3200:450);
    const {c,h,now,step,key,record,memory:m,calls}=f;
    if (mode==="unknown") delete m.portalFacts[key];
    if (mode==="denied") m.portalDenials={[key]:{at:now-30000}};
    if (mode==="wrong") m.portalFacts[key].wcid=300;
    if (mode==="failing") m.places[key]={failures:1,outcome:"unconfirmed"};
    if (mode==="danger") m.danger[tile(record)]=now+100000;
    if (mode==="cooldown") m.cooldown["seek:"+key]=now+100000;
    if (mode==="costly") c.pack=()=>({kitUses:3,free:20});
    if (mode==="stale") record.at=m.portalFacts[key].at=now-100000000;
    if (mode==="too strong") record.min=m.portalFacts[key].min=80;
    if (mode==="lost") m.lossAt=now-10000;
    if (mode==="dry") m.discovery.blocks.last=now-100;
    step(now);
    const seek=["approach","dry","changed","late"].includes(mode);
    assert.equal(c.goal?.frontier?.entrance,seek?key:undefined,mode);
    if (seek) {
      assert.equal(c.goal.kind,"scout");
      assert.ok(c.goal.x<h.snap.pose.x);
      assert.equal(c.goal.guid,undefined);
      c.finish("success");
      if (mode==="changed") m.portalFacts[key].requiresQuest=true;
      step(now+(mode==="late"?95000:6000));
      assert.equal(c.goal?.frontier?.entrance,["late","changed"].includes(mode)?undefined:key,mode);
    }
    assert.equal(calls.length,0);
    assert.equal(Object.keys(m.portals).length,0);
    c.detach();
  }
});

function revisitableField() {
  const f=searchField(0,600),{memory:m,now,record,key,c,pose}=f;
  const visit={reason:"returned",at:now-2400000,paid:15,xp:22500,level:m.level-1,inside:480000,
    duration:600000,lowHp:94,risk:false,baseline:3900,rate:2250};
  const prior=m.portals[key]={cell:0x31890103,from:record,wcid:371,life:0,at:visit.at-480000,visit};
  m.metrics.deaths=1;
  m.recentDeaths=[now-1200000];
  const view=c.voyages;
  c.now=now-300000;
  view.arrived(null,pose.objCellId);
  view.observe(pose,1,1,true);
  c.now=now-120000;
  view.paid({wcid:555,pose,gain:5000});
  c.now=now;
  const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
  const track=Array.from({length:10},(_,i)=>({xy:[x+i*18,y],at:now-27000+i*3000}));
  return {...f,visit,prior,track};
}

test("a previously safe interior can earn another survey when returns outside fall, including its approach",()=>{
  for (const mode of ["good","faster","route cost","no pace","fresh","few","shallow","depleted","risk","refund",
      "warning","death in site","death nearby","too old","moved","diverged","failed","refusal","bad arrival"]) {
    const {c,pose,now,key,memory:m,visit,prior,record,track}=revisitableField();
    const v=c.voyages;
    assert.equal(v.profitable(key),false);
    if (mode==="faster") v.paid({wcid:64,pose,gain:7200});
    if (mode==="route cost") v.paid({wcid:64,pose,gain:4100});
    if (mode==="no pace") track.length=0;
    if (mode==="fresh") m.recentDeaths=[now-20000];
    if (mode==="few") visit.paid=3;
    if (mode==="shallow") visit.inside=20000;
    if (mode==="depleted") visit.lowHp=38;
    if (mode==="risk") visit.risk=true;
    if (mode==="refund") visit.reason="recovery";
    if (mode==="warning") m.danger[prior.cell]=now+30000;
    if (mode==="death in site") m.deathSite={...pose,objCellId:prior.cell+4};
    if (mode==="death nearby") m.deathSite={...record,x:record.x+31};
    if (mode==="too old") visit.at=now-86400001;
    if (mode==="moved") prior.from={...record,x:record.x+48};
    if (mode==="diverged") visit.level=5;
    if (mode==="failed") m.places[key]={failures:1,streak:1,outcome:"blocked"};
    if (mode==="refusal") m.portalDenials={[key]:{at:now-600}};
    if (mode==="bad arrival") prior.cell=pose.objCellId;
    const lead=v.direction(pose,track,c.interactions.model.eligibleOpening);
    assert.equal(lead?.key,mode==="good"?key:undefined,mode);
    if (mode==="good") {
      assert.ok(lead.repeat);
      assert.equal(lead.guid,undefined);
      assert.equal(m.portals[key].visit,visit);
      v.caution();
      assert.equal(v.direction(pose,track,c.interactions.model.eligibleOpening),undefined);
    }
    if (mode==="route cost") assert.ok(v.repeatable(key,record,0));
    c.detach();
  }
});

test("a measured visit charges the preceding outdoor search only to the entrance it reached",()=>{
  for (const mode of ["found","other","retreat","missed"]) {
    const {memory:m,c,now,pose,key,step,record,events}=searchField(0);
    step(now);
    assert.equal(c.goal.frontier.entrance,key);
    c.finish("success");
    if (mode==="retreat") c.voyages.caution();
    c.now=now+89000;
    c.goal={...record,kind:"portal",guid:123,wcid:371,key:mode==="other"?"portal:372:2,3":key,
      start:now+82000,contactAt:mode==="missed"?undefined:c.now-500};
    c.arrived(0x31890103);
    const event=events.find(e=>e.type==="interior-start");
    assert.equal(event?.travel,mode==="missed"?undefined:mode==="found"?89000:7000,mode);
    assert.equal(c.voyages.direction(pose,[],()=>true),undefined);
    assert.equal(m.portals[key]?.visit,undefined);
    c.detach();
  }
});

test("repeated free scout steps add occupied blocks even with an old bearing and no rewards",()=>{
  const f=freeExplorer(3),{memory:m,step,now,c,h}=f;
  const start=m.discovery.blocks.count;
  const next=new Set(), origin=worldXY(h.snap.pose.objCellId,h.snap.pose.x,h.snap.pose.y);
  let fresh=0,previous=start,metres=0;
  for (let i=0;i<64;i++) {
    step(now+i*6000);
    const g=c.goal;
    assert.equal(g.kind,"scout");
    assert.ok(g.frontier);
    if (m.discovery.blocks.count>previous) {
      fresh++;
      next.add(h.snap.pose.objCellId>>>16);
      assert.equal(next.size,fresh);
    }
    assert.equal(m.discovery.blocks.count,start+fresh);
    previous=m.discovery.blocks.count;
    metres+=g.distance;
    assert.ok(g.distance<=54.0001);
    Object.assign(h.snap.pose,{objCellId:g.objCellId,x:g.x,y:g.y});
    c.finish("success");
  }
  assert.ok(fresh>=10,JSON.stringify({fresh,metres}));
  const [x,y]=worldXY(h.snap.pose.objCellId,h.snap.pose.x,h.snap.pose.y);
  const travel=Math.hypot(x-origin[0],y-origin[1]);
  assert.ok(travel>.25*metres,JSON.stringify({fresh,metres,travel}));
  assert.equal(m.discovery.outing,undefined);
  c.detach();
});

test("the player can reacquire a former entrance locally and include the walk in the new visit",()=>{
  const f=revisitableField(), {now,pose,record,memory:m,c,view,visible,step,h,calls,events,key,track}=f;
  assert.ok(c.voyages.direction(pose,track,c.interactions.model.eligibleOpening)?.repeat);
  Object.assign(pose,{...record,x:record.x-20});
  visible(20);
  step(now+110000);
  assert.equal(c.goal?.kind,"portal");
  assert.equal(c.goal?.repeatVisit,true);
  assert.equal(c.goal?.key,key);
  assert.equal(calls.length,0);
  pose.x=record.x-1;
  f.rows[81].distance=1;
  view(now+114000);
  assert.ok(c.observeContact());
  c.arrived(0x31890103);
  assert.equal(m.portals[key].life,1);
  const e=events.find(e=>e.type==="interior-start");
  assert.equal(e.travel,114000);
  assert.ok(m.cooldown.untriedPortal>c.now);
  assert.equal(m.portals[key].visit,undefined);
  c.detach();
});

test("an optional lifestone walk cannot outrank a clear step through a wall, a cliff or open sea",async()=>{
  const {fieldRoutes}=await import("../rynth/cybernetic/terrain.js");
  const {rememberSeaBlock}=await import("../app/terrain_water.js");
  const pose={objCellId:0x32120001,x:177,y:91,z:2};
  const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
  const stone={...pose,kind:"attune",guid:9,objCellId:0x33120001,x:21,distance:36};
  const step={...pose,kind:"scout",x:141,distance:36};
  const session={};
  assert.deepEqual(fieldRoutes([stone,step],pose,null,[],null,{},session),[stone,step]);
  assert.deepEqual(fieldRoutes([stone,step],pose,null,[[[x+11,y-10],[x+11,y+10]]]),[step]);
  assert.deepEqual(fieldRoutes([stone,step],pose,u=>Math.max(0,10*(u-x-11))),[step]);
  rememberSeaBlock(session,0x33120000,Array(81).fill(17));
  assert.deepEqual(fieldRoutes([stone,step],pose,null,[],null,{},session),[step]);
});

test("a long gap between gains cannot bypass access, appraisal, retreat or recall checks on a portal survey",()=>{
  for (const mode of ["clear","unreadable","strong","enemy","cooldown","retreat","poor","tired","stone"]) {
    const f=searchField(),{step,memory:m,c,h,rows,visible,now}=f;
    visible(2);
    m.progress=now-420000;
    // A rejected portal cannot become eligible just because all the
    // local scouting alternatives are cooling down.
    for (let i=0;i<12;i++) m.cooldown["scout:"+tile(f.at(54*Math.cos(i*Math.PI/6),54*Math.sin(i*Math.PI/6)))]=now+5000;
    for (let i=0;i<12;i++) m.cooldown["scout:"+tile(f.at(36*Math.cos(i*Math.PI/6),36*Math.sin(i*Math.PI/6)))]=now+5000;
    if (mode==="unreadable") h.TryGetObjectAppraisal=()=>null;
    if (mode==="strong") h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:99}}});
    if (mode==="enemy") rows[12]={flags:20,distance:25,level:43,wcid:330};
    if (mode==="cooldown") m.cooldown.untriedPortal=now+40000;
    if (mode==="retreat") m.cooldown.surveyPortal=now+70000;
    if (mode==="poor") c.pack=()=>({free:12,kitUses:2});
    if (mode==="tired") c.stats.vitals[3].current=77;
    if (mode==="stone") m.cooldown.recall=now+120000;
    step(now);
    assert.equal(c.goal?.kind==="portal",mode==="clear",mode);
    c.detach();
  }
});

function paidRooms(mode="quiet") {
  const f=interior(), {pose,now,c,memory:m,tick}=f;
  const first={...pose};
  function reward(t) {
    tick(now+t);
    c.award({pose:{...pose},wcid:84131,creatureLevel:13,gain:mode==="slow"?5:900});
  }
  reward(10000);
  reward(20000);
  if (mode!=="single pair") reward(30000);
  Object.assign(pose,{objCellId:first.objCellId+1,x:pose.x+12});
  reward(60000);
  reward(80000);
  reward(100000);
  if (mode==="single pair") reward(101000);
  m.progress=now+142000;
  c.now=m.elapsed=now+145000;
  return {...f,first};
}

test("a productive room earns one quiet check during this visit without prolonging a dry stay",()=>{
  const {c,pose,first,now}=paidRooms(), v=c.voyages;
  assert.deepEqual(v.paidRoom(pose,()=>true),first);
  assert.equal(v.paidRoom(pose,()=>false),undefined);
  v.checkedRoom();
  assert.equal(v.paidRoom(pose,()=>true),undefined);
  c.now=now+220000;
  assert.equal(v.leave(),"dry interior");
  assert.equal(v.paidRoom(pose,()=>true),undefined);
});

test("a paid room needs enough combat rewards, a real stay, separation and a better pace than outside",()=>{
  for (const mode of ["single pair","slow","unseen","danger","recent","early","late","retreat","lost","wrong cell"]) {
    const {c,pose,memory:m,first,now}=paidRooms(mode), v=c.voyages, id=first.objCellId;
    if (mode==="unseen") delete m.visits[id];
    if (mode==="danger") m.danger[id]=c.now+10000;
    if (mode==="recent") m.visits[id]=c.now-1000;
    if (mode==="early") c.now=now+125000;
    if (mode==="late") c.now=now+201000;
    if (mode==="retreat") v.caution();
    if (mode==="lost") c.arrived(0x43210133);
    if (mode==="wrong cell") pose.objCellId=0x43210133;
    assert.equal(v.paidRoom(pose,()=>true),undefined,mode);
  }
});

test("a quiet paid room check uses connected rooms and gives way to supplies or a live threat",async t=>{
  const old=globalThis.__hbSceneWasm;
  t.after(()=>{if(old===undefined) delete globalThis.__hbSceneWasm;else globalThis.__hbSceneWasm=old;});
  for (const mode of ["walk","depleted","new chest","blocked","risk","pressure","expiry"]) {
    const {pose,first,c,h,now,step,memory:m,rows}=paidRooms();
    const a=first.objCellId,b=pose.objCellId;
    globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[
      {cellId:a,cellOriginX:first.x,cellOriginY:first.y,cellOriginZ:first.z,takePortalCellIds:()=>[b]},
      {cellId:b,cellOriginX:pose.x,cellOriginY:pose.y,cellOriginZ:pose.z,takePortalCellIds:()=>mode==="blocked"?[]:[a]}
    ]};
    rows[22]={name:"Unfamiliar Chest",wcid:833,flags:21,itemType:512,distance:16};
    if (mode!=="new chest") m.places["open:833:"+b]={outcome:"unconfirmed",at:now+15000,
      failures:1,streak:1,success:0,cost:1500};
    if (mode==="depleted") c.pack=()=>({free:20,kitUses:4});
    if (mode==="risk") m.danger[a]=c.now+60000;
    step(now+145500);
    await new Promise(resolve=>setImmediate(resolve));
    step(now+146500);
    if (mode==="depleted" || mode==="new chest") {
      assert.equal(c.goal?.kind,"open",mode);
      continue;
    }
    const walk=["walk","pressure","expiry"].includes(mode);
    assert.equal(!!c.goal?.paidRoom,walk,mode);
    if (!walk) continue;
    assert.equal(c.goal.kind,"scout");
    assert.equal(c.goal.objCellId,a);
    assert.ok(!c.goal.guid);
    if (mode==="pressure") rows[40]={flags:20,wcid:6003,distance:4,level:44};
    if (mode==="walk") Object.assign(h.snap.pose,first);
    step(now+(mode==="expiry"?221000:147500));
    assert.ok(!c.goal?.paidRoom,mode);
  }
});

test("a paid room check does not restart on the same receipts after a fight elsewhere",()=>{
  const {c,pose,first,now}=paidRooms(), v=c.voyages;
  v.checkedRoom();
  for (let i=0;i<3;i++) {
    c.now=now+150000+i*8000;
    c.award({pose,wcid:9821,creatureLevel:14,gain:900});
  }
  c.now=now+210000;
  assert.equal(v.paidRoom(pose,()=>true),undefined);
  assert.notEqual(first.objCellId,pose.objCellId);
  assert.ok(!v.leave());
});

function quietCare() {
  const rows={}, inventory=[
    {guid:41,wcid:3030,itemType:0x8000,equipMask:0x1000000,validLocations:0x1000000},
    {guid:42,wcid:3090,itemType:32,equipMask:0,stackSize:2},
    {guid:43,wcid:3091,itemType:32,equipMask:0,stackSize:3}
  ];
  const f=scene(rows,inventory), {c,h,calls}=f;
  const state={mode:1,owner:null};
  c.stats.vitals[3].current=40;
  c.stats.vitals[5]={current:30,max:30};
  Object.assign(h,{
    TryGetKnownSpells:()=>[7325],
    TryGetSpellRecord:id=>({id,name:"Invented",isBeneficial:true,metaSpellType:3,baseMana:8,
      duration:0,isSelfTargeted:true,components:[],school:7}),
    TryGetObjectAppraisal:guid=>({guid,identifySuccess:true,properties:{ints:guid===41?{}:{89:guid===42?4:2,90:35}}}),
    GetPlayerId:()=>9,GetCurrentCombatMode:()=>state.mode,ChangeCombatMode:n=>{state.mode=n;},
    tryClaimCast:key=>!!(state.owner=key),castOwner:()=>state.owner,releaseCast:()=>{state.owner=null;},
    CastSpellAt:(id,spell)=>!!calls.push(["cast",id,spell]),
    WieldItem:()=>assert.fail(),UnwieldItem:()=>assert.fail()
  });
  const earned={attempts:3,success:3,restored:{vital:3,points:90,samples:3},forms:{0:3},blocked:{}};
  c.memory.magic.spells[7325]=earned;
  return {...f,state,rows,earned};
}

test("direct care can replace a stamina supply on a quiet turn only after observed success",()=>{
  for (const mode of ["quiet","unseen","threat","hurt","not enough mana","attack","rest","misfit","low","weak"]) {
    const {c,memory:m,step,rows,calls,combat,earned}=quietCare();
    if (mode==="unseen") delete m.magic.spells[7325];
    if (mode==="threat") rows[90]={flags:20,wcid:842,distance:39,level:2};
    if (mode==="hurt") c.stats.vitals[1].current=70;
    if (mode==="not enough mana") c.stats.vitals[5].current=4;
    if (mode==="attack") combat.attacker=90;
    if (mode==="misfit") earned.restored.vital=1;
    if (mode==="weak") earned.restored.points=6;
    if (mode==="low") c.stats.vitals[3].current=24;
    if (mode==="rest") {
      c.stats.vitals[3].current=30;
      c.now=17000; c.observe();
      c.stats.vitals[3].current=40;
    }
    step(20000);
    if (!["quiet","rest"].includes(mode)) {
      assert.ok(!m.practice,mode);
      assert.equal(m.pending.kind,"heal",mode);
      assert.equal(m.pending.item,mode==="hurt"?43:42,mode);
      continue;
    }
    assert.equal(m.practice?.boost,3,mode);
    step(20500); step(21000);
    assert.deepEqual(calls,[["cast",9,7325]],mode);
    c.practice.event({kind:K.VITAL_MANA,f32:30,u32:25,u32b:30});
    c.practice.event({kind:K.CHAT_RECEIVED,u32:7,u32b:7,text:"You cast Invented and restore 37 points of your stamina."});
    c.practice.event({kind:K.VITAL_STAMINA,f32:40,u32:77,u32b:100});
    c.stats.vitals[3].current=77;
    step(23000); step(24000);
    assert.deepEqual(earned.restored,{vital:3,points:127,samples:4});
    assert.equal(m.practice,undefined);
    assert.deepEqual(calls,[["cast",9,7325]]);
  }
});

test("direct care cancels when the quiet stop is no longer safe",()=>{
  const {memory:m,step,rows,calls}=quietCare();
  step(20000);
  assert.equal(m.practice.boost,3);
  rows[91]={flags:20,wcid:5312,distance:36,level:5};
  step(20500);
  assert.ok(!m.practice || m.practice.returning);
  assert.deepEqual(calls,[]);
  step(21500);
  assert.deepEqual(calls,[["use",42]]);
});

test("a full trail remembers recently visited indoor rooms across surveys and a restart",()=>{
  const f=scene({}), {c,h,memory:m,tick}=f;
  const a=0x81330124,b=a+1;
  for (let i=0;i<2048;i++) m.visits[i+",7"]=i+1;
  // A recent return to an early key must also survive.
  m.visits["0,7"]=90000;
  h.snap.pose.objCellId=a;
  tick(100000);
  const first=m.metrics.discoveries;
  assert.equal(Object.keys(m.visits).length,2048);
  assert.equal(m.visits[a],100001);
  assert.equal(m.visits["1,7"],undefined);
  h.snap.pose.objCellId=b;
  tick(131000);
  h.snap.pose.objCellId=a;
  tick(163000);
  assert.equal(m.metrics.discoveries,first+1);
  assert.equal(m.visits[b],131001);
  assert.equal(m.visits["0,7"],90000);
  assert.equal(m.visits["2,7"],undefined);
  const copy=scene({},[],JSON.parse(JSON.stringify(m)));
  copy.h.snap.pose.objCellId=b;
  copy.tick(196000);
  assert.equal(copy.memory.metrics.discoveries,first+1);
  assert.equal(copy.memory.visits[a],163001);
  assert.equal(copy.memory.visits[b],196001);
  assert.equal(Object.keys(copy.memory.visits).length,2048);
});

test("a newly paid room survives a full history of outdoor hunting sites",()=>{
  const f=scene({}),{c,memory:m}=f;
  for (let i=0;i<128;i++) m.sites[i+",3"]={at:i+1,xp:300,kills:1};
  const pose={x:10,y:2,z:1,objCellId:0x81400103};
  c.now=300000;
  c.award({wcid:452,pose,gain:900,creatureLevel:26});
  assert.equal(m.sites[pose.objCellId]?.xp,900);
  assert.equal(m.sites["0,3"],undefined);
  c.now+=5000;
  c.award({wcid:452,pose,gain:1250,creatureLevel:26});
  assert.equal(m.sites[pose.objCellId].xp,2150);
  assert.equal(m.sites[pose.objCellId].kills,2);
  assert.equal(Object.keys(m.sites).length,128);
});

test("bounded memories evict old observations ahead of recent low IDs and recently updated routes",()=>{
  const {memory:m,tick}=scene({});
  for (const [table,n] of [["types",512],["portals",128],["places",1024],["vendors",128]]) {
    m[table][1]={at:98000};
    m[table][2]={at:94000};
    for (let i=3;i<=n+1;i++) m[table][i]={at:1000+i};
  }
  tick(100000);
  for (const [table,n] of [["types",512],["portals",128],["places",1024],["vendors",128]]) {
    assert.equal(m[table][1]?.at,98000);
    assert.equal(m[table][2]?.at,94000);
    assert.equal(m[table][3],undefined);
    assert.equal(Object.keys(m[table]).length,n);
  }
});

function streetFailures(f,action,count=3,duration=16000) {
  const {c,h}=f, model=c.interactions.model, pose=h.snap.pose, start=pose.objCellId;
  for (let i=0;i<count;i++) {
    const g={...pose,kind:action,wcid:action==="talk"?410+i:undefined,key:"attempt"+i,start:310000+20000*i};
    c.now=g.start;
    model.selected(g);
    pose.objCellId=start+i+1;
    c.now+=duration;
    f.memory.metrics.discoveries++;
    model.outcome(g,"blocked");
  }
  c.now=400000;
}

test("a building shares its stalled errand budget across rooms and the street",()=>{
  for (const mode of ["stalled","short","one target","fresh","different","expired","door","item","transfer","XP","portal"]) {
    const f=scene({}), {memory:m,c,h}=f, model=c.interactions.model;
    h.snap.pose.objCellId=0x32120124;
    streetFailures(f,"talk",3,mode==="short"?9000:16000);
    const episodes=m.discovery.episodes;
    if (mode==="one target") for (const e of episodes) e.target=1;
    if (mode==="different") h.snap.pose.objCellId=0x33120124;
    if (mode==="expired") c.now+=301000;
    if (mode==="fresh") m.progress=335000;
    if (mode==="XP") m.metrics.lastXpMs=345000;
    if (mode==="door") episodes.push({at:390000,kind:"receipt",action:"door",ok:true});
    if (mode==="item") episodes.push({at:390000,kind:"acquired"});
    if (mode==="transfer") episodes.push({at:390000,kind:"transfer"});
    if (mode==="portal") episodes.push({at:390000,kind:"effect",action:"portal",result:"success"});
    const delayed=mode==="stalled" || mode==="door";
    assert.equal(model.streetDelay(),delayed?"stalled":undefined,mode);
    h.snap.pose.objCellId-=0x120;
    assert.equal(model.exploreField(),delayed,mode);
  }
});

test("street recovery needs sustained failed exits on one uninterrupted safe indoor walk",async t=>{
  const old=globalThis.__hbSceneWasm;
  t.after(()=>{if (old===undefined) delete globalThis.__hbSceneWasm;else globalThis.__hbSceneWasm=old;});
  for (const mode of ["blocked","errands","dungeon","short","few","boundary","cooldown","threat","hurt","spent","busy","changed","missing","nearby","door","recall"]) {
    const rows=mode==="nearby"?{7:{flags:16,wcid:911,level:16,distance:22}}:{};
    const f=scene(rows), {c,h,memory:m,step}=f, pose=h.snap.pose;
    pose.objCellId=0x32120124;
    streetFailures(f,mode==="errands"?"talk":"leave",mode==="few"?2:3,mode==="short"?4000:16000);
    let uses=0;
    if (mode!=="missing") h.RecallToLifestone=()=>!!++uses;
    if (mode==="boundary") m.discovery.episodes[1].to="400,146";
    if (mode==="door" || mode==="recall") m.discovery.episodes.push({at:390000,kind:"receipt",action:mode,ok:true});
    if (mode==="cooldown") m.cooldown.recall=500000;
    if (mode==="threat") f.combat.attacker=38;
    if (mode==="hurt") c.stats.vitals[1].current=85;
    if (mode==="spent") c.stats.vitals[3].current=68;
    if (mode==="busy") h.GetBusyState=()=>1;
    if (mode==="changed") m.discovery.episodes[1].changed=true;
    const room=pose.objCellId, street=mode!=="dungeon";
    globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[
      {cellId:room,cellOriginX:9610,cellOriginY:3466,cellOriginZ:1,
        takePortalCellIds:()=>street?[0x3212ffff]:[],
        takePortalDoorways:()=>street?[0x3212ffff,9616,3466,2.5,-1,0,0,3,1]:[]}]};
    step(400000);
    await new Promise(resolve=>setImmediate(resolve));
    step(401000);
    assert.equal(uses,mode==="blocked"?1:0,mode);
    if (mode==="errands") assert.equal(c.goal?.kind,"leave");
    if (uses) {
      assert.equal(m.pending.reason,"blocked street");
      assert.ok(m.cooldown.recall>=1300000);
      assert.ok(!f.events.some(e=>e.type==="confirmed"));
    }
  }
});

function walkingToPaidGround() {
  const f=revisitableField(), {c,pose,step,now,key,view}=f;
  const x=pose.x;
  for (let i=4;i>0;i--) {
    pose.x=x+18*i;
    view(now-4000*i);
  }
  pose.x=x;
  step(now);
  assert.equal(c.goal?.frontier?.entrance,key,"started search");
  const leg=c.goal;
  c.finish("success");
  Object.assign(pose,{objCellId:leg.objCellId,x:leg.x,y:leg.y});
  return f;
}

test("a measured return keeps its bearing past optional conversations and untried portals",()=>{
  for (const mode of ["talk","portal","both","stalled","supplies","denial","gains","danger","unloaded"]) {
    const {rows,c,now,step,key,calls,memory:m,pose}=walkingToPaidGround();
    const talks=mode==="talk" || mode==="both";
    if (talks) rows[42]={...guideNpc(),distance:15};
    if (mode!=="talk") rows[81]={flags:0x40000,itemType:65536,wcid:717,distance:26};
    const other="portal:717:"+tile({...pose,x:pose.x+26});
    if (mode==="denial") m.portalDenials={[key]:{at:now}};
    if (mode==="unloaded") delete m.portals[key];
    if (mode==="danger") m.danger[tile(m.portals[key].from)]=now+200000;
    if (mode==="gains") c.voyages.paid({pose,gain:90000,wcid:299});
    if (mode==="supplies") c.pack=()=>({kitUses:4,free:20});
    step(now+(mode==="stalled"?101000:6000));
    if (["talk","portal","both"].includes(mode)) {
      assert.equal(c.goal?.kind,"scout",mode);
      assert.equal(c.goal.frontier?.entrance,key,mode);
      assert.equal(c.goal.guid,undefined);
      if (mode!=="talk") assert.ok(m.portalFacts[other],mode);
    } else if (mode==="supplies") {
      assert.equal(c.goal?.frontier?.entrance,undefined);
      assert.notEqual(c.goal?.kind,"portal");
    } else {
      assert.equal(c.goal?.kind,"portal",mode);
      assert.equal(c.goal.key,other,mode);
    }
    assert.deepEqual(calls,[]);
    assert.equal(m.portals[other],undefined);
    c.detach();
  }
});

test("continuing a measured walk cannot preempt defence, recovery, binding or a specific request",()=>{
  for (const mode of ["attacked","low health","peer","danger","loss","recovery","request","stone","retreat"]) {
    const {rows,c,combat,pose,now,step,memory:m,calls}=walkingToPaidGround();
    if (mode==="attacked") combat.attacker=9;
    if (mode==="low health") c.stats.vitals[1].current=62;
    if (mode==="peer") rows[7]={name:"7",flags:20,wcid:781,distance:16,level:26};
    if (mode==="danger") m.danger[tile(pose)]=now+15000;
    if (mode==="loss") m.lossAt=now-30000;
    if (mode==="recovery") m.recentDeaths=[now-60000];
    if (mode==="retreat") c.voyages.caution();
    if (mode==="request") {
      rows[7]={...guideNpc(),distance:14};
      const goals=c.interactions.goals;
      c.interactions.goals=add=>goals((g,weight)=>add({...g,reason:"report"},weight));
    }
    if (mode==="stone") rows[7]={wcid:413,distance:18,flags:0x4000,itemType:0x10000000};
    step(now+6000);
    assert.equal(c.goal?.frontier?.entrance,undefined,mode);
    if (mode==="request") assert.equal(c.goal?.reason,"report",mode);
    if (mode==="stone") assert.equal(c.goal?.kind,"attune",mode);
    if (mode==="peer") assert.equal(c.goal?.kind,"hunt",mode);
    assert.deepEqual(calls,[]);
    c.detach();
  }
});

test("returning to a sighting requires the matching live object and current access",()=>{
  for (const mode of ["same","elsewhere","changed","missing","quest","levels","room","pressure"]) {
    const {rows,h,c,combat,pose,now,step,key,memory:m,record,calls}=walkingToPaidGround();
    Object.assign(pose,record,{x:record.x+19});
    const spot={...record};
    if (mode==="elsewhere") spot.x+=10;
    if (mode==="room") spot.objCellId=(spot.objCellId&0xffff0000)+0x160;
    if (mode!=="missing") rows[27]={flags:0x40000,itemType:65536,wcid:mode==="changed"?770:371};
    h.TryGetObjectPosition=()=>spot;
    if (mode==="quest" || mode==="levels") h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,
      properties:mode==="quest"?{strings:{QuestRestriction:"test"}}:{ints:{MinLevel:55}}});
    if (mode==="pressure") combat.attacker=98;
    step(now+5500);
    assert.equal(!!c.goal?.repeatVisit,mode==="same",mode);
    if (mode==="same") {
      assert.equal(c.goal.key,key);
      assert.equal(c.goal.guid,27);
    }
    assert.deepEqual(calls,[]);
    assert.equal(m.portals[key].visit.paid,15);
    c.detach();
  }
});

test("stable light injuries allow only short clear scouting choices toward fresh ground",()=>{
  for (const mode of ["clear","gaining","brief","hit","intruder","crowd","pressed","drained","kit","penalty",
      "hurt","paid","hazard","recent","crossing","lead"]) {
    const rows={},f=freeExplorer(mode==="penalty"?3:0,rows);
    const {c,memory:m,pose,now,tick,step,combat,h,calls}=f;
    c.stats.vitals[1].current=mode==="hurt"?77:85;
    if (mode==="drained") c.stats.vitals[3].current=69;
    if (mode==="kit") c.pack=()=>({kitUses:4,free:16});
    if (mode==="recent") m.recentDeaths=[now-18000];
    if (mode==="paid") m.metrics.lastXpMs=now-5000;
    if (mode==="crossing") pose.x=180;
    if (mode==="hazard") m.danger[tile(pose)]=now+2000;
    if (mode==="lead") {
      h.RecallToLifestone=()=>true;
      const p={...pose,x:10}, key="portal:779:"+tile(p);
      m.portalFacts={[key]:{wcid:779,at:now-9000}};
      m.discovery.openings={[key]:{...p,min:1,at:now-8000}};
    }
    tick(now-(mode==="brief"?9000:45000));
    if (mode==="gaining") c.stats.vitals[1].current++;
    if (mode==="hit") c.stats.vitals[1].current--;
    if (mode==="pressed") {
      combat.attacker=11;
      tick(now-5000);
      combat.attacker=0;
    }
    if (["crowd","intruder"].includes(mode)) rows[91]={name:"91",wcid:911,flags:20,level:8,
      distance:mode==="intruder"?16:42};
    step(now);
    const safe=["clear","gaining","lead","crossing","crowd"].includes(mode);
    assert.equal(!!c.goal?.frontier?.recovering,safe,mode);
    if (safe) {
      assert.equal(c.goal.kind,"scout");
      assert.ok(c.goal.distance<=54.01);
      assert.equal(c.goal.frontier.entrance,undefined);
      assert.equal(c.goal.frontier.block,(pose.objCellId>>>16)+256);
      if (mode==="crowd") {
        const dx=c.goal.x-pose.x, dy=c.goal.y-pose.y;
        const t=Math.max(0,Math.min(1,42*dx/(dx*dx+dy*dy)));
        assert.ok(Math.hypot(42-t*dx,t*dy)>=24,"entire segment keeps clearance");
      }
    }
    assert.deepEqual(calls,[],mode);
    c.detach();
  }
});

function paidRecovery(mode="normal") {
  const f=interior(), {c,pose,tick,now,memory:m,rows,combat,h}=f;
  const vital=(kind,before,after)=>c.encounters.event({kind,f32:before,u32:after,u32b:100});
  const n=mode==="few"?7:8;
  for (let i=0;i<n;i++) {
    tick(now+10000+i*5000);
    const cost=mode==="expensive"?9:mode==="peak" && i===3?25:mode==="moderate"?7:4;
    if (mode!=="missing" && (mode!=="sparse" || i!==2)) vital(K.VITAL_STAMINA,100,100-cost);
    c.award({pose:{...pose},wcid:913,creatureLevel:14,gain:1800});
  }
  if (mode==="hurt") c.stats.vitals[1].current=94;
  if (mode==="paid for health") {
    vital(K.VITAL_HEALTH,100,89);
    vital(K.VITAL_HEALTH,89,100);
  }
  if (mode==="reset") m.encounters.pools[3].spent=0;
  c.stats.vitals[3].current=32;
  tick(now+50000);
  if (mode==="capacity") c.stats.vitals[3].max=102;
  if (mode==="near") rows[7]={flags:20,level:16,wcid:741,distance:16};
  if (mode==="strong") rows[8]={flags:20,level:65,wcid:999,distance:30};
  if (mode==="attack") combat.attacker=16;
  if (mode==="recent") m.recentDeaths=[now-120000];
  if (mode==="loss") m.lossAt=now-90000;
  if (mode==="penalty") h.TryGetVitae=()=>.96;
  if (mode==="short") c.pack=()=>({kitUses:5,free:11});
  if (mode==="risk") c.voyages.caution();
  if (mode==="other") pose.objCellId+=65536;
  if (mode==="debit") vital(K.VITAL_STAMINA,95,65);
  c.stats.vitals[1].current=100;
  c.stats.vitals[3].current=mode==="low"?59:mode==="moderate"?69:64;
  return f;
}

test("resuming a paid indoor hunt uses measured stamina costs and keeps a reserve",()=>{
  for (const mode of ["normal","moderate","low","expensive","peak","sparse","few","missing","reset","capacity",
      "hurt","paid for health","near","strong","attack","recent","loss","penalty","short","risk","other","debit",
      "early","stale"]) {
    const {c,tick,now,events}=paidRecovery(mode);
    tick(now+(mode==="early"?65000:mode==="stale"?140000:80000));
    const ready=()=>events.filter(e=>e.type==="interior-ready");
    assert.equal(ready().length,mode==="normal"?1:0,mode);
    if (mode==="normal") {
      assert.equal(ready()[0].required,60);
      assert.equal(ready()[0].peak,4);
      assert.equal(ready()[0].spent,28);
      c.stats.vitals[3].current=31;
      tick(now+81000);
      c.stats.vitals[3].current=70;
      tick(now+82000);
      assert.equal(ready().length,1,"no repeat on the same wins");
    }
    if (mode==="moderate") {
      c.stats.vitals[3].current=70;
      tick(now+81000);
      assert.equal(ready()[0]?.required,70,"reserve grows with observed costs");
    }
    c.detach();
  }
});

test("a paid visit limits further distant supply walks without ruling out actual needs",async t=>{
  const old=globalThis.__hbSceneWasm;
  t.after(()=>{if(old===undefined) delete globalThis.__hbSceneWasm;else globalThis.__hbSceneWasm=old;});
  for (const mode of ["spent","short walk","contact","depleted","nearby","task","requested","few","new visit"]) {
    const {c,step,now,rows,memory:m,pose,first}=mode==="few"?interior():paidRooms();
    if (mode==="few") {
      c.voyages.browsing(60000);
      assert.equal(c.voyages.browsed(),false);
      c.detach();
      continue;
    }
    const a=first.objCellId,b=pose.objCellId;
    globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[
      {cellId:a,cellOriginX:first.x,cellOriginY:first.y,cellOriginZ:first.z,takePortalCellIds:()=>[b]},
      {cellId:b,cellOriginX:pose.x,cellOriginY:pose.y,cellOriginZ:pose.z,takePortalCellIds:()=>[a]}]};
    for (const i of [0,1]) {
      c.now=now+120000+20000*i;
      c.goal={...pose,kind:"open",action:"open",reason:"supplies",guid:90+i,wcid:800+i,key:"prior:"+i,
        interaction:true,objective:mode==="task",start:c.now-(mode==="short walk"?2000:16000),xp:m.lastXp};
      c.finish(mode==="contact"?"contact":"blocked");
    }
    if (mode==="new visit") {
      assert.ok(c.voyages.browsed());
      c.arrived(0x32120003);
      assert.equal(c.voyages.browsed(),false);
      c.detach();
      continue;
    }
    if (mode==="depleted") c.pack=()=>({kitUses:4,free:20});
    if (mode==="requested") c.interactions.lootTask=()=>true;
    rows[22]={name:"Unfamiliar Chest",wcid:833,flags:21,itemType:512,distance:mode==="nearby"?3:16};
    step(now+145500);
    await new Promise(resolve=>setImmediate(resolve));
    step(now+146500);
    const scout=mode==="spent" || mode==="contact";
    assert.equal(c.goal?.kind,scout?"scout":"open",mode);
    if (scout) assert.equal(c.goal?.paidRoom,true,mode);
    c.detach();
  }
});

test("a second obstruction during the same pursuit can earn just one further low jump",()=>{
  for (const mode of ["moved","stationary","short","far","fall","mismatch","calm","changed","exhausted",
      "refused","unresolved","expired","relocated","unloaded","closed","foreign cooldown","busy","third"]) {
    const rows={1:{name:"1",flags:20,wcid:43,level:46,distance:2}};
    const {c,h,combat,step,events,memory:m}=scene(rows), pose=h.snap.pose;
    const {s}=flightFixture(), jumps=[];
    s.terrainHeightAt=()=>pose.z;
    s.canJumpNow=()=>true;
    combat.attacker=1;
    c.stats.vitals[1].current=48;
    Object.assign(h,{s,TryGetBurden:()=>90,Jump:power=>{jumps.push(power);return mode!=="refused";},
      TryGetPlayerPoseLive:()=>{
        const leg=c.bot.router.route[0];
        return {...pose,isOnGround:true,landblockId:pose.objCellId,heading:Math.atan2(pose.x-leg.x,leg.y-pose.y)};
      }});
    const stuck=start=>{for (const dt of [0,1500,3000,4500]) step(start+dt);};
    stuck(1000);
    assert.deepEqual(jumps,[.01],mode);
    pose.y+=mode==="stationary"?0:mode==="short"?2:mode==="far"?18:6;
    if (mode==="fall") pose.z-=4;
    if (mode==="unresolved") pose.cellResolved=false;
    step(16250);
    assert.equal(events.filter(e=>e.type==="retreat-end").length,1,mode);
    if (mode==="calm") {combat.attacker=0;step(16500);combat.attacker=1;}
    if (mode==="changed") rows[1].wcid++;
    if (mode==="mismatch") {rows[3]={...rows[1],name:"3"};delete rows[1];combat.attacker=3;}
    if (mode==="relocated") pose.y+=3;
    if (mode==="exhausted") c.stats.vitals[3].current=39;
    if (mode==="foreign cooldown") m.cooldown.flightHop=180000;
    if (mode==="unloaded") delete s.terrainHeightAt;
    if (mode==="closed") s.sweepSphereAgainstEntities=()=>({t:.45});
    if (mode==="busy") h.GetBusyState=()=>true;
    const start=mode==="expired"?48000:17000;
    stuck(start);
    const sent=mode==="moved" || mode==="third";
    assert.deepEqual(jumps,sent?[.01,.01]:[.01],mode);
    if (sent) {
      assert.equal(m.cooldown.flightHop,start+124500);
      assert.equal(events.filter(e=>e.type==="escape-hop" && e.retry && e.sent).length,1);
    }
    if (mode==="third") {
      pose.y+=6;
      step(start+15250);
      stuck(start+16000);
      assert.equal(jumps.length,2);
    }
    c.detach();
  }
});

import { frontierChoice } from "../rynth/cybernetic/player_field.js";

function openMargins() {
  const now=7200000, m=freshMemory(400);
  m.level=30;
  m.bearing=-Math.PI/2;
  m.discovery={};
  m.sites={};
  m.danger={};
  const pose={objCellId:0x41410001,x:96,y:96,z:4};
  const p=(x,y)=>({...pose,x:96+x,y:96+y});
  for (let n=-4;n<=4;n++) occupyLandblock(m,{...pose,objCellId:pose.objCellId+n*65536*256},now-40000);
  m.encounters={paid:100,xp:40000,levelPace:{start:{at:0,level:m.level,paid:0,linkedXp:0}}};
  const place=(x,y,xp=1000,level=28)=>{
    const s={...p(x,y),level,kills:1,xp,at:now-60000};
    m.sites[tile(s)]=s;
    return s;
  };
  const north={...p(0,49),kind:"scout",score:0},south={...p(0,-49),kind:"scout",score:0};
  const choose=(lead,ready=true)=>frontierChoice(south,[south,north],m,pose,now,()=>true,lead,
    ready?s=>s.level:undefined);
  return {m,pose,north,south,now,choose,place};
}

test("an unfamiliar block along a better paid margin can beat a familiar bearing",()=>{
  for (const mode of ["higher","lower","single","duplicate","older","mixed","newer","ordinary","unknown",
      "excessive","future","stale","indoor","moved","danger","near","short","penalty","life","unready","lead"]) {
    const {m,north,south,now,choose,place}=openMargins();
    const weak=mode==="lower";
    const terms=weak?[-70,60,10]:[70,1000,28];
    const a=place(-32,...terms);
    const b=place(32,...terms);
    if (weak) place(0,...terms);
    if (mode==="single" || mode==="duplicate") delete m.sites[tile(a)];
    if (mode==="duplicate") {b.kills=22;b.xp*=22;}
    if (["older","mixed","newer"].includes(mode)) {b.kills=2;b.xp=2200;}
    if (mode==="mixed") b.lastGain=200;
    if (mode==="newer") {b.lastGain=1000;b.xp=1100;}
    if (mode==="ordinary") a.xp=400;
    if (mode==="unknown") delete a.level;
    if (mode==="excessive") b.level=60;
    if (mode==="future") a.at=now+1;
    if (mode==="stale") b.at=now-1800001;
    if (mode==="indoor") a.objCellId+=0x100;
    if (mode==="moved") b.x+=36;
    if (mode==="danger") m.danger[tile(a)]=now+90000;
    if (mode==="near") m.danger[tile({...a,x:a.x+120})]=now+90000;
    if (mode==="short") m.encounters.paid=25;
    if (mode==="penalty") m.vitae=5;
    if (mode==="life") m.recentDeaths=[now-30000];
    const lead=mode==="lead"?{key:"test",x:65*192+96,y:65*192-240}:undefined;
    const pick=choose(lead,mode!=="unready"),gain=mode==="higher" || mode==="newer" || weak;
    assert.equal(pick,gain?north:south,mode);
    assert.equal(m.discovery.blocks.count,9,mode);
    if (gain) {
      assert.ok(pick.frontier.margin>0,mode);
      assert.equal(pick.frontier.block,0x4142,mode);
    } else assert.equal(pick.frontier.margin,undefined,mode);
    if (lead) assert.equal(pick.frontier.entrance,lead.key);
  }
});

test("a shortcut to fresh ground cannot override clearance from a stronger opponent",()=>{
  for (const source of ["direct","estimate","far","cheap"]) {
    const rows={1:{name:"1",flags:20,wcid:757,distance:source==="far"?130:66,
      level:source==="estimate"?0:source==="cheap"?9:53}};
    const {h,step,now,memory:m,c,pose}=freeExplorer(0,rows);
    m.types[757]={level:53,at:now-2000,variable:false};
    pose.x=175;
    h.TryGetObjectPosition=()=>({...pose,x:pose.x+rows[1].distance,y:pose.y+26});
    step(now);
    const g=c.goal;
    assert.equal(g.kind,"scout",source);
    const dx=((g.objCellId>>>24)-(pose.objCellId>>>24))*192+g.x-pose.x;
    const dy=(((g.objCellId>>>16)&255)-((pose.objCellId>>>16)&255))*192+g.y-pose.y;
    const a=rows[1].distance,b=26;
    const t=Math.max(0,Math.min(1,(dx*a+dy*b)/(dx*dx+dy*dy)));
    if (source==="direct" || source==="estimate")
      assert.ok(Math.hypot(a-t*dx,b-t*dy)>=48,source);
    else assert.ok(g.frontier?.crossing,source);
    c.detach();
  }
});

test("a new danger can turn an unoccupied-block scout in flight, preserving withdrawal and defence",()=>{
  for (const mode of ["ahead","offset","far","behind","under attack","lead","normal","level","estimate"]) {
    const rows={},f=freeExplorer(0,rows),{h,step,now,c,pose,memory:m,combat}=f;
    step(now);
    const g=c.goal;
    assert.ok(g.frontier?.block);
    assert.equal(c.bot.router.state,"WALK");
    if (mode==="lead") g.frontier={entrance:"observed"};
    if (mode==="normal") delete g.frontier;
    if (mode==="under attack") combat.attacker=1;
    rows[7]={flags:20,name:"7",wcid:817,level:mode==="level"?25:mode==="estimate"?0:51};
    m.types[817]={level:51,at:now-3000,variable:false};
    const a=g.bearing,d=mode==="behind"?-9:mode==="far"?g.distance+58:g.distance+10;
    const w=mode==="offset"?53:26;
    h.TryGetObjectPosition=()=>({...pose,x:pose.x+d*Math.cos(a)-w*Math.sin(a),
      y:pose.y+d*Math.sin(a)+w*Math.cos(a)});
    step(now+600);
    const stopped=f.events.find(e=>e.type==="outcome" && e.key===g.key);
    // A bearing to a portal gets the same clearance as open exploration.
    const abort=mode==="ahead" || mode==="estimate" || mode==="lead";
    assert.equal(stopped?.reason,abort?"hazard":undefined,mode);
    assert.equal(c.bot.router.state,abort?"IDLE":"WALK",mode);
    assert.equal(m.discovery.blocks.count,45,mode);
    if (abort) assert.equal(stopped.outcome,"unsafe");
    c.detach();
  }
});

test("a free scout and an entrance search respect recent retreat tiles even after losing sight",()=>{
  for (const mode of ["crosses","behind","out","expired","interior","lead","already close"]) {
    const {m,pose,now,south}=openMargins();
    const shift=mode==="already close"?10:82;
    const warning={...pose,x:pose.x+(mode==="out"?84:10),y:pose.y+(mode==="behind"?shift:-shift)};
    m.danger[mode==="interior"?0x41410101:tile(warning)]=mode==="expired"?now:now+500000;
    const lateral={...pose,x:pose.x-36,y:pose.y,kind:"scout",score:0};
    const lead=mode==="lead"?{key:"previously seen",x:65*192+96,y:65*192-140}:undefined;
    const selected=frontierChoice(south,[south,lateral],m,pose,now,()=>true,lead);
    if (mode==="crosses" || mode==="already close" || mode==="lead") {
      assert.equal(selected,lateral,mode);
      assert.equal(selected.frontier.avoided,1,mode);
    } else assert.equal(selected,south,mode);
    assert.equal(m.discovery.blocks.count,9,mode);
  }
});

test("repeated outdoor awards keep one recent receipt and a death cancels its bearing",()=>{
  const {c,memory:m,at,now,pose}=freeExplorer();
  c.now=now;
  const point=at(35,20);
  for (const gain of [50,100,900])
    c.award({pose:point,creatureLevel:25,gain,wcid:182});
  assert.equal(Object.keys(m.sites).length,1);
  const row=m.sites[tile(point)];
  assert.equal(row.kills,3);
  assert.equal(row.xp,1050);
  assert.equal(row.lastGain,900);
  const n=m.discovery.blocks.count;
  m.discovery.frontier={block:(pose.objCellId>>>16)+256,misses:[],margin:36};
  c.died();
  assert.equal(m.discovery.frontier.block,undefined);
  assert.equal(m.discovery.blocks.count,n);
  c.detach();
});

test("the boundary bonus cannot restore a short step strongly penalised by live danger",()=>{
  const {m,pose,now}=openMargins();
  pose.y=16;
  const crossing={...pose,objCellId:pose.objCellId-65536,y:172,kind:"scout",score:-10};
  let checks=0;
  // Sweep positions consistent with a large directional warning. There
  // is no need to assume where an unobserved member of a pack stood.
  for (const type of ["level","estimate"]) for (let d=16;d<=100;d+=4)
    for (let angle=-60;angle<=60;angle+=3) {
      const a=angle*Math.PI/180;
      const danger={...pose,x:pose.x+d*Math.sin(a),y:pose.y-d*Math.cos(a),[type]:45};
      const field=fieldPressure(m,pose,now,[danger],false,()=>undefined);
      if (field.shift(crossing)>-48) continue;
      const lateral={...pose,x:pose.x+(angle<=0?36:-36),kind:"scout",score:14};
      const selected=frontierChoice(lateral,[lateral,crossing],m,pose,now,()=>true,
        undefined,undefined,[danger]);
      assert.equal(selected,lateral);
      assert.equal(selected.frontier.avoided,1);
      assert.equal(m.discovery.blocks.count,9);
      checks++;
    }
  assert.ok(checks>500);
});

function compassScene(scene,guids,range=60) {
  const h=scene.h, scans=[];
  h.nearbyRangeM=range;
  h.NearbyGuids=()=>[];
  h.TryGetObjectState=()=>0x0c;
  h.TryGetObjectBoolProperty=()=>undefined;
  h.has=cap=>["NearbyEntityGuids","GetObjectState","GetObjectBoolProperty"].includes(cap);
  h.call=(cap,d)=>{
    assert.equal(cap,"NearbyEntityGuids");
    scans.push(d);
    return Uint32Array.from(guids);
  };
  return scans;
}

test("a visible lifestone on the outer compass can prompt a walk, never a distant use or binding",()=>{
  for (const mode of ["arrive","vanished","near missing","hidden","busy","changed","concealed","no receipt"]) {
    const f=stoneScene(70),{h,step,rows,c,calls,memory:m,confirm}=f;
    rows[7].flags|=16;
    const outside=[7],scans=compassScene(f,outside);
    if (mode==="busy") f.combat.attacker=4;
    if (mode==="hidden") h.TryGetObjectBoolProperty=(_,id)=>id===71;
    step(800000);
    const active=mode!=="hidden";
    assert.equal(c.goal?.kind==="attune",active,mode);
    assert.equal(m.sanctuary,undefined);
    assert.equal(calls.length,0);
    if (!active) {c.dispose();continue;}
    assert.deepEqual(scans,[75]);
    if (mode==="vanished") outside.length=0;
    step(800500);
    if (mode==="vanished") {
      assert.notEqual(c.goal?.kind,"attune");
      c.dispose();
      continue;
    }
    assert.equal(c.goal.kind,"attune");
    h.snap.pose.x+=68;
    rows[7].distance=2;
    if (mode!=="near missing") h.NearbyGuids=()=>[7];
    if (mode==="changed") rows[7].wcid++;
    if (mode==="concealed") h.TryGetObjectState=()=>0x20;
    step(808000);
    const issued=mode==="arrive" || mode==="no receipt" || mode==="busy";
    assert.equal(calls.some(([kind,id])=>kind==="use" && id===7),issued,mode);
    assert.equal(m.sanctuary,undefined);
    if (mode==="arrive") confirm();
    step(808600);
    assert.equal(!!m.sanctuary,mode==="arrive",mode);
    c.dispose();
  }
});

test("the outer compass reads only delivered outdoor marker appraisals and never requests a use",()=>{
  const gate={name:"same",flags:0x40000,itemType:65536,distance:72};
  const rows={11:{...gate,wcid:801},12:{...gate,wcid:802},13:{...gate,wcid:803},
    14:{name:"hostile",wcid:804,flags:20,level:22,distance:63},15:{name:"local",wcid:805,flags:0x200,distance:69}};
  const f=scene(rows),{h,tick,memory:m,events,calls,ids,c}=f;
  const scans=compassScene(f,[11,12,11,13,14,15]);
  const looked=[];
  h.TryGetObjectAppraisal=g=>{
    looked.push(g);
    if (g===13) return null;
    return {guid:g,identifySuccess:true,properties:g===11?{ints:{MinLevel:29}}:
      {strings:{QuestRestriction:"blocked"}}};
  };
  tick(2000);
  tick(2500);
  assert.deepEqual(scans,[75]);
  assert.deepEqual(looked,[11,12,13]);
  const key=id=>"portal:"+id+":"+tile(h.TryGetObjectPosition(11));
  assert.equal(m.portalFacts[key(801)].min,29);
  assert.equal(m.portalFacts[key(802)].requiresQuest,true);
  assert.equal(m.discovery.openings[key(801)].min,29);
  assert.equal(m.discovery.openings[key(802)],undefined);
  assert.equal(m.portalFacts[key(803)],undefined);
  assert.equal(m.discovery.openings[key(803)],undefined);
  assert.equal(Object.keys(m.portals).length,0);
  assert.equal(events.find(e=>e.type==="survey").creatures,0);
  assert.equal(events.find(e=>e.type==="survey").compass.portals,3);
  assert.deepEqual(ids,[]);
  assert.deepEqual(calls,[]);
  assert.equal(h.nearbyRangeM,60);
  c.detach();
});

test("the outer compass excludes hidden, conflicting, absent and out-of-range objects",()=>{
  for (const mode of ["edge","beyond","inner","too high","short","complete","unavailable","no state",
      "malformed","empty","crowded","indoor","other room","player","conflict","bind","property","admin",
      "hidden","UI hidden","NoDraw","wrong item","no class","attached","attacker","unreadable"]) {
    const p={flags:0x40000,itemType:65536,distance:75,wcid:845};
    const {h,tick,events,c,memory:m}=scene({8:p});
    const scans=compassScene({h},[8],mode==="short"?36:mode==="complete"?0:60);
    if (mode==="beyond") p.distance+=.01;
    if (mode==="inner") p.distance=60;
    if (mode==="too high") h.TryGetObjectPosition=()=>({...h.snap.pose,x:h.snap.pose.x+72,z:40});
    if (mode==="unavailable") h.has=()=>false;
    if (mode==="no state") h.TryGetObjectState=()=>undefined;
    if (mode==="malformed") h.call=()=>({length:1});
    if (mode==="empty") h.call=()=>undefined;
    if (mode==="crowded") h.call=()=>new Uint32Array(513).fill(8);
    if (mode==="indoor") h.snap.pose.objCellId=0x32120101;
    if (mode==="other room") h.TryGetObjectPosition=()=>({...h.snap.pose,x:80,objCellId:0x32120103});
    if (mode==="player") p.player=true;
    if (mode==="conflict") p.flags|=0x4000;
    if (mode==="bind") p.flags|=0x08000000;
    if (mode==="property") h.TryGetObjectBoolProperty=(_,k)=>k===24;
    if (mode==="admin") p.flags|=0x40;
    if (mode==="hidden") h.TryGetObjectState=()=>0x4000;
    if (mode==="UI hidden") p.flags|=0x80;
    if (mode==="NoDraw") h.TryGetObjectState=()=>0x20;
    if (mode==="wrong item") p.itemType=16;
    if (mode==="no class") p.wcid=0;
    if (mode==="attached") h.call=()=>Uint32Array.of();
    if (mode==="attacker") {p.flags|=16;h.TryGetObjectIntProperty=()=>undefined;}
    h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:mode!=="unreadable",properties:{}});
    tick(2000);
    assert.equal(Object.keys(m.portalFacts||{}).length,mode==="edge"?1:0,mode);
    assert.equal(events.filter(e=>e.type==="portal-appraisal").length,mode==="edge"?1:0,mode);
    if (["short","complete","unavailable","indoor"].includes(mode)) assert.deepEqual(scans,[],mode);
    c.detach();
  }
});

test("a recovering scout can continue a distant entrance search without starting a trip or approaching a portal",()=>{
  for (const mode of ["steady","mild","fresh","inactive","close","visible","alert","loss","expensive","rejected",
      "weak","stale","busy","tired","hurt","hit","pressure","near enemy","distant enemy","behind enemy","restricted","no recall"]) {
    const f=searchField(mode==="mild"?4:0,mode==="close"?120:450);
    const {step,view,c,h,now,memory:m,key,rows,calls,events}=f;
    if (mode!=="inactive") {
      step(now);
      assert.equal(c.goal?.frontier?.entrance,key,mode);
      c.finish("success");
    }
    c.stats.vitals[1].current=mode==="hurt"?86:92;
    view(now+2500);
    view(now+4000);
    if (mode==="hit") c.stats.vitals[1].current--;
    if (mode==="loss") m.lossAt=now+1200;
    if (mode==="weak") c.pack=()=>({kitUses:3,free:12});
    if (mode==="rejected") m.portalDenials={[key]:{at:now}};
    if (mode==="restricted") m.portalFacts[key].requiresQuest=true;
    if (mode==="expensive") m.cooldown[key]=now+60000;
    if (mode==="tired") c.stats.vitals[3].current=72;
    if (mode==="alert") m.danger[tile(h.snap.pose)]=now+90000;
    if (mode==="busy") c.interactions.seeking=()=>true;
    if (mode==="no recall") h.RecallToLifestone=undefined;
    if (mode==="pressure") {
      f.combat.attacker=4;
      view(now+34000);
      f.combat.attacker=0;
    }
    if (mode==="visible") f.visible(18);
    if (mode.endsWith("enemy"))
      rows[5]={flags:20,wcid:319,level:mode==="behind enemy"?61:11,name:"5",distance:mode==="near enemy"?19:45};
    step(now+(mode==="stale"?96000:mode==="fresh"?18000:38000));
    const g=c.goal, expected=["steady","mild","behind enemy"].includes(mode);
    if (mode==="distant enemy") assert.equal(g?.kind,"hunt","a real target keeps priority");
    assert.equal(g?.frontier?.entrance,expected?key:undefined,mode);
    assert.equal(!!g?.frontier?.continuing,expected,mode);
    if (expected) {
      assert.equal(g.kind,"scout");
      assert.equal(g.guid,undefined);
      assert.ok(g.distance<=54.01 && g.x<h.snap.pose.x);
    }
    assert.notEqual(g?.kind,"portal",mode);
    assert.equal(events.filter(e=>e.type==="entrance-search").length,mode==="inactive"?0:1,mode);
    assert.equal(Object.keys(m.portals).length,0);
    assert.deepEqual(calls,[]);
    c.detach();
  }
});

test("the web host supplies a passive compass appraisal without changing its normal snapshot",async()=>{
  const {RynthWebHost}=await import("../rynth/webhost.js");
  const f=scene({}),{h,c,tick,memory:m}=f, pose=h.snap.pose, requests=[];
  const handle={
    nearbyEntityGuids(maxRange) {
      requests.push(maxRange);
      return Uint32Array.of(13,14);
    },
    objectDescFlags:id=>id===13?0x40014:20,
    objectPhysicsState:()=>0x0c,
    objectIntProperty:()=>undefined,
    objectBoolProperty:()=>undefined,
    objectPosition:()=>[pose.objCellId,pose.x+69,pose.y,pose.z],
    objectWcid:()=>700,
    getObjectAppraisal:id=>JSON.stringify({guid:id,identifySuccess:true,properties:{ints:{MinLevel:12}}})
  };
  const host=new RynthWebHost(handle,{entityMap:new Map(),noEventTap:true});
  host.nearbyRangeM=h.nearbyRangeM=60;
  const inner=Object.freeze([]);
  host.snap={pose,nearby:inner};
  for (const method of ["has","call","NearbyGuids","TryGetObjectPosition","TryGetObjectState",
      "TryGetObjectIntProperty","TryGetObjectBoolProperty","TryGetObjectWcid","TryGetObjectDescFlags",
      "TryGetObjectAppraisal","ObjectIsPlayer"]) h[method]=host[method].bind(host);
  tick(1000);
  tick(1500);
  tick(2500);
  assert.deepEqual(requests,[75,75]);
  const key="portal:700:"+tile({...pose,x:pose.x+69});
  assert.equal(m.portalFacts[key].min,12);
  assert.equal(m.discovery.openings[key].guid,undefined);
  assert.equal(h.NearbyGuids(),inner);
  assert.equal(host.nearbyRangeM,60);
  assert.equal(c.fieldContext().creatures,0);
  assert.deepEqual(f.ids,[]);
  assert.deepEqual(f.calls,[]);
  c.detach();
});

test("a passing scout prioritises a fresh stone mid-leg even in danger and on a directed search",()=>{
  for (const mode of ["appears","clear later","vanishes","creature","crossing","outbound","objective",
      "refuge","acted","ill","away","lead","locked","recent","hidden","danger"]) {
    const {rows,step,c,h,calls,memory:m,combat,confirm}=stoneScene(31);
    const marker=rows[7];
    delete rows[7];
    step(800000);
    const walk=c.goal;
    assert.equal(walk?.kind,"scout",mode);
    assert.equal(c.bot.router.state,"WALK",mode);
    if (mode==="objective") walk.objective=true;
    if (mode==="outbound") walk.outing="out";
    if (mode==="refuge") walk.refuge=true;
    if (mode==="acted") walk.issued=true;
    if (mode==="lead") walk.frontier={entrance:true};
    if (mode==="locked") combat.locked=4;
    if (mode==="ill") c.stats.vitals[1].current=94;
    if (mode==="away") marker.distance=61;
    if (mode==="hidden") marker.flags|=128;
    if (mode==="danger") m.danger[tile({...h.snap.pose,x:h.snap.pose.x+31})]=900000;
    const old=mode==="recent"?m.sanctuary={...h.snap.pose,x:600,at:799000}:undefined;
    if (mode==="creature") rows[3]={flags:20,itemType:16,wcid:300,distance:57,level:12};
    if (mode==="crossing" || mode==="clear later")
      rows[4]={flags:0x40014,itemType:65536,wcid:99,distance:mode==="crossing"?15:2};
    rows[7]=marker;
    step(800750);
    assert.equal(calls.length,0,mode);
    if (mode==="clear later") {
      assert.equal(c.goal,walk);
      delete rows[4];
      step(801500);
    }
    const allowed=!["crossing","hidden","away"].includes(mode);
    assert.equal(c.goal?.kind==="attune",allowed,mode);
    assert.equal(m.sanctuary,old,mode);
    if (allowed) {
      if (mode==="vanishes") delete rows[7];
      else {h.snap.pose.x+=29;marker.distance=2;}
      step(806000);
      assert.deepEqual(calls,mode==="vanishes"?[]:[["use",7]],mode);
      assert.equal(m.sanctuary,old);
      if (mode!=="vanishes") {
        confirm();
        step(806500);
        assert.equal(m.sanctuary?.wcid,marker.wcid,mode);
      }
    }
    c.dispose();
  }
});

test("two consistent inactive sightings cool only an untried remote bearing",()=>{
  for (const mode of ["inactive","first","too soon","late","other guid","stale","changed","absent",
      "missing","opaque","unknown","reports","walk-in","hidden","no draw","click","active again","expires"]) {
    const {c,tick,gate,rows,h,key,memory:m,now,calls,ids}=observedEntrance();
    const model=c.interactions.model;
    let state=0x14, usable=false;
    h.TryGetObjectState=()=>state;
    h.CanUseObject=()=>usable;
    tick(now);
    const lead=()=>m.discovery.openings[key];
    assert.equal(model.eligibleOpening(key,lead()),true);
    if (mode==="other guid") {delete rows[11];rows[12]=gate;}
    if (mode==="stale") c.portalBook.forget(11);
    if (mode==="changed") gate.wcid++;
    if (mode==="absent") delete rows[11];
    if (mode==="missing") usable=null;
    if (mode==="opaque") state=0x10;
    if (mode==="unknown") state=0;
    if (mode==="reports") state=0x1c;
    if (mode==="walk-in") state=0x0c;
    if (mode==="hidden") state|=0x4000;
    if (mode==="no draw") state|=32;
    if (mode==="click") usable=true;
    if (mode!=="first") tick(now+(mode==="too soon"?200:mode==="late"?3500:700));
    const inactive=["inactive","active again","expires"].includes(mode);
    assert.equal(model.eligibleOpening(key,lead()),!inactive,mode);
    assert.equal(c.portalBook.allows(key),true,mode);
    assert.equal(lead().guid,undefined);
    assert.equal(m.portalDenials?.[key],undefined);
    assert.equal(m.places[key],undefined);
    assert.equal(model.eligibleOpening(key,{...lead(),kind:"portal",guid:11}),true,mode);
    if (mode==="active again") {state=0x0c;tick(now+1400);}
    if (mode==="expires") c.now=now+1801000;
    assert.equal(model.eligibleOpening(key,lead()),mode!=="inactive",mode);
    assert.deepEqual(calls,[],mode);
    // Reusing a live GUID for a different class requires a fresh ID.
    assert.deepEqual(ids,mode==="changed"?[11]:[],mode);
    c.detach();
  }
});

test("a long voluntary pursuit can use a fresh paid sample corroborated by distinct stable types",()=>{
  for (const mode of ["agreed","other level","different pay","high single","high mean","old high","outlier",
      "few","single","variable","moved","unpaid","stale","old peer","future","different player level",
      "short","interior","inside","unknown","unverified","uncertain","nearby","serious","lost",
      "needed","explicit","attacked","locked","early","equal","no baseline"]) {
    const rows={1:{name:"1",flags:20,wcid:318,distance:39,level:10}};
    const f=progressPair(0,rows),{memory:m,c,combat,now,step,events}=f;
    const pace=longLevel(f), yields=m.discovery.yields, last={n:1,mean:81,latest:81,at:now-50};
    yields[318]={...last};
    for (let i=1;i<=4;i++) {
      yields[i]={...last,n:2};
      m.types[i]={level:10,variable:false,at:now-60};
    }
    if (mode==="other level") m.types[4].level=9;
    if (mode==="different pay") yields[1].latest=109;
    if (mode==="high single") {yields[5]={...last,mean:125};m.types[5]={level:10};}
    if (mode==="high mean") yields[2].mean=134;
    if (mode==="old high") yields[3].earlier={mean:150,n:6};
    if (mode==="outlier") yields[318].latest=115;
    if (mode==="few") delete yields[3];
    if (mode==="single") yields[2].n=1;
    if (mode==="variable") m.types[4].variable=true;
    if (mode==="moved") m.types[318]={level:9};
    if (mode==="unpaid") delete yields[318];
    if (mode==="stale") yields[318].at=now-3600000;
    if (mode==="old peer") yields[4].at=now-21600000;
    if (mode==="future") yields[318].at=now+1;
    if (mode==="different player level") pace.levelPace.start.level--;
    if (mode==="short") rows[1].distance=24;
    if (mode==="inside") f.pose.objCellId|=256;
    if (mode==="interior") f.h.TryGetObjectPosition=()=>({...f.pose,objCellId:0x32120102,x:136});
    if (mode==="unknown") {m.types[318]={level:10};delete rows[1].level;}
    if (mode==="unverified") delete rows[1].level;
    if (mode==="uncertain") m.types[318]={level:10,variable:true};
    if (mode==="nearby") rows[1].distance=4;
    if (mode==="serious") f.h.TryGetVitae=()=>.8;
    if (mode==="lost") m.lossAt=now-100;
    if (mode==="needed") c.interactions.seeking=id=>id===318;
    if (mode==="explicit") c.interactions.wantsHunt=id=>id===1;
    if (mode==="attacked") combat.attacker=1;
    if (mode==="locked") combat.locked=1;
    if (mode==="early") pace.levelPace.start.at=now-3000;
    if (mode==="equal") rows[1].level=m.level;
    if (mode==="no baseline") delete pace.levelPace;
    step(now);
    const skipped=events.some(e=>e.type==="decision" && e.passedChases===1);
    assert.equal(skipped,mode==="agreed",mode);
    assert.equal(events.some(e=>e.type==="decision" && e.passedDetours===1),skipped,mode);
    if (mode==="agreed") assert.notEqual(c.goal?.kind,"hunt",mode);
    if (!["attacked","locked","needed","explicit"].includes(mode))
      assert.equal(c.interactions.model.lowDetour({...rows[1],...f.h.TryGetObjectPosition(1)}),
        mode==="agreed",mode);
    if (mode==="agreed") assert.equal(combat.allowTarget(1,20),true);
    c.detach();
  }
});

test("an older price needs eight personal receipts, a live matching level and a long outdoor detour",()=>{
  const hour=3600000;
  for (const mode of ["long","near","young","few","unseen","good payment","approaching","clock","boundary","expired",
      "stale level","variable","quest","locked","severe","inside","high","level changed","estimated"]) {
    const rows={1:{name:"1",flags:20,wcid:318,distance:37,level:10}};
    const f=progressPair(0,rows),{memory:m,c,combat,step,events}=f;
    const db=longLevel(f), row=m.discovery.yields[318];
    row.n=8;
    if (mode==="few") row.n--;
    if (mode==="near") rows[1].distance=22;
    if (mode==="unseen") delete m.discovery.yields[318];
    if (mode==="good payment") row.latest=140;
    if (mode==="stale level") m.types[318]={level:9};
    if (mode==="variable") m.types[318]={level:10,variable:true};
    if (mode==="quest") c.interactions.seeking=id=>id===318;
    if (mode==="locked") combat.locked=1;
    if (mode==="severe") f.h.TryGetVitae=()=>.8;
    if (mode==="inside") f.pose.objCellId|=256;
    if (mode==="high") rows[1].level=22;
    if (mode==="level changed") db.levelPace.start.level++;
    if (mode==="estimated") {m.types[318]={level:10};delete rows[1].level;}
    const at=row.at+({young:6*hour,clock:-1,boundary:24*hour-1,expired:24*hour}[mode] ?? 8*hour);
    if (mode==="approaching") c.goal={kind:"hunt",guid:1,key:"ongoing",start:at,wcid:318,
      ...f.h.TryGetObjectPosition(1),distance:37,level:10};
    step(at);
    const skipped=events.some(e=>e.type==="decision" && e.passedChases===1);
    assert.equal(skipped,["long","young","boundary"].includes(mode),mode);
    assert.equal(events.some(e=>e.type==="decision" && e.passedDetours===1),skipped,mode);
    if (mode==="approaching") assert.equal(c.goal?.key,"ongoing",mode);
    if (!["approaching","quest","locked"].includes(mode))
      assert.equal(c.interactions.model.lowDetour({...rows[1],...f.h.TryGetObjectPosition(1)}),
        ["long","young","boundary"].includes(mode),mode);
    if (mode!=="clock") assert.equal(c.interactions.model.payoff(318),0,mode);
    c.detach();
  }
});

test("passive inactive evidence changes only the distant direction to that exact opening",()=>{
  for (const mode of ["cold","click","contact","moved","gap","other","timeout"]) {
    const {view,h,visible,key,record,rows,pose,now,step,c,memory:m,calls}=searchField();
    const start={...pose}, gate={...record};
    Object.assign(pose,gate,{x:gate.x-52});
    visible(52);
    let state=0x14,click=false;
    h.TryGetObjectPosition=()=>({...gate});
    h.CanUseObject=()=>click;
    h.TryGetObjectState=()=>state;
    if (mode==="other") rows[81].wcid++;
    view(now);
    view(now+(mode==="gap"?3200:700));
    if (mode==="click") click=true;
    if (mode==="contact") state=0x0c;
    if (mode==="moved") {
      gate.x+=tile({...gate,x:gate.x+2})===tile(gate)?2:-2;
      assert.equal(tile(gate),tile(record));
    }
    if (["click","contact","moved"].includes(mode)) view(now+1500);
    delete rows[81];
    Object.assign(pose,start);
    step(now+(mode==="timeout"?1802000:4200));
    assert.equal(c.goal?.kind,"scout",mode);
    assert.equal(c.goal?.frontier?.entrance,mode==="cold"?undefined:key,mode);
    assert.equal(c.portalBook.allows(key),true);
    assert.ok(m.portalFacts[key]);
    assert.deepEqual(calls,[]);
    c.detach();
  }
});

test("a substantial heal under live pressure can buy an exit from an outmatched outdoor group",()=>{
  for (const mode of ["confirmed","delayed","edge","few","quiet","small","similar","other cell","far",
      "indoors","estimated","no hit","old hit","miss","changed","locked","rejected","unconfirmed",
      "escaping","stamina","travel","expired","old order","future"]) {
    const rows={1:{wcid:671,flags:20,level:45,distance:39},2:{wcid:672,flags:20,level:23,distance:16},
      3:{wcid:673,flags:20,level:20,distance:32}};
    const f=scene(rows),{c,h,step,tick,memory:m,combat,events}=f;
    const v=c.stats.vitals[1],pose=h.snap.pose;
    pose.x=pose.y=96;
    if (mode==="indoors") pose.objCellId=0x32120102;
    if (mode==="few") delete rows[3];
    if (mode==="similar") rows[1].level=31;
    if (mode==="estimated") {m.types[671]={level:45};delete rows[1].level;}
    if (mode==="far") rows[1].distance=49;
    if (mode==="edge") rows[1].distance=48;
    if (mode==="other cell") {
      const position=h.TryGetObjectPosition;
      h.TryGetObjectPosition=g=>g===1?{...position(g),objCellId:0x32120102}:position(g);
    }
    tick(100);
    if (mode!=="quiet") combat.attacker=2;
    c.now=mode==="old hit"?100:mode==="delayed"?2300:5200;
    if (mode!=="no hit") c.encounters.event({kind:K.CHAT_RECEIVED,u32b:7,text:mode==="miss"?
      "You resist the spell cast by Someone.":"Someone burns you for 34 points with heat."});
    if (mode==="travel") c.arrived(0x32120001);
    if (mode==="locked") combat.locked=2;
    const sent=mode==="future"?8200:mode==="old order"?1200:5700;
    m.pending={kind:"heal",key:"heal:90",item:90,count:1,kit:true,toolWcid:732,
      vital:mode==="stamina"?3:1,before:mode==="unconfirmed"?100:mode==="small"?81:66,
      sent,retreat:mode==="escaping",interrupted:mode==="changed",refused:mode==="rejected"};
    v.current=100;
    step(mode==="expired"?15600:7900);
    const leaving=["confirmed","delayed","edge"].includes(mode);
    const r=events.find(e=>e.type==="retreat");
    assert.equal(!!r?.crowdedCare,leaving,mode);
    if (leaving) {
      assert.equal(m.pending,null,mode);
      assert.equal(c.bot.router.state,"WALK",mode);
      assert.ok(m.danger[tile(pose)]>c.now,mode);
      assert.equal(m.cooldown["risk:671"],undefined,mode);
      assert.equal(m.cooldown["risk:672"],undefined,mode);
      assert.equal(combat.allowTarget(2,4),false,mode);
      assert.equal(c.goal?.kind,"scout",mode);
      const [x]=worldXY(c.goal.objCellId,c.goal.x,c.goal.y);
      assert.ok(x<=worldXY(pose.objCellId,pose.x,pose.y)[0],mode);
      combat.attacker=undefined;
      pose.x-=34;
      tick(9300);
      assert.equal(events.some(e=>e.type==="retreat-end"),false,mode);
      delete rows[1];
      tick(9900);
      assert.equal(events.filter(e=>e.type==="retreat-end").length,1,mode);
    }
    c.detach();
  }
});

function trappedOutdoor(){
  const rows={1:{wcid:750,flags:20,itemType:16,distance:17,level:12}};
  const f=scene(rows),{combat,h,memory:m,c}=f,pose=h.snap.pose;
  const requests=[];
  pose.x=pose.y=96;
  pose.cellResolved=true;
  h.TryGetPlayerPoseLive=()=>({...pose,isOnGround:true,landblockId:pose.objCellId});
  h.RecallToLifestone=()=>!!requests.push(c.now);
  m.cooldown["risk:750"]=600000;
  combat.attacker=1;
  const walk=(from=500,to=110000)=>{
    for(let ms=from;ms<=to;ms+=500){
      m.progress=m.metrics.lastXpMs=ms;
      f.step(ms);
      if(requests.length)break;
    }
  };
  return {...f,walk,pose,rows,requests};
}

test("repeated attempts without a step can earn one recall despite distant missed attacks and incidental XP",()=>{
  const {c,memory:m,walk,requests,events,step}=trappedOutdoor();
  walk();
  assert.ok(events.filter(e=>e.type==="detour").length>=4);
  assert.equal(requests.length,1);
  assert.ok(requests[0]>=75000);
  assert.equal(m.pending?.kind,"recall");
  assert.equal(m.pending.reason,"no displacement");
  assert.equal(m.pending.destination,undefined);
  assert.equal(c.goal,undefined);
  step(c.now+3000);
  assert.equal(requests.length,1);
  m.pending.destination=0x41060011;
  c.arrived(m.pending.destination);
  step(c.now+1000);
  assert.ok(events.some(e=>e.type==="confirmed" && e.reason==="no displacement"));
  assert.ok(m.cooldown.recall>c.now);
  c.detach();
});

test("lack of displacement requires continuous failed walks and a low-risk departure",()=>{
  for(const mode of ["movement","height","lost","gap","travel","few walks","injured","drained","near",
      "danger","unclear","group","hidden attacker","hit","loss","locked","busy","cooldown",
      "midair","position","no host","refused","estimated"]) {
    const {c,walk,requests,h,memory:m,rows,combat,pose,events}=trappedOutdoor();
    if (mode==="few walks") h.GetBusyState=()=>true;
    walk(500,72500);
    assert.equal(requests.length,0,mode);
    if (mode==="movement") pose.x+=1;
    if (mode==="height") pose.z+=.4;
    if (mode==="lost") pose.cellResolved=false;
    if (mode==="travel") c.arrived(0x32120001);
    if (mode==="few walks") h.GetBusyState=()=>false;
    if (mode==="injured") c.stats.vitals[1].current=93;
    if (mode==="drained") c.stats.vitals[3].current=73;
    if (mode==="near") rows[1].distance=12;
    if (mode==="danger") rows[1].level=35;
    if (mode==="unclear") {delete rows[1].level;delete m.types[750];}
    if (mode==="group") rows[2]={...rows[1],wcid:752};
    if (mode==="hidden attacker") delete rows[1];
    if (mode==="hit") c.encounters.event({kind:K.CHAT_RECEIVED,u32b:7,text:"Someone burns you for 6 points with heat."});
    if (mode==="loss") m.lossAt=72000;
    if (mode==="locked") combat.locked=1;
    if (mode==="busy") h.GetBusyState=()=>true;
    if (mode==="cooldown") m.cooldown.recall=100000;
    if (mode==="midair") h.TryGetPlayerPoseLive=()=>({...pose,landblockId:pose.objCellId,isOnGround:false});
    if (mode==="position") h.TryGetPlayerPoseLive=()=>({...pose,landblockId:pose.objCellId,isOnGround:true,x:pose.x+1});
    if (mode==="no host") delete h.RecallToLifestone;
    if (mode==="refused") h.RecallToLifestone=()=>{requests.push(c.now);return false;};
    if (mode==="estimated") delete rows[1].level;
    walk(mode==="gap"?77000:73000,85500);
    assert.equal(requests.length,["refused","estimated"].includes(mode)?1:0,mode);
    if (mode==="refused") {
      assert.equal(m.pending,null);
      assert.ok(events.some(e=>e.type==="unconfirmed" && e.reason==="no displacement"));
      assert.ok(m.cooldown.recall>c.now);
    }
    c.detach();
  }
});

test("turning away from an outdoor entrance before contact pauses a walk without recording a refusal",()=>{
  for(const mode of ["crowd","health","reserve","interest","unsure","pressure","longer","later restricted",
      "later enemy","near","contact","attempted","walked","entry error","other","changed","blocked"]) {
    const {step,c,memory:m,rows,now,visible,calls,events,h,combat}=searchField();
    const gate=visible(22);
    step(now);
    const g=c.goal,key=g.key;
    assert.ok(g.untried,mode);
    const prior=structuredClone(m.places[key]);
    if (mode==="near") {h.snap.pose.x+=20;gate.distance=2;}
    if (mode==="contact") g.contactReported=true;
    if (mode==="attempted") g.issued=true;
    if (mode==="walked") g.approached=true;
    if (mode==="entry error") g.errorCode=17;
    if (mode==="other") delete g.untried;
    if (mode==="changed") gate.wcid++;
    if (mode==="longer") m.cooldown["seek:"+key]=now+1300000;
    const oldPack=c.pack;
    if (mode==="health") c.stats.vitals[1].current=94;
    else if (mode==="reserve") c.pack=()=>({kitUses:3,free:8});
    else if (mode==="interest") c.interactions.interested=()=>true;
    else if (mode==="unsure") h.TryGetObjectAppraisal=()=>null;
    else if (mode==="pressure") combat.attacker=9;
    else rows[9]={flags:20,wcid:781,distance:29,level:8};
    if (mode==="other") c.finish("unsafe");
    else if (mode==="blocked") c.finish("blocked");
    else step(now+2000);
    assert.deepEqual(calls,[],mode);
    assert.equal(m.portals[key],undefined,mode);
    const expected=["crowd","health","reserve","interest","unsure","pressure","longer","later restricted","later enemy"].includes(mode);
    const result=events.find(e=>e.type==="outcome" && e.key===key);
    assert.equal(!!result?.deferred,expected,mode);
    if (expected) {
      assert.equal(result.outcome,"unsafe",mode);
      assert.ok(result.reason,mode);
      assert.deepEqual(m.places[key],prior,mode);
      assert.equal(m.cooldown[key],now+62000,mode);
      assert.equal(m.cooldown["seek:"+key],now+(mode==="longer"?1300000:902000),mode);
      assert.ok(m.discovery.openings[key],mode);
      assert.equal(m.portalDenials?.[key],undefined,mode);
      c.pack=oldPack;
      combat.attacker=undefined;
      delete rows[9];
      c.stats.vitals[1].current=100;
      c.interactions.interested=()=>false;
      h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:mode==="later restricted"?{MaxLevel:8}:{}}});
      if (mode==="later enemy") rows[17]={flags:20,wcid:888,distance:33,level:12};
      step(now+61900);
      assert.notEqual(c.goal?.kind,"portal",mode);
      if (c.goal) c.finish("success");
      step(now+63000);
      assert.equal(c.goal?.kind==="portal",!["later restricted","later enemy"].includes(mode),mode);
      assert.deepEqual(calls,[],mode);
    } else assert.ok(m.places[key]?.failures>=1,mode);
    c.detach();
  }
});

test("aborting the approach to a profitable return preserves its measured record",()=>{
  const {memory:m,street,key,gate,now}=returnedField();
  const rows={82:{...gate,distance:15}};
  const {h,step,c,events}=scene(rows,[],m);
  Object.assign(h.snap.pose,street);
  h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{}});
  c.pack=()=>({kitUses:9,free:14});
  const time=now+2100000;
  m.elapsed=m.progress=time-100;
  const prior=structuredClone(m.places[key]),trip=structuredClone(m.portals[key]);
  step(time);
  assert.equal(c.goal?.repeatVisit,true);
  rows[8]={flags:20,wcid:817,distance:34,level:8};
  step(time+1100);
  assert.ok(events.some(e=>e.type==="outcome" && e.key===key && e.deferred));
  assert.deepEqual(m.places[key],prior);
  assert.deepEqual(m.portals[key],trip);
  delete rows[8];
  step(time+65500);
  assert.equal(c.goal?.repeatVisit,true);
  c.detach();
});

test("slow outdoor earnings can justify a distant search despite incidental XP and fresh ground",()=>{
  for (const mode of ["steady","previous level","adjusted","boundary","strong","recent","unlinked","short","few",
      "young","gap","missing","rollback","arrival","indoor","different","level","interrupted","cooling",
      "death","unread","denied","spent","tired","local","far","dry"]) {
    const f=searchField(0,mode==="local"?120:mode==="far"?2800:450);
    const {memory:m,c,now,pose,key,step,events,calls}=f, db=longLevel(f);
    const history=db.levelPace, start=history.start;
    db.xp=start.linkedXp+36000;
    m.metrics.lastXpMs=m.discovery.blocks.last=now-1000;
    if (mode==="dry") m.metrics.lastXpMs=now-180000;
    if (mode==="few") db.paid=start.paid+63;
    if (mode==="young") start.at+=10;
    if (mode==="previous level" || mode==="different") {
      db.paid=start.paid+10;
      history.recent=[{from:m.level-(mode==="different"?2:1),to:m.level,ms:3600000,linkedXp:36000,paid:80}];
    }
    if (mode==="missing") delete db.levelPace;
    if (mode==="cooling") m.cooldown.examineArea=now+500;
    if (mode==="death") m.recentDeaths=[now-420000];
    if (mode==="unread") delete m.portalFacts[key];
    if (mode==="denied") m.portalDenials={[key]:{at:now-1}};
    if (mode==="spent") c.pack=()=>({kitUses:5,free:20});
    if (mode==="tired") c.stats.vitals[3].current=73;
    const base=100000, amounts=mode==="strong"?[0,800,1300,1400]:mode==="recent"?[0,50,100,600]:
      mode==="unlinked"?[0,0,0,5000]:mode==="boundary"?[0,100,200,600]:[0,100,200,300];
    for (let i=0;i<4;i++) {
      if (i===0 && mode==="short" || i===1 && mode==="gap") continue;
      c.now=now-60000*(3-i);
      m.lastXp=base+amounts[i];
      if (i===1 && mode==="rollback") m.lastXp=base-100;
      if (i===1 && mode==="interrupted") m.lastXp=0;
      if (i===1 && mode==="level") m.level--;
      if (i===2 && mode==="level") m.level++;
      if (i===1 && mode==="arrival") c.voyages.arrived(null,pose.objCellId);
      if (i===2 && mode==="adjusted") c.now+=1;
      c.voyages.observe(i===1 && mode==="indoor"?{objCellId:0x01020101}:pose,1,1,true);
    }
    step(now);
    const slow=["steady","previous level"].includes(mode);
    const sought=slow || mode==="dry" || mode==="local";
    const search=events.find(e=>e.type==="entrance-search");
    assert.equal(!!search,sought,mode);
    assert.equal(c.goal?.frontier?.entrance,sought?key:undefined,mode);
    assert.equal(c.goal?.kind,"scout",mode);
    if (slow) assert.deepEqual(search.pace,{walk:100,recent:100,reference:600},mode);
    else assert.equal(search?.pace,undefined,mode);
    if (sought && mode!=="local") assert.equal(m.cooldown.examineArea,now+600000,mode);
    assert.deepEqual(calls,[],mode);
    assert.equal(Object.keys(m.portals).length,0,mode);
    c.detach();
  }
});

test("a windfall delays the slow walk comparison only until it ages out of the observation window",()=>{
  const f=searchField(),{c,now,pose,memory:m,key,events,calls}=f, db=longLevel(f);
  db.xp=db.levelPace.start.linkedXp+36000;
  m.lastXp=100000;
  for (let i=0;i<=5;i++) {
    c.now=now+i*60000;
    if (i) m.lastXp+=i===2?3000:100;
    m.metrics.lastXpMs=m.discovery.blocks.last=c.now;
    c.voyages.observe(pose,1,1,true);
    const lead=c.voyages.direction(pose,[],c.interactions.model.eligibleOpening);
    assert.equal(lead?.key,i===5?key:undefined,String(i));
  }
  const searches=events.filter(e=>e.type==="entrance-search");
  // The five extra minutes of unlinked XP age the combat reference too.
  assert.deepEqual(searches.map(e=>e.pace),[{walk:100,recent:100,reference:Math.round(36000/65)}]);
  assert.deepEqual(calls,[]);
  c.detach();
});

test("a nearby outdoor transfer from a previous life cannot take over a healthy search for a different entrance",()=>{
  for (const mode of ["appraised","hint","absent","unavailable","expired","too far","far transfer","supplies",
      "interior","recovery","recent loss","new restriction","danger","pause","denial","forgotten","unknown"]) {
    const f=searchField(0,mode==="too far"?152:68);
    const {pose,record,key,step,c,now,memory:m,events,calls,rows,h}=f;
    m.metrics.deaths=3;
    m.recentDeaths=[now-900000];
    if (mode!=="absent") {
      step(now);
      assert.equal(c.goal?.frontier?.entrance,key,mode);
      c.finish("success");
    }
    const near=mode==="too far"?{...pose,x:pose.x-16}:{...record,y:record.y+(mode==="far transfer"?54:8)};
    const old="portal:912:"+tile(near);
    m.portals[old]={wcid:912,from:near,life:2,at:now-1000000,cell:mode==="interior"?0x43120120:0x43120022};
    const distanceTo=p=>Math.hypot(p.x-pose.x,p.y-pose.y);
    if (mode!=="hint") rows[72]={wcid:912,itemType:65536,flags:0x40000,distance:distanceTo(near)};
    h.TryGetObjectPosition=i=>i===72?{...near}:{...record};
    if (mode==="supplies") c.pack=()=>({kitUses:3,free:19});
    if (mode==="recovery") m.lossAt=now-100;
    if (mode==="recent loss") m.recentDeaths=[now-120000];
    if (mode==="new restriction") m.portalFacts[key].requiresQuest=true;
    if (mode==="danger") m.danger[tile(pose)]=now+100000;
    if (mode==="pause") m.cooldown.untriedPortal=now+60000;
    if (mode==="denial") m.portalDenials={[key]:{at:now-200}};
    if (mode==="forgotten") delete m.discovery.openings[key];
    if (mode==="unknown") delete m.portalFacts[key];
    if (mode==="unavailable") m.cooldown["seek:"+key]=now+60000;
    step(now+(mode==="expired"?91000:3000));
    const held=mode==="hint" || mode==="appraised";
    assert.equal(events.some(e=>e.type==="transfer-deferred"),held,mode);
    if (held) {
      assert.equal(c.goal?.frontier?.entrance,key,mode);
      c.finish("success");
      pose.x=record.x+21;
      if (rows[72]) rows[72].distance=distanceTo(near);
      rows[81]={wcid:371,itemType:65536,flags:0x40000,distance:distanceTo(record)};
      step(now+9000);
      assert.equal(c.goal?.key,key,mode);
      assert.ok(c.goal?.untried,mode);
      step(now+11000);
      assert.equal(c.goal?.key,key,mode);
      assert.equal(events.filter(e=>e.type==="transfer-deferred").length,1,mode);
      assert.equal(m.portals[key],undefined,mode);
    } else assert.equal(c.goal?.returnPortal,old,mode);
    assert.equal(m.portals[old].life,2,mode);
    assert.deepEqual(calls,[],mode);
    c.detach();
  }
});

test("the cost of incoming attacks survives a broken lock without assigning harm to similar opponents",()=>{
  for (const mode of ["matched","reload","estimated","rare","small","few hits","few losses","unmatched","unknown",
      "other","variable","other level","changed","expired","fresh evade","unrelated","old format",
      "changed defence","untrained","player level","clock","missing","decay"]) {
    const f=exposureFixture(),{c,stats,memory:m,policy,fire,row,attach}=f;
    const actor={wcid:56,level:24};
    m.types={56:{level:24},78:{level:24}};
    const hits=mode==="few hits"?2:mode==="small"?12:mode==="decay"?50:4;
    const damage=mode==="small"?10:mode==="few losses"?21:mode==="few hits"?70:30;
    for (let i=0;i<hits;i++) fire(false,mode==="unmatched" && i%2?78:56,24,damage);
    for (let i=0;i<(mode==="rare"?20:6);i++) fire(true);
    const r=m.training.samples.magic.sources["56/24"];
    if (mode==="estimated") {delete actor.level; actor.estimate=24;}
    if (mode==="unknown") delete actor.level;
    if (mode==="other") actor.wcid=78;
    if (mode==="variable") m.types[56].variable=true;
    if (mode==="other level") actor.level=23;
    if (mode==="changed") row.current++;
    if (mode==="expired") c.now+=300000;
    if (mode==="fresh evade") {c.now+=300000;fire(true);}
    if (mode==="unrelated") {c.now+=300000;fire(false,78);}
    if (mode==="old format") r.pop();
    if (mode==="changed defence") {row.base++;row.current++;}
    if (mode==="untrained") row.training=1;
    if (mode==="player level") stats.level++;
    if (mode==="clock") c.now=r[3]-100;
    if (mode==="missing") delete m.types[56];
    if (mode==="reload") m.training=structuredClone(m.training);
    if (mode==="decay") assert.equal(r[3],c.now-600);
    const expected=["matched","reload","estimated","decay"].includes(mode);
    assert.equal((mode==="reload"?attach():policy).costly(actor),expected?"magic":undefined,mode);
    assert.equal(policy.costly({wcid:78,level:24}),undefined,mode);
  }
});

test("recent high damage can deter a voluntary outdoor pull without changing defence or a live lock",()=>{
  for (const mode of ["melee","missile","magic","near","old","variable","changed","locked","attacked","defended",
      "quest","seeking","other","inside","unknown","known estimate","committed"]) {
    const rows={9:{flags:20,wcid:705,name:"9",level:26,distance:mode==="near"?12:mode==="defended"?3:36}};
    const f=scene(rows),{c,memory:m,combat,h,step,events}=f, now=720000;
    const channel=mode==="missile" || mode==="magic"?mode:"melee";
    m.types[705]={level:26,variable:mode==="variable"};
    c.stats.skills={701:{training:2,base:23,current:27,ranks:8}};
    const source=mode==="other"?"706/26":"705/26";
    m.training={samples:{[channel]:{id:701,training:2,level:26,base:23,bonus:4,start:now-310000,at:now-500,
      sources:{[source]:[14,9,1350,now-(mode==="old"?300000:1000)]}}}};
    if (mode==="changed") c.stats.skills[701].current++;
    if (mode==="locked") combat.locked=9;
    if (mode==="defended" || mode==="attacked") combat.attacker=9;
    if (mode==="quest") c.interactions.wantsHunt=guid=>guid===9;
    if (mode==="seeking") c.interactions.seeking=id=>id===705;
    if (mode==="inside") h.snap.pose.objCellId=0x32120110;
    if (mode==="unknown" || mode==="known estimate") delete rows[9].level;
    if (mode==="unknown") delete m.types[705];
    if (mode==="committed") c.goal={kind:"hunt",guid:9,wcid:705,key:"creature:705",start:now-500,xp:0};
    step(now);
    const warn=["melee","missile","magic","near","known estimate"].includes(mode);
    assert.equal(!!c.fieldContext()?.costly,warn,mode);
    if (warn) {
      assert.notEqual(c.goal?.kind,"hunt",mode);
      assert.equal(combat.allowTarget(9,12),false,mode);
      if (mode!=="known estimate") assert.ok(events.some(e=>e.type==="decision" && e.passedCostly===1),mode);
      combat.attacker=9;
      assert.equal(combat.allowTarget(9,3),true,mode);
    } else if (["old","changed","other","locked","defended","committed"].includes(mode))
      assert.equal(combat.allowTarget(9,3),true,mode);
    assert.equal(m.cooldown["risk:705"],undefined,mode);
    c.detach();
  }
});

test("only a uniquely visible recent attacker can leave a warning during treatment or retreat",()=>{
  for (const mode of ["matched","ambiguous","missing","stale","speech","mixed","no health","unknown defence"]) {
    const rows={7:{name:"First",wcid:740,flags:20,distance:18,level:26}};
    if (mode==="ambiguous") rows[8]={...rows[7],wcid:741};
    const {tick,h,c,combat,memory:m}=scene(rows);
    c.stats.skills={702:{training:2,base:22,current:27,ranks:7}};
    h.TryGetPracticeSkills=()=>mode==="unknown defence"?[]:[{id:702,description:"Resist spells."}];
    const study=c.encounters;
    for (let i=0;i<4;i++) {
      tick(1000000+5000*i);
      study.event({kind:K.VITAL_HEALTH,f32:99,u32:100,u32b:mode==="no health"?0:100});
      if (mode==="stale") c.now+=1200;
      const label=mode==="missing" || mode==="mixed" && i===1?"Stranger":"First";
      study.event({kind:K.CHAT_RECEIVED,u32b:mode==="speech"?2:5,text:label+" burns you for 26 points with a spark."});
    }
    tick(1020000);
    assert.equal(!!c.fieldContext().costly,mode==="matched",mode);
    assert.equal(m.encounters.bouts,0,mode);
    assert.equal(m.encounters.paid,0,mode);
    assert.equal(combat.allowTarget(7,18),mode!=="matched",mode);
    if (mode==="matched") {
      assert.deepEqual(m.training.samples.magic.sources["740/26"],[4,0,1040,1015000]);
      tick(1315000);
      assert.equal(c.fieldContext().costly,undefined);
      assert.equal(combat.allowTarget(7,18),true);
    }
    c.detach();
  }
});

test("only a matched withdrawal can lengthen a costly warning against a much smaller opponent",()=>{
  for (const mode of ["delayed","estimated","evades","won","different","similar","changed style","late",
      "no retreat","missing loss","few hits","different source","interruption","old record","cooled"]) {
    const lv=mode==="similar"?20:12;
    const rows={6:{name:"Amber",flags:20,level:lv,wcid:95,distance:17}};
    const {c,combat,memory:m,tick,h}=scene(rows), study=c.encounters, start=100000;
    combat.mode=2;
    c.stats.skills={702:{training:2,base:22,current:27,ranks:7}};
    h.TryGetPracticeSkills=()=>[{id:702,description:"Resist spells."}];
    const actor={guid:6,wcid:95,level:lv,at:start};
    tick(start);
    if (mode==="estimated") {delete rows[6].level;delete actor.level;actor.estimate=lv;}
    const spell=()=>study.event({kind:K.CHAT_RECEIVED,u32b:5,
      text:"Amber burns you for "+(mode==="missing loss"?16:20)+" points with a spark."});
    study.track(actor);
    if (mode==="different source")
      study.event({kind:K.COMBAT_EVENT,text:JSON.stringify({type:"damageTaken",attackerName:"Amber",damage:20})});
    else spell();
    c.now+=250;
    study.finish(mode==="no retreat"?"lost":"retreats");
    if (mode==="different source") spell();
    spell();
    if (mode!=="few hits") spell();
    if (mode==="won" || mode==="interruption") {
      study.track(actor);
      study.finish(mode==="won"?"wins":"lost");
    }
    if (mode==="evades") for(let i=0;i<17;i++)
      study.event({kind:K.COMBAT_EVENT,text:JSON.stringify({type:"evadedAttacker",attackerName:"Amber"})});
    if (mode==="old record") m.training.samples.magic.sources["95/"+lv].pop();
    if (mode==="different") rows[6].wcid=96;
    if (mode==="changed style") h.GetCurrentCombatMode=()=>4;
    if (mode==="cooled") {
      const r=m.training.samples.magic.sources["95/"+lv];
      r[3]=start;
    }
    tick(start+(mode==="late"?1800250:mode==="cooled"?1800000:1200000));
    const held=["delayed","estimated","evades"].includes(mode);
    assert.equal(!!c.fieldContext()?.costly,held,mode);
    if (held) {
      assert.equal(combat.allowTarget(6,17),false,mode);
      combat.attacker=6;
      assert.equal(combat.allowTarget(6,2),true,mode);
    }
    c.detach();
  }
});

function blockedRetreats(mode) {
  const kit={guid:93,wcid:94,itemType:128,flags:0x10000,stackSize:1,equipMask:0};
  const rows={1:{name:"1",flags:20,wcid:433,level:20,distance:2}};
  const distant=mode.startsWith("distant");
  if (distant) rows[1].distance=mode==="distant far"?63:32;
  const f=scene(rows,[kit]),{c,h,combat,events,step,memory:m}=f;
  const {s}=flightFixture(), pose=h.snap.pose, hp=c.stats.vitals[1], requests=[];
  s.terrainHeightAt=()=>1;
  h.s=s;
  let charges=12;
  h.GetPlayerId=()=>91;
  h.TryGetObjectIntProperty=(g,k)=>k===1?(g===93?kit.itemType:16):g===93 && k===92?charges:undefined;
  h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{Structure:charges},floats:{HealkitMod:1}}});
  h.UseItemOnTarget=()=>true;
  h.TryGetPlayerPoseLive=()=>({...pose,isOnGround:mode!=="air",landblockId:pose.objCellId});
  h.RecallToLifestone=()=>{requests.push(c.now);return mode!=="rejected";};
  m.sanctuary={...outdoorLanding(0x33130004),z:39,wcid:668,at:100};
  if (mode==="unbound") delete m.sanctuary;
  if (mode==="close") Object.assign(m.sanctuary,pose);
  if (mode==="danger") m.danger[tile(m.sanctuary)]=90000;
  if (mode==="cooldown") m.cooldown.recall=90000;
  combat.attacker=1;
  const noCare=mode==="empty" || mode==="stocked";
  if (noCare) f.inventory.length=0;
  if (mode==="stocked") c.pack=()=>({kitUses:1,free:7});
  const losses=noCare?[500,30500,61500]:[500,18500,36500];
  for (let ms=500;ms<=(noCare?82000:62000) && !requests.length;ms+=500) {
    if (losses.includes(ms)) hp.current=42;
    if (distant && mode!=="distant no hits" && ms%4000===0) hp.current--;
    if (mode==="distant drift" && ms%2000===0) pose.x+=.6;
    if (mode==="distant indoors") h.TryGetObjectPosition=()=>({...pose,x:pose.x+32,objCellId:0x32120100});
    if (mode==="distant gap" && ms%5000>=1000) continue;
    if (mode==="distant stopped" && ms>=40000) combat.attacker=0;
    if (mode==="distant never ready") h.GetBusyState=()=>true;
    if (noCare && losses.includes(ms-1000)) hp.current=94;
    if (m.pending?.kind==="heal" && ms-m.pending.sent>=1000) {
      hp.current=97;
      charges--;
    }
    if (mode==="moved" && ms===35000) pose.x+=1;
    if (mode==="lost" && ms===35000) combat.attacker=undefined;
    if (mode==="lost" && ms===35500) combat.attacker=1;
    if (mode==="gap" && ms>=32000 && ms<=35000) continue;
    if (mode==="tired" && ms>=50000) c.stats.vitals[3].current=35;
    if (mode==="hurt" && ms>=50000) hp.current=88;
    if (mode==="locked" && ms>=50000) combat.locked=1;
    if (mode==="missed" && ms===36500) hp.current=97;
    if (mode.startsWith("window") && ms>=45500) {
      hp.current=ms>=53000 && ms<55000?96:83;
      rows[1].level=99;
      if (mode==="window-busy") h.GetBusyState=()=>ms>=53000 && ms<55000;
      if (mode==="window-casting") h.snap.castBusy=ms>=53000 && ms<55000;
      if (mode==="window-step" && ms===52000) pose.x+=1;
      if (mode==="window-tired") c.stats.vitals[3].current=39;
      if (mode==="window-unready") h.GetCurrentCombatMode=()=>2;
    }
    step(ms);
  }
  return {...f,requests,hp,rows};
}

test("two failed withdrawals and repeated treatment can earn one recall to a confirmed distant stone",()=>{
  const {c,requests,memory:m,events,step}=blockedRetreats("ready");
  assert.ok(events.filter(e=>e.type==="retreat-end" && e.blocked).length>=2);
  assert.equal(requests.length,1);
  assert.equal(m.pending.kind,"recall");
  assert.equal(m.pending.trapped,true);
  assert.ok(m.pending.heals>=2);
  assert.ok(m.pending.attempts>=2);
  assert.ok(m.cooldown.recall>=c.now+900000);
  step(c.now+2000);
  assert.equal(requests.length,1);
  m.pending.destination=m.sanctuary.objCellId;
  c.arrived(m.pending.destination);
  step(c.now+500);
  assert.ok(events.some(e=>e.type==="confirmed" && e.kind==="recall" && e.trapped));
  c.detach();
});

test("a cornered runner can use a brief safe recall window between three failed walks and the next timeout",()=>{
  for (const mode of ["window","window-busy","window-casting","window-step","window-tired","window-unready"]) {
    const {c,requests,memory:m,events,step}=blockedRetreats(mode);
    assert.equal(requests.length,mode==="window"?1:0,mode);
    if (mode==="window") {
      assert.ok(requests[0]>=53000 && requests[0]<55000);
      assert.equal(m.pending?.inFlight,true);
      assert.ok(m.pending.attempts>=3 && m.pending.heals>=2);
      assert.equal(c.bot.router.state,"IDLE");
      assert.equal(events.filter(e=>e.type==="retreat-end" && e.recalling).length,1);
      step(c.now+500);
      assert.equal(requests.length,1);
      assert.ok(!events.some(e=>e.type==="confirmed" && e.kind==="recall"));
    }
    c.detach();
  }
});

test("emergency recall requires an observed binding, no progress and a healthy uncommitted moment",()=>{
  for (const mode of ["unbound","close","danger","cooldown","moved","lost","gap","air","tired","hurt","locked","missed"]) {
    const {c,requests,events}=blockedRetreats(mode);
    assert.equal(requests.length,0,mode);
    assert.ok(!events.some(e=>e.kind==="recall" && e.trapped),mode);
    c.detach();
  }
});

test("a failed emergency recall yields to treatment and cannot claim an unrelated arrival",()=>{
  for (const mode of ["wrong","indoor","rejected","interrupted","busy","timeout","changed"]) {
    const {c,requests,hp,memory:m,events,step,h}=blockedRetreats(mode);
    assert.equal(requests.length,1,mode);
    if (mode==="wrong" || mode==="indoor" || mode==="changed") {
      m.pending.destination=mode==="changed"?m.sanctuary.objCellId:mode==="indoor"?0x33130100:0x51110001;
      if (mode==="changed") m.sanctuary.at=c.now;
      c.arrived(m.pending.destination);
      step(c.now+500);
    } else if (mode==="interrupted" || mode==="busy") {
      step(c.now+1500);
      c.encounters.event({kind:K.COMBAT_EVENT,text:JSON.stringify({type:"damageTaken",attackerName:"1",damage:36})});
      hp.current=59;
      h.GetBusyState=()=>mode==="busy";
      step(c.now+1000);
      if (mode==="busy") {
        assert.equal(m.pending?.kind,"recall");
        h.GetBusyState=()=>false;
        step(c.now+500);
      }
      assert.equal(m.pending?.kind,"heal",mode);
    } else step(c.now+31000);
    assert.equal(events.filter(e=>e.kind==="recall" && e.type==="unconfirmed").length,1,mode);
    assert.ok(!events.some(e=>e.kind==="recall" && e.type==="confirmed"),mode);
    assert.equal(requests.length,1,mode);
    assert.ok(m.cooldown.recall>c.now,mode);
    c.detach();
  }
});

test("a trapped defender keeps a visibly winning close lock only while the whole exchange is inexpensive",()=>{
  for (const mode of ["steady","ceiling","hurt","other hit","missed","no evades","fading","stopped","unmeasured",
      "far","different","moved","drained","neighbour","change","penalty","no trap","wait"]) {
    const {c,combat,rows,h,tick,events,hp,memory:m}=mode==="no trap" ?
      (()=>{
        const rows={1:{name:"1",flags:20,wcid:449,distance:2}};
        const f=scene(rows);
        return {...f,rows,hp:f.c.stats.vitals[1]};
      })() : blockedRetreats("unbound");
    const defender=rows[1];
    defender.wcid=449;
    delete defender.level;
    defender.health=1;
    const start=c.now+500, first=events.length;
    const signal=d=>c.encounters.event({kind:K.COMBAT_EVENT,text:JSON.stringify(d)});
    hp.current=100;
    combat.locked=combat.attacker=1;
    combat.mode=2;
    if (mode==="penalty") h.TryGetVitae=()=>.95;
    tick(start);
    for (let elapsed=500;elapsed<=16500;elapsed+=500) {
      if (elapsed%2000===0) {
        if (mode!=="missed" && !(mode==="stopped" && elapsed>10000))
          signal({type:"damageDealt",defenderName:"1",damage:5});
        if (mode!=="no evades") signal({type:"evadedAttacker",attackerName:"1"});
        if (mode!=="fading" || elapsed<=10000) defender.health-=.04;
      }
      if (elapsed===14000) {
        if (mode==="far") defender.distance=6;
        if (mode==="other hit") signal({type:"damageTaken",attackerName:"Elsewhere",damage:6});
        if (mode==="different") combat.attacker=2;
        if (mode==="moved") h.snap.pose.y+=1;
        if (mode==="drained") c.stats.vitals[3].current=54;
        if (mode==="neighbour") rows[2]={name:"2",wcid:753,flags:20,level:12,distance:5};
        if (mode==="change") combat.mode=4;
        if (mode==="unmeasured") defender.health=-1;
        if (mode==="hurt") hp.current=94;
      }
      if (elapsed===15000 && mode==="hurt") hp.current=100;
      if (mode==="wait" && elapsed>=14500 && elapsed<16500) continue;
      tick(start+elapsed);
    }
    const held=mode==="steady" || mode==="ceiling";
    assert.equal(events.slice(first).some(e=>e.type==="cornered-defence"),held,mode);
    assert.equal(events.slice(first).some(e=>e.type==="retreat"),!held,mode);
    if (held) {
      for(let elapsed=17000;elapsed<=35500;elapsed+=500) {
        if (mode==="steady") signal({type:"damageTaken",attackerName:"1",damage:17});
        if (elapsed%2000===0) {
          signal({type:"damageDealt",defenderName:"1",damage:6});
          defender.health-=.02;
        }
        tick(start+elapsed);
        if (events.slice(first).some(e=>e.type==="retreat")) break;
      }
      assert.equal(c.now-start,mode==="steady"?17000:35500,mode);
      assert.equal(events.slice(first).filter(e=>e.type==="cornered-defence").length,1,mode);
      assert.ok(events.slice(first).some(e=>e.type==="retreat"),mode);
    }
    c.detach();
  }
});

test("without known kit charges a third blocked escape can justify recall after a full minute",()=>{
  for (const mode of ["empty","stocked"]) {
    const {c,requests,memory:m,events}=blockedRetreats(mode);
    assert.ok(events.filter(e=>e.type==="retreat-end" && e.blocked).length>=3,mode);
    assert.equal(requests.length,mode==="empty"?1:0,mode);
    if (mode==="empty") {
      assert.ok(requests[0]>=75500);
      assert.equal(m.pending.attempts,3);
      assert.equal(m.pending.heals,0);
    }
    c.detach();
  }
});

function kitSource() {
  const rows={1:{name:"1",flags:20,wcid:318,distance:18,level:10}};
  const loot={enabled:true,state:"SCAN"};
  const f=progressPair(0,rows,loot),{memory:m,h,now,c,inventory}=f;
  const db=longLevel(f);
  c.pack=()=>({free:9,kitUses:0});
  inventory.push({guid:91,flags:2,wcid:227,itemType:128,equipMask:0});
  h.TryGetObjectAppraisal=guid=>guid===91?{guid,identifySuccess:true,properties:{}}:null;
  m.kitTypes.push(119);
  m.kitVitals={119:1};
  m.types[318]={level:10,variable:false};
  const src=m.discovery.sources["318:119"]={creature:318,item:119,n:2,at:now-720000};
  return {...f,loot,rows,src,profile:db.profiles["318/2"]};
}

test("a depleted pack allows a single short hunt for a repeated kit source",()=>{
  const {c,step,tick,combat,now,events,src,memory:m}=kitSource();
  step(now);
  assert.equal(c.goal?.kind,"hunt");
  assert.equal(c.goal?.forSupplies,119);
  assert.equal(events.filter(e=>e.kind==="hunt" && e.forSupplies===119).length,1);
  assert.equal(src.tried,src.at);
  assert.equal(m.cooldown.sourceTrial,now+600000);
  assert.equal(combat.allowTarget(1,18),true);
  tick(now+12000);
  assert.equal(combat.allowTarget(1,18),false);
  combat.locked=1;
  assert.equal(combat.allowTarget(1,18),true);
});

test("a kit source needs distinct recent receipts, stable levels, and clean paid wins in this style",()=>{
  for (const mode of ["once","too old","future","mismatch","consumed","renewed","dry","two dry","no wins",
      "loss","paid","cost","previous","missing level","wrong enemy","variable","other style","stale",
      "earning","other item","stamina","conflict","legacy","old reserve","old stamina"]) {
    const {c,step,h,now,src,memory:m,profile:p,inventory}=kitSource();
    if (mode==="once") src.n=1;
    if (mode==="too old") src.at=now-21600000;
    if (mode==="future") src.at=now+1;
    if (mode==="mismatch") src.creature++;
    if (mode==="consumed" || mode==="renewed") src.tried=src.at;
    if (mode==="renewed") {src.at++;src.n++;}
    if (mode==="dry" || mode==="two dry")
      m.discovery.searches={318:{at:now-200000,dry:mode==="dry"?3:2}};
    if (mode==="no wins") p.v[0]=p.v[1]=p.v[6]=2;
    if (mode==="loss") p.v[1]--;
    if (mode==="paid") p.v[6]--;
    if (mode==="cost") p.v[9]++;
    if (mode==="previous") p.level--;
    if (mode==="missing level") p.enemy=0;
    if (mode==="wrong enemy") p.enemy++;
    if (mode==="variable") m.types[318].variable=true;
    if (mode==="other style") h.GetCurrentCombatMode=()=>4;
    if (mode==="stale") p.at=now-21600000;
    if (mode==="earning") m.discovery.yields[318].mean=150;
    if (mode==="other item") src.item++;
    if (mode==="stamina") m.kitVitals[119]=3;
    if (mode==="conflict") m.kitVitals[119]=0;
    if (mode==="legacy" || mode.startsWith("old ")) delete m.kitVitals;
    if (mode==="old reserve") c.pack=()=>({free:9,kitUses:1});
    if (mode==="old stamina") {
      inventory[0].itemType=32;
      h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{BoosterEnum:4,BoostValue:5}}});
    }
    step(now);
    const allow=["renewed","legacy","two dry"].includes(mode);
    assert.equal(!!c.goal?.forSupplies,allow,mode);
    assert.equal(!!m.cooldown.sourceTrial,allow,mode);
  }
});

test("a supply hunt gives way to reserves, safety, other work and changes before contact",()=>{
  for (const mode of ["kit","health","unknown","room","cooldown","trip","threat","hurt","fatigue","loot",
      "pressure","danger","company","far","border","recovery","opening","replenished","new crowd","locked"]) {
    const {c,step,tick,h,now,rows,combat,loot,memory:m,inventory}=kitSource();
    if (mode==="kit") c.pack=()=>({free:9,kitUses:6});
    if (mode==="health") {
      inventory[0].itemType=32;
      h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{BoosterEnum:2,BoostValue:5}}});
    }
    if (mode==="unknown") inventory.length=0;
    if (mode==="room") c.pack=()=>({free:8,kitUses:0});
    if (mode==="cooldown") m.cooldown.sourceTrial=now+1;
    if (mode==="trip") m.discovery.outing={start:now-500,home:{...h.snap.pose},radius:300,mean:81};
    if (mode==="threat") m.cooldown["risk:318"]=now+4000;
    if (mode==="hurt") c.stats.vitals[1].current=94;
    if (mode==="fatigue") c.stats.vitals[3].current=78;
    if (mode==="loot") loot.enabled=false;
    if (mode==="pressure") combat.attacker=1;
    if (mode==="danger") m.danger[tile(h.snap.pose)]=now+1;
    if (mode==="company") rows[2]={...rows[1],distance:31};
    if (mode==="far") rows[1].distance=25;
    if (mode==="border") rows[1].distance=24;
    if (mode==="recovery") m.lossAt=now-1000;
    if (mode==="opening") rows[3]={distance:10,wcid:93,itemType:65536,flags:0x40000};
    if (mode==="locked") combat.locked=1;
    step(now);
    const allow=["replenished","new crowd","border"].includes(mode);
    assert.equal(!!c.goal?.forSupplies,allow,mode);
    if (mode==="replenished") c.pack=()=>({free:9,kitUses:12});
    if (mode==="new crowd") rows[2]={...rows[1],distance:27};
    if (mode==="new crowd" || mode==="replenished") {
      tick(now+500);
      assert.equal(combat.allowTarget(1,18),false,mode);
    }
  }
});

test("an unmeasured supply lead can prompt identification but cannot authorize pursuit",()=>{
  for (const mode of ["missing","one","spent","different","matched"]) {
    const {c,step,now,rows,ids,src,combat}=kitSource();
    delete rows[1].level;
    if (mode==="one") src.n=1;
    if (mode==="spent") src.tried=src.at;
    step(now);
    assert.equal(!!c.goal?.forSupplies,false,mode);
    assert.equal(combat.allowTarget(1,18),false,mode);
    assert.equal(ids.includes(1),!["one","spent"].includes(mode),mode);
    if (mode==="different" || mode==="matched") {
      rows[1].level=mode==="different"?11:10;
      c.finish("interrupted");
      step(now+1300);
      assert.equal(!!c.goal?.forSupplies,mode==="matched",mode);
    }
  }
});

test("a kit role needs a charged carried appraisal and becomes uncertain on conflicting evidence",()=>{
  const stock=[{guid:33,wcid:93,flags:0x10000,itemType:128,stackSize:1,equipMask:0}];
  const f=scene({},stock),{memory:m,h,tick,c}=f;
  let charges=0,boost=4;
  h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{
    ints:{Structure:charges,BoosterEnum:boost},floats:{HealkitMod:1}}});
  tick(1000);
  assert.deepEqual(m.kitTypes,[]);
  assert.equal(m.kitVitals,undefined);
  charges=2;
  tick(2000);
  assert.equal(m.kitVitals[93],3);
  assert.equal(c.pack().kitUses,0);
  boost=2;
  tick(3000);
  assert.equal(m.kitVitals[93],0);
  assert.equal(c.pack().kitUses,2);
  tick(4000);
  assert.equal(m.kitVitals[93],0);
  for (let i=0;i<18;i++) {
    stock[0].wcid++;
    tick(5000+i*500);
  }
  assert.equal(m.kitTypes.length,16);
  assert.equal(Object.keys(m.kitVitals).length,16);
  assert.equal(m.kitVitals[94],1);
  assert.equal(m.kitVitals[111],undefined);
});

test("a supply hunt rechecks the measured individual up to contact without suppressing defence",()=>{
  for (const mode of ["missing","changed","variable","moved","close defence","vital"]) {
    const {c,now,rows,combat,step,tick,memory:m}=kitSource();
    step(now);
    assert.equal(c.goal?.forSupplies,119);
    if (mode==="missing") delete rows[1].level;
    if (mode==="changed") rows[1].level++;
    if (mode==="variable") m.types[318].variable=true;
    if (mode==="moved") rows[1].distance=28;
    if (mode==="vital") c.stats.vitals[1].current=80;
    if (mode==="close defence") {
      combat.attacker=1;
      rows[1].distance=3;
      c.stats.vitals[1].current=80;
    }
    tick(now+500);
    assert.equal(combat.allowTarget(1,rows[1].distance),mode==="close defence",mode);
  }
});

test("a depleted field walk leaves room for opponents outside the recovery budget",()=>{
  for (const mode of ["unmeasured","recovery","estimated","healthy","known","first pack","booster","supplied"]) {
    const rows={},f=scene(rows),{h,memory:m,c,step,events,inventory}=f;
    const penalty=["recovery","estimated"].includes(mode);
    h.TryGetVitae=()=>penalty?.9:1;
    if (mode!=="first pack") m.kitTypes.push(42);
    if (mode==="booster") {
      inventory.push({guid:5,wcid:18,flags:0x8000,itemType:32,equipMask:0});
      h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{BoosterEnum:2,BoostValue:10}}});
    }
    if (mode==="supplied") c.pack=()=>({free:14,kitUses:8});
    const pose=h.snap.pose;
    pose.x=pose.y=96;
    step(1200);
    const g=c.goal;
    assert.equal(g.kind,"scout");
    rows[3]={flags:20,wcid:94,distance:21};
    if (mode==="known") rows[3].level=12;
    if (mode==="healthy" || mode==="recovery") rows[3].level=25;
    if (mode==="estimated") m.types[94]={level:25,variable:false};
    h.TryGetObjectPosition=()=>({...pose,x:pose.x+21*Math.cos(g.bearing),y:pose.y+21*Math.sin(g.bearing)});
    step(1900);
    assert.equal(events.some(e=>e.type==="outcome" && e.reason==="hazard"),
      ["unmeasured","recovery","estimated"].includes(mode),mode);
  }
});

test("a depleted field walk avoids an unknown probe but keeps a close defensive lock",()=>{
  for (const mode of ["depleted","attacked","locked","supplied","first pack","stable"]) {
    const rows={},f=scene(rows),{memory:m,c,tick,combat,h}=f;
    if (mode!=="first pack") m.kitTypes.push(12);
    if (mode==="supplied") c.pack=()=>({kitUses:1,free:11});
    tick(1000);
    h.snap.pose.x+=14;
    rows[1]={flags:20,wcid:80,distance:4,name:"1"};
    if (mode==="stable") m.types[80]={level:20,variable:false};
    tick(2000);
    if (mode==="attacked") combat.attacker=1;
    if (mode==="locked") combat.locked=1;
    tick(5600);
    assert.equal(combat.allowTarget(1,4),mode!=="depleted",mode);
  }
});

test("a lost lock under fresh fire with no care can start an earlier outdoor retreat",()=>{
  for (const mode of ["depleted","unknown","quiet","supplied","past","healthy","first pack","miss","in budget","locked"]) {
    const f=scene({1:{flags:20,wcid:88,name:"1",distance:7,level:mode==="unknown"?0:mode==="in budget"?20:25}});
    const {c,memory:m,tick,combat,h,events}=f;
    h.TryGetVitae=()=>.9;
    if (mode!=="first pack") m.kitTypes.push(19);
    if (mode==="supplied") c.pack=()=>({free:12,kitUses:2});
    if (mode!=="quiet") combat.attacker=1;
    tick(500);
    c.now=1000;
    c.encounters.event({kind:K.CHAT_RECEIVED,u32b:7,text:mode==="miss"?
      "You resist the spell cast by Someone.":"Someone burns you for 33 points with heat."});
    c.stats.vitals[1].current=mode==="healthy"?71:67;
    if (mode==="locked") combat.locked=1;
    tick(mode==="past"?4400:1300);
    assert.equal(events.some(e=>e.type==="retreat" && e.unprotected),
      ["depleted","unknown"].includes(mode),mode);
  }
});

function repeatedRetreats(mode) {
  const rows={4:{name:"Azure",wcid:381,flags:20,distance:17,level:13}};
  const f=scene(rows),{c,h,memory:m,tick,combat}=f, study=c.encounters;
  combat.mode=2;
  const start=100000;
  m.kitTypes.push(63);
  if (mode==="supplied" || mode==="penalty") c.pack=()=>({free:10,kitUses:6});
  c.stats.skills={701:{training:2,base:19,current:24,ranks:6}};
  h.TryGetPracticeSkills=()=>[{id:701,description:"Resist spells."}];
  h.TryGetVitae=()=>mode==="penalty"?.95:1;
  tick(start);
  if (mode==="estimate") delete rows[4].level;
  const count=mode==="once"?1:2;
  let end;
  for (let i=0;i<count;i++) {
    const at=start+5000*i, actor={guid:4,wcid:381,level:rows[4].level,at};
    tick(at);
    study.track(actor);
    for (let j=0;j<2;j++) {
      const label=mode==="unmatched" && i?"Other":"Azure";
      const damage=mode==="low"?13:mode==="minimum"?15:20;
      if (mode==="mixed" && i) study.event({kind:K.COMBAT_EVENT,text:JSON.stringify({
        type:"damageTaken",attackerName:label,damage})});
      else study.event({kind:K.CHAT_RECEIVED,u32b:5,text:label+" burns you for "+damage+" points with a spark."});
    }
    for (let j=0;j<8;j++)
      study.event(mode==="resisted"?{kind:K.CHAT_RECEIVED,u32b:5,text:"You resist the spell cast by Azure."}:
        {kind:K.COMBAT_EVENT,text:JSON.stringify({type:"evadedAttacker",attackerName:"Azure"})});
    c.now+=500;
    study.finish("retreats");
    end=c.now;
  }
  if (["lost","wins","deaths"].includes(mode)) {
    study.track({guid:4,wcid:381,level:13,at:c.now});
    study.finish(mode);
  }
  if (mode==="style") h.GetCurrentCombatMode=()=>8;
  if (mode==="wrong level") rows[4].level++;
  if (mode==="other type") rows[4].wcid++;
  if (mode==="variable") m.types[381].variable=true;
  if (mode==="level up") c.stats.level++;
  if (mode==="missing") delete m.encounters.profiles["381/2"].sources;
  if (mode==="more health") c.stats.vitals[1]={current:160,max:160};
  c.stats.skills[701].current--;
  const now=end+(mode==="expired"?3600000:2700000);
  if (mode==="future") m.encounters.profiles["381/2"].at=now+1;
  if (mode==="locked") combat.locked=4;
  if (mode==="committed") c.goal={kind:"hunt",guid:4,wcid:381,key:"creature:381",start:now-500,xp:0};
  if (mode==="defending") combat.attacker=4;
  tick(now);
  return {...f,now,rows};
}

test("repeated costly withdrawals protect a depleted player through a change of defence",()=>{
  for (const mode of ["empty","penalty","estimate","minimum","once","mixed","low","unmatched","resisted",
      "expired","future","style","wrong level","other type","variable","level up","more health","missing",
      "wins","lost","deaths","supplied","locked","committed","defending"]) {
    const {combat,c,memory:m}=repeatedRetreats(mode);
    const avoid=["empty","penalty","estimate","minimum"].includes(mode);
    assert.equal(!!c.fieldContext().costly,avoid,mode);
    if (avoid) {
      assert.equal(combat.allowTarget(4,17),false,mode);
      assert.equal(m.cooldown["risk:381"],undefined);
      combat.attacker=4;
      assert.equal(combat.allowTarget(4,3),true,mode);
    }
    if (["supplied","committed","defending","locked"].includes(mode))
      assert.equal(combat.allowTarget(4,3),true,mode);
  }
});

test("the current kit appraisal controls repeated withdrawal caution immediately",()=>{
  const fresh=repeatedRetreats("empty"), {now,inventory}=fresh;
  const kit={guid:97,wcid:76,flags:0x10000,itemType:128,stackSize:1,equipMask:0};
  inventory.push(kit);
  let charges=2;
  fresh.h.TryGetObjectAppraisal=guid=>guid===97?{guid,identifySuccess:true,properties:{
    ints:{Structure:charges,BoosterEnum:2},floats:{HealkitMod:1}}}:null;
  fresh.tick(now+500);
  assert.equal(fresh.c.fieldContext().costly,undefined);
  charges=0;
  fresh.tick(now+1000);
  assert.equal(fresh.c.fieldContext().costly,true);
  assert.equal(fresh.combat.allowTarget(4,17),false);
  charges=1;
  fresh.tick(now+1500);
  assert.equal(fresh.c.fieldContext().costly,undefined);
  assert.equal(fresh.combat.allowTarget(4,17),true);
});

test("a verified penalty and empty treatment reserve can admit a nearby cheap recovery fight",()=>{
  for (const mode of ["ready","edge","small","first pack","missing","stock","booster","hurt","tired","new company",
      "too far","lost","cost","level change","other style","unmeasured","expired","outdoor danger"]) {
    const {c,step,h,combat,now,memory:m,rows,inventory,profile}=kitSource();
    h.TryGetVitae=()=>mode==="edge"?.85:mode==="small"?.86:mode==="missing"?null:.82;
    if (mode==="first pack") m.kitTypes.length=0;
    if (mode==="stock") c.pack=()=>({free:13,kitUses:1});
    if (mode==="booster") {
      inventory[0].itemType=32;
      h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{BoosterEnum:2,BoostValue:3}}});
    }
    if (mode==="hurt") c.stats.vitals[1].current=89;
    if (mode==="tired") c.stats.vitals[3].current=71;
    if (mode==="new company") rows[2]={...rows[1],distance:34};
    if (mode==="too far") rows[1].distance=25;
    if (mode==="lost") profile.v[0]++;
    if (mode==="cost") profile.v[9]++;
    if (mode==="level change") profile.level--;
    if (mode==="other style") h.GetCurrentCombatMode=()=>8;
    if (mode==="unmeasured") profile.enemy=0;
    if (mode==="expired") profile.at=now-21600000;
    if (mode==="outdoor danger") m.cooldown["risk:318"]=now+25000;
    // Test the fight on its recovery value, independently of any supply lead.
    m.discovery.sources={};
    step(now);
    const allowed=["ready","edge"].includes(mode);
    assert.equal(combat.allowTarget(1,rows[1].distance),allowed,mode);
    assert.equal(c.goal?.kind==="hunt",allowed,mode);
    assert.equal(c.goal?.forSupplies,undefined,mode);
    if (allowed) {
      h.TryGetVitae=()=>undefined;
      c.now=now+5000;
      c.observe();
      assert.equal(combat.allowTarget(1,18),false);
      assert.equal(c.lastPenalty>0,true);
    }
  }
});

test("a recovery bearing needs separate paid tiles, enough kills, a clear trail and an observed penalty",()=>{
  for (const mode of ["ok","old","too far","same","weak evidence","unmeasured","above","blocked","death",
      "missing","too small","disconnected","early","penalty changed","near","stalled","timeout","reward"]) {
    const {c,track,end,spot,events,memory:m}=leanWalk("fixture",24000000);
    c.now=end-200000;
    const dry=drySearch(c,track,p=>p.level),last=spot(0,0);
    m.sites={};
    const dx=mode==="too far"?3300:2400;
    for (let i=0;i<2;i++) {
      const p=spot(dx,mode==="same"?0:32*i);
      m.sites[tile(p)]={...p,xp:1000*(i+1),kills:mode==="weak evidence"?1:i+1,
        at:mode==="old"?end-21600000:end-7200000,level:mode==="unmeasured"?0:mode==="above"?20:12};
      if (mode==="blocked" && i===0) m.danger[tile(p)]=end+3000;
    }
    if (mode==="death") {m.deathSite=spot(dx+100,8);m.recentDeaths=[end-4000000];}
    if (mode==="disconnected") track[14].xy[0]+=100;
    m.vitae=c.lastPenalty=mode==="too small"?14:18;
    if (mode==="missing") delete m.vitae;
    c.now=mode==="early"?end-25000:end;
    const choice=dry.direction(last,true,true);
    const allow=["ok","penalty changed","near","stalled","timeout","reward"].includes(mode);
    assert.equal(!!choice,allow,mode);
    if (!allow) continue;
    assert.ok(events.some(e=>e.type==="dry-turn" && e.relief && e.sites===2));
    if (mode==="ok") {
      c.now+=160000;
      dry.observe(spot(900,0),false);
      assert.equal(dry.direction(spot(900,0),true,true),choice);
      continue;
    }
    if (mode==="penalty changed") {
      m.vitae=c.lastPenalty=14;
      assert.equal(dry.direction(last,true,true),undefined);
    } else if (mode==="reward") dry.end("reward");
    else {
      c.now+=mode==="stalled"?31000:mode==="timeout"?480001:500;
      dry.observe(mode==="near"?spot(dx,12):mode==="timeout"?spot(950,0):last,false);
    }
    assert.equal(events.find(e=>e.type==="dry-end")?.reason,mode==="penalty changed"?"interrupted":mode,mode);
  }
});

test("a depleted recovery bearing affects short local scouting only",()=>{
  for (const mode of ["clear","mild","stock","serious","threat","recent death site","unreadable","injured","shop"]) {
    const f=leanWalk("fixture",24000000), {events,c,step,h,spot,end,memory:m,pose}=f;
    m.kitTypes.push(910);
    h.TryGetVitae=()=>mode==="mild"?.86:mode==="serious"?.8:mode==="unreadable"?null:.82;
    c.pack=()=>({free:11,kitUses:["stock","serious"].includes(mode)?7:0});
    if (mode==="threat") f.combat.attacker=1;
    if (mode==="injured") c.stats.vitals[1].current=88;
    if (mode==="recent death site") {m.deathSite=spot(-2100,0);m.recentDeaths=[end-120000];}
    if (mode==="shop") m.pending={kind:"shop",guid:3,key:"pending",sent:end-100};
    m.sites={};
    for (let j=0;j<3;j++) {
      const p=spot(-2100,j*32);
      m.sites[tile(p)]={...p,kills:2,xp:1600,level:9,at:end-7200000};
    }
    step(end);
    const selected=!!events.find(e=>e.type==="dry-turn" && e.relief);
    assert.equal(selected,mode==="clear" || mode==="serious",mode);
    if (selected) {
      assert.equal(c.goal?.kind,"scout",mode);
      assert.equal(c.goal?.relief,true,mode);
      assert.equal(c.goal?.frontier,undefined,mode);
      assert.ok(c.goal.distance<=55 && c.goal.x<pose.x,mode);
      assert.equal(c.goal.guid,undefined);
    }
  }
});

test("wide clearance survives a fresh scout during recovery without reversing a safe departure",()=>{
  for (const mode of ["over budget","unknown","empty","supplied","eligible","away","waived","closer"]) {
    const rows={},f=scene(rows),{memory:m,c,h,step,events}=f;
    Object.assign(h.snap.pose,{x:88,y:88});
    h.TryGetVitae=()=>mode==="empty" || mode==="supplied"?1:.85;
    if (mode==="empty" || mode==="supplied") m.kitTypes.push(413);
    if (mode==="supplied") c.pack=()=>({free:14,kitUses:8});
    step(1000);
    const g=c.goal,a=g.bearing;
    assert.equal(g.kind,"scout");
    assert.equal(g.frontier,undefined);
    if (mode==="waived" || mode==="closer") g.narrow=true;
    const ahead=mode==="away"?-15:20,side=mode==="closer"?7:25;
    rows[3]={flags:20,wcid:83,name:"3",distance:32};
    if (!["unknown","empty","supplied"].includes(mode)) rows[3].level=mode==="eligible"?18:24;
    const p=h.snap.pose;
    const x=p.x+ahead*Math.cos(a)-side*Math.sin(a),y=p.y+ahead*Math.sin(a)+side*Math.cos(a);
    h.TryGetObjectPosition=()=>({...p,x,y});
    step(1600);
    const stop=["over budget","unknown","empty","closer"].includes(mode);
    assert.equal(events.some(e=>e.type==="outcome" && e.reason==="hazard"),stop,mode);
    if (stop) {
      step(3000);
      if (c.goal) {
        assert.equal(c.goal.kind,"scout",mode);
        const a=c.goal.bearing;
        assert.ok((x-p.x)*Math.cos(a)+(y-p.y)*Math.sin(a)<=0,mode);
      }
    }
  }
});

function lateExchange(mode) {
  const noBar=["unknown bar","missing","end","none"].includes(mode);
  const actor={flags:20,wcid:706,name:"Purple",level:18,distance:4,health:noBar?-1:1};
  const rows={1:actor},f=scene(rows),{combat,h,c,memory:m,tick}=f;
  combat.locked=combat.attacker=1;
  combat.mode=2;
  let read=["none","spending","borrowed","low opening"].includes(mode)?1:.84;
  h.TryGetVitae=()=>read;
  if (mode==="estimate" || mode==="borrowed") {delete actor.level;m.types[706]={level:18,at:100};}
  if (mode==="too high") actor.level=22;
  if (mode==="unknown") delete actor.level;
  if (mode==="weak start") c.stats.vitals[1].current=94;
  const send=data=>c.encounters.event({kind:K.COMBAT_EVENT,text:JSON.stringify(data)});
  const strike=()=>send({type:"damageDealt",defenderName:"Purple",damage:5});
  const avoid=()=>send({type:"evadedAttacker",attackerName:"Purple"});
  const wound=()=>send({type:"damageTaken",attackerName:"Other",damage:2});
  tick(1000);
  for (let i=0;i<7;i++) {
    tick(3000+i*3800);
    strike();
    if (i<5) avoid();
  }
  if (mode==="changed style") combat.mode=4;
  if (mode==="counter") wound();
  if (mode==="misses" || mode==="accurate") {
    const misses=mode==="misses"?3:2;
    for (let i=0;i<misses;i++) send({type:"evadedTarget",defenderName:"Purple"});
  }
  if (!noBar) actor.health=mode==="stale bar"?.31:.57;
  tick(29500);
  if (mode==="changed style") combat.mode=2;
  if (mode==="lost reading") read=undefined;
  if (mode==="late defence") avoid();
  if (mode==="late damage") strike();
  if (mode==="changed level") actor.level=19;
  if (mode==="crowd") rows[2]={flags:20,wcid:804,name:"Green",level:10,distance:11};
  if (mode==="tired" || mode==="low opening") c.stats.vitals[3].current=59;
  if (mode==="death") m.lossAt=30000;
  if (mode==="pending") m.pending={kind:"equip",key:"wear:3",item:1,sent:34400};
  if (mode==="variable") m.types[706].variable=true;
  if (!noBar) actor.health=mode==="slow"?.6:mode==="vanished"?-1:.31;
  tick(35000);
  if (!["late damage","few","missing"].includes(mode)) strike();
  if (!["late defence","few replies"].includes(mode)) avoid();
  tick(36200);
  return {...f,actor,rows,strike,avoid,wound};
}

test("a long recovery fight can finish with sustained personal damage and defence",()=>{
  for (const mode of ["strong","estimate","unknown bar","none","unknown","missing","variable","changed level",
      "changed style","too high","counter","late damage","late defence","stale bar","slow","few","few replies",
      "lost reading","crowd","weak start","tired","death","pending","vanished","misses","accurate"]) {
    const f=lateExchange(mode);
    const event=f.events.find(e=>e.type==="fight-progress");
    const keep=["strong","estimate","unknown bar","none","accurate"].includes(mode);
    assert.equal(!!event,keep,mode);
    assert.equal(f.retreated(),!keep,mode);
    if (!event) continue;
    assert.equal(event.vitae,mode==="none"?undefined:16,mode);
    assert.ok(event.ms+event.extra<=60000);
    if (mode==="unknown bar" || mode==="none") {
      assert.equal(event.damageOnly,true);
      assert.equal(event.expectedMs,undefined);
      assert.equal(event.left,undefined);
      assert.equal(event.extra,10000);
    } else {
      assert.equal(event.left,31);
      assert.equal(event.expectedMs,Math.round(35200*.31/.69));
    }
  }
});

test("a damage-only finish never resets on a late bar or survives a hit, lost replies or company",()=>{
  for (const mode of ["incoming","joins","lost reply","late report","lost damage","end"]) {
    const f=lateExchange("end");
    const {tick,retreated,strike,avoid,actor,rows,wound,events}=f;
    assert.equal(retreated(),false,mode);
    if (mode==="incoming") wound();
    if (mode==="joins") rows[2]={name:"Green",distance:11,level:14,wcid:716,flags:20};
    if (mode==="late report") actor.health=.24;
    for (let i=1;i<=10 && !retreated();i++) {
      if (mode!=="lost damage") strike();
      if (mode!=="lost reply") avoid();
      tick(36200+i*1000);
      if (mode==="end") assert.equal(retreated(),i===10);
      if (mode==="lost reply" && i===4) assert.equal(retreated(),true);
      if (mode==="lost damage" && i===3) assert.equal(retreated(),true);
      if (["incoming","joins","late report"].includes(mode)) assert.equal(retreated(),true,mode);
    }
    assert.equal(events.filter(e=>e.type==="fight-progress").length,1);
    assert.equal(retreated(),true);
  }
});

test("supplies count individual charged health tools, stamina doses and stamina tools separately",()=>{
  for (const n of [0,1,2,11,12,13]) {
    const held=Array.from({length:n},(_,i)=>({guid:201+i,wcid:801,role:"kit",stackSize:1,
      targetedKit:true,charges:20}));
    const extra=[{guid:19,wcid:803,role:"stamina",targetedKit:true,charges:40,stackSize:1},
      {guid:20,wcid:801,role:"kit",targetedKit:true,charges:0,stackSize:1},
      {guid:21,wcid:810,role:"kit",targetedKit:true,charges:6,equipMask:1,stackSize:1},
      {guid:22,wcid:811,role:"stamina",protectedItem:true,stackSize:18}];
    if (n) extra.push({guid:23,wcid:802,role:"stamina",stackSize:n});
    const items=[...held,...extra];
    const known=new Map(items.map(r=>[r.guid,r]));
    assert.deepEqual(supplyStock(known),{kits:n,kitUses:20*n,staminaUses:40,staminaDoses:n,healthDoses:0});
    for (const role of ["kit","stamina"]) {
      const product={itemGuid:12,wcid:role==="kit"?801:802,itemType:role==="kit"?128:32,stackSize:1,value:2};
      const vendor={vendorGuid:12,sellMultiplier:1,alternateCurrencyWcid:0,items:[product]};
      const offers=new Map([[12,{...product,role,targetedKit:role==="kit",charges:20}]]);
      const order=trade(vendor,null,items,known,new Set(),1000,offers,9);
      assert.equal(!!order,n<12,role+" "+n);
      assert.equal(trade(vendor,null,items,known,new Set(),1000,offers,4),undefined);
    }
  }
});

test("confirmed store receipts refill a stock of twelve and preserve half the opening balance",()=>{
  for (const mode of ["kits","stamina","budget","late appraisal","unconfirmed"]) {
    const stam=mode==="stamina",money={guid:55,wcid:810,itemType:64,stackSize:mode==="budget"?40:500};
    const stock={itemGuid:88,wcid:802,itemType:stam?32:128,value:4,stackSize:1};
    const vendor={vendorGuid:83,sellMultiplier:1,alternateCurrencyWcid:810,items:[stock]};
    const f=scene({83:{flags:516,wcid:82,itemType:16,distance:1}},[money]);
    const {c,h,step,memory:m,calls}=f;
    h.TryGetObjectAppraisal=guid=>mode==="late appraisal" && guid>=100 ? null :
      {guid,identifySuccess:true,properties:stam?{ints:{BoosterEnum:4,BoostValue:15}}:
        {ints:{Structure:20},floats:{HealkitMod:1}}};
    h.TryGetVendorState=()=>vendor;
    h.TryGetVendorProfile=()=>null;
    h.TryGetPackRoom=()=>({freeItemSlots:40-f.inventory.length});
    h.BuyFromVendor=(guid,rows)=>!!calls.push(["buy",guid,rows]);
    step(100000);
    assert.equal(m.pending?.kind,"shop");
    m.pending.opened=true;
    let n=0;
    for (let i=1;i<=42;i++) {
      step(100000+i*600);
      if (m.pending?.kind!=="buy" || mode==="unconfirmed") continue;
      assert.equal(m.pending.cost,4);
      money.stackSize-=4;
      if (stam && n) f.inventory.at(-1).stackSize++;
      else f.inventory.push({...stock,guid:100+n,equipMask:0});
      n++;
    }
    const expected=mode==="budget"?5:mode==="late appraisal"?1:mode==="unconfirmed"?0:12;
    assert.equal(n,expected,mode);
    assert.equal(m.metrics.purchases,n,mode);
    assert.equal(calls.filter(r=>r[0]==="buy").length,mode==="unconfirmed"?1:n,mode);
    assert.equal(c.pack().kits,mode==="late appraisal" || stam?0:n,mode);
    assert.equal(c.pack().kitUses,c.pack().kits*20,mode);
    assert.equal(c.pack().staminaDoses,stam?12:0,mode);
  }
});

test("a spare needs an actual corpse receipt and a redundant, appraised copy after login",()=>{
  for (const mode of ["ok","held","missing","late","request","claimed","removed","last","equipped",
      "value","wcid","flags","name","stack","tool","kit","spell","crafted","special","quest","retained",
      "unknown","undisclosed","usable","currency","merchant","refused","interrupted","cash","credit"]) {
    const held={guid:29,wcid:36,itemType:128,stackSize:1,equipMask:0,flags:0,value:100,
      name:"Violet Disc",validLocations:0};
    const extra={...held,guid:30};
    const old=scene({},[held]), model=old.c.interactions.model;
    old.h.GetGroundContainerId=()=>14;
    old.h.GetContainerContents=()=>mode==="missing"?[]:[30];
    old.h.TryGetObjectWcid=()=>36;
    old.h.TryGetObjectName=()=>extra.name;
    old.c.now=100;
    model.pickup(30,14,mode==="held"?[held,extra]:[held],mode!=="request");
    old.c.now=mode==="late"?10101:200;
    model.observe([held,extra]);
    const inventory=mode==="last"?[extra]:[held,extra];
    const f=scene({81:{flags:516,wcid:91,itemType:16,distance:2}},inventory,again(old.memory));
    const {h,c,step,memory:m,calls}=f;
    const v={vendorGuid:81,alternateCurrencyWcid:mode==="currency"?100:0,items:[],buyMultiplier:.5};
    let cash=95;
    h.GetPlayerId=()=>19;
    h.TryGetVendorState=()=>v;
    h.TryGetVendorProfile=()=>({vendorGuid:mode==="merchant"?2:81,
      buyAcceptCategories:mode==="refused"?1:128,minValue:1,maxValue:120});
    h.SellToVendor=(g,rows)=>!!calls.push(["sell",g,rows]);
    h.TryGetBurden=()=>105;
    h.TryGetPackRoom=()=>({main:{free:0},freeItemSlots:2});
    h.TryGetObjectIntProperty=(g,k)=>k===1?(g===81?16:128):k===20?cash:
      k===16 && mode!=="undisclosed"?(mode==="usable"?0:1):undefined;
    h.TryGetObjectAppraisal=guid=>mode==="unknown" && guid===30?null:{guid,identifySuccess:true,properties:{
      strings:{Quest:mode==="quest"?"x":null,CraftsmanName:mode==="crafted"?"Artisan":null},
      ints:{Structure:mode==="tool"?2:0,RareId:mode==="special"?3:0},
      dids:{Spell:mode==="spell"?11:0},bools:{Retained:mode==="retained"}}};
    if (mode==="claimed") m.discovery.jobs.x={status:"open",id:"x",wanted:[36],prey:[],at:100};
    if (mode==="removed") delete m.discovery.goods[30];
    if (mode==="equipped") extra.equipMask=4;
    if (mode==="value") extra.value=41;
    if (mode==="wcid") extra.wcid=10;
    if (mode==="flags") extra.flags=8;
    if (mode==="name") extra.name="Other";
    if (mode==="stack") extra.stackSize=2;
    if (mode==="kit") m.kitTypes=[36];
    step(101000);
    assert.equal(m.pending?.kind,"shop",mode);
    m.pending.opened=true;
    step(101500);
    const sale=["ok","interrupted","credit","cash"].includes(mode);
    assert.equal(m.pending?.kind==="sell",sale,mode);
    if (!sale) {assert.equal(calls.length,1,mode);continue;}
    assert.deepEqual(calls[1],["sell",81,[{itemGuid:30,amount:1}]]);
    assert.ok(f.events.some(e=>e.type==="survey" && e.spares===1 && e.burdenPercent===105));
    if (mode!=="credit") f.inventory.splice(1,1);
    if (mode!=="cash") cash+=50;
    if (mode==="interrupted") m.pending.interrupted=true;
    step(102000);
    step(112000);
    assert.equal(m.metrics.sales,Number(mode==="ok"),mode);
    assert.equal(m.discovery.goods[30],undefined);
    assert.ok(f.inventory.some(i=>i.guid===29));
    assert.equal(calls.filter(r=>r[0]==="sell").length,1);
  }
});

function supplyWalk() {
  const rows={},held={guid:11,wcid:46,itemType:128,equipMask:0,stackSize:1};
  const f=scene(rows,[held]);
  f.memory.kitTypes=[43];
  f.h.TryGetPackRoom=()=>({freeItemSlots:20,main:{free:12}});
  f.h.TryGetObjectAppraisal=guid=>guid===11?{guid,identifySuccess:true,properties:{}}:null;
  return {...f,rows};
}

test("a passing scout short of healing can notice a live merchant without using it remotely",()=>{
  for (const mode of ["local","distant","injured","threat","unseen","committed","return","relief",
      "portal","recent","cooldown","left","objective"]) {
    const {c,rows,calls,memory:m,step,events,combat}=supplyWalk();
    step(101000);
    const g=c.goal;
    assert.equal(g?.kind,"scout",mode);
    assert.equal(c.bot.router.state,"WALK",mode);
    rows[81]={wcid:903,flags:516,itemType:16,distance:mode==="local"?22:mode==="unseen"?61:43};
    if (mode==="injured") c.stats.vitals[1].current=91;
    if (mode==="threat") rows[3]={name:"Red",flags:20,wcid:309,distance:24,level:11};
    if (mode==="committed") g.outing="out";
    if (mode==="return") g.frontier={entrance:true};
    if (mode==="relief") g.relief=true;
    if (mode==="objective") g.objective=true;
    if (mode==="recent") combat.attacker=7;
    if (mode==="portal") rows[4]={flags:0x40014,itemType:65536,wcid:98,distance:17};
    if (mode==="cooldown") m.cooldown.market=140000;
    step(102000);
    const allowed=["local","distant","left"].includes(mode);
    assert.equal(c.goal?.kind==="shop",allowed,mode);
    assert.equal(events.some(e=>e.kind==="shop" && e.source==="live" && e.passing && e.resupply),allowed,mode);
    assert.equal(calls.length,0,mode);
    if (!allowed) continue;
    if (mode==="left") delete rows[81];
    else rows[81].distance=2;
    step(103000);
    assert.deepEqual(calls,mode==="left"?[]:[["use",81]],mode);
    assert.equal(m.pending?.kind,mode==="left"?undefined:"shop",mode);
  }
});

test("a blocked supply walk or unhelpful visit leaves one chance for another live merchant",()=>{
  for (const mode of ["blocked","empty","same","known","distant","unsafe","interrupted","supplied","traded"]) {
    const {c,h,rows,calls,memory:m,step}=supplyWalk();
    rows[81]={wcid:901,flags:516,itemType:16,distance:mode==="empty" || mode==="traded"?2:16};
    let opened;
    h.GetPlayerId=()=>191;
    const prop=h.TryGetObjectIntProperty;
    h.TryGetObjectIntProperty=(id,k)=>k===20?500:prop(id,k);
    h.TryGetVendorState=()=>opened;
    h.TryGetVendorProfile=()=>null;
    h.BuyFromVendor=()=>true;
    step(101000);
    if (mode==="empty" || mode==="traded") {
      assert.equal(m.pending.kind,"shop");
      m.pending.opened=true;
      opened={vendorGuid:81,alternateCurrencyWcid:0,sellMultiplier:1,items:[]};
      if (mode==="traded") {
        opened.items=[{itemGuid:801,wcid:43,itemType:128,value:1,stackSize:1}];
        h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,
          properties:guid===801?{ints:{Structure:14},floats:{HealkitMod:1}}:{}});
      }
      step(101500);
      if (mode==="traded") {assert.equal(m.pending.kind,"buy");m.pending.refused=true;}
      opened=undefined;
      step(102500);
    } else {
      assert.equal(c.goal?.kind,"shop",mode);
      if (mode==="supplied") c.pack=()=>({kitUses:50,free:20});
      c.finish(mode==="interrupted"?"interrupted":"blocked");
    }
    assert.ok(m.cooldown.market>104000);
    delete rows[81];
    rows[82]={wcid:mode==="same"?901:902,flags:516,itemType:16,distance:mode==="distant"?34:16};
    if (mode==="known") m.vendors["shop:902:"+tile({...h.snap.pose,x:h.snap.pose.x+16})]={offers:[]};
    if (mode==="unsafe") c.stats.vitals[1].current=88;
    step(104000);
    const ok=mode==="blocked" || mode==="empty";
    assert.equal(c.goal?.kind==="shop",ok,mode);
    if (!ok) continue;
    assert.equal(c.goal?.guid,82);
    c.finish("blocked");
    rows[83]={wcid:903,flags:516,itemType:16,distance:16};
    step(105500);
    assert.notEqual(c.goal?.kind,"shop",mode);
  }
});

test("one mixed stock list can fill both reserves in a visit without treating a charged tool as a bottle",()=>{
  const cash={guid:55,wcid:501,itemType:64,stackSize:1000};
  const kit={itemGuid:81,wcid:101,itemType:128,stackSize:1,value:5};
  const drink={itemGuid:82,wcid:102,itemType:32,stackSize:1,value:2};
  const tool={guid:73,wcid:103,itemType:128,stackSize:1,equipMask:0,flags:0x10000};
  const vendor={vendorGuid:19,sellMultiplier:1,alternateCurrencyWcid:501,items:[drink,kit]};
  const f=scene({19:{flags:516,wcid:91,itemType:16,distance:2}},[cash,tool]);
  const {h,c,step,memory:m,calls,inventory}=f;
  h.TryGetObjectAppraisal=guid=>{
    const bottle=guid===82 || inventory.some(i=>i.guid===guid && i.wcid===102);
    const properties=bottle?{ints:{BoosterEnum:4,BoostValue:30}}:
      {ints:{BoosterEnum:guid===73?3:1,Structure:25},floats:{HealkitMod:1}};
    return {guid,identifySuccess:true,properties};
  };
  h.TryGetVendorState=()=>vendor;
  h.TryGetVendorProfile=()=>null;
  h.TryGetPackRoom=()=>({freeItemSlots:43-inventory.length,main:{free:31-inventory.length}});
  h.BuyFromVendor=(guid,rows)=>!!calls.push(["buy",guid,rows]);
  step(100000);
  m.pending.opened=true;
  const ordered=[];
  for (let i=1;i<=36;i++) {
    step(100000+800*i);
    const p=m.pending;
    if (p?.kind!=="buy") continue;
    assert.deepEqual(calls.at(-1),["buy",19,[{itemGuid:p.item,amount:1}]]);
    ordered.push(p.wcid);
    const item=vendor.items.find(r=>r.itemGuid===p.item);
    cash.stackSize-=item.value;
    inventory.push({...item,guid:200+i,equipMask:0});
  }
  assert.deepEqual(ordered.slice(0,2),[101,102]);
  assert.equal(m.metrics.purchases,24);
  assert.equal(c.pack().kits,12);
  assert.equal(c.pack().kitUses,300);
  assert.equal(c.pack().staminaDoses,12);
  assert.equal(cash.stackSize,916);
});

test("only the obstruction that stopped a walk influences a later step beyond sight",()=>{
  for (const mode of ["lost","near","far","live","relocated","changed","priced again","indoor","expiry",
      "travel","lateral","reverse","offset","stale clock","no id","same tick"]) {
    const here={x:174,y:90,objCellId:0x32120039}, step={...here,x:18,objCellId:0x33120001};
    const hazard={...step,x:36,wcid:831,guid:71,kind:"creature"};
    const behind={...hazard,x:100,objCellId:here.objCellId,guid:72};
    if (mode==="no id") hazard.wcid=0;
    if (mode==="offset") hazard.y+=49;
    const approach=interruptedApproaches();
    const stopped=approach.mark(1000,here,step,[behind,hazard]);
    assert.equal(stopped,mode==="no id" || mode==="offset"?0:1,mode);
    const now=mode==="stale clock"?500:mode==="same tick"?1000:mode==="expiry"?61000:2200;
    if (mode==="travel") approach.clear();
    if (mode==="indoor") approach.observe(1400,{...here,objCellId:0x32120111},[],[]);
    if (mode==="far") approach.observe(1400,{...here,x:45},[],[]);
    if (mode==="near") approach.observe(1400,{...step,x:8},[],[]);
    if (mode==="changed" || mode==="relocated" || mode==="priced again") {
      const p={...hazard};
      if (mode==="changed") p.wcid=909;
      if (mode==="relocated") p.x+=20;
      approach.observe(1500,here,[p],mode==="priced again"?[]:[p]);
    }
    const seen=mode==="live"?[hazard]:[];
    approach.observe(now,here,seen,seen);
    const goal=mode==="reverse"?{...here,x:122}:mode==="lateral"?{...here,y:145}:step;
    assert.equal(approach.crosses(now,here,goal),mode==="lost",mode);
    assert.ok(!approach.crosses(now,here,{...here,x:125}));
  }
});

test("an interrupted frontier walk can steer round a lost sighting without creating a danger or target",()=>{
  for (const mode of ["absent","moved","expired","death","fighting"]) {
    const rows={},f=freeExplorer(0,rows),{h,step,now,c,pose,memory:m,combat}=f;
    step(now);
    const g=c.goal,a=g.bearing;
    const p={...pose,x:pose.x+54*Math.cos(a),y:pose.y+54*Math.sin(a)};
    rows[7]={flags:20,name:"Blue",wcid:810,level:52};
    h.TryGetObjectPosition=()=>p;
    step(now+700);
    const end=f.events.find(e=>e.type==="outcome" && e.reason==="hazard");
    assert.equal(end?.obstructions,1,mode);
    if (mode==="moved") {
      p.x+=15;
      f.tick(now+1100);
    }
    if (mode==="death") c.died();
    if (mode==="fighting") {
      combat.attacker=7;
      f.tick(now+1100);
      combat.attacker=undefined;
    }
    delete rows[7];
    if (mode==="death") m.recoveringSince=null;
    step(now+(mode==="expired"?62000:1700));
    assert.equal(!!c.goal?.avoidedRecent,mode==="absent",mode);
    if (mode==="absent") {
      assert.equal(c.goal.kind,"scout");
      assert.equal(c.goal.guid,undefined);
      assert.equal(Object.keys(m.danger).length,0);
      assert.ok(Math.cos(c.goal.bearing-a)<.46);
      assert.equal(c.fieldContext().creatures,0);
    }
    c.detach();
  }
});

test("a trapped escape can recheck its first turn for a hop when every new heading is blocked",()=>{
  for (const mode of ["pinned","facing","body","ceiling","away","cooldown","low","moved","air","new turn","refused"]) {
    const {c,h,memory:m,combat,events,step}=scene({1:{name:"1",flags:20,wcid:43,level:46,distance:2}});
    const {s,hit,hits}=flightFixture(),pose=h.snap.pose,jumps=[];
    s.canJumpNow=()=>true;
    s.terrainHeightAt=()=>1;
    Object.assign(h,{s,TryGetBurden:()=>72,Jump:n=>{jumps.push(n);return mode!=="refused";}});
    c.stats.vitals[1].current=44;
    combat.attacker=1;
    step(1000);
    step(2500);
    const route=c.bot.router.route,leg=route[0];
    assert.ok(leg.escapeStep,mode);
    const angle=Math.atan2(leg.y-pose.y,leg.x-pose.x);
    h.TryGetPlayerPoseLive=()=>({...pose,landblockId:pose.objCellId,isOnGround:mode!=="air",
      heading:angle-Math.PI/2+(mode==="facing"?1:0)});
    if (mode!=="new turn") s.sweepSphereAgainstStatics=(x,y,z,u,v)=>
      Math.cos(Math.atan2(v-y,u-x)-angle)<.99 || mode==="ceiling" && z>2.7 ? hit():undefined;
    if (mode==="body") s.sweepSphereAgainstObjects=()=>hit();
    if (mode==="away") combat.attacker=undefined;
    if (mode==="cooldown") m.cooldown.flightHop=15000;
    if (mode==="low") c.stats.vitals[3].current=35;
    if (mode==="moved") pose.x+=1;
    step(3900);
    assert.equal(jumps.length,0,mode);
    step(4000);
    step(4500);
    const sent=mode==="pinned" || mode==="refused";
    assert.deepEqual(jumps,sent?[.01]:[],mode);
    const hops=events.filter(e=>e.type==="escape-hop");
    assert.equal(hops.length,Number(sent || ["body","ceiling","facing"].includes(mode)),mode);
    for (const hop of hops) {
      assert.ok(hop.noTurn,mode);
      assert.equal(hop.clear,sent,mode);
      if (sent) assert.equal(hop.sent,mode==="pinned");
    }
    if (mode!=="new turn") assert.equal(c.bot.router.route,route,mode);
    assert.equal(hits.made,hits.freed,mode);
    step(16300);
    assert.ok(events.some(e=>e.type==="retreat-end"),mode);
  }
});

test("only the obstruction on the chosen scout can justify a clear alternative",()=>{
  const here={x:60,y:60,objCellId:0x32120013}, step={...here,x:114};
  const east={...step,wcid:3,guid:2,kind:"creature"}, north={...here,y:114};
  const south={...here,y:6}, west={...here,x:6};
  const [x,y]=worldXY(here.objCellId,here.x,here.y);
  const key=Math.floor(x/24)+","+Math.floor((y+48)/24);
  const m={danger:{[key]:3500}};
  const a=interruptedApproaches();
  assert.equal(a.mark(1000,here,step,[east]),1);
  a.observe(2000,here,[],[]);
  const rank=[step,north,south,west], clear=q=>q!==south;
  assert.equal(a.alternative(2000,here,step,rank,m,clear),west);
  assert.equal(a.alternative(2000,here,step,rank.slice(0,3),m,clear),undefined);
  assert.equal(a.alternative(2000,here,west,rank,m,clear),undefined);
  assert.equal(a.alternative(3600,here,step,rank,m,clear),north);
  assert.equal(a.alternative(62000,here,step,rank,m,clear),undefined);
});

test("an open shop can inspect the same item in the separate vendor view after its own request",()=>{
  for (const mode of ["kit","drink","numeric","refused","waiting","preloaded","rejected","invalid","different",
      "name","kind","stale","changed","repriced","missing","special","quest","unlimited","empty","wrong type",
      "too dear","threat","withdrawn","no profile","public only","same class","renamed","other shop"]) {
    const worn={guid:15,wcid:377,itemType:1,equipMask:1,stackSize:1};
    const cash={guid:20,wcid:166,itemType:64,stackSize:100};
    const item={itemGuid:86,wcid:900,name:"Supply",itemType:mode==="drink"?32:128,stackSize:1,value:6};
    const vendor={vendorGuid:34,alternateCurrencyWcid:166,sellMultiplier:mode==="too dear"?10:2,items:[item]};
    const f=scene({34:{wcid:231,distance:1,flags:516,itemType:16}},[worn,cash]);
    const {h,memory:m,step,ids,events,calls,combat,c}=f;
    let replied=false;
    if (mode==="refused") h.RequestId=()=>false;
    h.TryGetVendorState=()=>vendor;
    h.TryGetVendorProfile=()=>null;
    h.TryGetObjectAppraisal=guid=>{
      if (guid===15) return {guid,identifySuccess:true,properties:{}};
      if (replied && guid===86 && mode==="rejected") return {guid,identifySuccess:false};
    };
    h.s={...h.s,liveInspection:(guid,properties)=>{
      if (guid!==86 || !properties) return;
      const inspection={name:"Supply",kind:"item",guid};
      const props={ints:{Value:6,Structure:10},bools:{},floats:{},strings:{}};
      const a={inspection,name:"Supply",wcid:900,properties:props,spellBook:[]};
      if (mode==="no profile" && !replied) return;
      if (replied || mode==="preloaded") {
        if (mode==="invalid") return "{";
        if (mode==="missing") return;
        if (mode==="different") a.wcid++;
        if (mode==="name") a.name="Other";
        if (mode==="kind") inspection.kind="creature";
        if (mode==="stale") inspection.guid++;
        if (mode==="public only") return JSON.stringify(a);
        if (mode!=="waiting") props.bools.UnlimitedUse=mode==="unlimited";
        if (mode==="drink") Object.assign(props.ints,{BoostValue:14,BoosterEnum:4});
        else props.floats.HealkitMod=1;
        if (mode==="numeric") {
          props.ints={19:6,92:12}; props.bools={63:false}; props.floats={100:1};
        }
        if (mode==="special") a.spellBook=[12];
        if (mode==="quest") props.strings.Quest="Request";
        if (mode==="empty") props.ints.Structure=0;
        if (mode==="wrong type") props.ints.ItemType=2;
      }
      return JSON.stringify(a);
    }};
    h.BuyFromVendor=(g,orders)=>!!calls.push(["buy",orders]);
    step(100000);
    assert.equal(m.pending?.kind,"shop",mode);
    m.pending.opened=true;
    step(100500);
    assert.equal(calls.length,1,mode);
    replied=true;
    if (mode==="changed") item.wcid++;
    if (mode==="repriced") item.value++;
    if (mode==="renamed") item.name="Other";
    if (mode==="withdrawn") vendor.items=[];
    if (mode==="other shop") vendor.vendorGuid++;
    if (mode==="same class") item.itemGuid++;
    if (mode==="threat") combat.attacker=5;
    step(101500);
    const bought=["kit","numeric","drink"].includes(mode);
    assert.equal(m.pending?.kind==="buy",bought,mode);
    assert.equal(m.metrics.purchases,0,mode);
    if (bought) {
      assert.equal(m.pending.supply,mode==="drink"?"staminaDoses":"kits",mode);
      assert.deepEqual(calls[1],["buy",[{itemGuid:86,amount:1}]],mode);
      assert.equal(m.vendors[m.pending.key].offers.length,1);
    }
    c.detach();
  }
});

test("emergency resupply can spend the ordinary reserve once on the cheapest usable first kit",()=>{
  for (const mode of ["essential","cheaper","routine","charges","full cost","protected","alt","refused",
      "lost","already held","drink","no experience","reserved","expired","ordinary","threat","no room"]) {
    const worn={guid:15,wcid:377,itemType:1,equipMask:1,stackSize:1};
    const cash={guid:20,wcid:166,itemType:64,stackSize:100,value:100};
    const kit={itemGuid:86,wcid:900,itemType:128,stackSize:1,value:mode==="full cost"?100:80};
    const vendor={vendorGuid:34,alternateCurrencyWcid:mode==="alt"?166:0,sellMultiplier:1,items:[kit]};
    const f=scene({34:{wcid:231,distance:1,flags:516,itemType:16}},[worn,cash]);
    const {h,c,memory:m,step,calls,combat,inventory}=f;
    if (mode!=="no experience") m.kitTypes=[900];
    if (["already held","drink"].includes(mode))
      inventory.push({guid:19,wcid:910,itemType:mode==="drink"?32:128,stackSize:1});
    h.TryGetVendorState=()=>vendor;
    h.TryGetVendorProfile=()=>null;
    h.TryGetObjectAppraisal=guid=>{
      if (guid===15) return {guid,identifySuccess:true,properties:{}};
      if (guid===19 && mode==="drink") return {guid,identifySuccess:true,properties:{ints:{BoostValue:15,BoosterEnum:2}}};
      if (![19,86,87,94].includes(guid)) return;
      const charges=guid===19?2:mode==="charges"?5:guid===87?6:20;
      return {guid,identifySuccess:true,properties:{ints:{Structure:charges},
        floats:{HealkitMod:1},bools:{Retained:mode==="protected"}}};
    };
    h.BuyFromVendor=(g,orders)=>{calls.push(["buy",orders]);return mode!=="refused";};
    step(101000);
    assert.equal(m.pending?.kind,"shop",mode);
    if (mode==="routine") delete m.pending.resupply;
    m.pending.opened=true;
    step(101500);
    step(105000);
    assert.equal(calls.length,1,mode);
    if (mode==="reserved") c.interactions.lootTask=()=>true;
    if (mode==="threat") combat.attacker=4;
    if (mode==="no room") h.TryGetPackRoom=()=>({freeItemSlots:4});
    if (mode==="cheaper" || mode==="ordinary") vendor.items.push({...kit,itemGuid:87,wcid:901,value:mode==="ordinary"?12:42});
    step(mode==="expired"?114000:106100);
    const buy=["essential","cheaper","ordinary","refused","lost"].includes(mode);
    assert.equal(calls.some(a=>a[0]==="buy"),buy,mode);
    assert.equal(m.metrics.purchases,0,mode);
    if (buy && mode!=="refused") {
      const p=m.pending;
      assert.equal(p.kind,"buy",mode);
      assert.equal(!!p.essential,mode!=="ordinary",mode);
      assert.equal(p.item,["ordinary","cheaper"].includes(mode)?87:86,mode);
      if (mode!=="lost") {
        cash.stackSize-=p.cost; cash.value-=p.cost;
        inventory.push({guid:94,wcid:p.wcid,itemType:128,stackSize:1});
      }
      step(107100);step(108700);step(115100);
      assert.equal(m.metrics.purchases,mode==="lost"?0:1,mode);
      const orders=calls.filter(a=>a[0]==="buy");
      assert.equal(orders.length,mode==="ordinary"?2:1,mode);
      if (mode==="ordinary") assert.equal(orders[1][1][0].itemGuid,87);
    }
    c.detach();
  }
});

import { treatments } from "../rynth/cybernetic/player_treatment.js";

test("treatment quality compares strength per use across the pack under pressure",()=>{
  for (const mode of ["kit","reverse","stamina","bonus","only weak","out","blocked","refused","wrong","weak drink"]) {
    const a={guid:90,wcid:804,itemType:128,flags:0x10000,stackSize:1};
    const b={...a,guid:91,wcid:805};
    const drink={guid:92,wcid:806,itemType:32,flags:0x8000,stackSize:12};
    const inv=mode==="reverse"?[b,drink,a]:[a,b,drink];
    if (mode==="only weak") inv.splice(1);
    const f=scene({},inv),{h,memory:m,c,step,events}=f;
    const charges={90:30,91:mode==="out"?0:2};
    c.stats.vitals[1].current=mode==="stamina"?100:37;
    c.stats.vitals[3].current=mode==="stamina"?15:90;
    h.GetPlayerId=()=>333;
    h.TryGetObjectAppraisal=g=>({guid:g,identifySuccess:true,properties:g===92?
      {ints:{BoosterEnum:mode==="weak drink"?2:4,BoostValue:mode==="weak drink"?6:40}}:
      {ints:{Structure:charges[g],BoostValue:mode==="bonus" && g===91?20:0,
        BoosterEnum:g===91 && mode==="wrong"?4:2},floats:{HealkitMod:g===90 || mode==="bonus" ? .6:1.8}}});
    h.UseItemOnTarget=()=>true;
    if (mode==="blocked") m.cooldown["heal:91"]=12000;
    step(1000);
    const expected=mode==="stamina"?92:["out","only weak","blocked","wrong"].includes(mode)?90:91;
    const p=m.pending;
    assert.equal(p?.item,expected,mode);
    assert.equal(p.treatment.urgent,true,mode);
    assert.equal(p.treatment.type,inv.find(i=>i.guid===expected).wcid,mode);
    if (mode==="refused") p.refused=true;
    if (p.kit) charges[p.item]--;
    else drink.stackSize--;
    c.stats.vitals[p.vital].current+=23;
    step(2000);
    const event=events.find(e=>["confirmed","unconfirmed"].includes(e.type) && e.kind==="heal");
    assert.equal(event?.measured?.gain,mode==="refused"?undefined:23,mode);
    c.detach();
  }
});

test("treatment learning requires a clean dose and treats capped gains as lower bounds",()=>{
  for (const mode of ["clean","capped","contested","one point","changed","full timeout","early","hit",
      "refused","interrupted","missing stack","stale","lost","not spent","several gains","max changed"]) {
    const c={now:200,memory:{encounters:{pools:{1:{spent:4,gains:2}}}},stats:{vitals:{1:{max:100,current:40}}}};
    const t=treatments(c);
    const item={guid:14,wcid:210,role:"health",stackSize:3,boost:38};
    const p={item:14,vital:1,before:40,sent:c.now,count:3,treatment:t.begin(item,true)};
    const remaining={...item,stackSize:2};
    let ok=true;
    c.now+=1000;c.stats.vitals[1].current=65;
    if (mode==="capped") c.stats.vitals[1].current=100;
    if (mode==="one point") c.stats.vitals[1].current=41;
    if (mode==="max changed") c.stats.vitals[1].max=105;
    if (mode==="contested") c.memory.encounters.pools[1].spent++;
    if (mode==="several gains") c.memory.encounters.pools[1].gains+=2;
    if (mode==="refused") p.refused=true;
    if (mode==="interrupted") p.interrupted=true;
    if (mode==="stale") p.sent--;
    if (mode==="lost") remaining.stackSize=1;
    if (mode==="not spent") remaining.stackSize=3;
    if (mode==="changed") remaining.wcid=339;
    if (mode==="early" || mode==="full timeout") {
      ok=false;c.stats.vitals[1].current=40;
      if (mode==="full timeout") c.now+=8200;
    }
    t.finish(p,ok,mode==="missing stack"?[]:[remaining],new Map(),mode==="hit");
    const q=t.estimate(item,true);
    if (["clean","capped","full timeout"].includes(mode)) {
      assert.equal(q.n,1,mode);
      assert.equal(!!p.measured.capped,mode==="capped",mode);
      assert.equal(q.power,mode==="clean"?(38*2+25)/3:38,mode);
      assert.equal(q.reliability<1,mode==="full timeout",mode);
    } else assert.equal(q.n,0,mode);
  }
});

test("a later appraised treatment can outrank a cheap weak one before the first purchase",()=>{
  for (const mode of ["kits","bottles","absent","ineligible","weak only","late","expensive","high cost","same","emergency"]) {
    const worn={guid:28,wcid:48,itemType:1,equipMask:1,stackSize:1};
    const cash={guid:29,wcid:36,itemType:64,stackSize:100,value:100};
    const bottle=mode==="bottles";
    const a={itemGuid:81,wcid:111,itemType:bottle?32:128,value:mode==="emergency"?33:1,stackSize:1};
    const b={...a,itemGuid:82,wcid:112,value:mode==="expensive"?125:mode==="high cost" || mode==="emergency"?67:15};
    const vendor={vendorGuid:34,sellMultiplier:1,alternateCurrencyWcid:0,items:[a,b]};
    const f=scene({34:{wcid:67,itemType:16,flags:516,distance:2}},[worn,cash]);
    const {c,h,memory:m,step,events,calls}=f;
    m.kitTypes=bottle?[]:[111,112];
    let ready=false;
    h.TryGetVendorState=()=>vendor;
    h.TryGetVendorProfile=()=>null;
    h.TryGetObjectAppraisal=guid=>{
      if (guid===28) return {guid,identifySuccess:true,properties:{}};
      if (guid!==81 && !(guid===82 && ready)) return;
      const strong=guid===82 && mode!=="same";
      return {guid,identifySuccess:true,properties:{
        ints:bottle?{BoosterEnum:4,BoostValue:strong?42:8}:{Structure:strong?6:30},
        floats:bottle?{}:{HealkitMod:strong?1.8:.5},
        bools:{Retained:strong && mode==="ineligible"}}};
    };
    h.BuyFromVendor=(g,items)=>!!calls.push(["buy",items]);
    step(101000);
    const key=m.pending.key;
    m.pending.opened=true;
    step(101500);
    assert.equal(m.pending,null,mode);
    if (mode==="absent") vendor.items=[];
    if (mode==="weak only") vendor.items=[a];
    ready=mode!=="late";
    step(102500);
    if (mode==="late" || mode==="emergency" || mode==="absent") {
      assert.equal(m.pending,null,mode);
      step(106200);
    }
    if (mode==="absent") {
      assert.equal(m.pending,null,mode);
      assert.equal(m.vendors[key].offers.length,1);
    } else {
      const expected=["kits","bottles","emergency"].includes(mode)?82:81;
      assert.equal(m.pending?.item,expected,mode);
      assert.ok(m.pending.quality>0,mode);
      assert.equal(!!m.pending.essential,mode==="emergency",mode);
      const notes=m.vendors[key].offers;
      const high=notes.filter(q=>q.high);
      assert.equal(high.length,["late","ineligible","weak only","same"].includes(mode)?0:1,mode);
      if (high.length) assert.equal(high[0].wcid,112,mode);
      assert.ok(notes.every(q=>q.at>0 && !q.guid && !q.itemGuid && q.cost>0));
      assert.equal(m.metrics.purchases,0);
    }
    c.detach();
  }
});

test("treatment quality at a familiar shop affects only live, eligible and affordable visits",()=>{
  for (const mode of ["known","old","stranger","stale price","unaffordable","different","currency","stocked",
      "distant","new leader","same strength","pressure","backwards"]) {
    const cash={guid:100,wcid:13,value:100,stackSize:100,itemType:64};
    const gear={guid:101,wcid:17,itemType:1,stackSize:1,equipMask:1};
    const rows={10:{flags:516,itemType:16,wcid:62,distance:6},11:{flags:516,itemType:16,wcid:63,distance:10}};
    const f=scene(rows,[cash,gear]),{h,memory:m,c,step,events}=f;
    const t=treatments(c);
    c.now=1000;
    const clock=c.now;
    const low={role:"kit",targetedKit:true,multiplier:.5,charges:20,wcid:41,stackSize:1};
    const high={...low,multiplier:mode==="same strength" ? .5:1.5,wcid:42};
    t.remember(low);
    const quotes=t.quotes({sellMultiplier:1,alternateCurrencyWcid:mode==="currency"?15:0},
      new Map([[25,{...high,itemGuid:25,guid:25,itemType:128,value:mode==="unaffordable"?120:12}]]));
    const entry={at:clock,offers:JSON.parse(JSON.stringify(quotes))};
    if (mode==="stale price") delete entry.offers[0].cost;
    if (mode==="backwards") entry.offers[0].at=800000;
    if (mode==="new leader") t.remember({...high,wcid:43,multiplier:2.8});
    if (mode==="old") c.now+=7*3600000;
    assert.equal(t.preference(entry,()=>false,100,false),0);
    if (mode==="stocked") {
      for (let i=0;i<12;i++) f.inventory.push({...low,guid:120+i,itemType:128});
    }
    h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:guid>=120 ?
      {ints:{Structure:15},floats:{HealkitMod:.5}}:{}});
    const k="shop:63:"+tile({...h.snap.pose,x:20});
    m.vendors[k]=entry;
    if (mode==="stranger") delete rows[11];
    if (mode==="distant") rows[11].distance=50;
    if (mode==="different") rows[11].wcid=99;
    if (mode==="pressure") f.combat.attacker=1;
    step(c.now+101000);
    const chosen=events.find(e=>e.source==="live" && e.kind==="shop" && e.qualityShop);
    assert.equal(!!chosen,mode==="known",mode);
    if (chosen) assert.equal(chosen.guid,11);
    assert.ok(!m.pending);
    c.detach();
  }
});

test("measured treatment outcomes change the pressure ranking and fade during a long absence",()=>{
  const c={now:100,memory:{},stats:{vitals:{1:{max:100,current:40},3:{max:100,current:30}}}};
  const t=treatments(c);
  const small={role:"health",stackSize:1,guid:31,wcid:133,boost:30};
  const large={...small,guid:32,wcid:134,boost:42};
  const make=(r,delay,gain,urgent)=>{
    const pool=c.stats.vitals[1];
    const action={item:r.guid,vital:1,before:40,sent:c.now,count:1,treatment:t.begin(r,urgent)};
    c.now+=delay;
    pool.current+=gain;
    t.finish(action,gain>0,[],new Map(),false);
    assert.equal(action.measured?.gain,gain);
    pool.current=40;
  };
  const choose=(x,u)=>x.choose(new Map([[32,large],[31,small]]),1,u,()=>true).row.guid;
  assert.equal(choose(t,true),32);
  for (let i=0;i<4;i++) {
    make(large,4000,42,true);make(small,500,30,true);
    make(large,500,42,false);make(small,500,30,false);
  }
  assert.equal(choose(t,true),31);
  assert.equal(choose(t,false),32);
  const resume=treatments({...c,memory:JSON.parse(JSON.stringify(c.memory))});
  assert.equal(choose(resume,true),31);
  const replacement={...large,boost:45};
  assert.equal(t.estimate(replacement,true).n,0);
  assert.equal(t.estimate({...large,role:"stamina"},true).n,0);
  for (let i=0;i<12;i++) make(large,9200,0,true);
  assert.ok(t.estimate(large,true).reliability<.5);
  c.now+=36*3600000;
  assert.equal(choose(t,true),32);
});

test("treatment records are bounded and charges, collisions and clipped gains cannot inflate output",()=>{
  const c={now:200,memory:{},stats:{vitals:{1:{max:100,current:35},3:{max:130,current:40}}}};
  const t=treatments(c);
  const row={role:"kit",targetedKit:true,multiplier:1,charges:12,guid:14,wcid:101};
  const record=(gain,reason)=>{
    const p={item:14,vital:1,before:35,count:12,sent:c.now,treatment:t.begin(row,true)};
    c.now+=1500;
    c.stats.vitals[1].current+=gain;
    const left={...row,charges:reason==="stale"?12:11};
    if (reason==="collision") left.wcid++;
    if (reason==="travel") t.reset();
    t.finish(p,true,[left],new Map([[14,left]]),false);
    assert.equal(p.measured?.gain,reason?undefined:gain);
    c.stats.vitals[1].current=35;
  };
  for (const reason of ["travel","stale","collision"]) record(33,reason);
  assert.equal(t.estimate(row,true).n,0);
  record(65);
  assert.equal(t.estimate(row,true).power,25);
  for (let i=0;i<50;i++) record(38);
  assert.ok(t.estimate(row,true).power>37);
  assert.equal(t.estimate({...row,role:"stamina"},true).power,32.5);
  assert.ok(t.estimate(row,true).n<=16.00001);
  for (let i=0;i<300;i++) {c.now++;t.remember({...row,wcid:i+200});}
  assert.equal(Object.keys(c.memory.treatment.profiles).length,64);
  assert.equal(t.estimate(row,true).n,0);
  assert.ok(JSON.stringify(c.memory.treatment).length<11000);
});

test("a treatment survey records changed quality once and the best weak sample earns no shop bonus",()=>{
  const c={now:500,memory:{},stats:{vitals:{1:{max:100,current:51},3:{max:120,current:88}}}};
  const t=treatments(c);
  const weak={role:"health",stackSize:5,guid:33,wcid:300,boost:2};
  const slightlyBetter={...weak,guid:34,wcid:301,boost:5};
  const pack=new Map([[33,weak],[34,slightlyBetter]]);
  const v={alternateCurrencyWcid:0,sellMultiplier:1};
  const price=r=>t.quotes(v,new Map([[r.guid,{...r,itemGuid:r.guid,itemType:32,stackSize:1,value:5}]]));
  const shown=t.pack(pack);
  assert.equal(shown.health.types,2);
  assert.equal(shown.health.strength,5);
  assert.equal(shown.health.evidence,0);
  assert.equal(shown.health.ms,1000);
  assert.equal(t.pack(pack),undefined);
  weak.stackSize=1;
  pack.set(36,{...weak,guid:36});
  assert.equal(t.pack(pack),undefined);
  const offers=price(slightlyBetter);
  assert.equal(offers.length,1);
  assert.equal(!!offers[0].high,false);
  assert.equal(t.preference({offers},()=>true,100,false),0);
  assert.equal(t.choose(pack,1,true,()=>true).row.guid,34);
  const strong={...weak,wcid:307,guid:41,boost:54};
  const good=price(strong);
  assert.equal(good[0].high,true);
  assert.ok(t.preference({offers:good},()=>true,100,false)>0);
  pack.set(41,strong);
  const updated=t.pack(pack);
  assert.equal(updated.health.strength,54);
  assert.ok(updated.health.best>shown.health.best);
  assert.deepEqual(t.pack(new Map()),{});
  assert.equal(t.pack(new Map()),undefined);
});

test("a quiet stamina drink can enable the next treatment but never counts as the heal",()=>{
  for (const mode of ["ready","other care","not enough","stale","threat","blocked","used","charged","refused","critical"]) {
    const tool={guid:31,wcid:401,itemType:128,flags:0x10000,stackSize:1};
    const bottle={guid:32,wcid:402,itemType:32,flags:0x8000,stackSize:2};
    const health={...bottle,guid:33,wcid:403};
    const inv=mode==="other care"?[tool,bottle,health]:[tool,bottle];
    const f=scene({},inv),{c,h,memory:m,step,combat}=f;
    c.stats.vitals[1].current=mode==="critical"?43:63;
    c.stats.vitals[3].current=4;
    if (mode==="threat") combat.attacker=9;
    if (mode==="blocked") m.cooldown["heal:31"]=6000;
    h.GetPlayerId=()=>77;
    h.UseItemOnTarget=()=>true;
    h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{
      ints:{BoosterEnum:guid===32?4:2,BoostValue:mode==="not enough"?5:12,Structure:12},
      floats:guid===31 || mode==="charged"?{HealkitMod:1.5}:{}}});
    step(1000);
    if (mode==="other care") {
      assert.equal(m.pending?.item,33);assert.equal(m.pending.vital,1);
    } else if (["ready","stale","used","refused"].includes(mode)) {
      assert.equal(m.pending?.item,32,mode);
      assert.equal(m.pending?.vital,3,mode);
      assert.equal(m.pending?.forKit,true,mode);
      step(1400);
      assert.equal(m.pending?.item,32);
      if (mode==="used") inv.shift();
      if (mode==="refused") m.pending.refused=true;
      if (mode!=="stale" && mode!=="refused") c.stats.vitals[3].current+=12;
      bottle.stackSize--;
      step(2100);
      assert.equal(m.pending?.item===31,mode==="ready",mode);
      assert.equal(c.stats.vitals[1].current,63);
      if (mode==="ready") assert.equal(m.pending.vital,1);
    } else assert.equal(m.pending,null,mode);
    c.detach();
  }
});

test("a free frontier choice can sidestep an actual out-and-back without creating a visit",()=>{
  for (const mode of ["twice","short","delayed","reward","different path","jump","stale","once","lead",
      "blocked","crowded","narrow","known trail","unsafe","warning","no alternative","no evidence"]) {
    const {m,pose,now,north}=openMargins();
    const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
    const back={...pose,kind:"scout",x:pose.x+48,score:-40};
    const map=m.discovery.blocks, before=map.count;
    const block=(pose.objCellId>>>16)-1;
    m.discovery.frontier={block,x,y:y-192,best:192,start:now-50000,at:now-40000,misses:[]};
    m.visits[tile(back)]=now-9000;
    let track=Array.from({length:13},(_,i)=>({at:now-12000+i*1000,xy:[x+8*Math.min(i,12-i),y]}));
    if (mode==="short") track=track.slice(-5);
    if (mode==="delayed") track[8].at-=7000;
    if (mode==="reward") m.metrics.lastXpMs=now-3500;
    if (mode==="different path") track[8].xy[1]+=15;
    if (mode==="jump") track.splice(2,3);
    if (mode==="stale") track.forEach(p=>p.at-=48000);
    if (mode==="once") track=track.slice(6);
    if (mode==="no evidence") track=[];
    if (mode==="crowded") north.closeGroup=true;
    if (mode==="narrow") north.narrow=true;
    if (mode==="known trail") track.unshift({at:now-35000,xy:[x,y+48]});
    if (mode==="warning") m.danger[tile(north)]=now+1000;
    const lead=mode==="lead"?{x,y:y-192,key:"visible"}:undefined;
    const avoid=mode==="unsafe"?[{...north,y:north.y+12}]:[];
    const selected=frontierChoice(back,mode==="no alternative"?[back]:[back,north],m,pose,now,
      r=>r!==north || mode!=="blocked",lead,undefined,avoid,{track});
    assert.equal(selected===north,mode==="twice",mode);
    assert.equal(!!selected.frontier?.retrace,mode==="twice",mode);
    assert.equal(map.count,before);
  }
});

test("a streamed all-water frontier stays unvisited and loses its bearing only with positive evidence",async()=>{
  const {rememberSeaBlock}=await import("../app/terrain_water.js");
  for (const mode of ["all","later","none","partial","other session","absent","wrong block","updated"]) {
    const {m,pose,now,north,south}=openMargins();
    const session={}, context={session};
    const block=(pose.objCellId>>>16)-1;
    const choose=()=>frontierChoice(south,[south,north],m,pose,now,()=>true,undefined,undefined,[],context);
    if (mode==="later") assert.equal(choose().frontier.block,block);
    const codes=Array(81).fill(17);
    if (mode==="partial") codes[0]=2;
    if (mode==="none") codes.length=22;
    if (mode!=="absent") rememberSeaBlock(mode==="other session"?{}:session,
      (block+(mode==="wrong block"?2:0))<<16,codes);
    if (mode==="updated") rememberSeaBlock(session,block<<16,Array(81).fill(3));
    const selected=choose(), wet=mode==="all" || mode==="later";
    assert.equal(selected===north,wet,mode);
    assert.equal(selected.frontier?.block===block,!wet,mode);
    assert.equal(!!selected.frontier?.sea,wet || mode==="wrong block",mode);
    assert.equal(m.discovery.blocks.count,9);
    assert.equal(m.discovery.frontier.misses.length,0);
  }
});
import { activity, ambition, curiosity, economy, economical, fightQuote, hourly, measureRate, progression,
  rateEstimate, REVIEW_MS, sustainable, walkingCost } from "../rynth/cybernetic/player_economy.js";

test("economic reward uses total XP over all occupied time, including failures",()=>{
  const a={};
  assert.equal(measureRate(a,500,0),false);
  assert.equal(measureRate(a,-1,1000),false);
  measureRate(a,3600,10000);
  measureRate(a,0,80000);
  assert.equal(rateEstimate(a).rate,144000);
  assert.ok(rateEstimate(a).se>0);
  assert.equal(rateEstimate(a).n,2);
  const b={};
  for (const ms of [10000,40000,5000]) measureRate(b,ms/100,ms);
  assert.equal(rateEstimate(b).se,0);
  const small=sustainable({xp:320,travel:3000,combat:1000,loot:1000});
  const large={xp:4800,travel:8000,combat:25000,loot:2000,recovery:12000,resupply:8000};
  assert.ok(sustainable(large)>small);
  assert.ok(sustainable({...large,death:25000})<small);
  assert.equal(sustainable({xp:850,travel:-1,combat:15}),0);
  assert.equal(hourly(10,0),0);
});

test("economic review follows the 21.5 minute grid, counts time once and ignores login jumps",()=>{
  assert.equal(REVIEW_MS,1290000);
  const seen=[], m=freshMemory(23);
  m.lastXp=1100;
  const c={get now(){return m.elapsed;},memory:m,emit:(k,d)=>seen.push([k,d])};
  let rates=economy(c);
  const wall=180000+REVIEW_MS*20;
  function sample(dt,gain,mode={},continuous=true,at=wall+m.elapsed+dt) {
    m.elapsed+=dt;m.lastXp+=gain;
    rates.tick({wall:at,health:1,stamina:1,continuous,...mode});
  }
  sample(0,0);
  const g={kind:"scout",distance:26,objCellId:0x34560006};
  rates.selected(g,true);
  sample(15000,0,{combat:true,rest:true});
  rates.paid({wcid:8,gain:350});
  sample(3000,350,{loot:true});
  sample(8000,0,{rest:true});
  sample(30000,0,{supply:true});
  sample(7000,0,{dead:true});
  rates.died();
  sample(45000,0);
  assert.equal(m.economy.options.scout.xp,350);
  assert.equal(m.economy.options.scout.ms,63000);
  rates=economy(c);
  sample(0,100000,{},false,wall+REVIEW_MS-1);
  assert.equal(seen.length,0);
  sample(0,0,{},true,wall+REVIEW_MS);
  sample(0,0,{},true,wall+REVIEW_MS);
  assert.equal(seen.length,1);
  const [kind,d]=seen[0];
  assert.equal(kind,"economy-review");
  assert.deepEqual([d.travel,d.combat,d.loot,d.recovery,d.resupply,d.death],[15000,3000,8000,30000,7000,45000]);
  assert.equal(d.ms,108000);
  assert.equal(d.xp,350);
  assert.equal(d.deaths,1);
  assert.equal(d.linked,350);
  assert.equal(d.paid,1);
  assert.equal(d.rate,Math.round(hourly(350,108000)));
  assert.equal(m.economy.window.ms,0);
  assert.equal(activity({combat:true,dead:true}),"death");
  assert.equal(activity({loot:true,combat:true}),"combat");
  sample(5000,7,{},true,wall+4*REVIEW_MS);
  assert.equal(seen.at(-1)[1].skipped,2);
  assert.equal(seen.at(-1)[1].xp,7);
});

test("economic pressure uses only witnessed levels and responds to stagnation, reserves and danger",()=>{
  const m={level:9,elapsed:2500000,lastXp:13000,encounters:{levelPace:{
    start:{level:9,xp:12000,at:500000},recent:[{from:7,to:8,xp:2000,ms:3600000},
      {from:8,to:9,xp:3000,ms:3600000}]}}};
  const p=progression(m,1000);
  assert.equal(p.estimated,true);
  assert.equal(p.remaining,3500);
  assert.equal(p.target,4500);
  assert.equal(progression(m,1000,17500).remaining,4500);
  assert.ok(p.pressure>progression(m,10000).pressure);
  const goal=ambition(m,{recent:{},trend:{}}), calm={stock:8,health:1};
  const explore={...calm,dry:160000,familiar:.88,trivial:.95};
  const high=curiosity(goal,explore);
  assert.ok(high>curiosity(goal,calm));
  for (const change of [{health:.7},{vitae:25},{stock:0},{threats:3},{local:goal.benchmark*2}])
    assert.ok(high>curiosity(goal,{...explore,...change}));
  assert.equal(curiosity(goal,{...explore,vitae:40}),0);
  m.encounters.levelPace.recent[1].to=8;
  assert.equal(progression(m,100),undefined);
});

test("economic quotes include observed losses, upkeep, approach, and self recovery",()=>{
  const ledger={loot:12000,recovery:45000,resupply:5600,paid:8};
  const base={bouts:12,paid:10,xp:12000,ms:74000,health:480,stamina:520,deaths:0};
  const g={distance:45};
  const rate=(extra={},loss=0,delay={},walk=190)=>fightQuote(g,base,{...base,...extra},ledger,walk,loss,delay).rate;
  assert.ok(rate({xp:120000})>5*rate());
  assert.ok(rate({paid:3,xp:3600})<rate());
  assert.ok(rate({deaths:1},360000)<rate());
  assert.ok(rate({health:4000},0,{health:120000})<rate());
  assert.ok(rate({},0,{},310)<rate());
  assert.ok(rate({stamina:9000},0,{stamina:180000})<rate());
  assert.equal(walkingCost([],0),undefined);
  const track=[{xy:[0,0],at:0},{xy:[48,0],at:9600},{xy:[1000,0],at:9800},{xy:[1000,30],at:15800}];
  assert.equal(walkingCost(track,15800),200);
});
test("economic ranking changes a paid choice without crossing protected work or personal boundaries",()=>{
  function history(xp) {
    const v=Array(33).fill(0);
    v[0]=v[1]=v[6]=10;
    v[5]=v[8]=90000;
    v[7]=xp;
    return {level:11,enemy:12,v,at:100};
  }
  const m={elapsed:61000,level:11,lastXp:24000,metrics:{},encounters:{mode:2,
    profiles:{"1/2":history(500),"2/2":history(25000)},baselines:{2:history(12000)}}};
  const c={memory:m,get now(){return m.elapsed;}};
  const rates=economy(c), db=m.economy;
  db.recent={reward:3000,time:120000};
  const a={guid:55,wcid:1,kind:"hunt",score:90,distance:24,objCellId:0x11330006,level:12};
  const b={...a,guid:56,wcid:2,score:45,distance:32};
  const state={free:true,health:1,stock:12,walk:210};
  const choices=[a,b];
  const result=rates.rank(choices,state);
  assert.equal(result[0],b);
  assert.equal(b.economics.over,"hunt");
  assert.equal(choices[0],a);
  assert.equal(rates.prefer([{...a,kind:"creature"},{...b,kind:"creature"}],state),b.guid);
  assert.equal(rates.prefer([{...a,wcid:12},b],state),undefined);
  assert.equal(rates.prefer([a,{...a,guid:65}],state),undefined);
  assert.equal(rates.prefer([a,b],{...state,walk:undefined}),undefined);
  for (const patch of [{kind:"shop"},{kind:"portal"},{kind:"attune"},{objective:true},{relief:true},
      {enter:true},{contact:true},{forSupplies:true},{exposed:true},{plan:true},{crowded:true},{challenge:{}}]) {
    const first={...a,...patch};
    assert.equal(rates.rank([first,b],state)[0],first);
    assert.equal(rates.rank([a,first,b],state)[0],a);
  }
  assert.equal(economical(choices,m,db,{...state,free:false}),choices);
  m.types={2:{variable:true}};
  assert.equal(rates.rank(choices,state)[0],a);
  assert.equal(rates.prefer(choices,state),undefined);
  assert.deepEqual(economy({memory:freshMemory(5)}).rank(choices,state),choices);
});

test("economic return history charges empty revisits even if the last sighting paid well",()=>{
  const m=freshMemory(7);
  m.level=7;m.lastXp=3700;
  const rates=economy({memory:m,get now(){return m.elapsed;}});
  const a={kind:"revisit",distance:31,objCellId:0x11030006,x:34,y:24,z:0};
  for (let i=0;i<90;i++) {
    const target={...a,objCellId:a.objCellId+(i<<16)};
    rates.selected(target,true);m.elapsed+=19000;rates.end();
  }
  assert.equal(Object.keys(m.economy.returns).length,64);
  assert.equal(m.economy.options.revisit.n,90);
  for (let i=0;i<3;i++) {
    rates.selected(a,true);
    m.elapsed+=14000;
    rates.end();
  }
  const row=m.economy.returns[tile(a)];
  assert.equal(row.dry,3);
  rates.selected(a,true);m.elapsed+=13000;
  rates.paid({wcid:11,gain:700});
  rates.end();
  assert.equal(row.dry,0);
});
import { posterior, impactTail, impactSample, learnRisk, escapeResult, dangerEstimate, riskSample, voluntaryRisk, uncertaintyCost } from "../rynth/cybernetic/player_risk.js";

test("risk posterior learns from misses without assuming immunity",()=>{
  const sparse=posterior(0,3), evaded=posterior(2,200);
  assert.ok(sparse.mean>0 && evaded.mean>0);
  assert.ok(sparse.upper>5*evaded.upper);
  assert.ok(evaded.lower<=evaded.mean && evaded.mean<evaded.upper);
  assert.ok(evaded.sd<sparse.sd && evaded.upper<.05);
  assert.equal(posterior(1,0),undefined);
  assert.equal(posterior(0,0).mean,.5);
});

test("risk damage tail and variance remain bounded across large changes",()=>{
  const s={};
  for (let i=0;i<1600;i++) impactSample(s,5,100);
  assert.ok(s.n<=128);
  assert.equal(s.bins.length,16);
  assert.ok(impactTail(s)>=.05 && impactTail(s)<.08);
  for (let i=0;i<16;i++) impactSample(s,70,100);
  assert.ok(impactTail(s)>=.7 && impactTail(s)<=.8);
  assert.ok(s.m2>0 && s.mean<.3);
  const count=s.n;
  impactSample(s,90,undefined);
  assert.equal(count,s.n);
});

test("risk keeps delivery, escape, current health and multiple attackers separate",()=>{
  const r={}, f={sources:{melee:[1,13,0,1],magic:[1,0,3,0],missile:[0,0,0,3]},group:2};
  riskSample(f,{mode:"melee",outcome:"hit",damage:3},120);
  riskSample(f,{mode:"magic",outcome:"hit",damage:49},120);
  riskSample(f,{mode:"missile",outcome:"evade",damage:0},120);
  riskSample(f,{mode:"physical",outcome:"hit",damage:100},120);
  for (let i=0;i<50;i++) learnRisk(r,f);
  assert.equal(r.risk.group,2);
  assert.equal(r.risk.physical,undefined);
  escapeResult(r,null);
  assert.equal(r.risk.escape,undefined);
  escapeResult(r,true);escapeResult(r,false);escapeResult(r,true);
  const summary={bouts:14,retreats:1,lost:0,deaths:0,landed:20,evaded:3,resisted:1,
    missed:0,terrain:6,fizzles:3,incoming:{melee:{seen:180},magic:{seen:43},missile:{seen:24}}};
  const a=dangerEstimate(r.risk,summary);
  const b=dangerEstimate(r.risk,summary,{health:.6,group:2});
  assert.ok(a.outgoing.mean<.63);
  assert.ok(a.escape.mean>.5 && a.escape.n===3);
  assert.ok(a.incoming.magic.mean>a.incoming.melee.mean);
  assert.ok(a.incoming.magic.tail>a.incoming.melee.tail);
  assert.equal(a.incoming.missile.tail,undefined);
  assert.ok(b.predicted>3*a.predicted && b.safety>a.safety);
  assert.ok(a.known && b.spike>a.spike);
  assert.deepEqual(dangerEstimate(r.risk,{...summary,incoming:{}}).incoming.magic.n,r.risk.magic.n);
});
test("risk constraints protect a severe penalty independently of the payout",()=>{
  const p={known:true,casualty:posterior(0,9),exposure:18,predicted:.04,safety:.15,spike:.16};
  const calm={health:.98,group:1,stock:0,vitae:36};
  assert.ok(voluntaryRisk(p,calm));
  assert.equal(voluntaryRisk(undefined,calm),false);
  assert.equal(voluntaryRisk(p,{...calm,group:3}),false);
  assert.equal(voluntaryRisk({...p,safety:.6,xp:10000000},calm),false);
  assert.ok(voluntaryRisk(undefined,{vitae:5}));
  assert.equal(voluntaryRisk({...p,safety:1.5},{vitae:5,stock:10}),false);
  assert.ok(uncertaintyCost(p)<uncertaintyCost({...p,safety:.7}));
  assert.ok(uncertaintyCost({...p,escape:posterior(10,10)})<uncertaintyCost({...p,escape:posterior(0,10)}));
});

test("wounded flight keeps moving past a brief gap to the same pursuer only",()=>{
  for (const mode of ["same","timeout","drained","ready","far","changed","unrelated","unused","portal"]) {
    const rows={1:{name:"1",flags:20,wcid:83,level:16,distance:5}};
    const f=scene(rows);
    if (mode!=="unused") f.memory.kitTypes.push(100);
    f.c.stats.vitals[1].current=44;
    f.step(500);
    assert.ok(f.retreated(),mode);
    f.h.snap.pose.x+=36;
    rows[1].distance=mode==="far"?42:29;
    if (mode==="changed") rows[1].wcid++;
    if (mode==="unrelated") {rows[2]=rows[1];delete rows[1];}
    if (mode==="drained") f.c.stats.vitals[3].current=46;
    if (mode==="ready") f.c.stats.vitals[1].current=92;
    if (mode==="portal") f.c.arrived(0x33220002);
    f.tick(5500);
    const continuing=["same","timeout"].includes(mode);
    const count=type=>f.events.filter(e=>e.type===type).length;
    assert.equal(count("retreat-clearance"),Number(continuing),mode);
    if (mode==="portal") continue;
    assert.equal(count("retreat-end"),Number(!continuing),mode);
    if (!continuing) continue;
    f.tick(16000);
    assert.equal(count("retreat-end"),0);
    assert.equal(count("retreat-clearance"),1);
    if (mode==="same") rows[1].distance=40;
    f.tick(mode==="timeout"?28000:17300);
    assert.equal(count("retreat-end"),1,mode);
  }
});

import { destination, expeditionBook, rememberVisit } from "../rynth/cybernetic/player_expeditions.js";

test("expedition value survives a retreat without defeating recovery, stock, access or time checks",()=>{
  for (const mode of ["later","cooling","depleted","blocked","danger","recent death","no access","changed landing","dry"]) {
    const f=revisitableField(), {key,visit,c,memory:m,pose,record,prior,now,track}=f;
    visit.risk=true;
    visit.lowHp=73;
    visit.baseline=200;
    const before=c.voyages;
    assert.equal(before.repeatable(key,record),false);
    assert.equal(m.expeditions[key].history.n,1);
    const start=m.expeditions[key].history.xp;
    const at=now+(mode==="cooling"?2000:700000);
    c.now=m.elapsed=at;
    c.pack=()=>({kitUses:mode==="depleted"?0:12});
    before.observe(pose,1,1,true);
    if (mode==="blocked") m.places[key]={failures:1,streak:1};
    if (mode==="danger") m.danger[prior.cell]=at+10000;
    if (mode==="recent death") m.recentDeaths=[at-24];
    if (mode==="no access") m.portalDenials={[key]:{at:at-200}};
    if (mode==="changed landing") {prior.cell=0x92340104;delete prior.visit;}
    if (mode==="dry") {
      prior.at=at-13000;
      prior.visit={...visit,at,paid:0,xp:0,risk:false,lowHp:100,inside:11000,duration:13000};
    }
    const refreshed=track.map(r=>({...r,at:r.at+at-now}));
    const lead=before.direction(pose,refreshed,c.interactions.model.eligibleOpening);
    assert.equal(lead?.key,mode==="later"?key:undefined,mode);
    if (mode==="later") {
      assert.ok(lead.value>0 && lead.walk>0 && lead.repeat);
      assert.equal(before.profitable(key,record),true);
    }
    const db=m.expeditions[key];
    assert.equal(db.history.xp,start);
    assert.equal(db.history.n,mode==="dry"?2:1,mode);
    if (mode==="dry") assert.equal(db.dry,1);
  }
});

test("expedition clock charges the whole trip once, tracks changing returns and never merges entrances",()=>{
  const {key,prior,visit,now}=revisitableField();
  const db={};
  visit.travel=100000;
  visit.expenses=5000;
  const a=rememberVisit(db,key,prior,now);
  assert.ok(a);
  assert.equal(rememberVisit(db,key,prior,now),a);
  assert.equal(a.history.n,1);
  const first=destination(a,now,70000);
  assert.equal(first.estimate,hourly(visit.xp,visit.duration+5000));
  assert.ok(first.upper>first.estimate && first.estimate>first.lower);
  assert.equal(destination(a,now,200000).estimate,hourly(visit.xp,visit.duration+105000));
  assert.equal(rememberVisit(db,key,{...prior,wcid:prior.wcid+1},now),undefined);
  assert.equal(rememberVisit(db,key,{...prior,visit:{...visit,xp:visit.xp*2}},now),undefined);
  const b={...prior,visit:{...visit,reason:"death",at:now,xp:0,paid:0,risk:true}};
  rememberVisit(db,key,b,now);
  const down=destination(a,now,70000,200000);
  assert.ok(down.blocked);
  assert.ok(down.estimate<first.estimate/2);
  assert.ok(down.value<down.estimate);
  assert.equal(a.history.n,2);
  assert.equal(a.deaths,1);
  assert.equal(a.history.xp,visit.xp);
  assert.equal(destination(a,now+10*REVIEW_MS).blocked,false);
  const copy=structuredClone(db);
  assert.equal(rememberVisit(copy,key,{...b,cell:prior.cell+5},now),undefined);
  assert.deepEqual(copy,db);
  rememberVisit(copy,key,{...b,cell:prior.cell+5,visit:{...visit,at:now+1}},now+1);
  assert.equal(copy[key].history.n,1);
  assert.equal(db[key].history.n,2);
});

test("expedition book is private, replay safe and bounded, including legacy observations",()=>{
  const {key,prior,now,visit,c}=revisitableField();
  const old=expeditionBook(c);
  assert.ok(old.quote(key));
  assert.equal(expeditionBook(c).quote(key).n,1);
  const other={memory:{},now};
  assert.equal(expeditionBook(other).quote(key),undefined);
  const book=other.memory.expeditions;
  for(let i=0;i<90;i++){
    const wcid=123+i;
    rememberVisit(book,"portal:"+wcid+":"+tile(prior.from),
      {...prior,wcid,visit:{...visit,at:now+i}},now+i);
  }
  assert.equal(Object.keys(book).length,48);
  assert.ok(!book["portal:123:"+tile(prior.from)]);
});

test("expedition returns can support a longer measured walk while an unseen or costly approach cannot",()=>{
  for (const mode of ["known","unknown","slow","no speed","no margin","unpaid","abandoned"]) {
    const f=searchField(0,3600), {memory:m,pose,key,record,c,now,events}=f;
    const visit={reason:"returned",at:now-3600000,paid:20,xp:50000,level:m.level,
      inside:460000,duration:575000,travel:115000,lowHp:96,risk:false,baseline:3000};
    if (mode!=="unknown") m.portals[key]={wcid:371,cell:0x31890103,from:record,at:visit.at-visit.inside,visit};
    if (mode==="unpaid") visit.paid=visit.xp=0;
    if (mode==="abandoned") visit.reason="interrupted";
    const view=c.voyages;
    c.now=now-300000;
    view.arrived(null,pose.objCellId);view.observe(pose,1,1,true);
    c.now=now-100000;
    view.paid({wcid:22,pose,gain:mode==="no margin"?68000:1600});
    c.now=now;
    const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
    const track=mode==="no speed"?[]:Array.from({length:10},(_,i)=>({
      xy:[x+i*(mode==="slow"?9:15),y],at:now-27000+i*3000}));
    const lead=view.direction(pose,track,c.interactions.model.eligibleOpening);
    assert.equal(lead?.key,mode==="known"?key:undefined,mode);
    if (lead) {
      assert.ok(lead.d>2304 && lead.walk<REVIEW_MS);
      assert.ok(events.find(e=>e.type==="entrance-search").budget>600000);
      c.now+=90001;
      assert.equal(view.direction(pose,track,c.interactions.model.eligibleOpening),undefined);
    }
  }
});
import { marketStudy, supplierQuote, resupplyPlan } from "../rynth/cybernetic/player_supply.js";

function stockJourney() {
  const m=freshMemory(93),now=8000000;
  const xy=(cell,x=60)=>({objCellId:cell,x,y:90,z:12});
  const pose=xy(0x22220014), home=xy(0x33220014), v={...xy(0x33220024,102),at:now-700000,offers:[]};
  const key="shop:99:"+tile(v);
  m.sanctuary={...home,wcid:44,at:now-880000};
  m.places[key]={success:1,streak:0,outcome:"success"};
  m.vendors={[key]:v};m.danger={};m.elapsed=now;m.level=22;
  const stock={kits:0,kitUses:0,healthDoses:0,staminaDoses:2,staminaUses:0};
  const state={now,stock,money:180,empty:true,walk:220,pace:25000,delay:200000,canRecall:true};
  const events=[];
  const c={memory:m,get now(){return m.elapsed;},emit:(type,data)=>events.push({type,...data})};
  economy(c);
  m.economy.ledger.recovery=200000;
  const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
  const track=Array.from({length:10},(_,i)=>({xy:[x+i*11,y],at:now-27000+i*3000}));
  return {m,v,pose,home,key,state,now,c,events,track};
}

test("restock compares a witnessed shop with travel and downtime without guessing its stock",()=>{
  for (const mode of ["first","unbound","no travel","expensive","unknown balance","unseen","unconfirmed",
      "unhealthy landing","unhealthy walk","first time","empty shelf","replies pending","been there",
      "late","cold","equipped","different site","wrong type","confirmed","wrong currency"]) {
    const {m,v,pose,key,state,now}=stockJourney();
    if (mode==="unbound") delete m.sanctuary;
    if (mode==="no travel") state.canRecall=false;
    if (mode==="expensive") state.walk=4000;
    if (mode==="unknown balance") state.money=undefined;
    if (mode==="unseen") delete m.places[key];
    if (mode==="unconfirmed") m.places[key].outcome="unconfirmed";
    if (mode==="unhealthy landing") m.danger[tile(m.sanctuary)]=now+90000;
    if (mode==="unhealthy walk") m.danger[tile(v)]=now+90000;
    if (mode==="first time") m.places[key].success=0;
    if (mode==="empty shelf") marketStudy(v,{stock:7,singles:7,requests:7,appraised:7,supplies:0},now-2000000);
    if (mode==="replies pending") marketStudy(v,{stock:7,singles:7,requests:7,appraised:0,supplies:0},now);
    if (mode==="been there") v.probed=true;
    if (mode==="late") v.at=now-21600000;
    if (mode==="cold") state.walk=undefined;
    if (mode==="equipped") state.empty=false;
    if (mode==="different site") v.x+=66;
    if (mode==="confirmed" || mode==="wrong currency") v.offers=[{wcid:778,at:now-700000,role:"kit",
      targetedKit:true,multiplier:1,charges:9,quality:64,cost:24,currency:mode==="confirmed"?0:2}];
    const q=supplierQuote(m,v,mode==="wrong type"?"portal:99:"+tile(v):key,pose,state);
    assert.equal(!!q,mode==="first" || mode==="confirmed",mode);
    if (q) {assert.equal(q.unknown,mode==="first");assert.ok(q.recall && q.net>0);}
  }
});

test("restock issues one return proposal only and needs an actual receipt before choosing any bearing",()=>{
  for (const mode of ["arrived","interrupted","failed","reconnected"]) {
    const {m,v,key,state,now,pose,c,track,events}=stockJourney();
    let plan=resupplyPlan(c);
    const order=plan.examine(pose,track,state);
    assert.equal(order.kind,"recall");
    assert.equal(order.provision,key);
    assert.equal(plan.direction(pose),undefined);
    order.sent=now;m.elapsed+=15000;
    if (mode==="interrupted") order.interrupted=true;
    if (mode==="reconnected") plan=resupplyPlan(c);
    plan.landed(order,mode!=="failed");
    const lead=plan.direction(m.sanctuary);
    assert.equal(!!lead,mode==="arrived");
    if (lead) {
      assert.equal(lead.supplier,true);
      assert.equal(lead.guid,undefined);
      assert.equal(plan.direction(v),undefined);
    }
    assert.equal(plan.examine(pose,track,state),undefined);
    assert.equal(events.filter(e=>e.type==="supply-trip").length,1);
    assert.ok(v.probed);
  }
});

import { stalledReview } from "../rynth/cybernetic/player_economy.js";

test("strategy review cannot refresh a client for travelling or for recovering without XP",()=>{
  const now=REVIEW_MS*2;
  const m={elapsed:now,progress:1,discovery:{blocks:{last:20}}};
  const r={closed:now-1500,ms:REVIEW_MS,travel:REVIEW_MS};
  assert.ok(stalledReview(m,r,true));
  assert.ok(!stalledReview(m,r,false));
  for (const row of [{xp:10},{paid:1},{resupply:1200},{loot:1000},{combat:2000},{deaths:1},
      {recovery:3000},{skipped:2},{closed:now-25000},{ms:REVIEW_MS/2}])
    assert.ok(!stalledReview(m,{...r,...row},true));
  for (const state of [{pending:{}},{progress:now-12000},{discovery:{outing:{}}},
    {discovery:{blocks:{last:now-60000}}},{lastRefresh:now-10000},{lossAt:now-1500}])
    assert.ok(!stalledReview({...m,...state},r,true));
});

test("restock starts at a quiet walking boundary and waits for the known binding before inspecting a live shop",()=>{
  for (const mode of ["via home","occupied","funds","too hurt","no room","unseen","wrong landing","blocked recall",
      "stale inventory","busy","pending","recent death","under attack","steep penalty","no service","falling","stale position"]) {
    const {m,v,home,pose,key,now}=stockJourney();
    const worn={guid:15,wcid:377,itemType:1,equipMask:1,stackSize:1};
    const cash={guid:20,wcid:166,itemType:64,stackSize:100,value:100};
    const rows={};
    const f=scene(rows,mode==="funds"?[worn]:[worn,cash],m);
    const {c,h,events,step,calls,combat}=f;
    Object.assign(h.snap.pose,pose,{cellResolved:true});
    m.kitTypes=[851];
    h.TryGetVitae=()=>mode==="steep penalty"?.79:.84;
    h.TryGetPlayerPoseLive=()=>({...h.snap.pose,isOnGround:mode!=="falling",
      landblockId:mode==="stale position"?home.objCellId:h.snap.pose.objCellId});
    h.TryGetObjectAppraisal=guid=>guid===15 && mode!=="stale inventory" ?
      {guid,identifySuccess:true,properties:{}}:undefined;
    if(mode!=="no service") h.RecallToLifestone=()=>!!calls.push(["recall"]);
    if(mode==="occupied") rows[2]={wcid:768,flags:20,distance:32,level:32};
    if(mode==="too hurt") c.stats.vitals[1].current=88;
    if(mode==="no room") h.TryGetPackRoom=()=>({freeItemSlots:4});
    if(mode==="unseen") delete m.places[key];
    if(mode==="blocked recall") m.cooldown.recall=now+500000;
    if(mode==="busy") h.GetBusyState=()=>true;
    if(mode==="recent death") m.recentDeaths=[now+50000];
    if(mode==="under attack") combat.attacker=36;
    for(let i=0;i<12;i++) {
      h.snap.pose.x=12+i*11;
      f.tick(now+68000+i*3000);
    }
    if (mode==="pending") m.pending={kind:"study",sent:now+101000};
    step(now+102000);
    const via=mode==="via home" || mode==="wrong landing";
    assert.ok(!events.some(e=>e.type==="error"),mode+" "+JSON.stringify(events.at(-1)));
    assert.equal(calls.filter(x=>x[0]==="recall").length,+via,mode);
    if (via) {
      assert.equal(m.pending.kind,"recall");
      assert.equal(m.pending.provision,key);
      assert.equal(c.goal,undefined);
      step(now+105000);
      assert.equal(calls.length,1);
      if(mode==="wrong landing") home.objCellId=0x41220003;
      Object.assign(h.snap.pose,home);
      m.pending.destination=home.objCellId;
      c.arrived(home.objCellId);
      step(now+115000);
      if (mode==="via home") {
        assert.ok(events.some(e=>e.type==="confirmed" && e.reason==="resupply"));
        assert.equal(calls.length,1);
        assert.equal(c.goal?.frontier?.supplier,true);
        c.finish("interrupted");
        Object.assign(h.snap.pose,v,{x:v.x-1});
        rows[34]={wcid:99,distance:1,flags:516,itemType:16};
        step(now+120000);step(now+120500);
        assert.equal(m.pending?.kind,"shop");
        assert.deepEqual(calls,[["recall"],["use",34]]);
      } else {
        assert.equal(c.goal?.frontier?.supplier,undefined);
        assert.ok(events.some(e=>e.type==="supply-end" && e.reason==="unconfirmed"));
      }
    }
    c.detach();
  }
});

test("restock prices time on foot, disengages on stalled progress and protects productive play",()=>{
  const q={targetedKit:true,wcid:28,role:"kit",charges:8,quality:72,cost:14,currency:0,multiplier:1};
  for(const mode of ["foot","stalled","paid","unavailable","revised","invalid","expensive","danger","expired"]) {
    const {m,v,key,state,now,pose,c,events,track}=stockJourney();
    m.vendors={};
    Object.assign(v,pose,{x:pose.x+91,offers:[{...q,at:now-26000}]});
    const slot="shop:99:"+tile(v);
    m.places[slot]=m.places[key];
    m.vendors[slot]=v;
    if(mode==="paid") {
      m.economy.recent={time:200000,reward:5200};
      m.economy.ledger.recovery=1800;
      m.metrics.lastXpMs=now-10000;
    }
    if(mode==="revised") marketStudy(v,{stock:8,singles:5,requests:4,appraised:4,supplies:0},now);
    if(mode==="invalid") delete v.offers[0].multiplier;
    if(mode==="expensive") v.offers[0].cost=state.money;
    if(mode==="danger") m.danger[slot]=now+10000;
    if(mode==="expired") v.offers[0].at=now-21990000;
    const plan=resupplyPlan(c);
    assert.equal(plan.examine(pose,track,state),undefined);
    const valid=["foot","stalled","unavailable"].includes(mode);
    assert.equal(plan.seeking(),valid,mode);
    assert.equal(events.filter(e=>e.type==="supply-trip").length,+valid,mode);
    if(!valid) continue;
    const lead=plan.direction(pose);
    assert.ok(lead.supplier && lead.d>75);
    m.elapsed+=90000;
    if(mode==="unavailable") m.danger[slot]=m.elapsed+10000;
    const again=plan.direction({...pose,x:pose.x+(mode==="stalled"?5:25)});
    assert.equal(!!again,mode==="foot",mode);
    if(!again) assert.equal(events.at(-1).reason,mode);
  }
});

import { groundQuote, neighbourhood, strategy, opportunity } from "../rynth/cybernetic/player_strategy.js";

test("field strategy charges the trip, counts empty revisits and distrusts a single large receipt",()=>{
  const now=31000000, prior=12000;
  const row={xp:18000,ms:230000,paid:12,retreats:0,deaths:0,dry:0,last:now-18000,at:now-4000};
  const full=groundQuote(row,prior,now);
  assert.ok(full.value>prior && full.confidence>.9);
  for (const [diff,approach=0] of [[{retreats:4}],[{deaths:1}],[{dry:2}],[{},REVIEW_MS/3],[{ms:850000}]])
    assert.ok(groundQuote({...row,...diff},prior,now,approach).value<full.value);
  assert.ok(groundQuote({...row,paid:1},prior,now).confidence<.2);
  assert.equal(groundQuote(row,prior,now,REVIEW_MS),undefined);
  assert.equal(groundQuote(row,prior,now+21600000),undefined);
  assert.equal(groundQuote({...row,at:now+1},prior,now),undefined);
  const db={blocks:{1234:{...row}}};
  assert.ok(neighbourhood(db,1235,now,prior)>0);
  assert.equal(neighbourhood(db,1236,now,prior),0);
  db.blocks[1234].deaths=1;
  assert.ok(neighbourhood(db,1235,now,prior)<0);
  db.blocks={255:row};
  assert.equal(neighbourhood(db,256,now,prior),0);
});

test("field strategy attributes an active corpse search to loot during residual attack pressure",()=>{
  const f=scene({});
  const {c,combat,memory:m}=f;
  f.tick(0);
  combat.attacker=84;
  c.bot.kernel.action="Loot";
  m.elapsed=500;f.tick(m.elapsed);
  m.elapsed=1500;f.tick(m.elapsed);
  assert.equal(m.economy.ledger.loot,1000);
  assert.equal(combat.underAttack(),true);
  assert.equal(m.economy.ledger.ms,1500);
  assert.equal(m.economy.ledger.combat,0);
  c.bot.kernel.action="Combat";
  m.elapsed=2000;f.tick(m.elapsed);
  m.elapsed=2500;f.tick(m.elapsed);
  assert.equal(m.economy.ledger.loot,1500);
  assert.equal(m.economy.ledger.combat,500);
  assert.equal(m.economy.ledger.ms,2500);
  c.detach();
});

function decisionGround() {
  const m=freshMemory(65), now=7*REVIEW_MS, events=[];
  Object.assign(m,{level:16,lastXp:277000,elapsed:now,danger:{},discovery:{blocks:{words:{},count:0}}});
  m.metrics.lastXpMs=now-5000;
  const c={memory:m,get now(){return m.elapsed},emit:(type,e)=>events.push({type,...e})};
  economy(c);
  m.economy.slot=300;
  m.economy.recent={time:180000,reward:1400};
  const plan=strategy(c), db=m.strategy;
  const place=(id,x=49)=>({objCellId:id*65536+19,x,y:72,z:9});
  const pose=place(4002), other=place(4006);
  const state={health:1,stamina:1,stock:11,vitae:0,threats:0};
  const good=(p=other)=>({p,at:now-81000,ms:180000,paid:9,xp:38000,deaths:0,
    level:m.level,dry:0,last:now-81000,retreats:0});
  const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
  const track=()=>Array.from({length:10},(_,i)=>({at:c.now-(9-i)*2500,xy:[x+i*12,y]}));
  const tick=(dt=500,p=pose,continuous=true,s=state)=>{
    m.elapsed+=dt;
    plan.tick(p,continuous,track(),s);
    if (p) occupyLandblock(m,p,m.elapsed);
  };
  return {m,c,plan,db,now,pose,other,state,good,place,tick,events};
}

test("field strategy returns only for an attainable, supported surplus, even if an old reward was large",()=>{
  for(const mode of ["open","familiar","current","same site","few","short","depleted","slow","too far","no time",
      "changed level","unsettled","just here","miss","deferred","injury","threat","old","future","retreat",
      "alias","dead","stamina","supplies","danger","penalty","nearby death","death"]) {
    const {m,db,state,pose,other,good,now,place}=decisionGround();
    let r=db.blocks[4006]=good(), walk=220;
    db.window.ms=700000;
    if(mode==="familiar") delete db.blocks[4006];
    if(mode==="current") {
      r=db.blocks[4002]=good(pose);
      r.xp*=3;
      r.last=r.at=db.lastPaid=now;
    }
    if(mode==="same site") r.p=pose;
    if(mode==="few") r.paid=2;
    if(mode==="short") r.ms=9000;
    if(mode==="depleted") r.dry=2;
    if(mode==="slow") r.xp=1000;
    if(mode==="too far") walk=920;
    if(mode==="no time") walk=undefined;
    if(mode==="changed level") r.level--;
    if(mode==="unsettled") m.lossAt=now-10000;
    if(mode==="just here") m.visits[tile(other)]=now-20000;
    if(mode==="miss") r.last=undefined;
    if(mode==="deferred") r.deferred=now+120000;
    if(mode==="injury") state.health=.78;
    if(mode==="threat") state.threats=1;
    if(mode==="old") r.last=now-13000000;
    if(mode==="future") r.last=now+1000;
    if(mode==="retreat") r.retreats=1;
    if(mode==="alias") r.p=place(5000);
    if(mode==="dead") r.deaths=1;
    if(mode==="stamina") state.stamina=.72;
    if(mode==="supplies") state.stock=5;
    if(mode==="danger") m.danger[tile(other)]=now+9000;
    if(mode==="penalty") state.vitae=14;
    if(mode==="nearby death") m.recentDeaths=[now-501000];
    if(mode==="death") m.recentDeaths=[now-59000];
    const p=opportunity(m,db,pose,walk,state,now);
    assert.equal(p.mode,mode==="open"?"return":mode==="current"?"hunt":
      ["injury","unsettled","death"].includes(mode)?"recover":"explore",mode);
    assert.ok(Math.abs(p.value-(p.estimate+p.bonus-p.risk))<=1);
    assert.ok(Number.isFinite(p.beta) && p.value>=0);
    if(p.mode==="return") assert.equal(p.block,4006);
  }
});

test("field strategy accounts for travel and failed visits across grid and session boundaries",()=>{
  const {m,db,plan,events,tick,pose,other}=decisionGround();
  for (let i=1;i<=645;i++) {
    if (i===645) m.economy.slot++;
    if (i===9 || i===56) plan.paid({pose,wcid:112,gain:450},7);
    if (i===17) plan.loss();
    if (i===135) plan.paid({pose:other,wcid:481,gain:2100},18);
    if (i===220) plan.paid({pose:other,wcid:482,gain:6000},18);
    tick(2000,i>=120 && i<200 ? other : pose);
  }
  assert.equal(events.filter(e=>e.type==="strategy-review").length,1);
  assert.equal(db.last.ms,REVIEW_MS);
  assert.equal(db.last.newMs,398000);
  assert.equal(db.last.xp,3000);
  assert.equal(db.last.paid,3);
  assert.equal(db.last.retreats,1);
  assert.equal(db.last.low,2);
  assert.equal(db.last.visits,3);
  assert.equal(db.familiar.ms+db.fresh.ms,REVIEW_MS);
  assert.equal(db.familiar.xp,0);
  assert.equal(db.fresh.xp,3000);
  assert.equal(db.fresh.recent.retreats>0,true);
  assert.equal(db.plans.explore.ms,REVIEW_MS-300000);
  assert.ok(db.blocks[4002].dry>=2);
  assert.equal(db.blocks[4002].paid,2);
  assert.equal(db.blocks[4002].xp,900);
  assert.equal(db.blocks[4006].paid,1);
  assert.equal(db.window.ms,0);
  tick(500);
  assert.equal(db.window.ms,500);
  const after=structuredClone(db);
  tick(3500000,pose,false);
  plan.paid({pose,wcid:112,gain:9900},7);
  tick(2500,pose,false);
  tick(500,{...pose,objCellId:pose.objCellId|0x100});
  tick(2000,{...pose,cellResolved:false});
  assert.equal(db.window.ms,after.window.ms);
  assert.equal(db.window.xp,0);
  assert.equal(m.discovery.blocks.count,2);
  const review=events.find(e=>e.type==="strategy-review");
  assert.equal(review.ms,REVIEW_MS);
});

test("field strategy keeps a measured return on a leash and abandons it on uncertainty",()=>{
  for (const mode of ["open","arrived","hazard","threat","healing","stamina","supply","vitae","dry","interior",
      "transfer","lost","expired","reconstructed","death","held"]) {
    const {m,c,db,state,pose,other,plan,good,tick,events}=decisionGround();
    db.blocks[4006]=good();
    for(let i=0;i<150;i++) tick(2000);
    assert.equal(db.plan.mode,"return");
    assert.ok(plan.direction(pose)?.fieldReturn);
    assert.equal(plan.direction(pose)?.guid,undefined);
    assert.equal(plan.intent(state).returning,true);
    let point=pose;
    if(mode==="open") point={...pose,y:pose.y+45};
    if(mode==="arrived") point=other;
    if(mode==="hazard") m.danger[tile(other)]=c.now+120000;
    if(mode==="threat") plan.loss();
    if(mode==="healing") state.health=.85;
    if(mode==="stamina") state.stamina=.61;
    if(mode==="supply") state.stock=2;
    if(mode==="vitae") state.vitae=8;
    if(mode==="dry") m.elapsed+=90500;
    if(mode==="interior") point={...pose,objCellId:pose.objCellId|0x100};
    if(mode==="transfer") plan.transfer();
    if(mode==="lost") delete db.blocks[4006];
    if(mode==="expired") m.elapsed+=REVIEW_MS;
    if(mode==="reconstructed") {
      const again=strategy(c);
      again.tick(pose,false,[],state);
      assert.equal(again.direction(pose),undefined);
      continue;
    }
    if(mode==="death") plan.loss(true);
    tick(500,point,mode!=="held");
    assert.equal(!!plan.direction(point),mode==="open",mode);
    if(mode!=="open") assert.equal(events.filter(e=>e.type==="field-return-end").length,1,mode);
  }
});

test("field strategy caps personal records and never turns an interior or malformed pose into evidence",()=>{
  const {m,plan,db,place,tick,pose}=decisionGround();
  for(let i=1;i<=250;i++) {
    const p=place(1000+i);
    if (i%5===0) plan.paid({pose:p,wcid:9,gain:17},6);
    tick(1500,p);
  }
  assert.equal(Object.keys(db.blocks).length,128);
  assert.equal(db.blocks[1001],undefined);
  assert.equal(db.blocks[1250].paid,1);
  const n=db.window.ms;
  for(const p of [{...pose,objCellId:0},{...pose,objCellId:0xffff0005},{...pose,x:NaN},
    {...pose,objCellId:0x13220100},{...pose,cellResolved:false},{...pose,objCellId:9999999999}]) {
    plan.paid({pose:p,wcid:1,gain:1},7);
    tick(2000,p);
  }
  assert.equal(db.window.ms,n);
  assert.equal(db.window.xp,17*50);
  const other=decisionGround();
  assert.deepEqual(other.db.blocks,{});
  assert.ok(JSON.stringify(m.strategy).length<52000);
});

test("field strategy holds its grid while tactics switch for exceptional ground and a dry spell",()=>{
  const {db,state,plan,pose,tick,m,events}=decisionGround();
  for(let i=0;i<150;i++) tick(2000);
  assert.equal(db.plan.mode,"explore");
  assert.equal(plan.intent(state).mode,"explore");
  for(let i=0;i<6;i++) {
    plan.paid({pose,wcid:999,gain:8100},15);
    tick(2000);
  }
  assert.equal(plan.intent(state).mode,"explore");
  tick(2000);tick(2000);
  const spot=plan.intent(state);
  assert.equal(spot.mode,"hunt");
  assert.ok(spot.local>spot.reference);
  assert.equal(plan.intent({...state,health:.8}),undefined);
  assert.equal(plan.intent({...state,vitae:20}),undefined);
  for(let i=0;i<170;i++) tick(2000);
  assert.equal(plan.intent(state).mode,"explore");
  assert.equal(events.filter(e=>e.type==="field-plan").length,1);
  assert.equal(events.filter(e=>e.type==="strategy-review").length,0);
  m.economy.slot++;
  tick(2000);
  tick(2000);
  assert.equal(events.filter(e=>e.type==="strategy-review").length,1);
  assert.equal(events.filter(e=>e.type==="field-plan").length,2);
  assert.equal(db.plans.explore.n,1);
  assert.equal(db.plans.explore.xp,48600);
});

test("field strategy learns new and familiar ground separately, calibrates only completed choices and prices losses",()=>{
  const {m,db,state,pose,now}=decisionGround();
  const price=()=>opportunity(m,db,pose,160,state,now);
  const ordinary=price();
  db.fresh.recent={xp:48000,ms:240000,paid:8,retreats:0,deaths:0};
  const strong=price();
  assert.ok(strong.estimate>ordinary.estimate);
  db.familiar.recent={...db.fresh.recent,xp:1000000};
  assert.equal(price().estimate,strong.estimate);
  const prior=price();
  db.fresh.recent.deaths++;
  assert.ok(price().risk>prior.risk && price().value<prior.value);
  db.plans.explore={n:2,xp:0,ms:REVIEW_MS*4};
  assert.equal(price().estimate,strong.estimate);
  db.plans.explore.n++;
  assert.ok(price().estimate<strong.estimate);
});

test("field strategy influences a nearby frontier without marking a crossing or overriding safety",()=>{
  for(const mode of ["new","warn","blocked","threat","old","quiet","supplier","entrance","return","locked"]) {
    const {m,pose,north,south,now}=openMargins();
    const here=pose.objCellId>>>16;
    const blocks={};
    m.strategy={blocks};
    for(const offset of [0,256,-256]) {
      const block=here+2+offset;
      occupyLandblock(m,{...pose,objCellId:block*65536+1},now);
      blocks[block]={xp:55000,ms:180000,paid:12,last:now-45000,retreats:0,
        dry:0,deaths:mode==="warn"?1:0,at:mode==="old"?now-22100000:now};
    }
    const first=mode==="locked"?{...south,objective:true}:south;
    if(mode==="blocked") north.hazard=true;
    const threats=mode==="threat"?[{...pose,y:pose.y+57}]:[];
    const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
    const lead=mode==="supplier"?{x,y:y-300,supplier:true}:mode==="entrance"?{x,y:y-300,key:"route"}:
      mode==="return"?{x,y:y+300,fieldReturn:true}:undefined;
    const intent=mode==="quiet"?undefined:{mode:"explore",reference:6000,expansion:1};
    const picked=frontierChoice(first,[south,north],m,pose,now,()=>true,lead,undefined,threats,{intent});
    assert.equal(picked,["new","return"].includes(mode)?north:first,mode);
    assert.equal(m.discovery.blocks.count,12);
    if(mode==="new") assert.ok(picked.frontier.yieldShift>0);
    if(lead && mode==="return") assert.ok(picked.frontier.fieldReturn && !picked.frontier.entrance);
  }
});

test("field strategy can keep a productive local revisit above novelty until that tile runs dry",()=>{
  const {m,db,pose,state}=decisionGround();
  const g={...pose,kind:"revisit",distance:44};
  const scan={...pose,kind:"scout",distance:32};
  const field={free:true,walk:175,...state};
  const rates=economy({memory:m,get now(){return m.elapsed;}});
  const choose=intent=>rates.rank([{...scan},{...g}],{...field,intent,local:intent?.local || 0})[0];
  const hunt={mode:"hunt",local:150000,block:pose.objCellId>>>16};
  assert.equal(choose().kind,"scout");
  assert.equal(choose(hunt).kind,"revisit");
  assert.equal(choose(hunt).economics.plan,"hunt");
  assert.equal(choose({...hunt,block:hunt.block+1}).kind,"scout");
  m.economy.returns[tile(g)]={time:60000,reward:0,dry:10,at:m.elapsed-5500};
  assert.equal(choose(hunt).kind,"scout");
  assert.equal(choose({mode:"explore",expansion:1,search:15300}).kind,"scout");
  assert.deepEqual(db.blocks,{});
});

import { projectedLoss, shortfall } from "../rynth/cybernetic/player_costs.js";

function lossClock() {
  const m=freshMemory(158),events=[];
  Object.assign(m,{elapsed:460000,level:12,lastXp:28000,vitae:4});
  const c={memory:m,get now(){return m.elapsed;},emit:(type,e)=>events.push({type,...e})};
  let e=economy(c);
  const costs=e.costs, db=m.economy, book=db.losses;
  const reconnect=()=>{e=economy(c);e.tick({continuous:false,health:1,stamina:1});};
  Object.assign(db.ledger,{travel:120000,combat:80000,ms:200000,linked:2000,xp:2000,paid:5});
  const tick=(ms,penalty,gain=0,continuous=true,health=1,stamina=1)=>{
    m.elapsed+=ms;
    m.vitae=penalty;
    if(gain) {m.lastXp+=gain;e.paid({wcid:9,gain});}
    e.tick({continuous,health,stamina,dead:book.open && book.open.first==null});
  };
  const items=Array.from({length:10},(_,i)=>({guid:210+i,wcid:480+i,itemType:1,equipMask:i===0?4:0,stackSize:1}));
  items[1].itemType=128;
  const known=new Map([[items[1].guid,{guid:items[1].guid,wcid:items[1].wcid,role:"kit",targetedKit:true}]]);
  const frames=(data=items,free=29,continuous=true)=>costs.inventory(data,known,free,continuous);
  return {m,c,e,db,book,costs,events,tick,items,known,frames,reconnect};
}

test("death costs split time to readiness and first payment from the measured shortfall under additional vitae",()=>{
  assert.equal(shortfall(120000,400,36000),80000);
  assert.equal(shortfall(120000,1500,36000),0);
  assert.equal(shortfall(120000,200,0),0);
  for (const mode of ["slow","fast","missing","reconnect","no baseline"]) {
    const {e,db,m,tick,events,book,c,reconnect}=lossClock();
    if (mode==="no baseline") db.ledger.paid=3;
    e.died();
    const start=m.elapsed;
    for(let i=1;i<=65;i++) {
      if (mode==="reconnect" && i===24) reconnect();
      const vitae=mode==="missing"?undefined:i<=54?10:4;
      tick(1000,vitae,i===20?2000:i===35?mode==="fast"?900:80:0,true,i<7?.7:1);
    }
    assert.equal(db.lossMs,20000);
    const last=book.last;
    if (mode==="missing") {
      assert.equal(last,undefined);
      for(let i=0;i<16;i++) tick(1000,undefined);
      assert.equal(book.last.reason,"unmeasured");
      assert.equal(book.last.penalized,0);
      assert.equal(projectedLoss(m),20000);
      continue;
    }
    assert.ok(last.complete);
    assert.equal(last.reason,"recovered");
    assert.equal(last.recovery,7000);
    assert.equal(last.returnMs,13000);
    assert.equal(last.penalized,mode==="reconnect"?52000:53000);
    assert.equal(last.reduced,mode==="reconnect"?33000:34000);
    assert.equal(last.earned,mode==="fast"?900:80);
    assert.equal(last.lost,mode==="fast" || mode==="no baseline"?0:mode==="reconnect"?25000:26000);
    assert.equal(last.projected,20000+last.lost);
    assert.equal(projectedLoss(m),last.projected);
    assert.equal(db.ledger.ms,200000+c.now-start);
    assert.equal(db.ledger.paid,mode==="no baseline"?5:7);
    assert.equal(events.filter(e=>e.type==="death-cost").length,1);
  }
});

test("death costs require two consistent inventories on each side and never price missing identities",()=>{
  for(const mode of ["loss","worn","uncertain","stale","duplicate","reappeared","unseen","new inventory","new handle",
      "busy","missing pack","changed appraisal","death gap","empty","consumed","transfer","loot","restored","same count"]) {
    const {c,m,e,costs,book,items,known,tick,frames,events}=lossClock();
    if(mode!=="unseen") {
      costs.acquired(480,1,1350);
      costs.acquired(481,2,2600);
    }
    frames();
    tick(2000,4);
    if(mode!=="uncertain") frames();
    if(mode==="stale") tick(4100,4);
    if(mode==="busy") m.pending={kind:"heal"};
    e.died();
    m.pending=null;
    const after=items.slice(2);
    if(mode==="worn") after.push({...items[0],equipMask:0});
    if(mode==="duplicate") after[1].guid=after[0].guid;
    if(mode==="new inventory") after.push({guid:894,wcid:811,itemType:1,stackSize:1});
    if(mode==="new handle") after.push({...items[0],guid:988,equipMask:0},{...items[1],guid:991});
    if(mode==="same count") after.push(items[1],items[0]);
    if(mode==="empty") after.length=0;
    if(mode==="consumed") costs.interrupt("heal");
    if(mode==="loot") m.metrics.loot++;
    if(mode==="transfer") costs.interrupt("give");
    if(mode==="changed appraisal") known.clear();
    tick(0,10,0,false);
    frames(after,30,false);
    if(mode==="death gap") frames(after,30,false);
    for(let i=1;i<=7;i++) {
      tick(2000,10);
      const pack=mode==="reappeared" && i>=4?items:after;
      frames(pack,mode==="missing pack"?null:31);
    }
    const out=book.open?.inventory;
    const counted=events.some(e=>e.type==="replacement-observed");
    const valid=["loss","worn","changed appraisal","unseen","restored"].includes(mode);
    assert.equal(counted,valid,mode);
    if(valid) {
      assert.equal(out.gear,mode==="worn"?0:1);
      assert.equal(out.supplies,1);
      assert.equal(out.ms,mode==="unseen"?0:mode==="worn"?1300:2650);
      if(mode==="restored") costs.acquired(481,1,1750);
      assert.equal(projectedLoss(m),14000+out.ms-(mode==="restored"?1300:0));
    }
    assert.ok(!JSON.stringify(book).includes("guid"));
    assert.equal(c.now,m.elapsed);
  }
});

test("death costs retain censored failures and keep price evidence bounded and independent",()=>{
  const {m,e,db,book,costs,tick,events}=lossClock();
  for(let i=1;i<=220;i++) costs.acquired(i,1,300);
  for(const args of [[0,1,200],[9,1,-600],[10,0,100],[30,2,16000],[70,NaN,120]]) costs.acquired(...args);
  assert.equal(Object.keys(book.prices).length,64);
  assert.equal(book.prices[9],undefined);
  assert.equal(book.prices[220].ms,300);
  e.died();
  for(let i=0;i<25;i++) tick(2000,11);
  e.died();
  assert.equal(book.censored,1);
  assert.equal(book.observed,0);
  assert.equal(events.at(-1).complete,false);
  assert.ok(projectedLoss(m)>=50000);
  assert.equal(db.lossMs,undefined);
  tick(1000,18,800);
  assert.equal(db.lossMs,1000);
  assert.ok(projectedLoss(m)>=50000);
  assert.deepEqual(lossClock().book.prices,{});
});

test("an interrupted outdoor circuit can turn away from the blocked bearing using a previously ranked clear step",()=>{
  for (const mode of ["loop","blocked","no room","crossing","recent gain","recent block","no repeats","one turn",
      "stale","transfer","indoors","long gap","jump","steady","partial","brief","recent threat","seen threat",
      "crowd","unsafe","current danger","danger","route","shop","return","request","relief","quest","short leg","recent death"]) {
    const a=interruptedApproaches(),{m,pose,north,south,now}=openMargins();
    const east={...north,x:pose.x+51,y:pose.y,score:70};
    const obstacle={...east,guid:18,wcid:67,kind:"creature"};
    m.discovery.blocks.last=now-160000;
    m.metrics.lastXpMs=now-300000;
    const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
    // Three round trips along the same narrow strip.
    const track=Array.from({length:49},(_,i)=>({
      at:now-(48-i)*2400,xy:[x+8*(8-Math.abs(8-i%16)),y],z:4}));
    if(mode!=="no repeats") {
      a.mark(now-90000,pose,east,[obstacle]);
      a.mark(now-90000,pose,east,[obstacle]);
      if(mode!=="one turn") a.mark(now-75000,pose,east,[obstacle]);
    }
    if(mode==="stale") for (const p of track) p.at-=90000;
    if(mode==="transfer") a.clear();
    if(mode==="indoors") a.observe(now-2000,{...pose,objCellId:0x32120123},[],[]);
    if(mode==="recent gain") m.metrics.lastXpMs=now-75000;
    if(mode==="recent block") m.discovery.blocks.last=now-55000;
    if(mode==="current danger") m.danger[tile(pose)]=now+40000;
    if(mode==="long gap") track.splice(-16,10);
    if(mode==="jump") track.at(-3).xy[0]+=200;
    if(mode==="steady") for(let i=0;i<track.length;i++) track[i].xy=[x-(48-i)*8,y];
    if(mode==="partial") pose.cellResolved=false;
    if(mode==="brief") track.splice(0,31);
    if(mode==="danger") m.danger[tile(north)]=now+5000;
    if(mode==="recent threat" || mode==="seen threat") {
      const foe={...obstacle,y:north.y,x:north.x,guid:28};
      a.mark(now-8000,pose,north,[foe]);
      a.observe(now,pose,mode==="seen threat"?[foe]:[],[foe]);
    }
    if(mode==="route") east.frontier={entrance:"site"};
    if(mode==="shop") east.frontier={supplier:true};
    if(mode==="return") east.frontier={fieldReturn:true};
    if(mode==="request") east.plan=true;
    if(mode==="relief") east.relief=true;
    if(mode==="quest") east.objective=true;
    if(mode==="crossing") east.frontier={crossing:true};
    if(mode==="crowd") north.crowded=true;
    if(mode==="unsafe") north.hazard=true;
    if(mode==="short leg") north.y=pose.y+3;
    if(mode==="recent death") a.clear();
    const safe=q=>mode!=="no room" && q!==east && (q!==north || mode!=="blocked" && mode!=="seen threat");
    const count=m.discovery.blocks.count;
    const picked=a.departure(now,pose,east,[east,north,south],m,track,undefined,safe);
    const yes=["loop","blocked","recent threat","seen threat","crowd","unsafe","danger","short leg"].includes(mode);
    assert.equal(!!picked,yes,mode);
    if(yes) {
      assert.equal(picked.y,mode==="loop"?north.y:south.y,mode);
      assert.ok(picked.detourHeading.changed && picked.detourHeading.walked>=280);
      assert.ok(picked.detourHeading.net<=144 && picked.detourHeading.interrupted>=2);
      assert.equal(east.detourHeading,undefined);
    }
    assert.equal(m.discovery.blocks.count,count);
  }
});

test("earnings report checks both clocks and omits raw locations, identities, equipment and free text",async()=>{
  const {economyReport}=await import("../rynth/cybernetic/player_outcomes.mjs");
  const {db}=lossClock();
  db.last={...db.ledger,pressure:72,target:1800,projectedLossMs:7000};
  db.window={...db.last,travel:121000};
  db.losses.last={replacement:1590,inventory:{name:"SECRET"}};
  const plan={blocks:{location:"SECRET"},fresh:{ms:360000,xp:1000,n:6},plan:{mode:"return",block:"SECRET",
    value:54000},plans:{hunt:{xp:4000,ms:100000,n:5},SECRET:{xp:4000,ms:1,n:9}}};
  plan.last={obstacles:{higher:9,risk:1,unknown:5,recovery:7,position:"SECRET"}};
  plan.window={obstacles:{higher:1,risk:-1,unknown:"SECRET"}};
  const row=economyReport(db,plan,17);
  assert.deepEqual(row.ground.lastOutdoorStops,{higher:9,risk:1,recovery:7,unknown:5});
  assert.deepEqual(row.ground.currentStops,{higher:1,risk:0,recovery:0,unknown:0});
  assert.equal(row.last.balanced,true);
  assert.equal(row.current.balanced,false);
  assert.equal(row.last.xpPerHour,36000);
  assert.equal(row.last.linkedPerHour,36000);
  assert.equal(row.plan.mode,"return");
  assert.equal(row.ground.firstVisits.xpPerHour,10000);
  assert.equal(row.lastLoss.replacementMs,1590);
  assert.ok(!JSON.stringify(row).includes("SECRET"));
  assert.equal(economyReport(null,null,3).available,false);
});

test("earnings and field observations close together through two active review boundaries without issuing orders",()=>{
  const f=scene({}),{h,c,memory:m,events,calls}=f;
  const epoch=180000+REVIEW_MS*800;
  m.lastXp=27000;
  h.TryGetVitae=()=>1;
  for(let i=0;i<=1290;i++) {
    m.elapsed=c.now=i*2000;
    if(i>0 && i%100===0) {
      m.lastXp+=700;
      m.metrics.lastXpMs=m.elapsed;
      c.award({wcid:251,creatureLevel:19,gain:700,pose:{...h.snap.pose}});
    }
    c.observe({wall:epoch+m.elapsed,continuous:i!==0});
  }
  const windows=events.filter(e=>e.type==="economy-review");
  const field=events.filter(e=>e.type==="strategy-review");
  assert.equal(windows.length,2);
  assert.equal(field.length,2);
  for(let i=0;i<2;i++) {
    assert.equal(field[i].ms,REVIEW_MS);
    assert.equal(windows[i].ms,REVIEW_MS);
    assert.equal(field[i].xp,4200);
    assert.equal(windows[i].linked,4200);
    assert.equal(windows[i].xp,4200);
    assert.equal(field[i].paid,6);
    assert.equal(windows[i].paid,6);
  }
  assert.ok(!events.some(e=>e.type==="error"));
  assert.deepEqual(calls,[]);
  assert.equal(m.economy.window.ms,0);
  assert.equal(m.strategy.window.ms,0);
  c.detach();
});

test("economic clock keeps every XP gain while small incidental receipts do not reset prolonged exploration",()=>{
  const m=freshMemory(19);
  m.elapsed=9900;m.level=8;m.lastXp=77000;
  const e=economy({memory:m,get now(){return m.elapsed;}});
  function tick(xp,linked=false) {
    m.elapsed+=2000;
    if (xp) {m.lastXp+=xp;m.metrics.lastXpMs=m.elapsed;}
    if (linked) e.paid({wcid:18,gain:xp});
    e.tick({continuous:true});
  }
  tick(0);tick(8);
  const d=m.economy;
  assert.equal(d.productive,m.elapsed);
  m.encounters={paid:20,xp:40000};
  const first=d.productive;
  tick(125);tick(8);
  assert.equal(d.productive,first);
  tick(110,true);
  assert.equal(d.productive,m.elapsed);
  tick(2000);
  assert.equal(d.productive,m.elapsed);
  m.level++;
  tick(1);
  assert.equal(d.productive,m.elapsed);
  assert.equal(d.ledger.xp,2252);
  assert.equal(d.ledger.linked,110);
});
import { investment, marginalReturn, rankValue } from "../rynth/cybernetic/player_returns.js";
import { healingSkill } from "../rynth/cybernetic/player_policy.js";

function measuredStudent(id=740) {
  const f=student(), {memory:m,c,stats,skills}=f;
  stats.unspentXp=30000;
  skills[id]={training:2,base:40,current:45,nextCost:100,ranks:10};
  m.economy={ledger:{paid:15,linked:25000,ms:900000},delay:{}};
  const implement={skill:id,guid:90997813,wcid:311,damage:24,variance:.34};
  const i=c.investment=investment(c,()=>implement,healingSkill);
  function bout({actor={},mode=2,xp=1000,ms=10000,change=()=>{}}={}) {
    const sample=i.weapon({level:15,wcid:188,distance:3,...actor},mode);
    c.now+=ms;
    change();
    i.battle(sample,xp,ms);
  }
  function block(n=8,props) {for (let k=0;k<n;k++) bout(props);}
  const buy=fn=>paidRank(f,{group:"skills",id},fn);
  return {...f,implement,i,bout,block,buy,row:()=>m.training?.productivity?.["weapon/"+id]};
}

test("skill return compares productive time within matched tasks and discounts noisy evidence",()=>{
  const f=measuredStudent(),{memory:m,skills,c,i,block,buy,row}=f;
  block();
  block(10,{actor:{wcid:77},ms:50000});
  buy();
  block(7,{ms:5000});
  assert.deepEqual(i.values(),{});
  block(12,{actor:{wcid:78},ms:2000});
  assert.deepEqual(i.values(),{});
  block(1,{ms:5000});
  const r=row();
  assert.deepEqual(marginalReturn(r.before,r.live),{groups:1,pairs:8,saved:20000,exposure:40000});
  assert.equal(r.last.spent,100);
  assert.equal(i.values()["skills:740"].weight,1.25);
  assert.equal(f.events.filter(([t])=>t==="skill-return").length,1);
  assert.ok(!JSON.stringify(r).includes(String(f.implement.guid)));
  assert.deepEqual(investment({...c,memory:structuredClone(m)},()=>f.implement,healingSkill).values(),i.values());
  m.economy.ledger.paid=3;
  assert.deepEqual(i.values(),{});
  m.economy.ledger.paid++;
  skills[740].nextCost=20000;
  assert.ok(i.values()["skills:740"].weight<1.05);
  skills[740].current++;
  assert.deepEqual(i.values(),{});
  skills[740].current--;
  c.now+=7200001;
  assert.deepEqual(i.values(),{});
  block(1);
  assert.equal(row().live.n,1);
  const g=measuredStudent();
  g.block();
  g.buy();
  g.block(4,{xp:500});
  g.block(4,{xp:1550});
  assert.equal(g.row().last.saved,0);
  assert.equal(g.i.values()["skills:740"].weight,1);
});

test("skill return rejects a different task, tool, class, sheet, or unconfirmed debit",()=>{
  for (const mode of ["debit","class","level","rank","base","bonus","damage","variance","id",
      "enemy","higher","mode","range","variable","interrupted","late","changed","no weapon","untrained"]) {
    const f=measuredStudent(),{memory:m,c,i,skills,stats,implement:w,block,buy}=f;
    const s=skills[740];
    block();
    buy((r,p)=>{
      if (mode==="debit") stats.unspentXp++;
      if (mode==="class") r.training++;
      if (mode==="interrupted") p.interrupted=true;
      if (mode==="late") c.now+=9001;
    });
    const props={actor:{}};
    if (mode==="level") stats.level++;
    if (mode==="rank") s.ranks++;
    if (mode==="base") {s.base++;s.current++;}
    if (mode==="bonus") s.current++;
    if (mode==="damage") w.damage++;
    if (mode==="variance") w.variance=.28;
    if (mode==="id") w.wcid++;
    if (mode==="enemy") props.actor.wcid=189;
    if (mode==="higher") props.actor.level=16;
    if (mode==="range") props.actor.distance=14;
    if (mode==="mode") props.mode=4;
    if (mode==="variable") m.types={188:{variable:true}};
    if (mode==="changed") props.change=()=>w.guid++;
    if (mode==="no weapon") w.guid=0;
    if (mode==="untrained") s.training=1;
    block(8,{ms:2000,...props});
    assert.deepEqual(i.values(),{},mode);
  }
});

test("skill return includes failed work and prices successive increases without clearing prior debits",()=>{
  const {block,buy,stats,row,i}=measuredStudent();
  block();
  buy();
  stats.skills[740].nextCost=150;
  buy();
  block(8,{xp:0});
  assert.equal(row().last.spent,250);
  assert.equal(row().last.points,2);
  assert.equal(row().last.saved,-80000);
  const v=i.values()["skills:740"];
  assert.equal(v.weight,.75);
  assert.ok(v.hourly<0);
  assert.equal(rankValue({...row().last,pairs:7},25000,100),undefined);
  assert.equal(rankValue({...row().last,spent:0},25000,100),undefined);
  assert.equal(rankValue(row().last,0,100),undefined);
  assert.equal(rankValue(row().last,25000,0),undefined);
});

test("skill return influences only eligible quotes and never overrides a reserve or a block",()=>{
  const f=measuredStudent(),{stats,skills,i,block,buy}=f;
  block();
  buy();
  block(8,{ms:2000});
  skills[healingSkill]={...skills[740],nextCost:46};
  assert.equal(advance(stats,740,()=>false).id,healingSkill);
  const choice=(id=740,deny=()=>false,q=i.values())=>advance(stats,id,deny,{},undefined,{},q);
  assert.equal(choice().id,740);
  assert.equal(choice().cost,100);
  assert.equal(choice().returnWeight,12500);
  assert.equal(choice(null).id,healingSkill);
  assert.equal(choice(740,k=>k==="skills:740").id,healingSkill);
  assert.equal(choice(740,()=>false,{"skills:740":{weight:NaN}}).id,healingSkill);
  stats.unspentXp=99;
  assert.equal(choice(),undefined);
  stats.unspentXp=100;
  skills[healingSkill].nextCost=39;
  assert.equal(choice(740,()=>false,{"skills:740":{weight:900}}).id,healingSkill);
});

test("skill return keeps both summary tables bounded over repeated observations",()=>{
  const {skills,c,memory:m,i}=measuredStudent();
  for (let id=740;id<=750;id++) {
    skills[id]={...skills[740]};
    for (let x=0;x<12;x++) {
      c.now++;
      i.task("casting",id,[x],1,1000);
    }
  }
  for (let k=0;k<480;k++) i.task("casting",750,[11],1,1000);
  const a=m.training.productivity;
  assert.equal(Object.keys(a).length,8);
  assert.equal(a["casting/740"],undefined);
  const tasks=a["casting/750"].live.tasks;
  assert.equal(Object.keys(tasks).length,8);
  assert.equal(tasks[0],undefined);
  assert.ok(tasks[11].n<=48);
  assert.equal(rateEstimate(tasks[11]).rate,3600);
});
test("skill return measures clean kit outcomes at equal urgency and counts spent failures",()=>{
  const f=measuredStudent(healingSkill),{c,i,memory:m,stats,buy}=f;
  const t=treatments(c);
  function use(delta,urgent=false,spent=true) {
    const item={guid:77539211,wcid:869,role:"kit",targetedKit:true,multiplier:1.5,boost:12,charges:16};
    const left={...item,charges:spent?15:16};
    const pool=stats.vitals[1]={max:100,current:42};
    const p={item:item.guid,before:42,count:16,vital:1,sent:c.now,treatment:t.begin(item,urgent)};
    c.now+=delta?2000:9500;
    pool.current+=delta;
    t.finish(p,delta>0,[left],new Map([[item.guid,left]]),false);
  }
  for (let n=0;n<7;n++) use(15);
  use(0);
  assert.equal(m.economy.delay.treatment.n,7);
  buy();
  for (let n=0;n<8;n++) {
    use(30,true);
    use(58);
    use(42,false,false);
  }
  assert.deepEqual(i.values(),{});
  for (let n=0;n<8;n++) use(34);
  const row=m.training.productivity["treatment/"+healingSkill];
  assert.equal(row.before.n,8);
  assert.equal(row.live.n,16);
  assert.equal(row.last.pairs,8);
  assert.ok(row.last.saved>0);
  assert.ok(i.values()["skills:"+healingSkill].weight>1);
});

test("skill return separates school success, tool changes, fizzles and verified mana savings",()=>{
  const f=measuredStudent(740),{c,i,memory:m,stats,skills,buy,policy}=f;
  skills[32]={...skills[740]};
  m.training={practice:{id:740,since:c.now}};
  function cast(props={},ok=true) {
    const p={kind:"cast",magic:true,id:601,tool:721,form:2,listed:16,debit:15,
      school:3,modifier:.12,sent:c.now,...props};
    c.now+=2000;
    policy.result(p,ok);
  }
  for (let k=0;k<8;k++) {
    cast();
    cast({interrupted:true});
    cast({travel:true});
    cast({refused:true,code:0x0400},false);
    cast({refused:true,code:0x0402},false);
  }
  buy();
  paidRank(f,{group:"skills",id:32});
  for (let k=0;k<8;k++) cast({modifier:.18,debit:4});
  assert.deepEqual(i.values(),{});
  for (let k=0;k<8;k++) cast({debit:6});
  assert.ok(i.values()["skills:32"].weight>1);
  const con=m.training.productivity["conservation/740"];
  assert.equal(con.before.n,8);
  assert.equal(con.last.saved,29);
  assert.equal(con.unit,"mana");
  assert.equal(i.values()["skills:740"],undefined);
  stats.vitals[5]={max:100,current:10};
  const regen=()=>{i.mana(true,true);c.now+=5100;stats.vitals[5].current+=2;i.mana(true,true);};
  regen();
  i.mana(false,true);
  m.pending={kind:"cast"};
  regen();
  assert.equal(m.economy.delay.mana.n,1);
  delete m.pending;
  regen();
  assert.ok(i.values()["skills:740"].weight>1);
  assert.equal(i.values()["skills:32"].weight,1.25);
});

test("skill return uses measured recovery delays for proved defence trials with current bonuses",()=>{
  const f=measuredStudent(),{c,i,memory:m,stats}=f;
  const q={id:740,at:1200,gain:2,spent:110,before:{id:740,level:stats.level,training:2,
    bonus:5,base:38,start:200},last:{at:9000,pairs:14,saved:30}};
  m.training={reviews:{melee:q}};
  assert.deepEqual(i.values(),{});
  m.economy.delay.health=100000;
  assert.ok(i.values()["skills:740"].weight>1);
  c.pack=()=>({kitUses:9});
  assert.deepEqual(i.values(),{});
  m.economy.delay.treatment={at:5000,n:3,pool:1.2,ms:3000};
  const v=i.values()["skills:740"];
  assert.ok(v.weight>1 && v.weight<1.25);
  q.invalid=true;
  assert.deepEqual(i.values(),{});
  q.invalid=false;
  stats.skills[740].current++;
  assert.deepEqual(i.values(),{});
});
import { deferFrontier } from "../rynth/cybernetic/player_field.js";

test("frontier interruptions defer one blocked destination and only temporarily",()=>{
  const {m,pose,north,south,now,choose}=openMargins();
  const pick=choose(), f=m.discovery.frontier;
  assert.equal(pick,south);
  const count=m.discovery.blocks.count, block=f.block;
  const g={...pick,obstructions:2};
  assert.equal(deferFrontier(m,pose,g,now+2000),undefined);
  assert.equal(deferFrontier(m,pose,g,now+2000),undefined);
  assert.equal(f.retries.n,1);
  assert.equal(deferFrontier(m,pose,g,now+9000),undefined);
  const copy=structuredClone(m);
  const review=deferFrontier(copy,pose,g,now+16000);
  assert.deepEqual(review,{ms:14000,interruptions:3});
  assert.equal(deferFrontier(copy,pose,g,now+16000),undefined);
  const next=copy.discovery.frontier;
  assert.equal(next.block,undefined);
  assert.deepEqual(next.misses,[{block,at:now+16000,blocked:true}]);
  const select=at=>frontierChoice(south,[south,north],copy,pose,at,()=>true);
  assert.equal(select(now+17000),north);
  assert.notEqual(next.block,block);
  assert.equal(copy.discovery.blocks.count,count);
  // Neither outside check marks terrain occupied. The earlier choice
  // becomes eligible again after the short warning expires.
  assert.equal(select(now+196000),south);
  assert.equal(next.block,block);
  assert.ok(!next.misses.some(r=>r.block===block));
  assert.equal(copy.discovery.blocks.count,count);
});

test("frontier interruptions respect fresh evidence, trip intent, crossings and progress",()=>{
  for (const mode of ["one","duplicate","short","stale","future","progress","nearer","new block","earnings",
      "visited","unconfirmed","cross","destination","deviation","hunt","portal","return","stock","plan",
      "relief","detour","inside","unresolved","bound"]) {
    const {m,pose,now,choose}=openMargins();
    const g={...choose(),obstructions:1}, f=m.discovery.frontier;
    const block=f.block;
    if (mode==="bound") f.misses=Array.from({length:16},(_,i)=>({block:128+i,at:now-46000}));
    deferFrontier(m,pose,g,now+1000);
    if (mode!=="one") deferFrontier(m,pose,g,now+3500);
    const until=now+(mode==="short"?8000:mode==="duplicate"?3500:mode==="stale"?78000:22000);
    if (mode==="progress") f.at=now+4000;
    if (mode==="future") f.at=until+1;
    if (mode==="nearer") pose.y-=24;
    if (mode==="new block") m.discovery.blocks.last=now+4000;
    if (mode==="earnings") m.economy={productive:now+4000};
    if (mode==="visited") occupyLandblock(m,{...pose,objCellId:block*65536+1},now+3000);
    if (mode==="unconfirmed") delete g.obstructions;
    if (mode==="cross") g.frontier.crossing=true;
    if (mode==="destination") g.frontier.block++;
    if (mode==="deviation") g.frontier.gain=-4;
    if (mode==="hunt") g.frontier.harvest=true;
    if (mode==="portal") g.frontier.entrance="test";
    if (mode==="return") g.frontier.fieldReturn=true;
    if (mode==="stock") g.frontier.supplier=true;
    if (mode==="plan") g.plan=true;
    if (mode==="relief") g.relief=true;
    if (mode==="detour") g.detourHeading={};
    if (mode==="inside") pose.objCellId=0x41410108;
    if (mode==="unresolved") pose.cellResolved=false;
    const outcome=deferFrontier(m,pose,g,until);
    assert.equal(!!outcome,mode==="bound",mode);
    assert.equal(f.misses.length,mode==="bound"?16:0,mode);
    if (!outcome) assert.equal(f.block,block);
    else assert.equal(f.misses.at(-1).block,block);
  }
});
test("recent costly mixed outcomes can pause a voluntary pull even after some paid wins",()=>{
  for (const mode of ["repeated","depleted","well","restored","dangerous","injured","weak hits","rare","low injury","large quote","few","elapsed",
      "class change","level","style","variable","stale","new type","unmatched","range","estimate"]) {
    const m=freshMemory(498), now=3000000;
    m.level=18;m.elapsed=now;
    const c={now,memory:m,emit(){}}, e=economy(c);
    const v=Array(33).fill(0);
    v[0]=8; v[1]=v[6]=3; v[2]=5; v[5]=80000; v[7]=mode==="large quote"?3000000:3000;
    v[8]=25000; v[9]=3000; v[12]=4; v[13]=40;
    if (mode==="rare") {v[2]=1; v[1]=7;}
    if (mode==="low injury") v[12]=1;
    if (mode==="few") {v[0]=3;v[2]=2;v[1]=v[6]=1;v[12]=2;}
    const hit=mode==="weak hits"?3:mode==="dangerous"?54:30;
    const row={at:now-5000,level:18,v,enemy:mode==="estimate"?0:14};
    m.types={177:{level:14}};
    m.encounters={profiles:{"177/2":row},mode:2,baselines:{}};
    if (mode!=="unmatched") {
      row.sources={magic:[8,0,0,0,8*hit,0,80*hit,8]};
      const r={sources:row.sources};
      for (let j=0;j<8;j++) riskSample(r,{mode:"magic",outcome:"hit",damage:hit},100);
      learnRisk(row,r);
    }
    const actor={wcid:177,level:14,distance:18};
    if (mode==="elapsed") row.at=now-REVIEW_MS;
    if (mode==="stale") row.at=now-3600000;
    if (mode==="class change") actor.level=15;
    if (mode==="level") row.level=17;
    if (mode==="style") m.encounters.mode=4;
    if (mode==="variable") m.types[177].variable=true;
    if (mode==="new type") actor.wcid++;
    if (mode==="range") actor.distance=49;
    if (mode==="estimate") {actor.estimate=14;delete actor.level;}
    const state={health:mode==="injured" ? .85 : 1,stock:mode==="depleted"?0:20,group:1,
      vitae:["well","depleted"].includes(mode)?0:["restored","dangerous","injured"].includes(mode)?8:16};
    assert.equal(e.safe(actor,state),!["repeated","depleted","large quote","range","estimate","dangerous","injured"].includes(mode),mode);
  }
});
function moderateReturn() {
  const f=revisitableField(),{c,now,visit,memory:m}=f;
  c.lastPenalty=m.vitae=11;
  m.economy.last={ms:REVIEW_MS,closed:now-160000,rate:18000,deaths:0};
  m.recentDeaths=[now-REVIEW_MS*2];
  visit.at=now-2*REVIEW_MS-20000;
  f.prior.at=visit.at-visit.inside;
  Object.assign(visit,{paid:32,xp:72000,lowHp:79,risk:true,baseline:900});
  c.pack=()=>({kitUses:24});
  return f;
}

test("a residual penalty can price a robust personally returned expedition without opening general surveys",()=>{
  for (const mode of ["good","familiar","fast field","partial","no review","too old","death","skipped","short",
      "few","too weak","low","unsafe","repeated","other level","depleted","unreadable","high","recent","danger",
      "failed","denied","exit","cooling","untried","changed arrival","no time","moved","dry","no route"]) {
    const {c,pose,now,key,memory:m,visit,prior,record,track}=moderateReturn();
    const v=c.voyages,last=m.economy.last;
    if (mode==="fast field") last.rate=350000;
    if (mode==="partial") last.ms=10000;
    if (mode==="no review") delete m.economy.last;
    if (mode==="too old") last.closed-=REVIEW_MS;
    if (mode==="death") last.deaths=1;
    if (mode==="skipped") last.skipped=1;
    if (mode==="short") visit.inside=40000;
    if (mode==="few") visit.paid=8;
    if (mode==="low") visit.lowHp=70;
    if (mode==="too weak") visit.xp=3000;
    if (mode==="familiar") {visit.risk=false;visit.lowHp=90;}
    if (mode==="unsafe") visit.reason="recovery";
    if (mode==="repeated" || mode==="changed arrival") {
      v.repeatable(key,record);
      if (mode==="repeated") m.expeditions[key].streak=2;
      else prior.cell=0x77120103;
    }
    if (mode==="other level") visit.level=m.level+1;
    if (mode==="depleted") c.pack=()=>({kitUses:10});
    if (mode==="unreadable") delete m.vitae;
    if (mode==="high") c.lastPenalty=m.vitae=15;
    if (mode==="recent") m.recentDeaths=[now-1100000];
    if (mode==="danger") m.danger[prior.cell]=now+100000;
    if (mode==="failed") m.places[key]={failures:1,streak:1,outcome:"blocked"};
    if (mode==="denied") m.portalDenials={[key]:{at:now-600}};
    if (mode==="exit") delete c.bot.host.RecallToLifestone;
    if (mode==="cooling") m.cooldown.surveyPortal=now+3000;
    if (mode==="untried") delete m.portals[key];
    if (mode==="no time") track.splice(0);
    if (mode==="moved") prior.from={...record,x:record.x+48};
    if (mode==="dry") visit.xp=visit.paid=0;
    if (mode==="no route") m.cooldown.recall=now+6000;
    assert.equal(v.surveyReady(),false,mode);
    const lead=v.direction(pose,track,c.interactions.model.eligibleOpening);
    const yes=mode==="good" || mode==="familiar";
    assert.equal(lead?.key,yes?key:undefined,mode);
    if (yes) {
      const q=destination(m.expeditions[key],now,lead.walk);
      assert.equal(lead.value,Math.round(Math.min(q.lower,q.value)*.89));
      assert.ok(v.returning(pose,track));
      c.pack=()=>({kitUses:5});
      assert.ok(!v.returning(pose,track));
      assert.equal(v.direction(pose,track,c.interactions.model.eligibleOpening),undefined);
      assert.equal(v.repeatable(key,record),false);
    }
    c.detach();
  }
});
test("a residual return requires a live reappraisal and cannot spend the identity of a previous portal",()=>{
  for (const mode of ["ready","not visible","lookalike","missing","restricted","monster","under fire",
      "exhausted","failed","changed","worse","spent","warning","refusal","unreadable"]) {
    const {h,step,pose,c,memory:m,calls,record,key,now,visible,rows,combat}=moderateReturn();
    h.TryGetVitae=()=>.89;
    Object.assign(pose,{...record,x:record.x-18});
    if (mode!=="not visible") visible(18);
    if (mode==="lookalike") rows[81].wcid++;
    if (mode==="missing") h.TryGetObjectAppraisal=()=>null;
    if (mode==="restricted") h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:60}}});
    if (mode==="monster") rows[92]={flags:20,wcid:777,distance:26,level:7};
    if (mode==="under fire") combat.attacker=92;
    if (mode==="exhausted") c.stats.vitals[3].current=70;
    if (mode==="failed") m.places[key]={streak:1,outcome:"blocked",failures:1};
    step(now);
    const yes=["ready","changed","worse","spent","warning","refusal","unreadable"].includes(mode);
    assert.equal(c.goal?.kind==="portal",yes,mode);
    if (yes) {
      assert.equal(c.goal.guid,81);
      assert.equal(c.goal.repeatVisit,true);
      if (mode==="changed") rows[81].wcid++;
      if (mode==="worse") h.TryGetVitae=()=>.81;
      if (mode==="unreadable") h.TryGetVitae=()=>null;
      if (mode==="spent") c.pack=()=>({kitUses:11,free:12});
      if (mode==="warning") m.cooldown.surveyPortal=now+70000;
      if (mode==="refusal") m.portalDenials={[key]:{at:now+100}};
      step(now+5000);
      assert.equal(c.goal?.kind==="portal",mode==="ready",mode);
    }
    assert.equal(calls.length,0,mode);
    c.detach();
  }
});
test("skill return in live encounter accounting accepts just one measured solo contact and its own receipt",()=>{
  for (const mode of ["win","withdrawal","missed pay","other pay","multiple","switch","two","no contact",
      "late","estimate","bonus","level","unseen","replaced","style","other label","stale","twice"]) {
    const w={guid:15342101,wcid:281,flags:4,itemType:1,equipMask:0x100000};
    const hilt={weapon_skill:912,damage:19,damage_variance:.4};
    const f=scene({},[w]),{memory:m,c,h,combat,tick}=f,study=c.encounters;
    c.stats.skills={912:{training:2,base:76,current:89,ranks:57,nextCost:196}};
    h.TryGetObjectAppraisal=guid=>mode==="unseen"?null:{guid,identifySuccess:true,weaponProfile:hilt};
    combat.mode=mode==="style"?8:2;
    tick(16000);
    const actor={guid:7,wcid:575,level:14,at:c.now,distance:4};
    if (mode==="estimate") {actor.estimate=14;delete actor.level;}
    study.begin();study.see(actor,"actor");study.track(actor,mode==="two"?2:1);
    if (mode==="stale") c.now+=1400;
    if (mode!=="no contact") study.event({kind:K.COMBAT_EVENT,text:JSON.stringify({
      type:"damageDealt",defenderName:mode==="other label"?"Other":"Actor",damage:17})});
    if (mode==="switch") {combat.mode=4;study.track(actor);}
    if (mode==="level") {actor.level=15;study.track(actor);}
    if (mode==="bonus") c.stats.skills[912].current++;
    if (mode==="replaced") w.equipMask=0;
    c.now+=3400;
    if (mode==="withdrawal") study.finish("retreats");
    else study.kill(actor.guid,mode==="multiple"?2:1);
    if (mode==="late") c.now+=2700;
    const pay={wcid:mode==="other pay"?576:575,pose:h.snap.pose,gain:500,creatureLevel:14};
    if (mode!=="missed pay") c.award(pay);
    if (mode==="twice") c.award(pay);
    const yes=["win","withdrawal","twice"].includes(mode);
    const r=m.training?.productivity?.["weapon/912"];
    assert.equal(!!r,yes,mode);
    if (yes) {
      assert.equal(r.live.n,1);
      const [t]=Object.values(r.live.tasks);
      assert.equal(t.ms,3400);
      assert.equal(t.xp,mode==="withdrawal"?0:500);
      assert.ok(!JSON.stringify(r).includes(String(w.guid)));
    }
    c.detach();
  }
});
test("skill return report shows matched work and cost without exposing equipment or task signatures",async()=>{
  const {readOutcomes}=await import("../rynth/cybernetic/player_outcomes.mjs");
  const {c,block,buy,memory:m,implement}=measuredStudent();
  block();
  buy();
  block(8,{ms:5000});
  m.elapsed=c.now+3000;
  const root=mkdtempSync(join(tmpdir(),"player-tasks-")), file=join(root,"state.sqlite");
  const db=new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE campaign(memory TEXT,config TEXT); CREATE TABLE events(seq INTEGER PRIMARY KEY,type TEXT,data TEXT)");
    db.prepare("INSERT INTO campaign VALUES(?,?)").run(JSON.stringify(m),JSON.stringify({variant:"player"}));
    db.prepare("INSERT INTO events VALUES(1,'capabilities',?)").run(JSON.stringify({
      skills:[[740,2,41,46,11]],at:c.now,credits:2,level:c.stats.level}));
    const report=readOutcomes(file,"skills");
    assert.equal(report.available,true);
    assert.equal(report.taskReturns.length,1);
    const [r]=report.taskReturns;
    assert.equal(r.kind,"weapon");
    assert.equal(r.id,740);
    assert.equal(r.prior,8);
    assert.equal(r.observations,8);
    assert.equal(r.ageSeconds,3);
    assert.deepEqual(r.comparison,{ageSeconds:3,matched:8,groups:1,spent:100,points:1,unit:"ms",saved:20000,exposure:40000});
    assert.ok(!JSON.stringify(report).includes(String(implement.guid)));
    assert.ok(!JSON.stringify(report).includes("188/15/"));
    assert.deepEqual(JSON.parse(db.prepare("SELECT memory FROM campaign").get().memory),JSON.parse(JSON.stringify(m)));
  } finally {db.close();rmSync(root,{recursive:true,force:true});}
});
test("historical contact adjustments cannot affect an outdoor heading",()=>{
  for (const direction of [1,-1]) {
    const {first,other,choose}=progressPair();
    first.forecast.adjustment=direction*1000;
    other.forecast.adjustment=-direction*1000;
    assert.equal(choose(),other);
    other.score=15;
    assert.equal(choose(),first);
  }
});
test("stamina preparation charges only the exact quiet wait before a trip",()=>{
  const f=familiarField(), s=f.c.stats.vitals[3], ledger=f.memory.economy.ledger;
  s.current=60;
  f.step(337000);
  const prior={...ledger};
  for (let i=1;i<=15;i++) {
    s.current++;
    f.step(337000+i*500);
  }
  assert.equal(ledger.recovery-prior.recovery,7500);
  assert.equal(ledger.ms-prior.ms,7500);
  assert.equal(ledger.travel,prior.travel);
  assert.equal(f.memory.discovery.outing.outbound>0,true);
  f.step(345000);
  assert.equal(ledger.recovery-prior.recovery,7500);
  assert.equal(ledger.travel-prior.travel,500);
  f.c.detach();
});

test("a practice wait belongs to the elapsed interval without displacing a combat, loss, loot or supply clock",()=>{
  const m=freshMemory(65),c={memory:m,now:0,emit(){}};
  const r=economy(c);
  const tick=(ms,flags={})=>{
    c.now=m.elapsed+=ms;
    r.tick({wall:180000+m.elapsed,health:1,stamina:.65,continuous:true,...flags});
  };
  tick(0);
  tick(5000);
  tick(12000,{waited:true});
  tick(12000,{waited:true});
  tick(2500,{combat:true});
  tick(4000,{waited:true,loot:true});
  tick(1000,{waited:true,supply:true});
  tick(1800,{waited:true,dead:true});
  tick(13000,{waited:true});
  tick(900,{continuous:false,waited:true});
  const a=m.economy.ledger;
  assert.equal(a.ms,52200);
  assert.equal(a.travel,8400);
  assert.equal(a.recovery,24000);
  assert.equal(a.combat,4000);
  assert.equal(a.loot,1000);
  assert.equal(a.resupply,1800);
  assert.equal(a.death,13000);
  assert.equal(a.ms,a.recovery+a.combat+a.loot+a.resupply+a.death+a.travel);
});
import { searchCost } from "../rynth/cybernetic/player_expeditions.js";

test("a stopped approach charges the right return once and never upgrades its destination",()=>{
  const {key,prior,now}=revisitableField(), a=rememberVisit({},key,prior,now);
  const walk=120000;
  const b={visit:a.at,cell:a.cell,start:now-300000,earned:0,walk,repeat:true};
  const before=destination(a,now,walk);
  const raw=structuredClone(a);
  for (const overrides of [{cell:b.cell+1},{visit:b.visit+4},{walk:0},{repeat:false},{start:now+1000},
      {start:now-9000},{start:now-3*REVIEW_MS},{start:b.visit-600},{earned:-1},{earned:Infinity}]) {
    assert.equal(searchCost(a,prior,{...b,...overrides},now),undefined);
    assert.deepEqual(a,raw);
  }
  assert.equal(searchCost(a,{...prior,cell:a.cell+17},b,now),undefined);
  assert.deepEqual(searchCost(a,prior,b,now),{ms:300000,xp:0});
  assert.equal(searchCost(a,prior,b,now),undefined);
  const empty=destination(a,now,walk);
  assert.equal(empty.estimate,hourly(prior.visit.xp,prior.visit.duration+walk+300000));
  assert.equal(empty.searchMs,300000);
  assert.equal(empty.searchCredit,0);
  assert.ok(empty.value<before.value);
  const later=destination(structuredClone(a),now+REVIEW_MS*3,walk);
  assert.equal(later.searchMs,150000);
  assert.ok(later.value>empty.value);
  assert.equal(destination(a,now+REVIEW_MS*12,walk).estimate,before.estimate);
  const partial=structuredClone(raw), rich=structuredClone(raw);
  searchCost(partial,prior,{...b,earned:500},now);
  const part=destination(partial,now,walk);
  assert.equal(part.searchCredit,500);
  assert.ok(part.estimate>empty.estimate && part.estimate<before.estimate);
  searchCost(rich,prior,{...b,earned:1000000},now);
  assert.ok(Math.abs(destination(rich,now,walk).estimate-before.estimate)<.00001);
  for (let n=0;n<100;n++) {
    const start=now+n*16000+1;
    searchCost(a,prior,{...b,start},start+15000);
  }
  assert.ok(a.stopped.n<=8.000001);
  assert.deepEqual(a.history,raw.history);
  assert.equal(a.returns,raw.returns);
  assert.equal(a.deaths,0);
});

test("only an abandoned search for a previously paid interior records the cost of not arriving",()=>{
  for (const mode of ["danger","stalled","lost","arrival","other","login","short","untried","changed","paid"]) {
    const f=mode==="untried"?searchField():revisitableField();
    const {c,pose,now,key,memory:m,prior,record,track,events}=f,v=c.voyages;
    c.now=now;
    const route=v.direction(pose,track || [],c.interactions.model.eligibleOpening);
    assert.equal(route?.key,key,mode);
    const e=m.expeditions[key];
    const history=structuredClone(e?.history);
    if (mode==="paid") {
      c.now+=18000;
      v.paid({wcid:21,gain:300,pose});
    }
    c.now=now+(mode==="short"?14000:96000);
    if (mode==="arrival" || mode==="other") {
      c.goal={...record,kind:"portal",guid:72,wcid:371,key:mode==="other"?"elsewhere":key,
        start:now+91000,contactAt:c.now-500};
      c.arrived(prior.cell);
    } else if (mode==="stalled" || mode==="lost") {
      if (mode==="lost") m.portalDenials={[key]:{at:c.now}};
      v.direction(pose,track,c.interactions.model.eligibleOpening);
    } else if (mode!=="login") {
      if (mode==="changed") prior.cell++;
      v.caution();
    }
    const recorded=["danger","stalled","lost","paid"].includes(mode);
    assert.equal(!!e?.stopped,recorded,mode);
    const end=events.find(k=>k.type==="entrance-search-end");
    assert.equal(!!end?.approach,recorded,mode);
    if (recorded) {
      assert.deepEqual(end.approach,{ms:96000,xp:mode==="paid"?300:0});
      assert.equal(e.stopped.n,1);
      v.caution();
      assert.equal(e.stopped.n,1);
    }
    assert.deepEqual(e?.history,history,mode);
    c.detach();
  }
});

test("a late emergency return needs the exact same binding and never consumes an intervening heal",()=>{
  for (const mode of ["same","near","changed","stale","death","elsewhere","different","refused","rewound"]) {
    const {c,requests,hp,memory:m,events,step}=blockedRetreats("ready");
    const sent=m.pending.sent, home=m.sanctuary.objCellId;
    step(c.now+1500);
    c.encounters.event({kind:K.COMBAT_EVENT,text:JSON.stringify({type:"damageTaken",attackerName:"1",damage:30})});
    hp.current=59;
    if (mode==="refused") m.pending.refused=true;
    step(c.now+1000);
    const heal=m.pending;
    assert.equal(heal?.kind,"heal",mode);
    if (mode==="death") c.died();
    if (mode==="changed") m.sanctuary.at=c.now;
    if (mode==="different") m.sanctuary.objCellId=home+1;
    if (mode==="elsewhere") c.arrived(home+4096);
    if (mode==="near") c.arrived(home+1);
    c.now=sent+(mode==="stale"?30001:mode==="rewound"?1500:16500);
    c.arrived(home);
    c.arrived(home);
    const landings=events.filter(e=>e.type==="recall-arrival");
    assert.equal(landings.length,mode==="same"?1:0,mode);
    if (mode==="same") {
      assert.equal(landings[0].duration,16500);
      assert.equal(m.pending,heal);
      assert.equal(m.pending.sent,sent+2500);
    }
    assert.equal(requests.length,1);
    assert.equal(events.filter(e=>e.kind==="recall" && e.type==="unconfirmed").length,1,mode);
    assert.ok(!events.some(e=>e.kind==="recall" && e.type==="confirmed"),mode);
    c.detach();
  }
});

test("the bounded place cache keeps active merchant outcomes through heavy exploration without restoring old offers",()=>{
  for (const mode of ["single","many","unverified","failed","stale","future","expired offer","missing","too many"]) {
    const {m,v,pose,key,state,now}=stockJourney();
    const {c,tick}=scene({},[],m);
    const end=now+32000;
    v.offers=[{wcid:778,at:mode==="expired offer"?end-21600000:now-700000,role:"kit",
      targetedKit:true,multiplier:1,charges:9,quality:64,cost:24,currency:0}];
    const last=m.places[key];
    last.at=30000;
    if (mode==="unverified") last.success=0;
    if (mode==="failed") Object.assign(last,{outcome:"blocked",streak:1});
    if (mode==="stale") v.at=end-21600000;
    if (mode==="future") v.at=end+1;
    if (mode==="missing") delete m.places[key];
    if (mode==="too many") for (let i=0;i<128;i++)
      m.vendors["shop:"+i+":market"]={at:now-i};
    const n=mode==="single"?1024:1340;
    for (let i=0;i<n;i++) m.places["scout:"+i]={at:now-n+i,outcome:"success",success:1};
    m.elapsed=end;
    tick(end);
    const retained=["single","many","unverified","failed","expired offer"].includes(mode);
    assert.equal(Object.keys(m.places).length,1024,mode);
    assert.ok(Object.keys(m.vendors).length<=128);
    assert.equal(m.places[key],retained?last:undefined,mode);
    assert.ok(m.places["scout:"+(n-1)]);
    assert.equal(!!supplierQuote(m,v,key,pose,{...state,now:end}),["single","many"].includes(mode),mode);
    c.detach();
  }
});

test("a spare appraisal can favor an actionable estimate without permitting a remote pull",()=>{
  for (const mode of ["recovery","healthy","neither","other type","late","refused","under attack","same type","no peer"]) {
    const rows={1:{type:175,distance:32},2:{type:mode==="same type"?175:214,distance:55}};
    const {c,tick,ids,combat,events}=assessmentFixture(rows), m=c.memory;
    m.types[175]={level:mode==="no peer"?18:25,at:0};
    m.types[214]={level:mode==="neither"?24:19,at:0};
    c.bot.host.TryGetVitae=()=>mode==="healthy"?1:.85;
    if (mode==="under attack") combat.attacker=9;
    if (mode==="refused") c.bot.host.RequestId=g=>{ids.push(g);return false;};
    tick(100);
    const swap=["recovery","other type","late","refused"].includes(mode);
    assert.deepEqual(ids,mode==="under attack"?[]:[swap?2:1],mode);
    assert.equal(c.measured(2),undefined);
    assert.equal(combat.allowTarget(2,55),false);
    if (mode==="other type") rows[2].type=431;
    delete rows[1];
    rows[2].level=19;
    tick(mode==="late"?15100:300);
    tick(31000);
    const choices=events.filter(e=>e.type==="survey" && e.assessmentOrder).map(e=>e.assessmentOrder);
    const count=k=>choices.reduce((n,e)=>n+e[k],0);
    assert.equal(count("usableFirst"),Number(swap && mode!=="refused"),mode);
    assert.equal(count("rateFirst"),0);
    assert.equal(count("revisedAnswers"),Number(mode==="recovery"),mode);
    c.detach();
  }
});

test("a distant price comparison needs two trustworthy histories and a measured walking speed",()=>{
  function history(xp,enemy=24) {
    const v=Array(33).fill(0);
    v[0]=v[1]=v[6]=10;
    v[5]=v[8]=90000;
    v[7]=xp;
    return {level:26,enemy,v,at:11000};
  }
  for (const mode of ["priced","sparse","stationary","wrong level","wrong style","stale","same rate","unresolved"]) {
    const rows={}, {c,tick,ids,events}=assessmentFixture(rows), m=c.memory;
    const p=c.bot.host.snap.pose;
    for (let at=0;at<=30000;at+=3000) {
      if (mode!=="stationary") p.x+=9;
      m.elapsed=at;
      tick(at);
    }
    rows[1]={type:253,distance:32};rows[2]={type:531,distance:mode==="same rate"?32:55};
    m.types[253]={level:24,at:100};m.types[531]={level:24,at:100};
    m.encounters.mode=2;
    m.encounters.baselines[2]=history(15000);
    m.encounters.profiles["253/2"]=history(1500);
    const prior=history(mode==="same rate"?1500:56000,mode==="wrong level"?23:24);
    if(mode==="stale") prior.at=35000;
    if(mode!=="sparse") m.encounters.profiles[mode==="wrong style"?"531/3":"531/2"]=prior;
    m.economy.recent={reward:3000,time:120000};
    m.elapsed=31000;
    tick(31000);
    const priced=["priced","unresolved"].includes(mode);
    assert.deepEqual(ids,[priced?2:1],mode);
    if (mode!=="unresolved") rows[2].level=24;
    delete rows[1];
    m.elapsed=31300;
    tick(31300);
    delete rows[2];
    tick(63000);
    const choices=events.filter(e=>e.type==="survey" && e.assessmentOrder).map(e=>e.assessmentOrder);
    assert.equal(choices.reduce((n,e)=>n+e.rateFirst,0),Number(priced),mode);
    assert.equal(choices.reduce((n,e)=>n+e.revisedAnswers,0),Number(mode==="priced"),mode);
    c.detach();
  }
});

test("a difficult approach owns only its continuous withdrawal and cannot poison a paid interior",()=>{
  for (const mode of ["free","arrival","death","new lock","new visit","moved entrance","changed landing",
      "lost survey","gap","rewound","payment","limit","timeout"]) {
    const {c,pose,now,key,memory:m,prior,track,events}=revisitableField(), v=c.voyages;
    c.now=now;
    assert.equal(v.direction(pose,track,c.interactions.model.eligibleOpening)?.key,key);
    const e=m.expeditions[key], before=structuredClone(e);
    c.now+=96000;
    if (mode==="timeout") v.direction(pose,track,c.interactions.model.eligibleOpening);
    else v.caution();
    const first=destination(e,c.now,48000);
    assert.equal(first.searchMs,96000);
    const stopped=e.stopped, start=c.now;
    for (let i=1;i<=20;i++) {
      c.now=start+i*500;
      if (i%5===0) v.caution();
      v.observe(pose,.7,.45,false,true);
      v.observe(pose,.7,.45,false,true);
    }
    assert.equal(stopped.ms,mode==="timeout"?96000:106000);
    const price=destination(e,c.now,48000);
    if (mode!=="timeout") assert.ok(price.estimate<first.estimate);
    let reason="interrupted", seconds=10;
    if (mode==="free" || mode==="new lock") {
      v.observe(pose,1,1,mode==="free",false);reason="released";
    }
    if (mode==="arrival") {c.arrived(pose.objCellId);reason="transfer";}
    if (mode==="death") {v.caution(true);reason="death";}
    if (mode==="payment") {v.paid({gain:820,wcid:44,pose});reason="combat";}
    if (mode==="new visit") prior.visit.at++;
    if (mode==="moved entrance") prior.wcid++;
    if (mode==="changed landing") prior.cell++;
    if (mode==="lost survey") pose.cellResolved=false;
    if (mode==="rewound") c.now=start;
    if (mode==="gap") c.now+=2001;
    if (mode==="limit") {
      for (let n=0;n<660;n++) {c.now+=1000;v.observe(pose,.8,.8,false,true);}
      reason="limit";seconds=REVIEW_MS/2000;
    }
    c.now+=500;
    v.observe(pose,.7,.5,false,true);
    v.observe(pose,.7,.5,false,true);
    const ends=events.filter(e=>e.type==="entrance-withdrawal");
    if (mode==="timeout") {
      assert.equal(ends.length,0);
      assert.equal(stopped.ms,96000);
    } else {
      assert.equal(ends.length,1,mode);
      assert.equal(ends[0].reason,reason,mode);
      assert.equal(ends[0].ms,seconds*1000,mode);
      assert.equal(stopped.ms,96000+seconds*1000);
    }
    assert.equal(stopped.n,1);
    assert.equal(stopped.xp,0);
    assert.deepEqual(e.history,before.history);
    assert.equal(e.withdrawals,before.withdrawals);
    assert.equal(e.deaths,before.deaths);
    c.detach();
  }
});

test("only current close defence against the same pursuer can extend the measured approach cost",()=>{
  for(const mode of ["defence","new actor","different type","stale","far","peace","inside","busy","hunt","unobserved","absent"]) {
    const {c,pose,now,key,memory:m,track,events}=revisitableField(),v=c.voyages;
    c.now=now;
    assert.equal(v.direction(pose,track,c.interactions.model.eligibleOpening)?.key,key);
    const foe={...pose,kind:"creature",guid:12,wcid:654,distance:3};
    c.now+=71000;
    v.caution(false,mode==="unobserved"?undefined:foe);
    c.now+=500;
    v.observe(pose,.8,.6,false,true);
    c.now+=500;
    const current={...foe,at:c.now};
    if(mode==="new actor") current.guid++;
    if(mode==="different type") current.wcid++;
    if(mode==="far") current.distance=5;
    if(mode==="stale") current.at--;
    if(mode==="inside") current.objCellId=0x22230100;
    if(mode==="busy") m.pending={kind:"buy"};
    if(mode==="hunt") c.goal={kind:"hunt",guid:foe.guid};
    v.observe(pose,.85,.6,mode==="peace",false,mode==="absent"?undefined:current);
    m.pending=c.goal=undefined;
    c.now+=500;
    v.observe(pose,.7,.6,false,true);
    c.now+=500;
    v.observe(pose,1,1,true);
    const withdrawal=events.filter(e=>e.type==="entrance-withdrawal");
    assert.equal(withdrawal.length,1);
    assert.equal(withdrawal[0].ms,mode==="defence"?1500:500,mode);
    assert.equal(m.expeditions[key].stopped.ms,71000+withdrawal[0].ms);
    assert.deepEqual(Object.keys(m.expeditions[key].stopped).sort(),["at","ms","n","xp"]);
    c.detach();
  }
});

function passingInspection(mode) {
  const a={name:"Passing",flags:20,wcid:391,distance:56};
  const rows={1:a}, f=scene(rows), {c,h,ids,combat,memory:m,tick}=f;
  if (mode==="estimate" || mode==="recovery") m.types[a.wcid]={level:23,at:0};
  if (mode==="recovery") h.TryGetVitae=()=>.8;
  if (mode==="unsent") h.RequestId=g=>{ids.push(g);return false;};
  if (mode==="combat") combat.attacker=1;
  tick(0);
  assert.deepEqual(ids,[1],mode);
  combat.attacker=undefined;
  h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:false});
  function reply(at,ok=false,level,guid=1) {
    c.now=at;
    h.TryGetObjectAppraisal=g=>({guid:g,identifySuccess:ok,properties:{ints:{Level:level}}});
    c.encounters.event({kind:K.OBJECT_APPRAISED,u32:guid});
  }
  if (mode!=="cached") reply(250,mode==="success" || mode==="no level",mode==="success"?21:undefined);
  for(let ms=500;ms<=5000;ms+=500) {
    if(mode==="missed survey" && ms>=1000 && ms<=2500) continue;
    if(mode==="lost" && ms===3000) delete rows[1];
    if(mode==="lost" && ms===3500) rows[1]=a;
    if(mode==="transfer" && ms===3000) c.arrived(h.snap.pose.objCellId);
    if(mode==="different handle" && ms===3000) {delete rows[1];rows[2]=a;}
    if(mode==="exchanged" && ms===3000) {a.wcid=422;a.level=15;}
    if(mode==="exchanged" && ms===3500) {a.wcid=391;delete a.level;}
    if(mode==="changed" && ms===3000) a.level=19;
    if(mode==="risk" && ms===3000) m.cooldown["risk:"+a.wcid]=17000;
    if(mode==="close" && ms===3000) a.distance=22;
    if(mode==="gone" && ms===3000) a.distance=84;
    if(mode==="work") c.goal={kind:"talk",guid:231,start:0,key:"task"};
    if(mode==="busy") h.GetBusyState=()=>true;
    tick(ms);
  }
  tick(5249);
  if (mode==="pressure") combat.attacker=1;
  if (mode==="new actor") rows[2]={name:"New",flags:20,wcid:462,distance:32};
  if (mode==="rejected") h.RequestId=g=>{ids.push(g);return false;};
  tick(5250);
  return {...f,reply,a,rows};
}

test("a limited appraisal allows one passing follow-up only for the continuously visible original creature",()=>{
  for (const mode of ["limited","estimate","recovery","unsent","cached","success","no level","combat","lost",
      "missed survey","transfer","different handle","exchanged","changed","risk","close","gone","work",
      "pressure","new actor","busy","rejected"]) {
    const {c,tick,ids,a,reply,memory:m}=passingInspection(mode);
    const sent=["limited","estimate"].includes(mode);
    assert.deepEqual(ids,sent || mode==="rejected"?[1,1]:mode==="new actor"?[1,2]:[1],mode);
    assert.equal(!!m.encounters.rechecks,sent,mode);
    if (sent) {
      assert.equal(c.measured(1),undefined);
      assert.equal(c.bot.combat.allowTarget(1,56),false);
      assert.equal(m.encounters.rechecks.sent,1);
      reply(5350);
      reply(5450);
      for(let ms=5500;ms<15000;ms+=500) tick(ms);
      assert.deepEqual(ids,[1,1]);
      assert.equal(m.encounters.rechecks.limited,1);
      assert.equal(c.measured(1),undefined);
      assert.equal(m.encounters.rechecks.readings,0);
      assert.ok(!Object.values(m.encounters.rechecks).includes(a.wcid));
    }
    c.detach();
  }
});

test("a passing follow-up learns from a fresh reply and backs off after persistently limited checks",()=>{
  for(const mode of ["direct","missing","no level","different","transfer","poor","normal","recent","restore"]) {
    const {c,memory:m,h,ids,events,reply,tick,a,rows}=passingInspection("estimate");
    const q=m.encounters.rechecks;
    const success=mode==="direct";
    if(mode==="different") a.wcid++;
    if(mode==="transfer") c.encounters.reset();
    if(mode!=="missing") reply(5500,success || mode==="no level",success?19:undefined);
    if(success) {
      a.level=19;tick(5700);
      assert.equal(c.measured(1),19);
      assert.equal(c.bot.combat.allowTarget(1,56),false);
      assert.equal(q.identified,1);
      assert.equal(q.readings,1);
      delete rows[1];
      tick(38000);
      assert.equal(events.reduce((sum,e)=>sum+(e.distant?.answers||0),0),0);
    }
    if(mode==="missing") {delete rows[1];tick(13000);assert.equal(q.unanswered,1);}
    if(mode==="transfer" || mode==="different") assert.equal(q.interrupted,1);
    if(mode==="no level") assert.equal(q.noLevel,1);
    if(["poor","normal","recent","restore"].includes(mode)) {
      const study=c.encounters;
      delete rows[1];
      function pass(at,actor,limited=true) {
        const row={guid:actor,wcid:1400+actor,distance:46,at,kind:"creature"};
        rows[actor]={flags:20,wcid:row.wcid,distance:46};
        c.now=at;study.begin();study.see(row);
        study.checking(row,false);
        reply(at+80,false,undefined,actor);
        for (let t=at+500;t<=at+5500;t+=500) {
          c.now=row.at=t;
          study.begin();study.see(row);
        }
        const ok=study.secondLook(row,at);
        if (ok) {
          study.checking(row,false,true);
          reply(c.now+80,!limited,limited?undefined:18,actor);
        }
        delete rows[actor];
        return ok;
      }
      const first=6100;
      assert.equal(pass(first,2),false);
      if(mode!=="recent") {
        const denied=mode!=="normal";
        for(let i=0;i<9;i++) assert.equal(pass(22000+25000*i,3+i,denied),true,mode);
        assert.equal(q.samples,10);
        assert.equal(pass(247000,23),!denied,mode);
        if(mode==="restore") {
          assert.equal(pass(361000,29,false),true);
          assert.equal(pass(386000,30),true);
        }
      }
    }
    if(["different","transfer","missing"].includes(mode)) assert.equal(q.samples,0);
    assert.deepEqual(ids,[1,1]);
    assert.ok(Object.values(q).every(Number.isFinite));
    c.detach();
  }
});

test("the observer reports follow-ups separately without inflating totals or exposing handles",async()=>{
  const {outcomeReport}=await import("../rynth/cybernetic/player_outcomes.mjs");
  const {c,reply,memory:m}=passingInspection("limited");
  reply(5700,true,22);
  const before=structuredClone(m.encounters);
  const a=outcomeReport(m.encounters,m.level,c.now);
  assert.equal(a.assessments.far.replies,2);
  assert.equal(a.assessments.far.levelPerReply,.5);
  assert.deepEqual(a.rechecks,{sent:1,identified:1,limited:0,noLevel:0,unanswered:0,interrupted:0,
    levelPerReply:1,intervalSeconds:15});
  assert.deepEqual(m.encounters,before);
  const q=before.rechecks;
  Object.assign(q,{sent:10,limited:10,identified:0,samples:10,readings:0});
  assert.equal(outcomeReport(before,m.level,c.now).rechecks.intervalSeconds,120);
  delete before.rechecks;
  assert.equal(outcomeReport(before,m.level,c.now).rechecks,undefined);
  c.detach();
});

test("short crossings carry directional evidence only as a supported neighbourhood",()=>{
  const block=0x7777, now=24000000, reference=18000, level=23;
  const around=[block-1,block+256,block-255,block+1,block-256];
  const row=(ms=23000,xp=0,paid=0)=>({at:now-1,ms,xp,paid,retreats:0,deaths:0,level});
  const tilt=rows=>neighbourhood({blocks:Object.fromEntries(rows.map((v,i)=>[around[i],v]))},
    block,now,reference,level);
  for (const change of [{ms:4000},{ms:13000},{level:level-1},{at:now+1},{at:now-21600000},
      {at:NaN},{xp:-8},{paid:-2},{paid:.5},{xp:10},{paid:1},{xp:NaN}])
    assert.equal(tilt([row(),row(),{...row(),...change}]),0,JSON.stringify(change));
  assert.equal(tilt([row(59000),row(59000)]),0);
  const dry=[row(),row(),row()];
  const copy=structuredClone(dry), poor=tilt(dry);
  assert.ok(poor<0 && poor>=-1);
  assert.deepEqual(dry,copy);
  assert.ok(tilt(dry.map(v=>({...v,at:now-21200000})))>poor);
  assert.ok(tilt(dry.map(v=>({...v,ms:50000})))<poor);
  const empty=row(200000);
  assert.ok(tilt([empty,...dry])<=tilt([empty]));
  assert.equal(tilt([row(23000,500000,1),row(),row()]),0);
  assert.equal(tilt([row(23000,500000,6),row(),row()]),0);
  const paid=[row(23000,2200,2),row(31000,2700,3),row(13000,1800,1)];
  assert.ok(tilt(paid)>0 && tilt(paid)<=1);
  const weak=paid.map(v=>({...v,xp:2}));
  assert.ok(tilt(weak)<0);
  for (const change of [{retreats:1},{deaths:1}]) {
    const warning={...row(),...change};
    assert.ok(tilt([warning])<0);
    assert.equal(tilt([warning,...paid]),tilt([warning]));
  }
  assert.equal(neighbourhood({blocks:{[block]:row(),[block+1]:row(),[block-1]:row()}},
    block,now,reference,level),0);
  assert.equal(neighbourhood({blocks:{1:row(),256:row(),255:row(),65535:row()}},0,now,reference,level),0);
});

test("only distinct occupied blocks with recent higher stops can turn an idle search",()=>{
  const {m,tick,db,pose,place,state,plan,now}=decisionGround();
  const s={...state,vitae:11};
  m.vitae=11;
  db.lastPaid=m.economy.productive=now-500000;
  db.plan={start:now,mode:"explore",reference:12000,bonus:8000,estimate:15000,risk:2000};
  const actor={...pose,kind:"creature",guid:27,wcid:12,level:29};
  const stop=(id,p=actor)=>{
    const here=place(id);
    tick(500,here);
    plan.obstruct(here,p);
  };
  stop(4006,{...actor,level:undefined});
  stop(4006,{...actor,level:18});
  stop(4006,{...actor,level:12,costly:"hit"});
  for (let i=0;i<8;i++) stop(4006);
  assert.equal(plan.intent(s).overmatched,undefined);
  assert.equal(db.blocks[4002],undefined);
  m.types={12:{level:29,variable:true}};
  stop(4007,{...actor,level:undefined,estimate:29});
  assert.equal(db.blocks[4007].overAt,undefined);
  m.types[12].variable=false;
  stop(4007,{...actor,level:undefined,estimate:29});
  stop(4008,{...actor,cellResolved:false});
  plan.obstruct(pose,actor);
  assert.equal(plan.intent(s).overmatched,undefined);
  stop(4008);
  assert.equal(plan.intent(s).overmatched,true);
  assert.deepEqual(db.window.obstacles,{unknown:2,risk:1,recovery:1,higher:10});
  for (const change of [{stock:5},{health:.94},{stamina:.79},{vitae:0},{vitae:15}]) {
    assert.ok(!plan.intent({...s,...change})?.overmatched);
    assert.equal(plan.intent(s).overmatched,true);
  }
  const first=db.blocks[4006].overAt;
  for (const change of [{level:3},{overAt:Infinity},{overAt:m.elapsed-REVIEW_MS},{overAt:db.lastPaid}]) {
    Object.assign(db.blocks[4006],change);
    assert.ok(!plan.intent(s)?.overmatched);
    Object.assign(db.blocks[4006],{overAt:first,level:m.level});
  }
  m.recentDeaths=[m.elapsed-300000];
  assert.ok(!plan.intent(s)?.overmatched);
  m.recentDeaths=[];
  assert.equal(plan.intent(s).overmatched,true);
  plan.paid({pose:place(4008),gain:480,wcid:21},12);
  tick(500,place(4008));
  assert.ok(!plan.intent(s)?.overmatched);
  m.economy.slot++;
  tick(500,place(4008));
  assert.deepEqual(db.last.obstacles,{unknown:2,risk:1,recovery:1,higher:10});
  assert.equal(db.window.obstacles,undefined);
  plan.transfer();
  plan.obstruct(place(4008),actor);
  assert.equal(db.window.obstacles,undefined);
});

test("a blocked walk reports the nearest real obstruction just once",()=>{
  const {pose,north,now}=openMargins(), a=interruptedApproaches(), seen=[];
  const p={...pose,kind:"creature",guid:12,wcid:6};
  const hard=[{...p,y:152},{...p,guid:33,y:101},{...p,guid:44,y:94},
    {...p,kind:"vendor",guid:4,y:98},{...p,guid:0,y:97}];
  for(let i=0;i<3;i++) assert.equal(a.mark(now,pose,north,hard,r=>seen.push(r.guid)),2);
  assert.deepEqual(seen,[33]);
  a.mark(now+1,pose,north,[],r=>seen.push(r.guid));
  assert.deepEqual(seen,[33]);
});


test("distant payments can suggest a fresh side only while overmatched and ready",()=>{
  for (const mode of ["go","same","mixed","scattered","weak","wrong","close","unsupported","high","recent",
      "injury","unsettled","alias","missing","unknown","old","future","few","level","dead","threat","warn",
      "blocked","locked","not free","returning","supplier","unready","clock","faded","replaced","early"]) {
    const {m,pose,north,south,now:begin}=openMargins();
    const now=mode==="faded"?21500000:begin;
    m.vitae=mode==="injury"?15:11;
    m.encounters.levelPace.start.at=mode==="early"?now-50000:0;
    if (mode==="old") m.encounters.levelPace.start.at=now-100000;
    if (mode==="few") m.encounters.paid=63;
    if (mode==="level") m.encounters.levelPace.start.level++;
    if (mode==="dead") m.recentDeaths=[now-630000];
    if (mode==="recent") m.recentDeaths=[now-1000];
    if (mode==="unsettled") m.lossAt=now-1000;
    const loc=(offset,x)=>({...pose,objCellId:pose.objCellId+offset*65536,x});
    for (let i=0;i<3;i++) {
      const last=i===2;
      const offset=mode==="same"?8:mode==="close"?i+2:
        mode==="scattered" && last?-9:8+i;
      const site={...loc(offset,60+36*i),level:20,kills:1,xp:700,at:now-650000};
      if (mode==="early") site.at=now-60000;
      if (mode==="faded" && !last) site.at=0;
      if (mode==="replaced" && last) {
        const later={...site,x:44,at:now-4000,xp:100};
        m.sites[tile(later)]=later;
      }
      if (last) {
        if (mode==="high") site.level=27;
        if (mode==="wrong") site.level=NaN;
        if (mode==="weak") site.xp=399;
        if (mode==="mixed") Object.assign(site,{xp:5000,kills:3,lastGain:100});
        if (mode==="missing") site.kills=3;
        if (mode==="unknown") delete site.level;
        if (mode==="future") site.at=now+1;
        if (mode==="clock") site.at=NaN;
        if (mode==="warn") m.danger[tile(site)]=now+10000;
      }
      if (mode!=="unsupported" || !last) occupyLandblock(m,site,now-600000);
      m.sites[tile(site)+(mode==="alias" && last?" ": "")]=site;
    }
    const map=structuredClone(m.discovery.blocks), [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
    const intent={mode:mode==="not free"?"hunt":"explore",overmatched:true,reference:5000,expansion:.5,
      returning:mode==="returning"};
    const threats=mode==="threat"?[{...pose,y:156}]:[];
    const first=mode==="locked"?{...south,objective:true}:south;
    if (mode==="blocked") north.hazard=true;
    const lead=mode==="supplier"?{x,y:y-300,supplier:true}:undefined;
    const choose=()=>frontierChoice(first,[south,north],m,pose,now,()=>true,lead,
      mode==="unready"?undefined:p=>p.level,threats,{intent});
    const pick=choose();
    assert.deepEqual(m.discovery.blocks,map);
    if (mode==="go") {
      assert.equal(pick,north,mode);
      assert.ok(pick.frontier.pressureShift>0 && pick.frontier.pressureShift<=88);
      assert.equal(pick.frontier.block,(pose.objCellId>>>16)+1);
      delete intent.overmatched;
      assert.equal(choose(),south);
      assert.equal(m.discovery.frontier.pressureShift,undefined);
    } else assert.equal(pick,first,mode);
  }
});

test("an exhausted detour needs separate sustained stalls, no progress and a familiar next step",()=>{
  for (const mode of ["stuck","once","rushed","thin","new","gain","transfer","aged","forward","unknown","moving"]) {
    const a=interruptedApproaches(),{m,pose,north,south,now}=openMargins();
    m.discovery.blocks.last=m.metrics.lastXpMs=now-500000;
    if (mode==="unknown") {pose.y=146;south.y=97;}
    const obs={...pose,x:146,guid:93,wcid:33,kind:"creature"};
    const east={...north,x:pose.x+51,y:pose.y,score:80};
    const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
    let picked;
    for(let i=0;i<4;i++) {
      const t=now-(3-i)*(mode==="rushed"?40000:mode==="aged"?180000:68000);
      if (i===2) {
        if (mode==="transfer") a.clear();
        if (mode==="new") m.discovery.blocks.last=t;
        if (mode==="gain") m.metrics.lastXpMs=t;
      }
      const track=Array.from({length:49},(_,j)=>({at:t-(48-j)*2400,xy:[x+8*(8-Math.abs(8-j%16)),y]}));
      if (mode==="moving") for (let j=0;j<49;j++) track[j].xy=[x+(j-48)*8,y];
      if (mode!=="once" || !i) {
        a.mark(t-42000,pose,east,[obs]);
        if (mode!=="thin") a.mark(t-30000,pose,east,[obs]);
      }
      if (mode==="forward") east.frontier={crossing:true};
      const q=mode==="unknown"?{...north,objCellId:north.objCellId+65536,y:3}:north;
      picked=a.departure(t,pose,east,[q,south],m,track,undefined,()=>true);
      if (i<3) assert.equal(picked?.detourHeading.stalls,undefined);
    }
    if (mode==="stuck") {
      assert.equal(picked.detourHeading.stalls,4);
      assert.equal(picked.detourHeading.span,204000);
    } else assert.equal(picked?.detourHeading.stalls,undefined,mode);
  }
});

import {detourRecall} from "../rynth/cybernetic/player_field.js";

test("drought recall requires an exhausted free search and a distant, bound, open alternative",()=>{
  for (const mode of ["allowed","older level","outside","one retreat","prior","paid ground","loss at home",
      "repeat retreat","unbound","new binding","old binding","danger","beyond","current","cool",
      "again","near","death","loss","productive","payment","no history","moved","low","short","other",
      "fresh","change","near danger","blocked","out","relief","unknown","unresolved","outing","indoor","low room"]) {
    const {pose,m,now,north}=openMargins();
    const home=m.sanctuary={...pose,objCellId:pose.objCellId+12*65536,wcid:345,at:now-5400000};
    if (mode==="near") home.objCellId=pose.objCellId-65536;
    if (mode!=="unknown") occupyLandblock(m,home,now-5300000);
    if (mode==="low room") for (let i=-2;i<=2;i++) for(let j=-2;j<=2;j++)
      occupyLandblock(m,{...home,objCellId:home.objCellId+(i*256+j)*65536},now-5200000);
    m.discovery.blocks.last=now-320000;
    m.economy={productive:now-REVIEW_MS};
    const g={...north,detourHeading:{stalls:5,span:253000}};
    const row={at:now-2*REVIEW_MS,level:m.level,paid:0,retreats:0,deaths:1};
    if (mode==="older level") row.level--;
    if (mode==="prior") row.at=home.at-1000;
    if (mode==="one retreat") Object.assign(row,{deaths:0,retreats:1});
    if (mode==="repeat retreat") Object.assign(row,{deaths:0,retreats:3});
    if (mode==="paid ground") Object.assign(row,{deaths:0,retreats:3,paid:6});
    if (["older level","outside","one retreat","prior","paid ground","loss at home","repeat retreat"].includes(mode))
      m.strategy={blocks:{[(home.objCellId>>>16)+(mode==="outside"?1:0)]:row}};
    if (mode==="unbound") delete m.sanctuary;
    if (mode==="new binding") home.at=now-200000;
    if (mode==="old binding") home.at=now-21600000;
    if (mode==="danger") m.danger[tile(home)]=now+2000;
    if (mode==="current") m.danger[tile(pose)]=now+10000;
    if (mode==="beyond") home.x=192;
    if (mode==="near danger") m.danger[tile({...home,x:22})]=now+30000;
    if (mode==="blocked") m.cooldown[tile(home)]=now+30000;
    if (mode==="cool") m.cooldown.recall=now+1000;
    if (mode==="again") m.cooldown.detourRecall=now+1000;
    if (mode==="death") m.recentDeaths=[now-300000];
    if (mode==="loss") m.lossAt=now-380000;
    if (mode==="productive") m.economy.productive++;
    if (mode==="payment") m.strategy={lastPaid:now-90000};
    if (mode==="no history") delete m.discovery.blocks.last;
    if (mode==="moved") m.discovery.blocks.last=now-260000;
    if (mode==="low") g.detourHeading.stalls=3;
    if (mode==="short") g.detourHeading.span=70000;
    if (mode==="other") g.kind="hunt";
    if (mode==="fresh") g.objCellId+=65536;
    if (mode==="change") g.frontier={crossing:true};
    if (mode==="out") home.objCellId=0xffff0001;
    if (mode==="relief") g.relief=true;
    if (mode==="unresolved") pose.cellResolved=false;
    if (mode==="outing") m.discovery.outing={};
    if (mode==="indoor") home.objCellId+=256;
    const old=structuredClone(m);
    const order=detourRecall(m,pose,g,now);
    assert.deepEqual(m,old);
    if (["allowed","older level","outside","one retreat","prior","paid ground"].includes(mode))
      assert.deepEqual(order,{kind:"recall",key:"recall",reason:"exhausted detours",
      bound:home.at,stalls:5,span:253000,range:2304,fresh:24});
    else assert.equal(order,undefined,mode);
  }
});

test("an exhausted free scout can request one recall and verify the observed landing",()=>{
  for (const mode of ["exact","other","rebound","air"]) {
    const rows={}, f=scene(rows), {c,memory:m,h,step,events}=f;
    const pose=h.snap.pose, base=3100000;
    let foe, requests=0;
    Object.assign(pose,{x:96,y:96,cellResolved:true});
    c.pack=()=>({free:17,kitUses:11});
    h.TryGetObjectPosition=()=>foe;
    h.TryGetVitae=()=>.92;
    h.TryGetPlayerPoseLive=()=>({...pose,isOnGround:mode!=="air",landblockId:pose.objCellId});
    h.RecallToLifestone=()=>!!++requests;
    const home=m.sanctuary={...pose,wcid:123,objCellId:pose.objCellId+9*65536+36,at:400000};
    m.progress=m.metrics.lastXpMs=m.economy.productive=base-1800000;
    for (const p of [pose,home]) occupyLandblock(m,p,base-1450000);
    for(let i=0;i<260 && !requests;i++) {
      const t=base+1500*i;
      pose.x=64+8*(8-Math.abs(8-i%16));
      if (c.goal) c.finish("success");
      step(t);
      if (!c.goal || c.goal.kind!=="scout" || i%12!==2) continue;
      const a=c.goal.bearing;
      rows[8]={flags:20,wcid:443,level:60,distance:51};
      foe={...pose,x:pose.x+51*Math.cos(a),y:pose.y+51*Math.sin(a)};
      step(t+600);
      delete rows[8];
    }
    const stops=events.filter(e=>e.type==="outcome" && e.obstructions).length;
    const detours=events.filter(e=>e.type==="decision" && e.detourHeading);
    assert.ok(stops>=8 && detours.length>0,mode);
    if (mode==="air") {
      assert.ok(detours.some(e=>e.detourHeading.stalls>=4));
      assert.equal(requests,0);
      c.detach();
      continue;
    }
    assert.equal(requests,1,mode);
    assert.ok(m.pending.stalls>=4);
    assert.equal(m.pending.bound,home.at);
    assert.equal(m.pending.reason,"exhausted detours");
    assert.equal(c.goal,undefined);
    assert.ok(m.cooldown.detourRecall>=c.now+3*REVIEW_MS);
    step(c.now+2500);
    assert.equal(requests,1);
    if (mode==="rebound") home.at=c.now;
    m.pending.destination=home.objCellId+(mode==="other"?65536:0);
    c.arrived(m.pending.destination);
    step(c.now+500);
    assert.equal(events.some(e=>e.type==="confirmed" && e.kind==="recall" && e.stalls>=4),
      mode==="exact",mode);
    assert.equal(m.pending?.stalls,undefined);
    c.detach();
  }
});

import {recoveryChallenge} from "../rynth/cybernetic/player_challenge.js";

function observedPeer(style=2,kind="melee") {
  const now=12*3600000, p={wcid:776,guid:18,level:25,distance:37,flags:20,kind:"creature"};
  const m=freshMemory(370);
  m.elapsed=now;
  m.vitae=10;
  m.level=26;
  m.types={[p.wcid]:{level:p.level,at:now}};
  const v=Array(33).fill(0);
  v[0]=v[1]=v[6]=12;
  v[5]=v[8]=120000;
  v[7]=42000; v[9]=160; v[10]=640; v[13]=60; v[18]=2; v[19]=40;
  v[22]=12;v[31]=116;v[32]=2;
  const row={level:m.level,enemy:p.level,at:now-4*3600000,paidMeasured:5,v,
    sources:{[kind]:[2,40,0,0,12,0,116,2]}};
  m.encounters={mode:style,profiles:{[p.wcid+"/"+style]:row}};
  m.economy={productive:now-360000,lossMs:360000,recent:{time:1300000,reward:6000},
    ledger:{ms:2600000,travel:1900000,combat:500000,loot:20000,recovery:140000,
      resupply:40000,death:0,xp:12000,linked:12000,paid:14}};
  m.strategy={lastPaid:now-360000,plan:{value:22000}};
  const s={now,vitae:m.vitae,health:1,stock:9,stamina:1,mode:style,walk:160};
  return {m,p,s,row,v,now};
}

test("only a profitable repeat of the same measured near-peer can qualify during mild recovery",()=>{
  for (const [style,delivery] of [[2,"melee"],[4,"missile"],[8,"magic"]]) {
    const {m,p,s,row,now}=observedPeer(style,delivery);
    const original=structuredClone({m,p,s});
    const q=recoveryChallenge(m,p,s);
    assert.ok(q?.rate>22000);
    assert.equal(q.recovery,10);
    assert.equal(q.limit,p.level);
    assert.deepEqual({m,p,s},original);
    for (const change of [{mode:0},{mode:44},{stock:5},{stamina:.89},{health:.97},{vitae:11},{walk:0},
        {walk:Infinity},{walk:30000},{now:now-100000}])
      assert.equal(recoveryChallenge(m,p,{...s,...change}),undefined,JSON.stringify(change));
    for(const change of [{level:0,estimate:25},{level:24},{level:27},{level:23},{distance:49},{guid:0},
        {wcid:777},{avoid:true},{costly:true},{level:NaN},{distance:0}])
      assert.equal(recoveryChallenge(m,{...p,...change},s),undefined,JSON.stringify(change));
    const age=row.at;
    row.at=now;
    assert.ok(recoveryChallenge(m,p,s).rate>q.rate);
    row.at=age;
    m.economy.lossMs*=1.5;
    assert.ok(recoveryChallenge(m,p,s).rate<q.rate);
    m.economy.delay={stamina:30000000};
    assert.equal(recoveryChallenge(m,p,s),undefined);
  }
});

test("old recovery evidence cannot buy permission past setbacks, uncertainty, cost or progress",()=>{
  for(const reason of ["old","future","level","variable","low","deaths","missing","injury","no hits",
      "no source","resets","cheap","pressure","unmeasured","penalty","active","unsettled","recent",
      "no style","partial","loss","response","other style","rate","rhythm","dry","cooldown","busy",
      "died","small","chance","slow","weak","disagree","late","opening","no price","unclassified","record"]) {
    const {m,p,s,row,v,now}=observedPeer();
    switch(reason) {
      case "old":row.at=0;break;
      case "future":row.at=now+1;break;
      case "level":row.level--;break;
      case "variable":m.types[p.wcid].variable=true;break;
      case "low":m.vitae=s.vitae=1;break;
      case "deaths":v[3]=1;break;
      case "missing":delete m.types[p.wcid];break;
      case "injury":v[9]=610;break;
      case "no hits":v[13]=0;break;
      case "no source":delete row.sources;break;
      case "resets":v[4]=1;break;
      case "cheap":v[7]=250;break;
      case "pressure":row.sources.melee[6]=910;v[7]=1e9;break;
      case "unmeasured":row.paidMeasured=0;break;
      case "penalty":m.vitae=s.vitae=15;break;
      case "active":m.cooldown.challenge=now+1;break;
      case "unsettled":m.lossAt=now-40000;break;
      case "recent":m.economy.productive=now-290000;break;
      case "no style":m.encounters.mode=4;break;
      case "partial":row.sources.melee[7]--;break;
      case "loss":v[12]=1;break;
      case "response":v[2]=1;break;
      case "other style":m.encounters.profiles[p.wcid+"/4"]=structuredClone(row);
        m.encounters.profiles[p.wcid+"/4"].v[2]++;break;
      case "rate":m.strategy.plan.value=3000000;break;
      case "rhythm":m.economy.recent.reward=400000;break;
      case "dry":m.strategy.lastPaid=now-20000;break;
      case "cooldown":m.cooldown.recoveryTrial=now+1;break;
      case "busy":m.discovery={outing:{}};break;
      case "died":m.recentDeaths=[now-1100000];break;
      case "small":v[0]=v[1]=v[6]=4;break;
      case "chance":v[14]=30;break;
      case "slow":v[5]=v[8]=23000000;break;
      case "weak":v[6]=10;break;
      case "disagree":row.enemy--;break;
      case "late":m.economy.ledger.ms=20000;break;
      case "opening":m.economy.ledger.paid=0;break;
      case "no price":m.economy.lossMs=0;break;
      case "unclassified":v[18]++;break;
      case "record":delete m.encounters.profiles[p.wcid+"/2"];break;
    }
    assert.equal(recoveryChallenge(m,p,s),undefined,reason);
  }
});

function readyForRetest(style=2) {
  const rows={}, f=scene(rows), {c,memory:m,h,combat,step,tick}=f;
  const {now,row,p,m:prior}=observedPeer(style);
  combat.mode=style;
  h.TryGetVitae=()=>.90;
  const pose=h.snap.pose;
  pose.y=96;
  c.pack=()=>({free:17,kitUses:9});
  for (let i=0;i<11;i++) {
    pose.x=16+8*i;
    m.elapsed=now-(11-i)*1900;
    tick(m.elapsed);
  }
  rows[p.guid]={...p};
  Object.assign(m.economy,prior.economy);
  m.strategy.lastPaid=prior.strategy.lastPaid;
  m.metrics.lastXpMs=m.progress=m.economy.productive;
  m.encounters.mode=style;
  m.encounters.profiles[p.wcid+"/"+style]=row;
  m.types=prior.types;
  return {...f,pose,now,actor:rows[p.guid],rows,start:()=>step(now)};
}

test("a recovery exception follows one measured individual and leaves the normal retreat intact",()=>{
  for(const mode of [2,4,8]) {
    const {actor,c,start,tick,now,memory:m,pose,combat,events,retreated}=readyForRetest(mode);
    start();
    assert.equal(c.goal?.guid,actor.guid,JSON.stringify([c.goal?.kind,c.goal?.distance,m.vitae,m.encounters.mode,m.footing]));
    assert.ok(c.goal.challenge?.recovery);
    assert.equal(m.cooldown.recoveryTrial,now+REVIEW_MS);
    assert.equal(combat.allowTarget(actor.guid,actor.distance),false);
    pose.x+=20; actor.distance-=20;
    tick(now+2000);
    assert.equal(combat.allowTarget(actor.guid,actor.distance),true);
    combat.locked=actor.guid;
    combat.attacker=actor.guid;
    actor.distance=3;pose.x+=14;
    tick(now+3300);
    assert.ok(events.some(e=>e.type==="field-lock" && e.challenge?.recovery===10));
    assert.equal(retreated(),false);
    c.stats.vitals[1].current=88;
    tick(now+3800);
    assert.equal(events.find(e=>e.type==="retreat")?.challenge,"reserves");
    c.detach();
  }
});

test("a paid history cannot waive a fresh level, recovery supplies, isolation or active work",()=>{
  for(const mode of ["estimate","close","cost","penalty","warning","injured","tired","travel","recent",
      "visible","outgoing","stale","different","lost","vitae","pack","company","wound","fatigue",
      "mode","timeout","replaced","changed","blocked","no retry"]) {
    const {c,memory:m,rows,actor,pose,combat,now,h,tick,start,step}=readyForRetest();
    const prior=["estimate","close","cost","penalty","warning","injured","tired","travel",
      "recent","visible","outgoing","stale","different"].includes(mode);
    if (mode==="estimate") actor.level=undefined;
    if (mode==="close") rows[9]={...actor,wcid:555,distance:actor.distance-5};
    if (mode==="cost") m.economy.lossMs=40000000;
    if (mode==="penalty") h.TryGetVitae=()=>.84;
    if (mode==="warning") m.cooldown["risk:"+actor.wcid]=now+5000;
    if (mode==="injured") c.stats.vitals[1].current=97;
    if (mode==="tired") c.stats.vitals[3].current=87;
    if (mode==="travel") actor.distance=49;
    if (mode==="recent") m.recentDeaths=[now-540000];
    if (mode==="visible") actor.level=27;
    if (mode==="outgoing") m.encounters.profiles[actor.wcid+"/2"].v[13]=1;
    if (mode==="stale") m.encounters.profiles[actor.wcid+"/2"].at=0;
    if (mode==="different") combat.mode=8;
    start();
    if (prior) {
      assert.ok(!c.goal?.challenge?.recovery,mode);
      assert.equal(m.cooldown.recoveryTrial,undefined,mode);
      c.detach();
      continue;
    }
    assert.ok(c.goal?.challenge?.recovery,mode);
    if (mode==="no retry") {
      c.finish("interrupted");
      step(now+3500);
      assert.ok(!c.goal?.challenge?.recovery);
      c.detach();
      continue;
    }
    pose.x+=20;actor.distance-=20;
    if (mode==="lost") actor.level=undefined;
    if (mode==="vitae") h.TryGetVitae=()=>null;
    if (mode==="pack") c.pack=()=>({free:19,kitUses:4});
    if (mode==="company") rows[9]={...actor,wcid:555,distance:actor.distance-3};
    if (mode==="wound") c.stats.vitals[1].current=96;
    if (mode==="fatigue") c.stats.vitals[3].current=88;
    if (mode==="mode") combat.mode=8;
    if (mode==="replaced") actor.wcid++;
    if (mode==="changed") actor.level=26;
    if (mode==="blocked") m.cooldown["risk:"+actor.wcid]=now+8000;
    tick(now+(mode==="timeout"?12000:800));
    assert.equal(combat.allowTarget(actor.guid,actor.distance),false,mode);
    c.detach();
  }
});

test("recovery pricing respects damage tails, missing delivery evidence and a second threat channel",()=>{
  for(const mode of ["known","heavy","missing","unattributed","sparse","evades","new exposure","mixed"]) {
    const {m,p,s,row,v}=observedPeer(), src=row.sources.melee;
    const cost={};
    row.risk={melee:{hit:2,n:42,cost}};
    if (mode==="evades" || mode==="sparse") {
      const n=mode==="evades"?160:14;
      v[18]=v[9]=v[22]=v[31]=v[32]=0;
      v[19]=n;
      row.sources.melee=[0,n,0,0,0,0,0,0];
      row.risk.melee={hit:0,n};
    } else {
      const a=mode==="heavy" || mode==="missing"?37:6;
      src[4]=v[22]=a+4;
      src[6]=v[31]=10*(a+4);
      impactSample(cost,4,100);
      if (mode!=="missing") impactSample(cost,a,100);
      if (mode==="unattributed") {
        row.sources.physical=src;
        delete row.sources.melee;
      }
      if (mode==="new exposure" || mode==="mixed") {
        const n=mode==="mixed"?70:2;
        v[20]=n;
        row.sources.magic=[0,0,n,0,0,0,0,0];
      }
    }
    assert.equal(!!recoveryChallenge(m,p,s),["known","evades","mixed"].includes(mode),mode);
  }
});

test("a recovery trial stops at a live change even if the usual four-second reading is unchanged",()=>{
  for (const reason of ["penalty","unreadable","mode","stamina","company"]) {
    const {actor,c,start,tick,now,pose,combat,h,rows,events}=readyForRetest();
    start();
    pose.x+=20;actor.distance-=20;
    tick(now+1200);
    assert.equal(combat.allowTarget(actor.guid,actor.distance),true);
    combat.locked=combat.attacker=actor.guid;
    actor.distance=3;pose.x+=14;
    tick(now+1900);
    if (reason==="penalty") h.TryGetVitae=()=>.88;
    if (reason==="unreadable") h.TryGetVitae=()=>null;
    if (reason==="mode") combat.mode=8;
    if (reason==="stamina") c.stats.vitals[3].current=62;
    if (reason==="company") rows[7]={...actor,distance:8,wcid:319};
    tick(now+2200);
    assert.equal(events.find(e=>e.type==="retreat")?.challenge,
      ["company","mode"].includes(reason)?reason:reason==="stamina"?"reserves":"recovery",reason);
    c.detach();
  }
});

import {competitiveFight} from "../rynth/cybernetic/player_economy.js";
import {weakReward} from "../rynth/cybernetic/player_field.js";

function relativeMarket(level,scale=1,style=2) {
  const now=36000000,pay=1000*scale,enemy=Math.max(1,Math.floor(level/2));
  const p={kind:"creature",wcid:88,guid:45,level:enemy,distance:14};
  const s={now,health:1,stamina:1,vitae:0,group:1,stock:10,mode:style,walk:180};
  const profile=(n,xp,ms)=>{
    const v=Array(33).fill(0);
    v[0]=v[1]=v[6]=n;
    v[5]=v[8]=ms;v[7]=xp;v[13]=n*3;
    return {v,level,enemy,at:now-20000};
  };
  const row=profile(12,pay*12,24000),base=profile(24,pay*48,336000);
  const m=freshMemory(992);
  m.elapsed=now;m.level=level;m.lastXp=pay*1024;
  m.types={[p.wcid]:{level:enemy,at:now-1500}};
  m.encounters={mode:style,paid:512,xp:m.lastXp,
    levelPace:{start:{level,at:now-8*3600000,xp:0,linkedXp:0,paid:0},recent:[]},
    profiles:{[p.wcid+"/"+style]:row},baselines:{[style]:base}};
  m.economy={ledger:{ms:3600000,travel:3208000,combat:336000,loot:24000,recovery:32000,resupply:0,
    death:0,xp:pay*48,paid:24},recent:{time:3600000,reward:pay*48}};
  return {m,now,p,s,base,row,pay};
}

test("the same payment can be valuable, routine or unknown at any scale and on different templates",()=>{
  for (const [level,scale,style] of [[1,1,2],[3,.01,4],[18,1,8],[92,100,2],[274,1,4],[275,10000,8]]) {
    const {m,p,s,now,pay,row}=relativeMarket(level,scale,style);
    const worth=()=>competitiveFight(m,p,s);
    assert.equal(weakReward(m,now,p.level,pay),level>1);
    assert.equal(weakReward(m,now,p.level,pay*2.1),false);
    assert.equal(worth(),true);
    p.distance=72;
    assert.equal(worth(),false);
    p.distance=9;
    row.v[5]=row.v[8]=500000;
    assert.equal(worth(),false);
    row.v[5]=row.v[8]=24000;
    assert.equal(worth(),true);
    m.encounters.xp=pay*250;
    m.encounters.paid=512;
    assert.equal(weakReward(m,now,p.level,pay),false);
    delete m.encounters.levelPace;
    assert.equal(weakReward(m,now,p.level,pay/10),false);
    delete m.encounters.profiles;
    assert.equal(worth(),false);
  }
});

test("small payments need credible personal time and cost evidence to compete with a free walk",()=>{
  for(const mode of ["hungry","hazard","crowded","unknown","different","past","stale","avoid","no price",
      "invalid","unmeasured","unclear","severe","lost","danger","short","few","recovery","deaths",
      "retreat","supply","loot","trend","plan","new","risk","conflict","injured","busy","time","object"]) {
    const {m,p,s,row,now,pay}=relativeMarket(43);
    switch(mode) {
      case "hungry":s.stamina=.7;break;
      case "hazard":p.hazard=true;break;
      case "crowded":s.group=2;break;
      case "unknown":delete p.wcid;break;
      case "different":s.mode=8;break;
      case "past":row.level--;break;
      case "stale":row.at=now-3600000;break;
      case "avoid":p.avoid=true;break;
      case "no price":delete m.economy;break;
      case "invalid":p.distance=NaN;break;
      case "unmeasured":p.estimate=p.level;delete p.level;p.distance=30;break;
      case "unclear":p.distance=32;delete s.walk;break;
      case "severe":s.vitae=15;break;
      case "lost":m.lossAt=now;break;
      case "danger":row.v[12]=1;break;
      case "short":m.economy.ledger.ms=110000;break;
      case "few":row.v[6]=2;break;
      case "recovery":row.v[10]=4200;m.economy.delay={stamina:180000};break;
      case "deaths":row.v[3]=1;break;
      case "retreat":row.v[2]=1;break;
      case "supply":s.stock=4;break;
      case "loot":m.economy.ledger.loot=3600000;break;
      case "trend":m.economy.trend={time:1200000,reward:pay*800};break;
      case "plan":m.strategy={plan:{start:now-30000,value:pay*1000}};break;
      case "new":m.recentDeaths=[now-300000];break;
      case "risk":p.costly=true;break;
      case "conflict":m.types[p.wcid].variable=true;break;
      case "injured":s.health=.8;break;
      case "busy":m.discovery={outing:{}};break;
      case "time":row.at=now+1;break;
      case "object":p.kind="vendor";break;
    }
    assert.equal(competitiveFight(m,p,s),false,mode);
  }
});

test("a live opponent competes on personal hourly return without promoting a trip to its last site",()=>{
  for (const mode of ["quick","slow","first","variable","fighting","inactive","outgrown","different",
      "detour","unfamiliar","ready","unaffordable","anonymous","cold","higher","close","vital","equipped","far"]) {
    const scale=mode==="different"?100:1;
    const {m,p,s,now,row,pay}=relativeMarket(26,scale);
    const rows={45:{...p,flags:20,itemType:16,name:"Test"}};
    const f=scene(rows),{c,step,memory:b,combat,h,events}=f;
    c.pack=()=>({free:17,kitUses:12});
    h.TryGetVitae=()=>1;
    combat.mode=s.mode;
    Object.assign(h.snap.pose,{x:96,y:96});
    Object.assign(b.economy,m.economy);
    Object.assign(b.encounters,m.encounters);
    b.lastXp=m.lastXp;
    b.types=m.types;
    b.progress=b.metrics.lastXpMs=now-90000;
    const price={n:12,mean:pay,latest:pay,at:now-20000};
    b.discovery.yields={[p.wcid]:price};
    if (mode==="slow") row.v[5]=row.v[8]=250000;
    if (mode==="first") delete b.encounters.levelPace;
    if (mode==="variable") b.types[p.wcid].variable=true;
    if (mode==="fighting") combat.locked=45;
    if (mode==="inactive") row.at=now-3600000;
    if (mode==="outgrown") {b.level=c.stats.level=42;}
    if (mode==="detour") rows[45].distance=60;
    if (mode==="unfamiliar") delete b.discovery.yields[p.wcid];
    if (mode==="ready") {b.encounters.baselines[s.mode]=structuredClone(row);}
    if (mode==="unaffordable") b.economy.ledger.resupply=1200000;
    if (mode==="anonymous") delete rows[45].level;
    if (mode==="cold") {
      b.level=c.stats.level=1;
      rows[45].level=1;
      b.types={};
      b.discovery.yields={};
      delete b.encounters.levelPace;
      b.encounters.profiles={};
      b.encounters.baselines={};
    }
    if (mode==="higher") {
      price.mean=price.latest=3*pay;
      row.v[5]=row.v[8]=250000;
    }
    if (mode==="close") rows[45].distance=4;
    if (mode==="vital") c.stats.vitals[1].current=89;
    if (mode==="equipped") combat.mode=4;
    if (mode==="far") rows[45].distance=23.9;
    step(now);
    const refusal=["slow","inactive","detour","unaffordable","vital","equipped"].includes(mode);
    const skipped=events.some(q=>q.type==="decision" && q.passedChases);
    assert.equal(skipped,refusal,mode);
    if (mode!=="detour") assert.equal(combat.allowTarget(45,rows[45].distance),!refusal,mode);
    if (mode==="quick") {
      const remembered={...h.snap.pose,at:now-20000,kills:12,xp:12*pay,level:p.level};
      assert.equal(c.interactions.model.weakSite(remembered),true);
    }
    c.detach();
  }
});

test("relative payout evidence follows only witnessed progression from an empty first level",()=>{
  const run=(scale,block)=>{
    const {c,h,memory:m}=scene({});
    h.snap.pose.objCellId=block*65536+1;
    const db=m.encounters;
    c.stats.level=m.level=1;
    m.lastXp=m.elapsed=c.now=0;
    const result=[];
    assert.equal(weakReward(m,c.now,1,1),false);
    while(m.level<275) {
      const before=m.level, price=scale*(before*before+1);
      c.now+=4000000;
      m.elapsed=m.metrics.lastXpMs=c.now;
      m.metrics.kills+=260;
      db.paid+=260;
      m.lastXp+=260*price;
      db.xp+=260*price;
      c.stats.level=++m.level;
      c.encounters.levelChange(before,true);
      const recent=db.levelPace.recent;
      assert.equal(recent.length,Math.min(2,m.level-2));
      const old=weakReward(m,c.now,Math.max(1,Math.floor(m.level/2)),price);
      const better=weakReward(m,c.now,Math.max(1,Math.floor(m.level/2)),price*1.1);
      assert.equal(old,m.level>2);
      assert.equal(better,false);
      const progress=progression(m,price);
      assert.equal(!!progress,m.level>2);
      result.push([old,better,(progress?.cost || 0)/scale,progress?.pressure || 0]);
    }
    c.detach();
    return result;
  };
  const ordinary=run(1,0x1818), scaled=run(100,0xcccc);
  assert.equal(ordinary.length,274);
  assert.equal(ordinary.length,scaled.length);
  ordinary.forEach(([old,better,cost,pressure],i)=>{
    const other=scaled[i];
    assert.deepEqual([old,better],other.slice(0,2));
    assert.ok(Math.abs(cost-other[2])<=4*Number.EPSILON*Math.max(1,cost));
    assert.ok(Math.abs(pressure-other[3])<=4*Number.EPSILON);
  });
});

test("the approach price excludes movement already timed inside an effective combat lock",()=>{
  const row={ms:30000,bouts:6,paid:6,xp:6000,health:0,stamina:60,deaths:0};
  const ledger={paid:20,loot:9000,recovery:15000,resupply:0};
  const quote=d=>fightQuote({distance:d},row,row,ledger,200,10000);
  assert.equal(quote(1).expected.travel,0);
  assert.equal(quote(24).expected.travel,0);
  assert.equal(quote(44).expected.travel,4000);
  assert.ok(quote(44).rate<quote(24).rate);
});

function urgentPack(c,charges=9) {
  const kit={guid:91,wcid:811,role:"kit",targetedKit:true,charges,multiplier:1,boost:20};
  const care=treatments(c);
  const urgent={n:8,ok:8,time:13400,full:4,gain:c.stats.vitals[1].max*1.24,at:c.now-120000};
  care.remember(kit).urgent=urgent;
  const known=new Map([[kit.guid,kit]]);
  const current=()=>care.reserve(known,r=>!(c.memory.cooldown["heal:"+r.guid]>c.now));
  return {kit,care,urgent,known,current};
}

test("measured emergency reserve prices usable charges by reliability, time and current health",()=>{
  for (const mode of ["ready","small","slow","blocked","calm","old","few","capped","mixed","future",
      "variant","other","stamina","equipped","gone","protected","oversized","changed","failed","charges"]) {
    const {c}=scene({});
    c.now=40000000;
    const {current,kit,urgent,care,known}=urgentPack(c);
    const base=current();
    assert.ok(base.successes>=6 && base.successes<9 && base.pools>=1.4);
    if (mode==="small") urgent.gain/=4;
    if (mode==="slow") urgent.time=48000;
    if (mode==="blocked") c.memory.cooldown["heal:"+kit.guid]=c.now+1;
    if (mode==="calm") {
      const a=care.remember(kit);
      a.calm=a.urgent;
      delete a.urgent;
    }
    if (mode==="old") urgent.at-=30000000;
    if (mode==="few") Object.assign(urgent,{n:2,ok:2,full:2,time:3800});
    if (mode==="capped") urgent.full=0;
    if (mode==="future") urgent.at=c.now+1;
    if (mode==="mixed") {
      kit.charges=4;
      known.set(92,{...kit,guid:92,charges:5});
      known.set(93,{...kit,guid:93,wcid:912,charges:99});
    }
    if (mode==="variant") kit.multiplier=2;
    if (mode==="other") kit.wcid++;
    if (mode==="stamina") kit.role="stamina";
    if (mode==="equipped") kit.equipMask=1;
    if (mode==="gone") known.clear();
    if (mode==="protected") kit.protectedItem=true;
    if (mode==="oversized") urgent.gain=Infinity;
    if (mode==="changed") c.stats.vitals[1].max*=4;
    if (mode==="failed") Object.assign(urgent,{n:16,ok:6,time:9700});
    if (mode==="charges") kit.charges=1;
    const r=current();
    assert.equal(r.successes>=6 && r.pools>=1.4,["ready","mixed"].includes(mode),mode);
    if (mode==="mixed") {
      assert.equal(r.charges,9);
      assert.ok(Math.abs(r.pools-base.pools)<1e-9);
    }
    c.detach();
  }
});

test("a smaller proven healing reserve can finance only the same measured interior and is rechecked",()=>{
  for (const mode of ["enough","weak","slow","unknown","spent","split","penalty","death","cost",
      "drought","cooling","fresh","risk","veto","few","no way out","new","shallow"]) {
    const {c,pose,now,memory:m,key,visit,track,h}=moderateReturn();
    const {kit,current,urgent}=urgentPack(c);
    c.pack=()=>({kitUses:mode==="split"?7:kit.charges});
    c.measuredReserve=current;
    if (mode==="weak") urgent.gain/=4;
    if (mode==="slow") urgent.time*=3;
    if (mode==="unknown") delete c.measuredReserve;
    if (mode==="penalty") c.lastPenalty=m.vitae=16;
    if (mode==="death") m.recentDeaths.push(now-30000);
    if (mode==="cost") m.economy.last.rate=350000;
    if (mode==="drought") visit.paid=visit.xp=0;
    if (mode==="cooling") m.cooldown.recall=now+60000;
    if (mode==="fresh") visit.at=now-10000;
    if (mode==="risk") visit.lowHp=66;
    if (mode==="veto") m.portalDenials={[key]:{at:now}};
    if (mode==="few") visit.paid=3;
    if (mode==="no way out") delete h.RecallToLifestone;
    if (mode==="new") delete m.portals[key];
    if (mode==="shallow") visit.inside=60000;
    const v=c.voyages;
    assert.equal(v.surveyReady(),false,mode);
    const lead=v.direction(pose,track,c.interactions.model.eligibleOpening);
    assert.equal(lead?.key,mode==="enough"||mode==="spent"?key:undefined,mode);
    if (mode==="spent") {
      assert.ok(v.returning(pose,track));
      kit.charges-=3;
      assert.ok(!v.returning(pose,track));
      assert.equal(v.direction(pose,track,c.interactions.model.eligibleOpening),undefined);
      assert.equal(v.repeatable(key,m.portals[key].from),false);
    }
    c.detach();
  }
});

test("a return verifies the appraised tools in the live pack before approach and again before contact",()=>{
  for (const mode of ["ready","spent","blocked","changed","withdrawn","inaccessible","low","unseen","stale"]) {
    const {c,h,now,pose,visible,record,step,inventory,key,memory:m,calls}=moderateReturn();
    const {kit,urgent}=urgentPack(c);
    c.pack=()=>({kitUses:kit.charges,free:12});
    inventory.push({guid:kit.guid,wcid:kit.wcid,itemType:128,flags:0x10000,stackSize:1});
    const prior=h.TryGetObjectAppraisal;
    let lost=false;
    h.TryGetObjectAppraisal=g=>g!==kit.guid?prior(g):lost?null:{guid:g,identifySuccess:true,
      properties:{ints:{Structure:kit.charges,BoostValue:kit.boost,BoosterEnum:2},
        floats:{HealkitMod:kit.multiplier}}};
    h.TryGetVitae=()=>.89;
    Object.assign(pose,{...record,x:record.x-18});
    if (mode!=="unseen") visible(18);
    if (mode==="low") urgent.gain/=6;
    if (mode==="stale") urgent.at=now+50000;
    if (mode==="inaccessible") m.portalDenials={[key]:{at:now-5000}};
    step(now);
    const yes=["ready","spent","blocked","changed","withdrawn"].includes(mode);
    assert.equal(c.goal?.kind==="portal",yes,mode);
    if (yes) {
      assert.ok(c.goal.repeatVisit);
      if (mode==="spent") kit.charges=5;
      if (mode==="blocked") m.cooldown["heal:"+kit.guid]=now+10000;
      if (mode==="changed") kit.multiplier=1.8;
      if (mode==="withdrawn") lost=true;
      step(now+4500);
      assert.equal(c.goal?.kind==="portal",mode==="ready",mode);
    }
    assert.equal(calls.length,0);
    c.detach();
  }
});

test("fresh payments can sustain a circuit of independently paid rooms without replaying old receipts",()=>{
  for (const mode of ["productive","empty","few","danger","blocked","recent","stale","retreat","browsing"]) {
    const {c,pose,memory:m,first,now,events}=paidRooms(), v=c.voyages;
    const second={...pose};
    assert.deepEqual(v.paidRoom(pose,()=>true),first);
    v.checkedRoom(first);
    Object.assign(pose,first);
    const pay=(point,t)=>{
      c.now=m.elapsed=now+t;
      m.visits[point.objCellId]=c.now;
      c.award({pose:{...point},wcid:912,creatureLevel:12,gain:900});
    };
    if (mode!=="empty") {
      pay(first,153000);
      pay(first,165000);
      if (mode!=="few") pay(first,174000);
    }
    c.now=now+210000;
    if (mode==="danger") m.danger[second.objCellId]=c.now+30000;
    if (mode==="recent") m.visits[second.objCellId]=c.now-15000;
    if (mode==="stale") c.now+=600001;
    if (mode==="retreat") v.caution();
    if (mode==="browsing") v.browsing(41000);
    const next=v.paidRoom(pose,()=>mode!=="blocked");
    const worth=mode==="productive" || mode==="browsing";
    assert.equal(next?.objCellId,worth?second.objCellId:undefined,mode);
    if (worth) {
      v.checkedRoom(next);
      Object.assign(pose,second);
      assert.equal(v.paidRoom(pose,()=>true),undefined);
      for (const t of [218000,226000,236000]) pay(second,t);
      c.now=now+270000;
      const again=v.paidRoom(pose,()=>true);
      assert.deepEqual(again,first);
      v.checkedRoom(again);
      c.now=now+271000;
      c.arrived(0x32120003);
      pose.objCellId=0x32120003;
      c.now+=2000;
      v.observe(pose,1,1,true);
      const result=events.find(e=>e.type==="interior-result");
      assert.equal(result.roomChecks,3);
      assert.equal(result.roomsRepaid,2);
      assert.equal(result.paid,12);
      assert.equal(result.xp,10800);
    }
    c.detach();
  }
});

function circuitAfterWalk(mode,scale=1) {
  const f=moderateReturn(),{c,h,now,pose,memory:m,key,track,record,prior,visit}=f;
  const v=c.voyages, t=c.now;
  c.now=t-300000;
  v.arrived(null,pose.objCellId);
  v.observe(pose,1,1,true);
  c.now=t-120000;
  v.paid({wcid:555,pose,gain:5000*scale});
  c.now=t;
  const field={ms:REVIEW_MS,paid:11,xp:5500*scale,deaths:0};
  if (mode==="empty") field.xp=field.paid=0;
  if (mode==="better outside") field.xp=36000*scale;
  m.strategy.last=field;
  const end=m.economy.last;
  Object.assign(end,{linked:field.xp,paid:field.paid,rate:Math.round(hourly(field.xp,field.ms))});
  // A strong prior visit can justify the journey but is not evidence
  // of a new reward once the player is inside again.
  visit.xp=160000*scale;
  visit.baseline*=scale;
  if (mode==="mixed") field.ms-=15000;
  if (mode==="unpaired") end.linked++;
  if (mode==="deaths") field.deaths++;
  if (mode==="wrong counts") field.paid++;
  if (mode==="none") delete m.strategy.last;
  const lead=v.direction(pose,track,c.interactions.model.eligibleOpening);
  assert.equal(lead?.key,key,mode);
  // No earnings during the intervening walk and no usable newer review.
  c.now=m.elapsed=t+340000;
  if (mode==="rising") {
    m.strategy.last={...field,xp:52000*scale};
    end.linked=52000*scale;
  } else delete m.strategy.last;
  const landing=prior.cell;
  const portal={...record,guid:81,wcid:prior.wcid,key,kind:"portal",repeatVisit:true,
    start:c.now-2000,contactAt:c.now-500};
  assert.ok(v.arrived(portal,landing),mode);
  const first={objCellId:landing,x:10,y:12,z:0};
  const second={...first,objCellId:landing+1,x:25};
  let n=0;
  const stand=(room,ms)=>{
    Object.assign(pose,room);
    c.now=m.elapsed=t+340000+ms;
    m.visits[room.objCellId]=c.now;
    v.observe(pose,mode==="hurt"?.83:1,1,true);
  };
  const earn=(room,ms)=>{
    stand(room,ms);
    v.paid({wcid:127,pose:{...pose},gain:700*scale});
    n++;
  };
  stand(first,500);
  for (const ms of [10000,16000,24000,32000]) earn(first,ms);
  for (const ms of [55000,69000,87000,101000]) if (mode!=="few" || n<7) earn(second,ms);
  stand(second,140000);
  h.TryGetVitae=()=>.89;
  const {current,urgent,kit}=urgentPack(c);
  c.pack=()=>({kitUses:kit.charges,staminaDoses:mode==="empty pack"?0:3});
  c.measuredReserve=current;
  if (mode==="low supplies") kit.charges=4;
  if (mode==="no evidence") delete c.measuredReserve;
  if (mode==="short") urgent.gain/=3;
  if (mode==="new death") m.recentDeaths.push(c.now-20000);
  if (mode==="unclear") delete m.vitae;
  if (mode==="worsened") c.lastPenalty=m.vitae=13;
  if (mode==="loss") m.lossAt=c.now-4000;
  if (mode==="warned") v.caution();
  if (mode==="recovered") c.lastPenalty=m.vitae=0;
  return {...f,first,second,v};
}

test("a paid circuit retains the witnessed outdoor alternative across a long quiet approach",()=>{
  for (const mode of ["steady","empty","better outside","rising","mixed","unpaired","wrong counts",
      "deaths","none","hurt","few","low supplies","empty pack","no evidence","short","new death",
      "unclear","worsened","loss","warned","recovered"]) {
    const {v,first,pose,c}=circuitAfterWalk(mode);
    const worth=["steady","empty","recovered"].includes(mode);
    assert.equal(v.paidRoom(pose,()=>true)?.objCellId,worth?first.objCellId:undefined,mode);
    if (worth) {
      assert.ok(v.stocked());
      assert.equal(v.paidRoom(pose,()=>false),undefined);
      c.now+=120000;
      assert.equal(v.leave(),"dry interior");
      assert.equal(v.paidRoom(pose,()=>true),undefined);
    }
    c.detach();
  }
  for (const scale of [.1,10,10000]) {
    const {v,first,pose,c}=circuitAfterWalk("steady",scale);
    assert.deepEqual(v.paidRoom(pose,()=>true),first);
    c.detach();
  }
});

test("a paid return distinguishes incidental earnings along the way from a sustained alternative",()=>{
  for (const mode of ["one","two","burst","new ground","veto","warning","supplies","death",
      "no motion","deferred","stalled","arrived","timed out","fresh review","other destination"]) {
    const {c,pose,key,memory:m,visit,track,record,prior,events,now}=moderateReturn(),v=c.voyages;
    c.now=now-300000;
    v.arrived(null,pose.objCellId);
    v.observe(pose,1,1,true);
    c.now=now;
    visit.xp=36000;
    const leg=v.direction(pose,track,c.interactions.model.eligibleOpening);
    assert.equal(leg?.key,key,mode);
    const times=mode==="one"?[10000]:mode==="burst"?[10000,12000,14000,17000]:
      mode==="new ground"?[1000,17000,33000,49000,65000]:[11000,51000];
    for(const t of times) {
      c.now=now+t;
      v.paid({wcid:119,pose,gain:mode==="one"?40000:5000});
    }
    const dt=mode==="stalled"?95000:mode==="timed out"?610000:78000;
    c.now=now+dt;
    const moved=track.map(t=>({...t,at:t.at+dt}));
    if (mode==="other destination") {
      // With no matching search the ordinary comparison remains in force.
      const p={...record,x:record.x+90};
      const id="portal:391:"+tile(p);
      m.portals[id]={...prior,wcid:391,from:p};
      assert.equal(v.repeatable(id,p,leg.walk),false);
    }
    if (mode==="veto") m.portalDenials={[key]:{at:c.now}};
    if (mode==="warning") m.danger[prior.cell]=c.now+3000;
    if (mode==="supplies") c.pack=()=>({kitUses:5});
    if (mode==="death") m.recentDeaths.push(c.now-15000);
    if (mode==="fresh review") m.economy.last={ms:REVIEW_MS,closed:c.now-1000,deaths:0,rate:200000};
    if (mode==="deferred") v.caution();
    if (mode==="no motion") moved.length=0;
    const next=v.direction(pose,moved,c.interactions.model.eligibleOpening);
    const keep=["one","two","burst","arrived","other destination"].includes(mode);
    assert.equal(next?.key,keep?key:undefined,mode);
    if (mode==="arrived") {
      assert.ok(v.arrived({...record,guid:89,kind:"portal",key,wcid:371,
        start:c.now-1000,contactAt:c.now-800},prior.cell));
      const entered=events.find(e=>e.type==="interior-start");
      assert.equal(entered.approachXp,10000);
      assert.equal(entered.approachPaid,2);
      assert.equal(entered.travel,dt);
      assert.ok(entered.baseline>0 && entered.baseline<10000/5);
    }
    assert.equal(m.expeditions[key].history.n,1);
    assert.equal(m.expeditions[key].history.xp,visit.xp);
    c.detach();
  }
});

test("a portal bearing cannot overrule clearance for a harder opponent or a narrow step",()=>{
  for (const mode of ["seen","untried","narrow","moving away","wide","indoor","warning"]) {
    const {m,pose,north,south,now}=openMargins();
    const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
    const lead={key:"sighting",repeat:mode!=="untried",x,y:y+800};
    const lateral={...pose,kind:"scout",score:0,x:pose.x+43};
    const threat={...pose,x:pose.x-(mode==="wide"?60:26),y:pose.y+(mode==="moving away"?-50:55)};
    if (mode==="indoor") threat.objCellId=0x14140120;
    if (mode==="narrow") north.narrow=true;
    if (mode==="warning") m.danger[tile(threat)]=now+60000;
    const threats=["narrow","warning"].includes(mode)?[]:[threat];
    const pick=frontierChoice(south,[south,north,lateral],m,pose,now,()=>true,lead,
      undefined,threats);
    const clear=["wide","moving away","indoor"].includes(mode);
    assert.equal(pick,clear?north:lateral,mode);
    assert.equal(pick.frontier.entrance,lead.key);
    assert.equal(m.discovery.blocks.count,9);
  }
});

import { motion as observeMotion, recentFlights, forgetFlights } from "../rynth/cybernetic/player_motion.js";
import { dodgeTurn } from "../rynth/cybernetic/outdoor.js";

function flightScene(speed=6,seconds=.95) {
  const {s,pose,leg,hits,hit}=flightFixture();
  const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
  const shot={x:x-(25-speed)*seconds,y,z:pose.z+1,vx:25,vy:0,vz:0,age:0};
  const live=[{...pose,kind:"creature",x:pose.x-14,distance:14}];
  const stride={vx:speed,vy:0};
  const turn=(side,shots=[shot])=>dodgeTurn(s,pose,leg,live,stride,shots,side);
  return {s,pose,leg,hits,hit,x,y,shot,live,stride,turn};
}

test("launch observations use only live visual data and clear on impact, departure, replacement or expiry",()=>{
  const s={entityIsProjectile:g=>g!==2,entityProjectileHasGravity:g=>g===4};
  const u={kind:1,guid:1,landblockId:0x3212003c,x:189,y:12,z:4,vx:25,vy:0,vz:0};
  const send=(more={},at=5000)=>observeMotion(s,{...u,...more},at);
  for (const bad of [{guid:2},{guid:0},{vx:0},{x:NaN},{vy:Infinity},{z:undefined},
      {physicsTranslucency:1},{landblockId:0},{landblockId:0x32120108}]) {
    send(bad);
    assert.equal(recentFlights(s,5100),undefined);
  }
  send();
  const p=recentFlights(s,5500)[0];
  assert.deepEqual(p,{x:0x32*192+189,y:0x12*192+12,z:4,vx:25,vy:0,vz:0,age:.5,now:5000,gravity:false});
  assert.equal(recentFlights({},5600),undefined);
  for (const clear of [{kind:4,vx:0},{kind:2},{vx:0}]) {
    send();send(clear,5300);
    assert.equal(recentFlights(s,5500),undefined);
  }
  send();
  assert.equal(recentFlights(s,7001),undefined);
  send();
  assert.equal(recentFlights(s,4999),undefined);
  for (let guid=3;guid<=11;guid++) send({guid});
  assert.equal(recentFlights(s,6000).length,8);
  assert.ok(recentFlights(s,6000)[0].gravity);
  forgetFlights(s);
  assert.equal(recentFlights(s,6200),undefined);
  s.entityIsProjectile=()=>{throw Error("scene unavailable");};
  send();
  assert.equal(recentFlights(s,6000),undefined);
});

test("a predicted crossing behind a moving player permits an alternating diagonal across a seam and back",()=>{
  assert.equal(flightScene(12,.48).turn()?.reason,"clearance");
  for (const [speed,time] of [[4,1.4],[6,.95],[9,.65],[12,.6]]) {
    const {x,y,turn,shot}=flightScene(speed,time);
    for (const side of [undefined,1,-1]) {
      const result=turn(side);
      assert.equal(result?.side,side===1?-1:1,JSON.stringify({speed,time,result}));
      assert.equal(result.etaMs,Math.round(time*1000));
      const [mid,end]=result.via;
      assert.equal(mid.lb>>>16,0x3312);
      assert.ok(mid.dodgeStep && end.dodgeStep);
      assert.deepEqual(worldXY(mid.lb,mid.x,mid.y),[x+5,y+2.25*result.side]);
      assert.deepEqual(worldXY(end.lb,end.x,end.y),[x+10,y]);
    }
    shot.y+=.5;
    assert.equal(turn(-1).side,-1);
    shot.y-=1;
    assert.equal(turn(1).side,1);
    assert.equal(turn(1,[shot,{...shot,y:y+.5}]).reason,"clearance");
    shot.y=y;
    shot.gravity=true;
    shot.vz=4.9*time;
    assert.equal(turn().side,1);
  }
});

test("a retreat stays straight for receding, high, late or harmless shots and unsafe ground",()=>{
  for (const kind of ["away","passing","high","late","contact","crowd","portal","indoor","door",
      "turn","ground","hole","unknown","broken","wall","missing","blocked left","blocked right",
      "blocked return","invalid pose","slow","wrong heading","short","overhead","no hint","expired"]) {
    const {s,pose,leg,live,x,y,shot,stride,turn,hits,hit}=flightScene();
    if (kind==="away") shot.vx*=-1;
    if (kind==="passing") shot.y+=4;
    if (kind==="high") shot.z+=8;
    if (kind==="overhead") shot.vz=11;
    if (kind==="late") shot.x=x-2;
    if (kind==="expired") shot.age=1;
    if (kind==="contact") live[0].distance=3;
    if (kind==="crowd") Object.assign(live[0],{x:pose.x+11,distance:11});
    if (kind==="portal") live.push({...pose,kind:"portal",x:pose.x+5});
    if (kind==="indoor") leg.lb=0x32120101;
    if (kind==="invalid pose") pose.cellResolved=false;
    if (kind==="turn") leg.escapeStep=true;
    if (kind==="door") leg.door=true;
    if (kind==="ground") s.terrainHeightAt=()=>4;
    if (kind==="hole") s.terrainHeightAt=x1=>Math.abs(x1-x-2.5)<.1?1:5;
    if (kind==="unknown") s.terrainHeightAt=()=>NaN;
    if (kind==="broken") s.sweepSphereAgainstObjects=()=>{throw Error("lost");};
    if (kind==="missing") delete s.sweepSphereAgainstStatics;
    if (kind==="wall") s.sweepSphereAgainstBuildingMesh=()=>hit();
    if (kind==="blocked return") s.sweepSphereAgainstObjects=x1=>x1>x+4?hit():null;
    if (kind==="blocked left") s.sweepSphereAgainstEntities=(a,b,h,u,v)=>v>y?hit():null;
    if (kind==="blocked right") s.sweepSphereAgainstEntities=(a,b,h,u,v)=>v<y?hit():null;
    if (kind==="slow") stride.vx=.5;
    if (kind==="wrong heading") stride.vy=8;
    if (kind==="short") leg.x=6;
    const r=turn(kind==="blocked right"?1:-1,kind==="no hint"?[]:[shot]);
    const expected=kind==="blocked left"?-1:kind==="blocked right"?1:undefined;
    assert.equal(r?.side,expected,kind);
    assert.equal(hits.made,hits.freed,kind);
  }
});


test("during recovery an optional pursuit does not run toward a harder bystander",()=>{
  for (const mode of ["close behind","ahead","wide","moving away","ready","locked","attacked","in reach"]) {
    const d=mode==="in reach"?3:12;
    const rows={1:{name:"1",wcid:77,flags:20,distance:d,level:24},
      2:{name:"2",wcid:78,flags:20,distance:43,level:52}};
    const {combat,h,step,now,pose,c}=freeExplorer(mode==="ready"?0:6,rows);
    h.TryGetObjectPosition=g=>g===1?{...pose,x:pose.x+d}:
      {...pose,x:pose.x+(mode==="moving away"?-43:mode==="close behind"?54:43),
        y:pose.y+(mode==="wide"?55:10)};
    if (mode==="locked") combat.locked=1;
    if (mode==="attacked") combat.attacker=1;
    step(now);
    assert.equal(combat.allowTarget(1,d),!["close behind","ahead"].includes(mode),mode);
    if (mode==="ahead") assert.notEqual(c.goal?.guid,1);
    c.detach();
  }
});

test("the last personal exchange records fresh channels, impacts and health independently without names",()=>{
  const rows={1:{name:"Witness",wcid:54,flags:20,distance:8,level:15}};
  const {c,tick,combat,h}=scene(rows);
  const {event,lastExchange,reset}=c.encounters;
  assert.deepEqual(lastExchange(),{});
  tick(2000);
  combat.locked=1;
  for (let i=0;i<12;i++) event({kind:K.COMBAT_EVENT,text:JSON.stringify({
    type:"evadedAttacker",attackerName:"Witness"})});
  event({kind:K.CHAT_RECEIVED,u32b:3,text:"Witness burns you for 9 points with heat."});
  event({kind:K.CHAT_RECEIVED,u32b:7,text:"Other burns you for 9 points with heat."});
  event({kind:K.VITAL_HEALTH,f32:100,u32:91,u32b:100});
  event({kind:K.COMBAT_EVENT,text:JSON.stringify({
    type:"damageTaken",attackerName:"Witness",damage:45,criticalHit:true})});
  c.now+=400;
  const summary=lastExchange();
  assert.equal(summary.incoming.length,8);
  assert.deepEqual(summary.incoming.at(-2),{mode:"magic",outcome:"hit",damage:9,agoMs:400});
  assert.deepEqual(summary.incoming.at(-1),{mode:"physical",outcome:"hit",damage:45,critical:true,locked:true,agoMs:400});
  assert.deepEqual(summary.lastDrop,{before:100,after:91,agoMs:400});
  assert.doesNotMatch(JSON.stringify(summary),/witness|other|burns|wcid|guid/i);
  c.now+=6000;
  assert.deepEqual(lastExchange(),{});
  h.s={entityIsProjectile:()=>true};
  observeMotion(h.s,{kind:1,guid:7,landblockId:h.snap.pose.objCellId,x:5,y:10,z:2,vx:10,vy:0,vz:0});
  assert.ok(recentFlights(h.s));
  event({kind:K.CHAT_RECEIVED,u32b:7,text:"Other burns you for 9 points with heat."});
  reset();
  assert.equal(recentFlights(h.s),undefined);
  assert.deepEqual(lastExchange(),{});
});

test("the escape router keeps the same destination through a visible launch and releases stalled turns",()=>{
  for (const mode of ["normal","stalled","busy","no shot","death","unverified","no progress"]) {
    const rows={1:{name:"1",flags:20,wcid:119,level:15,distance:8}};
    const {combat,c,h,events,step}=scene(rows,[],undefined,undefined,true);
    const {s}=flightFixture();
    const {router}=c.bot, pose=h.snap.pose, moves=[];
    pose.x=pose.y=96;
    Object.assign(s,{terrainHeightAt:()=>1,entityIsProjectile:()=>mode!=="unverified"});
    Object.assign(h,{s,TryGetPlayerPose:()=>pose,MoveToPosition:(...args)=>!!moves.push(args),
      StopCompletely:()=>{},SetMovementInput:()=>assert.fail("manual movement cancels the escape")});
    combat.locked=combat.attacker=1;
    combat.yieldForRetreat=()=>{combat.locked=0;return true;};
    c.stats.vitals[1].current=48;
    step(1000);
    const start=events.find(e=>e.type==="retreat");
    assert.equal(start?.nearby,1,mode);
    assert.ok(start.cause);
    assert.equal(router.state,"WALK",JSON.stringify(events.slice(-4)));
    const [leg]=router.route,goal=c.goal,original=router.route.slice();
    const [x,y]=worldXY(pose.objCellId,pose.x,pose.y),[tx,ty]=worldXY(leg.lb,leg.x,leg.y);
    const d=Math.hypot(tx-x,ty-y),ux=(tx-x)/d,uy=(ty-y)/d;
    assert.ok(d>18);
    if (mode!=="no progress") {pose.x+=3*ux;pose.y+=3*uy;}
    const origin=worldToOutdoorCell(x-15*ux,y-15*uy,2);
    h.TryGetObjectPosition=()=>({...pose,x:pose.x-12*ux,y:pose.y-12*uy});
    if (mode!=="no shot") observeMotion(s,{kind:1,guid:9,landblockId:origin.lb,x:origin.x,y:origin.y,z:2,
      vx:25*ux,vy:25*uy,vz:0});
    if (mode==="busy") h.GetBusyState=()=>true;
    step(1500);
    const moved=["normal","stalled","death"].includes(mode);
    assert.equal(events.filter(e=>e.type==="escape-dodge").length,moved?1:0,
      mode+JSON.stringify({r:c.flightSummary(),last:events.slice(-2)}));
    assert.equal(c.goal,goal);
    assert.deepEqual(router.route.slice(moved?2:0),original);
    if (!moved) continue;
    const [mid,end]=router.route;
    assert.ok(mid.dodgeStep && end.dodgeStep);
    assert.equal(moves.length,2);
    assert.equal(c.flightSummary().flight.turns,1);
    if (mode==="death") {
      c.died();
      assert.deepEqual(c.flightSummary(),{});
      assert.equal(recentFlights(s),undefined);
      assert.equal(router.state,"IDLE");
    } else if (mode==="stalled") {
      step(2000);step(2500);step(3000);
      assert.deepEqual(router.route,original);
      assert.equal(c.flightSummary().flight.stalled,true);
    } else {
      for (const [p,t] of [[mid,2400],[end,3300]]) {
        Object.assign(pose,{objCellId:p.lb,x:p.x,y:p.y});
        router.tick();
        step(t);
      }
      assert.equal(router.route[router.leg],leg);
      assert.equal(moves.length,4);
      assert.equal(c.flightSummary().flight.maxSideCm,225);
    }
    assert.equal(events.filter(e=>e.type==="error").length,0);
  }
});


test("only a brief interruption before the personal death notice can retain the last contact",t=>{
  let now=10000;
  t.mock.method(Date,"now",()=>now);
  for (const mode of ["active","immediate","held","login","recovered","arrival","old"]) {
    const f=assessmentFixture({});
    const {bot}=f.c;
    f.c.detach();
    let tick,event;
    bot.kernel.status={looted:0}; bot.kernel.aux.slots=[];
    const sheet={...f.c.stats,level:7,totalXp:727,unspentXp:80};
    Object.assign(bot.host,{onTick:fn=>tick=fn,onEvent:fn=>event=fn,GetPlayerId:()=>98,
      TryGetPlayerStats:()=>sheet,GetBusyState:()=>0,TryGetPackRoom:()=>({freeItemSlots:32}),
      GetCurrentCombatMode:()=>1});
    const c=installController(bot,{seed:123});
    if (mode!=="login") tick();
    event({kind:K.CHAT_RECEIVED,u32b:7,text:"Other burns you for 9 points with heat."});
    event({kind:K.VITAL_HEALTH,f32:9,u32:0,u32b:100});
    event({kind:K.DEATH,u32:49});
    if (mode!=="active") {
      sheet.vitals[1].current=0; now+=550; tick();
      if (mode==="arrival") event({kind:K.TELEPORT_ARRIVED,u32:0x32120004});
      if (mode==="held") {now+=550; tick();}
      if (mode==="recovered") {sheet.vitals[1].current=95; now+=550; tick();}
      if (mode==="old") now+=1800;
    }
    event({kind:K.DEATH,u32:98});
    const deaths=c.sample().events.filter(e=>e.type==="death");
    assert.equal(deaths.length,1,mode);
    const evidence=["active","immediate","held"].includes(mode);
    assert.equal(deaths[0].lastDrop?.before,evidence?9:undefined,mode);
    assert.equal(deaths[0].incoming?.[0].mode,evidence?"magic":undefined,mode);
    assert.doesNotMatch(JSON.stringify(deaths),/other|burns/i);
    c.dispose();
    now+=10000;
  }
});

test("a late facing can finish one stalled escape hop only on the same safe step",()=>{
  for (const noTurn of [false,true]) for (const kind of ["aligned","late","never","busy","wall","low","moved",
      "lost","air","cooldown","refused","other step","ceiling","attacker"]) {
    const {c,h,combat,events,step,memory}=scene({1:{name:"1",flags:20,wcid:655,level:46,distance:2}});
    const {s,hit,hits}=flightFixture(),pose=h.snap.pose,jumps=[];
    s.terrainHeightAt=()=>1;
    s.canJumpNow=()=>true;
    Object.assign(h,{s,TryGetBurden:()=>90,Jump:n=>{jumps.push(n);return kind!=="refused";}});
    combat.attacker=1;
    c.stats.vitals[1].current=45;
    step(1000);step(2500);
    if (!noTurn) step(4000);
    const route=c.bot.router.route,leg=route[0];
    const a=Math.atan2(leg.y-pose.y,leg.x-pose.x);
    let aligned=false;
    h.TryGetPlayerPoseLive=()=>({...pose,isOnGround:!aligned || kind!=="air",landblockId:pose.objCellId,
      heading:a-Math.PI/2+(aligned?0:.7)});
    if (noTurn) s.sweepSphereAgainstStatics=(x,y,z,u,v)=>Math.cos(Math.atan2(v-y,u-x)-a)<.99?hit():undefined;
    const at=noTurn?4000:5500;
    step(at);
    assert.equal(jumps.length,0);
    assert.equal(events.filter(e=>e.type==="escape-hop" && e.turning).length,1,kind);
    if (kind==="busy") h.GetBusyState=()=>true;
    if (kind==="low") c.stats.vitals[3].current=25;
    if (kind==="wall") s.sweepSphereAgainstBuildingMesh=()=>hit();
    if (kind==="ceiling") s.sweepSphereAgainstBuildingMesh=(x,y,z)=>z>2.7?hit():undefined;
    if (kind==="attacker") s.sweepSphereAgainstEntities=()=>hit();
    if (kind==="moved") pose.x+=1;
    if (kind==="lost") combat.attacker=undefined;
    if (kind==="other step") c.bot.router.route=[{...leg},...route.slice(1)];
    if (kind==="cooldown") memory.cooldown.flightHop=at+3000;
    step(at+500);
    aligned=kind!=="never";
    step(at+(kind==="late"?2000:1000));
    step(at+2250);
    const tried=["aligned","refused"].includes(kind);
    assert.deepEqual(jumps,tried?[.01]:[],kind);
    if (tried) {
      const sent=events.find(e=>e.type==="escape-hop" && e.clear);
      assert.equal(sent.alignedMs,1000);
      assert.equal(sent.sent,kind!=="refused");
      assert.equal(!!sent.noTurn,noTurn);
      assert.equal(memory.cooldown.flightHop,at+121000);
    }
    assert.equal(hits.made,hits.freed);
    assert.equal(events.filter(e=>e.type==="error").length,0);
  }
});

test("only fresh progress inside the original finish forecast can bridge a measured attack interval",()=>{
  for (const mode of ["gap","lost strike","lost reply","unchanged","hurt","joins","off pace",
      "deadline","late bar","fast","fast reply","switched"]) {
    const {actor,rows,tick,events,retreated,c,strike,avoid,wound,combat}=lateExchange(
      mode==="late bar"?"end":"strong");
    const window=events.find(e=>e.type==="fight-progress");
    assert.ok(window,mode);
    if (mode==="switched") combat.mode=4;
    if (mode==="hurt") wound();
    if (mode==="joins") rows[2]={name:"Other",distance:9,level:12,flags:20,wcid:724};
    if (mode==="fast") for(let i=0;i<24;i++) strike();
    if (mode==="fast reply") for(let i=0;i<20;i++) avoid();
    if (mode!=="unchanged") actor.health=.24;
    tick(37700);
    if (["lost reply","fast reply","off pace","deadline"].includes(mode)) strike();
    tick(mode==="fast"?39900:39200);
    const through=["gap","lost strike","lost reply","fast reply","off pace","deadline"];
    assert.equal(!retreated(),through.includes(mode),mode);
    if (mode==="lost strike") {avoid();tick(40000);}
    if (mode==="lost reply" || mode==="fast reply") {
      strike(); actor.health=.20;
      tick(41600);
      assert.equal(retreated(),mode==="fast reply",mode);
      if (!retreated()) {strike();tick(42600);}
    }
    if (mode==="off pace" || mode==="deadline") {
      for(let now=41200;now<57000;now+=2000) {
        strike();avoid();actor.health=mode==="deadline"?actor.health*.7:actor.health-.001;
        tick(now);
        assert.equal(retreated(),false,mode);
      }
      if (mode==="off pace") {avoid();actor.health-=.001;tick(59300);}
      else {strike();avoid();actor.health=.001;tick(36200+window.extra);}
    }
    assert.equal(retreated(),mode!=="gap",mode);
    assert.equal(events.filter(e=>e.type==="fight-progress").length,1);
    assert.ok(c.now<=61000);
  }
});

test("only a recovering free scout can steer a short clear leg toward a current distant search",()=>{
  for (const mode of ["normal","full","mild","reserves","no recovery","gap","expense","hit","enemy",
      "portal","loss","cooldown","tired","near","inactive","hurt","stale","no recall","denied","quest",
      "pressure","falling","unresolved","unsafe","weak","early"]) {
    const f=searchField(mode==="mild"?5:0,mode==="near"?128:450);
    const {step,c,view,key,now,rows,h,memory:m,events,calls,pose}=f;
    if (mode!=="inactive") {
      step(now);
      assert.equal(c.goal?.frontier?.entrance,key,mode);
      c.finish("success");
    }
    const health=c.stats.vitals[1],stam=c.stats.vitals[3];
    health.current=mode==="full"?100:mode==="hurt"?88:93;
    stam.current=mode==="tired"?49:mode==="reserves"?68:56;
    const at=now+(mode==="stale"?100000:0);
    for (let i=1;i<=9;i++) {
      if (mode==="gap" && i>=6 && i<9) continue;
      if (mode==="early" && i<7) continue;
      if (i===5 && mode!=="no recovery") stam.current+=2;
      if (i===7 && mode==="falling") stam.current--;
      if (i===7 && mode==="hit") health.current--;
      if (mode==="pressure" && i===8) f.combat.attacker=7;
      else f.combat.attacker=0;
      if (mode==="unresolved" && i===7) pose.cellResolved=false;
      else pose.cellResolved=true;
      view(at+i*1000);
    }
    if (mode==="loss") m.lossAt=at+500;
    if (mode==="expense") m.cooldown[key]=at+90000;
    if (mode==="enemy") rows[5]={flags:20,wcid:323,level:11,distance:39,name:"5"};
    if (mode==="portal") f.visible(14);
    if (mode==="weak") c.pack=()=>({kitUses:3,free:10});
    if (mode==="unsafe") m.danger[tile(pose)]=at+30000;
    if (mode==="cooldown") m.cooldown.portal=at+30000;
    if (mode==="no recall") h.RecallToLifestone=undefined;
    if (mode==="denied") m.portalDenials={[key]:{at}};
    if (mode==="quest") m.portalFacts[key].requiresQuest=true;
    step(at+10000);
    const keep=["normal","full","mild","reserves"].includes(mode),g=c.goal;
    assert.equal(g?.frontier?.entrance,keep?key:undefined,mode);
    assert.equal(!!g?.frontier?.continuing,keep,mode);
    if (keep) {
      assert.equal(g.kind,"scout");
      assert.ok(g.distance<=54.01 && g.x<pose.x && !g.narrow);
      assert.equal(g.guid,undefined);
    }
    assert.equal(events.filter(e=>e.type==="entrance-search").length,mode==="inactive"?0:1);
    assert.deepEqual(calls,[],mode);
    c.detach();
  }
});

test("an entrance search measures actual distance during a fight and charges the full trip even after a defence",()=>{
  for (const mode of ["progress","small steps","fighting","stationary","circling","late","unresolved",
      "attacker lost","old reading","not defending","quiet","long gap","stale","budget","danger"]) {
    const f=searchField(), {step,pose,c,now,key,events}=f;
    step(now);
    const v=c.voyages;
    assert.equal(c.goal?.frontier?.entrance,key,mode);
    c.finish("success");
    const sight=(dt,d,defended=true)=>{
      c.now=now+dt;
      const foe=defended && mode!=="not defending" ? {at:c.now-(mode==="old reading"?500:0),distance:4,
        kind:"creature",guid:92,wcid:832} : undefined;
      v.observe({...pose,x:pose.x-d,cellResolved:mode!=="unresolved"},.94,.77,mode==="quiet",false,foe);
    };
    const seek=dt=>{
      c.now=now+dt;
      return v.direction(pose,[],c.interactions.model.eligibleOpening);
    };
    if (["progress","circling","late","unresolved","small steps"].includes(mode)) {
      sight(30000,mode==="small steps"?10:mode==="circling"?17:41,false);
      if (mode==="small steps") sight(45000,20,false);
      if (mode==="circling") {sight(41000,0,false);sight(74000,17,false);}
      sight(79000,0,false);
    } else if (mode==="long gap") {sight(2000,0);sight(75000,0);}
    else if (mode!=="stationary") {
      for (let t=1000;t<=(mode==="budget"?598000:70000);t+=1000) sight(t,0,mode!=="attacker lost" || t===1000);
    }
    const end=mode==="budget"?600000:mode==="late"?121000:mode==="stale"?160000:100000;
    const keep=["progress","small steps","fighting","danger"].includes(mode);
    assert.equal(seek(end)?.key,keep?key:undefined,mode);
    if (mode==="danger") v.caution(false);
    else if (keep) assert.equal(seek(175000),undefined);
    const stop=events.find(e=>e.type==="entrance-search-end");
    assert.equal(stop.reason,mode==="danger"?"danger":"stalled");
    assert.equal(stop.duration,keep && mode!=="danger"?175000:end);
    const moved=mode==="progress" || mode==="late"?41:mode==="circling"?17:mode==="small steps"?20:0;
    assert.ok(Math.abs(stop.closest-(450-moved))<=1,mode);
    assert.equal(stop.combatMs,mode==="budget"?597000:["danger","stale","fighting"].includes(mode)?69000:undefined,mode);
    c.detach();
  }
});

test("the travel margin follows remaining distance only on the same paid return with real progress",()=>{
  for (const mode of ["close","far","twice","huge","turn back","flat","unknown","entered","expired","unseen",
      "blocked","denied","stronger field","risky","no earlier earnings","alternate","death","unpriced"]) {
    const {c,pose,record,key,memory:m,now,visit,track,prior,events}=moderateReturn(),v=c.voyages;
    c.lastPenalty=m.vitae=2;
    c.now=now-300000;
    v.arrived(null,pose.objCellId);
    v.observe(pose,1,1,true);
    visit.xp=mode==="huge"?72000000:mode==="twice"?144000:72000;
    c.now=now;
    const leg=v.direction(pose,track,c.interactions.model.eligibleOpening);
    assert.equal(leg?.key,key,mode);
    const walk=mode==="entered"?0:40000;
    const price=destination(m.expeditions[key],now+78000,walk).value;
    // Four separated equal buckets have a supported rate of two
    // payments per five minutes. Keep it within the old margin.
    const gain=Math.round(price/(mode==="stronger field"?.95:1.065)/24);
    if (mode!=="no earlier earnings") for (const dt of [1000,20000,39000,58000]) {
      c.now=now+dt;
      v.paid({pose,wcid:88,gain});
    }
    const from=worldXY(record.objCellId,record.x,record.y);
    function stand(metres,t) {
      const p=worldToOutdoorCell(from[0]+metres,from[1],1);
      Object.assign(pose,p,{objCellId:p.lb});
      c.now=now+t;
      v.observe(pose,1,1,true);
    }
    stand(mode==="far"?510:mode==="flat"?595:mode==="entered"?4:120,65000);
    c.now=now+78000;
    if (mode==="turn back") stand(570,78000);
    if (mode==="unseen") pose.cellResolved=false;
    if (mode==="unknown") pose.objCellId=0;
    if (mode==="expired") c.now=now+160000;
    if (mode==="denied") m.portalDenials={[key]:{at:c.now}};
    if (mode==="blocked") m.danger[prior.cell]=c.now+15000;
    if (mode==="death") m.recentDeaths.push(c.now-10000);
    if (mode==="risky") c.lastPenalty=m.vitae=7;
    if (mode==="unpriced") v.caution(false);
    if (mode==="alternate") {
      const id="portal:720:"+tile(record);
      m.portals[id]={...prior,wcid:720};
      m.portalFacts[id]={wcid:720,at:now};
      assert.equal(v.repeatable(id,record,walk),false);
    }
    const expected=["close","twice","huge","entered","no earlier earnings","alternate"].includes(mode);
    if (mode==="denied") assert.ok(!v.returning(pose,track),mode);
    else assert.equal(v.repeatable(key,record,walk),expected,mode);
    if (mode==="close") {
      const moved=track.map(r=>({...r,at:r.at+78000}));
      for(let i=0;i<3;i++) assert.equal(v.direction(pose,moved,()=>false)?.key,key);
      const changes=events.filter(e=>e.type==="entrance-pace");
      assert.equal(changes.length,1);
      assert.ok(changes[0].value>changes[0].required && changes[0].value<1.15*changes[0].field);
    }
    assert.equal(m.expeditions[key].history.xp,visit.xp);
    assert.equal(m.expeditions[key].history.n,1);
    c.detach();
  }
});

import { confirmHome, newHome } from "../rynth/cybernetic/player_field.js";

test("a lifestone can take movement from pursuit or retreat and keep it through the personal receipt",()=>{
  for (const mode of ["engaged","retreat","arriving","death","hold","refused","busy","mode switch"]) {
    const {h,c,rows,step,combat,calls,confirm,memory:m,event}=stoneScene(42);
    const marker=rows[7];
    delete rows[7];
    rows[3]={flags:20,name:"3",wcid:371,distance:4,level:58};
    combat.attacker=3;
    const old=m.sanctuary={...h.snap.pose,x:126,wcid:marker.wcid,at:799500};
    m.lossAt=798000;
    m.danger[tile(h.snap.pose)]=905000;
    c.stats.vitals[1].current=19;
    c.stats.vitals[3].current=7;
    h.TryGetVitae=()=>.65;
    let released=0, peaceful=false, changes=0, waiting=mode==="busy";
    if (mode==="retreat") step(800000);
    if (mode==="engaged") {
      combat.locked=3;
      combat.yieldForRetreat=guid=>{assert.equal(guid,3);released++;combat.locked=0;return true;};
    }
    if (mode==="mode switch") {
      h.GetCurrentCombatMode=()=>peaceful?1:2;
      h.ChangeCombatMode=v=>{assert.equal(v,1);changes++;};
    }
    rows[7]=marker;
    h.GetBusyState=()=>waiting;
    step(800600);
    const slot=c.bot.kernel.aux.slots[0];
    assert.equal(slot.rank(),"beforeCombatPinned",mode);
    assert.equal(slot.wants({lootPinned:true,buffPinned:true}),true,mode);
    assert.equal(c.goal?.kind,"attune",mode);
    assert.equal(c.goal.underAttack,true);
    assert.equal(c.goal.nearby,1);
    assert.equal(combat.allowTarget(3,4),false);
    assert.equal(released,Number(mode==="engaged"));
    assert.equal(changes,Number(mode==="mode switch"));
    waiting=false;
    peaceful=true;
    step(801200);
    assert.equal(c.bot.router.state,"WALK",mode);
    assert.equal(c.bot.router.route.at(-1).arriveM,1.1);
    assert.deepEqual(calls,[]);
    h.snap.pose.x+=40; marker.distance=2;
    step(807000);
    assert.deepEqual(calls,[["use",7]],mode);
    assert.equal(m.sanctuary,old);
    step(810000);
    assert.deepEqual(calls,[["use",7]],mode);
    if (mode==="arriving") c.arrived(h.snap.pose.objCellId);
    if (mode==="death") event({kind:K.DEATH,u32:91});
    if (mode==="hold") m.pending.interrupted=true;
    if (mode==="refused") event({kind:K.USE_FAILED,u32:123});
    confirm();
    step(813000);
    const landed=["retreat","engaged","busy","mode switch"].includes(mode);
    assert.equal(m.sanctuary===old,!landed,mode);
    if (landed) {
      assert.equal(m.sanctuary.x,52);
      assert.equal(m.previousHomes.length,1);
      assert.equal(newHome(m,old),false);
    } else assert.equal(m.previousHomes,undefined);
    c.dispose();
  }
});

test("a lifestone walk rechecks a near stop and can make just one precise finish",()=>{
  for (const mode of ["coast","late","failed","stuck","gone","far","cooldown","changed","denied"]) {
    const {c,h,rows,step,calls,confirm,memory:m}=stoneScene(36);
    const router=c.bot.router;
    step(800000);
    assert.equal(router.route.at(-1).arriveM,1.1);
    const setDistance=d=>{h.snap.pose.x=46-d;rows[7].distance=d;};
    router.state=mode==="failed"?"FAILED":"DONE";
    setDistance(mode==="far"?7:3.1);
    step(804100);
    assert.deepEqual(calls,[]);
    if (mode==="far") {
      assert.equal(c.goal,undefined);
      c.dispose();
      continue;
    }
    assert.equal(c.goal.kind,"attune",mode);
    if (mode!=="coast") {
      step(805200);
      assert.equal(router.state,"WALK");
      assert.equal(router.route.length,1);
      assert.equal(router.route[0].localStep,true);
      assert.equal(router.route[0].x,46);
      router.state="DONE";
    }
    if (mode==="gone") delete rows[7];
    else if (mode==="changed") rows[7].wcid++;
    else if (mode!=="stuck") setDistance(1.4);
    if (mode==="cooldown" || mode==="denied") h.CanUseObject=()=>false;
    step(mode==="coast"?804700:805800);
    if (mode==="cooldown" || mode==="denied") {
      assert.deepEqual(calls,[]);
      if (mode==="cooldown") h.CanUseObject=()=>true;
      step(mode==="cooldown"?806400:807400);
    }
    const reached=["coast","late","failed","cooldown"].includes(mode);
    assert.equal(calls.length,Number(reached),mode);
    if (reached) {
      assert.deepEqual(calls,[["use",7]]);
      confirm();
      step(810100);
      assert.equal(m.sanctuary.x,46);
    } else {
      assert.equal(c.goal,undefined,mode);
      assert.equal(m.sanctuary,undefined);
    }
    c.dispose();
  }
});

test("a missing stone must reappear for a new decision and pass another identity check at use",()=>{
  for (const mode of ["returns","moved","replaced","hidden","player","closed"]) {
    const {step,h,c,calls,rows,memory:m}=stoneScene(29);
    step(800000);
    const p=rows[7];
    delete rows[7];
    step(801500);
    assert.equal(c.goal,undefined);
    h.snap.pose.x+=27;
    rows[7]=p; p.distance=2;
    step(802000);
    assert.deepEqual(calls,[]);
    let n=0;
    const position=h.TryGetObjectPosition;
    h.TryGetObjectPosition=g=>{
      const q=position(g);
      if (g===7 && ++n===2) {
        if (mode==="moved") q.x+=8;
        if (mode==="replaced") p.wcid++;
        if (mode==="hidden") p.flags|=128;
        if (mode==="player") p.player=true;
        if (mode==="closed") return null;
      }
      return q;
    };
    step(803100);
    assert.equal(calls.length,Number(mode==="returns"),mode);
    assert.equal(m.sanctuary,undefined,mode);
    c.dispose();
  }
});

test("new homes carry a bounded direction across respawn without revisiting a recent binding",()=>{
  const {m,pose,now}=openMargins();
  for (let i=0;i<20;i++) {
    const stone={...pose,objCellId:pose.objCellId+65536*i,guid:3999+i};
    assert.ok(newHome(m,stone));
    const old=m.sanctuary;
    const advanced=confirmHome(m,stone,111,now+6000*i);
    assert.equal(advanced,i===0?undefined:192);
    assert.equal(m.sanctuary.guid,undefined);
    assert.equal(newHome(m,{...stone,guid:840}),false);
    const reload=JSON.parse(JSON.stringify(m));
    if (old) {
      assert.equal(newHome(reload,{...old,wcid:555}),false);
      assert.ok(reload.previousHomes.every(p=>Object.keys(p).sort().join(",")==="objCellId,x,y,z"));
      assert.equal(reload.previousHomes.length,Math.min(i,8));
    }
  }
});

test("free scouts continue the last bind direction, while earnings, real leads and obstructions remain distinct",()=>{
  for (const mode of ["away","fresh","first","paid","entrance","unsafe","alternate","hunt","free","supplies"]) {
    const {m,pose,now,north,south,place}=openMargins();
    confirmHome(m,{...pose,objCellId:pose.objCellId-65536*4},612,now-720000);
    if (!["away","first","free"].includes(mode)) confirmHome(m,pose,612,now-7000);
    if (mode==="first") m.sanctuary={...pose,at:now-6000,wcid:612};
    if (mode==="paid") {place(-32,-70);place(32,-70);}
    if (mode==="unsafe") north.hazard=true;
    const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
    const lead=["entrance","supplies"].includes(mode)?{key:"seen",x,y:y-490,supplier:mode==="supplies"}:undefined;
    const intent=["hunt","free"].includes(mode)?{mode}:undefined;
    const choose=frontierChoice(south,[south,north],m,pose,now,g=>mode!=="alternate" || g!==north,
      lead,s=>s.level,[],{intent});
    const moved=["away","fresh","free"].includes(mode);
    assert.equal(choose,moved?north:south,mode);
    if (moved) assert.ok(choose.frontier.outward>0);
    if (lead) assert.equal(choose.frontier.outward,undefined);
    assert.equal(m.discovery.blocks.count,9);
  }
});

test("only a confirmed home change retires the old outing return, preserving deliberate outward leads",()=>{
  for (const mode of ["return","explore","directed","unconfirmed","rejected"]) {
    const {c,step,h,event,confirm,memory:m}=stoneScene();
    const t=m.discovery.outing={home:{...h.snap.pose,x:180},start:790000,mean:120,kills:0,total:0,
      rate:.03,radius:450,peak:155,back:mode==="return",outbound:90000,duration:175000};
    if (mode==="directed") t.toward={...h.snap.pose,x:87};
    step(800000);
    assert.equal(m.pending?.kind,"attune");
    assert.equal(m.discovery.outing,t);
    if (mode==="rejected") event({kind:K.USE_FAILED,u32:239});
    if (mode!=="unconfirmed") confirm();
    step(806100);
    if (mode==="directed") {
      assert.equal(m.discovery.outing,t);
      assert.equal(t.movedHome,true);
      assert.deepEqual(t.toward,{...h.snap.pose,x:87});
      t.unsafe=true;
      assert.equal(c.interactions.model.outing(null,false,true),undefined);
      assert.equal(m.discovery.outing,undefined);
    } else if (mode==="unconfirmed" || mode==="rejected") {
      assert.equal(m.sanctuary,undefined,mode);
      assert.equal(m.discovery.outing,t,mode);
      assert.equal(t.movedHome,undefined);
    } else {
      assert.ok(m.sanctuary);
      assert.equal(m.discovery.outing,undefined);
    }
    c.dispose();
  }
});

test("similar open sectors can break a tie away from home without manufacturing unexplored ground",()=>{
  const {pose,m,now}=openMargins();
  confirmHome(m,{...pose,objCellId:pose.objCellId-65536*7},51,now-300000);
  const blocks=m.discovery.blocks, before=JSON.stringify(blocks);
  const heading=openHeading(blocks,pose,-Math.PI/2,undefined,m);
  assert.ok(Math.sin(heading)>.8);
  assert.equal(JSON.stringify(blocks),before);
  const full={count:255*255,words:Array(2048).fill(0xffffffff)};
  assert.equal(openHeading(full,pose,heading,undefined,m),undefined);
  assert.equal(openHeading({...blocks,count:1},pose,heading,undefined,m),undefined);
});

test("a lifestone behind a portal requires a verified route around it, even under fire",()=>{
  for (const mode of ["clear","overlap","missing"]) {
    const {h,c,combat,rows,step,calls,memory:m}=stoneScene(39);
    const {pose}=h.snap, {router}=c.bot;
    Object.assign(pose,{x:80,y:80});
    const {s}=flightFixture();
    s.terrainHeightAt=()=>pose.z;
    if (mode!=="missing") h.s=s;
    rows[51]={flags:0x40000,itemType:65536,wcid:881,distance:mode==="overlap"?38:19};
    combat.attacker=6;
    step(800000);
    assert.equal(c.goal?.kind==="attune",mode==="clear",mode);
    if (mode==="clear") {
      const disks=[portalDisk(h.TryGetObjectPosition(51))];
      assert.ok(router.route.length>1);
      assert.equal(router.route.at(-1).x,119);
      assert.ok(router.route.every((leg,i)=>!crossesOpening(i?router.route[i-1]:pose,leg,disks)));
    }
    assert.deepEqual(calls,[]);
    assert.equal(m.sanctuary,undefined);
    c.dispose();
  }
});

test("damage during stalled retreats can show a trap at range only with live pressure, failed turns and confirmed care",()=>{
  for (const mode of ["distant","distant no hits","distant drift","distant far","distant gap",
      "distant indoors","distant stopped","distant never ready"]) {
    const {requests,events,memory:m,c}=blockedRetreats(mode);
    const blocked=events.filter(e=>e.type==="retreat-end" && e.blocked && e.ranged).length;
    assert.equal(requests.length,mode==="distant"?1:0,mode+" stalls "+blocked);
    if (mode==="distant") {
      assert.ok(blocked>=2);
      assert.ok(m.pending?.trapped && m.pending?.ranged);
      assert.ok(m.pending.attempts>=2 && m.pending.heals>=2);
      assert.ok(events.some(e=>e.type==="escape-turn" && e.found));
      assert.equal(c.bot.router.state,"IDLE");
    }
    c.detach();
  }
});

test("a stronger solo trial earns one fixed finish window only from fresh contact, low cost and progress",()=>{
  for (const mode of ["closing","missing bar","hit","rising","no progress","misses","late damage","switched",
      "vanished","hurt","company","no replies","expired","changed","stamina","too slow","recovery","new wounds",
      "late cost","renew","stale bar","lost lock","missing then present"]) {
    const absent=["missing bar","missing then present"].includes(mode);
    const actor={name:"39",level:38,distance:39,flags:20,wcid:775,health:absent?-1:1};
    const rows={39:actor};
    const f=paidField(0,10,rows),{c,step,tick,pose,now,combat,events}=f;
    step(now);
    assert.ok(c.goal?.challenge,mode);
    if (mode==="recovery") c.goal.challenge.recovery=3;
    pose.x+=20; actor.distance=19;
    combat.locked=39;
    const start=now+2000;
    tick(start);
    const event=data=>c.encounters.event({kind:K.COMBAT_EVENT,text:JSON.stringify(data)});
    const hit=()=>event({type:"damageDealt",defenderName:"39",damage:12});
    const avoid=()=>event({type:"evadedAttacker",attackerName:"39"});
    const wound=(damage,attackerName="39")=>event({type:"damageTaken",attackerName,damage});
    for (let i=1;i<=7;i++) {
      if (mode!=="late damage" || i<6) hit();
      if (i%2===0 && mode!=="no replies") avoid();
      if (mode==="misses" && i<6) event({type:"evadedTarget",defenderName:"39"});
      if (mode==="switched" && i===3) combat.mode=4;
      if (mode==="hit" && i===6) wound(13,"somebody else");
      if (mode==="lost lock" && i===6) combat.locked=undefined;
      if (!absent && mode!=="no progress" && (mode!=="stale bar" || i<5))
        actor.health=1-i*(mode==="too slow"?.07:.1);
      if (i===7 && mode==="stale bar") actor.health=.6;
      tick(start+i*2700);
    }
    if (mode==="changed") actor.level++;
    if (mode==="hurt") c.stats.vitals[1].current=88;
    if (mode==="stamina") c.stats.vitals[3].current=63;
    if (mode==="company") rows[40]={name:"40",level:9,distance:10,flags:20,wcid:553};
    if (mode==="rising") actor.health=.4;
    if (mode==="vanished") actor.health=-1;
    tick(start+20200);
    const progress=events.filter(e=>e.type==="trial-progress");
    const kept=["closing","missing bar","expired","renew","new wounds","late cost","missing then present"].includes(mode);
    assert.equal(progress.length,Number(kept),mode);
    if (kept) {
      assert.ok(!f.retreated(),mode);
      const {limit}=progress[0];
      assert.ok(limit>20200 && limit<=35000);
      if (absent) assert.equal(limit,26000);
      if (mode==="new wounds") c.stats.vitals[1].current=88;
      if (mode==="late cost") wound(11);
      if (mode==="missing then present") actor.health=.6;
      if (mode==="renew" || mode==="expired" || mode==="missing bar") {
        for(let t=21500;t<limit;t+=1600) {
          hit(); avoid();
          if (!absent) actor.health-=.01;
          tick(start+t);
          assert.ok(!f.retreated(),mode);
        }
        tick(start+limit);
      } else tick(start+20900);
      assert.equal(f.retreated(),mode!=="closing",mode);
      assert.equal(events.filter(e=>e.type==="trial-progress").length,1,mode);
    }
    c.detach();
  }
});

test("an active distant search and an unrelated outdoor circuit cannot both own the next walk",()=>{
  for (const mode of ["survey","return","preparation","no search","stalled","refused","old","cooling",
      "outgrown","unresolved","failed","moving","near","danger","missing","changed"]) {
    const f=mode==="return"?walkingToPaidGround():searchField();
    const {c,memory:m,pose,now,key,record,step,events,calls}=f;
    if (mode!=="no search" && mode!=="return") {
      step(now);
      assert.equal(c.goal?.frontier?.entrance,key,mode);
      c.finish("success");
    }
    const at=now+(mode==="stalled"?100000:6000);
    m.discovery.smaller={start:at-310000,at:at-500,kills:20,lower:20,high:10,total:1620};
    m.sites[tile(pose)]={...pose,at:at-500,kills:6,xp:486,level:10};
    m.metrics.lastXpMs=at-500;
    if (mode==="refused") m.portalDenials={[key]:{at}};
    if (mode==="old") m.portalFacts[key].at=at-90000000;
    if (mode==="cooling") m.cooldown.portal=at+50000;
    if (mode==="outgrown") record.max=m.level-1;
    if (mode==="unresolved") pose.cellResolved=false;
    if (mode==="failed") m.places[key]={failures:1,outcome:"blocked",at:at-1000000};
    if (mode==="moving") record.x-=75;
    if (mode==="near") Object.assign(pose,{...record,x:record.x+32});
    if (mode==="danger") m.danger[tile(record)]=at+1000;
    if (mode==="missing") delete m.discovery.openings[key];
    if (mode==="changed") m.portalFacts[key].wcid++;
    if (mode==="preparation") c.stats.vitals[3].current=72;
    const active=["survey","return","preparation"].includes(mode);
    c.now=at;
    const model=c.interactions.model;
    if (mode!=="near") assert.ok(model.canExplore(model.huntingGround()),mode);
    const started=events.filter(e=>e.type==="entrance-search").length;
    assert.equal(!!c.voyages.inTransit(pose,f.track || [],model.eligibleOpening),active,mode);
    assert.equal(events.filter(e=>e.type==="entrance-search").length,started);
    if (mode==="unresolved" || mode==="near") { c.detach(); continue; }
    step(at);
    assert.equal(!!m.discovery.outing,!active,mode);
    assert.equal(!!m.cooldown.prepareTrip,false,mode);
    if (active && mode!=="preparation") assert.equal(c.goal?.frontier?.entrance,key,mode);
    assert.deepEqual(calls,[],mode);
    c.detach();
  }
});


test("a distant scout retains a measured recovery through the stamina threshold without closing on a creature",()=>{
  for (const mode of ["crossing","healing","stamina","behind","ahead","nearby","hunt","lost stamina",
      "injury","gap","unresolved","no change","low","low health","too late","no lead","no supply"]) {
    const {step,view,key,now,rows,h,events,memory:m,c,pose,calls}=searchField();
    if (mode!=="no lead") {
      step(now);
      assert.equal(c.goal?.frontier?.entrance,key,mode);
      c.finish("success");
    }
    const health=c.stats.vitals[1],stamina=c.stats.vitals[3];
    health.current=mode==="low health"?86:92;
    stamina.current=mode==="crossing"?79:mode==="low"?62:88;
    const at=now+(mode==="too late"?91000:0);
    for (let t=1;t<=9;t++) {
      if (mode==="gap" && t>=5 && t<=7) continue;
      if (t===5 && mode!=="no change") {
        if (mode==="crossing" || mode==="stamina") stamina.current+=2;
        else health.current++;
      }
      if (t===7 && mode==="injury") health.current--;
      if (t===7 && mode==="lost stamina") stamina.current--;
      pose.cellResolved=!(mode==="unresolved" && t===7);
      view(at+t*1000);
    }
    if (mode==="no supply") c.pack=()=>({kitUses:3,free:10});
    if (["behind","ahead","nearby","hunt"].includes(mode)) {
      rows[5]={flags:20,wcid:323,level:mode==="hunt"?11:m.level*2,distance:mode==="nearby"?22:39,name:"5"};
      h.TryGetObjectPosition=()=>({...pose,x:pose.x+(mode==="ahead"?-1:1)*rows[5].distance});
    }
    step(at+10000);
    const kept=["crossing","healing","stamina","behind","ahead"].includes(mode),g=c.goal;
    assert.equal(g?.frontier?.entrance,kept?key:undefined,mode);
    if (mode==="hunt") assert.equal(g?.kind,"hunt");
    if (kept) {
      assert.ok(g.frontier.continuing && g.kind==="scout" && !g.guid,mode);
      assert.ok(g.distance<=54.01,mode);
      if (mode==="ahead") assert.ok(g.x>=pose.x && g.frontier.gain>=-10,mode);
      else assert.ok(g.x<pose.x,mode);
    }
    assert.equal(events.filter(e=>e.type==="entrance-search").length,mode==="no lead"?0:1,mode);
    assert.deepEqual(calls,[],mode);
    c.detach();
  }
});

test("one recovered timeout can preserve a paying interior without erasing the withdrawal or the exit clock",()=>{
  for (const mode of ["recovered","quiet","another","second after","drop later","low stock","dry","null","missing",
      "costly","low","weak","few","slow","early","late","spent","injured","tired","same room",
      "unresolved","danger","wrong room","wrong level","unmeasured","stale","arrival","gap","pressured",
      "pending","committed","recent death","penalty","lost","changed","short","interrupted","unknown vita"]) {
    const {c,pose,now,memory:m,events,street,key}=interior(mode==="unknown vita"?"normal":"measured");
    const v=c.voyages;
    const offset=mode==="early"?130000:230000;
    for (let i=0;i<(mode==="few"?6:10);i++) {
      c.now=now+10000+i*11000;
      v.observe(pose,1,1,true);
      v.paid({pose,wcid:230,gain:mode==="slow"?1:1300});
    }
    if (mode!=="early" && mode!=="spent") {
      c.now=now+offset-42000;
      v.paid({pose,wcid:230,gain:mode==="slow"?1:1300});
    }
    const stopped=c.now=now+offset;
    c.pack=()=>({kitUses:mode==="weak"?11:18});
    const actor={kind:"creature",at:c.now,level:m.level-2,wcid:230,guid:701,...pose};
    if (mode==="wrong level") actor.level=m.level+2;
    if (mode==="unmeasured") delete actor.level;
    if (mode==="stale") actor.at--;
    if (mode==="wrong room") actor.objCellId+=65536;
    if (mode==="recent death") m.recentDeaths=[c.now-20000];
    if (mode==="penalty") c.lastPenalty=m.vitae=2;
    if (mode==="lost") m.lossAt=c.now-8000;
    v.observe(pose,mode==="low"?.73:.79,.82,false);
    const cost=mode==="costly"?.26:mode==="missing"?undefined:mode==="null"?null:mode==="quiet"?0:.21;
    v.caution(false,actor,cost);
    assert.equal(v.leave(),"costly interior",mode);
    if (mode==="another") v.caution(false,actor,cost);
    if (mode==="same room") pose.x+=20;
    else pose.objCellId++;
    if (mode==="arrival") pose.objCellId+=65536;
    if (mode==="unresolved") pose.cellResolved=false;
    if (mode==="danger") m.danger[pose.objCellId]=stopped+90000;
    if (mode==="pending") m.pending={kind:"heal"};
    if (mode==="committed") c.goal={kind:"portal",departure:"costly interior"};
    if (mode==="changed") delete m.vitae;
    if (mode==="short") c.pack=()=>({kitUses:7});
    const view=t=>{
      c.now=stopped+t+(mode==="late"?45000:10000);
      v.observe(pose,mode==="injured"?.92:1,mode==="tired"?.72:.8,
        mode!=="pressured" && (mode!=="interrupted" || t!==500));
    };
    view(0);
    assert.ok(v.leave() || mode==="arrival",mode);
    view(500);
    view(mode==="gap"?4000:1000);
    const again=["recovered","quiet","second after","drop later","low stock","dry"].includes(mode);
    assert.equal(events.filter(e=>e.type==="interior-recovered").length,+again,mode);
    if (again) {
      assert.equal(v.leave(),undefined,mode);
      assert.equal(v.betweenFights(),false);
      if (mode==="second after") {
        v.caution(false,{...actor,at:c.now,...pose},.1);
        pose.objCellId++;
        view(3000);view(4000);
        assert.equal(v.leave(),"costly interior");
      }
      if (mode==="drop later" || mode==="low stock") {
        if (mode==="low stock") c.pack=()=>({kitUses:10});
        v.observe(pose,mode==="low stock"?1:.69,.8,false);
        assert.equal(v.leave(),"costly interior");
      }
      if (mode==="dry") {
        c.now=stopped+80000;
        assert.equal(v.leave(),"dry interior");
      }
      c.now+=100;
      v.arrived(null,street.objCellId);
      Object.assign(pose,street);
      v.observe(pose,1,1,true);
      assert.equal(m.portals[key].visit.risk,true);
      assert.equal(m.expeditions[key].withdrawals,1);
    } else if (mode!=="arrival") assert.equal(v.leave(),"costly interior",mode);
    c.detach();
  }
});

test("an indoor timeout measures the whole exchange before deciding whether recovery can save the trip",()=>{
  for (const mode of ["restored","two hits","two debits","double reported","changed gear","group","tired",
      "estimate","unknown","larger","no cost","under pressure","earlier","earlier hp","different pool"]) {
    const {c,pose,tick,now,rows,combat,memory:m,events}=interior("measured");
    const v=c.voyages;
    const lock=now+190000;
    for (let i=0;i<10;i++) {
      c.now=now+14000+i*19000;
      v.observe(pose,1,1,true);
      v.paid({pose,wcid:230,gain:1300});
    }
    const id=76, a=rows[id]={flags:20,wcid:230,distance:3,name:"Target",
      level:mode==="larger"?m.level+2:mode==="estimate" || mode==="unknown"?0:m.level-3};
    if (mode==="estimate") m.types[a.wcid]={level:m.level-3,at:lock-1000};
    if (mode==="group") rows[77]={flags:20,wcid:231,distance:20,name:"Other",level:m.level*2};
    combat.locked=combat.attacker=id;
    tick(lock);
    const event=e=>c.encounters.event(e);
    const hit=n=>event({kind:K.COMBAT_EVENT,text:JSON.stringify({
      type:"damageTaken",attackerName:"Other",damage:n})});
    const debit=n=>{
      event({kind:K.VITAL_HEALTH,f32:100,u32:100-n,u32b:100});
      event({kind:K.VITAL_HEALTH,f32:100-n,u32:100,u32b:100});
    };
    if (mode==="two debits") { debit(15);debit(15); }
    if (mode==="two hits") { hit(16);hit(14); }
    if (mode==="double reported") { hit(20);debit(20); }
    if (mode==="restored") debit(23);
    if (mode==="changed gear") combat.mode=8;
    if (mode==="different pool") c.stats.vitals[1].max=112;
    if (mode==="tired") c.stats.vitals[3].current=65;
    if (mode==="earlier hp") c.stats.vitals[1].current=58;
    tick(lock+(mode==="earlier hp"?11000:mode==="unknown"?9000:35200));
    if (mode==="earlier") v.caution();
    assert.ok(events.some(e=>e.type==="retreat"),mode);
    assert.equal(v.leave(),"costly interior",mode);
    delete rows[id];
    delete rows[77];
    c.goal=undefined;
    pose.objCellId++;
    for (let i=0;i<3;i++) {
      c.now=lock+52000+i*500;
      v.observe(pose,1,1,mode!=="under pressure");
    }
    const r=events.find(e=>e.type==="interior-recovered");
    const amount={"no cost":0,restored:230,"double reported":200}[mode];
    assert.equal(r?.spent,amount,mode);
    assert.equal(v.leave(),amount==null?"costly interior":undefined,mode);
    c.detach();
  }
});

test("the last part of an unhurt finish can spend stamina only against a falling bar and a fixed deadline",()=>{
  for (const mode of ["closing","borrowed","low opening","no bar","low","border","poor reserve",
      "many debits","new pool","other mode","other foe","wound","pending","penalty","unknown",
      "not close","stalled","stale","expired","continue","decline","too late"]) {
    const f=lateExchange(mode==="low opening" || mode==="borrowed"?mode:mode==="penalty"?"strong":"spending");
    const {c,actor,tick,rows,combat,memory:m,strike,avoid,wound,events,retreated,h}=f;
    const reserve=()=>events.filter(e=>e.type==="fight-reserve");
    if (mode==="low opening") {
      assert.ok(retreated());
      assert.equal(reserve().length,0);
      c.detach();
      continue;
    }
    const window=events.find(e=>e.type==="fight-progress");
    assert.ok(window && window.left===31,mode);
    const s=c.stats.vitals[3];
    s.current=mode==="low"?44:mode==="poor reserve"?46:mode==="border"?45:59;
    actor.health=mode==="no bar"?-1:mode==="stalled"?.31:mode==="not close"?.27:
      mode==="poor reserve"?.21:mode==="border"?.05:.10;
    if (mode==="many debits") {
      for(let i=0;i<3;i++){
        c.encounters.event({kind:K.VITAL_STAMINA,f32:100,u32:55,u32b:100});
        c.encounters.event({kind:K.VITAL_STAMINA,f32:55,u32:100,u32b:100});
      }
    }
    if (mode==="new pool") s.max=115;
    if (mode==="other mode") combat.mode=8;
    if (mode==="other foe") rows[2]={flags:20,wcid:707,name:"Other",level:10,distance:9};
    if (mode==="wound") wound();
    if (mode==="unknown") {delete m.vitae; h.TryGetVitae=()=>undefined;}
    if (mode==="pending") m.pending={kind:"equip",key:"wear:3",item:1,sent:37600};
    if (mode!=="stale") {strike();avoid();}
    tick(mode==="expired"?36200+window.extra:mode==="too late"?58700:mode==="stale"?42000:37800);
    const keep=["closing","borrowed","border","continue","decline"].includes(mode);
    assert.equal(reserve().length,+keep,mode);
    assert.equal(!retreated(),keep,mode);
    if (keep) {
      assert.ok(reserve()[0].reserve>=35 && reserve()[0].reserve<reserve()[0].stamina,mode);
      strike(); avoid(); actor.health=.03;
      if (mode==="decline") s.current=40;
      tick(39100);
      assert.equal(retreated(),mode==="decline",mode);
      assert.equal(reserve().length,1);
      assert.equal(events.filter(e=>e.type==="fight-progress").length,1);
    }
    c.detach();
  }
});

test("an ordinary scout pinned by a pursuer can use one checked hop without renewing a danger warning",()=>{
  for (const mode of ["clear","refused","first leg","motion","unresolved","gap","no threat","not attacked",
      "no sweeps","overhead","lock","wrong feet","cooldown","wounded","exhausted","portal","rotating","preempted"]) {
    const rows={7:{name:"7",flags:20,wcid:540,distance:7,level:15}};
    const {c,h,combat,events,memory:m,step}=scene(rows),{pose}=h.snap;
    const {s,hit,hits}=flightFixture(),jumps=[];
    pose.x=pose.y=90;
    s.terrainHeightAt=()=>pose.z;
    s.canJumpNow=()=>true;
    if (mode==="no sweeps") delete s.sweepSphereAgainstEntities;
    if (mode==="overhead") s.sweepSphereAgainstBuildingMesh=(x,y,z)=>z>pose.z+1.7?hit():undefined;
    const warning=90000;
    m.cooldown["risk:540"]=warning;
    combat.attacker=mode==="not attacked"?0:7;
    if (mode==="no threat") rows[7].distance=18;
    if (mode==="portal") rows[8]={flags:0x40000,itemType:65536,wcid:115,distance:9};
    if (mode==="cooldown") m.cooldown.flightHop=100000;
    if (mode==="unresolved") pose.cellResolved=false;
    if (mode==="wounded") c.stats.vitals[1].current=76;
    if (mode==="exhausted") c.stats.vitals[3].current=60;
    Object.assign(h,{s,TryGetBurden:()=>98,Jump:force=>{jumps.push(force);return mode!=="refused";},
      TryGetPlayerPoseLive:()=>{
        const r=c.bot.router,leg=r.route?.[r.leg];
        const angle=leg?Math.atan2(pose.x-leg.x,leg.y-pose.y):0;
        return {...pose,isOnGround:true,landblockId:pose.objCellId,
          x:pose.x+(mode==="wrong feet"?1:0),heading:angle+(mode==="rotating"?Math.PI:0)};
      }});
    for(let ms=500;ms<=(mode==="first leg"?14000:54000);ms+=500) {
      if (mode==="motion" && ms%5000===0) pose.y+=.62;
      if (mode==="gap" && ms%8000<3000) continue;
      if (mode==="lock" && ms>12000) combat.locked=7;
      if (mode==="preempted" && ms%4000<1000) combat.attacker=0;
      else if (mode==="preempted") combat.attacker=7;
      step(ms);
    }
    const tries=events.filter(e=>e.type==="pressure-hop" && e.clear);
    const expect=mode==="clear" || mode==="refused";
    assert.equal(tries.length,+expect,mode);
    assert.deepEqual(jumps,expect?[.01]:[],mode);
    if (expect) {
      assert.equal(tries[0].sent,mode==="clear");
      assert.ok(events.filter(e=>e.type==="pressure-turn" && e.found).length>=2);
      assert.equal(events.some(e=>e.type==="retreat"),false);
      assert.equal(m.cooldown["risk:540"],warning);
      assert.ok(m.cooldown.flightHop>120000);
    }
    assert.equal(hits.made,hits.freed);
    c.detach();
  }
});

test("a nearby personal kill gives stalled feet one fresh chance to walk before recalling",()=>{
  for (const mode of ["moved","still","repeated","distant","unknown","not locked","two","no route"]) {
    const {c,walk,pose,rows,combat,requests,events,step}=trappedOutdoor();
    walk(500,73500);
    rows[2]={flags:20,itemType:16,name:"2",wcid:753,distance:mode==="distant"?16:5,level:12};
    if (mode!=="not locked") combat.locked=2;
    for(let t=74000;t<=84000;t+=500) step(t);
    assert.equal(requests.length,0);
    delete rows[2];
    combat.locked=0;
    combat.lastKillGuid=mode==="unknown"?6:2;
    combat.kills=mode==="two"?2:1;
    step(84500);
    const grace=["moved","still","repeated","no route"].includes(mode);
    assert.equal(events.filter(e=>e.type==="field-clearance").length,+grace,mode);
    if (grace) {
      assert.equal(requests.length,0,mode);
      if (mode==="moved") pose.x+=2;
      if (mode==="repeated") {
        rows[3]={flags:20,itemType:16,name:"3",wcid:754,distance:5,level:12};
        combat.locked=3;
      }
      if (mode==="no route") c.bot.host.GetBusyState=()=>true;
      walk(85000,92000);
      if (mode==="repeated") {
        delete rows[3];
        combat.lastKillGuid=3;combat.kills++;combat.locked=0;
      }
      walk(92500,96000);
      assert.equal(requests.length,0,mode);
      assert.equal(events.filter(e=>e.type==="field-clearance").length,1,mode);
      if (mode==="no route") {
        walk(96500,113500);
        c.bot.host.GetBusyState=()=>false;
        step(114000);
        assert.equal(requests.length,0);
      }
      walk(mode==="no route"?114500:96500,116000);
      if (mode==="moved") assert.equal(requests.length,0);
      else assert.ok(requests[0]>=96500 && requests[0]<=116000,mode);
    } else {
      walk(85000,89000);
      assert.ok(requests[0]<90000,mode);
    }
    c.detach();
  }
});

test("a retreat can switch supplies on a verified spent charge before an ineffective kit expires",()=>{
  for (const mode of ["switch","one point","gain","quiet","busy","cast","gap","stale","unchanged","double",
    "no spare","spare blocked","interrupted","refused","different tool","steady","too early"]) {
    const kit={guid:93,wcid:94,itemType:0x400000,stackSize:1,equipMask:0};
    const f=scene({1:{name:"1",flags:20,wcid:433,level:20,distance:4}},[kit]);
    const {c,h,combat,memory}=f, hp=c.stats.vitals[1], sent=[];
    let charges=10, spare=5,busy=false;
    h.GetPlayerId=()=>91;
    h.GetBusyState=()=>busy;
    h.TryGetObjectIntProperty=(g,k)=>k===1?(g===93 || g===95?kit.itemType:16):
      k===92?(g===95?spare:charges):undefined;
    h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{
      ints:{Structure:guid===95?spare:mode==="stale"?9:charges},floats:{HealkitMod:1}}});
    h.UseItemOnTarget=(id,who)=>{assert.equal(who,91);sent.push(id);return true;};
    hp.current=31;
    combat.attacker=1;
    f.step(500);
    assert.deepEqual(sent,[93],mode);
    const original=memory.pending;
    if (mode!=="no spare") f.inventory.push({...kit,guid:95});
    if (mode==="spare blocked") memory.cooldown["heal:95"]=60000;
    if (mode==="quiet") combat.attacker=undefined;
    if (mode==="busy") busy=true;
    if (mode==="cast") h.snap.castBusy=true;
    if (mode==="interrupted") original.interrupted=true;
    if (mode==="refused") original.refused=true;
    if (mode==="different tool") kit.wcid++;
    charges=["unchanged","stale"].includes(mode)?10:mode==="double"?8:9;
    hp.current=mode==="gain"?48:mode==="one point"?32:mode==="steady"?31:25;
    f.step(1800);
    if (mode!=="gap") f.step(2600);
    f.step(mode==="too early"?3499:3500);
    if (mode==="gain") {
      assert.equal(memory.metrics.recoveries,1);
      assert.ok(!original.releasedForCare);
      continue;
    }
    assert.equal(memory.metrics.recoveries,0,mode);
    if (["switch","one point","steady"].includes(mode)) {
      assert.equal(original.releasedForCare,true,mode);
      assert.equal(original.chargeSpent,true,mode);
      assert.ok(memory.cooldown["heal:93"]>=123500,mode);
      if (mode!=="switch") {
        assert.deepEqual(sent,[93],mode);
        f.step(5500);
      }
      assert.deepEqual(sent,[93,95],mode);
      assert.equal(memory.pending.item,95,mode);
      assert.ok(!memory.pending.retry,mode);
      hp.current=74;spare--;
      f.step(7500);
      assert.equal(memory.metrics.recoveries,1,mode);
    } else {
      assert.deepEqual(sent,[93],mode);
      assert.ok(!original.releasedForCare,mode);
    }
  }
});

test("a second stalled escape turn prefers a level clear line and rechecks it before jumping",()=>{
  for (const mode of ["slope","overhang","low roof","shut","crowd","old","none"]) {
    const {s,pose,leg,live,hits,hit}=flightFixture();
    const misses=mode==="old"?[0]:[0,Math.PI],x=0x32*192+pose.x;
    if (mode==="slope" || mode==="old") s.terrainHeightAt=u=>5+.35*(u-x);
    if (["overhang","low roof"].includes(mode))
      s.sweepSphereAgainstBuildingMesh=(a,b,z,u)=>z>6.7 && (mode==="low roof" || u-a>1)?hit():undefined;
    if (mode==="none") s.sweepSphereAgainstStatics=()=>hit();
    const original=escapeTurn(s,pose,leg,live,misses);
    const turn=escapeTurn(s,pose,leg,live,misses,false,true);
    assert.ok(turn.queries<=192);
    if (["old","low roof","none"].includes(mode)) {
      assert.deepEqual(turn.step,original.step);
      assert.ok(!turn.headroom);
    } else {
      assert.ok(turn.headroom && turn.step.escapeStep);
      const alt=turn.step;
      if (mode==="slope" || mode==="overhang") assert.notDeepEqual(alt,original.step);
      if (mode==="shut") s.sweepSphereAgainstEntities=()=>hit();
      if (mode==="crowd") live.push({...pose,kind:"door"});
      const proof={};
      const [x0,y0]=worldXY(pose.objCellId,pose.x,pose.y),[x1,y1]=worldXY(alt.lb,alt.x,alt.y);
      pose.heading=Math.atan2(x0-x1,y1-y0);
      assert.equal(clearHop(s,pose,alt,live,false,false,proof),!["shut","crowd"].includes(mode),mode);
      assert.equal(proof.obstacle,mode==="shut"?"entity":mode==="crowd"?"nearby":undefined);
    }
    assert.equal(hits.made,hits.freed,mode);
  }
});


test("a longer run under the same pursuit needs a complete new blocked escape before one retry",()=>{
  for (const mode of ["level","downhill","drop","far","moving","unresolved","gap","separated","new","hurt",
      "locked","airborne","no obstacle","failed","ceiling"]) {
    const rows={1:{name:"1",flags:20,wcid:43,level:46,distance:2}};
    const {c,h,combat,step,events}=scene(rows), pose=h.snap.pose;
    const {s}=flightFixture(), jumps=[];
    s.terrainHeightAt=()=>pose.z;
    s.canJumpNow=()=>true;
    combat.attacker=1;
    c.stats.vitals[1].current=88;
    let ground=true;
    Object.assign(h,{s,TryGetBurden:()=>90,Jump:power=>{jumps.push(power);return mode!=="failed";},
      TryGetPlayerPoseLive:()=>{
        const leg=c.bot.router.route[0];
        return {...pose,isOnGround:ground,landblockId:pose.objCellId,heading:Math.atan2(pose.x-leg.x,leg.y-pose.y)};
      }});
    for (let t=1000;t<=5500;t+=500) step(t);
    assert.deepEqual(jumps,[.01],mode);
    pose.y+=mode==="far"?38:18;
    if (mode==="downhill") pose.z-=6;
    if (mode==="drop") pose.z-=16;
    if (mode==="airborne") ground=false;
    for (let t=6000;t<=16500;t+=500) step(t);
    ground=true;
    if (mode==="ceiling") s.sweepSphereAgainstEntities=(a,b,z)=>z>pose.z+1.7?{t:.7}:undefined;
    for (let t=17000;t<=47000;t+=500) {
      if (mode==="gap" && t>=18500 && t<21000) continue;
      if (mode==="unresolved") pose.cellResolved=t!==19000;
      if (mode==="moving" && t===18500) pose.x+=3;
      if (mode==="separated") combat.attacker=t===19000?0:1;
      if (mode==="new" && t===19000) rows[1].wcid++;
      if (mode==="hurt") c.stats.vitals[1].current=54;
      if (mode==="locked" && t>=31500) combat.locked=1;
      if (mode==="no obstacle" && t===21500) pose.y+=1.6;
      step(t);
      if (t<31500) assert.equal(jumps.length,1,mode);
    }
    const sent=mode==="level" || mode==="downhill";
    assert.deepEqual(jumps,sent?[.01,.01]:[.01],mode);
    assert.equal(events.filter(e=>e.type==="escape-hop" && e.retry && e.reblocked && e.sent).length,sent?1:0,mode);
    c.detach();
  }
});

test("an urgent health kit begun between retreats can release only a fresh continuing emergency",()=>{
  for (const mode of ["pressed","late","quiet","normal","busy"]) {
    const kit={guid:93,wcid:94,itemType:0x400000,stackSize:1,equipMask:0};
    const f=scene({1:{name:"1",flags:20,wcid:433,level:46,distance:2}},[kit]);
    const {c,h,combat,memory}=f, hp=c.stats.vitals[1], sent=[];
    let charges=10;
    h.GetPlayerId=()=>91;
    h.TryGetObjectIntProperty=(g,k)=>k===1?(g===93 || g===95?kit.itemType:16):
      k===92?(g===95?5:charges):undefined;
    h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{
      ints:{Structure:guid===95?5:charges},floats:{HealkitMod:1}}});
    h.UseItemOnTarget=id=>{sent.push(id);return true;};
    hp.current=90;
    combat.attacker=1;
    f.step(500);
    assert.equal(memory.pending,null);
    hp.current=mode==="normal"?72:27;
    if (mode==="quiet" || mode==="normal") combat.attacker=undefined;
    f.step(15900);
    assert.deepEqual(sent,[93],mode);
    const order=memory.pending;
    assert.ok(!order.retreat);
    f.inventory.push({...kit,guid:95});
    if (mode==="normal") combat.attacker=1;
    hp.current=24;
    f.step(mode==="late"?17500:16400);
    charges--;
    if (mode==="busy") h.GetBusyState=()=>true;
    for (const at of [17600,18100,18700,19200]) f.step(at);
    assert.equal(memory.metrics.recoveries,0,mode);
    assert.deepEqual(sent,mode==="pressed"?[93,95]:[93],mode);
    assert.equal(!!order.releasedForCare,mode==="pressed",mode);
    c.detach();
  }
});

async function streetPortal(t,mode="clear") {
  const f=searchField(mode==="penalty"?10:0), {c,now,h,visible,pose,step,rows,memory:m}=f;
  const room=0x32120123,exit=0x3212ffff, actor={objCellId:room,x:64,y:10,z:1};
  const key="portal:371:"+room;
  Object.assign(pose,{objCellId:0x32120001,x:10,y:10,z:1});
  m.discovery.openings={};
  m.portalFacts={};
  visible(54);
  h.TryGetObjectPosition=id=>id===81?{...actor}:undefined;
  h.CanUseObject=()=>mode==="click";
  h.TryGetObjectState=()=>mode==="inactive"?0x14:0xc;
  if (mode==="new") h.TryGetObjectAppraisal=()=>null;
  if (mode==="restricted") h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:80}}});
  if (mode==="quest") h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{strings:{QuestRestriction:"test"}}});
  if (mode==="short") c.pack=()=>({free:16,kitUses:3});
  if (mode==="danger") m.danger[room]=now+60000;
  if (mode==="unresolved") pose.cellResolved=false;
  if (mode==="stale") m.recentDeaths=[now-210000];
  const before=globalThis.__hbSceneWasm;
  globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[
    {cellId:room,cellOriginX:9664,cellOriginY:3466,cellOriginZ:1,takePortalCellIds:()=>[exit],
      takePortalDoorways:()=>mode==="sealed"?[]:[exit,9655,3466,2.5,-1,0,0,mode==="window"?1.2:3,1]}]};
  try {
    step(now);
    await new Promise(resolve=>setImmediate(resolve));
    step(now+600);
  } finally {
    if (before===undefined) delete globalThis.__hbSceneWasm;
    else globalThis.__hbSceneWasm=before;
  }
  return {...f,room,actor,rows,portalKey:key,router:c.bot.router};
}

test("an appraised portal in a room needs a measured entrance, fresh contact and a real landing",async t=>{
  const f=await streetPortal(t);
  const {c,memory:m,portalKey:key,pose,router,step,room,now,calls}=f;
  assert.equal(c.goal?.kind,"portal");
  assert.ok(c.goal.enter && c.goal.untried && c.goal.streetStep);
  assert.equal(m.discovery.openings[key].objCellId,room);
  assert.equal(m.discovery.openings[key].viewpoint.x,10);
  assert.equal(router.route.length,1);
  assert.ok(!router.route[0].portal);
  assert.ok(!m.portals[key]);
  Object.assign(pose,c.goal.streetStep);
  router.state="DONE";
  step(now+5000);
  assert.equal(router.state,"WALK");
  assert.ok(router.route.at(-1).portal);
  assert.equal(router.route.at(-1).lb,room);
  assert.equal(c.observeContact(),undefined);
  router.leg=router.route.length-1;
  pose.x=63;
  assert.equal(c.observeContact(),undefined);
  pose.objCellId=room;
  step(now+6000);
  assert.equal(c.observeContact(),"walk");
  assert.ok(!m.portals[key]);
  assert.equal(calls.length,0);
  c.arrived(0x22770101);
  assert.equal(m.portals[key].from.objCellId,room);
  assert.equal(m.portals[key].from.viewpoint.x,10);
  assert.equal(m.portals[key].cell,0x22770101);
  assert.ok(f.events.some(e=>e.type==="interior-start" && e.travel>=6000));
  c.detach();
});

test("seeing a portal past a wall never waives appraisal, contact, safety or reachability",async t=>{
  for (const mode of ["inactive","new","restricted","quest","short","danger","unresolved","stale","penalty",
      "sealed","window","lost","shifted","updated","denied","hit","foreign","click"]) {
    const f=await streetPortal(t,mode);
    const {c,h,memory:m,portalKey:key,pose,actor,rows,router,step,room,now,calls}=f;
    if (["lost","shifted","updated","denied","hit","foreign","click"].includes(mode)) {
      assert.ok(c.goal?.streetStep,mode);
      Object.assign(pose,c.goal.streetStep);
      router.state="DONE";
      step(now+5000);
      assert.ok(router.route.at(-1).portal,mode);
      router.leg=router.route.length-1;
      pose.objCellId=mode==="foreign"?0x35120100:room;
      pose.x=63;
      if (mode==="lost") delete rows[81];
      if (mode==="shifted") actor.x+=1.5;
      if (mode==="updated") h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:90}}});
      if (mode==="denied") m.portalDenials={[key]:{at:now+5050,reason:"quest-required"}};
      if (mode==="hit") f.combat.attacker=99;
      step(now+6000);
      if (mode==="click") {
        assert.ok(c.goal.inRoom);
        router.state="FAILED";router.failedLegPortal=true;
        step(now+6700);
        assert.deepEqual(calls,[["use",81]]);
        assert.equal(m.pending?.kind,"portal");
        assert.ok(!f.events.some(e=>e.type==="interior-start"));
      } else assert.ok(!c.goal?.enter,mode);
    } else {
      assert.ok(!c.goal?.enter,mode);
      if (["inactive","new","unresolved","quest"].includes(mode)) assert.ok(!m.discovery.openings[key],mode);
      if (mode==="restricted") assert.equal(m.discovery.openings[key].min,80);
    }
    assert.ok(!m.portals[key],mode);
    if (mode!=="click") assert.equal(calls.length,0,mode);
    assert.ok(!f.events.some(e=>e.type==="interior-start"),mode);
    c.detach();
  }
});

test("a room sighting can guide a search only through its own outdoor viewpoint",()=>{
  for (const mode of ["seen","other room","missing","changed type","unresolved","removed","day","danger","room","denied"]) {
    const {c,step,memory:m,pose,calls,record,now,events}=searchField(0,430);
    const room=(record.objCellId&0xffff0000)>>>0,cell=room+0x125, key="portal:371:"+cell;
    const viewpoint={...record};
    const entrance={...record,objCellId:cell,x:record.x+35,viewpoint};
    m.discovery.openings={[key]:entrance};
    m.portalFacts={[key]:{wcid:371,at:record.at}};
    if (mode==="other room") entrance.objCellId++;
    if (mode==="missing") delete entrance.viewpoint;
    if (mode==="changed type") m.portalFacts[key].wcid++;
    if (mode==="unresolved") viewpoint.cellResolved=false;
    if (mode==="removed") viewpoint.y+=180;
    if (mode==="day") m.portalFacts[key].at=now-86400001;
    if (mode==="danger") m.danger[tile(viewpoint)]=now+30000;
    if (mode==="room") m.danger[tile(entrance)]=now+30000;
    if (mode==="denied") m.portalDenials={[key]:{at:now-3500}};
    step(now);
    if (mode==="seen") {
      assert.equal(c.goal.frontier.entrance,key);
      assert.equal(c.goal.kind,"scout");
      assert.ok(!c.goal.guid && c.goal.x<pose.x);
      assert.equal(events.find(e=>e.type==="entrance-search").distance,430);
    } else assert.ok(!c.goal?.frontier?.entrance,mode);
    assert.equal(Object.keys(m.portals).length,0);
    assert.equal(calls.length,0);
    c.detach();
  }
});

test("a paying stay reached through a doorway retains its actual portal identity and outdoor baseline",async t=>{
  const f=await streetPortal(t),{c,memory:m,portalKey:key,pose,router,tick,step,room,now,rows}=f;
  const street={...pose};
  Object.assign(pose,c.goal.streetStep);
  router.state="DONE";
  step(now+5000);
  router.leg=router.route.length-1;
  Object.assign(pose,{objCellId:room,x:63});
  step(now+6000);
  assert.equal(c.observeContact(),"walk");
  const landing=0x22770101;
  c.arrived(landing);
  delete rows[81];
  Object.assign(pose,{objCellId:landing,x:30,y:65});
  tick(now+7000);
  for (let i=0;i<6;i++) {
    c.now=now+9000+i*12000;
    c.award({pose,wcid:441,creatureLevel:23,gain:510});
  }
  c.now=now+75000;
  c.arrived(street.objCellId);
  Object.assign(pose,street);
  tick(now+76000);
  const rec=m.portals[key];
  assert.equal(rec.visit?.paid,6);
  assert.ok(rec.visit.baseline>0);
  assert.equal(m.expeditions[key].paid,6);
  assert.equal(m.expeditions[key].from.objCellId,room);
  assert.ok(c.voyages.profitable(key,rec.from));
  assert.ok(!c.voyages.profitable(key,street));
  delete rec.from.viewpoint;
  assert.ok(!c.voyages.profitable(key,rec.from));
  c.detach();
});

test("repeatedly pinned by one stronger attacker, defence stays local and needs new damage to continue",()=>{
  for (const mode of ["landed","no progress","moved","gap","lost","supply","missed","paid","name","quiet","worn",
      "weak","changed","pressure","closer","far","tired","hurt","two","other","no pressure","stopped","danger","limit"]) {
    const actor={name:"1",wcid:51,level:41,flags:20,distance:2,health:1};
    const rows={1:actor};
    const {c,h,step,tick,combat,events,memory:m}=scene(rows), pose=h.snap.pose;
    const {s}=flightFixture();
    s.terrainHeightAt=()=>pose.z;
    h.s=s;
    combat.mode=2;
    combat.attacker=1;
    c.stats.vitals[3].current=68;
    if (mode==="name") rows[2]={...actor,distance:22};
    if (mode==="two") rows[2]={...actor,distance:5,name:"2"};
    if (mode==="far") actor.distance=4;
    if (mode==="other") combat.attacker=3;
    if (mode==="danger") h.TryGetVitae=()=>.9;
    const signal=d=>c.encounters.event({kind:K.COMBAT_EVENT,text:JSON.stringify(d)});
    let at;
    for (let t=500;t<=72000;t+=500) {
      if (mode==="tired") c.stats.vitals[3].current=42;
      if (mode==="hurt") c.stats.vitals[1].current=86;
      if (mode==="worn") m.cooldown.repel=130000;
      if (mode==="no pressure" && t>=48000) combat.attacker=0;
      if (mode==="weak") actor.level=25;
      if (mode==="supply") h.GetBusyState=()=>true;
      if (mode==="changed" && t===54000) actor.wcid++;
      step(t);
      if (events.filter(e=>e.type==="retreat-end" && e.blocked).length>=4 && combat.allowTarget(1,actor.distance)) {
        at=t;break;
      }
    }
    if (["far","tired","hurt","name","two","other","no pressure","worn","supply","changed"].includes(mode)) {
      assert.ok(!at,mode);c.detach();continue;
    }
    if (mode==="weak") {assert.ok(!events.some(e=>e.type==="blocked-defence"));c.detach();continue;}
    assert.ok(at,mode);
    combat.locked=1;
    const start=at+500,n=events.length;
    tick(start);
    assert.ok(events.slice(n).some(e=>e.type==="blocked-defence"),mode);
    for (let d=500;d<=7000;d+=500) {
      if (mode==="gap" && d<3500) continue;
      if (d%1500===0) {
        if (mode!=="missed" && mode!=="no progress") {
          signal({type:"damageDealt",defenderName:"1",damage:10});
          actor.health-=.08;
        }
        if (mode==="missed") signal({type:"evadedTarget",defenderName:"1"});
      }
      if (d===3500) {
        if (mode==="moved") pose.x+=1;
        if (mode==="lost") actor.distance=4;
        if (mode==="quiet") combat.attacker=undefined;
        if (mode==="pressure") c.stats.vitals[1].current-=16;
        if (mode==="closer") rows[2]={...actor,name:"2",distance:10};
      }
      tick(start+d);
    }
    const held=["landed","paid","stopped","danger","limit"].includes(mode);
    assert.equal(events.slice(n).some(e=>e.type==="retreat"),!held,mode);
    if (held) {
      for (let d=7500;d<=20500;d+=500) {
        if (mode==="paid" && d===9500) combat.kills++;
        if (mode!=="stopped" && d%2000===0) signal({type:"damageDealt",defenderName:"1",damage:8});
        if (mode==="paid" && d>=9500) {combat.locked=0;combat.attacker=0;delete rows[1];}
        tick(start+d);
      }
      assert.equal(events.slice(n).some(e=>e.type==="retreat"),mode!=="paid",mode);
    }
    c.detach();
  }
});

test("duplicate personal death notices charge one loss until recovery and leave three real deaths protected",t=>{
  let now=10000;
  t.mock.method(Date,"now",()=>now);
  for (const mode of ["live","zero","landing","restart","old save","gap"]) {
    const f=assessmentFixture({}),{bot}=f.c;
    f.c.detach();
    let tick,event,holds=0;
    bot.kernel.status={looted:0};
    bot.kernel.holdForOperator=()=>{holds++;bot.kernel.operatorHeld=true;};
    const sheet={...f.c.stats,level:7,totalXp:727,unspentXp:80};
    Object.assign(bot.host,{onTick:fn=>tick=fn,onEvent:fn=>event=fn,GetPlayerId:()=>98,
      TryGetPlayerStats:()=>sheet,GetBusyState:()=>0,TryGetPackRoom:()=>({freeItemSlots:32}),
      GetCurrentCombatMode:()=>1});
    function install(memory) {
      bot.kernel.aux.slots=[];
      return installController(bot,{seed:123,memory});
    }
    let c=install();
    const m=c.memory;
    const die=()=>event({kind:K.DEATH,u32:98});
    const advance=()=>{now+=600;tick();};
    tick(); advance();
    event({kind:K.DEATH,u32:17});
    die();
    assert.equal(m.metrics.deaths,1,mode);
    const first=c.sample().events;
    assert.equal(first.filter(e=>e.type==="death").length,1);
    if (mode==="zero") {sheet.vitals[1].current=0;advance();}
    if (mode==="gap") now+=45000;
    if (mode==="landing") event({kind:K.TELEPORT_ARRIVED,u32:bot.host.snap.pose.objCellId});
    if (mode==="restart" || mode==="old save") {
      if (mode==="old save") m.recentDeaths.push(m.recentDeaths[0]);
      c.dispose();c=install(m);
    }
    die();die();
    assert.equal(m.metrics.deaths,1,mode);
    assert.equal(m.recentDeaths.length,1,mode);
    assert.equal(holds,0,mode);
    assert.ok(!c.sample().events.some(e=>["death","death-cost"].includes(e.type)),mode);
    sheet.vitals[1].current=90;
    advance();advance();
    assert.ok(c.sample().events.some(e=>e.type==="respawn"),mode);
    die();die();
    assert.equal(m.metrics.deaths,2,mode);
    assert.equal(holds,0,mode);
    advance();advance();die();die();
    assert.equal(m.metrics.deaths,3,mode);
    assert.equal(holds,1,mode);
    assert.equal(c.sample().events.filter(e=>e.type==="death").length,2);
    c.dispose();
  }
});

test("after a witnessed respawn only the same spent kit can rejoin an otherwise blocked reserve",()=>{
  for (const mode of ["last","cast","spare","death only","ordinary travel","distant","different tool","conflict",
    "swapped","lost","more","changed","early","late","interrupted","denied","stale","air","attacked","another death",
    "second trip","ordinary retry","read once","bad count","conflicting hold","unchanged","other life"]) {
    const kit={guid:93,wcid:94,itemType:0x400000,stackSize:1,equipMask:0};
    const f=scene({1:{name:"1",flags:20,wcid:433,level:20,distance:4}},[kit]);
    const {c,h,combat,memory:m,step,events}=f, hp=c.stats.vitals[1], sent=[];
    let charges=10;
    const pose=h.snap.pose,home=0x32120003;
    h.GetPlayerId=()=>91;
    h.TryGetPlayerPoseLive=()=>({...pose,isOnGround:mode!=="air",landblockId:pose.objCellId});
    h.TryGetObjectIntProperty=(g,k)=>k===1?(g===93 || g===95?kit.itemType:16):
      k===92?(g===95?5:mode==="stale"?undefined:charges):undefined;
    h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{
      ints:{Structure:guid===95?5:charges},floats:{HealkitMod:1}}});
    h.UseItemOnTarget=id=>{sent.push(id);return true;};
    hp.current=20;
    combat.attacker=1;
    step(500);
    assert.deepEqual(sent,[93]);
    step(2200);
    if (mode==="interrupted") m.pending.interrupted=true;
    if (mode==="denied") m.pending.refused=true;
    if (mode==="bad count") charges--;
    if (mode!=="unchanged") charges--;
    hp.current=15;
    step(9700);
    assert.ok(m.cooldown["heal:93"]>100000,mode);
    if (mode==="late") c.now=40500;
    if (mode==="ordinary retry") step(13200);
    if (mode!=="ordinary travel") c.died();
    if (mode!=="death only") c.arrived(mode==="distant"?0x32220003:home);
    combat.attacker=0;
    pose.objCellId=home;
    hp.current=93;
    const first=c.now+500;
    f.tick(first);
    if (mode==="another death") {c.died();c.arrived(home);}
    if (mode==="second trip") c.arrived(home);
    if (mode==="cast") h.snap.castBusy=true;
    if (mode==="attacked") combat.attacker=1;
    if (mode==="spare") f.inventory.push({...kit,guid:95});
    if (mode==="different tool") kit.wcid++;
    if (mode==="conflict") charges--;
    if (mode==="changed") charges++;
    if (mode==="swapped") kit.guid=95;
    if (mode==="lost") f.inventory.length=0;
    if (mode==="more") kit.equipMask=1;
    if (mode==="conflicting hold") m.cooldown["heal:93"]+=5000;
    const end=mode==="early"?first+17000:mode==="other life"?first+62000:first+21000;
    f.tick(end-500);
    assert.ok(m.cooldown["heal:93"]>end,mode);
    if (mode!=="read once") f.tick(end);
    const restored=mode==="last";
    assert.equal(events.filter(e=>e.type==="kit-rechecked").length,restored?1:0,mode);
    assert.equal(m.metrics.recoveries,0,mode);
    assert.equal(sent.length,mode==="ordinary retry"?2:1,mode);
    if (restored) {
      assert.ok(!m.cooldown["heal:93"]);
      combat.attacker=1;
      hp.current=30;
      step(end+500);
      assert.deepEqual(sent,[93,93]);
      assert.ok(!m.pending.retry);
      charges--;hp.current=78;
      step(end+2000);
      assert.equal(m.metrics.recoveries,1);
    } else assert.ok(m.cooldown["heal:93"]>end,mode);
    c.detach();
  }
});
test("a long quiet recovery can turn an existing scout toward fresh ground without starting a trip",()=>{
  for (const mode of ["clear","larger penalty","incidental","crossing","early","new block","no supplies",
    "unreadable","pressured","wounded","tired","hit","nearby","paid","known ground","new death",
    "portal","risk","unsettled","home"]) {
    const rows={},f=freeExplorer(mode==="larger penalty"?38:20,rows);
    const {c,memory:m,h,now,pose,tick,step,calls,combat}=f;
    if (mode==="crossing") pose.x=180;
    tick(now-(mode==="early"?10000:45000));
    m.economy.productive=now-(mode==="paid"?90000:200000);
    if (mode==="incidental") m.metrics.lastXpMs=now-2000;
    if (mode==="new block") m.discovery.blocks.last=now-5000;
    if (mode==="unreadable") h.TryGetVitae=()=>null;
    if (mode==="no supplies") c.pack=()=>({free:11,kitUses:2});
    if (mode==="pressured") combat.attacker=5;
    if (mode==="wounded") c.stats.vitals[1].current=90;
    if (mode==="tired") c.stats.vitals[3].current=72;
    if (mode==="hit") c.stats.vitals[1].current--;
    if (mode==="nearby") rows[17]={wcid:779,level:62,distance:49,flags:20};
    if (mode==="known ground") {
      const p=f.at(-85);
      m.sites[tile(p)]={...p,at:now-210000,level:8,kills:3,xp:900};
    }
    if (mode==="new death") m.recentDeaths=[now-20000];
    if (mode==="portal") rows[3]={flags:0x40000,itemType:0x10000,wcid:403,distance:31};
    if (mode==="risk") m.danger[tile(pose)]=now+12000;
    if (mode==="unsettled") m.lossAt=now-15000;
    if (mode==="home") rows[7]={wcid:413,distance:18,flags:0x4000,itemType:0x10000000};
    const before=m.discovery.blocks.count;
    step(now);
    const expected=["clear","larger penalty","incidental","crossing","new block"].includes(mode);
    const g=c.goal;
    assert.equal(!!g?.frontier?.recoverySearch,expected,mode);
    if (expected) {
      assert.equal(g.kind,"scout");
      assert.equal(g.frontier.block,(pose.objCellId>>>16)+256);
      assert.equal(!!g.frontier.crossing,mode==="crossing");
      assert.equal(g.guid,undefined);
      assert.equal(g.frontier.entrance,undefined);
      assert.equal(m.discovery.outing,undefined);
      assert.equal(m.discovery.blocks.count,before);
      assert.ok(g.distance<=54.01);
      assert.deepEqual(calls,[]);
    }
    if (mode==="home") assert.equal(g.kind,"attune");
    c.detach();
  }
});
async function transferScene(t,mode="clear",advertised,ring) {
  const f=interior(mode==="unmatched"?"distant":"measured",advertised);
  const {c,h,pose,now,step,rows,memory:m,landing}=f;
  if (ring) {
    h.TryGetVitae=()=>1-ring.penalty/100;
    m.cooldown.fieldSurvey=now+REVIEW_MS;
    m.cooldown.untriedPortal=now+60000;
  }
  const original=globalThis.__hbSceneWasm;
  t.after(()=>{if (original===undefined) delete globalThis.__hbSceneWasm; else globalThis.__hbSceneWasm=original;});
  globalThis.__hbSceneWasm={fetchEnvCellsInLandblock:async()=>[
    {cellId:landing,cellOriginX:pose.x,cellOriginY:pose.y,cellOriginZ:pose.z,
      takePortalCellIds:()=>[],takePortalDoorways:()=>[]}]};
  const points=new Map();
  const count=ring?.size || 4;
  for (let i=0;i<count;i++) {
    const guid=70+i, angle=ring?2*Math.PI*i/count:0;
    const distance=ring?ring.radius:14+i*6;
    rows[guid]={distance,wcid:mode==="clones"?550:550+i,flags:0x40000,itemType:65536,name:"Identical"};
    points.set(guid,{...pose,x:pose.x+distance*Math.cos(angle),y:pose.y+distance*Math.sin(angle),
      objCellId:mode==="disconnected"&&i>1?landing+1:landing});
  }
  const position=h.TryGetObjectPosition;
  h.TryGetObjectPosition=g=>points.get(g) ?? position(g);
  h.TryGetObjectState=g=>mode==="inert" && g>=72?0x14:0x0c;
  h.CanUseObject=()=>false;
  h.RecallToLifestone=()=>true;
  h.TryGetObjectAppraisal=guid=>mode==="missing" && guid>=72?null:
    {guid,identifySuccess:true,properties:{ints:{MinLevel:mode==="restricted" && guid>=72?70:1}}};
  if (mode==="denied") for(const i of [552,553]) c.portalBook.deny("portal:"+i+":"+landing,"quest-required");
  if (mode==="paid") c.award({pose,wcid:144,creatureLevel:6,gain:410});
  if (mode==="danger") c.voyages.caution();
  if (mode==="costly") c.stats.vitals[1].current=65;
  if (ring?.previous) {
    const k="portal:550:"+landing;
    m.metrics.deaths=2;
    m.recentDeaths=[now-910000];
    m.portals[k]={wcid:550,from:points.get(70),cell:f.street.objCellId+0x210000,life:1,at:now-1300000};
    if (ring.previous==="hint") delete rows[70];
    if (ring.previous==="recent") m.recentDeaths=[now-90000];
    if (ring.previous==="loss") m.lossAt=now-5000;
    if (ring.previous==="stock") c.pack=()=>({free:12,kitUses:4});
    if (ring.previous==="danger") c.voyages.caution();
    m.progress=now+4500;
    step(now+5000);
    await new Promise(resolve=>setImmediate(resolve));
    step(now+6000);
    return {...f,points};
  }
  m.progress=now+11500;
  step(now+12000);
  await new Promise(resolve=>setImmediate(resolve));
  step(now+13000);
  return {...f,points};
}

function leaveTransfer(f,mode="clear") {
  const {c,pose,now,step,rows,street,tick,points}=f;
  const q=c.goal;
  if (mode!=="no contact") {
    Object.assign(pose,points.get(q.guid));
    step(now+14100);
    assert.ok(c.goal?.contactAt);
  }
  const destination={...street,objCellId:street.objCellId+0x80000};
  if (mode==="late") c.now=now+19000;
  else c.now=now+14600;
  c.arrived(destination.objCellId);
  for(const key of Object.keys(rows)) delete rows[key];
  Object.assign(pose,destination);
  if (mode==="unresolved") pose.cellResolved=false;
  tick(now+21000);
  return destination;
}

test("a transfer survey counts usable distinct types only after an observed entry",async t=>{
  for (const mode of ["clear","clones","unmatched","inert","missing","restricted","disconnected","denied","paid","danger","costly"]) {
    const f=await transferScene(t,mode);
    const {c,memory:m,events,key,calls}=f;
    assert.equal(c.goal?.departure==="connections",mode==="clear",mode);
    assert.equal(!!events.find(e=>e.type==="transfer-options"),mode==="clear",mode);
    if (mode==="clear") {
      assert.equal(c.goal.preference,60);
      assert.equal(events.find(e=>e.type==="transfer-options").unknown,4);
      assert.equal(m.portals[key].visit,undefined);
    }
    assert.equal(m.transfers,undefined);
    assert.equal(calls.length,0);
    c.detach();
  }
});

test("a busy interchange requires both crossings and a matching ground observation",async t=>{
  for (const mode of ["clear","unresolved","late","no contact","refused","death","different"]) {
    const f=await transferScene(t);
    const {c,memory:m,key,events,now,landing,rows,step}=f;
    if (mode==="death") c.died();
    else if (mode==="refused") {
      c.portalBook.deny(c.goal.key,"quest-required");
      step(now+14100);
      assert.notEqual(c.goal?.departure,"connections");
    } else if (mode==="different") {
      rows[c.goal.guid].wcid++;
      step(now+14100);
      assert.notEqual(c.goal?.departure,"connections");
    } else leaveTransfer(f,mode);
    assert.equal(!!m.transfers?.[key],mode==="clear",mode);
    if (mode==="clear") {
      const b=m.transfers[key];
      assert.equal(b.exits.length,4);
      assert.equal(b.cell,landing);
      assert.equal(m.portals[key].visit.paid,0);
      assert.equal(m.portals[key].visit.rate,0);
      assert.equal(events.find(e=>e.type==="transfer-learned").unknown,3);
      assert.equal(c.voyages.profitable(key),false);
      assert.ok(!/guid|Identical|advertised/.test(JSON.stringify(b)));
    }
    c.detach();
  }
});

test("interchanges can earn another short walk without inventing XP or skipping appraisal",async t=>{
  for (const mode of ["clear","long","stale","recent","earned","danger","denied","inactive","expired",
    "changed","lost","injury","stock","target","blocked","denied exit","moved","reset","failed","revoked"]) {
    const f=await transferScene(t);
    const {c,memory:m,events,key,now,street,pose,step,rows,h,calls,landing}=f;
    leaveTransfer(f);
    for (let i=1;i<=9;i++) occupyLandblock(m,{...street,objCellId:street.objCellId+i*65536},c.now);
    const a=now+(mode==="recent"?226000:mode==="stale"?91000000:421000);
    Object.assign(pose,{...street,objCellId:street.objCellId+2*65536});
    const track=[0,1,2].map(i=>({at:a-20000+i*10000,xy:[(mode==="long"?7:40)*i,0]}));
    c.now=a;
    const r=m.portals[key], book=m.transfers[key];
    if (mode==="danger") m.danger[landing]=a+120000;
    if (mode==="earned") m.economy.productive=a-9000;
    if (mode==="denied") m.portalDenials={[key]:{at:a}};
    if (mode==="inactive") m.cooldown[key]=a+120000;
    if (mode==="changed") r.cell++;
    if (mode==="expired") delete m.portalFacts[key];
    if (mode==="lost") m.lossAt=a-2000;
    if (mode==="blocked") m.places[key].streak=2;
    if (mode==="failed") r.visit.risk=true;
    if (mode==="denied exit") for(const i of [551,552]) c.portalBook.deny("portal:"+i+":"+landing,"quest-required");
    if (mode==="revoked") for(const i of [551,552]) m.portalFacts["portal:"+i+":"+landing].min=m.level+1;
    const lead=c.voyages.direction(pose,track,()=>true);
    const pursue=["clear","injury","stock","target","moved","reset"].includes(mode);
    assert.equal(!!lead?.transfer,pursue,mode);
    if (pursue) {
      assert.equal(lead.key,key);
      assert.equal(lead.transfer.unknown,3);
      assert.equal(lead.value,undefined);
      assert.ok(lead.walk>0);
      assert.equal(lead.guid,undefined);
      assert.equal(events.find(e=>e.type==="entrance-search").expected,undefined);
      assert.deepEqual(calls,[]);
      Object.assign(pose,street);
      rows[11]=f.gate;f.gate.distance=15;
      if (mode==="injury") c.stats.vitals[1].current=87;
      if (mode==="stock") c.pack=()=>({free:11,kitUses:3});
      if (mode==="target") rows[30]={flags:20,wcid:321,level:9,distance:12};
      if (mode==="reset") h.TryGetObjectAppraisal=()=>null;
      if (mode==="moved") f.gate.distance+=6;
      step(a+26000);
      assert.equal(!!c.goal?.transfer,mode==="clear",mode);
      assert.deepEqual(calls,[]);
      if (mode==="clear") {
        assert.equal(c.goal.kind,"portal");
        assert.ok(c.goal.repeatVisit);
        assert.equal(c.goal.key,key);
        assert.equal(c.goal.guid,11);
        assert.equal(r.visit.xp,0);
        assert.equal(book.exits.length,4);
      }
    }
    c.detach();
  }
});

test("an interchange values actual destinations and stops recommending exhausted or duplicate exits",async t=>{
  const f=await transferScene(t);
  const {memory:m,landing,now,c,events,key,street}=f;
  const dest=leaveTransfer(f);
  for (let i=1;i<=9;i++) occupyLandblock(m,{...street,objCellId:street.objCellId+i*65536},c.now);
  c.now=now+426000;
  const offer=()=>c.voyages.transfer(key,m.portals[key].from);
  const original=offer();
  assert.equal(original.options,4);
  assert.ok(original.net>0);
  const previous=m.portals["portal:550:"+landing];
  const known=i=>"portal:"+(550+i)+":"+landing;
  for (let i=1;i<=3;i++) m.portals[known(i)]={...previous,wcid:550+i,cell:dest.objCellId+(i<<16)};
  assert.equal(offer(),undefined);
  const row=m.strategy.blocks[dest.objCellId>>>16]={at:c.now,level:m.level,last:c.now,ms:210000,paid:14,
    xp:31000,retreats:0,deaths:0,dry:0};
  m.strategy.plan={reference:39000};
  assert.equal(offer().unknown,0);
  assert.equal(offer().paid,1);
  row.deaths=1;
  assert.equal(offer(),undefined);
  row.deaths=0;
  for (let i=1;i<=3;i++) m.portals[known(i)].cell=dest.objCellId;
  assert.equal(offer(),undefined);
  assert.equal(events.filter(e=>e.type==="transfer-learned").length,1);
  assert.equal(m.portals[key].visit.xp,0);
  c.detach();
});

function constrainedField(penalty=10,d=450) {
  const f=searchField(penalty,d);
  const {memory:m,c,now,h,pose,record,key}=f;
  const tick=ms=>{c.now=m.elapsed=ms;c.observe({wall:180000+6*REVIEW_MS+100000+ms-now});};
  const step=ms=>{tick(ms);c.bot.kernel.aux.slots[0].tick();};
  h.TryGetObjectState=()=>0x0c;
  h.CanUseObject=()=>false;
  tick(now-45000);
  m.economy.productive=m.strategy.lastPaid=now-400000;
  m.metrics.lastXpMs=now-400000;
  const summary=m.economy.last={ms:1200000,closed:now-100000,travel:1000000,rate:30000,
    target:120000,deaths:0,projectedLossMs:160000};
  const field=m.strategy.last={ms:1100000,retreats:0,deaths:0};
  const block=pose.objCellId>>>16;
  for(let i=1;i<=3;i++) m.strategy.blocks[block+i]={level:m.level,at:now-100000,overAt:now-i*80000};
  const track=[0,1,2].map(i=>({at:now-20000+i*10000,xy:[i*51,0]}));
  m.discovery.blocks.last=now-500000;
  m.portalFacts[key].at=record.triggerAt=record.at=now-700000;
  c.now=m.elapsed=now;
  return {...f,summary,field,track,block,tick,step};
}

test("an overmatched field can justify one priced recovery survey using a fresh live trigger",()=>{
  for (const mode of ["border","light","severe","high price","zero","no price","short review","stale","skipped",
      "normal pace","low travel","retreated","death","recent","current","fewer","earlier","different level",
      "paid","busy","recall","unsupported","stock","injured","tired","lost","stale penalty","danger","failed",
      "quest","restricted","hidden","no appraisal","decoration","missing state","creature","held","home"]) {
    const f=constrainedField(mode==="light"?6:mode==="severe"?20:19,-23);
    const {c,step,now,memory:m,summary,field,block,key,pose,rows,h,record,calls}=f;
    f.visible();
    if (mode==="high price") summary.projectedLossMs=590000;
    if (mode==="zero") summary.projectedLossMs=0;
    if (mode==="no price") delete summary.projectedLossMs;
    if (mode==="short review") summary.ms=900000;
    if (mode==="stale") summary.closed=now-REVIEW_MS;
    if (mode==="skipped") summary.skipped=1;
    if (mode==="normal pace") summary.rate=summary.target/2;
    if (mode==="low travel") summary.travel=.74*summary.ms;
    if (mode==="retreated") field.retreats=1;
    if (mode==="death") summary.deaths=1;
    if (mode==="recent") m.recentDeaths=[now-899000];
    if (mode==="current") m.strategy.window.retreats=1;
    if (mode==="fewer") delete m.strategy.blocks[block+2];
    if (mode==="earlier") m.strategy.blocks[block+2].overAt=now-405000;
    if (mode==="different level") m.strategy.blocks[block+2].level--;
    if (mode==="paid") m.economy.productive=now-200000;
    if (mode==="busy") h.GetBusyState=()=>true;
    if (mode==="recall") m.cooldown.recall=now+30000;
    if (mode==="unsupported") h.has=name=>name!=="RecallToLifestone";
    if (mode==="stock") c.pack=()=>({free:10,kitUses:11});
    if (mode==="injured") c.stats.vitals[1].current=93;
    if (mode==="tired") c.stats.vitals[3].current=78;
    if (mode==="lost") m.lossAt=now-9000;
    if (mode==="stale penalty") h.TryGetVitae=()=>null;
    if (mode==="danger") m.danger[tile(record)]=now+60000;
    if (mode==="failed") m.places[key]={failures:1,at:now-3000000,outcome:"blocked"};
    if (mode==="quest") m.portalDenials={[key]:{at:now-50000,reason:"quest-required"}};
    if (mode==="restricted") h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MinLevel:70}}});
    if (mode==="hidden") h.TryGetObjectBoolProperty=(g,k)=>k===71;
    if (mode==="no appraisal") h.TryGetObjectAppraisal=()=>null;
    if (mode==="decoration") h.TryGetObjectState=()=>0x14;
    if (mode==="missing state") h.TryGetObjectState=()=>null;
    if (mode==="creature") rows[9]={flags:20,wcid:120,level:8,distance:39};
    if (mode==="held") m.cooldown.fieldSurvey=now+20000;
    if (mode==="home") rows[9]={wcid:413,distance:18,flags:0x4000,itemType:0x10000000};
    step(now);
    const trial=mode==="border" || mode==="light";
    if (mode==="home") assert.equal(c.goal.kind,"attune");
    assert.equal(c.goal?.kind==="portal",trial,mode);
    if (trial) {
      assert.ok(c.goal.fieldSurvey && c.goal.untried && !c.goal.repeatVisit);
      assert.equal(c.goal.key,key);
      assert.equal(m.cooldown.fieldSurvey,now+REVIEW_MS);
      assert.equal(c.voyages.surveyReady(),false);
      assert.equal(c.voyages.surveyReady(key),true);
      assert.equal(m.discovery.openings[key].triggerAt,now);
      pose.x+=21;
      rows[81].distance=2;
      step(now+1400);
      assert.equal(c.goal?.contactAt,now+1400,mode);
      assert.deepEqual(m.portals,{});
      c.now=now+2100;
      c.arrived(0x12340101);
      assert.equal(m.portals[key].cell,0x12340101);
    }
    assert.deepEqual(calls,[],mode);
    c.detach();
  }
});

test("a recovery survey can reserve a bearing but cannot reuse it, teleport or ignore the cost of travel",()=>{
  for (const mode of ["near","scaled","moderate","long","costly","stale","missing","failed","denied","reset",
      "now paid","late","wrong","lost","blocked","unsafe","unknown","unresolved","too far"]) {
    const f=constrainedField(mode==="moderate"?12:19,mode==="long"?2020:mode==="too far"?2350:450);
    const {c,now,memory:m,summary,pose,record,key,calls,events,track}=f;
    if (mode==="scaled") {summary.rate*=100;summary.target*=100;}
    if (mode==="costly") summary.projectedLossMs=560000;
    if (mode==="stale") m.portalFacts[key].at=now-REVIEW_MS;
    if (mode==="missing") delete record.triggerAt;
    if (mode==="failed") m.places[key]={failures:1,at:now-3000000,outcome:"blocked"};
    if (mode==="denied") m.portalDenials={[key]:{at:now-50000,reason:"quest-required"}};
    if (mode==="wrong") m.portalFacts[key].wcid+=1;
    if (mode==="lost") m.recoveringSince=now-10000;
    if (mode==="blocked") m.cooldown["seek:"+key]=now+1000;
    if (mode==="unsafe") m.danger[tile(record)]=now+60000;
    if (mode==="unknown") delete m.portalFacts[key];
    if (mode==="unresolved") pose.cellResolved=false;
    const positive=["near","scaled","moderate","reset","now paid","late"].includes(mode);
    const seek=()=>c.voyages.direction(pose,track,c.interactions.model.eligibleOpening);
    const lead=seek();
    assert.equal(!!lead,positive,mode);
    if (positive) {
      const e=events.find(e=>e.type==="entrance-search");
      assert.ok(e.fieldSurvey && !e.repeat && e.approach>0 && e.approach*1.3<e.budget,mode);
      assert.equal(e.budget,485000);
      assert.equal(lead.key,key);
      assert.ok(!lead.guid && !c.goal);
      assert.equal(m.cooldown.fieldSurvey,now+REVIEW_MS);
      assert.ok(seek(),mode);
      const end=["reset","now paid","late"].includes(mode);
      if (mode==="reset") m.vitae=c.lastPenalty=12;
      if (mode==="now paid") m.economy.productive=now;
      c.now+=mode==="late"?92000:10000;
      const next=seek();
      assert.equal(!!next,!end,mode);
      if (next) assert.equal(next.allowance,e.budget-10000);
      assert.equal(c.voyages.surveyReady(),false);
      assert.equal(c.goal,undefined);
    }
    assert.deepEqual(calls,[]);
    c.detach();
  }
  const f=constrainedField(18);
  assert.equal(f.c.voyages.direction(f.pose,[],()=>true),undefined);
  for (const offset of [80,40]) {
    f.pose.x+=offset;
    f.tick(f.now-offset*250);
    f.pose.x-=offset;
  }
  f.step(f.now);
  assert.equal(f.c.goal?.frontier?.entrance,f.key);
  assert.equal(f.c.goal?.kind,"scout");
  assert.ok(!f.c.goal.guid);
  assert.deepEqual(f.calls,[]);
  f.c.detach();
});

test("a recovery survey ends when its appraisal, clearance, resources or proof change before contact",()=>{
  for (const mode of ["lost","hidden","changed","replaced","fresh","attack","nearby","travel","stock",
      "expired","missing","declined","denied","paid","reset","unresolved","combat","low"]) {
    const f=constrainedField(17,-23);
    const {c,h,rows,pose,step,now,memory:m,key,combat,summary,calls}=f;
    const gate=f.visible();
    step(now);
    const g=c.goal;
    assert.equal(g.fieldSurvey,true,mode);
    pose.x+=21;
    gate.distance=2;
    if (mode==="lost") h.TryGetObjectAppraisal=()=>null;
    if (mode==="hidden") h.TryGetObjectState=()=>0x20;
    if (mode==="changed") h.TryGetObjectState=()=>0x14;
    if (mode==="replaced") gate.wcid++;
    if (mode==="fresh") h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{ints:{MaxLevel:5}}});
    if (mode==="attack") combat.attacker=77;
    if (mode==="nearby") rows[74]={flags:20,wcid:120,level:8,distance:39};
    if (mode==="travel") m.cooldown.recall=now+10000;
    if (mode==="stock") c.pack=()=>({free:12,kitUses:11});
    if (mode==="expired") summary.closed=now-REVIEW_MS+900;
    if (mode==="missing") h.TryGetVitae=()=>null;
    if (mode==="declined") h.TryGetVitae=()=>.82;
    if (mode==="denied") c.portalBook.deny(key,"quest-required");
    if (mode==="paid") m.economy.productive=now+250;
    if (mode==="reset") pose.x+=6;
    if (mode==="unresolved") pose.cellResolved=false;
    if (mode==="combat") combat.locked=45;
    if (mode==="low") c.stats.vitals[1].current=92;
    step(now+1300);
    assert.equal(g.contactAt,undefined,mode);
    assert.equal(m.portals[key],undefined);
    assert.deepEqual(calls,[],mode);
    assert.equal(m.cooldown.fieldSurvey,now+REVIEW_MS);
    if (c.goal===g) c.finish("interrupted");
    assert.equal(c.voyages.surveyReady(key),false,mode);
    c.detach();
  }
});

function closedWalk(mode="clear",sign=1,axis=0,session) {
  const {m,pose,now,north}=openMargins(), a=interruptedApproaches();
  const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
  const xy=(d,p=0)=>axis ? [x+p,y+d*sign]:[x+d*sign,y+p];
  const point=(d,p=0)=>{
    const [u,v]=xy(d,p),q=worldToOutdoorCell(u,v,pose.z);
    return {objCellId:q.lb,x:q.x,y:q.y,z:pose.z};
  };
  const at=now-(mode==="prolonged"?3*REVIEW_MS:600000);
  for(let i=0;i<12;i++) {
    const p=point(i*24);
    occupyLandblock(m,p,at-60000);
    if (mode==="gap" && i===4) continue;
    m.visits[tile(p)]=mode==="expired"?now-3*REVIEW_MS:mode==="newer"?at+120000:at-60000;
  }
  m.discovery.blocks.last=m.metrics.lastXpMs=at;
  if (mode==="death") m.recentDeaths=[at-30000];
  if (mode==="warning") m.danger[tile(point(168))]=now+120000;
  if (mode==="loss") m.strategy={blocks:{[point(192).objCellId>>>16]:{level:m.level,at,deaths:1}}};
  if (mode==="retreats") m.strategy={blocks:{[point(192).objCellId>>>16]:{level:m.level,at,paid:0,retreats:3}}};
  const enemy={...point(-54),guid:97,wcid:31,kind:"creature"};
  const blocked={...north,...point(-48),score:10};
  const path={...north,...point(48),score:-32};
  const free={...north,...point(0,48),score:60};
  const track=ms=>Array.from({length:49},(_,j)=>({at:ms-(48-j)*2400,xy:xy(8*(8-Math.abs(8-j%16)))}));
  const choices=(t,valid=()=>true,source=pose,goal=free,options=[free,path])=>
    a.departure(t,source,goal,options,m,track(t),session,valid);
  for (const t of [now-68000,now]) {
    a.mark(t-42000,pose,blocked,[enemy]);
    a.mark(t-30000,pose,blocked,[enemy]);
    choices(t);
  }
  return {a,m,pose,now,point,choices,free,path,blocked,track};
}

test("a blocked field can retrace an earlier approach to a pocket after two independent failures",()=>{
  const late=closedWalk("prolonged");
  assert.ok(late.choices(late.now+5000).detourHeading.backtrack);
  for (const axis of [0,1]) for (const sign of [-1,1]) {
    const {a,m,pose,now,point,choices,free,path}=closedWalk("clear",sign,axis);
    const choice=choices(now+5000);
    assert.ok(choice.detourHeading.backtrack);
    assert.equal(tile(choice),tile(path));
    assert.equal(choice.guid,undefined);
    assert.equal(free.detourHeading,undefined);
    let last=choice.detourHeading.backtrack;
    for(let i=1;i<=3;i++) {
      const q={...path,...point((i+1)*48)};
      const other={...free,...point(i*48,48)};
      const turn=choices(now+5000+i*8000,()=>true,point(i*48),other,[other,q]);
      assert.equal(tile(turn),tile(q));
      assert.ok(turn.detourHeading.backtrack<last);
      last=turn.detourHeading.backtrack;
    }
    a.clear();
    assert.ok(!choices(now+40000)?.detourHeading?.backtrack);
  }
});

test("a detour bearing cannot cross missing history, occupy ground, authorize a leg or survive progress",()=>{
  for (const mode of ["gap","warning","loss","retreats","newer","expired","death","safe choice","changed","fresh","paid",
      "entrance","supplier","unresolved","crossing","fresh warning","transfer","paused","distant","stalled","none"]) {
    const {a,m,now,point,choices,free,path}=closedWalk(mode);
    let valid=()=>true;
    let t=now+5000;
    if (mode==="safe choice") valid=q=>q!==path;
    if (mode==="none") valid=()=>false;
    if (mode==="changed") path.narrow=true;
    if (mode==="fresh") m.discovery.blocks.last=now+1000;
    if (mode==="paid") m.economy={productive:now+1000};
    if (["entrance","supplier","crossing"].includes(mode)) free.frontier={[mode]:true};
    if (mode==="fresh warning") m.danger[tile(point(48))]=now+90000;
    if (mode==="transfer") a.clear();
    if (mode==="paused") t+=124000;
    if (mode==="stalled") {
      choices(t);
      t+=31000;
    }
    const old=structuredClone(m),source=mode==="distant"?point(0,163):point(0);
    if (mode==="unresolved") source.cellResolved=false;
    const q=choices(t,valid,source);
    assert.deepEqual(m,old);
    assert.ok(!q?.detourHeading?.backtrack,mode);
    if (mode==="safe choice" || mode==="changed") {
      assert.equal(tile(q),tile(free));
      assert.ok(!choices(t+5000)?.detourHeading?.backtrack);
    }
    if (mode==="none") assert.equal(q,undefined);
  }
});

test("a detour bearing skips resident open sea and gives priority to a new landblock",async()=>{
  const {rememberSeaBlock}=await import("../app/terrain_water.js");
  const session={};
  const g=closedWalk();
  rememberSeaBlock(session,g.point(192).objCellId&0xffff0000,Array(81).fill(17));
  const water=closedWalk("clear",1,0,session);
  assert.ok(!water.choices(water.now+5000)?.detourHeading?.backtrack);
  const edge={...g.free,...g.point(0,97)};
  const from=g.point(0,46);
  assert.equal(g.choices(g.now+5000,()=>true,from,edge,[edge,{...g.path,...g.point(48,46)}]).objCellId,
    edge.objCellId);
});

async function anotherEntrance(t,mode="normal") {
  const f=await transferScene(t,"clear",mode==="no marker"?undefined:"Advertised once");
  const {c,memory:m,now,street,pose,gate,rows,key,landing,h}=f;
  leaveTransfer(f);
  for (let i=1;i<=9;i++) occupyLandblock(m,{...street,objCellId:street.objCellId+i*65536},c.now);
  const time=now+426000;
  c.now=time;
  Object.assign(pose,{...street,objCellId:street.objCellId+3*65536});
  m.elapsed=time;
  m.discovery.blocks.last=time-400000;
  m.metrics.lastXpMs=time-300000;
  const label=mode==="different"?"Advertised twice":"Advertised once";
  h.TryGetObjectAppraisal=guid=>({guid,identifySuccess:true,properties:{
    ints:{MinLevel:mode==="restricted" && guid===24?74:2},strings:{AppraisalPortalDestination:label}}});
  const wcid=mode==="type"?883:gate.wcid;
  rows[24]={...gate,wcid,distance:24,name:"Same"};
  const p={...h.TryGetObjectPosition(24),...rows[24],kind:"portal",guid:24};
  const other="portal:"+wcid+":"+tile(p);
  c.portalBook.read(p,other,undefined,true);
  return {...f,time,other,p};
}

test("a familiar type and destination marker can influence a trial without inheriting a route",async t=>{
  for (const mode of ["normal","type","different","no marker","failure","revoked","ambiguous","danger",
      "denied","old","expired","changed","restricted","other level","reward","unresolved","unclear","tired"]) {
    const f=await anotherEntrance(t,mode);
    const {c,memory:m,rows,step,key,time,other,p,landing,calls,h}=f;
    const prior=m.portals[key];
    rows[22]={...rows[24],wcid:909,distance:15};
    if (mode==="failure") m.places[other]={failures:1,at:time-1000};
    if (mode==="revoked") m.portalFacts[key].advertised++;
    if (mode==="ambiguous") {
      const alt={...prior.from,objCellId:prior.from.objCellId+65536};
      m.portals["portal:"+p.wcid+":"+tile(alt)]={...prior,from:alt,cell:landing+65536};
    }
    if (mode==="danger") m.danger[landing]=time+90000;
    if (mode==="denied") c.portalBook.deny(other,"quest-required");
    if (mode==="old") m.transfers[key].at=prior.visit.at=time-86400000;
    if (mode==="expired") m.portalFacts[key].at=time-86400000;
    if (mode==="changed") prior.cell++;
    if (mode==="other level") m.portalFacts[key].min=m.level+1;
    if (mode==="reward") m.economy.productive=time-5000;
    if (mode==="unresolved") h.TryGetObjectAppraisal=()=>null;
    if (mode==="unclear") delete m.transfers[key].signature;
    if (mode==="tired") c.stats.vitals[3].current=65;
    const original=structuredClone(prior);
    const similar=c.voyages.resemblance(other,p);
    const eligible=["normal","unresolved","tired"].includes(mode);
    assert.equal(!!similar,eligible,mode);
    if (similar) {
      assert.equal(similar.options,4);
      assert.ok(similar.net>0);
      assert.deepEqual(Object.keys(similar).sort(),["net","options"]);
      assert.equal(c.voyages.resemblance(other,p,similar.net+1),undefined);
    }
    assert.equal(c.voyages.transfer(other,p),undefined);
    assert.equal(c.voyages.repeatable(other,p),false);
    step(time+500);
    assert.equal(!!c.goal?.similar,mode==="normal",mode);
    if (mode==="normal") {
      assert.ok(c.goal.untried && !c.goal.repeatVisit);
      assert.equal(c.goal.key,other);
      assert.equal(c.goal.guid,24);
    }
    assert.deepEqual(calls,[]);
    assert.deepEqual(prior,original);
    assert.equal(m.portals[other],undefined);
    assert.equal(m.transfers[other],undefined);
    c.detach();
  }
});

test("a suspected connection competes on walking time and ranks below the proved entrance",async t=>{
  for (const mode of ["suggest","known","ambiguous","slow","missing","changed","revoked","blocked","restricted"]) {
    const f=await anotherEntrance(t,mode==="ambiguous"?"different":mode);
    const {c,memory:m,key,time,pose,p,other,events,calls}=f;
    // The remembered entrance is still far away. Place the observer
    // between two untried entrances and compare the two directions.
    const src=m.portals[key].from;
    if (mode!=="known") {
      const origin=worldXY(src.objCellId,src.x,src.y);
      const far=worldToOutdoorCell(origin[0]+4080,origin[1],pose.z);
      Object.assign(pose,{objCellId:far.lb,x:far.x,y:far.y});
    }
    const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
    const mark=(d,type,like)=>{
      const q=worldToOutdoorCell(x+d,y,pose.z);
      const r={objCellId:q.lb,x:q.x,y:q.y,z:q.z ?? pose.z,at:time};
      const id="portal:"+type+":"+tile(r);
      m.portalFacts[id]=like ? {...m.portalFacts[other]} : {wcid:type,at:time};
      (m.discovery.openings ??= {})[id]=r;
      return id;
    };
    const near=mark(-160,404,false), suspected=mark(208,p.wcid,true);
    const speed=mode==="slow"?10:58;
    const track=mode==="missing"?[]:[0,1,2].map(i=>({at:time-20000+i*10000,xy:[i*speed,0]}));
    if (mode==="blocked") m.cooldown["seek:"+suspected]=time+120000;
    const seek=()=>c.voyages.direction(pose,track,c.interactions.model.eligibleOpening);
    const lead=seek();
    const wins=["suggest","changed","revoked"].includes(mode);
    assert.equal(lead?.key,mode==="known"?key:wins?suspected:near,mode);
    assert.equal(!!lead.similar,wins,mode);
    const e=events.findLast(e=>e.type==="entrance-search");
    assert.equal(!!e.similar,wins);
    if (wins) {
      assert.equal(e.expected,undefined);
      assert.equal(e.repeat,false);
      assert.equal(lead.guid,undefined);
      if (mode==="changed") m.portalFacts[suspected].advertised++;
      if (mode==="revoked") c.portalBook.deny(suspected,"quest-required");
      c.now++;
      assert.equal(!!seek(),mode==="suggest",mode);
    }
    assert.equal(m.portals[suspected],undefined);
    assert.equal(m.transfers[suspected],undefined);
    assert.deepEqual(calls,[]);
    c.detach();
  }
});

test("a fresh count can remove the early transfer when different exits lose access",async t=>{
  for (const mode of ["still open","denied","restricted","cooldown","exhausted"]) {
    const f=await transferScene(t);
    const {c,memory:m,step,now,landing,key,rows}=f;
    const g=c.goal;
    assert.equal(g.departure,"connections");
    const others=Object.entries(rows).filter(([i,p])=>+i!==g.guid && p.wcid>=550).slice(0,2);
    assert.equal(others.length,2);
    for (const [i,p] of others) {
      const id="portal:"+p.wcid+":"+landing;
      if (mode==="denied") c.portalBook.deny(id,"quest-required");
      if (mode==="restricted") {
        m.portalFacts[id].min=m.level+1;
        delete rows[i];
      }
      if (mode==="cooldown") m.cooldown[id]=now+120000;
      if (mode==="exhausted") m.places[id]={streak:3};
    }
    step(now+14100);
    assert.equal(c.voyages.leave()==="connections",mode==="still open",mode);
    assert.equal(c.goal?.departure==="connections",mode==="still open",mode);
    assert.equal(m.transfers?.[key],undefined);
    c.detach();
  }
});

test("a recent interchange landing can lose value before a field rate exists",async t=>{
  for (const mode of ["death","retreats","clean","old","grown"]) {
    const f=await transferScene(t);
    const {c,now,memory:m,key}=f;
    const exit=leaveTransfer(f);
    c.now=now+426000;
    for (let i=1;i<=9;i++) occupyLandblock(m,{...exit,objCellId:exit.objCellId+i*65536},c.now);
    delete m.strategy.plan;
    m.strategy.blocks[exit.objCellId>>>16]={at:mode==="old"?c.now-86400000:c.now-200000,
      level:mode==="grown"?m.level-1:m.level,retreats:mode==="retreats"?2:0,paid:0,
      deaths:mode==="clean" || mode==="retreats"?0:1,ms:110000};
    const offer=c.voyages.transfer(key,m.portals[key].from);
    assert.equal(offer.options,mode==="death" || mode==="retreats" ? 3 : 4,mode);
    assert.equal(offer.unknown,3);
    c.detach();
  }
});

test("a coastal scout can turn away from a bearing behind known open sea",async()=>{
  const {rememberSeaBlock,crossesSea}=await import("../app/terrain_water.js");
  for (const mode of ["original","late","partial","different session","closed"]) {
    const {m,now,pose,north,south}=openMargins(), session={};
    delete m.discovery.blocks;
    const start=pose.objCellId>>>16;
    for(let i=-4;i<=0;i++) for(let j=-4;j<=4;j++)
      occupyLandblock(m,{...pose,objCellId:(start+i*256+j)*65536+1},now-80000);
    m.sanctuary={...pose,objCellId:pose.objCellId-6*256*65536,wcid:479,at:now-120000};
    m.bearing=0;
    const east={...north,x:pose.x+48,y:pose.y};
    const choose=t=>frontierChoice(east,[east,north,south],m,pose,t,()=>true,undefined,
      undefined,[],{session});
    const wet=(i,j,q=Array(81).fill(17))=>rememberSeaBlock(mode==="different session"?{}:session,
      (start+i*256+j)*65536,q);
    for(let j=-5;j<=5;j++) wet(1,j);
    if (mode==="late") {
      wet(1,0,Array(81).fill(5));
      assert.equal(choose(now-1000),east);
      wet(1,0);
    }
    if (mode==="partial") wet(1,0,[0,...Array(80).fill(17)]);
    if (mode==="closed") for(let i=-4;i<=0;i++) {
      wet(i,-5);wet(i,5);
      for(let j=-5;j<=5;j++) wet(-5,j);
    }
    const old=structuredClone(m.discovery.blocks),q=choose(now);
    const r=m.discovery.frontier;
    const water=["original","late"].includes(mode);
    assert.equal(!!q.frontier?.skirtSea,water,mode);
    assert.equal(!!q.frontier?.beyondSea,mode==="closed",mode);
    assert.equal(crossesSea(session,...worldXY(pose.objCellId,pose.x,pose.y),r.x,r.y),mode==="closed");
    if (mode==="closed") {
      wet(1,0,Array(81).fill(5));
      const clear=choose(now+1000);
      assert.equal(clear.frontier?.block,start+256);
      assert.equal(clear.frontier?.beyondSea,undefined);
    }
    assert.deepEqual(m.discovery.blocks,old);
  }
});

test("a scout can leave familiar ground along a shore as more water comes into view",async()=>{
  const {rememberSeaBlock,crossesSea}=await import("../app/terrain_water.js");
  for (const penalty of [0,19,21]) {
    const f=freeExplorer(penalty);
    const {c,memory:m,pose,h,tick,now,step,calls}=f;
    h.s={};
    m.visits={};
    delete m.discovery.blocks;
    const x=pose.objCellId>>>24;
    for (let i=-4;i<=0;i++) for (let j=-4;j<=4;j++)
      occupyLandblock(m,{...pose,objCellId:pose.objCellId+(i*256+j)*65536},now-600000);
    m.sanctuary={...pose,wcid:588,objCellId:pose.objCellId-10*256*65536,at:now-800000};
    tick(now-45000);
    m.economy.productive=m.discovery.blocks.last=now-300000;
    const known=m.discovery.blocks.count;
    let skirted=0;
    for (let n=0;n<41 && m.discovery.blocks.count===known;n++) {
      const block=pose.objCellId>>>16,y=block&255;
      assert.ok(block>>>8<=x);
      if ((block>>>8)===x) for(let j=-1;j<=1;j++)
        rememberSeaBlock(h.s,((x+1)*256+y+j)*65536,Array(81).fill(17));
      step(now+n*6500);
      const g=c.goal;
      assert.equal(g.kind,"scout",penalty);
      if (g.frontier?.skirtSea) skirted++;
      assert.ok(g.distance<=54.01 && !g.guid);
      const a=worldXY(pose.objCellId,pose.x,pose.y),b=worldXY(g.objCellId,g.x,g.y);
      assert.equal(crossesSea(h.s,...a,...b),false);
      c.finish("success");
      Object.assign(pose,{objCellId:g.objCellId,x:g.x,y:g.y,z:g.z});
    }
    assert.ok(skirted>0,penalty);
    assert.ok(m.discovery.blocks.count>known,penalty);
    assert.deepEqual(calls,[]);
    c.detach();
  }
});

// The earlier approach was clear. The closest unvisited block is back
// beyond the two confirmed bouts of circling. Make the old bearing point
// the same way so its cache and the general outward preference both matter.
function beyondPocket(sign=1,axis=0,mode="clear",span=5) {
  const {a,m,now,point}=closedWalk(mode,sign,axis);
  delete m.discovery.blocks;
  for (let i=0;i<=span;i++) for (let j=-5;j<=5;j++) {
    if (mode==="opening" && !i && j===1) continue;
    occupyLandblock(m,point(i*192,j*192),now-600000);
  }
  m.sanctuary={...point(12*192),at:now-900000};
  const pocket=(time,u=192)=>a.leftBehind(time,point(u),m);
  const step=(time,u=192,intent,lead,clear=()=>true)=>{
    const back={...point(u-48),kind:"scout",score:0}, out={...point(u+48),kind:"scout",score:0};
    return frontierChoice(back,[back,out],m,point(u),time,clear,lead,undefined,[],
      {intent,pocket:pocket(time,u)});
  };
  return {a,m,now,point,pocket,step};
}

test("leaving two stalled approaches reprices a cached reverse bearing in each direction",()=>{
  for (const axis of [0,1]) for (const sign of [-1,1]) for (const mode of ["clear","gap"]) {
    const {m,now,point,pocket,step}=beyondPocket(sign,axis,mode);
    const original=structuredClone(m.discovery.blocks);
    assert.equal(pocket(now+14000,144),undefined);
    const prior=step(now+15000,144);
    assert.equal(tile(prior),tile(point(96)));
    assert.equal(prior.frontier.backCost,undefined);
    const next=step(now+25000);
    assert.equal(tile(next),tile(point(240)));
    assert.equal(next.frontier.backCost,0);
    assert.notEqual(next.frontier.block,prior.frontier.block);
    assert.ok(pocket(now+26000).cost>0 && pocket(now+26000).cost<=576);
    assert.deepEqual(m.discovery.blocks,original);
    assert.deepEqual(m.discovery.frontier.misses,[]);
    assert.deepEqual(m.danger,{});
    assert.equal(step(now+180000).frontier.backCost,0);
    const ordinary=step(now+205000);
    assert.equal(tile(ordinary),tile(point(144)));
    assert.equal(ordinary.frontier.backCost,undefined);
  }
});

test("an escaped pocket releases after progress, a new home, a loss or a discontinuity",()=>{
  for (const mode of ["block","paid","bind","death","clock","far","cell","fight","unresolved"]) {
    const {a,m,now,point,pocket}=beyondPocket();
    const t=now+29000;
    assert.ok(pocket(t),mode);
    const pose=point(192);
    if (mode==="block") occupyLandblock(m,point(1152),t);
    if (mode==="paid") m.economy={productive:t};
    if (mode==="bind") m.sanctuary.at=t;
    if (mode==="death") m.recentDeaths=[t];
    if (mode==="far") Object.assign(pose,point(1344));
    if (mode==="cell") pose.objCellId=(pose.objCellId&0xffff0000)+0x132;
    if (mode==="fight") a.clear();
    if (mode==="unresolved") pose.cellResolved=false;
    assert.equal(a.leftBehind(mode==="clock"?now-1:t+1000,pose,m),undefined,mode);
    assert.equal(pocket(t+2000),undefined,mode);
  }
});

test("a stalled bearing cannot replace work, choose a blocked step or conceal an opening",()=>{
  for (const mode of ["supplier","entrance","returning","hunt","blocked"]) {
    const {now,point,step}=beyondPocket();
    const p=point(-192), [x,y]=worldXY(p.objCellId,p.x,p.y);
    const lead=mode==="supplier"?{x,y,supplier:true}:mode==="entrance"?{x,y,key:"fresh"}:undefined;
    const intent={mode:mode==="hunt"?"hunt":"explore",returning:mode==="returning"};
    const q=step(now+32000,192,intent,lead,
      g=>mode!=="blocked" || tile(g)===tile(point(144)));
    assert.equal(q.frontier?.backCost,undefined,mode);
    assert.equal(tile(q),tile(point(144)),mode);
    if (mode==="supplier") assert.ok(q.frontier.supplier);
    if (mode==="entrance") assert.equal(q.frontier.entrance,"fresh");
  }
  const {a,m,point,now}=beyondPocket(1,0,"opening");
  const out={...point(168,164),kind:"scout"}, back={...point(72,164),kind:"scout"};
  const pose=point(120,164), t=now+30000;
  const recent=a.leftBehind(t,pose,m);
  assert.ok(recent);
  const q=frontierChoice(out,[out,back],m,pose,t,()=>true,undefined,undefined,[],{pocket:recent});
  assert.ok(q.frontier.crossing);
  assert.equal(tile(q),tile(back));
});

test("an expensive reverse bearing remains available if alternatives demand much longer walks",()=>{
  const {now,step,point}=beyondPocket(1,0,"clear",9);
  const q=step(now+34000);
  assert.ok(q.frontier.backCost>0 && q.frontier.backCost<=576);
  assert.equal(tile(q),tile(point(144)));
});

test("a free scout can keep his heading after actually walking out of a repeated stall",()=>{
  for (const sign of [1,-1]) {
    const rows={}, f=scene(rows), {c,memory:m,h,step,events}=f;
    const pose=h.snap.pose, base=3100000;
    let foe;
    Object.assign(pose,{x:96,y:96,cellResolved:true});
    c.pack=()=>({free:17,kitUses:32});
    h.TryGetObjectPosition=()=>foe;
    h.TryGetVitae=()=>.88;
    const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
    const point=(along,v=0)=>{
      const q=worldToOutdoorCell(x+sign*along,y+v,pose.z);
      return {objCellId:q.lb,x:q.x,y:q.y,z:pose.z};
    };
    m.sanctuary={...point(9*192),wcid:123,at:400000};
    m.progress=m.metrics.lastXpMs=m.economy.productive=base-1800000;
    for(let i=0;i<=4;i++) for(let j=-4;j<=4;j++)
      occupyLandblock(m,point(i*192,j*192),base-1450000);
    const prior=m.discovery.blocks.count;
    // Two bouts of interrupted scouting, then an observed walk clear.
    for (let i=0;i<144;i++) {
      const t=base+1500*i;
      pose.x=64+8*(8-Math.abs(8-i%16));
      if (c.goal) c.finish("success");
      step(t);
      if (!c.goal || c.goal.kind!=="scout" || i%12!==2) continue;
      const a=c.goal.bearing;
      rows[8]={flags:20,wcid:443,level:60,distance:51};
      foe={...pose,x:pose.x+51*Math.cos(a),y:pose.y+51*Math.sin(a)};
      step(t+600);
      delete rows[8];
    }
    for(let i=0;i<25;i++){
      Object.assign(pose,point(i*8));
      if(c.goal)c.finish("success");
      step(base+216000+i*1200);
    }
    // Let the controller choose all remaining legs.
    let n=0, turns=0;
    while (n++<20 && c.goal?.kind==="scout" && m.discovery.blocks.count===prior) {
      const g=c.goal;
      if(g.frontier?.backCost!=null) turns++;
      const [a]=worldXY(g.objCellId,g.x,g.y);
      assert.ok(sign*(a-x)>=32);
      c.finish("success");
      Object.assign(pose,{objCellId:g.objCellId,x:g.x,y:g.y,z:pose.z});
      step(base+245000+6500*n);
    }
    assert.ok(events.filter(e=>e.type==="outcome" && e.obstructions).length>=4);
    assert.ok(turns>0);
    assert.equal(m.discovery.blocks.count,prior+1);
    assert.ok(sign*(worldXY(pose.objCellId,pose.x,pose.y)[0]-x)>4*192);
    c.detach();
  }
});

async function recoveringInterchange(t,penalty=14) {
  const f=await transferScene(t);
  leaveTransfer(f);
  const {c,memory:m,rows,key,pose,now,h,street,gate}=f;
  const a=now+521000;
  c.pack=()=>({free:11,kitUses:12});
  h.TryGetVitae=()=>1-penalty/100;
  for (let i=1;i<=9;i++) occupyLandblock(m,{...street,objCellId:street.objCellId+i*65536},c.now);
  Object.assign(pose,street);
  const tick=ms=>{c.now=m.elapsed=ms;c.observe({wall:180000+6*REVIEW_MS+100000+ms-a});};
  const step=ms=>{tick(ms);c.bot.kernel.aux.slots[0].tick();};
  tick(a-46000);
  m.economy.productive=m.strategy.lastPaid=m.metrics.lastXpMs=a-400000;
  const review=m.economy.last={ms:1200000,closed:a-100000,travel:1000000,rate:30000,
    target:120000,deaths:0,projectedLossMs:160000};
  m.strategy.last={ms:1100000,retreats:0,deaths:0};
  const block=pose.objCellId>>>16;
  for(let i=1;i<=3;i++) m.strategy.blocks[block+i]={level:m.level,at:a-100000,overAt:a-i*80000};
  m.discovery.blocks.last=a-500000;
  const show=()=>{rows[11]=gate;gate.distance=15;};
  const track=[0,1,2].map(i=>({at:a-20000+i*10000,xy:[i*51,0]}));
  return {...f,tick,step,a,show,track,review};
}

test("a confirmed interchange can compete for a single recovery trial after a new trigger",async t=>{
  for (const mode of ["near","priced","severe","slow","stale","no trigger","stale trigger","rest",
      "visit","damage","busy","stock","failed","cooldown","entry","exit","moved","expired","door"]) {
    const f=await recoveringInterchange(t,mode==="severe"?20:mode==="near"?6:19);
    const {c,memory:m,tick,step,a,show,key,pose,track,street,rows,h,review,landing,calls,events}=f;
    if (mode==="no trigger") h.TryGetObjectState=()=>0x14;
    show();
    tick(a-500);
    delete rows[11];
    Object.assign(pose,{...street,objCellId:street.objCellId+2*65536});
    tick(a);
    const v=m.portals[key].visit, p=m.discovery.openings[key];
    if (mode==="stale") m.portalFacts[key].at=a-REVIEW_MS;
    if (mode==="stale trigger") p.triggerAt=a-REVIEW_MS;
    if (mode==="rest") review.projectedLossMs=540000;
    if (mode==="slow") track.forEach((r,i)=>{r.xy[0]=i*7;});
    if (mode==="visit") v.risk=true;
    if (mode==="damage") v.lowHp=78;
    if (mode==="busy") m.economy.productive=a-1000;
    if (mode==="stock") c.pack=()=>({free:11,kitUses:11});
    if (mode==="failed") m.places[key].failures=1;
    if (mode==="cooldown") m.cooldown.fieldSurvey=a+5;
    if (mode==="entry") m.portalFacts[key].min=m.level+1;
    if (mode==="exit") for (const i of [551,552]) m.portalFacts["portal:"+i+":"+landing].min=m.level+1;
    if (mode==="moved") p.x+=2;
    if (mode==="expired") m.transfers[key].at-=90000000;
    if (mode==="door") m.portals[key].from.objCellId+=0x100;
    const lead=c.voyages.direction(pose,track,()=>true);
    const go=["near","priced"].includes(mode);
    assert.equal(!!lead?.transfer,go,mode);
    if (go) {
      assert.equal(lead.key,key);
      assert.ok(lead.repeat && lead.transfer.net>0);
      assert.ok(lead.walk>0 && 1.3*lead.walk+v.inside+v.recovery<lead.allowance);
      const log=events.find(e=>e.type==="entrance-search" && e.fieldSurvey);
      assert.ok(log?.transfer);
      assert.equal(log.expected,undefined);
      assert.equal(m.cooldown.fieldSurvey,a+REVIEW_MS);
      assert.ok(!c.voyages.surveyAllowance());
      assert.ok(!c.voyages.surveyReady(key,true));
      Object.assign(pose,street);
      show();
      step(a+12000);
      assert.ok(c.goal?.fieldSurvey && c.goal.repeatVisit && !c.goal.untried && c.goal.transfer);
      assert.equal(c.goal.key,key);
      assert.equal(c.goal.entryPenalty,c.lastPenalty);
      assert.equal(v.xp,0);
      assert.deepEqual(calls,[]);
    }
    c.detach();
  }
});

test("a recovering interchange trial still needs fresh contact and matching observed passage",async t=>{
  for (const mode of ["cross","trigger","appraisal","changed","reserve","penalty","time","sick","recall","route"]) {
    const f=await recoveringInterchange(t,16);
    const {c,h,step,memory:m,a,show,pose,rows,key,landing,calls}=f;
    const r=m.portals[key], entered=r.at;
    show();step(a);
    assert.ok(c.goal?.fieldSurvey && c.goal.transfer && c.goal.repeatVisit,mode);
    pose.x+=13;
    rows[11].distance=2;
    if (mode==="trigger") h.TryGetObjectState=()=>0x14;
    if (mode==="appraisal") h.TryGetObjectAppraisal=()=>null;
    if (mode==="changed") h.TryGetObjectWcid=g=>g===11?9876:0;
    if (mode==="reserve") c.pack=()=>({free:11,kitUses:11});
    if (mode==="penalty") h.TryGetVitae=()=>.81;
    if (mode==="time") m.economy.last.closed=a-REVIEW_MS;
    if (mode==="sick") c.stats.vitals[1].current=78;
    if (mode==="recall") m.cooldown.recall=a+5000;
    if (mode==="route") m.transfers[key].cell++;
    step(a+1400);
    assert.equal(!!c.goal?.contactAt,mode==="cross",mode);
    assert.equal(m.portals[key].at,entered,mode);
    if (mode==="cross") {
      c.now=a+2100;
      c.arrived(landing);
      assert.equal(m.portals[key].at,a+2100);
    }
    assert.deepEqual(calls,[],mode);
    c.detach();
  }
});

function missedRegion(injury=17) {
  const {m,c,plan,db,pose,state,tick,good,place}=decisionGround();
  tick();
  const t=c.now, block=pose.objCellId>>>16;
  const pt=(i,j)=>place(block+i*256+j,96);
  pose.x=pose.y=96;
  m.vitae=injury;
  const safe={...state,vitae:injury};
  m.sanctuary={...pt(0,11),at:t-4*REVIEW_MS};
  db.lastPaid=m.economy.productive=t-2*REVIEW_MS;
  db.plan={start:t,mode:"explore",reference:16000,bonus:8000,estimate:17000,risk:2000};
  db.slot=m.economy.slot;
  const budget=m.economy.last={ms:1200000,closed:t-15000,travel:1100000,rate:6750,
    target:96000,deaths:0,projectedLossMs:120000};
  db.last={ms:1100000,retreats:0,deaths:0,paid:0,newMs:80000};
  for (let i=-4;i<=4;i++) for (let j=0;j<=2;j++) occupyLandblock(m,pt(i,j),t-3*REVIEW_MS);
  const receipts=[];
  for(let i=0;i<3;i++){
    const p=pt(0,6+i);
    occupyLandblock(m,p,t-3*REVIEW_MS);
    const b=p.objCellId>>>16, last=db.lastPaid-i*60000;
    db.blocks[b]={...good(p),last,at:last+5000,paid:2,xp:1750,ms:110000};
    receipts.push(db.blocks[b]);
    db.blocks[block-i*256]={level:m.level,at:t-20000,overAt:t-(1+i)*45000};
  }
  const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
  const track=Array.from({length:9},(_,i)=>({at:t-(8-i)*2300,xy:[x,y-(8-i)*13]}));
  const scout=dy=>({...pose,y:pose.y+dy,score:0,kind:"scout"});
  const choose=(intent=plan.intent(safe),path=track,threats=[],lead,allow=()=>true,at=t)=>{
    const south=scout(-48), north=scout(48);
    return frontierChoice(south,[south,north],m,pose,at,allow,lead,null,threats,{intent,track:path});
  };
  return {m,db,plan,t,block,pose,pt,scout,safe,budget,track,receipts,choose};
}

test("a whole poor walking review can redirect one scout toward the better side of a difficulty band",()=>{
  for (const injury of [0,7,16,19]) {
    const {m,db,plan,pose,t,safe,block,choose}=missedRegion(injury);
    if (!injury) delete m.cooldown;
    const search=plan.intent(safe);
    assert.ok(search.widenMs>0 && search.widenMs<=REVIEW_MS/2);
    const visited=structuredClone(m.discovery.blocks), prices=structuredClone(db);
    const usual=choose({...search,widenMs:undefined});
    assert.ok(usual.y<pose.y);
    const q=choose();
    assert.ok(q.y>pose.y && !q.guid);
    assert.ok(q.frontier.earningShift>0 && q.frontier.earningShift<=288);
    assert.equal(q.frontier.earningBlocks,3);
    assert.equal(q.frontier.block,block+3);
    assert.deepEqual(visited,m.discovery.blocks);
    assert.deepEqual(prices,db);
    assert.equal(choose(search,undefined,[],undefined,undefined,t+14000).frontier.earningBlocks,3);
    const stop=choose(search,undefined,[],undefined,undefined,t+15000);
    assert.ok(stop.y<pose.y);
    assert.equal(stop.frontier.earningShift,undefined);
    delete m.discovery.frontier.block;
    assert.equal(choose(search,undefined,[],undefined,undefined,t+20000).frontier.earningShift,undefined);
    assert.deepEqual(visited,m.discovery.blocks);
  }
});

test("the wider outdoor search needs both the reserve and a full review of familiar unpaid travel",()=>{
  for (const mode of ["deaths","retreats","travel","fresh","paid","early","few","short","risk","cheap","stale",
      "wrong","slot","clock","new","bad loss","injury","fatigue","stock","penalty","unknown","recent"]) {
    const {m,db,plan,t,block,safe,budget}=missedRegion();
    if (mode==="retreats") db.window.retreats++;
    if (mode==="deaths") db.last.deaths++;
    if (mode==="travel") budget.travel=budget.ms*.5;
    if (mode==="fresh") db.last.newMs=db.last.ms/4;
    if (mode==="paid") db.last.paid++;
    if (mode==="early") db.lastPaid=t-REVIEW_MS+100;
    if (mode==="few") delete db.blocks[block-256].overAt;
    if (mode==="short") db.last.ms=budget.ms*.5;
    if (mode==="risk") budget.projectedLossMs=REVIEW_MS;
    if (mode==="cheap") budget.rate=budget.target;
    if (mode==="stale") budget.closed=t-REVIEW_MS;
    if (mode==="wrong") db.plan.mode="hunt";
    if (mode==="slot") db.slot++;
    if (mode==="clock") budget.closed=t+1;
    if (mode==="new") m.economy.productive=t-15000;
    if (mode==="bad loss") m.lossAt=t-100;
    if (mode==="injury") safe.health=.94;
    if (mode==="fatigue") safe.stamina=.79;
    if (mode==="stock") safe.stock=5;
    if (mode==="penalty") m.vitae=safe.vitae=20;
    if (mode==="unknown") m.vitae=0;
    if (mode==="recent") m.recentDeaths=[t-800000];
    assert.equal(plan.intent(safe)?.widenMs,undefined,mode);
  }
});

test("distant earnings need current, independent, consistent and safe occupied blocks",()=>{
  for (const mode of ["wrong level","unmatched","rate","empty","loss","flight","danger","passed","stops",
      "deferred","time","future","older","previous life","new home","invalid","indoor","alias","unvisited",
      "uneven","opposite","threat","short track","slow","not free","hunt","lead","blocked"]) {
    const {m,db,plan,t,pose,pt,safe,receipts,track,choose}=missedRegion();
    const q=receipts[2], b=q.p.objCellId>>>16;
    let threats=[],lead;
    const intent=plan.intent(safe);
    if (mode==="wrong level") q.level++;
    if (mode==="unmatched") q.paid=0;
    if (mode==="rate") q.xp=100;
    if (mode==="empty") q.ms=0;
    if (mode==="loss") q.deaths++;
    if (mode==="flight") q.retreats++;
    if (mode==="danger") m.danger[tile(q.p)]=t+5000;
    if (mode==="passed") q.dry=2;
    if (mode==="stops") q.overAt=t-90000;
    if (mode==="deferred") q.deferred=t+7000;
    if (mode==="time") q.at=q.last-1;
    if (mode==="future") q.last=q.at=t+1;
    if (mode==="older") q.last=t-7*3600000;
    if (mode==="previous life") m.recentDeaths=[q.last+500];
    if (mode==="new home") m.sanctuary.at=q.last+500;
    if (mode==="invalid") q.p.x=192;
    if (mode==="indoor") q.p.objCellId+=0x200;
    if (mode==="alias") q.p=receipts[1].p;
    if (mode==="unvisited") m.discovery.blocks.words[b>>>5]&=~(1<<(b&31));
    if (mode==="uneven") q.ms=5000;
    if (mode==="opposite") {
      delete db.blocks[b];
      q.p=pt(0,-8);
      occupyLandblock(m,q.p,t-3*REVIEW_MS);
      db.blocks[q.p.objCellId>>>16]=q;
    }
    if (mode==="threat") threats=[q.p];
    if (mode==="short track") track.length=2;
    if (mode==="slow") track.forEach((p,i)=>{p.xy[1]=i;});
    if (mode==="not free") intent.returning=true;
    if (mode==="hunt") intent.mode="hunt";
    if (mode==="lead") {
      const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
      lead={key:"test",x,y:y-250};
    }
    const selected=choose(intent,track,threats,lead,p=>mode!=="blocked" || p.y<pose.y);
    assert.ok(selected.y<pose.y,mode);
    assert.equal(selected.frontier?.earningShift,undefined,mode);
    if (mode==="lead") assert.equal(selected.frontier.entrance,"test");
  }
});
test("a new block, a safety change or fresh earnings ends a wider field choice without renewing it",()=>{
  for (const mode of ["progress","near","threat","review","spent","supply","payment"]) {
    const {m,db,plan,safe,t,budget,choose,pose,track,pt}=missedRegion();
    const q=choose();
    assert.equal(q.frontier.earningBlocks,3);
    const before=structuredClone(m.discovery.blocks);
    if (mode==="progress") occupyLandblock(m,pt(0,3),t+6000);
    if (mode==="near") m.recentDeaths=[t-1200];
    if (mode==="threat") db.window.retreats++;
    if (mode==="review") budget.rate=budget.target;
    if (mode==="spent") delete m.discovery.frontier.block;
    if (mode==="supply") safe.stock=3;
    if (mode==="payment") db.lastPaid=t;
    const intent=plan.intent(safe);
    const other=choose(intent,track,[],undefined,undefined,t+7000);
    assert.equal(other.frontier?.earningShift,undefined,mode);
    assert.ok(other.y<pose.y,mode);
    if (mode!=="progress") assert.deepEqual(m.discovery.blocks,before);
    if (mode==="spent") {
      budget.closed++;
      assert.equal(choose().frontier.earningBlocks,3);
    }
  }
});

test("a measured slow walk discounts the field shift and a fresh clear crossing can win",()=>{
  const {m,plan,safe,t,choose,pose,scout,track}=missedRegion();
  track.forEach((r,i)=>{r.xy[0]=0;r.xy[1]=i*4;});
  const intent=plan.intent(safe), q=choose(intent,track);
  assert.ok(q.frontier.earningShift>0 && q.frontier.earningShift<288);
  const oneWay=Math.abs(q.frontier.earningShift)*2300/4;
  assert.ok(2*oneWay<=intent.widenMs/2+1150);
  pose.y=30;
  const [x,y]=worldXY(pose.objCellId,pose.x,pose.y-48);
  const p=worldToOutdoorCell(x,y,pose.z);
  const south={...scout(-48),objCellId:p.lb,x:p.x,y:p.y};
  const north=scout(48);
  const first=frontierChoice(north,[north,south],m,pose,t+2000,()=>true,undefined,undefined,[],{intent,track});
  assert.ok(first.frontier.crossing);
  assert.equal(first,south);
});

function unconfirmedSighting(penalty=18,d=570) {
  const f=constrainedField(penalty,d);
  const {c,field,now,memory:m,record,key,pose}=f;
  m.economy.productive=m.strategy.lastPaid=now-2*REVIEW_MS;
  field.paid=0;
  field.newMs=30000;
  record.at=m.portalFacts[key].at=now-2*REVIEW_MS;
  delete record.triggerAt;
  const seek=()=>c.voyages.direction(pose,f.track,c.interactions.model.eligibleOpening);
  return {...f,seek};
}

test("a familiar poor field can justify one look at a personally appraised entrance",()=>{
  for (const mode of ["old","prior trigger","light","high","inactive","checked","fresh","stale","old facts",
      "future","no receipt","wrong","known","denied","quest","level","deaths","bad","high price","stock",
      "short","distant","successful","discovery","no stops","recent gain","failure","held","uncertain","lost"]) {
    const d=mode==="short"?100:mode==="distant"?2900:650;
    const {c,seek,key,record,now,memory:m,field,block,summary,pose,calls,events}=unconfirmedSighting(
      mode==="light"?6:mode==="high"?20:17,d);
    const facts=m.portalFacts[key];
    if (mode==="prior trigger") record.triggerAt=record.at;
    if (mode==="inactive") record.inactiveAt=record.at;
    if (mode==="checked") record.checked=now-120000;
    if (mode==="fresh") record.at=now-45000;
    if (mode==="stale") record.at=now-6*3600000;
    if (mode==="old facts") facts.at=now-6*3600000;
    if (mode==="future") record.at=now+100;
    if (mode==="no receipt") delete m.portalFacts[key];
    if (mode==="wrong") facts.wcid++;
    if (mode==="known") m.portals[key]={wcid:facts.wcid,from:record,at:record.at,cell:0x41020109};
    if (mode==="denied") m.portalDenials={[key]:{at:now}};
    if (mode==="quest") facts.requiresQuest=true;
    if (mode==="level") facts.min=m.level+1;
    if (mode==="deaths") m.recentDeaths=[now-45000];
    if (mode==="bad") m.danger[tile(record)]=now+5000;
    if (mode==="high price") summary.projectedLossMs=570000;
    if (mode==="stock") c.pack=()=>({free:11,kitUses:11});
    if (mode==="successful") field.paid=1;
    if (mode==="discovery") field.newMs=field.ms*.5;
    if (mode==="no stops") delete m.strategy.blocks[block+2].overAt;
    if (mode==="recent gain") m.economy.productive=m.strategy.lastPaid=now-350000;
    if (mode==="failure") m.places[key]={failures:1};
    if (mode==="held") m.cooldown.fieldSurvey=now+2000;
    if (mode==="uncertain") pose.cellResolved=false;
    if (mode==="lost") m.lossAt=now-1000;
    const go=["old","prior trigger","light"].includes(mode);
    const lead=seek();
    assert.equal(!!lead,go,mode);
    if (go) {
      assert.ok(lead.inspect && lead.walk>0 && 1.3*lead.walk<lead.allowance);
      assert.ok(!lead.guid && !lead.repeat && !lead.transfer);
      assert.equal(lead.key,key);
      assert.equal(record.checked,now);
      assert.equal(m.cooldown.fieldSurvey,now+REVIEW_MS);
      assert.equal(c.voyages.surveyReady(key),false);
      assert.equal(c.voyages.surveyAllowance(key),undefined);
      assert.ok(events.some(e=>e.type==="entrance-search" && e.inspect && e.fieldSurvey));
      assert.deepEqual(m.portals,{});
    }
    assert.ok(!c.goal && !m.pending);
    assert.deepEqual(calls,[]);
    c.detach();
  }
});

test("a second look stops outside contact and requires new live evidence to enter",()=>{
  for (const mode of ["valid","absent","inert","missing","moved","offset","marker","hidden","late","costly","low","different","revoked"]) {
    const {c,now,tick,step,pose,memory:m,seek,key,record,visible,events,calls,rows,h}=unconfirmedSighting();
    if (mode==="marker") m.portalFacts[key].advertised=1400200;
    const a=seek();
    assert.ok(a.inspect);
    Object.assign(pose,record);
    pose.x-=16;
    c.now=m.elapsed=now+60000;
    assert.equal(seek(),undefined);
    assert.equal(c.voyages.surveyReady(key),false);
    assert.equal(c.goal,undefined);
    if (mode!=="absent") visible(16);
    if (mode==="inert") h.TryGetObjectState=()=>0x14;
    if (mode==="missing") h.TryGetObjectAppraisal=()=>null;
    if (mode==="moved") rows[81].distance=60;
    if (mode==="offset") rows[81].distance=18;
    if (mode==="hidden") h.TryGetObjectState=()=>0x800;
    if (mode==="costly") m.strategy.window.retreats=1;
    if (mode==="low") c.pack=()=>({kitUses:11,free:11});
    if (mode==="different") rows[81].wcid++;
    if (mode==="revoked") m.portalDenials={[key]:{at:c.now,reason:"quest-required"}};
    if (mode==="late") {
      delete rows[81];
      c.now=m.elapsed=now+67000;
      assert.equal(seek(),undefined);
      assert.ok(events.some(e=>e.type==="entrance-search-end" && e.reason==="unconfirmed"));
      visible(16);
    }
    const t=now+(mode==="late"?69000:62000);
    tick(t-500);
    step(t);
    assert.equal(c.goal?.kind==="portal",mode==="valid",mode);
    assert.deepEqual(m.portals,{});
    if (mode==="valid") {
      assert.ok(c.goal.fieldSurvey && c.goal.untried);
      assert.equal(c.goal.key,key);
      pose.x+=14;
      rows[81].distance=2;
      step(t+1400);
      assert.ok(c.goal?.contactAt);
      assert.deepEqual(m.portals,{});
      c.now=t+2100;
      c.arrived(0x33660101);
      assert.equal(m.portals[key].cell,0x33660101);
    }
    assert.deepEqual(calls,[],mode);
    c.detach();
  }
});

test("a current trigger outranks a shorter inspection and the shared trial cannot be reused",()=>{
  for (const mode of ["near","far","unknown"]) {
    const {c,memory:m,key,seek,record,now,events}=unconfirmedSighting(19,520);
    const active={...record,objCellId:record.objCellId+(mode==="near"?1:-1)*256*65536,
      at:now-12000,triggerAt:now-14000};
    const other="portal:119:"+tile(active);
    if (mode!=="unknown") {
      m.discovery.openings[other]=active;
      m.portalFacts[other]={wcid:119,at:now-12000};
    }
    const r=seek();
    assert.equal(r.key,mode==="unknown"?key:other);
    assert.equal(!!r.inspect,mode==="unknown");
    assert.equal(c.voyages.inspecting(key),mode==="unknown");
    c.now+=92000;
    assert.equal(seek(),undefined);
    assert.ok(events.some(e=>e.type==="entrance-search-end" && e.reason==="stalled"));
    assert.equal(c.voyages.inspecting(key),false);
    assert.equal(seek(),undefined);
    assert.equal(events.filter(e=>e.type==="entrance-search").length,1);
    c.detach();
  }
});

test("the cooldown leaves room to identify the same live entrance and replaces no evidence",()=>{
  const {c,h,visible,pose,seek,key,record,now,calls,tick,step}=unconfirmedSighting();
  assert.ok(seek().inspect);
  const requests=[], appraisal=h.TryGetObjectAppraisal;
  Object.assign(pose,record);
  pose.x-=26;
  visible(26);
  h.autoIdentifiesPortals=false;
  h.RequestId=guid=>{requests.push(guid);return true;};
  h.TryGetObjectAppraisal=()=>null;
  tick(now+61000);
  tick(now+62000);
  assert.deepEqual(requests,[81]);
  assert.ok(!c.goal && !c.voyages.surveyReady(key));
  h.TryGetObjectAppraisal=appraisal;
  step(now+63000);
  assert.ok(c.goal?.fieldSurvey && c.goal.key===key && c.goal.guid===81);
  assert.deepEqual(calls,[]);
  c.detach();
});

test("the ordinary scout uses a distant sighting only as a bearing",()=>{
  const {c,pose,step,tick,key,now,events,calls}=unconfirmedSighting(18,540);
  for (let i=9;i>=1;i--) {
    pose.y=96+i*9;
    tick(now-i*2200);
  }
  pose.y=96;
  step(now);
  assert.equal(c.goal.kind,"scout");
  assert.equal(c.goal.frontier.entrance,key);
  assert.ok(c.goal.frontier.reinspect && c.goal.frontier.gain>0);
  assert.ok(c.goal.distance<=54.01);
  assert.ok(!c.goal.guid && !c.goal.fieldSurvey && !c.goal.contactAt && !c.goal.untried);
  assert.ok(events.some(e=>e.type==="entrance-search" && e.inspect));
  assert.deepEqual(calls,[]);
  c.detach();
});

test("only a fresh improvement can preserve the remaining time budget of a recovery walk",()=>{
  for (const [from,to,mode] of [[19,18,"better"],[6,5,"light"],[7,0,"clear"],[18,19,"worse"],
      [18,null,"unknown"],[19,18,"lost"],[19,18,"earned"],[19,18,"late"],[19,18,"different"],
      [19,18,"previous missing"],[19,18,"unverified"],[19,18,"costly"],[19,18,"stock"]]) {
    const {c,h,now,tick,seek,key,memory:m,events,calls,summary}=unconfirmedSighting(from);
    const a=seek();
    assert.ok(a.inspect);
    if (mode==="lost") m.lossAt=now+1;
    if (mode==="earned") m.strategy.lastPaid=m.economy.productive=now;
    if (mode==="different") m.vitae=15;
    if (mode==="previous missing") delete m.vitae;
    if (mode==="costly") summary.projectedLossMs=590000;
    if (mode==="stock") c.pack=()=>({kitUses:11});
    if (mode==="unverified") m.vitae=c.lastPenalty=to;
    else {
      h.TryGetVitae=()=>to==null?null:1-to/100;
      tick(now+(mode==="late"?93000:10000));
    }
    const next=seek();
    const keep=["better","light","clear"].includes(mode);
    assert.equal(!!next,keep,mode);
    if (keep) {
      assert.equal(next.key,key);
      assert.equal(next.allowance,a.allowance-10000);
      assert.ok(next.inspect && c.voyages.fieldTrial(key));
      assert.equal(c.voyages.surveyReady(key),false);
      assert.equal(events.filter(e=>e.type==="entrance-recovery" && e.from===from && e.to===to).length,1);
      tick(now+20000);
      assert.equal(seek().allowance,a.allowance-20000);
    }
    assert.equal(m.cooldown.fieldSurvey,now+REVIEW_MS);
    assert.equal(events.filter(e=>e.type==="entrance-search").length,1);
    assert.deepEqual(m.portals,{});
    assert.ok(!c.goal && !m.pending);
    assert.deepEqual(calls,[]);
    c.detach();
  }
});

test("recovery on the walk cannot waive live evidence or change terms once a portal is targeted",()=>{
  for (const mode of ["stable","clear","decrease","inactive","absent","retreat","out of stock","hidden"]) {
    const {c,now,h,tick,step,pose,memory:m,seek,key,record,visible,events,calls,rows}=unconfirmedSighting(6);
    assert.ok(seek()?.inspect);
    const improved=mode==="clear"?0:5;
    h.TryGetVitae=()=>1-improved/100;
    tick(now+35000);
    assert.ok(seek()?.inspect);
    Object.assign(pose,record);
    pose.x-=16;
    tick(now+59000);
    assert.equal(record.inspectionSpent,true);
    if (mode!=="absent") visible(16);
    if (mode==="inactive") h.TryGetObjectState=()=>0x14;
    if (mode==="retreat") m.strategy.window.retreats=1;
    if (mode==="out of stock") c.pack=()=>({kitUses:11,free:11});
    if (mode==="hidden") h.TryGetObjectState=()=>0x800;
    tick(now+61000);
    step(now+62000);
    const started=["stable","clear","decrease"].includes(mode);
    assert.equal(c.goal?.kind==="portal",started,mode);
    if (started) {
      assert.ok(c.goal.fieldSurvey && c.goal.untried);
      assert.equal(c.goal.entryPenalty,improved);
      assert.equal(c.goal.key,key);
      if (mode==="decrease") h.TryGetVitae=()=>.96;
      pose.x+=14;
      rows[81].distance=2;
      step(now+66500);
      assert.equal(!!c.goal?.contactAt,mode!=="decrease",mode);
    }
    assert.equal(events.filter(e=>e.type==="entrance-recovery").length,1);
    assert.deepEqual(m.portals,{});
    assert.deepEqual(calls,[]);
    c.detach();
  }
});
test("a missed inspection may bid once again after a new poor review and a full interval away",()=>{
  for (const mode of ["missed","same review","recent","future","precedes sighting","spent","productive",
      "danger","near","cold","interrupted","new receipt","held"]) {
    const {c,now,seek,tick,pose,memory:m,summary,field,key,record,calls,events}=unconfirmedSighting();
    if (["danger","near","cold","interrupted","new receipt"].includes(mode)) {
      assert.ok(seek()?.inspect);
      if (mode==="new receipt") record.checked=now+1;
      if (mode==="near" || mode==="new receipt") {
        Object.assign(pose,record);
        pose.x-=69;
        tick(now+60000);
      } else if (mode==="danger") c.voyages.caution();
      else if (mode==="cold") {c.now+=91000;assert.equal(seek(),undefined);}
      assert.equal(!!record.inspectionSpent,mode==="near" || mode==="danger",mode);
      assert.equal(m.cooldown.fieldSurvey,now+REVIEW_MS);
    } else {
      record.checked=now-REVIEW_MS;
      if (mode==="same review") summary.closed=record.checked;
      if (mode==="recent") record.checked++;
      if (mode==="future") record.checked=now+1000;
      if (mode==="precedes sighting") record.checked=record.at-1;
      if (mode==="spent") record.inspectionSpent=true;
      if (mode==="productive") field.paid=1;
      if (mode==="held") m.cooldown.fieldSurvey=now+1;
      const r=seek();
      assert.equal(!!r,mode==="missed",mode);
      if (r) {
        assert.ok(r.inspect && record.inspectionSpent);
        assert.equal(record.checked,now);
        assert.ok(events.some(e=>e.type==="entrance-search" && e.inspect && e.retry));
        assert.equal(c.voyages.surveyReady(key),false);
        c.now+=91000;
        assert.equal(seek(),undefined);
        assert.equal(record.inspectionSpent,true);
      }
    }
    assert.deepEqual(m.portals,{});
    assert.deepEqual(calls,[]);
    c.detach();
  }
});
test("independent usable exits increase the travel allowance after two crossings, even with identical labels",async t=>{
  let previous=0;
  for (const penalty of [0,7,19]) for (const size of [4,16,32,48]) {
    const f=await transferScene(t,"clear",undefined,{size,radius:30,penalty});
    const {c,now,street,key,memory:m,events,calls}=f;
    const count=Math.min(size,32);
    assert.equal(c.lastPenalty,penalty);
    assert.equal(events.find(e=>e.type==="transfer-options")?.unknown,count);
    assert.equal(c.goal?.departure,"connections");
    assert.equal(m.transfers,undefined);
    leaveTransfer(f);
    assert.equal(m.transfers[key].exits.length,count);
    assert.equal(events.find(e=>e.type==="transfer-learned").unknown,count-1);
    assert.equal(m.portals[key].visit.paid,0);
    assert.equal(m.portals[key].visit.rate,0);
    assert.deepEqual(calls,[]);
    if (penalty===0) {
      for (let i=1;i<=9;i++) occupyLandblock(m,{...street,objCellId:street.objCellId+i*65536},c.now);
      c.now=now+421000;
      const offer=c.voyages.transfer(key,m.portals[key].from,60000);
      assert.ok(offer);
      assert.equal(offer.unknown,count-1);
      if (size>32) assert.equal(offer.net,previous);
      else assert.ok(offer.net>previous);
      previous=offer.net;
      assert.equal(c.voyages.profitable(key),false);
    }
    c.detach();
  }
  const f=await transferScene(t,"clear",undefined,{size:32,radius:10,penalty:7});
  const {c,pose,step,now,points,memory:m}=f;
  assert.equal(c.goal?.departure,"connections");
  Object.assign(pose,points.get(c.goal.guid));
  step(now+14100);
  assert.ok(!c.goal?.contactAt);
  c.arrived(f.street.objCellId);
  assert.equal(m.transfers,undefined);
  c.detach();
});

// Give both ledgers the same synthetic completed review. Only their
// relative earnings, exposure and recency should affect another walk.
function marginalReceipts(f,scale=1,n=2) {
  const m=f.memory ?? f.m, db=m.strategy, e=m.economy.last, t=f.now ?? f.t;
  m.economy.productive=db.lastPaid=t-REVIEW_MS-5000;
  Object.assign(db.last,{xp:1030*scale,paid:n,low:n});
  Object.assign(e,{closed:t-400000,rate:3600*scale,target:72000*scale,linked:1030*scale,
    xp:1200*scale,paid:n,projectedLossMs:145000});
  db.window.paid=0;
}

test("earlier low receipts reduce the search allowance after a complete dry interval",()=>{
  for (const mode of ["low","scaled","several","mixed","no level","missing receipts","unmatched","outside",
      "not dry","payment","elsewhere","retreat","brief","newer","poor target","enough","time","unsafe"]) {
    const f=unconfirmedSighting();
    const {c,seek,now,memory:m,summary:e,field,events,calls}=f;
    marginalReceipts(f,mode==="scaled"?97:1,mode==="several"?5:2);
    if (mode==="mixed") field.low--;
    if (mode==="no level") delete field.low;
    if (mode==="missing receipts") delete e.linked;
    if (mode==="unmatched") e.paid++;
    if (mode==="outside") m.strategy.lastPaid=e.closed-e.ms-1;
    if (mode==="not dry") m.strategy.lastPaid=now-REVIEW_MS+1;
    if (mode==="payment") m.strategy.window.paid++;
    if (mode==="elsewhere") m.economy.productive=now-REVIEW_MS+1;
    if (mode==="retreat") m.strategy.window.retreats=1;
    if (mode==="brief") e.ms=600000;
    if (mode==="newer") field.newMs=.3*field.ms;
    if (mode==="poor target") e.target=Infinity;
    if (mode==="enough") {e.xp=2900;e.rate=8700;}
    if (mode==="time") e.projectedLossMs=525001;
    if (mode==="unsafe") m.lossAt=now-2000;
    const r=seek();
    assert.equal(!!r,["low","scaled","several"].includes(mode),mode);
    if (r) {
      assert.ok(r.inspect && !r.guid);
      assert.equal(r.allowance,REVIEW_MS/2-145000-60000);
      assert.equal(events.find(e=>e.type==="entrance-search").budget,r.allowance);
      assert.equal(c.voyages.surveyReady(r.key),false);
    }
    assert.deepEqual(m.portals,{});
    assert.deepEqual(calls,[]);
    c.detach();
  }
  const f=missedRegion();
  marginalReceipts(f);
  const intent=f.plan.intent(f.safe);
  assert.equal(intent.widenMs,REVIEW_MS/2-145000-60000);
  f.db.last.low--;
  assert.equal(f.plan.intent(f.safe).widenMs,undefined);
});

test("a proven interchange keeps the original recovery reserve after the penalty falls",async t=>{
  for (const mode of ["light","zero","lost reserve","expired trigger","lost stock","denied"]) {
    const {c,memory:m,tick,step,a,show,key,pose,track,street,rows,h,review,calls}=await recoveringInterchange(t,6);
    show();
    tick(a-500);
    delete rows[11];
    Object.assign(pose,{...street,objCellId:street.objCellId+2*65536});
    tick(a);
    const v=m.portals[key].visit;
    const seek=()=>c.voyages.direction(pose,track,()=>true);
    const start=seek();
    assert.ok(start?.transfer);
    const next=mode==="zero"?0:5;
    h.TryGetVitae=()=>1-next/100;
    tick(a+10000);
    assert.equal(c.lastPenalty,next);
    if (mode==="lost reserve")
      review.projectedLossMs=Math.ceil(REVIEW_MS/2-10000-1.3*start.walk-v.inside-v.recovery);
    if (mode==="expired trigger") m.discovery.openings[key].triggerAt=a-REVIEW_MS;
    if (mode==="lost stock") c.pack=()=>({free:11,kitUses:11});
    if (mode==="denied") m.portalFacts[key].min=m.level+1;
    const keep=mode==="light" || mode==="zero";
    assert.equal(!!c.voyages.transfer(key,m.portals[key].from,start.walk),keep,mode);
    if (keep) {
      assert.equal(seek().allowance,start.allowance-10000);
      Object.assign(pose,street);
      show();
      step(a+18000);
      assert.ok(c.goal?.fieldSurvey && c.goal.transfer && c.goal.repeatVisit);
      assert.equal(c.goal.entryPenalty,next);
    }
    assert.equal(v.xp,0);
    assert.deepEqual(calls,[]);
    c.detach();
  }
});

test("an inspection can go around known open water while the original clock keeps running",async()=>{
  const {rememberSeaBlock,crossesSea}=await import("../app/terrain_water.js");
  for (const width of [-1,0,1,2,5]) {
    const f=unconfirmedSighting(18,820);
    const {h,pose,c,memory:m,tick,now,step,seek,events,key,record,calls}=f;
    const b=pose.objCellId>>>16;
    h.s={};
    m.visits={};
    delete m.discovery.blocks;
    for (let i=-5;i<=0;i++) for (let j=-4;j<=4;j++) {
      const id=(b+i*256+j)*65536;
      if (i===-2 && Math.abs(j)<=width) rememberSeaBlock(h.s,id,Array(81).fill(17));
      else occupyLandblock(m,{...pose,objCellId:id+1},now-4*REVIEW_MS);
    }
    m.discovery.blocks.last=now-3*REVIEW_MS;
    const range=()=>{
      const [x,y]=worldXY(pose.objCellId,pose.x,pose.y),[a,b]=worldXY(record.objCellId,record.x,record.y);
      return Math.hypot(x-a,y-b);
    };
    for (const off of [80,40]) {pose.x+=off;tick(now-off*250);pose.x-=off;}
    tick(now);
    const first=seek();
    assert.ok(first?.inspect);
    let bends=0,n=0;
    for (;n<64 && !events.some(e=>e.type==="entrance-search-end") && range()>72;n++) {
      step(now+500+n*6800);
      const g=c.goal;
      assert.equal(g.kind,"scout");
      assert.ok(!g.guid && g.distance<=54.01);
      if (g.frontier?.shore) {
        assert.equal(g.frontier.entrance,key);
        assert.ok(g.frontier.shore>range());
        bends++;
      }
      const a=worldXY(pose.objCellId,pose.x,pose.y),z=worldXY(g.objCellId,g.x,g.y);
      assert.equal(crossesSea(h.s,...a,...z),false);
      c.finish("success");
      Object.assign(pose,{objCellId:g.objCellId,x:g.x,y:g.y,z:g.z});
    }
    assert.equal(bends>0,width>=0 && width<5);
    assert.equal(range()<=72,width<5);
    assert.equal(events.find(e=>e.type==="entrance-search-end")?.reason,width===5?"stalled":undefined);
    assert.equal(m.cooldown.fieldSurvey,now+REVIEW_MS);
    assert.ok(n*6800<first.allowance);
    assert.deepEqual(m.portals,{});
    assert.deepEqual(calls,[]);
    c.detach();
  }
});

test("a dry bend requires occupied safe ground and enough of the same walking allowance",async()=>{
  const {rememberSeaBlock}=await import("../app/terrain_water.js");
  for (const mode of ["clear","pace","budget","unseen","missing end","loss","warning","repeat","recovering",
      "held","other session","first","supply","return","obscured"]) {
    const {c,seek,now,key,memory:m,pose,record,track,calls}=unconfirmedSighting(18,820);
    const session={}, b=pose.objCellId>>>16;
    m.visits={};
    delete m.discovery.blocks;
    for (let i=-5;i<=0;i++) for (let j=-2;j<=2;j++) {
      const q=b+i*256+j, id=q*65536;
      if (i===-2 && j!==2) {
        rememberSeaBlock(mode==="other session"?{}:session,id,Array(81).fill(17));
        continue;
      }
      if (mode==="missing end" && q===(record.objCellId>>>16)) continue;
      if (i===-2 && j===2) {
        if (mode==="unseen") continue;
        if (mode==="loss") m.strategy.blocks[q]={level:m.level,at:now-50000,deaths:1};
        if (mode==="warning") m.danger[tile({...pose,objCellId:id+1,x:96,y:96})]=now+3000;
      }
      occupyLandblock(m,{...pose,objCellId:id+1},now-3*REVIEW_MS);
    }
    m.discovery.blocks.last=now-2*REVIEW_MS;
    const r=seek();
    assert.equal(r?.key,key);
    if (mode==="repeat") r.repeat=true;
    if (mode==="recovering") r.continuing=true;
    if (mode==="supply") r.supplier=true;
    if (mode==="return") r.fieldReturn=true;
    if (mode==="budget") r.allowance=r.walk*1.3+1;
    if (mode==="pace") track.length=1;
    if (mode==="obscured") delete r.allowance;
    const choices=[-1,0,1].map(j=>({...pose,x:pose.x+(j?0:-40),y:pose.y+j*40,kind:"scout"}));
    if (mode==="first") choices[0].guid=33;
    const before=structuredClone(m.discovery.blocks);
    const g=frontierChoice(choices[0],choices,m,pose,now,()=>mode!=="held",r,null,[],{session,track});
    assert.equal(!!g?.frontier?.shore,mode==="clear",mode);
    assert.deepEqual(m.discovery.blocks,before);
    assert.deepEqual(m.portals,{});
    assert.deepEqual(calls,[]);
    c.detach();
  }
});

test("an old return cannot preempt inspection and comparison of connected exits",async t=>{
  for(const previous of ["visible","hint","restricted","disconnected","single","denied","lost evidence",
      "stock","danger","recent","loss","penalty","paid","hidden","safe fallback"]) {
    const mode=["restricted","disconnected","paid"].includes(previous)?previous:"clear";
    const f=await transferScene(t,mode,undefined,{size:previous==="single"?1:5,
      penalty:previous==="penalty"?20:15,radius:22,previous});
    const {c,now,h,landing,step,rows,key,events,memory:m,calls}=f;
    const old="portal:550:"+landing;
    const wait=!["stock","danger","recent","loss","penalty","paid"].includes(previous);
    assert.equal(!c.goal,wait,previous);
    assert.equal(events.filter(e=>e.type==="transfer-wait").length,wait?1:0,previous);
    if (!wait) assert.equal(c.goal.returnPortal,old,previous);
    if (previous==="denied") for(let i=1;i<5;i++) c.portalBook.deny("portal:"+(550+i)+":"+landing,"quest-required");
    if (previous==="lost evidence") h.TryGetObjectAppraisal=guid=>guid===70?
      {guid,identifySuccess:true,properties:{ints:{MinLevel:1}}}:null;
    if (previous==="hidden") h.TryGetObjectBoolProperty=(guid,id)=>guid>70 && id===71;
    if (previous==="safe fallback") for(let i=71;i<75;i++) delete rows[i];
    if (wait) {
      step(now+9600);
      assert.equal(c.goal,undefined,previous);
      step(now+12200);
      if (previous==="visible" || previous==="hint") {
        assert.equal(c.goal?.departure,"connections",previous);
        assert.equal(c.goal.preference,60);
        assert.notEqual(c.goal.key,old);
        assert.ok(!m.portals[c.goal.key] && !c.goal.returnPortal);
        leaveTransfer(f);
        assert.ok(m.transfers[key]);
      } else assert.equal(c.goal?.returnPortal,old,previous);
    }
    assert.equal(events.filter(e=>e.type==="transfer-wait").length,wait?1:0,previous);
    assert.equal(m.portals[old].life,1);
    assert.deepEqual(calls,[]);
    c.detach();
  }
});

async function corroboratingTrips(t) {
  const f=await anotherEntrance(t,"type");
  const {memory:m,key,other,landing,h,time}=f;
  const r=m.portals[key],v=r.visit;
  const recent=m.portalFacts[key],next=m.portalFacts[other];
  recent.flags=next.flags=16;
  const read=h.TryGetObjectAppraisal;
  h.TryGetObjectAppraisal=guid=>{
    const a=read(guid);
    a.properties.ints.PortalBitmask=16;
    return a;
  };
  const peer={...r,wcid:991,from:{...r.from,objCellId:r.from.objCellId+65536},
    cell:landing+2,at:time-600000,visit:{...v,at:time-570000}};
  const sibling="portal:"+peer.wcid+":"+tile(peer.from);
  m.portals[sibling]=peer;
  const facts=m.portalFacts[sibling]={...recent,wcid:peer.wcid,at:peer.at-5000};
  return {...f,r,peer,facts,recent,next,sibling};
}
test("a third portal type can attract attention only after independent matching trips",async t=>{
  for (const mode of ["matching","single","wrong marker","changed flags","missing flags","unknown mask","entry changed",
      "same type","same place","paid","hurt","lost","recent failure","stale","too late","different interior",
      "earlier","refused","danger","inside","outdoors","missing visit","denied","no exits","contradiction","conflicting type"]) {
    const f=await corroboratingTrips(t);
    const {c,memory:m,key,other,p,r,peer,sibling,facts,next,recent,landing,street,calls}=f;
    if (mode==="single") delete m.portals[sibling];
    if (mode==="wrong marker") facts.advertised++;
    if (mode==="changed flags") next.flags++;
    if (mode==="missing flags") delete facts.flags;
    if (mode==="unknown mask") delete next.flags;
    if (mode==="entry changed") recent.flags++;
    if (mode==="same type") peer.wcid=facts.wcid=r.wcid;
    if (mode==="same place") peer.from={...r.from};
    if (mode==="paid") peer.visit.paid=1;
    if (mode==="hurt") peer.visit.lowHp=89;
    if (mode==="lost") peer.visit.risk=true;
    if (mode==="recent failure") m.places[sibling]={failures:1};
    if (mode==="stale") facts.at=peer.at-41000;
    if (mode==="too late") facts.at=peer.at+1;
    if (mode==="different interior") peer.cell+=65536;
    if (mode==="earlier") peer.visit.at=peer.at-500;
    if (mode==="refused") c.portalBook.deny(sibling,"quest-required");
    if (mode==="danger") m.danger[peer.cell]=c.now+1000;
    if (mode==="inside") peer.from.objCellId=landing;
    if (mode==="outdoors") peer.cell=street.objCellId;
    if (mode==="missing visit") delete peer.visit;
    if (mode==="denied") c.portalBook.deny(other,"quest-required");
    if (mode==="no exits") m.transfers[key].exits.length=2;
    if (mode==="contradiction" || mode==="conflicting type") {
      const from={...peer.from,objCellId:peer.from.objCellId+300*65536};
      const wcid=mode==="contradiction"?476:next.wcid;
      const name="portal:"+wcid+":"+tile(from);
      m.portals[name]={...peer,wcid,from,cell:landing+65536};
      if (mode==="contradiction") m.portalFacts[name]={...facts,wcid};
    }
    const saved=structuredClone(m.portals);
    const offer=c.voyages.resemblance(other,p);
    assert.equal(!!offer,mode==="matching",mode);
    if (offer) {
      assert.equal(offer.corroborated,true);
      assert.equal(offer.options,4);
      const net=c.voyages.transfer(key,r.from).net;
      assert.equal(offer.net,Math.floor(net/4));
      assert.equal(c.voyages.resemblance(other,p,offer.net),undefined);
    }
    assert.equal(c.voyages.repeatable(other,p),false);
    assert.deepEqual(m.portals,saved);
    assert.equal(m.transfers[other],undefined);
    assert.deepEqual(calls,[]);
    c.detach();
  }
});
function openSurveyOpportunity(f,penalty=16) {
  const {h,memory:m,c,time,pose}=f;
  const a=time+80000;
  const tick=ms=>{c.now=m.elapsed=ms;c.observe({wall:180000+6*REVIEW_MS+100000+ms-a});};
  const step=ms=>{tick(ms);c.bot.kernel.aux.slots[0].tick();};
  h.TryGetVitae=()=>1-penalty/100;
  c.pack=()=>({free:11,kitUses:12});
  tick(a-46000);
  m.economy.productive=m.strategy.lastPaid=m.metrics.lastXpMs=a-400000;
  const review=m.economy.last={ms:1200000,closed:a-100000,travel:1000000,rate:30000,
    target:120000,deaths:0,projectedLossMs:160000};
  m.strategy.last={ms:1100000,retreats:0,deaths:0};
  const block=pose.objCellId>>>16;
  for(let i=1;i<=3;i++) m.strategy.blocks[block+i]={level:m.level,at:a-100000,overAt:a-i*80000};
  m.discovery.blocks.last=a-500000;
  tick(a);
  return {tick,step,a,review};
}
test("suspected connections can rank eligible recovery trials without waiving the field conditions",async t=>{
  for (const mode of ["healthy","trial","wrong flags","price","not dry","stock","inactive","wrong level",
      "recent loss","healing","no receipt","hidden","limit","held","danger","blocked"]) {
    const f=await corroboratingTrips(t);
    const {c,memory:m,h,rows,other,p,calls}=f;
    const read=h.TryGetObjectAppraisal;
    rows[22]={...rows[24],wcid:909,distance:21};
    h.TryGetObjectAppraisal=guid=>{
      if (mode==="no receipt" && guid===24) return null;
      const a=read(guid);
      if (guid===22) a.properties.strings.AppraisalPortalDestination="Other";
      if (mode==="wrong flags" && guid===24) a.properties.ints.PortalBitmask=32;
      if (mode==="wrong level" && guid===24) a.properties.ints.MinLevel=m.level+1;
      return a;
    };
    if (mode==="inactive") h.TryGetObjectState=guid=>guid===24?0x14:0x0c;
    if (mode==="hidden") h.TryGetObjectBoolProperty=(guid,i)=>guid===24 && i===71;
    const {step,a,review}=openSurveyOpportunity(f,mode==="healthy"?0:mode==="limit"?20:16);
    if (mode==="price") review.projectedLossMs=600000;
    if (mode==="not dry") m.economy.productive=a-60000;
    if (mode==="stock") c.pack=()=>({kitUses:9,free:12});
    if (mode==="recent loss") m.recentDeaths=[a-40000];
    if (mode==="healing") m.strategy.window.retreats=1;
    if (mode==="held") m.cooldown.fieldSurvey=a+60000;
    if (mode==="danger") m.danger[tile(p)]=a+9000;
    if (mode==="blocked") m.portalDenials={[other]:{at:a-1000,reason:"quest-required"}};
    step(a+500);
    const prefer=mode==="trial" || mode==="healthy";
    assert.equal(!!c.goal?.similar,prefer,mode);
    if (prefer) {
      assert.equal(c.goal.key,other);
      assert.ok(c.goal.untried && !c.goal.repeatVisit && c.goal.similar.corroborated);
      assert.equal(!!c.goal.fieldSurvey,mode==="trial");
      if (mode==="trial") {
        assert.equal(c.goal.entryPenalty,16);
        assert.equal(m.cooldown.fieldSurvey,a+500+REVIEW_MS);
      }
    }
    assert.equal(m.portals[other],undefined);
    assert.equal(m.transfers[other],undefined);
    assert.deepEqual(calls,[]);
    c.detach();
  }
});
test("sightings of different types keep independent routes during a priced search",async t=>{
  for (const mode of ["new","distance","conflict","unknown","stale","no trigger","budget","no stops","untried"]) {
    const f=await corroboratingTrips(t);
    const {c,memory:m,pose,other,key,p,peer,events,calls}=f;
    const {a,review}=openSurveyOpportunity(f);
    delete m.discovery.openings[key];
    const [x,y]=worldXY(p.objCellId,p.x,p.y);
    const here=worldToOutdoorCell(x-(mode==="distance"?300:166),y,pose.z);
    Object.assign(pose,{objCellId:here.lb,x:here.x,y:here.y});
    const mark=worldToOutdoorCell(x-(mode==="distance"?570:323),y,pose.z);
    const q={objCellId:mark.lb,x:mark.x,y:mark.y,z:pose.z,at:a,triggerAt:a};
    const near="portal:388:"+tile(q);
    m.portalFacts[near]={wcid:388,at:a};
    m.discovery.openings[near]=q;
    if (mode==="conflict") peer.cell+=65536;
    if (mode==="unknown") delete m.portalFacts[other].advertised;
    if (mode==="stale") m.portalFacts[other].at=a-REVIEW_MS;
    if (mode==="no trigger") delete m.discovery.openings[other].triggerAt;
    if (mode==="budget") review.projectedLossMs=600000;
    if (mode==="no stops") m.strategy.blocks={};
    if (mode==="untried") m.places[other]={failures:1,at:a-2000};
    const track=[0,1,2].map(i=>({at:a-20000+i*10000,xy:[i*55,0]}));
    const r=c.voyages.direction(pose,track,()=>true);
    assert.equal(r?.key===other,mode==="new",mode);
    assert.equal(!!r?.similar?.corroborated,mode==="new",mode);
    if (mode==="new") {
      assert.ok(r.allowance>1.3*r.walk && !r.repeat && !r.transfer && !r.guid);
      assert.equal(m.cooldown.fieldSurvey,a+REVIEW_MS);
      const log=events.find(e=>e.type==="entrance-search");
      assert.ok(log.fieldSurvey && log.similar.corroborated && !log.expected);
    }
    if (mode==="budget" || mode==="no stops") assert.equal(r,undefined);
    assert.ok(!c.goal && !m.transfers[other] && !m.portals[other]);
    assert.deepEqual(calls,[]);
    c.detach();
  }
});

test("an interrupted long finish records the failed check and only the observed ages",()=>{
  const opening={"late damage":"strike gap","late defence":"reply gap",misses:"accuracy",
    "stale bar":"stale bar","changed style":"style",crowd:"company",variable:"level",pending:"unresolved"};
  const extended={"lost strike":"strike gap","lost reply":"reply gap",wound:"hit or health change",
    "late crowd":"company",expire:"deadline","low reserve":"reserve"};
  for(const [mode,stop] of Object.entries({...opening,...extended})) {
    const f=lateExchange(mode==="low reserve"?"spending":mode);
    const {actor,rows,tick,c,wound,avoid,strike,events}=f;
    if (mode in extended) {
      assert.ok(!f.retreated(),mode);
      actor.health=.22;
      if (mode==="low reserve") c.stats.vitals[3].current=46;
      if (mode==="wound") wound();
      if (mode==="late crowd") rows[2]={flags:20,wcid:804,name:"Green",level:10,distance:11};
      if (mode!=="lost strike") strike();
      if (mode!=="lost reply") avoid();
      tick(37900);
      if (mode==="lost strike") {avoid();tick(40100);}
      if (mode==="lost reply") {strike();tick(41000);strike();tick(42800);}
      if (mode==="expire") tick(61001);
    }
    const retreats=events.filter(e=>e.type==="retreat");
    assert.equal(retreats.length,1,mode);
    const x=retreats[0].exchange;
    assert.equal(x.stop,stop,mode);
    assert.equal(x.remainingMs!=null,mode in extended,mode);
    if (mode==="expire") assert.equal(x.remainingMs,0);
    if (mode==="late damage") assert.equal(x.strikeMs,6700);
    if (mode==="late defence") assert.equal(x.replyMs,6700);
    if (mode==="lost strike") assert.deepEqual([x.strikeMs,x.replyMs,x.barMs],[5100,2200,2200]);
    if (mode==="lost reply") assert.deepEqual([x.strikeMs,x.replyMs,x.barMs],[1800,7800,4900]);
    assert.equal(events.filter(e=>e.type==="fight-progress").length,+(mode in extended));
    c.detach();
  }
  const f=lateExchange("end");
  f.wound();
  f.tick(36800);
  const x=f.events.find(e=>e.type==="retreat").exchange;
  assert.equal(x.stop,"hit or health change");
  assert.equal(x.barMs,undefined);
  assert.equal(x.left,undefined);
  f.c.detach();
});

test("a lost hazard on an entrance search changes the next bearing without becoming a destination",()=>{
  for (const mode of ["absent","moved","expired","live"]) {
    const f=searchField(3,210),{h,step,now,c,pose,memory:m,key,rows,events}=f;
    step(now);
    const g=c.goal,a=g.bearing;
    assert.equal(g.frontier.entrance,key);
    const p={...pose,x:pose.x+54*Math.cos(a),y:pose.y+54*Math.sin(a)};
    rows[7]={flags:20,name:"Blue",wcid:810,level:52};
    h.TryGetObjectPosition=()=>p;
    step(now+700);
    const end=events.find(e=>e.type==="outcome" && e.reason==="hazard");
    assert.equal(end?.obstructions,1,mode);
    if (mode==="moved") {p.y+=15;f.tick(now+1100);}
    if (mode!=="live") delete rows[7];
    step(now+(mode==="expired"?62000:1700));
    const cur=c.goal;
    assert.equal(cur.kind,"scout");
    assert.equal(cur.guid,undefined);
    assert.equal(cur.frontier?.entrance,key,mode);
    assert.ok(cur.frontier.gain>0);
    assert.equal(!!cur.frontier.screened,mode==="absent",mode);
    assert.equal(Math.cos(cur.bearing-a)<.46,mode==="absent" || mode==="live",mode);
    assert.equal(events.filter(e=>e.type==="entrance-search").length,1);
    assert.equal(Object.keys(m.danger).length,0);
    assert.equal(Object.keys(m.portals).length,0);
    assert.equal(m.discovery.outing,undefined);
    c.detach();
  }
});

test("a long quiet recovery can spend one proven surplus charge at a free outdoor stop",()=>{
  for (const mode of ["ready","safe","mild","few","poor","unknown","failed","in use","stamina",
      "fresh","new loss","threat","recent death","pending","held","cast","danger","revoked",
      "busy","no self","no kit","limited","inside","low"]) {
    const rows={},f=freeExplorer(mode==="safe"?0:1,rows);
    const {h,c,now,pose,step,tick,memory:m,events,inventory}=f;
    const used=[];
    h.GetPlayerId=()=>mode==="no self"?0:8119;
    c.now=now-120000;
    const {kit,urgent}=urgentPack(c,mode==="few"?12:45);
    if (mode==="poor") urgent.gain/=10;
    if (mode==="unknown") urgent.n=1;
    if (mode==="failed") urgent.ok=urgent.full=1;
    inventory.push({guid:kit.guid,wcid:kit.wcid,itemType:128,flags:0x10000,stackSize:1});
    h.TryGetObjectAppraisal=g=>({guid:g,identifySuccess:true,properties:{
      ints:{Structure:kit.charges,BoostValue:kit.boost,BoosterEnum:2},floats:{HealkitMod:kit.multiplier}}});
    if (mode!=="no kit") h.UseItemOnTarget=(...args)=>{used.push(args);return true;};
    const pool=c.stats.vitals[1];
    pool.current=mode==="mild"?92:mode==="low"?66:85;
    tick(now-80000);tick(now-60000);tick(now-30000);tick(now-10000);
    if (mode==="fresh") m.metrics.lastXpMs=now-45000;
    if (mode==="new loss") pool.current--;
    if (mode==="threat") rows[9]={flags:20,wcid:300,level:14,name:"Near",distance:41};
    if (mode==="recent death") m.recentDeaths=[now-80000];
    if (mode==="in use") m.cooldown["heal:"+kit.guid]=now+1000;
    if (mode==="held") m.cooldown.travelCare=now+1000;
    if (mode==="stamina") c.stats.vitals[3].current=70;
    if (mode==="revoked") h.TryGetObjectAppraisal=()=>null;
    if (mode==="danger") m.danger[tile(pose)]=now+5000;
    if (mode==="pending") m.pending={kind:"equip",key:"wear:3",item:1,sent:now};
    if (mode==="cast") h.snap.castBusy=true;
    if (mode==="busy") h.GetBusyState=()=>true;
    if (mode==="inside") pose.objCellId=0x32120112;
    if (mode==="limited") c.measuredReserve=()=>({charges:45,successes:22,pools:3.1});
    step(now);
    const optional=mode==="ready" || mode==="safe";
    assert.equal(!!m.pending?.travelCare,optional,mode);
    assert.equal(used.length,+(optional || mode==="low"),mode);
    if (optional) {
      assert.deepEqual(used,[[kit.guid,8119]]);
      assert.equal(m.pending.vital,1);
      assert.equal(m.pending.treatment.urgent,false);
      assert.equal(m.cooldown.travelCare,now+300000);
      step(now+500);
      assert.equal(used.length,1);
    }
    assert.equal(events.filter(e=>e.type==="error").length,0,mode);
    c.detach();
  }
});

test("a confirmed connection can reach productive ground beyond its landing without paying the room",async t=>{
  for (const mode of ["full","slow","outlier","one region","few","early only","death","two retreats","one retreat",
      "interrupted","cell","teleport","wound","late","wrong level","new level","different","replaced","stale",
      "danger","lost permission","price","scattered","invalid","new crossing","changed quote","missing","unmeasured","overflow"]) {
    const f=await transferScene(t),{memory:m,c,key,pose,events,calls}=f;
    const k=c.goal.key,dest=leaveTransfer(f),out=m.portals[k],at=out.at,r=m.portals[key];
    for (let dt=7000;dt<REVIEW_MS+10000;dt+=5000) {
      if (mode==="interrupted" && dt>160000 && dt<235000) continue;
      c.now=at+dt;
      const block=mode==="one region"?1:1+Math.floor(dt/320000);
      Object.assign(pose,dest,{objCellId:dest.objCellId+65536*block});
      if (dt===207000) {
        if (mode==="death") c.voyages.caution(true);
        if (mode==="two retreats") {c.voyages.caution();c.voyages.caution();}
        if (mode==="one retreat") c.voyages.caution();
        if (mode==="cell") pose.cellResolved=false;
        if (mode==="teleport") c.arrived(dest.objCellId);
        if (mode==="replaced") m.portals[k]={...out};
        if (mode==="wrong level") m.level++;
        if (mode==="late") c.now=at-5000;
      }
      c.voyages.observe(pose,mode==="wound" && dt===207000?.5:1,1,true);
      if (dt%50000!==7000 || mode==="few" && dt>120000 || mode==="early only" && dt>460000) continue;
      const gain=mode==="outlier"?(dt===7000?350000:1):mode==="slow"?10:mode==="invalid"?NaN:2300;
      const where=mode==="scattered"?dest:pose;
      if (mode==="unmeasured") c.now+=2200;
      c.voyages.paid({pose:where,wcid:27,gain,level:m.level});
    }
    for (let i=1;i<=9;i++) occupyLandblock(m,{...dest,objCellId:dest.objCellId+i*65536},c.now);
    m.strategy.plan={reference:32000};
    const price=()=>c.voyages.transfer(key,r.from);
    const reference=structuredClone(r.visit);
    const signal=m.transferFields?.[k];
    if (mode==="new level") m.level++;
    if (mode==="different") out.cell+=65536;
    if (mode==="new crossing") out.at+=2000;
    if (mode==="stale") c.now+=7*3600000;
    if (mode==="danger") m.danger[tile(outdoorLanding(out.cell))]=c.now+30000;
    if (mode==="lost permission") c.portalBook.deny(k,"quest-required");
    if (mode==="price") m.strategy.plan.reference=200000;
    if (mode==="changed quote") signal.ms=1800;
    if (mode==="overflow") signal.xp=Infinity;
    if (mode==="missing") delete m.strategy.plan;
    const offer=price(),worthwhile=["full","one retreat"].includes(mode);
    assert.equal(offer?.paid,worthwhile?1:0,mode);
    assert.equal(offer?.unknown,3,mode);
    assert.equal(r.visit.paid,0);
    assert.equal(r.visit.xp,0);
    assert.deepEqual(r.visit,reference);
    assert.equal(out.paid,undefined);
    assert.equal(out.xp,undefined);
    assert.equal(calls.length,0);
    const summaries=events.filter(e=>e.type==="transfer-field");
    assert.ok(summaries.length<=1);
    if (worthwhile) {
      assert.equal(summaries.length,1);
      assert.equal(summaries[0].paid,26);
      assert.equal(summaries[0].linked,26*2300);
      assert.equal(summaries[0].ms,1292000+reference.inside);
      assert.equal(summaries[0].retreats,+(mode==="one retreat"));
      assert.equal(signal.best,2300);
      assert.equal(signal.last,at+1257000);
    }
    if (["death","two retreats","interrupted","cell","teleport","wound","late","one region",
        "early only","few","scattered","invalid","unmeasured","wrong level","replaced"].includes(mode)) {
      assert.equal(signal,undefined,mode);
      assert.equal(summaries.length,0,mode);
    }
    c.detach();
  }
});

test("a recent level approach to an appraised trigger can steer an existing walk along occupied tiles",()=>{
  for (const mode of ["turn","no trigger","inactive","no view","cliff","old","death","missing step",
      "replaced","recent danger","creature","retreats","no pace","short budget","repeat","recovery",
      "continue","narrow","filtered","too long","too close","future","changed","stale step","long step"]) {
    const {c,pose,now,record,step,memory:m,key,calls}=searchField(0,240);
    const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
    const path=(u,v)=>{
      const p=worldToOutdoorCell(x+u,y+v,pose.z);
      return {...p,objCellId:p.lb,kind:"scout",distance:Math.hypot(u,v)};
    };
    record.triggerAt=record.at;
    record.foot={...path(-216,24),at:record.at-6000};
    const track=[-18,-9,0].map((u,i)=>({xy:[x+u,y],at:now+(i-2)*8000}));
    const marks=[[-1,1],[-2,2],[-3,3],[-4,3],[-5,3],[-6,3],[-7,3],[-8,2],[-9,1],[-10,0]];
    for (let i=0;i<marks.length;i++) {
      const [u,v]=marks[i], t=path(u*24,v*24);
      m.visits[tile(t)]=record.at-6000*(9-i);
      occupyLandblock(m,t,record.at);
    }
    step(now);
    assert.equal(c.goal?.frontier?.entrance,key);
    c.finish("success");
    c.now=now+5000;
    const lead=c.voyages.direction(pose,track,c.interactions.model.eligibleOpening);
    assert.ok(lead.trailMs>0 && lead.trailMs<600000);
    const a=path(-52,0), b=path(-27,mode==="long step"?51:46);
    const mid=path(-120,72);
    if (mode==="no trigger") delete record.triggerAt;
    if (mode==="inactive") record.inactiveAt=now;
    if (mode==="no view") delete record.foot;
    if (mode==="cliff") record.foot.z=record.z+10;
    if (mode==="old") record.foot.at=now-6*3600000;
    if (mode==="death") m.recentDeaths=[now-500000];
    if (mode==="missing step") delete m.visits[tile(mid)];
    if (mode==="stale step") m.visits[tile(mid)]=now-6*3600000;
    if (mode==="replaced") record.x+=5;
    if (mode==="recent danger") m.danger[tile(mid)]=now+60000;
    if (mode==="retreats") (m.strategy ??= {}).blocks={[mid.lb>>>16]:{at:now,level:m.level,paid:1,retreats:3}};
    if (mode==="no pace") track.length=0;
    if (mode==="short budget") lead.trailMs=90000;
    if (mode==="repeat") lead.repeat=true;
    if (mode==="recovery") lead.allowance=1000000;
    if (mode==="continue") lead.continuing=true;
    if (mode==="narrow") b.narrow=true;
    if (mode==="too long") lead.d=400;
    if (mode==="too close") lead.d=68;
    if (mode==="future") record.foot.at=now+10000;
    if (mode==="changed") lead.key+="!";
    const g=frontierChoice(a,[a,b],m,pose,c.now,t=>mode!=="filtered" || t!==b,lead,undefined,
      mode==="creature"?[mid]:[],{track});
    assert.equal(g===b,mode==="turn",mode);
    assert.equal(g.frontier.trailMetres>0,mode==="turn",mode);
    assert.equal(g.frontier.entrance,lead.key);
    assert.equal(g.kind,"scout");
    assert.equal(g.guid,undefined);
    assert.equal(calls.length,0);
    c.detach();
  }
});

test("only personal footing near a live outdoor trigger can guide a later search",()=>{
  for (const mode of ["ground","cliff","unresolved","far","inactive","no physics","room","inactive later","new ground"]) {
    const {h,c,now,gate,memory:m,key,pose}=observedEntrance();
    const p={...h.TryGetObjectPosition(11),...gate,kind:"portal",guid:11};
    const here={...pose};
    if (mode==="cliff") pose.z+=12;
    if (mode==="unresolved") pose.cellResolved=false;
    if (mode==="far") pose.x-=90;
    if (mode==="room") pose.objCellId=0x11010100;
    c.now=now;
    h.TryGetObjectState=()=>mode==="no physics"?undefined:mode==="inactive"?0x10:0x0c;
    c.interactions.model.opening(p,key);
    if (mode==="inactive later" || mode==="new ground") {
      c.now+=35000;
      h.TryGetObjectState=()=>mode==="inactive later"?0x10:0x0c;
      pose.x=p.x-6;
      c.interactions.model.opening(p,key);
    }
    const foot=m.discovery.openings?.[key]?.foot;
    assert.equal(!!foot,mode==="ground" || mode==="new ground",mode);
    if (foot) {
      assert.equal(foot.at,c.now);
      assert.equal(foot.x,mode==="ground"?here.x:p.x-6);
      assert.equal(foot.guid,undefined);
    }
    c.detach();
  }
});


test("a live outdoor entrance on lower ground can use a gentle bend without moving its contact leg",async()=>{
  const {entranceBend}=await import("../rynth/cybernetic/streets.js");
  for (const mode of ["lower","upper","flat","missing","unknown strip","unresolved","raised","far",
      "room","not portal","wall","threat","other portal","changed","lost"]) {
    const {c,pose,h,step,now,visible,events,rows,calls}=searchField(0,450);
    const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
    const slope=(u,v)=>{
      const d=u-x;
      if (mode==="unknown strip" && d>16 && d<20) return NaN;
      const z=Math.max(0,28-7/12*d-7/12*Math.max(0,Math.min(d,48-d)-Math.abs(v-y)));
      return 1+(mode==="flat"?0:mode==="upper"?28-z:z);
    };
    pose.z=slope(x,y);
    const p={...pose,x:pose.x+36,z:slope(x+36,y)};
    const s={terrainHeightAt:slope};
    if (mode==="unresolved") pose.cellResolved=false;
    if (mode==="missing") delete s.terrainHeightAt;
    if (mode==="raised") p.z+=4;
    if (mode==="far") p.x+=80;
    if (mode==="room") p.objCellId=0x33050124;
    const wall=[[[x+18,y-160],[x+18,y+160]]];
    const bend=entranceBend(pose,{...p,lb:p.objCellId,portal:mode!=="not portal"},s,
      ()=>mode==="wall"?wall:[]);
    const valid=["lower","upper","threat","other portal","changed","lost"].includes(mode);
    assert.equal(!!bend?.length,valid,mode);
    if (valid) {
      visible(36);
      h.TryGetObjectPosition=guid=>guid===81?p:{...bend.at(-1),objCellId:bend.at(-1).lb};
      h.TryGetObjectState=()=>12;
      h.s=s;
      step(now);
      step(now+1000);
      const route=c.bot.router.route;
      assert.equal(c.goal.kind,"portal");
      assert.equal(c.goal.bent,true);
      assert.ok(events.some(e=>e.type==="street-route" && e.slope));
      assert.ok(route.slice(0,-1).every(leg=>!leg.portal && leg.y!==pose.y));
      assert.equal(route.at(-1).x,p.x);
      assert.equal(route.at(-1).y,p.y);
      assert.equal(route.at(-1).z,p.z);
      assert.equal(route.at(-1).portal,true);
      if (mode==="changed") p.x+=2;
      if (mode==="lost") delete rows[81];
      if (mode==="threat") rows[17]={flags:20,level:28,wcid:213,distance:34};
      if (mode==="other portal") rows[18]={flags:0x40000,itemType:65536,wcid:448,distance:34};
      c.bot.router.leg=route.length-2;
      step(now+3000);
      assert.equal(c.goal?.guid===81,mode==="lower" || mode==="upper",mode);
      assert.equal(calls.length,0);
    }
    c.detach();
  }
});
