import assert from "node:assert/strict";
import test from "node:test";
import { ClientEventKind as K } from "../scene3d/client_event_kinds.js";
import { combatSignal, observedStance } from "../rynth/cybernetic/player_signals.js";

const action=data=>({kind:K.COMBAT_EVENT,text:JSON.stringify(data)});
const line=(text,u32b=5)=>({kind:K.CHAT_RECEIVED,u32b,text});
test("combat signals distinguish structured physical, attributed magic and projectile outcomes",()=>{
  assert.deepEqual(combatSignal(action({type:"damageDealt",defenderName:"A",damage:19}),4),
    {dir:"out",mode:"missile",outcome:"hit",label:"a",damage:19,critical:false});
  assert.equal(combatSignal(action({type:"evadedAttacker",attackerName:"B"}),2).mode,"physical");
  assert.equal(observedStance({entityMap:{getStance:()=>0x8000003f}},45),"missile");
  assert.equal(combatSignal(line("You evaded B!"),2),undefined);
  assert.equal(combatSignal(line("Critical hit! You blast A for 22 points with XYZ.",7)).damage,22);
  assert.equal(combatSignal(line("A blasts you for 3 points with XYZ.")).dir,"in");
  assert.equal(combatSignal(line("A resists your spell!")).outcome,"resist");
  assert.equal(combatSignal(line("You resist A's spell!")).label,"a");
  assert.equal(combatSignal(line("A misses you.")).label,"a");
  assert.equal(combatSignal(line("Your projectile hit the environment."),8).mode,"magic");
  assert.equal(combatSignal(line("Your missile hits the wall."),2).outcome,"terrain");
  assert.equal(combatSignal({kind:K.USE_FAILED,u32:0x402}).outcome,"fizzle");
  for (const e of [line("A resists your spell!",2),line("Your spell has fizzled!"),action({type:"attackDone"}),
    {kind:K.COMBAT_EVENT,text:"{"},action({type:"damageTaken",damage:-1})]) assert.equal(combatSignal(e),undefined);
});

import { encounters, metrics, PROFILE_LIMIT } from "../rynth/cybernetic/player_encounters.js";

function arena(memory={}) {
  const combat={locked:3,mode:2};
  const host={GetCurrentCombatMode:()=>combat.mode,entityMap:{getStance:()=>0x3f}};
  const c={bot:{host,combat},now:0,memory,stats:{level:10,vitals:{1:{current:40,max:80}}}};
  const study=encounters(c), db=memory.encounters;
  const enter=(wcid=781)=>{
    const actor={guid:3,wcid,level:10,at:c.now};
    study.begin(); study.see(actor,"actor"); study.track(actor);
    return actor;
  };
  const pay=(actor,gain=300,ms=2000)=>{
    c.now+=ms;
    study.kill(actor.guid,1);
    study.award({wcid:actor.wcid,gain});
  };
  return {c,combat,db,host,study,enter,pay};
}

test("health costs use pre-hit health in both packet orders and attribute only unique actors",()=>{
  for (const reversed of [false,true]) {
    const {db,study,enter,pay}=arena(), actor=enter();
    const events=[action({type:"damageTaken",attackerName:"Actor",damage:20,criticalHit:true}),
      {kind:K.VITAL_HEALTH,u32:20,u32b:80,f32:40}];
    for (const e of reversed?events.reverse():events) study.event(e);
    study.event({kind:K.VITAL_STAMINA,u32:31,u32b:50,f32:41});
    study.event({kind:K.VITAL_MANA,u32:7,u32b:10,f32:null});
    study.event(action({type:"evadedAttacker",attackerName:"Actor"}));
    study.event(action({type:"evadedTarget",defenderName:"Actor"}));
    study.event(line("You resist Actor's spell!"));
    study.event(line("Actor blasts you for 5 points with ABC."));
    study.event(line("You blast Actor for 22 points with XYZ."));
    study.see({...actor,guid:4},"actor");
    study.event(action({type:"damageTaken",attackerName:"Actor",damage:10}));
    study.event(action({type:"damageDealt",defenderName:"Actor",damage:50}));
    pay(actor);
    const report=metrics(db.profiles["781/2"]);
    assert.equal(report.received,2);
    assert.equal(report.missile,2);
    assert.equal(report.magic,2);
    assert.equal(report.taken,25);
    assert.equal(report.stamina,200);
    assert.equal(report.mana,0);
    assert.equal(report.danger,1);
    assert.equal(report.damage,22);
    assert.equal(report.contact,.5);
    assert.equal(report.avoidance,.5);
    assert.equal(db.streams["in.missile"].pressure,500);
    assert.equal(db.streams["in.missile"].ofMax,250);
    assert.equal(db.streams["in.physical"].hit,1);
    assert.deepEqual(Object.keys(db.exposure).sort(),["magic","missile"]);
    assert.equal(db.exposure.missile.attempts,2);
    assert.equal(db.exposure.missile.loss,250);
    assert.equal(db.exposure.magic.attempts,2);
    assert.equal(db.exposure.magic.loss,63);
    assert.equal(db.streams["out.melee"].damage,50);
    assert.equal(db.unmatched,2);
    assert.equal(db.pools[1].spent,20);
    assert.equal(JSON.stringify(db).includes("actor"),false);
  }
});

test("matchup ranking learns return, risk and mode from paid bouts and leaves uncertainty neutral",()=>{
  const {c,db,combat,study,enter,pay}=arena();
  const costly=enter(832);
  pay(costly,1200,4000);
  assert.equal(study.score(costly),0);
  let easy;
  for (let i=0;i<8;i++) {
    easy=enter(456);
    study.event(action({type:"evadedAttacker",attackerName:"Actor"}));
    study.event(action({type:"damageDealt",defenderName:"Actor",damage:20}));
    pay(easy,500,1000);
    enter(832);
    study.event(line("Actor blasts you for 25 points with Z."));
    study.event(action({type:"evadedTarget",defenderName:"Actor"}));
    if (i%4===0) study.finish("retreats"); else pay(costly,1200,8000);
  }
  assert.ok(study.score(easy)>0);
  assert.ok(study.score(costly)<0);
  assert.equal(metrics(db.profiles["456/2"]).xpPerSecond,500);
  assert.equal(metrics(db.profiles["832/2"]).retreats,2);
  assert.equal(metrics(db.profiles["832/2"]).meanPressure,.625);
  assert.equal(study.score({...easy,level:85}),0);
  combat.mode=8;
  assert.equal(study.score(easy),0);
  const cast=enter(456);
  study.event({kind:K.USE_FAILED,u32:0x402});
  study.event(line("Your spell hits the environment."));
  pay(cast);
  const r=metrics(db.profiles["456/8"]);
  assert.equal(r.fizzles,1);
  assert.equal(r.terrain,1);
  assert.equal(r.contact,null);
  assert.equal(r.avoidance,null);
  combat.mode=2;
  c.stats.level+=3;
  assert.equal(study.score(easy),0);
  c.stats.level-=3;
  c.now+=3600000;
  assert.equal(study.score(easy),0);
});

test("interruption and mixed or late kill receipts cannot reinforce a matchup",()=>{
  const {db,c,study,enter}=arena();
  enter(); study.kill(3,2);
  enter(); study.kill(5,1);
  enter(); study.reset();
  assert.equal(db.bouts,0);
  enter(); study.kill(3,1);
  study.award({wcid:45,gain:100});
  enter(); study.kill(3,1);
  c.now+=2600;
  study.award({wcid:781,gain:100});
  enter(); study.finish("deaths");
  assert.equal(db.bouts,3);
  assert.equal(db.paid,0);
  assert.equal(metrics(db.profiles["781/2"]).deaths,1);
  assert.equal(metrics(db.profiles["781/2"]).xpPerSecond,null);
});

test("fixed-size profiles survive reload, bound enemy churn and keep lifetime streams",()=>{
  const {db,study,enter,pay}=arena();
  for (let i=0;i<PROFILE_LIMIT+60;i++) {
    const actor=enter(i+1);
    study.event(action({type:"evadedAttacker",attackerName:"Actor"}));
    pay(actor);
  }
  assert.equal(Object.keys(db.profiles).length,PROFILE_LIMIT);
  assert.equal(db.profiles["1/2"],undefined);
  for (let i=0;i<100;i++) pay(enter(99));
  assert.ok(metrics(db.profiles["99/2"]).bouts<=32);
  const reloaded=arena(JSON.parse(JSON.stringify({encounters:db})));
  assert.equal(reloaded.db.bouts,PROFILE_LIMIT+160);
  assert.equal(reloaded.db.streams["in.missile"].evade,PROFILE_LIMIT+60);
  assert.ok(JSON.stringify(reloaded.db).length<20000);
});

import { spellbook } from "../rynth/cybernetic/player_book.js";
import { RynthWebHost } from "../rynth/webhost.js";

test("spellbook details can only be read from the current live list and are bounded",()=>{
  const events=[],read=[],allowed=new Set([3472,9842]);
  const h=Object.create(RynthWebHost.prototype);
  h.has=()=>true;
  h.TryGetKnownSpells=()=>[...allowed];
  h._live=(cap,id)=>{
    assert.equal(cap,"GetSpellRecord");
    assert.ok(allowed.has(id));
    read.push(id);
    return {id,name:"Synthetic "+id,school:5,metaSpellType:1,baseMana:3,flags:{beneficial:true},
      components:[1,1,1,1,1,0,0,0,1],duration:60};
  };
  const b=spellbook(h,(_,e)=>events.push(e));
  b.scan(0,[{itemType:0x8000}]);
  assert.deepEqual(read,[3472,9842]);
  assert.equal(b.entries.get(3472).listed,3);
  assert.equal("name" in b.entries.get(3472),false);
  assert.equal(h.TryGetSpellRecord(9842).components.length,8);
  assert.ok(Object.isFrozen(h.TryGetSpellRecord(9842).components));
  assert.equal(events[0].inventory.casters,1);
  b.scan(10000,[{itemType:0x8000}]);
  assert.equal(events.length,1);
  allowed.clear();
  for (let id=100;id<200;id++) allowed.add(id);
  b.scan(20000,[]);
  assert.ok(!b.entries.has(9842));
  assert.equal(b.entries.size,32);
  assert.equal(events[1].sample.length,8);
  for (let i=1;i<=4;i++) b.scan(20000+2000*i,[]);
  assert.equal(b.entries.size,100);
  allowed.clear();
  b.scan(40000,[]);
  assert.equal(b.entries.size,0);
});

import { motion, recentStance } from "../rynth/cybernetic/player_motion.js";
test("observed stance never survives replacement, expiry, session change or cache overflow",()=>{
  const s={}, move={kind:5,guid:1,motionStance:0x8000003c};
  motion(s,move,3000);
  assert.equal(recentStance(s,1,4000),0x3c);
  assert.equal(recentStance({},1,4000),0);
  assert.equal(recentStance(s,1,13001),0);
  motion(s,{kind:2,guid:1},4500);
  assert.equal(recentStance(s,1,4501),0);
  for (let guid=1;guid<=257;guid++) motion(s,{...move,guid},5000);
  assert.equal(recentStance(s,1,5200),0);
  assert.equal(recentStance(s,257,5200),0x3c);
  motion(s,{kind:1,guid:257},5300);
  assert.equal(recentStance(s,257,5400),0);
});

import { castingTool, magicPractice, practiceChoice } from "../rynth/cybernetic/player_magic.js";
import { receipt } from "../rynth/cybernetic/player_policy.js";

function workshop() {
  const stats={level:8,vitals:{5:{current:20,max:20}}};
  const journal=[], actions=[], effects=[];
  const state={mode:1,free:1,claim:null};
  const wand={guid:40,wcid:41,itemType:0x8000,equipMask:0,validLocations:0x1000000,containerId:0};
  const weapon={guid:30,wcid:31,itemType:1,equipMask:0x100000,validLocations:0x100000,containerId:0};
  const armor={guid:50,wcid:51,itemType:2,equipMask:2,validLocations:2,containerId:0};
  const spell={id:654321,kind:1,school:9,category:773,beneficial:true,self:true,seconds:240,listed:7};
  const book={entries:new Map([[spell.id,spell]])};
  const items=[wand,weapon,armor];
  const known=new Map(items.map(i=>[i.guid,{...i,flags:1,requirements:[]}]));
  const h={has:()=>true,GetPlayerId:()=>33,GetCurrentCombatMode:()=>state.mode,
    ChangeCombatMode:n=>{state.mode=n; actions.push(["mode",n]);},
    TryGetSelfEnchantments:()=>effects,TryGetEntityEffects:()=>effects,
    TryGetKnownSpells:()=>[...book.entries.keys()],TryGetSpellRecord:id=>({id,name:"Synthetic ability"}),
    tryClaimCast:k=>!state.claim && !!(state.claim=k),castOwner:()=>state.claim,
    releaseCast:k=>{if (state.claim===k) state.claim=null;},
    TryGetPackRoom:()=>({main:{free:state.free},freeItemSlots:state.free+1,packs:[{guid:60,free:1}]}),
    UnwieldItem:id=>!!actions.push(["stow",id]),WieldItem:(id,mask)=>!!actions.push(["equip",id,mask]),
    MoveItemToContainer:(id,dest)=>!!actions.push(["move",id,dest]),
    CastSpellAt:(id,s)=>!!actions.push(["cast",id,s])};
  const c={bot:{host:h},memory:{},now:0,stats,emit:(k,v)=>journal.push([k,v])};
  const m=c.memory;
  const issue=(p,send)=>{
    assert.equal(!!m.pending,false); m.pending={...p,sent:c.now}; assert.ok(send());
  };
  const request=id=>!!actions.push(["examine",id]);
  let practice=magicPractice(c,book,issue,request);
  const advance=(safe=true)=>{c.now+=500; practice.step(items,known,safe);};
  const settle=(ok=true)=>{
    const p=m.pending;
    assert.ok(p);
    if (ok && p.kind!=="cast") {
      const i=items.find(i=>i.guid===p.guid);
      if (p.kind==="repack") {i.containerId=p.pack; state.free++;}
      else {i.equipMask=p.kind==="equip"?p.mask:0; state.free+=p.kind==="equip"?-1:1;}
      assert.ok(receipt(p,items,known,stats));
    }
    practice.result(p,ok);
    m.pending=null;
  };
  const begin=()=>{c.now+=15000;return practice.plan(items,known);};
  const restore=()=>{
    for (let i=0;practice.busy() && i<18;i++) {
      advance();
      if (m.pending) {assert.notEqual(m.pending.kind,"cast"); settle();}
    }
    assert.equal(practice.busy(),false);
    assert.equal(weapon.equipMask,0x100000);
    assert.equal(wand.equipMask,0);
  };
  const stage=()=>{
    assert.ok(begin());
    advance(); assert.equal(m.pending.step,"stow"); settle();
    advance(); assert.equal(m.pending.step,"ready"); settle();
    advance(); assert.equal(state.mode,8);
  };
  return {m,h,c,stats,advance,restore,settle,begin,stage,get practice(){return practice;},effects,items,known,spell,book,
    wand,weapon,armor,state,journal,actions,restart:()=>{practice=magicPractice(c,book,issue,request);}};
}

test("quiet spell practice restores equipment and requires a matching live effect",()=>{
  const f=workshop();
  f.stage(); f.advance();
  const p=f.m.pending;
  assert.equal(p.kind,"cast");
  assert.equal(p.target,33);
  f.practice.event({kind:K.VITAL_MANA,u32:15,f32:20});
  f.practice.event({kind:K.USE_DONE});
  assert.equal(f.practice.receipt(p),false);
  f.effects.push({spellId:f.spell.id,casterGuid:99});
  assert.equal(f.practice.receipt(p),false);
  f.effects[0].casterGuid=33;
  assert.equal(f.practice.receipt(p),true);
  f.settle();
  assert.equal(f.state.claim,null);
  f.restore();
  assert.deepEqual(f.actions.map(x=>x[0]),["stow","equip","mode","cast","mode","stow","equip"]);
  assert.equal(f.m.magic.tools[41].spent,5);
  assert.equal(f.m.magic.tools[41].listed,7);
  assert.equal(f.m.magic.tools[41].metered,1);
  assert.equal(f.m.magic.spells[f.spell.id].success,1);
  f.c.now+=120000;
  assert.equal(f.begin(),false);
  f.effects.length=0;
  assert.equal(f.begin(),false);
  f.c.now+=250000;
  assert.ok(f.begin());
});

test("spell practice backs off on fizzle, pressure, disappearing spell, an occupied hand or restart",()=>{
  for (const problem of ["fizzle","pressure","forget","restart","changed-hand","busy"]) {
    const f=workshop();
    f.stage();
    if (problem==="fizzle") {
      f.advance();
      f.practice.event({kind:K.USE_FAILED,u32:0x402});
      assert.ok(f.m.pending.refused);
      assert.equal(f.practice.receipt(f.m.pending),false);
      f.settle(false);
      assert.equal(f.m.magic.spells[f.spell.id].fizzles,1);
    } else if (problem==="changed-hand") {
      f.wand.equipMask=0;
      f.items.push({...f.weapon,guid:202,wcid:212,equipMask:0x100000});
      f.advance(false);
      assert.equal(f.state.mode,1);
      f.advance(false);
      assert.equal(f.practice.busy(),false);
      assert.equal(f.weapon.equipMask,0);
      assert.equal(f.journal.at(-1)[1].reason,"occupied");
      continue;
    } else if (problem==="restart") f.restart();
    else {
      if (problem==="forget") f.book.entries.clear();
      if (problem==="busy") f.state.claim="other";
      f.advance(problem!=="pressure");
    }
    f.restore();
    assert.equal(f.actions.filter(a=>a[0]==="cast").length,problem==="fizzle"?1:0);
    assert.equal(f.m.magic.spells[f.spell.id]?.success || 0,0);
  }
});

test("gear spells require the owned compatible target and do not inherit success from a moved item",()=>{
  for (const replaced of [false,true]) {
    const f=workshop();
    f.spell.self=false; f.spell.targets=2;
    f.stage();
    if (replaced) f.armor.wcid=303;
    f.advance();
    if (replaced) assert.equal(f.actions.some(x=>x[0]==="cast"),false);
    else {
      assert.equal(f.m.pending.target,f.armor.guid);
      f.effects.push({spellId:f.spell.id,casterGuid:33});
      f.practice.event({kind:K.USE_DONE});
      assert.equal(f.practice.receipt(f.m.pending),true);
      f.settle();
    }
    f.restore();
  }
});

test("spell practice reserves real bag room, rechecks equipment and avoids unknown or hostile effects",()=>{
  const f=workshop();
  f.state.free=0;
  assert.equal(f.begin(),false);
  const spare={...f.armor,guid:47,equipMask:0};
  f.items.push(spare,{guid:60,requiresBackpackSlot:true,itemsCapacity:10,containerId:0,equipMask:0});
  f.known.set(47,{...spare,flags:1,protectedItem:true});
  assert.equal(f.begin(),false);
  f.known.get(47).protectedItem=false;
  assert.ok(f.begin());
  f.advance(); assert.deepEqual(f.actions[0],["move",47,60]); f.settle();
  f.advance(); assert.equal(f.m.pending.step,"stow"); f.settle(false);
  f.restore();
  const pick=()=>practiceChoice(f.book,f.h,f.items,f.known,f.stats,f.m.magic,f.c.now);
  for (const change of [{beneficial:false},{kind:2},{kind:6},{seconds:0},{listed:null},{listed:9999},
                         {self:false,targets:0}]) {
    const copy={...f.spell};
    Object.assign(f.spell,change);
    assert.equal(pick(),undefined);
    f.book.entries.set(copy.id,copy);
    f.spell=copy;
  }
  const second={...f.wand,guid:99,wcid:88};
  f.items.push(second);
  f.known.set(99,{...second,flags:1,conversion:.4,requirements:[[7,0,11]]});
  assert.equal(castingTool(f.items,f.known,f.stats).guid,f.wand.guid);
  f.stats.level=12;
  assert.equal(castingTool(f.items,f.known,f.stats).guid,99);
});

import { lessonFromPack, learned } from "../rynth/cybernetic/player_book.js";

test("a lesson needs an appraised usable ordinary scroll and a new live spellbook entry",()=>{
  const thing={guid:1,wcid:11,itemType:0x2000,equipMask:0};
  const row={...thing,requirements:[],flags:1};
  const live=new Set([7411]);
  const h={TryGetKnownSpells:()=>[...live],CanUseObject:()=>true};
  const choice=(wanted=false,blocked=false)=>lessonFromPack(h,[thing],new Map([[1,row]]),{},()=>wanted,()=>blocked);
  assert.equal(choice(),undefined);
  row.lesson=7411;
  assert.equal(choice(),undefined);
  row.lesson=7412;
  const order=choice();
  assert.equal(order?.id,7412);
  assert.equal(choice(true),undefined);
  assert.equal(choice(false,true),undefined);
  for (const changes of [{protectedItem:true},{flags:null},{wcid:98},{requirements:[[7,0,100]]}]) {
    const saved={...row};
    Object.assign(row,changes);
    assert.equal(choice(),undefined);
    Object.assign(row,{protectedItem:false},saved);
  }
  h.CanUseObject=()=>null;
  assert.equal(choice(),undefined);
  assert.equal(learned(h,order),false);
  live.add(7412);
  assert.equal(learned(h,order),true);
  assert.equal(learned(h,{...order,interrupted:true}),false);
});

test("a quiet recovery leaves gear in place, expires, and requires fresh spell eligibility",()=>{
  for (const outcome of ["ready","interrupted","forgot","stalled"]) {
    const f=workshop();
    f.c.now=15000;
    f.stats.vitals[3]={current:70,max:100};
    const decide=()=>f.practice.plan(f.items,f.known,f.stats.vitals[3].current>=75);
    assert.equal(f.practice.waiting(),false);
    assert.ok(decide());
    assert.equal(f.practice.waiting(),true);
    assert.equal(f.practice.busy(),false);
    assert.deepEqual(f.actions,[]);
    if (outcome==="ready" || outcome==="forgot") f.stats.vitals[3].current=80;
    if (outcome==="forgot") f.book.entries.clear();
    if (outcome==="stalled") {
      for (let i=0;i<9;i++) {f.c.now+=1000; assert.ok(decide());}
    }
    f.c.now+=outcome==="interrupted"?3100:1000;
    assert.equal(f.practice.waiting(),outcome!=="interrupted");
    assert.equal(decide(),outcome==="ready");
    assert.equal(f.practice.waiting(),false);
    assert.equal(f.practice.busy(),outcome==="ready");
    assert.deepEqual(f.actions,[]);
  }
});

test("a held tool can stow two hands and practice checks each exact restoration",()=>{
  for (const changed of [false,true]) {
    const f=workshop();
    const shield={guid:48,wcid:49,itemType:2,equipMask:0x200000,validLocations:0x200000,containerId:0};
    f.items.unshift(shield);
    f.known.set(shield.guid,{...shield,requirements:[],flags:1});
    f.spell.self=false; f.spell.targets=2;
    assert.equal(f.begin(),false);
    f.state.free=2;
    f.stage();
    assert.equal(f.m.practice.target.guid,f.armor.guid);
    shield.equipMask=0;
    f.state.free--;
    if (changed) f.items.push({...shield,guid:99,wcid:808,equipMask:0x200000});
    f.advance();
    f.effects.push({spellId:f.spell.id,casterGuid:33});
    f.practice.event({kind:K.USE_DONE});
    assert.ok(f.practice.receipt(f.m.pending));
    f.settle(); f.restore();
    assert.equal(shield.equipMask,changed?0:0x200000);
    assert.equal(f.journal.at(-1)[1].reason,changed?"occupied":"restored");
  }
});

test("only a matching post-cast enchantment, never an inherent item spell, proves a change",()=>{
  const f=workshop();
  f.spell.self=false; f.spell.targets=2;
  const a={guid:f.armor.guid,identifySuccess:true,identifyFlags:16,spellBook:[f.spell.id]};
  f.h.TryGetObjectAppraisal=()=>a;
  f.stage(); f.advance();
  const p=f.m.pending;
  f.practice.event({kind:K.USE_DONE});
  f.c.now+=1800;
  assert.equal(f.practice.receipt(p,f.items),false);
  assert.deepEqual(f.actions.at(-1),["examine",a.guid]);
  f.practice.event({kind:K.OBJECT_APPRAISED,u32:a.guid});
  assert.equal(f.practice.receipt(p,f.items),false);
  a.spellBook=[(f.spell.id|0x80000000)>>>0];
  f.practice.event({kind:K.OBJECT_APPRAISED,u32:700});
  assert.equal(f.practice.receipt(p,f.items),false);
  assert.equal(f.actions.filter(x=>x[0]==="examine").length,1);
  f.practice.event({kind:K.OBJECT_APPRAISED,u32:a.guid});
  assert.equal(f.practice.receipt(p,f.items.filter(i=>i.guid!==a.guid)),false);
  assert.equal(f.practice.receipt(p,f.items),true);
  f.settle();
  f.restore();
});

test("spell receipts require the exact selected item in an authorized system channel",()=>{
  const f=workshop();
  f.spell.self=false; f.spell.targets=2;
  f.h.TryGetObjectName=()=>"Example";
  f.stage(); f.advance();
  const p=f.m.pending;
  f.practice.event({kind:K.USE_DONE});
  f.practice.event(line("You cast Synthetic ability on Example.",2));
  f.practice.event(line("You cast Synthetic ability on Example Two.",7));
  assert.equal(f.practice.receipt(p),false);
  f.practice.event(line("You cast Synthetic ability on your Example, with a change.",7));
  assert.equal(f.practice.receipt(p),true);
  f.settle();
  f.restore();
});

import { practiceNeeds } from "../rynth/cybernetic/player_magic.js";
import { advance } from "../rynth/cybernetic/player_policy.js";
import { inqSkillForSchool } from "../scene3d/spell_range.js";

test("repeated casting trouble offers limited XP on an observed trained skill without training new ones",()=>{
  const id=547134, school=4, skill=inqSkillForSchool(school), k="skills:"+skill;
  const book={entries:new Map([[id,{school,listed:16}]])};
  const row={ranks:6,training:1,nextCost:60};
  const stats={vitals:{5:{max:20,nextCost:80,ranks:2}},skills:{[skill]:row},unspentXp:90};
  const record={at:12000,attempts:4,success:2,fizzles:2,paidMana:32,paidSamples:2};
  const db={spells:{[id]:record}};
  const ask=()=>practiceNeeds(db,book,stats,15000);
  const best=()=>advance(stats,null,()=>false,ask());
  assert.equal(ask()[k],undefined);
  assert.equal(best().key,"vitals:5");
  row.training=2;
  assert.equal(best().key,k);
  assert.equal(best().basis,"practice");
  row.ranks+=5;
  record.at+=500; record.success++;
  assert.equal(ask()[k],undefined);
  stats.vitals[5].max=32;
  assert.equal(best(),undefined);
  record.lastFizzle=14000;
  assert.equal(best().key,k);
  assert.deepEqual(practiceNeeds(db,book,stats,3615000),{});
  book.entries.clear();
  assert.deepEqual(ask(),{});
});

import { roomToExplore } from "../rynth/cybernetic/player_encounters.js";
test("extending a search needs recent paid and successful contacts with little damage",()=>{
  const {c,db,study,enter,pay}=arena();
  for (let i=0;i<12;i++) {
    const actor=enter();
    study.event(action({type:"evadedAttacker",attackerName:"Actor"}));
    study.event(action({type:"damageDealt",defenderName:"Actor",damage:9}));
    assert.equal(roomToExplore(db,c.now,10),false);
    pay(actor);
  }
  assert.equal(roomToExplore(db,c.now,10),true);
  assert.equal(roomToExplore(db,c.now,20),false);
  assert.equal(roomToExplore(db,c.now+90100,10),false);
  enter();
  study.finish("retreats");
  assert.equal(roomToExplore(db,c.now,10),false);
});

test("a single matchup separates avoided, resisted and landed attacks by delivery",()=>{
  const {db,study,enter,pay,combat}=arena();
  combat.mode=8;
  const actor=enter(15);
  study.event(action({type:"evadedAttacker",attackerName:"Actor"}));
  study.event(action({type:"evadedAttacker",attackerName:"Actor"}));
  study.event(line("You resist Actor's spell!"));
  study.event(line("Critical hit! Actor blasts you for 12 points with X."));
  study.event(line("You blast Actor for 7 points with Y."));
  study.event(line("Your spell hit the ground."));
  study.event({kind:K.USE_FAILED,u32:0x402});
  pay(actor);
  const r=metrics(db.profiles["15/8"]);
  assert.equal(r.contact,1);
  assert.equal(r.effectiveContact,1/3);
  assert.equal(r.incoming.missile.avoidance,1);
  assert.equal(r.incoming.missile.meanPressure,null);
  assert.equal(r.incoming.magic.avoidance,.5);
  assert.equal(r.incoming.magic.resists,1);
  assert.equal(r.incoming.magic.critical,1);
  assert.equal(r.incoming.magic.damagePerAttack,6);
  assert.equal(r.incoming.magic.meanPressure,.3);
  assert.equal(r.incoming.melee,undefined);
  assert.deepEqual(metrics(db.baselines[8]).incoming,r.incoming);
  const legacy={...db.profiles["15/8"],sources:undefined};
  assert.deepEqual(metrics(legacy).incoming,{});
  assert.equal(metrics(legacy).avoidance,.75);
});

test("aging clears costs of an expired hit before the next pressure sample",()=>{
  const {db,study,enter,pay}=arena();
  const actor=enter();
  study.event(line("Actor blasts you for 20 points with X."));
  pay(actor);
  for(let k=1;k<32;k++) pay(enter());
  enter();
  study.event(line("Actor blasts you for 4 points with X."));
  pay(actor);
  const r=metrics(db.profiles["781/2"]);
  assert.equal(r.meanPressure,.1);
  assert.equal(r.taken,4);
  assert.equal(r.incoming.magic.meanPressure,.1);
  assert.equal(r.incoming.magic.damagePerAttack,4);
  assert.equal(r.incoming.magic.samples,1);
  assert.equal(r.xpPerSecond,150);
  assert.equal(db.streams["in.magic"].damage,24);
});


test("numerous evades cannot hide a second channel with repeated heavy hits",()=>{
  const {db,study,enter,pay}=arena();
  let actor;
  for (let i=0;i<6;i++) {
    actor=enter();
    for (let j=0;j<8;j++) study.event(action({type:"evadedAttacker",attackerName:"Actor"}));
    study.event(line("Actor blasts you for 16 points with X."));
    pay(actor);
  }
  const row=db.profiles["781/2"];
  assert.ok(metrics(row).avoidance>.8);
  const guarded=study.score(actor);
  delete row.sources;
  assert.ok(study.score(actor)>guarded);
});


import { lessonDrop, lessonRoom } from "../rynth/cybernetic/player_book.js";
test("learning from a drop needs room, a new appraised lesson and no unfinished one",()=>{
  const known=new Map(), items=[], ids=[400];
  let response;
  const h={TryGetKnownSpells:()=>ids,TryGetObjectWcid:()=>700,TryGetObjectIntProperty:(_,i)=>i===1?0x2000:undefined,
    TryGetObjectAppraisal:()=>response,TryGetObjectDescFlags:()=>1,CanUseObject:()=>false,UseObject:()=>assert.fail(),
    TryGetSpellRecord:()=>assert.fail()};
  const verdict=(free=8,blocked=false)=>lessonDrop(h,3,items,known,{},free,()=>blocked);
  assert.equal(verdict(7),"skip");
  assert.equal(verdict(),"pending");
  const did={Spell:400};
  response={identifySuccess:true,guid:3,properties:{dids:did}};
  assert.equal(verdict(),"skip");
  did.Spell=411;
  assert.equal(verdict(),"pickup");
  assert.equal(verdict(8,true),"skip");
  response.properties.bools={Retained:true};
  assert.equal(verdict(),"skip");
  delete response.properties.bools;
  const item={guid:2,wcid:63,itemType:0x2000};
  items.push(item);
  assert.equal(lessonRoom(h,items,known,8),false);
  known.set(2,{...item,lesson:532});
  assert.equal(verdict(),"skip");
  ids.push(532);
  assert.equal(verdict(),"pickup");
  ids.push(411);
  assert.equal(verdict(),"skip");
  h.has=()=>false;
  assert.equal(lessonRoom(h,items,known,8),false);
});

import { castingDrop } from "../rynth/cybernetic/player_magic.js";
test("a found casting implement needs a usable improvement and a real reason to carry it",()=>{
  const f=workshop();
  const row=f.known.get(f.wand.guid);
  let reply;
  Object.assign(f.h,{TryGetObjectIntProperty:(_,k)=>k===1?0x8000:undefined,TryGetObjectWcid:()=>f.wand.wcid,
    TryGetObjectDescFlags:()=>1,TryGetObjectAppraisal:()=>reply});
  const verdict=(free=15)=>castingDrop(f.h,71,f.items,f.known,f.stats,free,f.book);
  assert.equal(verdict(12),"skip");
  assert.equal(verdict(),"pending");
  const properties={ints:{ValidLocations:0x1000000},floats:{ManaConversionMod:.2}};
  reply={guid:71,identifySuccess:true,properties};
  assert.equal(verdict(),"pickup");
  row.conversion=.2;
  assert.equal(verdict(),"skip");
  properties.floats.ManaConversionMod=.25;
  properties.bools={Retained:true};
  assert.equal(verdict(),"skip");
  delete properties.bools;
  properties.ints.ValidLocations=0;
  assert.equal(verdict(),"skip");
  properties.ints.ValidLocations=0x1000000;
  assert.equal(verdict(),"pickup");
  f.book.entries.clear();
  assert.equal(verdict(),"skip");
});

test("lifetime results and XP cross the unsigned 32 bit boundary without growing the history",()=>{
  const {db,study,enter,pay}=arena(), n=2**32-1;
  db.bouts=db.paid=db.xp=n;
  db.streams["out.melee"]={hit:n,damage:n,critical:n,peak:23};
  db.streams["in.magic"]={resist:n};
  const actor=enter();
  study.event(action({type:"damageDealt",defenderName:"Actor",damage:12,criticalHit:true}));
  study.event(line("You resist Actor's spell!"));
  pay(actor,1800);
  assert.equal(db.paid,n+1);
  assert.equal(db.bouts,n+1);
  assert.equal(db.xp,n+1800);
  assert.equal(db.streams["in.magic"].resist,n+1);
  assert.equal(db.streams["out.melee"].damage,n+12);
  assert.equal(db.streams["out.melee"].critical,n+1);
  assert.equal(Object.keys(db.profiles).length,1);
  assert.equal(Object.keys(db.streams).length,2);
});

function traveller() {
  const f=workshop();
  f.spell.kind=6;
  f.spell.seconds=0;
  f.m.metrics={deaths:0};
  f.m.portals={};
  const pose={objCellId:0x21120001,x:3,y:6,z:1};
  f.h.snap={pose};
  const advanceToCast=(recall=true)=>{
    f.c.now+=15000;
    assert.ok(f.practice.plan(f.items,f.known,true,recall));
    f.advance();f.settle();
    f.advance();f.settle();
    f.advance();f.advance();
    assert.equal(f.m.pending.kind,"cast");
    return f.m.pending;
  };
  return {...f,pose,advanceToCast};
}

test("an owned recall needs a recovery decision and a matched arrival after the cast",()=>{
  for(const outcome of ["arrival","insufficient","targeted","unacknowledged","unpaid","late","refused","interrupted"]) {
    const f=traveller();
    assert.equal(f.begin(),false);
    if (outcome==="insufficient") f.stats.vitals[5].current=1;
    if (outcome==="targeted") f.spell.self=false;
    if (["insufficient","targeted"].includes(outcome)) {
      assert.equal(f.practice.plan(f.items,f.known,true,true),false);
      assert.equal(f.actions.length,0);
      continue;
    }
    const p=f.advanceToCast();
    assert.equal(p.travel,"recall");
    assert.equal(p.target,f.h.GetPlayerId());
    if (outcome!=="unacknowledged") f.practice.event({kind:K.USE_DONE});
    if (outcome!=="unpaid") f.practice.event({kind:K.VITAL_MANA,u32:13,f32:20});
    assert.equal(f.practice.receipt(p,f.items),false);
    if (outcome==="late") f.c.now+=16000;
    if (outcome==="refused") f.practice.event({kind:K.USE_FAILED,u32:0x04a2});
    if (outcome==="interrupted") p.interrupted=true;
    const destination=0x13370001;
    f.practice.event({kind:K.TELEPORT_ARRIVED,u32:destination});
    const ok=f.practice.receipt(p,f.items);
    assert.equal(ok,outcome==="arrival",outcome);
    f.settle(ok);
    f.restore();
    assert.deepEqual(f.m.magic.effects,{});
    if (ok) {
      assert.equal(f.m.magic.spells[p.id].destination,destination);
      f.c.now+=90001;
      f.pose.objCellId=destination;
      assert.equal(f.practice.travel.recall(),undefined);
    }
  }
});

import { portalAppraisals } from "../rynth/cybernetic/player_portals.js";
test("a link requires an explicit missing binding, a unique family and a productive observed crossing",()=>{
  for (const outcome of ["ready","refusal","unrelated","other-family","ambiguous","forgotten",
      "wrong-map","no-return","unseen","dead","danger","moved","new-occupant","timeout","expired","restart","unsafe-return",
      "no-tie","no-appraisal","no-access"]) {
    const f=traveller();
    const link={id:127524,kind:5,category:f.spell.category,school:8,listed:7,self:false,targets:0x10010000};
    f.book.entries.set(link.id,link);
    const cell=0x12340001,portal="portal:8:test";
    const pos={...f.pose,x:f.pose.x+5};
    const target={guid:48,wcid:8,type:0x10000,portal};
    const trip=f.m.portals[portal]={from:{...pos},cell,at:f.c.now,life:0};
    f.c.visiblePortals=()=>outcome==="unseen"?[]:[target];
    f.m.level=f.stats.level;
    f.c.portalBook=portalAppraisals(f.c);
    Object.assign(f.h,{TryGetObjectPosition:()=>pos,TryGetObjectWcid:()=>8,
      TryGetObjectIntProperty:(_,id)=>id===1?0x10000:undefined,TryGetObjectDescFlags:()=>0x40000,
      TryGetObjectAppraisal:guid=>outcome==="no-appraisal"?null:{guid,identifySuccess:true,
        properties:{ints:{PortalBitmask:outcome==="no-tie"?32:16,MinLevel:outcome==="no-access"?22:5}}}});
    f.practice.travel.arrived(portal);
    for (let k=0;k<(outcome==="no-return"?2:3);k++)
      f.practice.travel.paid({gain:50,pose:{objCellId:outcome==="wrong-map"?0x13340001:cell}});
    assert.equal(trip.paid || 0,outcome==="wrong-map"?0:outcome==="no-return"?2:3);
    assert.equal(f.begin(),false);
    const recall=f.advanceToCast();
    f.practice.event({kind:K.CHAT_RECEIVED,u32:outcome==="refusal"?0x04a2:0x04a3,u32b:outcome==="unrelated"?3:7});
    assert.equal(f.practice.receipt(recall),false);
    f.settle(false);
    f.restore();
    f.c.now+=100000;
    if (outcome==="other-family") link.category++;
    if (outcome==="ambiguous") f.book.entries.set(93,{...link,id:93});
    if (outcome==="forgotten") f.h.TryGetKnownSpells=()=>[f.spell.id];
    if (outcome==="dead") f.m.metrics.deaths++;
    if (outcome==="danger") f.m.danger={[cell]:f.c.now+9999999};
    if (outcome==="unsafe-return") {
      trip.cell=0x12340123;
      f.c.voyages={profitable:()=>false};
    }
    if (outcome==="expired") f.c.now+=1800001;
    if (outcome==="restart") {f.restart(); assert.equal(f.begin(),false); continue;}
    if (!["ready","timeout","moved","new-occupant"].includes(outcome)) {
      assert.equal(f.begin(),false,outcome);
      continue;
    }
    if (outcome==="moved" || outcome==="new-occupant") {
      assert.equal(f.begin(),true);
      if (outcome==="moved") pos.x+=9;
      else f.h.TryGetObjectWcid=()=>34;
      f.advance();
      f.restore();
      assert.equal(f.actions.filter(a=>a[0]==="cast").length,1);
      continue;
    }
    const p=f.advanceToCast(false);
    assert.equal(p.travel,"link");
    assert.equal(p.target,48);
    f.practice.event({kind:K.USE_DONE});
    f.practice.event({kind:K.CHAT_RECEIVED,u32:0x04a1,u32b:3});
    assert.equal(f.practice.receipt(p),false);
    if (outcome==="ready") f.practice.event({kind:K.CHAT_RECEIVED,u32:0x04a1,u32b:7});
    const ok=f.practice.receipt(p);
    assert.equal(ok,outcome==="ready");
    f.settle(ok);
    f.restore();
    assert.deepEqual(f.m.magic.effects,{});
    f.c.now+=120000;
    assert.equal(f.begin(),false);
  }
});

import { stackPlan, receipt as inventoryReceipt } from "../rynth/cybernetic/player_policy.js";
test("a small side stack never hides a main stack that fits a later partner",()=>{
  const make=(guid,stackSize,containerId)=>({guid,stackSize,containerId,wcid:88,itemType:32,maxStackSize:6,flags:1});
  const items=[make(1,5,0),make(2,2,10),make(3,1,10)],known=new Map(items.map(i=>[i.guid,i]));
  for (const first of items) {
    const rest=items.filter(i=>i!==first);
    for (const order of [[first,...rest],[first,...rest.reverse()]]) {
      const plan=stackPlan(order,known,8,()=>false,()=>false);
      assert.deepEqual([plan.src,plan.dst,plan.amount],[1,3,5]);
    }
  }
});

test("a cramped pack consolidates only complete ordinary stacks and verifies both sides",()=>{
  const a={guid:9,wcid:110,itemType:64,stackSize:35,maxStackSize:100,flags:1,containerId:0,equipMask:0},
    b={...a,guid:8,stackSize:65,containerId:17}, c={...b,guid:7,stackSize:88};
  const items=[c,b,a],known=new Map(items.map(i=>[i.guid,{...i}]));
  const plan=(free=8,wanted=()=>false,blocked=()=>false)=>stackPlan(items,known,free,wanted,blocked);
  const order=plan();
  assert.deepEqual([order.kind,order.src,order.dst,order.amount],["merge",9,8,35]);
  assert.equal(plan(13),undefined);
  assert.equal(plan(undefined,x=>x===110),undefined);
  assert.equal(plan(8,()=>false,()=>true),undefined);
  assert.equal(inventoryReceipt(order,[b,c]),false);
  const after=[{...b,stackSize:100},c];
  assert.equal(inventoryReceipt(order,[a,...after]),false);
  assert.equal(inventoryReceipt(order,after),true);
  assert.equal(inventoryReceipt({...order,interrupted:true},after),false);
  assert.equal(inventoryReceipt({...order,refused:true},after),false);
  assert.equal(inventoryReceipt(order,[{...after[0],wcid:111},c]),false);
  known.delete(9);
  assert.equal(plan(),undefined);
  for (const diff of [{protectedItem:true},{flags:null},{wcid:111},{role:"kit"},{lesson:4}]) {
    known.set(9,{...a,...diff});
    assert.equal(plan(),undefined);
  }
  known.set(9,a);
  for (const diff of [{attuned:1},{bonded:1},{equipMask:1},{requiresBackpackSlot:true},
      {stackSize:36},{stackSize:0},{stackSize:.1},{maxStackSize:200},{guid:0},{itemType:32}]) {
    assert.equal(stackPlan([b,c,{...a,...diff}],known,8,()=>false,()=>false),undefined);
  }
});

test("observed high mana cost earns a single better tool while preserving the lesson reserve",()=>{
  const f=workshop();
  const history={ [f.wand.wcid]:{success:4,metered:3,listed:21,spent:21,at:9000} };
  let modifier=.2, main=3;
  Object.assign(f.h,{TryGetObjectIntProperty:(_,k)=>k===1?0x8000:undefined,TryGetObjectWcid:()=>812,
    TryGetPackRoom:()=>({main:{free:main},freeItemSlots:9}),TryGetObjectDescFlags:()=>1,
    TryGetObjectAppraisal:guid=>({guid,identifySuccess:true,
      properties:{ints:{ValidLocations:0x1000000},floats:{ManaConversionMod:modifier}}})});
  const verdict=(free=9,now=10000)=>castingDrop(f.h,71,f.items,f.known,f.stats,free,f.book,history,now);
  const ledger=history[f.wand.wcid];
  assert.equal(verdict(),"pickup");
  assert.equal(verdict(8),"skip");
  assert.equal(verdict(9,8000),"skip");
  assert.equal(verdict(9,3610000),"skip");
  main=1;
  assert.equal(verdict(),"skip");
  main=3;
  ledger.metered=1;
  assert.equal(verdict(),"skip");
  ledger.metered=3;
  ledger.spent=10;
  assert.equal(verdict(),"skip");
  ledger.spent=21;
  modifier=0;
  assert.equal(verdict(),"skip");
  modifier=.25;
  f.items.push({...f.wand,guid:89});
  assert.equal(verdict(),"skip");
});

import { outcomeReport, readOutcomes } from "../rynth/cybernetic/player_outcomes.mjs";
import { DatabaseSync as OutcomeDb } from "node:sqlite";
import { mkdtempSync as tempStudy, rmSync as removeStudy } from "node:fs";
import { tmpdir as studyRoot } from "node:os";
import { join as studyPath } from "node:path";
test("the portal report separates observed WCIDs and confirmed crossings and omits names and places",t=>{
  const dir=tempStudy(studyPath(studyRoot(),"portal-study-"));
  t.after(()=>removeStudy(dir,{recursive:true,force:true}));
  const file=studyPath(dir,"campaign.sqlite"),database=new OutcomeDb(file);
  database.exec("CREATE TABLE campaign(config TEXT,memory TEXT)");
  const a="portal:65:private-data",b="portal:66:private-data",d="portal:65:other";
  database.prepare("INSERT INTO campaign VALUES(?,?)").run(JSON.stringify({variant:"player"}),
    JSON.stringify({level:10,elapsed:9000,portalFacts:{
      [a]:{wcid:65,min:12,max:0,use:13,flags:32,advertised:456,at:7000,requiresQuest:true,restrictionTag:993,guid:988},
      [b]:{wcid:66,at:6000,quest:true,questTag:"private-data"},
      [d]:{wcid:65,at:3000,advertised:21},
      ["portal:70:bad"]:{wcid:71,at:0}},
      portalDenials:{
        [a]:{at:8000,reason:"quest-required",guid:99,text:"private-data"},
        [b]:{at:5000,reason:"quest-expired"},
        ["portal:99:private-data"]:{at:5000,reason:"quest-expired"},
        ["portal:80:private-data"]:{at:4000,reason:"private-data"},
        ["portal:81:private-data"]:{at:10000,reason:"quest-required"}},
      discovery:{openings:{[a]:{at:4000,min:3},"portal:75:private-data":{at:1000,min:13,max:0}}},
      portals:{[b]:{wcid:66,cell:45,at:7000,visit:{paid:4,xp:730,risk:false,reason:"returned",
        duration:120000,inside:89000,baseline:290,from:"private-data"}},[d]:{wcid:99,at:4000,cell:13}}}));
  database.close();
  assert.deepEqual(readOutcomes(file,"portals"),{available:true,level:10,portals:[
    {wcid:65,ageSeconds:2,crossed:false,min:12,max:0,use:13,flags:32,advertised:456,requiresQuest:true,
      restrictionTag:993,noRecallOrTie:true,refusal:"quest-required",refusalAgeSeconds:1},
    {wcid:66,ageSeconds:3,crossed:true,quest:true,paid:4,xp:730,risk:false,result:"returned",
      tripSeconds:120,insideSeconds:89,combatXpPerMinute:365,outdoorXpPerMinute:290},
    {wcid:99,ageSeconds:4,refusal:"quest-expired",refusalAgeSeconds:4},
    {wcid:65,ageSeconds:6,crossed:false,advertised:21},
    {wcid:75,ageSeconds:8,earlierLevelCheck:true,min:13}
  ]});
  assert.throws(()=>readOutcomes(file,"unsupported"));
});

test("encounter report reads a single snapshot with no events, hides private data and expires old preferences",t=>{
  const dir=tempStudy(studyPath(studyRoot(),"encounters-"));
  t.after(()=>removeStudy(dir,{recursive:true,force:true}));
  const file=studyPath(dir,"campaign.sqlite");
  assert.throws(()=>readOutcomes(file));
  const {c,db,enter,pay,study}=arena();
  const target=enter();
  study.event(action({type:"damageTaken",attackerName:"Actor",damage:12}));
  study.event(action({type:"evadedAttacker",attackerName:"Actor"}));
  study.event(action({type:"damageDealt",defenderName:"Actor",damage:10}));
  study.event(action({type:"evadedTarget",defenderName:"Actor"}));
  study.event({kind:K.USE_FAILED,u32:0x402});
  pay(target);
  const database=new OutcomeDb(file);
  // A journal with only a campaign row cannot answer a historical scan.
  database.exec("CREATE TABLE campaign(config TEXT,memory TEXT)");
  database.prepare("INSERT INTO campaign VALUES(?,?)").run(JSON.stringify({variant:"player",label:"private-data"}),
    JSON.stringify({level:10,elapsed:c.now,encounters:db,other:"private-data"}));
  database.close();
  const report=readOutcomes(file);
  assert.equal(JSON.stringify(report).includes("private-data"),false);
  assert.equal(report.available,true);
  assert.equal(report.totals["out.melee"].contact,.5);
  assert.equal(report.totals["out.magic"].contact,null);
  assert.equal(report.totals["out.magic"].fizzle,1);
  const exposure=Object.entries(report.totals).find(([k])=>k.startsWith("in."))[1];
  assert.equal(exposure.meanHealthFraction,.3);
  assert.equal(exposure.meanMaxHealthFraction,.15);
  assert.equal(exposure.avoidance,.5);
  assert.equal(report.opponents.length,1);
  assert.equal(report.opponents[0].xpPerPaidSecond,150);
  assert.equal(report.opponents[0].xpPerFightSecond,150);
  const later=outcomeReport(db,10,c.now+3600000);
  assert.equal(later.opponents.length,0);
  assert.deepEqual(later.baselines,{});
  assert.deepEqual(later.totals,report.totals);
  assert.deepEqual(outcomeReport(null),{available:false});
});

test("repeated empty acknowledgements cool only that spell and item form, then a receipt restores it",()=>{
  const f=workshop();
  Object.assign(f.spell,{self:false,targets:2});
  const pick=()=>practiceChoice(f.book,f.h,f.items,f.known,f.stats,f.m.magic,f.c.now);
  for (let n=1;n<=2;n++) {
    f.stage(); f.advance();
    const p=f.m.pending;
    assert.equal(p.target,f.armor.guid);
    f.practice.event({kind:K.USE_DONE});
    f.c.now+=12500;
    assert.equal(f.practice.receipt(p,f.items),false);
    f.settle(false);
    const r=f.m.magic.spells[f.spell.id], tool=f.m.magic.tools[41];
    assert.equal(r.unverified[2].count,n);
    assert.equal(r.uncertain,n);
    assert.equal(r.success,0);
    assert.equal(r.fizzles,undefined);
    assert.equal(r.failStreak,undefined);
    assert.equal(r.next,f.c.now+60000);
    assert.equal(tool.failures,0);
    assert.equal(tool.uncertain,n);
    assert.equal(tool.spent,0);
    assert.equal(tool.metered,undefined);
    f.restore();
    f.c.now+=70000;
    assert.equal(pick(),undefined);
    f.c.now+=190000;
    f.restart();
  }
  const r=f.m.magic.spells[f.spell.id];
  assert.ok(r.blocked[2]>f.c.now);
  assert.equal(pick(),undefined);
  f.spell.targets|=1;
  assert.equal(pick().target.guid,f.weapon.guid);
  f.spell.targets=2;
  f.c.now=r.blocked[2]+1;
  f.stage(); f.advance();
  f.practice.event({kind:K.USE_DONE});
  f.effects.push({spellId:f.spell.id,casterGuid:33});
  assert.ok(f.practice.receipt(f.m.pending,f.items));
  f.settle();
  f.restore();
  assert.equal(r.unverified[2],undefined);
  assert.equal(r.success,1);
  assert.equal(r.forms[2],1);
});

test("real fizzles back off consecutively and a later success clears the streak",()=>{
  const f=workshop();
  for (const delay of [90000,180000,0,90000]) {
    f.stage(); f.advance();
    if (delay) f.practice.event({kind:K.USE_FAILED,u32:0x402});
    else {
      f.practice.event({kind:K.USE_DONE});
      f.effects.push({spellId:f.spell.id,casterGuid:33});
    }
    assert.equal(f.practice.receipt(f.m.pending,f.items),!delay);
    f.settle(!delay);
    const r=f.m.magic.spells[f.spell.id];
    assert.equal(r.next,f.c.now+(delay || 60000));
    assert.equal(r.unverified,undefined);
    if (!delay) assert.equal(r.failStreak,0);
    f.restore();
    f.effects.length=0;
    f.c.now+=300000;
  }
  assert.equal(f.m.magic.spells[f.spell.id].fizzles,3);
  assert.equal(f.m.magic.tools[41].failures,3);
});

test("only repeated silent losses in the same combat mode can delay an optional pull",()=>{
  for (const mode of ["silent","fresh","short","changed","expired","variable","win","hurt","evade","landed","miss","obstacle","danger"]) {
    const f=arena();
    for (let i=0;i<(mode==="short"?2:3);i++) {
      const row={guid:3,wcid:67,at:f.c.now};
      f.study.begin(); f.study.see(row,"actor"); f.study.track(row);
      if (i===0) {
        if (mode==="landed") f.study.event(action({type:"damageDealt",defenderName:"Actor",damage:2}));
        if (mode==="evade") f.study.event(action({type:"evadedAttacker",attackerName:"Actor"}));
        if (mode==="miss") f.study.event(line("Actor misses you."));
        if (mode==="obstacle") f.study.event(line("Your missile hits the wall."));
        if (mode==="hurt") f.study.event({kind:K.VITAL_HEALTH,u32:38,u32b:80,f32:40});
      }
      if (mode==="win" && i===0) f.pay(row);
      else {
        f.c.now+=2400;
        if (mode==="danger" && i===0) f.study.finish("retreats");
        else f.study.track(null);
      }
    }
    if (mode==="changed") f.combat.mode=4;
    if (mode==="expired") f.c.now+=30000;
    if (mode==="variable") f.c.memory.types={67:{variable:true}};
    const next={wcid:67,level:mode==="fresh"?10:undefined};
    assert.equal(f.study.silentAttempts(next),mode==="silent",mode);
    assert.equal(f.study.silentAttempts({wcid:657}),false);
    if (mode==="silent") {
      assert.equal(encounters(f.c).silentAttempts(next),true);
      f.c.now+=30000;
      assert.equal(f.study.silentAttempts(next),false);
    }
  }
});

function timedHunts(n=12,change=()=>{}) {
  const f=arena(),{c,combat,host,study,pay}=f;
  const objCellId=0x67030023;
  host.snap={pose:{objCellId}};
  const first={kind:"hunt",guid:3,wcid:130,objCellId,distance:29,score:61,level:10};
  const other={...first,wcid:131,guid:5,distance:36,score:59};
  for (let i=0;i<n;i++) {
    const slow=i%2===0;
    const g=c.goal={...first,wcid:slow?130:131,start:c.now,moving:true,distance:27+i%8*4};
    const actor={guid:g.guid,level:g.level,wcid:g.wcid,objCellId};
    change(g,actor);
    c.now+=Math.round(g.distance*120);
    study.track(actor);
    pay(actor,400,slow?7000:1200);
  }
  combat.locked=0;c.goal=undefined;
  return {...f,first,other};
}

test("matched outdoor hunt timing records a close alternative, decays and stays bounded",()=>{
  const {study,first,other,db,c}=timedHunts(130);
  const best=study.compare([first,other]);
  assert.equal(best,first);
  assert.equal(best.timing.suggested,true);
  assert.equal(best.timing.compared,1);
  assert.ok(best.timing.ms<best.timing.initial && best.timing.gainPct>=15);
  assert.ok(db.baselines[2].timing.n<=32);
  assert.ok(db.profiles["130/2"].timing.n<=16);
  const old=structuredClone(c.memory);
  c.now+=3600000;
  delete first.timing;
  assert.equal(study.compare([first,other]),first);
  assert.equal(first.timing,undefined);
  assert.deepEqual(c.memory,old);
});

test("time estimates cannot reopen vetoes, override tasks, or promote a worse matchup",()=>{
  for (const mode of ["threat","lock","indoors","risk","blocked","quest","entrance","task",
      "change","different","far","pay","weak","no level","forecast","mode","history","variable"]) {
    const {study,first,other,combat,host,db,c}=timedHunts();
    const choices=[first,other];
    if (mode==="threat") combat.underAttack=()=>true;
    if (mode==="lock") combat.locked=3;
    if (mode==="indoors") host.snap.pose.objCellId=0x51070100;
    if (mode==="risk") other.avoid=true;
    if (mode==="blocked") {other.key="test";c.memory.places={test:{streak:1}};}
    if (mode==="quest") first.objective=true;
    if (mode==="entrance") other.enter=true;
    if (mode==="task") choices.splice(1,0,{kind:"talk"});
    if (mode==="change") c.stats.level=20;
    if (mode==="different") other.level=9;
    if (mode==="far") other.score=49;
    if (mode==="pay") other.payoff=-10;
    if (mode==="weak") other.matchup=-2;
    if (mode==="no level") delete first.level;
    if (mode==="forecast") first.forecast={adjustment:7};
    if (mode==="mode") combat.mode=8;
    if (mode==="history") db.profiles["131/2"].timing.n=1;
    if (mode==="variable") c.memory.types={131:{variable:true}};
    assert.equal(study.compare(choices),first,mode);
    assert.ok(!first.timing?.suggested,mode);
  }
});

test("unpaid, indirect and interrupted pursuits do not teach a shortcut",()=>{
  for (const change of [g=>g.guid=4,g=>g.objective=true,g=>g.detours=1,g=>g.moving=false,
    g=>g.objCellId=0x77110140,(g,p)=>p.wcid=400,(g,p)=>p.objCellId=0x77110140]) {
    const {db}=timedHunts(2,change);
    assert.equal(db.baselines[2]?.timing,undefined);
  }
  const {study,c,db,first}=timedHunts(0);
  c.goal={...first,moving:true,start:c.now};
  c.now+=2100;
  study.track(first);
  c.now+=2300;study.kill(first.guid,1);
  assert.equal(db.baselines[2].timing,undefined);
  study.award({gain:300,wcid:first.wcid+1});
  assert.equal(db.baselines[2].timing,undefined);
  const few=timedHunts(11);
  assert.equal(few.study.compare([few.first,few.other]),few.first);
  assert.equal(few.first.timing,undefined);
});

test("an indoor chase without an exchange pauses that individual only at the same vantage point",()=>{
  for (const mode of ["silent","hit","room","moved","restart","other","expired"]) {
    const {study,c,host,enter,pay}=arena();
    pay(enter());
    const pose={objCellId:0x32050110,x:134,y:142,z:6};
    host.snap={pose};
    const actor={guid:74,wcid:781,level:10,objCellId:0x32050111};
    study.track(actor);
    if (mode==="hit") c.stats.vitals[1].current-=5;
    c.now+=3000;study.track(null);
    if (mode==="room") pose.objCellId++;
    if (mode==="moved") pose.x+=7;
    if (mode==="restart") study.reset();
    if (mode==="other") actor.guid++;
    if (mode==="expired") c.now+=30000;
    assert.equal(!!study.silentAttempts(actor),mode==="silent",mode);
    assert.equal(encounters(c).silentAttempts(actor),false);
  }
});

test("the skill report separates recorded balances, stale quotes and unresolved purchases",t=>{
  const dir=tempStudy(studyPath(studyRoot(),"skill-study-"));
  t.after(()=>removeStudy(dir,{recursive:true,force:true}));
  const file=studyPath(dir,"campaign.sqlite"),db=new OutcomeDb(file);
  t.after(()=>db.close());
  db.exec("CREATE TABLE campaign(config TEXT,memory TEXT); CREATE TABLE events(seq INTEGER PRIMARY KEY,type TEXT,data TEXT);"+
    "CREATE INDEX event_type ON events(type,seq)");
  const memory={elapsed:40000,metrics:{trained:1}};
  db.prepare("INSERT INTO campaign VALUES(?,?)").run(JSON.stringify({variant:"player"}),JSON.stringify(memory));
  const event=(type,p)=>db.prepare("INSERT INTO events(type,data) VALUES(?,?)").run(type,JSON.stringify(p));
  const read=()=>readOutcomes(file,"skills");
  assert.deepEqual(read(),{available:false});
  event("capabilities",{level:15,at:25000,known:0,credits:9,skills:[[805,1,0,3,0],[807,2,44,42,23]]});
  event("training-interest",{id:805,cost:6,at:27000,saving:false,player:"private"});
  event("training-wait",{reason:"credits",at:30000});
  const d=read();
  assert.equal(d.lastReportedCredits,9);
  assert.equal(d.sheetAgeSeconds,15);
  assert.equal(d.lastQuote.cost,6);
  assert.equal(d.lastWait.reason,"credits");
  event("training-wait",{reason:"price",at:31000});
  assert.deepEqual(read().lastWait,{reason:"price",ageSeconds:9});
  assert.equal(d.skills[1].training,"trained");
  assert.equal(d.skills[1].ranks,23);
  event("session",{});
  assert.equal(read().lastQuote,undefined);
  assert.equal(read().lastWait,undefined);
  const p={kind:"train",id:805,cost:6,sent:35000,player:"private"};
  for (const state of [{pending:p},{training:{awaiting:p}}]) {
    db.prepare("UPDATE campaign SET memory=?").run(JSON.stringify({...memory,...state}));
    const result=read();
    assert.equal(result.purchase.status,state.pending?"pending":"awaiting confirmation");
    assert.equal(result.confirmedPurchases,1);
    assert.ok(!JSON.stringify(result).includes("private"));
  }
  const training={returns:{"attributes:9":{n:8,gain:8,xp:800,links:{807:{n:8,gain:2,xp:800}}},
    "skills:805":{n:2,gain:0,xp:100}},samples:{magic:{id:807,base:40,at:37000,
      sources:{"private":[24,7,1230]}}},reviews:{magic:{id:807,spent:220,gain:2,before:{private:true},
        last:{at:37000,pairs:12,saved:14,budget:70,price:180}}}};
  db.prepare("UPDATE campaign SET memory=?").run(JSON.stringify({...memory,training}));
  const report=read();
  assert.equal(report.rankReturns[0].xpPerPoint,100);
  assert.equal(report.rankReturns[0].skills[0].xpPerPoint,400);
  assert.equal(report.rankReturns[0].skills[0].established,true);
  assert.equal(report.rankReturns[1].xpPerPoint,null);
  assert.equal(report.defences[0].observed.avoided,7);
  assert.equal(report.defences[0].lastComparison.matched,12);
  assert.equal(report.defences[0].lastComparison.savedPerThousand,14);
  assert.equal(report.defences[0].trial.xp,220);
  assert.ok(!JSON.stringify(report).includes("private"));
});

function castingComparison() {
  const f=workshop();
  const other={...f.wand,guid:51,wcid:41};
  f.items.push(other);
  f.known.get(f.wand.guid).conversion=.01;
  f.known.set(other.guid,{...other,flags:1,conversion:.03,requirements:[]});
  f.spell.power=11;
  f.spell.seconds=30;
  const first=f.m.magic.tools["41/0.01"]={attempts:80,success:80,failures:0,listed:560,spent:140};
  const second=f.m.magic.tools["41/0.03"]={attempts:2,success:1,failures:1,listed:7,spent:7};
  const cast=(debit,failure)=>{
    f.c.now+=60000;
    f.stage(); f.advance();
    const p=f.m.pending;
    const start=f.journal.filter(([kind])=>kind==="practice-start").at(-1)[1];
    assert.equal(p.modifier,start.modifier);
    if (debit) f.practice.event({kind:K.VITAL_MANA,u32:20-debit,f32:20});
    if (failure==="refused") f.practice.event({kind:K.USE_FAILED,u32:0x402});
    else f.practice.event({kind:K.USE_DONE});
    if (failure==="interrupted") p.interrupted=true;
    if (!failure) f.effects.push({spellId:p.id,casterGuid:33});
    assert.equal(f.practice.receipt(p),!failure);
    f.settle(!failure);
    f.effects.length=0;
    f.restore();
    assert.equal(other.equipMask,0);
    return start;
  };
  return {f,other,first,second,cast};
}

test("casting comparisons split existing practice, prefer measured cost and start over after training",()=>{
  const {f,first,second,cast}=castingComparison();
  assert.equal(castingTool(f.items,f.known,f.stats,f.m.magic.tools),f.wand);
  for (let i=0;i<4;i++) {
    assert.equal(cast(7).modifier,.03);
    assert.equal(cast(1).modifier,.01);
  }
  const observed=cast(2);
  assert.equal(observed.modifier,.01);
  assert.deepEqual(observed.comparison,{reason:"observed",attempts:4,measured:4,other:4});
  assert.equal(first.spent,146);
  assert.equal(second.spent,35);
  f.m.training={practice:{since:f.c.now}};
  f.restart();
  const fresh=cast(3);
  assert.equal(fresh.modifier,.03);
  assert.deepEqual(fresh.comparison,{reason:"sample",attempts:0,measured:0,other:0});
  assert.equal(cast(4).modifier,.01);
  f.spell.listed++;
  assert.equal(cast(3).comparison.measured,0);
  f.spell.listed--;
  f.spell.power++;
  assert.equal(cast(2).comparison.other,0);
  f.spell.power--;
  f.c.now+=7200001;
  assert.equal(cast(3).comparison.measured,0);
  assert.equal(f.actions.filter(([a])=>a==="cast").length,14);
});

test("casting comparisons defer a failed tool and never price uncertain or interrupted casts",()=>{
  const {f,second,cast}=castingComparison();
  assert.equal(cast(4,"uncertain").modifier,.03);
  const row=second.costs["9/11/7"];
  assert.equal(row.samples[0][1],null);
  f.c.now+=91000;
  assert.equal(cast(4).modifier,.01);
  assert.equal(cast(0,"refused").modifier,.03);
  f.c.now+=91000;
  const safer=cast(4);
  assert.equal(safer.modifier,.01);
  assert.equal(safer.comparison.reason,"defer");
  assert.equal(safer.comparison.other,0);
  assert.equal(row.samples[1][1],0);
  f.c.now+=610000;
  const before=JSON.stringify(f.m.magic.tools);
  cast(1,"interrupted");
  assert.equal(JSON.stringify(f.m.magic.tools),before);
});

test("casting comparisons bound history and keep appraised requirements and occupied hands",()=>{
  const {f,other,first,cast}=castingComparison();
  f.known.get(other.guid).requirements=[[7,0,f.stats.level+1]];
  for (let i=0;i<14;i++) {
    const r=cast(3);
    assert.equal(r.modifier,.01);
    assert.equal(r.comparison,undefined);
  }
  assert.equal(first.costs["9/11/7"].samples.length,12);
  for (let i=0;i<5;i++) {f.spell.power++; cast(4);}
  assert.equal(Object.keys(first.costs).length,4);
  assert.equal(first.costs["9/11/7"],undefined);
  f.stats.level++;
  f.wand.equipMask=0x1000000;
  f.c.now+=60000;
  assert.ok(f.begin());
  assert.equal(f.m.practice.tool.guid,f.wand.guid);
  assert.equal(f.journal.at(-1)[1].comparison,undefined);
});

test("casting comparisons exclude travel, unsent, late and pre-training receipts",()=>{
  const f=traveller(), alt={...f.wand,guid:44,wcid:42};
  f.items.push(alt);
  f.known.set(alt.guid,{...alt,flags:1,conversion:.07,requirements:[]});
  const familiar=f.m.magic.tools[41]={attempts:40,success:40,failures:0,listed:280,spent:90};
  const p=f.advanceToCast();
  assert.equal(p.tool,41);
  assert.equal(f.journal.at(-1)[1].comparison,undefined);
  f.practice.event({kind:K.USE_DONE});
  f.practice.event({kind:K.VITAL_MANA,u32:13,f32:20});
  f.practice.event({kind:K.TELEPORT_ARRIVED,u32:0x13370001});
  assert.ok(f.practice.receipt(p,f.items));
  f.settle(); f.restore();
  assert.equal(familiar.costs,undefined);
  for (const patch of [{sent:1},{sent:1e9},{unsent:true}]) {
    const w=workshop();
    w.m.training={practice:{since:5}};
    w.stage(); w.advance();
    Object.assign(w.m.pending,{debit:2},patch);
    w.settle();
    assert.equal(w.m.magic.tools[41].costs,undefined);
  }
});

test("aging keeps only classified fights and preserves costs per fight",()=>{
  for (const legacy of [false,true]) {
    const {c,db,study,enter,pay}=arena();
    for (let k=0;k<32;k++) {
      const actor=enter();
      study.event({kind:K.VITAL_STAMINA,u32:31,u32b:50,f32:41});
      if (k<27) pay(actor);
      else { c.now+=2000;study.finish(k===27?"deaths":k===28?"retreats":"lost"); }
    }
    const rows=[db.profiles["781/2"],db.baselines[2]];
    // Older saves can contain a denominator left over from an earlier
    // rounding step. It must not become a win or a new observation.
    if (legacy) for (const row of rows) row.v[4]--;
    const actor=enter();
    study.event({kind:K.VITAL_STAMINA,u32:31,u32b:50,f32:41});
    pay(actor);
    for (const row of rows) {
      const r=metrics(row);
      assert.equal(r.bouts,15);
      assert.equal(r.wins,14);
      assert.equal(r.paid,14);
      assert.equal(r.lost,1);
      assert.equal(r.ms,2000*r.bouts);
      assert.equal(r.stamina,200*r.bouts);
      assert.equal(r.xpPerSecond,150);
    }
    for(let i=0;i<128;i++) pay(enter());
    for (const row of rows) {
      const r=metrics(row);
      assert.equal(r.bouts,r.wins);
      assert.equal(r.bouts,r.paid);
      assert.equal(r.lost+r.deaths+r.retreats,0);
      assert.ok(r.bouts<=32);
    }
    assert.equal(db.bouts,161);
    assert.equal(db.paid,156);
    assert.equal(db.xp,156*300);
  }
});

test("an aged paid subset cannot outlast the fights that contain it",()=>{
  const {c,db,study,enter,pay}=arena();
  for (let i=0;i<30;i++) pay(enter(),300,30000);
  for (const result of ["lost","retreats"]) {
    enter(); c.now+=500; study.finish(result);
  }
  pay(enter(),300,500);
  const r=metrics(db.baselines[2]);
  assert.equal(r.paid,16);
  assert.equal(r.bouts,16);
  assert.equal(r.ms,r.paidMs);
  assert.equal(r.ms,450500);
});

function expiringPractice() {
  const f=workshop();
  f.spell.seconds=1000;
  f.c.now=1000000;
  const {id,category}=f.spell;
  const skill=f.m.magic.spells[id]={success:5,attempts:5,forms:{0:5},blocked:{},leadMs:60000};
  const effect=f.m.magic.effects[id+"/self"]={at:58000,until:1058000,seen:true};
  const row={spellId:id,casterGuid:33,family:category,isBeneficial:true,durationS:1000,remainingS:43};
  f.effects.push(row);
  return {f,skill,effect,row};
}

test("a familiar self effect can be renewed only in its observed window in a quiet moment",()=>{
  for (const mode of ["due","early","ally","missing owner","uncertain","permanent","short","cooldown","wrong",
      "family","stronger","unknown time","missing","inexperienced","unreliable","no delay","fresh loss",
      "too late","malformed"]) {
    const {f,skill,row,effect}=expiringPractice();
    if (mode==="early") row.remainingS=90;
    if (mode==="too late") {effect.until=1018000;row.remainingS=3;}
    if (mode==="malformed") f.effects.push(null);
    if (mode==="ally") row.casterGuid=70;
    if (mode==="missing owner") row.casterGuid=0;
    if (mode==="uncertain") effect.uncertain=true;
    if (mode==="permanent") row.permanent=true;
    if (mode==="short") row.durationS=240;
    if (mode==="cooldown") row.isCooldown=true;
    if (mode==="wrong") row.isBeneficial=false;
    if (mode==="family") row.spellId++;
    if (mode==="stronger") f.effects.push({...row,spellId:12,remainingS:140});
    if (mode==="unknown time") row.remainingS=NaN;
    if (mode==="missing") f.h.TryGetSelfEnchantments=()=>null;
    if (mode==="inexperienced") skill.success=skill.attempts=skill.forms[0]=2;
    if (mode==="unreliable") skill.attempts=7;
    if (mode==="no delay") delete skill.leadMs;
    if (mode==="fresh loss") f.effects.length=0;
    assert.equal(f.begin(),mode==="due",mode);
    if (mode==="due") {
      assert.equal(f.m.practice.renew,43);
      f.advance(false);
      f.restore();
      assert.equal(f.actions.some(a=>a[0]==="cast"),false);
    }
  }
});

test("early renewal requires a new effect or a direct receipt and cannot claim the old timer",()=>{
  for (const mode of ["renew","stale","other","no debit","changed","occupied","interrupted","expired","message"]) {
    const {f,row,skill}=expiringPractice();
    f.stage();
    if (mode==="changed") row.remainingS=980;
    if (mode==="occupied") f.effects.push({...row,spellId:2});
    if (mode==="expired") f.effects.length=0;
    f.advance(mode!=="interrupted");
    if (["changed","occupied","interrupted","expired"].includes(mode)) {
      assert.equal(f.m.pending?.kind,undefined,mode);
      f.restore();
      assert.equal(f.actions.some(a=>a[0]==="cast"),false,mode);
      continue;
    }
    const p=f.m.pending;
    assert.equal(p.renew,43,mode);
    f.practice.event({kind:K.USE_DONE});
    if (mode!=="no debit") f.practice.event({kind:K.VITAL_MANA,u32:16,f32:20});
    assert.equal(f.practice.receipt(p),false,mode);
    if (mode==="other") row.casterGuid=55;
    if (mode==="message") f.practice.event({kind:K.CHAT_RECEIVED,u32b:0,text:"You cast Synthetic ability on yourself."});
    if (!["message","stale"].includes(mode)) row.remainingS=998;
    f.c.now+=1800;
    const valid=mode==="renew" || mode==="message";
    assert.equal(f.practice.receipt(p),valid,mode);
    f.settle(valid);
    f.restore();
    assert.equal(skill.success,valid?6:5,mode);
    assert.equal(f.m.magic.effects[f.spell.id+"/self"].uncertain,undefined);
    assert.equal(f.m.magic.effects[f.spell.id+"/self"].until>1500000,valid,mode);
    assert.equal(f.begin(),false);
  }
});


test("only a measured delay following a confirmed self effect teaches a bounded renewal lead",()=>{
  for (const mode of ["first","late","long","uncertain","rejected","equipment"]) {
    const f=workshop(), {spell,m}=f;
    f.c.now=800000;
    const k=spell.id+(mode==="equipment"?"/50":"/self");
    if (mode==="equipment") Object.assign(spell,{self:false,targets:2});
    if (mode!=="first") m.magic.effects[k]={at:550000,until:mode==="long"?600000:799000,
      uncertain:mode==="uncertain"};
    f.stage(); f.advance();
    f.effects.push({spellId:spell.id,casterGuid:33});
    f.practice.event({kind:K.USE_DONE});
    if (mode==="rejected") f.practice.event({kind:K.USE_FAILED,u32:0x402});
    assert.equal(f.practice.receipt(m.pending),mode!=="rejected");
    f.settle(mode!=="rejected");
    const r=m.magic.spells[spell.id];
    assert.equal(r.leadMs,mode==="late"?18000:mode==="long"?24000:undefined,mode);
    f.restore();
  }
});

test("an early disappearance requires two usable self readings and a new check at release",()=>{
  for (const mode of ["confirmed","returned","expired evidence","restart","unavailable","not seen","uncertain","ally","family"]) {
    const {f,effect,row}=expiringPractice();
    effect.until=1800000;
    f.effects.length=0;
    if (mode==="not seen") delete effect.seen;
    if (mode==="uncertain") effect.uncertain=true;
    assert.equal(f.begin(),false,mode);
    if (mode==="restart") f.restart();
    if (mode==="expired evidence") f.c.now+=30000;
    if (mode==="unavailable") {
      f.h.TryGetSelfEnchantments=()=>null;
      assert.equal(f.begin(),false);
      f.h.TryGetSelfEnchantments=()=>f.effects;
    }
    if (mode==="returned") f.effects.push(row);
    if (!["confirmed","ally","family"].includes(mode)) {
      assert.equal(f.begin(),false,mode);
      continue;
    }
    f.stage();
    assert.equal(f.m.practice.lost,true);
    if (mode==="ally") f.effects.push({...row,casterGuid:44});
    if (mode==="family") f.effects.push({...row,spellId:412});
    f.advance();
    assert.equal(f.m.pending?.kind,mode==="confirmed"?"cast":undefined,mode);
    if (mode==="confirmed") {
      f.effects.push(row);
      f.practice.event({kind:K.USE_DONE});
      assert.ok(f.practice.receipt(f.m.pending));
      f.settle();
    }
    f.restore();
    assert.equal(f.m.magic.spells[f.spell.id].leadMs,60000);
  }
});

test("a cast message followed by an old countdown cannot manufacture an early loss",()=>{
  for (const updated of [false,true]) {
    const {f,row,effect,skill}=expiringPractice();
    skill.leadMs=150000;
    row.durationS=f.spell.seconds=1800;
    row.remainingS=130;
    effect.until=1145000;
    f.stage();
    f.advance();
    f.practice.event({kind:K.USE_DONE});
    f.practice.event({kind:K.CHAT_RECEIVED,u32b:0,text:"You cast Synthetic ability on yourself."});
    assert.ok(f.practice.receipt(f.m.pending));
    f.settle();
    f.restore();
    f.c.now=skill.next;
    row.remainingS=updated?1725:54;
    assert.equal(f.begin(),false);
    f.effects.length=0;
    f.c.now+=60000;
    assert.equal(f.begin(),false);
    assert.equal(f.begin(),updated);
  }
});

function restorativePractice() {
  const f=workshop();
  const {stats,spell,c,practice,items,known,advance,settle,m}=f;
  Object.assign(stats.vitals,{1:{current:100,max:100},3:{current:51,max:100}});
  Object.assign(spell,{kind:3,seconds:0});
  c.now=16000;
  const tryCare=()=>practice.replenish(items,known);
  const prepare=()=>{
    assert.ok(tryCare());
    advance(); assert.equal(m.pending.step,"stow");settle();
    advance(); assert.equal(m.pending.step,"ready");settle();
    advance(); assert.equal(f.state.mode,8);
  };
  const cast=()=>{
    prepare();
    advance(); assert.equal(m.pending.kind,"cast");
    assert.equal(m.pending.target,33);
  };
  const debit=()=>practice.event({kind:K.VITAL_MANA,u32:16,u32b:20,f32:20});
  const report=(axis="stamina",name="Synthetic ability",points=22,channel=7)=>
    practice.event({kind:K.CHAT_RECEIVED,u32:channel,u32b:7,
      text:"You cast "+name+" and restore "+points+" points of your "+axis+"."});
  const increase=(slot=3,points=22)=>{
    const v=stats.vitals[slot], old=v.current;
    v.current+=points;
    practice.event({kind:slot===1?K.VITAL_HEALTH:K.VITAL_STAMINA,f32:old,u32:v.current,u32b:v.max});
  };
  return {...f,tryCare,prepare,cast,debit,report,increase};
}

test("direct care needs a real shortfall and a live affordable beneficial self boost",()=>{
  for (const mode of ["transfer","enchantment","group","other","harm","no price","price","reserve","full",
      "critical","low","timed","forgotten","pending","cooldown","unknown","unseen","no wand"]) {
    const f=restorativePractice(), {spell,stats,m}=f, pools=stats.vitals;
    if (mode==="transfer") spell.kind=4;
    if (mode==="enchantment") spell.kind=1;
    if (mode==="group") spell.kind=11;
    if (mode==="other") spell.self=false;
    if (mode==="harm") spell.beneficial=false;
    if (mode==="no price") spell.listed=null;
    if (mode==="price") spell.listed=17;
    if (mode==="reserve") pools[5].current=10;
    if (mode==="full") pools[3].current=100;
    if (mode==="critical") pools[1].current=72;
    if (mode==="low") pools[3].current=41;
    if (mode==="timed") spell.seconds=25;
    if (mode==="forgotten") f.h.TryGetKnownSpells=()=>[];
    if (mode==="pending") m.pending={kind:"heal"};
    if (mode==="cooldown") m.magic.next=25000;
    if (mode==="unknown") delete pools[1].max;
    if (mode==="unseen") f.book.entries.clear();
    if (mode==="no wand") f.known.delete(f.wand.guid);
    assert.equal(f.tryCare(),false,mode);
    assert.equal(m.practice,undefined,mode);
    assert.deepEqual(f.actions,[],mode);
  }
});

test("direct care learns the measured vital, points and mana from its own cast and restores the original weapon",()=>{
  for (const axis of ["health","stamina"]) {
    const f=restorativePractice(), {stats,m,practice,c,spell}=f;
    if (axis==="health") Object.assign(stats.vitals[1],{current:80,max:100});
    f.cast();
    const slot=axis==="health"?1:3, n=slot===1?15:22;
    assert.equal(m.pending.boost,slot);
    if (slot===1) f.report(axis,undefined,n);
    f.debit(); f.increase(slot,n);
    assert.equal(practice.receipt(m.pending),false);
    if (slot===3) f.report();
    c.now+=1600;
    assert.ok(practice.receipt(m.pending));
    f.settle(); f.restore();
    const r=m.magic.spells[spell.id];
    assert.deepEqual(r.restored,{vital:slot,points:n,samples:1});
    assert.equal(r.paidMana,4);
    assert.equal(r.success,1);
    assert.deepEqual(m.magic.effects,{});
    assert.equal(f.state.claim,null);
    c.now+=61000;
    stats.vitals[1].current=slot===1?100:85;
    stats.vitals[3].current=slot===1?53:100;
    assert.ok(!f.tryCare(),"another shortfall is not a reason to repeat");
    c.now+=6000;
    stats.vitals[slot].current=slot===1?85:40;
    assert.ok(f.tryCare());
    assert.equal(m.practice.boost,slot);
  }
});

test("direct care ignores generic acknowledgements, passive recovery and unmatched spell receipts",()=>{
  for (const mode of ["silent","no debit","no rise","stale sheet","wrong gain","other","transfer","channel",
      "negative","refused","lost claim","late","changed player","wrong line","different pool","foreign effect"]) {
    const f=restorativePractice(), {m,practice,state,c,stats}=f;
    f.cast();
    const p=m.pending;
    if (mode==="lost claim") state.claim="outside";
    if (mode==="changed player") f.h.GetPlayerId=()=>44;
    if (mode==="late") c.now+=13000;
    if (mode!=="no debit") f.debit();
    if (mode!=="no rise") f.increase(3,mode==="wrong gain"?5:22);
    else stats.vitals[3].current+=22;
    if (mode==="stale sheet") stats.vitals[3].current=51;
    practice.event({kind:K.USE_DONE});
    if (mode==="foreign effect") f.effects.push({spellId:p.id,casterGuid:33,isBeneficial:true});
    if (mode==="wrong line" || mode==="transfer") practice.event({kind:K.CHAT_RECEIVED,u32:7,u32b:7,
      text:mode==="wrong line"?"You cast Synthetic ability on yourself.":
        "You cast Synthetic ability on yourself and lose 20 points of health and also gain 22 points of stamina"});
    else if (!["silent","foreign effect"].includes(mode))
      f.report(mode==="different pool"?"health":"stamina",mode==="other"?"Not yours":undefined,
        mode==="negative"?-22:22,mode==="channel"?3:7);
    if (mode==="refused") practice.event({kind:K.USE_FAILED,u32:0x402});
    c.now+=2000;
    assert.ok(!practice.receipt(p),mode);
    f.settle(false); f.restore();
    assert.equal(m.magic.spells[p.id].restored,undefined);
    assert.equal(m.magic.spells[p.id].success,0);
    assert.deepEqual(m.magic.effects,{});
    assert.ok(m.magic.spells[p.id].next>c.now);
  }
});

test("direct care rechecks the spell, resources and safety before committing the cast",()=>{
  for (const mode of ["healthy","forgotten","pressure","mana","changed","gear"]) {
    const f=restorativePractice();
    f.prepare();
    if (mode==="healthy") f.stats.vitals[3].current=90;
    if (mode==="forgotten") f.h.TryGetKnownSpells=()=>[];
    if (mode==="mana") f.stats.vitals[5].current=5;
    if (mode==="changed") f.spell.beneficial=false;
    if (mode==="gear") f.known.delete(f.wand.guid);
    f.advance(mode!=="pressure");
    assert.equal(f.m.practice.returning,true,mode);
    f.restore();
    assert.ok(!f.actions.some(([k])=>k==="cast"),mode);
  }
});

test("direct care prefers a reliable useful gain per observed mana after conservation",()=>{
  const f=restorativePractice(), a=f.spell, b={...a,id:93026,listed:12};
  f.book.entries.set(b.id,b);
  const record=(price,points,uses=5)=>({forms:{},blocked:{},attempts:5,success:uses,paidSamples:uses,
    paidMana:price*uses,restored:{vital:3,points:points*uses,samples:uses}});
  f.m.magic.spells[a.id]=record(7,28);
  f.m.magic.spells[b.id]=record(3,20);
  assert.ok(f.tryCare());
  assert.equal(f.m.practice.id,b.id);
  const g=restorativePractice();
  g.book.entries.set(b.id,b);
  g.m.magic.spells[a.id]=record(7,28);
  g.m.magic.spells[b.id]=record(3,20,1);
  assert.ok(g.tryCare());
  assert.equal(g.m.practice.id,a.id);
});
