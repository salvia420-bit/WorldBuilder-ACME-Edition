import test from "node:test";
import assert from "node:assert/strict";
import {RynthBuffLoop} from "../rynth/buff_loop.js";
import {RynthRouter} from "../rynth/router.js";
import {freshMemory} from "../rynth/cybernetic/memory.js";
import {installController} from "../rynth/cybernetic/controller.js";
import {Execution,executionOptions} from "../rynth/cybernetic/execution.js";
import {transactions} from "../rynth/cybernetic/actions.js";
import {goals,prepareScout} from "../rynth/cybernetic/planner.js";
import {ClientEventKind as K} from "../scene3d/client_event_kinds.js";
import {worldX,worldY,worldToOutdoorCell} from "../rynth/nav_frame.js";
import {RynthBotKernel} from "../rynth/kernel.js";

test("cast readiness uses the resolved tier, family deadline and actual expiry",t=>{
  let time=10000;
  t.mock.method(Date,"now",()=>time);
  const loop=new RynthBuffLoop({s:{}},[1612],{log(){}});
  loop.desired=[1611];
  loop.parkedUntil.set(1612,time+120000);
  loop._rejectParkedUntil.set(154,time+1000);
  assert.equal(loop.castReadiness(1612,154).reason,"family-park");
  time+=1000;
  assert.equal(loop.castReadiness(1612,154).parked,false);
  loop.parkedUntil.set(1611,time+5000);
  assert.equal(loop.castReadiness(1612,154).reason,"spell-park");
  time+=5001;
  assert.equal(loop.castReadiness(1612,154).parked,false);
  assert.ok(loop.parkedUntil.has(1611));
});

const start={objCellId:0x32d90001,x:74,y:75,z:52};
function walking(t,flags={},real=false,inventory=[],research) {
  let time=5000;
  t.mock.method(Date,"now",()=>time);
  const calls=[],listeners=[];
  const stats={level:7,totalXp:500,skills:{},attributes:{},vitals:{
    1:{current:100,max:100},3:{current:120,max:120},5:{current:100,max:100}}};
  const combat={kills:0,looted:0,locked:0,underAttack:()=>false};
  let event;
  const host={onEvent(fn){event=fn;},onTick(fn){listeners.push(fn);},snap:{pose:{...start},combatMode:1},
    IsPlayerReady:()=>true, TryGetPlayerStats:()=>stats,TryGetPlayerInventory:()=>structuredClone(inventory),NearbyGuids:()=>[],
    TryGetPlayerPose:()=>host.snap.pose,TryGetPackRoom:()=>null,TryGetPackRoomCached:()=>null,nearbyRangeM:80,
    MoveToPosition(...args){calls.push(["move",time,...args]);return true;},
    StopCompletely(){calls.push(["stop",time]);}};
  const router=new RynthRouter(host,{log(){}});
  const kernel=real ? new RynthBotKernel(host,{combat,aux:{slots:[]}},{log(){}}) :
    {status:combat,aux:{slots:[]},action:"Progression"};
  const bot={host,combat,router,kernel,movementClaimed:()=>["WALK","PORTAL"].includes(router.state)};
  const memory=freshMemory(117);
  memory.quests.earlyExit=true;
  let threat=false;
  host.onTick(()=>router.tick());
  if (real) {
    combat._scanTargets=()=>threat?[{}]:[];
    combat.tick=()=>calls.push(["combat",time]);
    kernel.start();
  } else host.onTick(()=>{if (!kernel.operatorHeld) kernel.aux.slots[0]?.tick({threat});});
  const controller=installController(bot,{memory,research,learning:research && "active",
    execution:{timing:true,handoff:true,prepare:true,
    recovery:true,metrics:true,...flags},monotonic:()=>time});
  function tick(ms=100) { time+=ms; for (const fn of listeners) fn(); }
  tick();
  tick();
  const goal=controller.goal;
  assert.equal(goal?.kind,"scout",goal ? goal.kind :
    JSON.stringify(controller.sample().events.filter(e=>e.type==="error")));
  function advance(fraction) {
    const a=start,b=goal;
    const dx=b.x-a.x,dy=b.y-a.y;
    host.snap.pose={...a,x:a.x+dx*fraction,y:a.y+dy*fraction};
    tick();
  }
  return {controller,host,bot,router,kernel,combat,memory,goal,calls,advance,tick,event,alert(){threat=true;}};
}

test("a scout crosses an outdoor goal boundary on one heartbeat without stop or double learning",t=>{
  const f=walking(t);
  const seed=f.memory.seed;
  for (let i=1;i<=9;i++) f.advance(i/10);
  assert.equal(f.memory.seed,seed);
  f.advance(.98);
  assert.deepEqual(f.calls.map(a=>a[0]),["move","move"]);
  assert.notEqual(f.controller.goal.key,f.goal.key);
  const sample=f.controller.sample();
  assert.equal(sample.events.filter(e=>e.type==="decision").length,2);
  assert.equal(sample.events.filter(e=>e.type==="outcome").length,1);
  assert.equal(sample.execution.counts.handoffs,1);
  assert.equal(sample.execution.counts.prepared,1);
  assert.equal(f.memory.places[f.goal.key].success,1);
});

for (const block of ["threat","pending","cast","hold","ownership","danger","fatigue","death","loot",
    "contact","disabled","rejected","portal","health","stamina","unready"]) {
  test("ordinary arrival must stop on "+block,t=>{
    const f=walking(t,{handoff:block!=="disabled"});
    for (let i=1;i<=9;i++) f.advance(i/10);
    const old=f.memory.seed;
    switch (block) {
      case "threat": f.alert(); break;
      case "pending": f.memory.pending={kind:"sell",key:"shop",sent:true,at:800}; break;
      case "cast": f.host.snap.castBusy=true; break;
      case "hold": f.kernel.operatorHeld=true;break;
      case "ownership": f.bot.movementClaimed=()=>true;break;
      case "danger": f.memory.danger={until:50000}; break;
      case "fatigue": f.memory.fatigue={}; break;
      case "health": f.controller.stats.vitals[1].current=33; break;
      case "stamina": f.controller.stats.vitals[3].current=10; break;
      case "unready": f.host.IsPlayerReady=()=>false; break;
      case "death": f.memory.recoveringSince=100; break;
      case "loot": f.combat.kills++; break;
      case "contact": Object.assign(f.host,{NearbyGuids:()=>[9],ObjectIsPlayer:()=>false,
        TryGetObjectPosition:()=>f.host.snap.pose,TryGetObjectDescFlags:()=>0x1000,
        TryGetObjectName:()=>"door",TryGetObjectWcid:()=>1});break;
      case "portal": f.host.IsPortalSpaceActive=()=>true; break;
      case "rejected": f.host.MoveToPosition=()=>false;break;
    }
    f.advance(.98);
    assert.deepEqual(f.calls.map(a=>a[0]),["move","stop"]);
    assert.ok(!f.router.pendingStop);
    if (block!=="rejected") assert.equal(f.memory.seed,old);
    assert.ok(!f.controller.sample().events.some(e=>e.type==="error"));
  });
}

test("an outdoor journey can continue without speculation and without diagnostics",t=>{
  const f=walking(t,{prepare:false,metrics:false});
  f.goal.journey="here";
  for (let i=1;i<=10;i++) f.advance(i/10);
  assert.deepEqual(f.calls.map(a=>a[0]),["move","move"]);
  assert.equal(f.controller.sample().execution,undefined);
});

test("a veto clears preparation and waits for a fresh scan before resuming",t=>{
  const f=walking(t);
  for (let i=1;i<=9;i++) f.advance(i/10);
  assert.ok(f.controller.execution.intent);
  f.host.snap.busy=true;
  f.advance(.98);
  f.host.snap.busy=false;
  assert.equal(f.controller.execution.intent,null);
  f.tick(300);
  assert.equal(f.controller.goal,f.goal);
  assert.deepEqual(f.calls.map(a=>a[0]),["move","stop"]);
  f.tick(100);
  f.tick(100);
  f.tick(300);
  assert.notEqual(f.controller.goal,f.goal);
  assert.deepEqual(f.calls.map(a=>a[0]),["move","stop","move"]);
});

test("active learning settles one experiment per scout with the real kernel",t=>{
  const f=walking(t,{},true,[],{grounds:[],offers:[],contracts:[],evidence:[],listed:{},
    supplies:[],creatureLevels:{},suppliers:[]});
  for (let i=1;i<=10;i++) f.advance(i/10);
  const {events,execution}=f.controller.sample();
  assert.deepEqual(events.filter(e=>e.type==="error"),[]);
  assert.equal(execution.counts.handoffs,1);
  assert.equal(events.filter(e=>e.type==="experiment").length,2);
  assert.equal(events.filter(e=>e.type==="experiment-result").length,1);
  assert.deepEqual(f.calls.map(a=>a[0]),["move","move"]);
});

test("an exception during replacement releases movement immediately",()=>{
  const calls=[];
  const h={TryGetPlayerPose:()=>start,StopCompletely:()=>calls.push("stop"),MoveToPosition:()=>calls.push("walk")};
  const r=new RynthRouter(h,{log(){}});
  const leg={...start,lb:start.objCellId};
  r.follow([leg],{continuous:true});
  r.tick();
  h.MoveToPosition=()=>{throw Error("unavailable");};
  assert.throws(()=>r.follow([leg],{continuous:true,previous:r.route}),/unavailable/);
  assert.equal(r.state,"FAILED");
  assert.equal(r.pendingStop,null);
  assert.deepEqual(calls,["walk","stop"]);
});

test("a queued stop expires even if the kernel never runs",()=>{
  const calls=[];
  const h={TryGetPlayerPose:()=>start,StopCompletely:()=>calls.push("stop"),MoveToPosition:()=>calls.push("walk")};
  const r=new RynthRouter(h,{log(){}});
  r.follow([{...start,lb:start.objCellId}],{continuous:true});
  r.tick();
  assert.equal(r.pendingStop,r.route);
  r.tick();r.tick();
  assert.deepEqual(calls,["walk","stop"]);
});

test("a late continuation cannot take ownership from a new route",()=>{
  const calls=[];
  const h={TryGetPlayerPose:()=>start,StopCompletely:()=>calls.push("stop"),MoveToPosition:()=>calls.push("walk")};
  const r=new RynthRouter(h,{log(){}});
  const leg={...start,lb:start.objCellId};
  r.follow([leg],{continuous:true});
  r.tick();
  r.follow([leg],{continuous:true,previous:[leg]});
  assert.deepEqual(calls,["walk","stop","walk"]);
  r.cancel();
  assert.equal(r.state,"IDLE");
  assert.equal(r.pendingStop,null);
});

test("speculative bearings never change RNG, scores or committed selection",()=>{
  const m=freshMemory(87);
  m.quests.earlyExit=true;
  const before=structuredClone(m);
  const preview=prepareScout(start,m);
  assert.deepEqual(m,before);
  const input={pose:{...start,x:start.x+2},live:[],atlas:[],items:[],adaptive:true,
    stats:{vitals:{1:{current:100,max:100}},level:4}};
  assert.deepEqual(goals({...input,memory:m,preview}),goals({...input,memory:before}));
  assert.deepEqual(m,before);
  assert.deepEqual(goals({...input,memory:m,preview}),goals({...input,memory:before}));
});

test("one dispatch per frame on a monotonic deadline independent of held played time",()=>{
  let now=1000;
  const f=new Execution(executionOptions(),()=>now);
  assert.equal(f.dispatch(),true);
  assert.equal(f.dispatch(true),false);
  now+=200; f.heartbeat("moving",start,true);
  assert.equal(f.dispatch(),false);
  now+=50; f.heartbeat("moving",start,true);
  assert.equal(f.dispatch(),true);
  now+=50; f.heartbeat("moving",start,true);
  f.wake();
  assert.equal(f.dispatch(),true);
  f.heartbeat(null);
  now+=50000; f.heartbeat("ready",start,false);
  for(let i=0;i<14;i++) {now+=100; f.heartbeat("ready",start,false);}
  const sample=f.snapshot();
  assert.equal(sample.time.moving,100);
  assert.equal(sample.time.ready,1400);
  assert.equal(sample.counts.starvations,1);
  assert.equal(sample.counts.stillMs,1500);
  assert.equal(sample.counts.walkStillMs,100);
  assert.equal(sample.counts.gapMs,undefined);
  assert.ok(!Object.values(executionOptions("all")).some(Boolean));
  assert.equal(executionOptions("timing,metrics").handoff,true);
  assert.throws(()=>executionOptions("mistake"),/Unknown execution/);
});

test("repeated A-B-A-B stops on XP, changes of work or suspension",()=>{
  const f=new Execution(executionOptions());
  for (const end of ["gain","break","hold","cycle"]) {
    f.reset();
    for(const key of ["A","B","A"]) assert.equal(f.visit(key,0,10),undefined);
    if (end==="break") f.visit(null,1,10);
    if (end==="hold") f.heartbeat(null);
    assert.equal(f.visit("B",2,end==="gain"?11:10),end==="cycle"?"A":undefined);
  }
});

test("equipment transaction never overlaps, backs off repeated failures and releases its token on errors",()=>{
  let issued=0,claimed=0;
  const host={snap:{},tryClaimItemAction:()=>++claimed===1,releaseItemAction:()=>--claimed,
    SetWielded(){issued++;return true;}};
  const c={bot:{host},memory:freshMemory(1),now:0,stats:{},execution:new Execution(executionOptions()),emit(){}};
  const tx=transactions(c),order={kind:"equip",key:"equip:1",mask:1,item:31};
  for(let i=0;i<2;i++) {
    assert.equal(tx.issue(order),true);
    assert.equal(tx.issue(order),false);
    c.now+=100;tx.reconcile(start,[]);
    assert.ok(c.memory.pending);
    c.now+=8000;tx.reconcile(start,[]);
    assert.equal(claimed,0);
    assert.equal(tx.issue(order),false);
    c.now+=16000;
  }
  assert.equal(issued,2);
  assert.equal(c.execution.counts.repeatedOrders,1);
  assert.equal(tx.eligible(order),false);
  assert.equal(tx.eligible({...order,item:42}),true);
  c.now+=60000;
  host.SetWielded=()=>{throw Error("invalid host");};
  assert.throws(()=>tx.issue(order),/invalid host/);
  assert.equal(claimed,0);
});

test("only a verified isolated equipment change releases the order before a sheet observation",t=>{
  const inventory=[{guid:22,wcid:908,equipMask:0}];
  const f=walking(t,{},false,inventory);
  let releases=0;
  f.host.releaseItemAction=()=>releases++;
  f.memory.pending={sent:true,at:f.memory.elapsed,key:"equipment",kind:"equip",mask:2,item:22,wcid:908};
  f.event({kind:K.USE_DONE});f.tick();
  f.event({kind:K.INVENTORY_UPDATED});f.tick();
  assert.ok(f.memory.pending);
  inventory[0].equipMask=2;
  f.event({kind:K.ENTITY_ATTACHED});f.tick();
  assert.equal(f.memory.pending,null);
  assert.equal(releases,1);
  assert.equal(f.memory.elapsed,0);
  const snapshot=f.controller.sample();
  assert.equal(snapshot.execution.counts.earlyReceipts,1);
  assert.equal(snapshot.events.filter(e=>e.type==="confirmed").length,1);
  f.tick(1000);
  assert.equal(releases,1);
});

test("real kernel preempts a queued handoff before combat and never stops the incoming mover",t=>{
  const f=walking(t,{},true);
  for (let i=1;i<=9;i++) f.advance(i/10);
  f.alert();
  f.advance(.98);
  assert.deepEqual(f.calls.map(a=>a[0]),["move","stop","combat"]);
  assert.equal(f.controller.execution.intent,null);
  assert.equal(f.kernel.action,"Combat");
});

test("real kernel operator stop clears all provisional work until explicitly resumed",t=>{
  const f=walking(t,{},true);
  for (let i=1;i<=9;i++) f.advance(i/10);
  assert.ok(f.controller.execution.intent);
  f.kernel.holdForOperator();
  f.tick(2000);
  f.kernel.start();
  f.tick(1000);
  assert.equal(f.controller.execution.intent,null);
  assert.equal(f.kernel.running,false);
  assert.deepEqual(f.calls.map(a=>a[0]),["move","stop"]);
});

test("100 outdoor crossings use one decision and command per arrival across landblocks",t=>{
  const f=walking(t,{},true);
  let seams=0;
  for (let i=0;i<100;i++) {
    const a=f.host.snap.pose, b=f.controller.goal;
    const ax=worldX(a.objCellId,a.x),ay=worldY(a.objCellId,a.y);
    const dx=worldX(b.objCellId,b.x)-ax,dy=worldY(b.objCellId,b.y)-ay;
    if ((a.objCellId>>>16)!==(b.objCellId>>>16)) seams++;
    for (let j=1;j<=48;j++) {
      const p=worldToOutdoorCell(ax+dx*j/48,ay+dy*j/48,a.z);
      f.host.snap.pose={...p,objCellId:p.lb};
      f.tick();
      if (f.controller.goal!==b) break;
    }
    assert.equal(f.calls.length,i+2);
    assert.equal(f.calls.at(-1)[0],"move");
    assert.ok(f.controller.goal);
  }
  assert.ok(seams>0);
  const s=f.controller.sample();
  assert.equal(s.execution.counts.handoffs,100);
  assert.equal(s.execution.hist.handoff[0],100);
  assert.equal(s.execution.hist.scoutGap[0],100);
  assert.equal(s.events.filter(e=>e.type==="outcome").length,100);
  assert.equal(s.events.filter(e=>e.type==="decision").length,101);
  assert.equal(s.events.filter(e=>e.type==="error").length,0);
});
