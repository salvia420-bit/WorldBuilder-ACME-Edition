import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { indoorPairs } from "../rynth/cybernetic/knowledge.mjs";
import { drive } from "../rynth/cybernetic/drive.js";
import { transactions } from "../rynth/cybernetic/actions.js";
import { freshMemory } from "../rynth/cybernetic/memory.js";
import { protectSupplyRoom } from "../rynth/cybernetic/resupply.js";
import { blockedEscape, blockedPeer, fatigueAttacker, fieldFatigue, fieldRelease, fieldWithdrawal, interiorReserve, trappedTraveller } from "../rynth/cybernetic/recovery.js";
import { blockedScout, turnScout, recoveryContact } from "../rynth/cybernetic/roaming.js";
import { RynthLootLoop } from "../rynth/loot_loop.js";
import { RynthCombatLoop } from "../rynth/combat_loop.js";
import { UnwedgeReflex } from "../rynth/unwedge.js";

const pose={objCellId:0xabcd0013,x:49,y:55,z:96.88,cellResolved:true};
const goal={...pose,kind:"scout",key:"scout::1,2",attempts:3,x:97,start:0,initialXp:0};

function setup(action) {
  const m=freshMemory(1), events=[], calls=[];
  m.quests.earlyExit=true;
  Object.assign(m,{level:13,lastXp:0,roaming:{path:[]},recallAfter:900000,rescueAfter:900000});
  const items=[10,14,20,20].map((uses,i)=>({guid:i+1,wcid:629,name:"Healing Kit",stackSize:1,uses}));
  const host={snap:{pose},nearbyRangeM:60,s:{terrainHeightAt:()=>pose.z},
    TryGetPlayerInventory:()=>items, TryGetObjectIntProperty:(guid,key)=>key===92 ? items[guid-1]?.uses : undefined,
    NearbyGuids:()=>[], StopCompletely:()=>calls.push("stop"), RecallToLifestone:()=>assert.fail("recall"),
    MoveToPosition:()=>assert.fail("movement")};
  const loot=new RynthLootLoop(host);
  const unwedge=new UnwedgeReflex(host,{now:()=>m.elapsed,log(){}});
  const supplies={status:()=>({}),setSessionItems(rows){this.rows=rows;}};
  const bot={host,loot,unwedge,combat:{kills:0},vt:{support:{supplies}},router:{},
    kernel:{action,aux:{slots:[]}}};
  if (action==="Loot") {
    Object.assign(loot,{state:"OPEN",corpse:82});
    m.fatigue={start:0,before:23,early:true};
  } else unwedge.state="RETREAT";
  const hp={current:73,max:75}, stats={level:13,vitals:{1:hp,3:{current:21,max:112}}};
  const c={bot,stats,memory:m,variant:"adaptive",research:{grounds:[],creatureLevels:{}},
    emit(type,data){events.push({type,...data});},get now(){return m.elapsed;}};
  return {c,m,bot,host,loot,unwedge,hp,events,calls,supplies};
}

test("a damaging stationary escape detour survives a combat interruption and retires only its own bearing",()=>{
  for (const mode of ["stuck","leave","moving","resolved","light","cool","trade","kit","expired","indoors","quiet","ordinary"]) {
    const {c,m,bot,hp}=setup("Progression");
    const here={...pose}, north={...goal,x:pose.x,y:pose.y+48};
    c.goal={...goal,detour:30,attempts:1,conserve:mode!=="ordinary",
      escapeStep:{at:100,pose,hp:58,max:hp.max}};
    m.fatigue={start:0};
    c.stats.vitals[3].current=mode==="cool"?54:2;
    m.elapsed=3000;
    hp.current=41;
    assert.equal(blockedEscape(c,here),undefined);
    m.elapsed=4300;
    bot.combat.locked=22;
    assert.equal(blockedEscape(c,here),undefined);
    bot.combat.locked=0;
    if (mode==="light") hp.current=56;
    if (mode==="trade") m.pending={kind:"buy"};
    if (mode==="kit") c.supplyAfter=5000;
    if (mode==="moving") here.x+=2;
    if (mode==="expired") m.elapsed+=30000;
    if (mode==="indoors") here.objCellId+=256;
    if (mode==="resolved") here.cellResolved=false;
    if (mode==="leave") c.goal.kind="leave";
    if (mode==="quiet") delete m.fatigue;
    const result=blockedEscape(c,here);
    assert.equal(!!result,mode==="stuck",mode);
    if (mode==="moving") assert.equal(blockedEscape(c,pose),undefined);
    if (!result) continue;
    assert.deepEqual(result,{elapsedMs:4200,lost:17});
    blockedScout(m,pose,c.goal,"blocked");
    assert.equal(turnScout([goal,north],m,pose)[0],north);
  }
});

test("leave ordinary loot before a kitless supplier trip is lost to burden",()=>{
  for(const mode of ["load","lastSlot","poor","kit","indoor","reserved","busy","corpse","trophy",
      "pickup","attacker","recovery","journey","light","relieve"]) {
    const {c,m,bot,host,hp,loot,events}=setup("Loot");
    const items=[{wcid:273,stackSize:mode==="poor"?99:100}];
    const room={freeItemSlots:mode==="reserved"?2:12,main:{free:2}};
    const here={...pose};
    host.TryGetPackRoomCached=()=>room;
    if(mode==="indoor") here.objCellId+=0x100;
    if(mode==="kit") items.push({wcid:628});
    if(mode==="busy") m.pending={kind:"buy"};
    if(mode==="trophy") loot.trophy={wcid:10844};
    if(mode==="corpse") loot._ownCorpse=true;
    if(mode==="recovery") m.recoveringSince=0;
    if(mode==="journey") m.prospects={open:{wcid:190}};
    if(mode==="pickup") loot.pendingItem=200;
    if(mode==="attacker") bot.combat.locked=32;
    if(mode==="lastSlot") {hp.current=39;room.main.free=1;}
    if(mode==="relieve") m.limitLoot=true;
    const hold=protectSupplyRoom(c,here,items,["light","lastSlot","relieve"].includes(mode)?134:135);
    const released=["load","lastSlot","relieve"].includes(mode);
    assert.equal(hold,released || mode==="pickup" || mode==="attacker",mode);
    assert.equal(loot.state,released?"SCAN":"OPEN",mode);
    if(released) assert.equal(events.at(-1).type,"supply-space");
  }
});

test("a distant attacker draining healing charges can pin a scout even while stamina rises",()=>{
  for (const mode of ["wasp","peer","brief","two","cooling","moving","paid","busy","healing","gate",
      "fresh","withdrawal","unknown","weak","quiet","distant","group","lock","gap","loot","supplier","near","range"]) {
    const {c,m,bot,host,hp,supplies,loot}=setup("Progression");
    const start=1000000,check=trappedTraveller(c);
    Object.assign(m,{level:28,returnPoint:{...pose,objCellId:0xb1cd0013,at:start-900000}});
    m.metrics.lastXpMs=mode==="paid"?start+40000:start-30000;
    c.goal=goal;
    hp.max=144;
    c.stats.level=28;
    c.stats.vitals[3].max=208;
    c.research.creatureLevels[217]=mode==="unknown"?undefined:mode==="weak"?10:mode==="peer"?30:50;
    bot.combat.underAttack=()=>mode!=="quiet";
    if (mode==="cooling") m.rescueAfter=start+100000;
    if (mode==="withdrawal") Object.assign(m,{withdrawing:true,withdrawalOrigin:{pose}});
    if (mode==="lock") bot.combat.locked=54;
    if (mode==="healing") supplies.status=()=>({inFlight:true});
    if (mode==="busy") host.snap.busy=true;
    if (mode==="loot") loot.pendingItem=34;
    if (mode==="supplier") m.fatigue={supplier:"shop"};
    if (mode==="range") host.nearbyRangeM=18;
    const foe={...pose,kind:"creature",guid:54,wcid:217,x:pose.x+(mode==="distant"?25:mode==="near"?10:18)};
    const live=[foe];
    if (mode==="gate") live.push({...pose,kind:"portal"});
    if (mode==="group") live.push({...foe,guid:56});
    let rescue;
    for(let sec=0;sec<=75;sec+=5) {
      m.elapsed=start+1000*sec;
      if (sec===30 && mode==="gap") continue;
      if (sec===0 || sec===20 || sec===40 && mode!=="two" || sec===60 && mode==="gap")
        blockedScout(m,pose,{...goal,y:pose.y+sec},"blocked");
      hp.current=mode==="fresh" || sec%20!==15 ? 142:125;
      c.stats.vitals[3].current=86+sec;
      const here=mode==="moving" && sec>=45 ? {...pose,x:pose.x+2}:pose;
      rescue=check(here,true,false,live);
      if (rescue) break;
      if (sec===55 && mode==="brief") break;
    }
    if (["wasp","peer","withdrawal"].includes(mode)) {
      assert.equal(rescue?.stalledMs,60000,mode);
      assert.ok(rescue.pinned && rescue.blocked);
      assert.equal(rescue.wcid,217);
    } else assert.equal(rescue,undefined,mode);
  }
});

test("a pinned scout can recall between Fire Wisp locks even after a stamina potion",()=>{
  for (const mode of ["escape","moved","weak","quiet","locked","stale","light","gap","busy","healing",
      "paid","loot","cooling","gate","dungeon","nearHome","unresolved","quest","noFoe","outOfReach"]) {
    const {c,m,bot,hp,host,supplies,loot}=setup("Progression");
    const start=1000000,check=trappedTraveller(c);
    Object.assign(m,{level:26,withdrawing:true,withdrawalOrigin:{pose,pursuer:80},
      returnPoint:{...pose,objCellId:mode==="nearHome"?0xaccd0013:0xb1cd0013,at:start-750000},
      recallAfter:start+150000});
    m.metrics.lastXpMs=mode==="paid"?start+5000:start-80000;
    c.goal={...goal,retreat:true,quest:mode==="quest"};
    hp.max=137;
    c.stats.level=26;
    c.stats.vitals[3].max=197;
    c.research.creatureLevels[5748]=mode==="weak"?32:80;
    bot.combat.underAttack=()=>mode!=="quiet";
    if (mode==="cooling") m.rescueAfter=start+50000;
    if (mode==="loot") loot.pendingItem=8;
    if (mode==="busy") host.snap.castBusy=true;
    if (mode==="dungeon") m.dungeons={open:{}};
    const foe={...pose,wcid:5748,kind:"creature",guid:83,x:pose.x+(mode==="outOfReach"?8:3.2)};
    const live=mode==="noFoe"?[]:[foe];
    if (mode==="gate") live.push({...pose,kind:"portal"});
    let rescue;
    // The last successful heal covered a 47 HP cumulative loss.
    for (const [sec,value,st] of [[0,122,96],[4,111,95],[7,98,96],[10,127,88],[12,121,88],
        [16,115,87],[19,111,88],[21,104,87],[25,137,81],[26,137,81]]) {
      if (mode==="gap" && sec>=12 && sec<19) continue;
      m.elapsed=start+1000*sec;
      hp.current=mode==="light"?116:value;
      c.stats.vitals[3].current=st;
      bot.combat.locked=mode==="locked"?83:0;
      supplies.status=()=>({inFlight:mode==="healing" || sec===21});
      if (sec>=21) {
        m.withdrawing=false;
        m.withdrawalOrigin.until=mode==="stale"?start+20000:start+320000;
      }
      const here={...pose,x:pose.x+(mode==="moved"?sec:0),cellResolved:mode!=="unresolved"};
      rescue=check(here,true,false,live);
      if (sec<25 || mode!=="escape") assert.equal(rescue,undefined,mode);
      else {
        assert.ok(rescue.pinned);
        assert.equal(rescue.wcid,5748);
        assert.equal(rescue.damage,47);
        assert.equal(rescue.stalledMs,sec*1000);
      }
    }
    bot.combat.locked=83;
    assert.equal(check(pose,true,false,live),undefined);
  }
});

test("one prior physical rescue can cover a second stationary crossfire late in its delay",()=>{
  for(const mode of ["replay","near","moving","gap","locked","trade","loot","rest","stamina","early",
      "late-arrival","different","interior","magic","refused","cooling","light","busy","below","recent"]) {
    const {c,m,host,hp,bot}=setup("Progression");
    c.stats.level=23;
    hp.max=128;
    const home={...pose,objCellId:mode==="near"?0xaecd0013:0xb1cd0013};
    const calls=[];
    Object.assign(host,{tryClaimItemAction:()=>true,releaseItemAction(){},
      RecallToLifestone(){calls.push(c.now);return true;}});
    const tx=transactions(c);
    const recall={kind:"recall",key:"recall",rescue:true,from:pose};
    assert.ok(tx.issue({...recall,interior:mode==="interior"}));
    assert.equal(m.returnPoint?.rescuedAt,undefined);
    if (mode!=="refused") m.pending.destination=home.objCellId;
    if (mode==="magic") Object.assign(m.pending,{spell:51,landing:home});
    m.elapsed=mode==="late-arrival" || mode==="refused"?21000:15000;
    tx.reconcile(mode==="refused"?pose:home,[]);
    if (["refused","magic"].includes(mode)) m.returnPoint={...home,at:m.elapsed};
    if (mode==="different")m.recallAfter++;
    if (mode==="cooling")m.cooldown.recall=850000;
    c.goal=mode==="rest"?{kind:"recover"}:{...goal};
    const check=trappedTraveller(c);
    const sample=start=>{
      let found;
      // Samples before the 10:44 death include a heal from 61 to 114.
      for(const [sec,value,st] of [[0,102,42],[1,70,41],[3,61,40],[5,114,28],
          [7,114,29],[11,114,27],[15,108,24],[18,86,21],[20,65,19]]) {
        if (mode==="gap" && sec>=7 && sec<=11)continue;
        m.elapsed=start+sec*1000;
        hp.current=mode==="light"?105-sec:mode==="below" && sec>=15?42:value;
        c.stats.vitals[3]={current:mode==="stamina"?65:st,max:183};
        if (mode==="locked")bot.combat.locked=81;
        if (mode==="trade")m.pending={kind:"buy"};
        if (mode==="busy")host.snap.castBusy=true;
        if (mode==="loot")bot.loot.pendingItem=45;
        if (mode==="recent" && sec===11)m.returnPoint={...home,at:m.elapsed};
        const result=check({...pose,x:pose.x+(mode==="moving"?sec:0)},true);
        if (result) found??=result;
      }
      return found;
    };
    const result=sample(mode==="early"?560000:708000);
    assert.equal(!!result,mode==="replay",mode);
    assert.deepEqual(calls,[0]);
    if (!result) continue;
    assert.equal(result.repeatRescue,true);
    assert.equal(result.stalledMs,15000);
    assert.equal(result.damage,47);
    assert.ok(tx.issue({...recall,repeatRescue:true}));
    m.pending.destination=home.objCellId;
    m.elapsed+=15000;
    tx.reconcile(home,[]);
    assert.equal(m.returnPoint.rescuedAt,undefined);
    assert.equal(m.recallAfter,1628000);
    assert.equal(sample(1436000),undefined);
    assert.equal(calls.length,2);
  }
});

test("a kill during a pinned escape opens a short recall window before the next lock",()=>{
  for (const mode of ["pinned","pair","door","floor","walking","no-kill","lock","light","rest","charge","loot","tired"]) {
    const {c,m,bot,hp,loot}=setup("Progression"), start=1000000, check=trappedTraveller(c);
    c.stats.level=32;
    hp.max=156;
    const st=c.stats.vitals[3];
    st.max=225;
    m.returnPoint={...pose,x:pose.x-110};
    m.fatigue={early:true,start,before:mode==="tired"?42:55,surface:mode==="rest"};
    c.goal={...goal,conserve:true};
    const foes=[1,2,3,3,4].map(guid=>({...pose,kind:"creature",guid}));
    if (mode==="pair") foes[1].guid=3;
    if (mode==="door") foes.push({...pose,kind:"door"});
    if (mode==="floor") foes[1].z+=4;
    if (mode==="loot") loot.pendingItem=12;
    if (mode==="charge") c.supplyAfter=start+15000;
    // The kit refilled 54 HP while all three attackers remained.
    for (const [sec,h,s] of [[0,118,55],[3,100,52],[6,87,48],[8,135,34],[11,129,31],[13,121,29]]) {
      m.elapsed=start+sec*1000;
      hp.current=mode==="light"?130:h;
      st.current=s;
      bot.combat.locked=sec>=6 && (sec<11 || mode==="lock")?4:0;
      if (sec===11 && mode!=="no-kill") Object.assign(bot.combat,{kills:1,lastKillGuid:4});
      const rescue=check(mode==="walking"?{...pose,x:pose.x+sec}:pose,true,false,foes);
      if (mode!=="pinned" || sec<11) assert.equal(rescue,undefined,mode);
      else {
        assert.equal(rescue.pinned,true);
        assert.equal(rescue.remaining,3);
        assert.equal(rescue.damage,sec===11?37:45);
        c.goal=null;
      }
    }
  }
});

test("minor awards do not hide a pinned, exhausted traveller who failed three scout bearings",()=>{
  const replay=change=>{
    const {c,m,bot,hp,loot}=setup("Progression"), start=1000000,check=trappedTraveller(c);
    c.stats.level=30;
    hp.max=147;
    m.returnPoint={...pose,x:pose.x-110};
    m.roaming.barriers=[{at:start+55000,here:[171*192+pose.x,205*192+pose.y],z:pose.z}];
    for (let i=1;i<=3;i++) m.places["scout::"+i]={at:start+18000*i,outcome:"blocked"};
    c.goal=goal;
    if(change==="two") delete m.places["scout::1"];
    if(change==="stale") m.roaming.barriers[0].at=start;
    if(change==="transaction") loot.pendingItem=82;
    if(change==="battle") bot.combat.locked=2;
    if(change==="quest") c.goal={kind:"talk"};
    let rescue;
    for(let sec=0;sec<=62;sec+=2) {
      m.elapsed=start+sec*1000;
      hp.current=147-(change==="quiet"?0:Math.floor(sec/5));
      c.stats.vitals[3].current=change==="energy"?9:2;
      if(sec===54) m.progress=m.metrics.lastXpMs=m.elapsed;
      rescue=check(change==="moving"?{...pose,x:pose.x+sec}:pose,true,false,[]);
      if(sec<60) assert.equal(rescue,undefined);
      if(rescue) c.goal=null;
    }
    return rescue;
  };
  assert.deepEqual(replay(),{stalledMs:62000,lost:12,damage:12,hp:135,stamina:2,blocked:true});
  for(const change of ["two","stale","transaction","battle","quest","energy","moving","quiet"])
    assert.equal(replay(change),undefined);
});

test("repeated blocked scouts can leave the Zefir even when regeneration covers each hit",()=>{
  for (const change of ["fading","empty","two","calm","moving","peer","more","locked","usage","shop","energy","advanced","door","no-hits"]) {
    const {c,m,bot,hp}=setup("Progression"), start=1000000,check=trappedTraveller(c);
    c.stats.level=27;
    c.stats.vitals[3].max=198;
    hp.max=137;
    m.returnPoint={...pose,x:pose.x-200,at:start-30000};
    m.roaming.barriers=[{at:start+55000,here:[171*192+pose.x,205*192+pose.y],z:pose.z}];
    m.metrics.lastXpMs=change==="advanced"?start+57000:start-60000;
    for(let i=1;i<=3;i++) m.places["scout::"+i]={at:start+18000*i,outcome:"blocked"};
    if (change==="two") delete m.places["scout::1"];
    const p={...pose,kind:"creature",wcid:2610,name:"Kilif Zefir",guid:61,x:pose.x+14};
    const live=change==="more"?[p,{...p,guid:62}]:change==="door"?[p,{...pose,kind:"door"}]:[p];
    c.research.creatureLevels[2610]=change==="peer"?25:15;
    bot.combat.underAttack=()=>change!=="calm";
    if(change==="locked")bot.combat.locked=61;
    if(change==="usage")m.pending={kind:"buy"};
    if(change==="shop")m.fatigue={supplier:true};
    c.goal=goal;
    let rescue;
    for(let sec=0;sec<=62;sec+=2){
      m.elapsed=start+sec*1000;
      hp.current=change!=="no-hits" && sec%10===0?136:137;
      c.stats.vitals[3].current=change==="empty"?0:change==="energy"?21:32-Math.floor(sec/5);
      rescue=check(change==="moving"?{...pose,x:pose.x+sec}:pose,true,false,live);
      if(sec<60)assert.equal(rescue,undefined);
      if(rescue)c.goal=null;
    }
    assert.equal(!!rescue,["fading","empty"].includes(change),change);
    if(rescue)assert.equal(rescue.wcid,2610);
  }
});

test("settled field recovery receives the live scan before a new journey",()=>{
  const {c,m,host,bot,hp}=setup("Progression");
  hp.current=48;
  bot.combat.underAttack=()=>false;
  host.TryGetPlayerInventory=()=>[{guid:70,wcid:273,stackSize:105}];
  let scans=0;
  host.NearbyGuids=()=>++scans===1 ? []:[42];
  host.ObjectIsPlayer=()=>false;
  host.TryGetObjectPosition=()=>({...pose,x:pose.x+20});
  host.TryGetObjectDescFlags=()=>0;
  host.TryGetObjectIntProperty=(id,key)=>key===1?16:undefined;
  host.ObjectIsAttackable=()=>true;
  host.TryGetTargetHealthFraction=()=>1;
  host.TryGetObjectName=()=>"Drudge Skulker";
  host.TryGetObjectWcid=()=>7;
  c.requestFact=()=>{};
  drive(c);
  m.withdrawing=true;
  m.supplyRest={until:180000,settled:{...pose,hp:48}};
  m.supplyRestAfter=900000;
  c.observe();
  assert.ok(m.supplyRest);
  assert.equal(scans,1);
  m.elapsed+=500;
  c.observe();
  assert.equal(m.supplyRest,undefined);
  assert.equal(scans,2);
  c.detach();
});

test("the end of an avoidance walk does not immediately pull the group back into combat",()=>{
  for(const mode of ["escape","attack","locked","task","trial","next","failed","old","peer","ordinary","room"]) {
    const {c,m,bot,host}=setup("Progression");
    c.stats.level=32;
    drive(c);
    bot.combat.underAttack=()=>mode==="attack";
    m.elapsed=mode==="old"?12500:6900;
    c.goal={...goal,avoidLevel:mode==="ordinary"?undefined:mode==="peer"?35:50};
    c.finish(mode==="failed"?"blocked":"success");
    if(mode==="locked")bot.combat.locked=17;
    if(mode==="task")m.assignment={};
    if(mode==="trial")m.prospects.open={trial:true};
    if(mode==="next")c.goal={...goal,start:c.now};
    if(mode==="room")host.snap.pose={...pose,objCellId:0xabcd0101};
    m.elapsed+=500;
    const range=bot.combat.acquireRangeFn;
    assert.equal(range(40),mode==="escape"?2.5:mode==="next"?5:mode==="room"?3.5:12,mode);
    assert.equal(range(1),1,mode);
    m.elapsed+=1500;
    if(mode==="escape")assert.equal(range(40),12);
    c.detach();
  }
});

test("an idle scan after an ordinary scout leaves a distant level 50 alone while keeping peers and defence",()=>{
  const {c,m,bot,host}=setup("Progression");
  const strong=0x80012345,peer=0x80012346;
  let attacked=false,range=11.13;
  Object.assign(host,{TryGetPlayerPose:()=>host.snap.pose,GetPlayerId:()=>1,
    NearbyGuids:()=>[strong,peer],ObjectIsPlayer:()=>false,ObjectIsAttackable:()=>true,
    TryGetObjectIntProperty:(_,k)=>k===1?16:undefined,TryGetTargetHealthFraction:()=>1,
    TryGetObjectPosition:g=>({...host.snap.pose,x:pose.x+(g===strong?range:11.7)}),
    TryGetObjectWcid:g=>g===strong?7979:15,TryGetObjectName:()=>"Creature"});
  const combat=bot.combat=new RynthCombatLoop(host,{log(){}});
  combat.underAttack=()=>attacked;
  c.stats.level=23;
  c.research.creatureLevels={7979:50,15:20};
  drive(c);
  c.goal={...goal};
  m.elapsed=7900;
  c.finish("success");
  m.elapsed+=500;
  function check(skip) {
    combat.invalidateScan();
    const seen=combat._scanTargets().map(row=>row.guid);
    assert.equal(seen.includes(strong),!skip);
    assert.ok(seen.includes(peer));
    const input=combat._nbBuildInput(combat.locked,Date.now());
    assert.equal(input.Entities.find(row=>(row.Id>>>0)===strong).UserNeverAttack,skip);
    assert.equal(input.Entities.find(row=>(row.Id>>>0)===peer).UserNeverAttack,false);
  }
  check(true);
  attacked=true;
  check(false);
  attacked=false;
  combat.locked=strong;
  check(false);
  combat.locked=0;
  range=2.5;
  check(false);
  range=11.13;
  m.assignment={};
  check(false);
  delete m.assignment;
  delete c.research.creatureLevels[7979];
  check(false);
  c.research.creatureLevels[7979]=50;
  check(true);
  c.detach();
  check(false);
});

test("only the current short rest defers new buffs, with the actual interrupt recorded",()=>{
  const {c,m,bot,host}=setup("Progression");
  drive(c);
  const slot=bot.kernel.aux.slots.find(s=>s.name==="Progression");
  bot.buff={status:{itemPending:0}};
  m.withdrawing=true;
  c.goal={kind:"recover",key:"recover::field",start:0,initialHp:36,postureTrial:{choice:"lying"}};
  m.elapsed=25000;
  assert.equal(slot.rank(),"beforeBuffing");
  bot.buff.status.itemPending=35;
  assert.equal(slot.rank(),"beforeIdle");
  bot.buff.status.itemPending=0;
  host.snap.castBusy=true;
  assert.equal(slot.rank(),"beforeIdle");
  host.snap.castBusy=false;
  m.elapsed=30000;
  assert.equal(slot.rank(),"beforeIdle");
  m.withdrawing=false;
  m.fatigue={start:0};
  c.goal.initialStamina=18;
  m.elapsed=19000;
  assert.equal(slot.rank(),"beforeBuffing");
  m.elapsed=20000;
  assert.equal(slot.rank(),"beforeIdle");
  slot.onLeave("Combat");
  assert.equal(c.goal.interruptedBy,"Combat");
  c.detach();
});

test("a stalled corpse opening yields under fire while fatigue allows a combat kit at 75% HP",()=>{
  const {c,m,loot,hp,events,calls,supplies}=setup("Loot");
  drive(c);
  c.health={healing:{missing:4,topOffBelow:15}};
  for (const [at,value] of [[0,73],[1000,71],[2000,57],[6101,56],[11800,47],[12801,44]]) {
    m.elapsed=at;
    hp.current=value;
    c.observe();
    assert.equal(loot.state,at<6101 ? "OPEN" : "SCAN");
    assert.equal(c.kitUses,64);
    assert.equal(supplies.rows.length,value>=57 ? 0 : 4);
    for (const row of supplies.rows) {
      assert.equal(row.type,"HealthKit");
      assert.equal(row.combatAt,75);
    }
  }
  assert.ok(loot.deferNewCorpses && !loot.looted.has(82));
  assert.equal(loot.corpse,0);
  assert.deepEqual(calls,[]);
  assert.deepEqual(events.filter(e=>e.type==="field-release"),
    [{type:"field-release",state:"OPEN",elapsedMs:6101,damage:17,hp:56}]);
  c.detach();
});

test("a long dry walk with vitae admits just one local passive recovery contact",()=>{
  const {c,m,bot}=setup("Progression");
  bot.combat.underAttack=()=>false;
  c.stats.level=14;
  c.stats.vitals[3].current=109;
  c.pack=()=>({kitUses:10});
  c.goal=goal;
  m.danger={until:140000};
  m.elapsed=200000;
  m.metrics.lastXpMs=15000;
  c.health={vitae:{multiplier:Math.fround(.95)}};
  c.research.creatureLevels={19257:8,6:8};
  m.yields={19257:{n:5,sum:5200}};
  const p={...pose,x:58,wcid:19257,name:"Drudge Skulker",kind:"creature",guid:51};
  const pick=(...others)=>recoveryContact(c,pose,[p,...others]);
  assert.equal(pick(),p);
  assert.equal(pick({...p,guid:52,x:70}),p);
  for(const extra of [{guid:52},{kind:"door"},{kind:"portal"},{x:79,wcid:6,name:"Banderling Scout"}])
    assert.equal(pick({...p,...extra}),undefined);
  for(const [o,key,value] of [[c.health,"vitae",null],[m.metrics,"lastXpMs",81000],
      [p,"x",62],[p,"name","Reedshark"],[c,"goal",{...goal,journey:true}],
      [c.stats.vitals[1],"current",63],[m,"pending",{}],[m,"assignment",{}],[m,"fatigue",{}],
      [c.stats.vitals[3],"current",70],[m.yields[19257],"n",2],[bot.combat,"underAttack",()=>true]]) {
    const saved=o[key]; o[key]=value;
    assert.equal(pick(),undefined,key); o[key]=saved;
  }
});

test("a fast heal after withdrawing from a peer hunt still leaves time to clear its group",()=>{
  for(const change of ["distance","time","transit","weak","slow","idle","assigned","no-lock","dungeon"]) {
    const {c,m,bot,hp,events}=setup("Combat");
    c.stats.level=31;hp.max=154;c.stats.vitals[3]={current:158,max:220};
    m.prospects={open:{challenge:true,target:change==="weak"?20:30}};
    if (change!=="transit") m.prospects.open.arrived=0;
    if (change==="idle") delete m.prospects.open;
    if (change==="assigned") m.assignment={};
    if (change==="dungeon") m.dungeons={open:{}};
    bot.combat.locked=change==="no-lock"?0:41;
    const w=fieldWithdrawal(c);
    const check=(at,life,p=pose)=>{
      hp.current=life;
      m.elapsed=at;
      return w.observe(p,hp,true,false);
    };
    assert.equal(check(0,105),false);
    const expected=["distance","time"].includes(change);
    assert.equal(check(change==="slow"?11000:5000,64),expected,change);
    if(!expected) continue;
    assert.equal(events.at(-1).hunt,30);
    delete m.prospects.open;
    assert.equal(check(7000,141),true);
    assert.equal(w.clearing(),false);
    bot.combat.locked=0;bot.combat.kills++;
    assert.equal(check(9000,84),true);
    assert.equal(w.clearing(),true);
    assert.equal(check(12000,128,{...pose,x:pose.x+20}),true);
    assert.equal(change==="distance" ? check(17000,132,{...pose,x:pose.x+49}) : check(25000,132),false);
    assert.equal(m.withdrawalOrigin.until,m.elapsed+300000);
  }
});

test("an empty traveller can disengage for health with stamina still above the fatigue threshold",()=>{
  for (const change of ["clear","kit","unread","alone","low-loss","busy","finishing","supply","new","active"]) {
    const {c,m,bot,host,hp,events,calls,supplies}=setup("Combat");
    host.TryGetTargetHealthFraction=()=>change==="finishing"?.19:.62;
    host.CancelAttack=()=>calls.push("cancel");
    host.StopStick=()=>calls.push("release");
    const combat=bot.combat=new RynthCombatLoop(host,{log(){}});
    Object.assign(combat,{locked:41,state:"ATTACK",mode:2,_engage:{target:41},_stuckTo:41});
    const release=fieldRelease(c),withdraw=fieldWithdrawal(c);
    c.stats.level=21;hp.max=121;c.stats.vitals[3].max=176;
    c.research.creatureLevels={6:8,937:15,948:20};
    const foe={...pose,x:51,kind:"creature",guid:41,wcid:6};
    const live=change==="alone"?[foe]:[foe,{...foe,guid:42,wcid:937},{...foe,guid:43,wcid:948}];
    for(const [at,life,energy] of [[0,109,95],[5000,107,92],[10000,100,89],[15000,82,84],
      [20000,57,77],[23000,34,71]]) {
      m.elapsed=at;
      hp.current=change==="low-loss" ? Math.min(life,72):life;
      c.stats.vitals[3].current=energy;
      if (at===23000) {
        if (change==="busy") host.snap.busy=true;
        if (change==="supply") supplies.status=()=>({inFlight:true});
        if (change==="new") combat.kills++;
      }
      withdraw.observe(pose,hp,true,change!=="kit");
      release(pose,change!=="active",live,change==="active",!["kit","unread"].includes(change));
    }
    const ok=change==="clear";
    assert.equal(events.some(e=>e.type==="field-release" && e.kitless),ok,change);
    assert.deepEqual(calls,ok?["cancel","release"]:[],change);
    assert.equal(withdraw.clearing(),ok,change);
    if(ok) {
      assert.equal(m.withdrawalOrigin.released,true);
      assert.equal(combat.unreachable.size,0);
    }
  }
});

test("a kit cannot cancel a crowded withdrawal at 8/151 stamina",()=>{
  for (const mode of ["healed","recovered","busy","safe","light","thin","quiet","end","finishing"]) {
    const {c,m,bot,host,hp,calls,events}=setup("Combat");
    const st=c.stats.vitals[3]={max:151,current:80};
    hp.max=103;
    c.stats.level=18;
    c.health={load:{percent:mode==="light"?100:111}};
    c.research.creatureLevels={16:8,1614:15};
    host.TryGetTargetHealthFraction=()=>mode==="finishing"?.12:.69;
    host.CancelAttack=()=>calls.push("cancel");
    host.StopStick=()=>calls.push("release");
    const combat=bot.combat=new RynthCombatLoop(host,{log(){}});
    Object.assign(combat,{locked:41,state:"ATTACK",mode:2,_engage:{target:41},_stuckTo:41,
      underAttack:()=>mode!=="quiet" || m.elapsed<12000});
    const release=fieldRelease(c),withdraw=fieldWithdrawal(c);
    const live=[1614,16,16,1614].map((wcid,i)=>({...pose,kind:"creature",guid:41+i,wcid,x:pose.x+i+1}));
    for(const [at,life,energy] of [[0,99,78],[4000,93,59],[8000,86,49],[10000,79,43],[12000,100,33]]) {
      m.elapsed=at;hp.current=life;st.current=energy;
      host.snap.busy=at===10000 || mode==="busy";
      if (at===12000) {
        if (mode==="thin")live.pop();
        if (mode==="safe") combat.kills++;
        if (mode==="recovered")st.current=120;
        if (mode==="end")c.supplyAfter=c.now+1000;
      }
      withdraw.observe(pose,hp,true,false,live);
      release(pose,true,live);
    }
    assert.ok(m.withdrawing,mode);
    assert.deepEqual(calls,mode==="healed"?["cancel","release"]:[],mode);
    if(mode==="healed") {
      assert.ok(events.find(e=>e.type==="field-release").draining);
      assert.equal(withdraw.clearing(),true);
    }
    m.elapsed=31000;hp.current=74;st.current=8;
    if(mode==="thin")live.pop();
    assert.equal(withdraw.observe(pose,hp,true,false,live),!["light","quiet","thin"].includes(mode),mode);
    m.elapsed=46000;
    assert.equal(withdraw.observe(pose,hp,true,false,live),false,mode);
  }
});

test("a stationary crowd still pinning a released fighter can trigger a recall before the next lock",()=>{
  for(const mode of ["clearance","moved","expired","near","old","few","new","far","quiet","unknown",
    "moving","kit","spent","restored","busy","attack","casting","gate","cooldown","early","short"]) {
    const {c,m,bot,hp,host}=setup("Combat");
    const st=c.stats.vitals[3]={max:191,current:74};
    hp.max=131;
    c.stats.level=24;
    c.kitUses=169;
    c.health={load:{percent:109}};
    c.research.creatureLevels={7087:20,1614:15};
    const t=m.elapsed=1000000;
    m.returnPoint={...pose,objCellId:0xabd20001,at:t-80000};
    const live=[7087,7087,1614,1614].map((wcid,i)=>({...pose,guid:42+i,wcid,kind:"creature",x:pose.x+i+1}));
    Object.assign(bot.combat,{locked:42,underAttack:()=>true,yieldForRetreat(){
      this.locked=0;
      return true;
    }});
    const release=fieldRelease(c),leave=fieldWithdrawal(c),rescue=trappedTraveller(c);
    for(const [at,h,e] of [[0,120,74],[3500,114,65],[6200,94,51],[8000,125,39],[10200,110,32]]) {
      m.elapsed=t+at;
      hp.current=h;
      st.current=e;
      host.snap.busy=at<10000;
      leave.observe(pose,hp,true,false,live);
      release(pose,true,live);
    }
    assert.equal(m.withdrawalOrigin.pinned.damage,41);
    c.goal={...goal,retreat:true};
    bot.kernel.action="Progression";
    m.elapsed+=mode==="early"?500:mode==="expired"?5501:1000;
    if(mode==="near")m.returnPoint.objCellId=0xabce0001;
    if(mode==="old")m.returnPoint.at=c.now-7200001;
    if(mode==="few")live.pop();
    if(mode==="new")live[1].guid=99;
    if(mode==="far")live[1].x+=7;
    if(mode==="quiet")bot.combat.underAttack=()=>false;
    if(mode==="unknown")live[1].wcid=71;
    if(mode==="moving")delete c.goal.retreat;
    if(mode==="kit")c.kitUses=0;
    if(mode==="spent")hp.current=62;
    if(mode==="restored")st.current=40;
    if(mode==="busy")m.pending={};
    if(mode==="attack")bot.combat.locked=45;
    if(mode==="casting")host.snap.castBusy=true;
    if(mode==="gate")live.push({...pose,kind:"portal"});
    if(mode==="cooldown")m.rescueAfter=c.now+20000;
    if(mode==="short")host.nearbyRangeM=36;
    const check=()=>rescue(mode==="moved"?{...pose,x:pose.x+1}:pose,true,false,live);
    const decision=check();
    assert.equal(!!decision,mode==="clearance",mode);
    if(decision) {
      assert.ok(decision.pinned && decision.crowd && decision.remaining===4);
      m.elapsed+=2500;
      delete c.goal;
      assert.equal(check().damage,41);
      live.pop();
      assert.equal(check(),undefined);
    }
  }
});

test("a healed scout leaves low-level attackers before the last stamina goes to loot",()=>{
  for(const mode of ["loot","locked","thin","duplicates","unknown","peer","quiet","door","stale",
      "no drain","indoor","pending","quest","assigned","dungeon","far","healthy"]) {
    const {c,m,bot,hp,calls,events}=setup("Loot");
    delete m.fatigue;
    c.stats.level=m.level=32;
    const st=c.stats.vitals[3]={max:221,current:119};
    hp.max=156;
    c.research.creatureLevels={29298:8,7087:20,2575:30};
    bot.combat.underAttack=()=>mode!=="quiet";
    const live=[29298,7087,29298,2575].map((wcid,i)=>({...pose,kind:"creature",guid:41+i,wcid,x:pose.x+i+1}));
    if(mode==="thin")live.pop();
    if(mode==="far")live[2].x+=12;
    if(mode==="duplicates")live[1].guid=41;
    if(mode==="unknown")live[1].wcid=0;
    if(mode==="peer")live[1].wcid=2575;
    if(mode==="door")live.push({...pose,kind:"door"});
    if(mode==="pending")m.pending={kind:"use"};
    if(mode==="quest")c.goal={...goal,quest:"quest"};
    if(mode==="assigned")m.assignment={};
    if(mode==="dungeon")m.dungeons={open:{}};
    const here=mode==="indoor"?{...pose,objCellId:pose.objCellId+256}:pose;
    const withdraw=fieldWithdrawal(c);
    // Clean, 00:56:28–36 UTC. A successful heal hid a steep drop.
    for(const [at,life,energy] of [[0,154,108],[2000,154,104],[5000,116,83],[8000,154,66]]) {
      m.elapsed=mode==="stale"?at*6:at;
      if(mode==="locked" && at===8000) bot.combat.locked=41;
      hp.current=life;
      st.current=mode==="no drain"?75:mode==="healthy"?energy+40:energy;
      withdraw.observe(here,hp,true,false,live);
    }
    const leave=mode==="loot"||mode==="locked";
    assert.equal(!!m.withdrawing,leave,mode);
    assert.equal(!!events.find(e=>e.type==="retreat"&&e.drain&&e.crowd),leave,mode);
    assert.equal(withdraw.clearing(),mode==="loot",mode);
    assert.deepEqual(calls,[],mode);
    if(mode==="loot") {
      assert.ok(events.some(e=>e.type==="retreat-loot"));
      assert.equal(withdraw.observe({...pose,x:pose.x+49},hp,true,false,[]),false);
    }
  }
});

test("after a quest hands back control a strong group can warrant flight even with running stamina",()=>{
  for (const mode of ["ten","thin","weak","dispersed","single hit","busy","nearly dead","quiet"]) {
    const {c,m,bot,host,hp,calls,events}=setup("Combat");
    c.stats.level=35;
    c.stats.vitals[3]={max:230,current:172};
    hp.max=162;
    c.research.creatureLevels={1484:50,22809:50,22010:55,1612:20};
    host.TryGetTargetHealthFraction=()=>mode==="nearly dead"?.05:.82;
    host.CancelAttack=()=>calls.push("cancel");
    host.StopStick=()=>calls.push("release");
    const combat=bot.combat=new RynthCombatLoop(host,{log(){}});
    Object.assign(combat,{locked:41,state:"ATTACK",mode:2,_engage:{target:41},_stuckTo:41,
      underAttack:()=>mode!=="quiet"});
    const release=fieldRelease(c),withdraw=fieldWithdrawal(c);
    const live=Array.from({length:mode==="thin"?3:10},(_,i)=>({...pose,kind:"creature",
      guid:41+i,wcid:i===0?1484:mode==="weak"?1612:i<4?22809:22010,x:pose.x+i+1}));
    for (const [at,life] of [[0,162],[1400,141],[3000,121],[3800,117]]) {
      m.elapsed=at;
      hp.current=mode==="single hit"?(at<3000?162:121):life;
      if (at===3800 && mode==="dispersed") live.length=2;
      if (at===3800 && mode==="busy") host.snap.busy=true;
      withdraw.observe(pose,hp,true,false,live);
      release(pose,at===3800,live,at!==3800);
    }
    assert.equal(!!m.withdrawalOrigin?.crowd,!["thin","quiet","weak"].includes(mode),mode);
    assert.deepEqual(calls,mode==="ten"?["cancel","release"]:[],mode);
    if (mode==="ten") assert.equal(events.find(e=>e.type==="field-release").early,true);
  }
});

test("an exhausted mixed crowd warrants a walk before kits or stamina run out",()=>{
  for (const mode of ["walk","fatigue","thin","duplicate","other","unknown","far","vendor","quest",
      "door","stamina","quiet","unread","safe","stale","fresh","single","lost","busy","heal","finishing"]) {
    const {c,m,bot,host,hp,calls,events}=setup("Combat");
    const st=c.stats.vitals[3]={max:217,current:81};
    hp.max=152;
    c.stats.level=30;
    c.research.creatureLevels={29298:8,1761:20,2575:30};
    host.TryGetTargetHealthFraction=()=>mode==="finishing"?.12:.69;
    host.CancelAttack=()=>calls.push("cancel");
    host.StopStick=()=>calls.push("release");
    const combat=bot.combat=new RynthCombatLoop(host,{log(){}});
    Object.assign(combat,{locked:41,state:"ATTACK",mode:2,_engage:{target:41},_stuckTo:41,
      underAttack:()=>mode==="unread"?undefined:mode!=="quiet"});
    const release=fieldRelease(c),withdraw=fieldWithdrawal(c);
    const live=[29298,1761,29298,2575].map((wcid,i)=>({...pose,kind:"creature",guid:41+i,wcid,x:pose.x+i+1}));
    if(mode==="thin")live.pop();
    if(mode==="duplicate")live[3].guid=42;
    if(mode==="other")live[0].guid=46;
    if(mode==="unknown")live[0].wcid=10000;
    if(mode==="far")live[2].x+=12;
    if(mode==="vendor"||mode==="door")live.push({...pose,kind:mode});
    if(mode==="quest")c.goal={...goal,quest:"search"};
    if(mode==="fatigue")m.fatigue={early:true,start:0};
    else m.prospects={open:{challenge:true,target:30,remaining:89}};
    for(const [at,life,energy] of [[0,146,89],[2000,136,84],[4000,126,81],[7000,113,76]]) {
      m.elapsed=mode==="stale" && at===7000?16000:at;
      hp.current=mode==="safe"?143:mode==="single" && at<7000?146:life;
      st.current=mode==="stamina"?120:energy;
      if (at===7000) {
        if(mode==="busy") host.snap.busy=true;
        if(mode==="heal") c.supplyAfter=c.now+1000;
        if(mode==="fresh") combat.kills++;
      }
      withdraw.observe(pose,hp,true,false,live);
      if(m.withdrawing) delete m.prospects?.open;
      if(mode==="lost" && at===7000) live.pop();
      release(pose,!m.prospects?.open,live,!!m.prospects?.open);
    }
    const walk=["walk","fatigue"].includes(mode);
    const hold=["busy","heal","finishing","fresh","lost","single"].includes(mode);
    assert.equal(!!m.withdrawing,walk||hold,mode);
    assert.deepEqual(calls,walk?["cancel","release"]:[],mode);
    if(walk) {
      assert.equal(events.find(e=>e.type==="retreat").crowd,true);
      assert.equal(events.find(e=>e.type==="field-release").early,true);
      assert.equal(withdraw.clearing(),true);
      m.elapsed+=2000;
      hp.current=148;
      assert.ok(withdraw.observe(pose,hp,true,false,[]));
      assert.ok(!withdraw.observe({...pose,x:pose.x+49},hp,true,false,[]));
    }
  }
});

test("a sudden loss on the way to a peer site needs a real group on the current lock",()=>{
  for (const mode of ["burst","single","duplicate","other","far","floor","unknown","arrival","slow","light","new"]) {
    const {c,m,bot,hp,events}=setup("Combat");
    c.stats.level=31;
    hp.max=154;
    bot.combat.locked=mode==="other"?44:41;
    m.prospects={open:{challenge:true,target:30,remaining:mode==="arrival"?110:375}};
    c.research.creatureLevels={1758:30,1627:30,1756:15};
    const live=[1758,1627,1756].map((wcid,i)=>({...pose,kind:"creature",guid:41+i,wcid,x:pose.x+i+1}));
    if(mode==="single")live.pop();
    if(mode==="duplicate")live[2].guid=42;
    if(mode==="far")live[1].x=pose.x+16;
    if(mode==="floor")live[1].z+=4;
    if(mode==="unknown")live[1].wcid=900;
    const w=fieldWithdrawal(c), observe=()=>w.observe(pose,hp,true,false,mode==="new"?undefined:live);
    hp.current=154;
    assert.equal(observe(),false);
    m.elapsed=mode==="slow"?11000:7000;
    hp.current=mode==="light"?109:61;
    assert.equal(observe(),mode==="burst",mode);
    if(mode==="burst"){
      assert.equal(events.at(-1).enRoute,true);
      assert.equal(w.clearing(),false);
      delete m.prospects.open;
      bot.combat.locked=0;
      hp.current=98;
      m.elapsed+=5000;
      assert.equal(observe(),true);
      assert.equal(w.clearing(),true);
    }
  }
});

test("a lone caster must outpace several heals on one continuing lock before a withdrawal",()=>{
  for(const mode of ["release","first-burst","few-uses","healthy","rested","near-kill","job","second",
      "unseen","lost","changed","other","weak","wrong-name","portal","loot","busy","hunter"]) {
    const {c,m,bot,hp,events,host,calls}=setup("Combat");
    c.stats.level=21;hp.max=119;c.stats.vitals[3]={current:78,max:171};
    const wisp={...pose,x:pose.x+3,kind:"creature",guid:41,wcid:1988,name:"Dark Wisp"};
    const level=mode==="weak" ? 10:20;
    c.facts=new Map([[1988,{level,name:wisp.name,behavior:mode==="other"?"Melee":"Caster"}]]);
    c.research.creatureLevels={1988:level};
    if(mode==="wrong-name")wisp.name="Unknown";
    if(mode==="job")m.assignment={};
    if(mode==="hunter")m.prospects={open:{challenge:true,target:20}};
    if(mode==="unseen")c.facts.clear();
    host.TryGetTargetHealthFraction=()=>mode==="near-kill"?.18:.58;
    host.CancelAttack=()=>calls.push("cancel");
    host.StopStick=()=>calls.push("release");
    const combat=bot.combat=new RynthCombatLoop(host,{log(){}});
    Object.assign(combat,{locked:41,state:"ATTACK",mode:2,_engage:{target:41},_stuckTo:41,underAttack:()=>true});
    const release=fieldRelease(c),withdraw=fieldWithdrawal(c);
    const live=[wisp];
    if(mode==="second")live.push({...wisp,guid:42});
    if(mode==="portal")live.push({...pose,kind:"portal"});
    for(const [at,life,st,uses] of [[0,68,78,204],[3700,45,79,203],[7300,70,76,202],
        [9000,117,66,201],[12900,85,66,201],[14800,85,59,200]]) {
      m.elapsed=mode==="first-burst"?at/2:at;
      hp.current=mode==="healthy" && at>=12900 ? 113:life;
      c.stats.vitals[3].current=mode==="rested"?109:st;
      c.kitUses=mode==="few-uses" ? Math.max(uses,202):uses;
      if(at===12900) {
        if(mode==="changed")combat.kills++;
        if(mode==="loot")bot.loot.pendingItem=887;
        if(mode==="busy")host.snap.busy=true;
        bot.kernel.action="Supplies";
      }
      if(at===14800)bot.kernel.action="Combat";
      withdraw.observe(pose,hp,true,false,live);
      if(mode==="lost" && at===14800)live.pop();
      release(pose,true,live);
      if(at<14800)assert.ok(combat.locked,mode);
    }
    assert.equal(!combat.locked,mode==="release",mode);
    if(mode==="release") {
      assert.deepEqual(calls,["cancel","release"]);
      assert.ok(events.find(e=>e.type==="field-release").caster);
      assert.ok(withdraw.clearing());
      m.elapsed+=1200;hp.current=106;
      assert.ok(withdraw.observe(pose,hp,true,false,live));
      assert.equal(withdraw.observe({...pose,x:pose.x+49},hp,true,false,[]),false);
    }
  }
});

test("a pair above the pilot's tier can trigger escape after a field comparison has closed",()=>{
  for(const mode of ["escape","single","unknown","peer","duplicate","far","floor","door","item",
      "single-hit","brief","slow","busy","changed","near-kill","job","dungeon","gone","supplies"]) {
    const {c,m,bot,hp,events,host,calls}=setup("Combat");
    c.stats.level=31;hp.max=155;c.stats.vitals[3]={current:180,max:215};
    c.research.creatureLevels={217:50,233:30};
    m.prospects={};
    if (mode==="job")m.assignment={};
    if (mode==="dungeon")m.dungeons={open:{}};
    host.TryGetTargetHealthFraction=()=>mode==="near-kill"?.19:.68;
    host.CancelAttack=()=>calls.push("cancel");
    host.StopStick=()=>calls.push("release");
    const combat=bot.combat=new RynthCombatLoop(host,{log(){}});
    Object.assign(combat,{locked:41,state:"ATTACK",mode:2,_engage:{target:41},_stuckTo:41});
    const release=fieldRelease(c),withdraw=fieldWithdrawal(c);
    const live=[41,42].map((guid,i)=>({...pose,x:pose.x+2+i*9,kind:"creature",guid,wcid:217}));
    if(mode==="single")live.pop();
    if(mode==="unknown")live[1].wcid=333;
    if(mode==="peer")live[1].wcid=233;
    if(mode==="duplicate")live[1].guid=41;
    if(mode==="far")live[1].x=pose.x+16;
    if(mode==="floor")live[1].z+=4;
    if(mode==="door")live.push({...pose,kind:"door",guid:43});
    for(const [at,life] of [[0,149],[4000,147],[8000,135],[11000,122],[14000,43]]) {
      m.elapsed=mode==="brief"?at/3:at;
      hp.current=mode==="single-hit" && at<14000 ? 149:
        mode==="slow" ? 80-at/400:life;
      if(at===14000) {
        if(mode==="item")m.pending={};
        if(mode==="busy")host.snap.busy=true;
        if(mode==="changed")combat.kills++;
        if(mode==="supplies")c.supplyAfter=c.now+1000;
      }
      withdraw.observe(pose,hp,true,false,live);
      if(mode==="gone" && at===14000)live.pop();
      release(pose,true,live);
    }
    assert.equal(!combat.locked,mode==="escape",mode);
    assert.deepEqual(calls,mode==="escape"?["cancel","release"]:[],mode);
    if(mode==="escape"){
      assert.equal(events.find(e=>e.type==="retreat").pair,true);
      assert.equal(events.find(e=>e.type==="field-release").pair,true);
      assert.equal(withdraw.clearing(),true);
      m.elapsed+=1000;
      hp.current=95;
      assert.ok(withdraw.observe(pose,hp,true,false,live));
      assert.equal(withdraw.observe({...pose,x:pose.x+49},hp,true,false,[]),false);
    }
  }
});

test("a kit and a changed melee target do not erase a severe loss to the same stronger pair",()=>{
  for (const mode of ["switch","same","gone","new","kill","finishing","busy","attack-ended",
      "pending","healing","no-charge","portal","late","one-hit","unknown"]) {
    const {c,m,bot,hp,events,host,calls,supplies}=setup("Combat");
    c.stats.level=34;hp.max=158;c.stats.vitals[3]={current:171,max:224};
    c.research.creatureLevels={217:50};c.kitUses=198;
    host.TryGetTargetHealthFraction=()=>mode==="finishing"?.15:.75;
    host.CancelAttack=()=>calls.push("cancel");
    host.StopStick=()=>calls.push("release");
    const combat=bot.combat=new RynthCombatLoop(host,{log(){}});
    Object.assign(combat,{locked:41,state:"ATTACK",mode:2,_engage:{target:41},_stuckTo:41,
      underAttack:()=>true});
    const release=fieldRelease(c),withdraw=fieldWithdrawal(c);
    const live=[41,42].map((guid,i)=>({...pose,x:pose.x+2+i*7,kind:"creature",guid,wcid:217}));
    function observe(at,life) {
      m.elapsed=at;hp.current=life;
      withdraw.observe(pose,hp,true,false,live);
      release(pose,true,live);
    }
    observe(0,152);
    bot.kernel.action="Supplies";
    observe(1300,mode==="one-hit"?152:95);
    observe(3900,53);
    assert.ok(m.withdrawalOrigin?.pair);
    assert.deepEqual(calls,[]);
    if (mode!=="same") {
      combat.locked=42;combat._engage={target:42};combat._stuckTo=42;
    }
    if (mode==="new") live[1].guid=combat.locked=43;
    if (mode==="gone") live[0].guid=44;
    if (mode==="unknown") live[0].wcid=900;
    if (mode==="portal") live.push({...pose,kind:"portal",guid:73});
    if (mode==="kill") combat.kills++;
    if (mode==="busy") host.snap.busy=true;
    if (mode==="attack-ended") combat.underAttack=()=>false;
    if (mode==="pending") m.pending={};
    if (mode!=="no-charge") c.kitUses--;
    supplies.status=()=>({inFlight:true});
    observe(5000,90);
    assert.deepEqual(calls,[]);
    bot.kernel.action="Combat";
    supplies.status=()=>({inFlight:mode==="healing"});
    observe(mode==="late"?9600:6500,144);
    const go=mode==="switch" || mode==="same";
    assert.deepEqual(calls,go?["cancel","release"]:[],mode);
    if (go) {
      assert.equal(withdraw.clearing(),true);
      const e=events.find(e=>e.type==="field-release");
      assert.equal(e.afterKit,true);
      assert.equal(e.damage,99);
      assert.equal(e.hits,2);
    }
  }
});

test("an observed crowd may release one burst withdrawal or pinned exhausted lock after healing",()=>{
  for (const peer of [true,false]) for (const mode of ["go","fresh","close","new","single","item","thin","early"]) {
    const {c,m,bot,hp,events,host,calls}=setup("Combat");
    c.stats.level=31;hp.max=154;
    const st=c.stats.vitals[3]={max:221,current:160};
    c.research.creatureLevels={1758:30,7128:50};
    host.TryGetTargetHealthFraction=()=>mode==="close"?.15:.65;
    host.CancelAttack=()=>calls.push("cancel");
    host.StopStick=()=>calls.push("release");
    const combat=bot.combat=new RynthCombatLoop(host,{log(){}});
    Object.assign(combat,{locked:41,state:"ATTACK",mode:2,_engage:{target:41},_stuckTo:41});
    const release=fieldRelease(c),withdraw=fieldWithdrawal(c),fatigue=fieldFatigue(c);
    const live=[41,42,43].map(guid=>({...pose,kind:"creature",guid,wcid:guid===41?1758:7128}));
    if (mode==="thin") live.pop();
    if (peer && mode!=="fresh") m.prospects={open:{challenge:true,target:30,arrived:0}};
    if (!peer) m.fatigue={start:mode==="fresh"?0:-20000,early:false};
    for (const [at,life,stamina] of [[0,128,30],[2000,121,24],[4000,150,23],[5000,143,22],
      [7000,peer?56:86,0],[9000,100,0]]) {
      m.elapsed=mode==="early"?at/2:at;
      st.current=peer?stamina+125:stamina;
      hp.current=mode==="single" && at<7000?150:life;
      if (at===7000) {
        if (mode==="new") combat.kills++;
        if (mode==="item") m.pending={};
      }
      withdraw.observe(pose,hp,true,false);
      if (m.withdrawing && m.prospects) delete m.prospects.open;
      release(pose,!m.prospects?.open,live,!!m.prospects?.open);
    }
    assert.equal(!combat.locked,mode==="go",mode);
    assert.deepEqual(calls,mode==="go"?["cancel","release"]:[],mode);
    if (mode==="go") {
      const e=events.find(e=>e.type==="field-release");
      assert.equal(e[peer?"peer":"exhausted"],true);
      assert.equal(peer?withdraw.clearing():fatigue.clearing(),true);
    }
  }
});

test("a long crowded peer fight can yield with running stamina after a rapid drain warning",()=>{
  for (const mode of ["clear","pair","duplicate","calm","healing","finishing","journey","changed","short"]) {
    const {c,m,bot,host,hp,events,calls}=setup("Combat");
    c.stats.level=17;
    hp.max=97;
    const st=c.stats.vitals[3]={max:143,current:79};
    c.research.creatureLevels={211:15,2612:8};
    host.TryGetTargetHealthFraction=()=>mode==="finishing"?.12:.55;
    host.CancelAttack=()=>calls.push("cancel");
    host.StopStick=()=>calls.push("release");
    const combat=bot.combat=new RynthCombatLoop(host,{log(){}});
    Object.assign(combat,{locked:41,state:"ATTACK",mode:2,_engage:{target:41},_stuckTo:41});
    const release=fieldRelease(c),fatigue=fieldFatigue(c);
    const live=[41,42,43].map(guid=>({...pose,kind:"creature",guid,wcid:guid===41?211:2612}));
    if (mode==="pair") live.pop();
    if (mode==="duplicate") live[2].guid=42;
    for (const [sec,life,energy] of [[0,97,79],[1,90,77],[5,90,76],[8,86,65],[12,78,59],
      [14,78,57],[15,95,50],[17,76,47],[20,68,43],[23,65,38],[26,61,33]]) {
      m.elapsed=sec*(mode==="short"?600:1000);
      st.current=energy;
      hp.current=life;
      if (mode==="changed" && sec===23) combat.kills++;
      fatigue.observe(pose,live);
      if (mode==="calm" && m.fatigue) delete m.fatigue.stressed;
      if (mode==="healing" && sec>=20) bot.kernel.action="Supplies";
      release(pose,mode!=="journey",live,mode==="journey");
    }
    assert.deepEqual(calls,mode==="clear"?["cancel","release"]:[],mode);
    if (mode==="clear") {
      const row=events.find(e=>e.type==="field-release");
      assert.ok(row.draining && row.crowd && !row.exhausted);
      assert.equal(row.stamina,33);
      assert.equal(fatigue.clearing(),true);
    }
  }
});

test("a flight from a crowded peer fight remembers damage across the journey handoff",()=>{
  for (const change of ["clear","active","few","duplicate","safe","finishing","recent","different","low-drain",
    "new","supply","pending","no-warning","shop","other-floor","unknown","not-watching"]) {
    const {c,m,bot,host,hp,events,calls,supplies}=setup("Combat");
    c.stats.level=15;hp.max=85;
    c.stats.vitals[3].max=127;
    host.TryGetTargetHealthFraction=()=>change==="finishing"?.18:.55;
    host.CancelAttack=()=>calls.push("cancel");
    host.StopStick=()=>calls.push("release");
    const combat=bot.combat=new RynthCombatLoop(host,{log(){}});
    Object.assign(combat,{locked:41,state:"ATTACK",mode:2,_engage:{target:41},_stuckTo:41});
    const release=fieldRelease(c);
    c.research.creatureLevels={1614:change==="unknown"?0:15,942:8,192:8};
    const foe={...pose,x:51,kind:"creature",guid:41,wcid:1614};
    const live=[foe,{...foe,guid:42,wcid:942}];
    if (change!=="few") live.push({...foe,guid:change==="duplicate"?42:43,wcid:192,
      z:pose.z+(change==="other-floor"?4:0)});
    if (change==="shop") live.push({...pose,guid:44,kind:"vendor"});
    for (const [at,life,stamina] of [[0,54,71],[3000,48,69],[4000,67,61],[8000,64,54],
      [11000,59,49],[13000,24,44],[13200,24,44]]) {
      m.elapsed=change==="recent"?at*.7:at;
      hp.current=change==="safe" && life===24 ? 33:life;
      c.stats.vitals[3].current=change==="low-drain" && at===0 ? 68:stamina;
      if (at===13000) {
        m.fatigue={start:at,before:44,early:change!=="no-warning"};
        if (change==="different") combat.locked=42;
        if (change==="new") combat.kills++;
        if (change==="supply") supplies.status=()=>({inFlight:true});
        if (change==="pending") m.pending={kind:"raise"};
      }
      const active=at<13200 || change==="active";
      release(pose,!active,live,active && change!=="not-watching");
      if (active) assert.equal(events.length,0,change);
    }
    const released=change==="clear";
    assert.equal(!combat.locked,released,change);
    assert.deepEqual(calls,released?["cancel","release"]:[],change);
    if (released) {
      assert.equal(events[0].crowd,true);
      assert.equal(events[0].damage,49);
      assert.equal(events[0].hits,4);
      assert.equal(combat.unreachable.size,0);
    }
  }
});

test("a draining low-tier melee chase can yield once to a field retreat before exhaustion",()=>{
  for (const change of ["clear","almost","dead","predicted","cast","supply","loot","portal","alone",
      "single","slow","gap","swap","kill","fresh","peer","indoor","high","pending","busy","other","travel","repeat"]) {
    const {c,m,bot,host,hp,events,calls,supplies}=setup("Combat");
    host.TryGetTargetHealthFraction=()=>change==="almost"?.17:change==="dead"?0:.55;
    host.CancelAttack=()=>calls.push("cancel");
    host.StopStick=()=>calls.push("release");
    host.IsPortalSpaceActive=()=>change==="portal";
    const combat=bot.combat=new RynthCombatLoop(host,{log(){}});
    Object.assign(combat,{locked:41,state:"ATTACK",mode:change==="cast"?8:2,predictedKill:change==="predicted",
      _engage:{target:41},_stuckTo:41});
    const release=fieldRelease(c), st=c.stats.vitals[3];
    c.research.creatureLevels={6:change==="peer"?13:8,221:15};
    const foe={...pose,x:51,kind:"creature",guid:41,wcid:6};
    const live=change==="alone"?[foe]:[foe,{...foe,guid:42,wcid:221}];
    for (const [at,current,energy] of [[0,72,102],[4000,38,96],[8000,70,86],[12000,49,65],
        [16000,62,53],[20000,38,35]]) {
      m.elapsed=at+(change==="gap"&&at>=16000?10000:0);
      hp.current=change==="single"&&at<20000?73:current;
      st.current=change==="slow"?energy*.4:energy;
      if (at===20000) {
        m.fatigue={start:at,before:energy,early:change!=="fresh",released:change==="repeat"};
        if (change==="supply") supplies.status=()=>({inFlight:true});
        if (change==="loot") bot.loot.pendingItem=1;
        if (change==="pending") m.pending={kind:"raise"};
        if (change==="high") hp.current=72;
        if (change==="busy") host.snap.busy=true;
        if (change==="other") bot.kernel.action="Supplies";
        if (change==="kill") combat.kills++;
        if (change==="swap") combat.locked=42;
      }
      const walking={...pose,x:pose.x+at/2500};
      if (change==="indoor") walking.objCellId=0xabcd0100;
      release(walking,change!=="travel",live);
    }
    const ok=change==="clear";
    assert.equal(events.length,ok?1:0,change);
    assert.equal(!combat.locked,ok,change);
    assert.deepEqual(calls,ok?["cancel","release"]:[],change);
    assert.equal(combat.unreachable.size,0);
    if (ok) {
      assert.equal(events[0].state,"Combat");
      assert.equal(events[0].hits,3);
      assert.equal(events[0].damage,79);
      assert.ok(m.fatigue.released);
    }
  }
});

test("a blocked scout releases a stationary breadcrumb retreat while preserving both recall clocks",()=>{
  const {c,m,unwedge,hp,events,calls}=setup("Unwedge");
  drive(c);
  c.goal={...goal};
  c.leave("Unwedge");
  assert.equal(m.places[goal.key].outcome,"blocked");
  for (const [at,value] of [[0,73],[4000,72],[8000,73],[11000,71],[12500,71],[14000,69]]) {
    m.elapsed=at;
    hp.current=value;
    c.observe();
    assert.equal(unwedge.state,at<12000 ? "RETREAT" : "MONITOR");
  }
  assert.deepEqual(calls,["stop"]);
  assert.equal(unwedge.status.cooldownUntil,12500+30000);
  assert.equal(m.recallAfter,900000);
  assert.equal(m.rescueAfter,900000);
  assert.deepEqual(events.filter(e=>e.type==="field-release"),
    [{type:"field-release",state:"RETREAT",elapsedMs:12500,damage:3,hp:71}]);
  c.detach();
});

test("two close swings and measured stamina loss release a stationary scout even without HP loss",()=>{
  const foe={...pose,x:50,kind:"creature",guid:74,wcid:1759,name:"Mosswart Feeder"};
  for (const mode of ["free","journey","trial","near","foreign","tough","low","arrived","withdraw",
    "unknown","single","off","new","duplicate","moved","distant","rest","kits","blocked","busy","door",
    "slope","fresh","no-loss","one-point","no-scan","injured","danger"]) {
    const {c,m,bot,events,calls,host,hp,unwedge}=setup("Unwedge");
    const release=fieldRelease(c), st=c.stats.vitals[3];
    c.kitUses=mode==="kits"?2:12;
    c.research.creatureLevels={1759:8};
    c.stats.level=32;
    if (mode==="unknown") delete c.research.creatureLevels[1759];
    if (mode!=="blocked") blockedScout(m,pose,goal,"blocked");
    if (mode==="withdraw") m.withdrawing=true;
    if (mode==="rest") m.fatigue={};
    if (mode==="danger") m.danger={until:15000};
    if (mode==="injured") hp.current=33;
    if (mode==="busy") host.snap.busy=true;
    if (mode==="slope") host.s.terrainHeightAt=()=>pose.z-1;
    if (mode==="no-scan") host.nearbyRangeM=12;
    const combat=new RynthCombatLoop(host,{log(){}});
    const origin=100000;
    bot.combat.underAttack=()=>mode!=="off" && combat.underAttack(origin+m.elapsed);
    bot.combat.recentAttacker=name=>combat.recentAttacker(name,origin+m.elapsed);
    if (mode!=="free") m.prospects={open:{challenge:true,remaining:mode==="near"?95:1500,
      target:mode==="low"?18:mode==="tough"?34:30,trial:mode==="trial",arrived:mode==="arrived"?0:undefined}};
    for (let i=0;i<=4;i++) {
      m.elapsed=3000*i;
      st.current=mode==="fresh"?12:89-(mode==="no-loss"?0:mode==="one-point"?+!!i:i);
      if (!i || i===4 && mode!=="single") combat._noteAttacker(mode==="foreign"?"Ophidian":foe.name,origin+m.elapsed);
      const live=[{...foe}];
      if (mode==="new" && i===4) live[0].guid++;
      if (mode==="duplicate") live.push({...foe,guid:83});
      if (mode==="distant") live[0].x+=4;
      if (mode==="door") live.push({...pose,kind:"door"});
      release(mode==="moved" && i>1?{...pose,y:57}:pose,mode==="free",live,mode!=="free");
      if(i<4) assert.equal(unwedge.state,"RETREAT",mode);
    }
    const stopped=mode==="free" || mode==="journey";
    assert.equal(unwedge.state,stopped?"MONITOR":"RETREAT",mode);
    assert.deepEqual(calls,stopped?["stop"]:[],mode);
    assert.deepEqual(events,stopped?[{type:"field-release",state:"RETREAT",damage:0,hp:73,
      elapsedMs:12000,wcid:1759,contactMs:12000,staminaLoss:4}]:[],mode);
  }
});

test("a stationary supply walk can defend against one verified peer just beyond the scout scan",()=>{
  const {c,m,bot,host,unwedge}=setup("Unwedge");
  c.stats.level=28;
  const st=c.stats.vitals[3];
  st.current=65;st.max=201;
  c.research.creatureLevels={235:30,7978:50};
  const foe={...pose,kind:"creature",guid:12,wcid:235,name:"Goldenback Tusker",x:pose.x+6.4,z:pose.z+1};
  bot.combat.underAttack=()=>true;
  bot.combat.recentAttacker=name=>name===foe.name;
  host.TryGetBurden=()=>88;
  c.kitUses=220;
  m.armor={bare:0};
  const ask=(live=[foe])=>blockedPeer(c,pose,live);
  assert.equal(ask(),undefined);
  blockedScout(m,pose,goal,"blocked");
  assert.equal(ask(),foe);
  m.fatigue={start:0,before:65,supplier:"shop:20213:test"};
  assert.equal(ask(),foe);
  for(const change of [{wcid:7978},{wcid:9},{name:"Other"},{x:pose.x+9},{z:pose.z+2.5}])
    assert.equal(ask([{...foe,...change}]),undefined);
  assert.equal(ask([foe,{...foe,guid:55}]),undefined);
  assert.equal(ask([foe,{...pose,kind:"portal"}]),undefined);
  for(const [obj,k,v] of [[m,"assignment",{}],[m,"prospects",{open:{}}],[m,"armor",{bare:2}],
      [st,"current",15],[c,"urgentHeal",true],[c,"kitUses",5],[host,"TryGetBurden",()=>101],
      [bot.combat,"underAttack",()=>false],[m,"fatigue",{early:true}],[m,"elapsed",50000]]) {
    const old=obj[k];obj[k]=v;assert.equal(ask(),undefined,k);obj[k]=old;
  }
  const release=fieldRelease(c);
  let defence;
  for (let i=0;i<=4;i++) {
    m.elapsed=i*3000;st.current=65-i;
    defence=release(pose,true,[foe]);
  }
  assert.equal(defence?.guid,foe.guid);
  assert.equal(unwedge.state,"MONITOR");
});

test("a lone wasp draining a stuck recovery walk permits a short defensive scan before exhaustion",()=>{
  for (const mode of ["ok","unknown","second","unseen","merchant","tough","out-of-range","out-of-reach",
    "no-loss","exhausted","travel","planned","no-guide","no-kits","wrong-name","no-contact","gap"]) {
    const {c,m,bot,events,unwedge}=setup("Unwedge");
    const release=fieldRelease(c), st=c.stats.vitals[3];
    c.kitUses=mode==="no-kits"?0:98;
    c.stats.level=32;
    st.max=227;
    c.research.creatureLevels={12:mode==="tough"?27:8};
    if (mode==="unknown") delete c.research.creatureLevels[12];
    if (mode!=="no-guide") blockedScout(m,pose,goal,"blocked");
    m.fatigue={start:0,before:52,early:true,surface:mode==="planned"};
    if (mode==="travel") m.prospects={open:{challenge:true}};
    bot.combat.underAttack=()=>mode!=="no-contact";
    bot.combat.recentAttacker=name=>mode!=="wrong-name" && name==="Red Phyntos Wasp";
    const foe={...pose,kind:"creature",guid:74,wcid:12,name:"Red Phyntos Wasp",
      x:pose.x+(mode==="out-of-range"?7:5),z:pose.z+(mode==="out-of-reach"?2.5:0)};
    const live=[foe];
    if (mode==="second") live.push({...foe,guid:83});
    if (mode==="merchant") live.push({...pose,kind:"vendor"});
    if (mode==="unseen") bot.host.nearbyRangeM=8;
    let defence;
    for(let i=0;i<=4;i++) {
      m.elapsed=3000*i;
      st.current=mode==="exhausted"?18-i:mode==="no-loss"?39:39-i;
      defence=release(pose,true,i===3 && mode==="gap"?[]:live);
    }
    assert.equal(unwedge.state,mode==="ok"?"MONITOR":"RETREAT",mode);
    assert.equal(events.length,mode==="ok"?1:0,mode);
    if (mode!=="ok") assert.equal(defence,undefined,mode);
    else {
      assert.deepEqual(defence,{guid:74,until:16000});
      assert.equal(fatigueAttacker(c,pose,live),foe);
      assert.equal(fatigueAttacker(c,pose,[foe,{...foe,guid:99}]),undefined);
      assert.equal(fatigueAttacker(c,{...pose,y:pose.y+2},live),undefined);
      assert.equal(events[0].staminaLoss,4);
    }
  }
});

test("releasing an outdoor hold requires continuous evidence and a free owner",()=>{
  for (const action of ["Loot","Unwedge"]) for (const change of [
    "no-loss","single-hit","motion","portal","door","tower","unknown-floor","indoor","short-scan",
    "journey","transfer","assignment","locked","cast","supply","pickup","other-owner","gap","unresolved",
    ...(action==="Loot" ? ["no-fatigue","dungeon","reserve","confirmation","corpse-change"] :
      ["no-failure","expired","upstairs","recall"])
  ]) {
    const {c,m,bot,loot,unwedge,host,hp,events,calls,supplies}=setup(action);
    const release=fieldRelease(c);
    if (change!=="no-failure")
      blockedScout(m,{...pose,z:change==="upstairs"?pose.z+4:pose.z},goal,"blocked");
    if (change==="expired") m.elapsed=46000;
    if (change==="dungeon") m.fatigue.dungeon=1;
    if (change==="no-fatigue") delete m.fatigue;
    if (change==="tower") host.s.terrainHeightAt=()=>pose.z-3;
    if (change==="unknown-floor") delete host.s;
    if (change==="short-scan") host.nearbyRangeM=8;
    if (change==="supply") supplies.status=()=>({inFlight:true});
    if (change==="reserve") loot.reservePickup={};
    const live=["portal","door"].includes(change)?[{...pose,kind:change}]:[];
    release(pose,true,live);
    for (let i=1;i<=4;i++) {
      m.elapsed+=(change==="gap" ? 7000 : 3000);
      hp.current=change==="no-loss" ? 73 : change==="single-hit" ? 58 : 73-i*3;
      if (change==="transfer") m.pending={kind:"recall"};
      if (change==="assignment") m.assignment={};
      if (change==="locked") bot.combat.locked=19;
      if (change==="cast") host.snap.castBusy=true;
      if (change==="pickup") loot.pendingItem=25;
      if (change==="other-owner") bot.kernel.action="Supplies";
      if (change==="recall") unwedge.state="RECALL";
      if (change==="confirmation") loot.state="CONFIRM";
      if (change==="corpse-change") loot.corpse++;
      const p={...pose};
      if (change==="motion") p.x+=i;
      if (change==="indoor") p.objCellId=0xabcd0110;
      if (change==="unresolved") p.cellResolved=false;
      release(p,change!=="journey",live);
    }
    assert.deepEqual([events,calls],[[],[]],action+" "+change);
  }
});

test("a released corpse cannot cause repeated interruptions while the action cools down",()=>{
  const {c,m,loot,hp,events}=setup("Loot");
  const release=fieldRelease(c);
  for (const time of [0,6000,36000]) {
    loot.state="OPEN";
    loot.corpse=82;
    for (const value of [73,71,56]) {
      hp.current=value;
      m.elapsed=time+(value===73 ? 0 : value===71 ? 2000 : 5000);
      release(pose,true,[]);
    }
    assert.equal(loot.state,time===6000 ? "OPEN" : "SCAN");
  }
  assert.equal(events.length,2);
});

test("nearby scout failures do not block a different outdoor floor",()=>{
  const {m}=setup("Unwedge"), other={...goal,x:1}, choices=[goal,other];
  blockedScout(m,pose,goal,"blocked");
  assert.equal(turnScout(choices,m,pose)[0],other);
  assert.equal(turnScout(choices,m,{...pose,z:pose.z+4}),choices);
});

test("replay the last Sanamar kit through a stalled corpse approach and breadcrumb handoff",()=>{
  for (const change of ["approach","handoff","reserve","transfer","casting","healing","door","moved",
    "attacking","charging","no-scan","goal","supplies","cooling","high-stamina","missing-terrain"]) {
    const {c,m,bot,loot,hp,unwedge,host,calls,events,supplies}=setup("Progression");
    const start=1000000,check=trappedTraveller(c);
    m.returnPoint={...pose,x:pose.x-110};
    m.metrics.lastXpMs=start-1000;
    c.stats.level=27;
    c.stats.vitals[3].max=206;
    hp.max=143;
    Object.assign(loot,{state:"APPROACH",corpse:82});
    let rescue;
    for (const [sec,value,stamina] of [[0,143,63],[4,141,63],[10,132,61],[12,132,62],
      [18,132,61],[20,130,60],[26,128,59]]) {
      m.elapsed=start+sec*1000;
      hp.current=value;
      c.stats.vitals[3].current=change==="high-stamina"?90:stamina;
      bot.kernel.action=sec<20 || change==="approach" ? "Loot" : "Unwedge";
      if (change==="reserve") loot.reservePickup={};
      if (change==="transfer") loot.pendingItem=82;
      if (change==="casting") host.snap.castBusy=true;
      if (change==="healing") supplies.status=()=>({inFlight:true});
      if (change==="attacking") bot.combat.locked=10;
      if (change==="charging") m.metrics.lastXpMs=m.elapsed;
      if (change==="goal") c.goal={kind:"shop"};
      if (change==="cooling") m.rescueAfter=start+50000;
      if (change==="missing-terrain") delete host.s;
      if (change==="no-scan") host.nearbyRangeM=8;
      const here=change==="moved"?{...pose,x:pose.x+sec}:pose;
      const live=change==="door"?[{kind:"door",...pose}]:[];
      rescue=check(here,true,change!=="supplies",live);
      if (sec<26) assert.equal(rescue,undefined,change);
    }
    if (change==="approach" || change==="handoff") {
      assert.equal(rescue.released,true);
      assert.equal(rescue.damage,15);
      assert.equal(loot.state,"SCAN");
      assert.equal(events.at(-1).state,change==="approach"?"APPROACH":"RETREAT");
      if (change==="handoff") assert.equal(unwedge.state,"MONITOR");
      assert.deepEqual(calls,["stop"]);
      m.elapsed+=2200;
      assert.equal(check(pose,true,true,[]).released,true);
      m.elapsed+=3500;
      assert.equal(check(pose,true,true,[]),undefined);
      assert.equal(events.length,1);
    } else {
      assert.equal(rescue,undefined,change);
      assert.deepEqual([calls,events],[[],[]],change);
    }
  }
});

function yaraq() {
  const r=setup("Progression"),{m,c,hp,bot,host}=r;
  const room={...pose,objCellId:0x7f660100};
  const foe={...room,x:51,guid:2147513321,kind:"creature",wcid:33804,name:"Small Fledgling Mukkir"};
  const contract={subject:"Small Fledgling Mukkir Kill Task",contact:33805,count:15,target:foe.name};
  const st=c.stats.vitals[3];
  Object.assign(m,{level:27,rescueAfter:0,returnPoint:{...pose,at:0},assignment:{...contract,progress:2}});
  Object.assign(c.research,{indoorGroups:{[0x7f66]:[{wcid:foe.wcid,name:foe.name,level:30,n:25}]},
    contracts:[{subject:contract.subject,value:{...contract,quarry:[foe.wcid],minimum:20}}]});
  c.stats.level=27;
  Object.assign(hp,{current:120,max:143});
  Object.assign(st,{current:161,max:206});
  c.kitUses=12;
  c.pack=()=>({kitUses:c.kitUses});
  bot.combat.locked=0;
  host.snap={pose:room,combatMode:1};
  return {...r,room,foe,st,check:interiorReserve(c)};
}

test("mixed buildings keep separate ACC pairs per room and never count a generated or duplicate placement",()=>{
  const db=new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE entity(wcid INTEGER, name TEXT, kind TEXT, level INTEGER);
      CREATE TABLE dungeon(lb INTEGER,name TEXT);
      CREATE TABLE conflict(wcid INTEGER);
      CREATE TABLE placement(lb INTEGER, cell INTEGER, wcid INTEGER, x REAL, y REAL, z REAL, via TEXT);
      INSERT INTO entity VALUES(1632,'Drudge Slave','creature',15),(6,'Banderling Scout','creature',8),
        (123,'Other','creature',18),(130,'Vendor','vendor',25);
      INSERT INTO conflict VALUES(123);
      INSERT INTO dungeon VALUES(2,'Vault');`);
    const add=db.prepare("INSERT INTO placement VALUES(?,?,?,?,1,76,?)");
    for (const id of [1632,6,123,130]) {
      for (const cell of [0x10001,0x10102,0x20102])
        for (const x of [1,2]) add.run(cell>>>16,cell,id,x,"placed");
      for (const via of ["placed","placed","generated"]) add.run(1,0x10104,id,1,via);
    }
    assert.deepEqual(indoorPairs(db),{[0x10102]:[{wcid:1632,name:"Drudge Slave",level:15,n:2}]});
  } finally { db.close(); }
});

test("a low-stamina exit with a locked pair protects the next unlock only while recall is available",()=>{
  for (const mode of ["pair","floor","other","unknown","duplicate","far","lock","task","rested","no-exit","level","cooldown"]) {
    const {m,c,bot,room,foe,st,events,check}=yaraq();
    delete m.assignment;
    delete c.research.indoorGroups;
    c.stats.level=22;
    c.goal={kind:mode==="no-exit"?"shop":"leave"};
    c.research.indoorPairs={[room.objCellId]:[{wcid:foe.wcid,name:foe.name,level:mode==="level"?10:15,n:2}]};
    const second={...foe,guid:foe.guid+1,x:foe.x+2};
    st.current=mode==="rested"?120:49;
    bot.combat.locked=mode==="lock"?0:foe.guid;
    if (mode==="floor") second.z+=3;
    if (mode==="other") second.objCellId++;
    if (mode==="unknown") second.name+="s";
    if (mode==="duplicate") second.guid=foe.guid;
    if (mode==="far") second.x+=25;
    if (mode==="task") m.assignment={subject:"Delivery"};
    if (mode==="cooldown") m.cooldown.recall=5000;
    assert.equal(check(room,[foe,second]),undefined);
    assert.equal(check.ready,mode==="pair",mode);
    assert.equal(events.some(e=>e.type==="interior-contact"),mode==="pair" || mode==="cooldown",mode);
    m.elapsed=300;
    bot.combat.locked=0;
    assert.equal(check(room,[])?.reason,mode==="pair"?"stamina":undefined,mode);
    check({...room,objCellId:room.objCellId+1},[]);
    assert.equal(check.ready,false);
  }
});

test("the Yaraq walk-in arms at 85 HP, survives an intervening heal and yields only after unlock",()=>{
  const {m,c,bot,room,foe,events,hp,st,check}=yaraq();
  for (const [sec,life,endurance,uses,locked] of [
    [32,120,161,12,0],[38,116,156,12,foe.guid],[44,124,125,11,foe.guid],
    [49,85,108,11,2147513430],[51,134,93,10,2147513430],[57,129,80,10,2147513430],
    [59,125,77,10,0]]) {
    m.elapsed=(sec-32)*1000;
    hp.current=life; st.current=endurance; c.kitUses=uses;
    bot.combat.locked=locked;
    const order=check(room,sec<59 ? [foe]:[]);
    assert.equal(events.filter(e=>e.type==="interior-contact").length,1);
    assert.equal(events.filter(e=>e.type==="interior-reserve").length,Number(sec>=49));
    if (sec<59) assert.equal(order,undefined);
    else assert.deepEqual(order,{interior:0x7f66,reason:"withdrawal",hp:125,stamina:77,kitUses:10});
  }
  const reserve=events.find(e=>e.type==="interior-reserve");
  assert.equal(reserve.combat,true);
  assert.equal(reserve.elapsedMs,17000);
  assert.equal(events.at(-1).type,"interior-release");
  assert.equal(events.at(-1).state,"RETREAT");
  assert.equal(check(pose,[]),undefined);
  assert.equal(check(room,[]),undefined);
});

test("an indoor reserve requires a matching guide, live resident and personal hunt or lock",()=>{
  for (const change of [
    ({c})=>delete c.research.indoorGroups,
    ({room})=>room.objCellId=0x7f660005,
    ({foe})=>foe.objCellId=0x7f660005,
    ({foe})=>foe.objCellId=0x7f670100,
    ({foe})=>foe.z+=5, ({foe})=>foe.x+=26, ({foe})=>foe.wcid++,
    ({foe})=>foe.name+="s", ({m})=>delete m.assignment, ({m})=>m.assignment.contact++,
    ({m})=>m.assignment.progress=15, ({m})=>m.recoveringSince=0,
    ({m})=>m.dungeons={open:{phase:"inside"}}, ({c})=>c.stats.level=40]) {
    const r=yaraq();
    change(r);
    r.st.current=67;
    assert.equal(r.check(r.room,[r.foe]),undefined);
    assert.deepEqual(r.events,[]);
  }
});

test("an interior reserve respects a pending action, the rescue timer and a verified outdoor return",()=>{
  for (const change of [
    ({loot})=>loot.pendingItem=82, ({loot})=>loot.reservePickup={sent:true},
    ({m})=>m.pending={kind:"give"}, ({m})=>m.rescueAfter=3000, ({m})=>m.cooldown.recall=3000,
    ({m})=>delete m.returnPoint, ({m,room})=>m.returnPoint=room,
    ({host})=>delete host.RecallToLifestone]) {
    const r=yaraq();
    r.st.current=67;
    change(r);
    assert.equal(r.check(r.room,[r.foe]),undefined);
    assert.equal(r.events.at(-1).reason,"stamina");
  }
  const {c,m,room,foe,check}=yaraq();
  delete m.assignment;
  c.goal={kind:"hunt",wcid:foe.wcid};
  c.kitUses=undefined;
  assert.equal(check(room,[foe]),undefined);
  c.kitUses=3;
  assert.equal(check(room,[foe]).reason,"supplies");
  m.elapsed=61000;
  assert.equal(check(room,[foe]),undefined);
});
