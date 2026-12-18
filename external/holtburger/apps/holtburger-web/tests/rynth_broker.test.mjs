import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { RynthWebHost } from "../rynth/webhost.js";
import { freshMemory } from "../rynth/cybernetic/memory.js";
import { transactions, confirmed } from "../rynth/cybernetic/actions.js";
import { bonusTown } from "../rynth/cybernetic/dungeons.js";
import { brokerGuide } from "../rynth/cybernetic/broker_guide.mjs";
import { brokerStatus, observeBroker, dueBonus, brokerGoal, brokerContact, trackerOrder, trackerUse } from "../rynth/cybernetic/broker.js";

const rewards=[7500000,11000000,15000000,20000000,25000000,32000000,40000000];
const npc={wcid:44208,name:"Ohayashi Hiroshi",x:128.59,y:113.54,z:20,objCellId:0xda550177};
const vendor={...npc,wcid:44187,name:"Contract Broker",x:126.37,y:113.35};
const office={town:"Shoushi",gate:42840,vendor,npc};
const landing={...vendor,x:85,y:135,objCellId:0xda55001d};
const local={objCellId:247070755,x:118.52,y:52.62,z:2.2,wcid:42852};
const gem={wcid:44386,name:"Contract for Broker Contracts",itemType:2048,stackSize:1,value:100};
const stage=n=>({contractId:61,stage:n});

function fixture(progress) {
  const rows=progress ? [stage(progress)]:[],events=[],sent=[];
  const pack={mainFree:3,free:9,burdenPercent:90,kitUses:80};
  const items=[{guid:201,wcid:273,stackSize:2350}];
  const shop={vendorGuid:42,items:[{...gem,itemGuid:55}],sellMultiplier:1.5};
  const host={snap:{},TryGetContracts:()=>rows,CanUseObject:()=>true,TryGetObjectWcid:()=>44187,
    TryGetVendorState:()=>shop,UseObject:id=>!!sent.push(id),BuyFromVendor:(...a)=>!!sent.push(a),
    tryClaimItemAction:()=>true,releaseItemAction(){}};
  const town={name:office.town,gate:{wcid:office.gate},landing,grounds:[]};
  const m=freshMemory(1);
  Object.assign(m,{elapsed:30000,lastXp:3800000,quests:{earlyExit:true},level:30,dungeons:{sites:{}}});
  const c={bot:{host,combat:{underAttack:()=>false}},research:{broker:{rewards,towns:[office]},
    dungeons:{network:{lb:7,gates:[local],towns:[town]}}},stats:{level:30,totalXp:m.lastXp,
      vitals:{1:{current:150,max:150},3:{current:200,max:200}}},memory:m,now:m.elapsed,
    emit:(type,data)=>events.push({type,...data}),finish(){},pack:()=>pack};
  observeBroker(c);
  return {c,m,events,pack,items,rows,sent,shop,town,host,tx:transactions(c)};
}

test("ACC milestone columns and the placed assistant must agree independently",()=>{
  const db=new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE entity(wcid INTEGER,name TEXT,kind TEXT);
    CREATE TABLE placement(wcid,cell,x,y,z,via);CREATE TABLE conflict(wcid);`);
  for (const p of [vendor,npc]) {
    db.prepare("INSERT INTO entity VALUES(?,?,?)").run(p.wcid,p.name,p===npc?"npc":"vendor");
    db.prepare("INSERT INTO placement VALUES(?,?,?,?,?,?)").run(p.wcid,p.objCellId,p.x,p.y,p.z,"placed");
  }
  const amounts=rewards.map((n,i)=>[(i+1)*5+" Contracts",n.toLocaleString("en-US")+" XP"]);
  const journal=amounts.map(r=>["Tier",...r,"110,500,000 XP"]);
  const sources={
    "quest-journal-contracts-system":{tables:[{rows:[["Shoushi","","",npc.name]]},{rows:journal}]},
    "appendix-contracts-table":{tables:[{rows:amounts}]},
    "contracts-under-100":{tables:[{}, {rows:[
      ["Crafting Forges (Low)","","Rec. 40 (0+ req)"],["Faces of the Mukkir (Low)","","Rec. 50 (40–59 cap)"],
      ["Small Fledgling Mukkir Kill Task","","Rec. 20 (0+ req)"]]}]},
  };
  const read=()=>brokerGuide(db,id=>sources[id]);
  const guide=read();
  assert.equal(guide.towns[0].npc.wcid,44208);
  assert.deepEqual(guide.rewards,rewards);
  assert.deepEqual(guide.directory.map(j=>[j.id,j.minimum,j.maximum]),[[33,40,undefined],[38,40,59]]);
  journal[5][2]="110,500,000 XP";
  assert.equal(read(),undefined);
  journal[5][2]="32,000,000 XP";
  db.exec("INSERT INTO conflict VALUES(44187)");
  assert.equal(read(),undefined);
  db.close();
});

test("the live tracker reads once and releases each WASM box, including on malformed input",()=>{
  let freed=0;
  const free=()=>freed++;
  const tracker={...stage(34),free}, table={count:1,trackers:[tracker],free};
  const h=new RynthWebHost({playerContracts:()=>table});
  assert.deepEqual(h.TryGetContracts(),[stage(34)]);
  assert.equal(freed,2);
  table.count=3;
  assert.equal(h.TryGetContracts(),null);
  assert.equal(freed,4);
  assert.equal(new RynthWebHost({}).TryGetContracts(),null);
  assert.deepEqual(new RynthWebHost({playerContracts:()=>undefined}).TryGetContracts(),[]);
});

test("level, unrelated jobs, relogs and repeat completions cannot advance the broker total",()=>{
  const {c,rows,m,host,events}=fixture(8);
  assert.equal(dueBonus(c),undefined);
  rows.push({contractId:20,stage:3});
  c.now+=5100; observeBroker(c);
  assert.equal(events.length,1);
  rows[0].stage=9; c.now+=5100; observeBroker(c);
  assert.deepEqual(dueBonus(c),{next:5,xp:7500000});
  rows[0].stage=5; c.now+=5100; observeBroker(c);
  assert.equal(m.broker.solves,5);
  assert.equal(dueBonus(c),undefined);
  rows[0].stage=3; c.now+=5100; observeBroker(c);
  assert.ok(m.broker.done);
  for(const n of [0,4,46,8.1]) {
    rows[0].stage=n;
    assert.equal(brokerStatus(host),undefined);
  }
  rows.splice(0,2,stage(9),stage(9));
  assert.equal(brokerStatus(host),undefined);
});

test("only a reachable tavern visit and a live standard quote can buy one tracker",()=>{
  const {c,items,shop,pack,rows,host,tx,m}=fixture();
  const goal=brokerGoal(c,landing,items),seller={...vendor,guid:42,kind:"vendor"};
  assert.equal(goal.kind,"shop");
  assert.ok(brokerContact(c,vendor,items,goal,seller));
  assert.equal(brokerGoal(c,local,items),undefined);
  assert.ok(!brokerContact(c,vendor,items,goal,{...seller,wcid:44186}));
  const order=()=>trackerOrder(c,seller,items,goal.key);
  pack.mainFree=1; assert.equal(order(),undefined); pack.mainFree=3;
  rows.push(stage(1)); assert.equal(order(),undefined); rows.pop();
  shop.sellMultiplier=2; assert.equal(order(),undefined); shop.sellMultiplier=1.5;
  const buy=order();
  assert.equal(buy.quoted,150);
  tx.issue(buy);
  items.push({...gem,guid:62});
  tx.reconcile(vendor,items);
  assert.ok(m.pending);
  items[0].stackSize-=150;
  tx.reconcile(vendor,items);
  assert.ok(m.broker.bought);
  const use=trackerUse(c,items);
  assert.equal(use.item,62);
  tx.issue(use);
  items.pop();
  tx.reconcile(vendor,items);
  assert.ok(m.pending);
  rows.push(stage(1));
  tx.reconcile(vendor,items);
  assert.equal(m.pending,null);
  assert.equal(order(),undefined);
  rows.pop();
  assert.equal(brokerGoal(c,vendor,items),undefined);
  assert.equal(confirmed({...use,sent:true},{items,host}),false);
});

test("only a personal unpaid tier merits a remote trip and each destination must be safe",()=>{
  const {c,town}=fixture(34);
  c.memory.broker.paidThrough=25;
  assert.deepEqual(dueBonus(c),{next:30,xp:32000000});
  const transfer=admits=>bonusTown(c,local,[],admits);
  assert.equal(transfer(()=>true).plan.broker,30);
  assert.equal(transfer(p=>p.wcid!==42840),undefined);
  assert.equal(bonusTown(c,landing,[],()=>true),undefined);
  town.grounds.push({...landing,wcid:101,level:100});
  assert.equal(transfer(()=>true),undefined);
  c.memory.broker.paidThrough=30;
  assert.equal(dueBonus(c),undefined);
});

test("multiple tiers require assistant replies, matching system awards and the exact XP delta",()=>{
  for(const mode of ["pay","non-system","short","over","foreign","unknown","incomplete","wrong-amount"]) {
    const {c,m,items,events,tx}=fixture(39);
    m.broker.paidThrough=25;
    const g=brokerGoal(c,npc,items);
    assert.equal(g.broker,30);
    assert.ok(brokerContact(c,npc,items,g,{...npc,guid:55,kind:"other"}));
    tx.issue({...g,guid:55,before:c.stats.totalXp,rewards,solves:35});
    const line=n=>c.message((mode==="foreign"?"Other":npc.name)+" tells you, You have completed "+n+
      " contracts, excellent work. I shall reward you for your efforts",3);
    line(30);
    c.message("You've earned 32,000,000 experience.",mode==="non-system"?1:0);
    c.stats.totalXp+=32000000;
    tx.reconcile(npc,items);
    assert.equal(m.metrics.rewards,0);
    if(mode!=="incomplete") {
      line(mode==="unknown"?15:25);
      c.message(mode==="wrong-amount"?"You've earned 20,000,000 experience.":"You've earned 40,000,000 experience.",0);
      c.stats.totalXp+=mode==="short"?39999999:mode==="over"?40000001:40000000;
    }
    c.now+=31000;
    tx.reconcile(npc,items);
    assert.equal(m.metrics.rewards,mode==="pay"?2:0,mode);
    assert.equal(m.broker.paidThrough,mode==="pay"?35:25,mode);
    assert.equal(events.find(e=>e.type==="broker-payout")?.gain,mode==="pay"?72000000:undefined);
    assert.equal(brokerGoal(c,npc,items),undefined);
  }
});
