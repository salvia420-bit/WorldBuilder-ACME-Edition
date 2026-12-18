import test from "node:test";
import assert from "node:assert/strict";
import { freshMemory } from "../rynth/cybernetic/memory.js";
import { confirmed, transactions } from "../rynth/cybernetic/actions.js";
import { canDeliver, delivery, expectedNote, focusNote, recordTrophy, trophyChoices, trophyFor, trophyGoal,
  observeTrophyKill, trophyLoot, trophySlots } from "../rynth/cybernetic/trophies.js";
import { trophyTown } from "../rynth/cybernetic/dungeons.js";
import { movingErrand } from "../rynth/cybernetic/resupply.js";
import { roomPressure } from "../rynth/cybernetic/rooms.js";
import { worldX,worldY } from "../rynth/nav_frame.js";
import { edgeKey } from "../rynth/indoor_router.js";

const point={objCellId:42139929,x:70,y:-130,z:-18};
const landing={objCellId:397541418,x:132.62,y:25.8,z:0};
const local={objCellId:247070755,x:118.52,y:52.62,z:2.2,wcid:42852};
const npc={wcid:10842,name:"Behdo Yii",objCellId:397541666,x:62.07,y:84.84,z:46.01};
const source={lb:643,wcid:10844,name:"Gardener Pincer",source:11726,creature:"Olthoi Gardener",
  level:30,npc,town:"Redspire",gate:42836,xp:750000,rewards:4,cooldownMs:72000000,points:[point]};
const site={lb:643,population:[{wcid:11726,level:30}]};
const item={guid:101,wcid:10844,name:source.name,equipMask:0,validLocations:0,
  itemType:128,stackSize:1,attuned:1,bonded:1};
const target={...npc,kind:"other",guid:102};
const items=[item,{guid:103,wcid:273}];

function lab() {
  const memory=freshMemory(1), events=[], sent=[];
  memory.elapsed=40000;
  memory.loot={[item.guid]:item.wcid};
  memory.dungeons={open:{phase:"inside",entry:30000,cells:{},lb:643,trophy:10844},sites:{}};
  const pack={free:5,mainFree:2,kitUses:9,burdenPercent:95};
  const town={name:"Redspire",landing,gate:{wcid:42836},grounds:[]};
  const host={CanUseObject:id=>id===102,snap:{},tryClaimItemAction:()=>true,releaseItemAction:()=>{},
    GiveObject:(...args)=>{sent.push(args);return true;}};
  const c={memory,now:memory.elapsed,pack:()=>pack,emit:(type,e)=>events.push({type,...e}),
    stats:{level:30,totalXp:6000000,vitals:{1:{current:150,max:150},3:{current:200,max:210}}},
    research:{trophies:[source],dungeons:{network:{lb:7,gates:[local],towns:[town]}}},
    bot:{combat:{locked:false},host},finish:()=>{}};
  return {c,m:memory,pack,events,sent,town};
}

function pickup() {
  const l=lab(), {c,m,pack}=l;
  assert.ok(recordTrophy(c,point,item));
  assert.equal(m.dungeons.open.collected,item.wcid);
  delete m.dungeons.open;
  pack.mainFree--;
  pack.free--;
  return {...l,goal:trophyGoal(c,landing,items)};
}

test("ordinary loot leaves space for one reachable pincer and its four hand-in items",()=>{
  const {c,m,town}=lab();
  delete m.dungeons.open;
  assert.equal(trophySlots(c,[]),5);
  assert.equal(trophySlots(c,items),0);
  c.stats.level=45;
  assert.equal(trophySlots(c,[]),0);
  c.stats.level=30;
  town.gate.wcid++;
  assert.equal(trophySlots(c,[]),0);
  town.gate.wcid--;
  c.research.trophies.push({...source,wcid:10845});
  assert.equal(trophySlots(c,[]),5);
  m.trophies={10844:{until:c.now+1},10845:{until:c.now+1}};
  assert.equal(trophySlots(c,[]),0);
  c.now++;
  assert.equal(trophySlots(c,[]),5);
  const trip=pickup();
  assert.equal(trophySlots(trip.c,items),4);
  assert.equal(trophySlots(trip.c,[]),0);
  trip.m.trophies[10844].paid=trip.c.now;
  assert.equal(trophySlots(trip.c,items),0);
});

test("trophies need an eligible source, live capacity and a level-appropriate visit",()=>{
  const {c,pack,m}=lab();
  assert.equal(trophyFor(c,site,[]),source);
  assert.equal(trophyFor(c,{...site,population:[{wcid:11479,level:30}]},[]),undefined);
  assert.equal(trophyFor(c,site,items),undefined);
  c.stats.level=45;
  assert.equal(trophyFor(c,site,[]),undefined);
  c.stats.level=30;
  pack.free=4;
  assert.equal(trophyFor(c,site,[]),undefined);
  pack.free=5;
  m.dungeons.sites[643]={deaths:1};
  assert.equal(trophyFor(c,site,[]),undefined);
});

test("the same-name Gardener is not a verified live drop source and an observed room is not revisited",()=>{
  const {c,m}=lab(), graph=new Map([[point.objCellId,{}]]);
  const decoy={...point,kind:"hunt",wcid:11479,name:source.creature,guid:19,score:127};
  const real={...decoy,wcid:11726,guid:20};
  const a=trophyChoices(c,point,[decoy,real],graph);
  assert.equal(a[0],decoy);
  assert.equal(a[1].trophy,10844);
  assert.equal(a[2].kind,"scout");
  assert.equal(a[2].guid,undefined);
  m.dungeons.open.cells[point.objCellId]=true;
  assert.deepEqual(trophyChoices(c,point,[],graph),[]);
  m.dungeons.open.cells={};
  assert.deepEqual(trophyChoices(c,point,[],new Map()),[]);
  m.dungeons.open.phase="return";
  assert.deepEqual(trophyChoices(c,point,[],graph),[]);
});

test("a tired approach counts live peers behind a pair without counting those on a lower floor",()=>{
  const graph=new Map(), id=42140071;
  const p=i=>({objCellId:id+i,x:110+5*i,y:-80,z:0});
  for (let i=-1;i<=4;i++) graph.set(id+i,{
    pos:{x:worldX(id,p(i).x),y:worldY(id,-80),z:0},
    neighbors:[id+i-1,id+i+1].filter(n=>n>=id-1 && n<=id+4)});
  const live=[-1,1,4].map(i=>({...p(i),kind:"creature",wcid:11726,guid:i+5}));
  live.push(live[2],{...live[0],guid:19,z:-11});
  const pressure=roomPressure(graph,live,site,30,null,true);
  assert.equal(pressure.present(p(0)),2);
  assert.equal(pressure.around(id),3);
  assert.equal(roomPressure(graph,live,site,30,new Set([edgeKey(id+2,id+3)]),true).around(id),2);
  assert.equal(roomPressure(graph,live,site,30,null,false).around(id),2);
});

test("an ordinary visit can claim the actual nearby source without changing rooms or extending the hunt",()=>{
  for (const mode of ["pickup","other","namesake","different","door","floor","far","held","recent","no-route",
      "crowded","pending","damaged","tired","load","space","new","expired","departing","moved","again"]) {
    const {c,m,pack,events}=lab();
    const run=m.dungeons.open;
    delete run.trophy;
    c.health={vitae:{multiplier:.95}};
    c.bot.combat.underAttack=()=>mode==="crowded";
    const victim={...point,kind:"creature",guid:44,wcid:11726,name:"Olthoi Gardener"};
    if(mode==="namesake")victim.wcid=11479;
    if(mode==="different")victim.name+=" Hatchling";
    if(mode==="door")victim.objCellId++;
    if(mode==="floor")victim.z+=1;
    if(mode==="far")victim.x+=6;
    if(mode==="recent")m.trophies={10844:{until:c.now+1000}};
    if(mode==="no-route")c.research.dungeons.network.towns=[];
    observeTrophyKill(c,point,[victim],mode==="held"?items:[],mode==="other"?45:44);
    if(mode==="pending")m.pending={kind:"recall"};
    if(mode==="damaged")c.stats.vitals[1].current=89;
    if(mode==="tired")c.stats.vitals[3].current=12;
    if(mode==="load")pack.burdenPercent=150;
    if(mode==="space")pack.free=4;
    if(mode==="new")m.dungeons.open={...run};
    if(mode==="expired")c.now+=15001;
    if(mode==="departing")run.phase="return";
    if(mode==="again")observeTrophyKill(c,point,[victim],[],45);
    const here=mode==="moved"?{...point,objCellId:point.objCellId+1}:point;
    const offer=trophyLoot(c,here,[]);
    assert.equal(offer?.victim,mode==="pickup"?44:undefined,mode);
    assert.equal(run.trophy,undefined);
    assert.deepEqual(trophyChoices(c,here,[],new Map([[point.objCellId,{}]])),[]);
    if(!offer)continue;
    assert.ok(offer.only);
    assert.ok(!recordTrophy(c,point,{...item,guid:99}));
    assert.ok(recordTrophy(c,point,item));
    assert.equal(events.at(-1).incidental,true);
    assert.equal(run.collected,10844);
    assert.equal(delivery(c,items).item,item.guid);
    assert.ok(!recordTrophy(c,point,item));
  }
});

test("a pickup must be personal, exact, in the active dungeon and tracked once",()=>{
  const {c,m,pack,events}=lab();
  assert.equal(trophyLoot(c,point,[]).source,11726);
  assert.equal(trophyLoot(c,npc,[]),undefined);
  pack.mainFree=1;
  assert.equal(trophyLoot(c,point,[]),undefined);
  pack.mainFree=2;
  assert.ok(!recordTrophy(c,point,{...item,guid:99}));
  assert.ok(!recordTrophy(c,npc,item));
  assert.ok(!recordTrophy(c,point,{...item,name:"Pincer"}));
  assert.ok(recordTrophy(c,point,item));
  assert.equal(trophyLoot(c,point,[]),undefined);
  assert.ok(!recordTrophy(c,point,item));
  assert.equal(events.length,1);
  assert.equal(events[0].listedXp,750000);
  assert.equal(m.metrics.rewards,0);
  assert.equal(trophyFor(c,site,[]),undefined);
  c.now+=72000001;
  assert.equal(trophyFor(c,site,[]),source);
});

test("the town route requires the right gate, a safe approach and room for the rewards",()=>{
  const {c,pack,town,m}=pickup();
  const trip=trophyTown(c,local,delivery(c,items),[],()=>true);
  assert.equal(trip.plan.trophy,item.wcid);
  assert.equal(trip.town.name,"Redspire");
  assert.equal(trophyTown(c,local,source,[],g=>g.wcid!==42836),undefined);
  assert.equal(trophyTown(c,landing,source,[],()=>true),undefined);
  town.grounds.push({...landing,wcid:111,level:70});
  assert.equal(trophyTown(c,local,source,[],()=>true),undefined);
  pack.free--;
  assert.equal(delivery(c,items),undefined);
  pack.free++;
  delete m.loot[item.guid];
  assert.equal(delivery(c,items),undefined);
});

test("a bonded item can only go to the exact usable NPC in the actual cell",()=>{
  const {c,goal}=pickup();
  assert.equal(trophyGoal(c,local,items),undefined);
  assert.ok(canDeliver(c,npc,items,goal,target));
  for (const edit of [{kind:"vendor"},{name:"Other"},{wcid:999},{guid:5},{x:96},{objCellId:npc.objCellId+1}])
    assert.equal(canDeliver(c,npc,items,goal,{...target,...edit}),false);
  for (const edit of [{wcid:5},{attuned:0},{bonded:0},{itemType:1},{equipMask:1},{stackSize:2},{guid:102}])
    assert.equal(canDeliver(c,npc,[{...item,...edit}],goal,target),false);
  assert.equal(canDeliver(c,landing,items,goal,target),false);
});

test("only a fresh single note from a confirmed Gardener hand-in can fund the focus",()=>{
  const {c,goal,m}=pickup(),tx=transactions(c);
  const note={guid:200,wcid:2626,name:"Trade Note (50,000)",itemType:0x40000,
    stackSize:1,value:50000,bonded:1};
  assert.equal(expectedNote(c,goal,[...items,note]),undefined);
  const expected=expectedNote(c,goal,items);
  assert.equal(expected,2626);
  assert.ok(tx.issue({...goal,guid:target.guid,before:c.stats.totalXp,expectedNote:expected}));
  c.message("You've earned 750,000 experience.");
  c.stats.totalXp+=750000;
  const payout=[...items.slice(1),note];
  tx.reconcile(npc,items.slice(1));
  assert.ok(m.pending);
  assert.equal(focusNote(c,payout),undefined);
  tx.reconcile(npc,payout);
  assert.equal(focusNote(c,payout),note);
  for (const edit of [{wcid:2625},{guid:201},{name:"Other"},{attuned:1},{bonded:0},
      {itemType:64},{stackSize:2},{value:49999},{equipMask:1}])
    assert.equal(focusNote(c,[{...note,...edit}]),undefined);
  assert.equal(focusNote(c,[note,{...note,guid:201}]),undefined);
  m.trophies[10844].redeemSent=true;
  assert.equal(focusNote(c,payout),undefined);
});

test("a pincer pays only after a matching server award, XP change and disappearance",()=>{
  const {c,goal,events,m,sent}=pickup(), tx=transactions(c);
  assert.ok(tx.issue({...goal,guid:target.guid,before:c.stats.totalXp}));
  assert.deepEqual(sent,[[102,101,1]]);
  c.message("Behdo Yii refuses your gift.");
  c.message("You've earned 750,000 experience in your Heavy Weapons skill.");
  c.message("You've earned 1,000 experience.");
  assert.ok(!m.pending.rewarded);
  c.message("You've earned 750,000 experience.");
  const leftover=items.slice(1);
  assert.ok(!confirmed(m.pending,{items:leftover,stats:c.stats}));
  c.stats.totalXp+=750000;
  assert.ok(!confirmed(m.pending,{items,stats:c.stats}));
  assert.ok(!confirmed(m.pending,{items:[],stats:c.stats}));
  tx.reconcile(npc,leftover);
  assert.equal(m.metrics.rewards,1);
  assert.equal(events.find(e=>e.type==="trophy-result").xp,750000);
  assert.equal(trophyGoal(c,npc,items),undefined);
});

test("an unanswered give survives relog without replay or inferred XP",()=>{
  const {c,goal,m,events}=pickup(), tx=transactions(c);
  assert.ok(tx.issue({...goal,guid:target.guid,before:c.stats.totalXp}));
  c.now+=10000;
  tx.reconcile(npc,items);
  assert.equal(m.metrics.rewards,0);
  assert.equal(events.find(e=>e.type==="trophy-result").xp,0);
  c.memory=JSON.parse(JSON.stringify(m));
  c.now+=900000;
  assert.equal(trophyGoal(c,npc,items),undefined);
});

test("a new supply walk gets one early progress check without renewing a stalled approach",()=>{
  const {c,m}=pickup();
  const stall={objCellId:853213212,x:88.83,y:81.75,z:40.01,supplierKey:"shop:31224:403,1755",samples:20};
  const pose={objCellId:869859349,x:52.30957,y:115.55469,z:52.005};
  m.resupply={key:stall.supplierKey,stall,until:c.now+600000};
  c.goal={...stall,key:stall.supplierKey,kind:"shop",supplier:true,start:c.now-5185,distance:400.0366};
  c.kitUses=0;
  const review=()=>movingErrand(c,pose,"replan");
  assert.equal(movingErrand(c,pose,"relocate"),undefined);
  assert.equal(movingErrand(c,{...pose,y:106},"replan"),undefined);
  c.goal.start=c.now-11000;
  assert.equal(review(),undefined);
  c.goal.start=c.now-5185;
  assert.ok(Math.abs(review().closed-16.69)<.1);
  assert.equal(review(),undefined);
  assert.equal(movingErrand(c,{...pose,y:131},"replan"),undefined);
  assert.ok(movingErrand(c,{...pose,y:156},"replan"));
});

test("one moving shop approach can cross the XP boundary immediately after a verified landing",()=>{
  for (const mode of ["arrival","idle","late","still","wrong","unknown","old","busy","fight","stale",
      "not-empty","inland","diagnose"]) {
    const {c,m}=pickup();
    const stall={objCellId:853213212,x:88.83,y:81.75,z:40.01,wcid:31224,
      supplierKey:"shop:31224:403,1755",samples:28};
    const pose={objCellId:869859349,x:58.7705,y:101.039,z:52.005};
    const arrivedAt=c.now-(mode==="late"?4100:2585);
    m.resupply={key:stall.supplierKey,stall,arrivedAt,until:arrivedAt+600000};
    c.goal={...stall,key:stall.supplierKey,kind:"shop",supplier:true,restock:true,start:arrivedAt,distance:400.0366};
    c.kitUses=mode==="not-empty"?10:0;
    c.bot={router:{state:mode==="idle"?"DONE":"WALK"},combat:{locked:mode==="fight"?42:0}};
    if(mode==="still")pose.y=100.3;
    if(mode==="wrong")c.goal.wcid++;
    if(mode==="unknown")delete m.resupply.arrivedAt;
    if(mode==="old")c.goal.start+=1500;
    if(mode==="busy")m.pending={kind:"shop"};
    if(mode==="stale")m.resupply.until+=4000;
    if(mode==="inland")c.goal.x+=1;
    const check=()=>movingErrand(c,pose,mode==="diagnose"?"diagnose":"relocate");
    assert.equal(!!check()?.arrival,mode==="arrival",mode);
    assert.equal(check(),undefined,mode);
    if(mode!=="arrival")continue;
    pose.y+=20;
    assert.equal(movingErrand(c,pose,"replan"),undefined);
    pose.y+=30;
    assert.ok(movingErrand(c,pose,"replan"));
  }
});

test("only a completed matching assignment can continue a guard report through a replan",()=>{
  const {c,m}=pickup();
  const task={subject:"Local",target:"Quarry",count:15,contact:33805};
  c.goal={...npc,kind:"talk",wcid:task.contact,contract:{...task,report:true},start:c.now-20000,distance:80};
  const review=()=>movingErrand(c,npc,"replan");
  for (const change of [{progress:14},{subject:"Other"},{target:"Other"},{contact:42},{count:16,progress:16}]) {
    m.assignment={...task,progress:15,...change};
    assert.equal(review(),undefined);
  }
  m.assignment={...task,progress:15};
  assert.ok(review());
  assert.equal(review(),undefined);
});

test("an active long errand can cross the XP boundary only while closing on a verified objective",()=>{
  const {c,goal,m}=pickup();
  c.goal={...goal,start:c.now-25000};
  assert.ok(movingErrand(c,npc,"replan"));
  assert.ok(!movingErrand(c,npc,"replan"));
  const stall={objCellId:853213212,x:88.83,y:81.75,z:40.01,supplierKey:"shop:31224:403,1755",samples:14};
  const midway={objCellId:853147707,x:183.498,y:61.29,z:58.53};
  m.resupply={key:stall.supplierKey,stall,until:c.now+600000};
  c.goal={...stall,key:stall.supplierKey,kind:"shop",supplier:true,start:c.now-27754,distance:400};
  c.kitUses=0;
  assert.ok(!movingErrand(c,midway,"diagnose"));
  assert.ok(movingErrand(c,midway,"replan").closed>=160);
  assert.ok(!movingErrand(c,midway,"relocate"));
  c.kitUses=6;
  assert.ok(!movingErrand(c,stall,"relocate"));
  c.kitUses=0;
  m.withdrawing=true;
  assert.ok(!movingErrand(c,stall,"replan"));
  delete m.withdrawing;
  c.now+=100000;
  assert.ok(!movingErrand(c,stall,"replan"));
});
