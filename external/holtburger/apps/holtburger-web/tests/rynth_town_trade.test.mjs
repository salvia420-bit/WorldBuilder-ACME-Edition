import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {townGuide,tradeAppraisal} from "../rynth/cybernetic/town_trade.js";
import {accessories,appraisal,gearRank,headOrder,outfit,upgrade} from "../rynth/cybernetic/outfit.js";
import {freshMemory} from "../rynth/cybernetic/memory.js";
import {transactions,confirmed} from "../rynth/cybernetic/actions.js";
import {equipmentRoom,tradeRoom,shopOrder,needsShop,observeMarket} from "../rynth/cybernetic/economy.js";
import {goals} from "../rynth/cybernetic/planner.js";
import {buyerReturn,prepareSupply,townCounters} from "../rynth/cybernetic/resupply.js";
import {counterTrip,dungeonStudy} from "../rynth/cybernetic/dungeons.js";
import {fieldFatigue} from "../rynth/cybernetic/recovery.js";
import {surveyArmor,armorMarket,armorOrder,armorPickup} from "../rynth/cybernetic/armor.js";

const trade=townGuide(JSON.parse(readFileSync(new URL("../data/spells-catalog.json",import.meta.url))).spells);
const key="shop:718:1234";
function setup() {
  const m=freshMemory(7),sent=[],events=[];
  Object.assign(m,{elapsed:200000,level:30,meleeBuild:true,loot:{},markets:{[key]:{blocked:0}}});
  m.quests.earlyExit=true;
  const cash={wcid:273,guid:10,stackSize:1200};
  const hand={wcid:4199,guid:11,equipMask:0x100000,itemType:1,skill:44,damage:18};
  const stats={level:30,skills:Object.fromEntries(Array.from({length:55},(_,k)=>[k,{training:k===44?3:1}]))};
  const items=[cash,hand], profile={vendorGuid:1,buyAcceptCategories:0x7fffffff};
  const vendor={vendorGuid:1,items:[],buyMultiplier:.9};
  const h={snap:{},TryGetPlayerStats:()=>stats,TryGetPlayerInventory:()=>items,TryGetBurden:()=>77,
    TryGetVendorState:()=>vendor,TryGetVendorProfile:()=>profile,TryGetObjectDescFlags:()=>0,
    TryGetPackRoom:()=>({freeItemSlots:62,main:{free:10}}),
    TryGetObjectIntProperty:(g,k)=>k===5?items.find(i=>i.guid===g)?.weight:undefined,
    TryGetObjectAppraisal:g=>{
      const r=items.find(i=>i.guid===g);
      return r && {guid:g,identifySuccess:true,spellBook:r.spells || [],weaponProfile:{
        weapon_skill:r.skill,damage:r.damage,damage_variance:.5,weapon_time:30,weapon_offense:1}};
    },tryClaimItemAction:()=>true,releaseItemAction(){},
    SellToVendor:(g,a)=>{sent.push([g,a]);return true;}};
  const c={memory:m,vendor:1,stats,kitUses:80,bot:{host:h},research:{trade},now:m.elapsed,
    emit:(k,e)=>events.push([k,e]),finish(){}};
  const tx=transactions(c);
  function add(wcid,name,itemType,other={}) {
    const i={guid:100+items.length,wcid,name,itemType,stackSize:1,value:454,weight:5,...other};
    m.loot[i.guid]=wcid;
    items.push(i);
    return i;
  }
  const room=()=>tradeRoom(h,items,m,trade);
  const order=()=>shopOrder(h,1,items,m,null,key,c.kitUses,false,trade);
  return {m,c,h,stats,items,order,add,room,events,profile,vendor,tx,cash,sent};
}

test("plain surplus wands need two distinct appraised alternatives with both bonuses",()=>{
  const {h,items,room,add,m}=setup();
  const v={validLocations:0x1000000};
  const one=add(2366,"Orb",32768,v),two=add(2547,"Staff",32768,{...v,spells:[1476]});
  const other=add(2472,"Wand",32768,v),unknown=add(12748,"Training Wand",32768,v);
  assert.deepEqual(room().goods,[]);
  h.TryGetObjectDoubleProperty=(g,k)=>k===29?1.04:.01;
  assert.deepEqual(room().goods,[other]);
  h.TryGetObjectDoubleProperty=(g,k)=>k===29?1.04:g===other.guid?.02:.01;
  assert.deepEqual(room().goods,[]);
  h.TryGetObjectDoubleProperty=(g,k)=>k===29?1.04:undefined;
  h.TryGetObjectIntProperty=(g,k)=>k===158 && g===one.guid?7:undefined;
  items.push(two);
  assert.deepEqual(room().goods,[]);
  h.TryGetObjectIntProperty=()=>undefined;
  delete m.loot[other.guid];
  assert.deepEqual(room().goods,[]);
  assert.ok(!room().goods.includes(unknown));
});

function suit(){
  const f=setup(),{h,m,stats,c,items,cash,add,room,vendor}=f;
  m.level=stats.level=35;
  stats.attributes={1:{current:120,base:120}};
  stats.vitals={1:{current:130,max:130},3:{current:160,max:160}};
  cash.stackSize=10000;
  const known=new Map();
  const piece=(id,name,mask,al,weight,held=true)=>{
    const i=add(id,name,2,{validLocations:mask,equipMask:held?mask:0,weight,al,containerId:held?0:50});
    known.set(i.guid,{...i,armor:al,burden:weight,spells:0,requirements:[]});
    return i;
  };
  const observe=()=>{m.elapsed=c.now+=1500;surveyArmor(c,items,known);};
  h.TryGetObjectIntProperty=(g,k)=>{
    const i=items.find(i=>i.guid===g);
    return ({5:i?.weight,28:i?.al,9:i?.validLocations,1:i?.itemType})[k];
  };
  h.TryGetObjectWcid=()=>718;
  h.TryGetPackRoomCached=h.TryGetPackRoom;
  h.TryGetPlayerInventory=()=>items;
  vendor.sellMultiplier=1.5;
  const buy=()=>armorOrder(c,vendor,items,room(),key);
  return {...f,piece,observe,buy,known};
}

test("make space in a full main pack even with twelve kits and room in side packs",()=>{
  const {m,items,add}=setup();
  m.armor={bare:0};
  const p={containerId:0};
  const kits=Array.from({length:12},()=>add(628,"Handy Healing Kit",128,p));
  const worn=add(85,"Chainmail Coif",2,{...p,equipMask:1});
  const loot=add(108,"Chainmail Tassets",2,p);
  const room={main:{free:0},freeItemSlots:15,packs:[{guid:901,free:1},{guid:903,free:14}]};
  const go=()=>equipmentRoom(m,items,room);
  const move=go();
  assert.equal(move.item,loot.guid);
  assert.equal(move.pack,903);
  assert.equal(confirmed(move,{items}),false);
  loot.containerId=903;
  assert.equal(confirmed(move,{items}),true);
  assert.equal(go().item,kits[0].guid);
  for(const key of ["magicSwap","headChange","pending","withdrawing","fatigue","recoveringSince"]) {
    m[key]=1;
    assert.equal(go(),undefined);
    delete m[key];
  }
  for (const i of kits) i.containerId=903;
  assert.equal(go(),undefined);
  assert.equal(worn.equipMask,1);
  loot.containerId=0;
  room.main.free=3;
  assert.equal(go(),undefined);
});

test("keep one useful backup at risk and restore a missing helmet from a side pack",()=>{
  const {piece,observe,room,items,m,known,stats}=suit();
  const worn=piece(85,"Chainmail Coif",1,223,140);
  const spare=piece(46,"Metal Cap",1,195,120,false);
  const second=piece(35,"Chainmail Basinet",1,150,320,false);
  const locked=piece(45,"Leather Cap",1,214,100,false);
  known.get(locked.guid).requirements=[[7,0,70]];
  observe();
  assert.ok(room().goods.includes(second));
  assert.ok(!room().goods.includes(spare));
  items.splice(items.indexOf(worn),1);
  observe();observe();
  assert.equal(m.armor.bare,1);
  assert.equal(m.armor.shop,0);
  const order=upgrade(items,known,stats,m,room(),true);
  assert.equal(order.item,spare.guid);
  spare.equipMask=order.mask;
  observe();observe();
  assert.equal(m.armor.need,0);
  assert.equal(m.armor.bare,0);
});

test("settled coverage survives magic, gear swaps and a temporary disappearance",()=>{
  const {m,piece,observe,items,events}=suit();
  const boots=piece(115,"Leather Boots",0x180,200,420);
  observe();
  for(const key of ["magicSwap","headChange","pending","recoveringSince"]){
    m[key]=1;
    boots.equipMask=0;
    observe();observe();
    delete m[key];
    boots.equipMask=0x180;
    observe();
  }
  items.pop();observe();
  items.push(boots);observe();
  assert.equal(m.armor.need,0);
  assert.equal(events.filter(([k])=>k==="armor-coverage").length,0);
  items.pop();observe();observe();
  assert.equal(m.armor.bare,0x100);
});

test("missing shirt trades only for the gap left by a spare cuirass and checks both receipts",()=>{
  const {m,h,items,c,room,cash,vendor,piece,observe,buy}=suit();
  const shirt=piece(96,"Chainmail Shirt",0xe00,165,880);
  observe();
  items.splice(items.indexOf(shirt),1);
  piece(25641,"Leather Cuirass",0x600,176,528);
  piece(13218,"Academy Coat",0x1e00,30,600,false);
  observe();observe();
  assert.equal(m.armor.shop,0x800);
  const shop={kind:"vendor",name:"Sedor the Blacksmith"};
  assert.equal(armorMarket(c,room(),m.markets[key],shop,111,10000),true);
  const row={itemGuid:555,wcid:89,name:"Studded Leather Pauldrons",stackSize:1,supply:-1,itemType:2,value:110};
  for(const change of [{itemGuid:0},{wcid:38},{name:"Pauldrons"},{itemType:1},{stackSize:2},{supply:1},{value:111}]) {
    vendor.items=[{...row,...change}];
    assert.equal(buy(),undefined);
  }
  vendor.items=[row];
  h.TryGetBurden=()=>97;
  assert.equal(buy(),undefined);
  h.TryGetBurden=()=>80;
  cash.stackSize=4000;
  assert.equal(buy(),undefined);
  cash.stackSize=10000;
  const order=buy();
  assert.equal(order.armor,0x800);
  order.sent=true;
  cash.stackSize-=order.quoted;
  assert.equal(confirmed(order,{items}),false);
  piece(row.wcid,row.name,0x800,90,350,false);
  assert.equal(confirmed(order,{items}),true);
  assert.equal(buy(),undefined);
  observeMarket(m,"confirmed",{...order,key,at:c.now,spent:order.quoted});
  assert.equal(m.markets[key].kitPaid,undefined);
  assert.equal(m.markets[key].bought,undefined);
});

test("an unrelated appraisal does not block replacing bare arms on the way past a smith",()=>{
  const {m,piece,observe,known,room,items,c,cash,vendor,buy}=suit();
  piece(416,"Chainmail Pauldrons",0x800,213,400);
  observe();items.pop();
  const spare=piece(115,"Leather Boots",0x180,130,420,false);
  known.delete(spare.guid);
  observe();observe();
  const market=()=>armorMarket(c,room(),null,{name:"Sedor the Blacksmith"},109,cash.stackSize);
  vendor.items=[{itemGuid:555,wcid:89,name:"Studded Leather Pauldrons",stackSize:1,supply:-1,itemType:2,value:110}];
  assert.equal(m.armor.examining,0x100);
  assert.ok(market());
  assert.equal(buy().armor,0x800);
  assert.ok(!room().goods.includes(spare));
  m.armor.examining=true;
  assert.ok(!market());
  assert.equal(buy(),undefined);
  const shirt=piece(96,"Chainmail Shirt",0xe00,165,880,false);
  known.delete(shirt.guid);
  observe();
  assert.ok(!market());
  assert.equal(buy(),undefined);
});

test("only well supplied pilots can draw on the reserve for a bare slot",()=>{
  const {m,cash,piece,observe,items,c,vendor,buy,room}=suit();
  piece(55,"Chainmail Gauntlets",32,272,450);
  observe();items.pop();observe();observe();
  vendor.items=[{itemGuid:555,wcid:56,name:"Leather Gauntlets",stackSize:1,supply:-1,itemType:2,value:1100}];
  const supply={elixirs:3,active:4,tapers:8};
  const visit=()=>armorMarket(c,room(),null,{name:"Smith the Blacksmith"},109,cash.stackSize);
  cash.stackSize=4840;
  assert.equal(buy(),undefined);
  c.routeStock=()=>supply;
  const order=buy();
  assert.equal(order.armor,32);
  cash.stackSize=2500+order.quoted-1;
  assert.equal(buy(),undefined);
  cash.stackSize++;
  assert.equal(buy().armor,32);
  cash.stackSize=4000;
  assert.ok(visit());
  for(const k of ["active","elixirs","tapers"]){
    c.routeStock=()=>({...supply,[k]:2});
    assert.equal(buy(),undefined);
    assert.ok(!visit());
  }
  c.routeStock=()=>supply;
  cash.stackSize=4840;
  c.kitUses=11;
  assert.equal(buy(),undefined);
  c.kitUses=24;
  piece(123,"Thin Gloves",32,30,90);
  observe();observe();
  assert.equal(m.armor.bare,0);
  assert.equal(buy(),undefined);
});

test("a light starter fallback keeps the upgrade need without admitting unrelated or overweight loot",()=>{
  const {m,h,items,c,piece,observe}=suit();
  piece(85,"Chainmail Coif",1,223,140);
  observe();items.pop();
  piece(119,"Cowl",1,20,23);
  observe();observe();
  m.limitLoot=true;
  assert.equal(m.armor.bare,0);
  assert.equal(m.armor.need,1);
  const current=h.TryGetObjectIntProperty;
  let props={1:2,5:100,9:1,28:190};
  const read=h.TryGetObjectAppraisal;
  h.TryGetObjectAppraisal=g=>g===1000?{guid:g,identifySuccess:true}:read(g);
  h.TryGetObjectIntProperty=(g,k)=>g===1000?props[k]:current(g,k);
  assert.ok(armorPickup(c,1000));
  for(const change of [{9:32},{5:5000},{28:100},{158:7,160:50},{1:8}]) {
    props={1:2,5:100,9:1,28:190,...change};
    assert.equal(armorPickup(c,1000),false);
  }
});

function healer() {
  const a=setup(),{h,stats,vendor,add,c}=a;
  stats.attributes={1:{current:120,base:120}};
  stats.vitals={1:{current:105,max:110},3:{current:168,max:200}};
  h.TryGetPackRoom=()=>({freeItemSlots:26,main:{free:18}});
  vendor.sellMultiplier=1.65;
  vendor.items=[{itemGuid:70,name:"Handy Healing Kit",itemType:128,wcid:628,value:10,stackSize:1}];
  add(628,"Handy Healing Kit",128,{value:10});
  c.kitUses=1;
  return a;
}

test("one partially used kit travels until empty, a nearby town replenishes up to twelve",()=>{
  const {h,c,m,stats,items,room,order,cash,add}=healer();
  const pose={objCellId:0x12340001,x:8,y:8,z:5};
  const p={...pose,x:80,guid:1,wcid:718,kind:"vendor",name:"Healer"};
  const shops=()=>goals({pose,items,memory:m,live:[p],stats,atlas:[],adaptive:true,autonomous:true,
    kitUses:c.kitUses,room:room(),burden:h.TryGetBurden()}).filter(i=>i.kind==="shop");
  assert.equal(needsShop(items,m,room(),1),false);
  assert.equal(shops().length,1);
  p.x=101;
  assert.equal(shops().length,0);
  const buy={...order(),sent:true};
  assert.equal(buy.amount,11);
  assert.equal(buy.quoted,187);
  for(let i=0;i<11;i++) add(628,"Handy Healing Kit",128,{value:10});
  cash.stackSize-=17;
  assert.equal(confirmed(buy,{items}),false);
  cash.stackSize-=170;
  assert.equal(confirmed(buy,{items}),true);
  observeMarket(m,"confirmed",{...buy,key,at:m.elapsed,spent:187});
  assert.equal(m.markets[key].handyCount,12);
  assert.equal(m.markets[key].kitPaid,17);
  c.kitUses=221;
  assert.equal(order(),null);
});

test("town visits follow the outstanding goods across categories and honor live refusals",()=>{
  const {c,items,m,add,room,stats}=healer();
  c.variant="adaptive";
  c.bot.combat={underAttack:()=>false};
  const pose={objCellId:0x12340001,x:8,y:8,z:5};
  const jeweler={...pose,x:60,wcid:9423,kind:"vendor",name:"Novedion the Gem Seller",via:"placed"};
  const keeper={...jeweler,x:145,wcid:718,name:"Shopkeeper Renald",objCellId:0x12340123};
  const remote={...keeper,x:290,wcid:12308,name:"Pawn Shopkeep"};
  c.research.townBuyers=[jeweler,keeper,remote];
  const visit=(live=[])=>townCounters(c,pose,items,live);
  for(let i=0;i<3;i++) add(303,"Hand Axe",1,{validLocations:0x100000,skill:45});
  for(let i=0;i<5;i++) add(2414,"Azurite",2048);
  const counters=visit();
  assert.equal(counters.size,2);
  const choices=goals({pose,items,memory:m,live:[],stats,atlas:[jeweler,keeper],adaptive:true,autonomous:true,
    kitUses:1,room:room(),burden:77,counters});
  assert.deepEqual(choices.filter(g=>g.errand==="sell" && g.restock).map(g=>g.wcid),[9423,718]);
  items.splice(-5);
  const next=visit();
  assert.equal(next.size,1);
  const [key]=next.keys();
  assert.equal(next.get(key).p,keeper);
  m.markets[key]={blocked:0,quote:{at:c.now,terms:{buyAcceptCategories:2048,buyMultiplier:.9}}};
  assert.equal(visit(),undefined);
  m.markets[key].quote.terms.buyAcceptCategories=1;
  assert.equal(visit().size,1);
  assert.equal(visit([{...pose,kind:"creature"}]),undefined);
  m.cooldown[key]=c.now+1;
  assert.equal(visit(),undefined);
  delete m.cooldown[key];
  m.markets[key].refused=Object.fromEntries(room().goods.map(i=>[i.guid,c.now+1000]));
  assert.equal(visit(),undefined);
  delete m.markets[key].refused;
  m.markets={first:{blocked:1,failedAt:c.now},second:{blocked:1,failedAt:c.now}};
  assert.equal(visit(),undefined);
  keeper.x=9;
  assert.equal(visit().size,1);
  m.assignment={};
  assert.equal(visit(),undefined);
});

test("a dry loaded hunt can recall to a proven buyer without waiting to run out of kits",()=>{
  const {h,c,m,items,add,room,stats,cash}=healer();
  c.kitUses=177;
  c.now=m.elapsed=1800000;
  c.health={deficit:1,pressure:.2};
  c.bot.combat={underAttack:()=>false};
  h.nearbyRangeM=60;
  h.RecallToLifestone=()=>true;
  h.TryGetBurden=()=>95;
  const home=m.returnPoint={objCellId:0x12340001,x:10,y:10,z:5,at:200000};
  const pose={...home,objCellId:0x17340001};
  const smith={...home,kind:"vendor",via:"placed",objCellId:0x12340100,wcid:712,name:"Sedor Wystan the Blacksmith",x:137};
  c.research.townBuyers=[smith];
  m.prospects={recent:[{at:400000,gain:3500}]};
  const key="shop:712:"+smith.objCellId;
  const site=m.markets[key]={blocked:0,sold:400000};
  for (let i=0;i<6;i++) add(303,"Hand Axe",1,{validLocations:0x100000,skill:45});
  const ask=(live=[])=>buyerReturn(c,pose,items,live);
  assert.equal(ask(),undefined);
  site.quote={at:400000,terms:{buyAcceptCategories:1,buyMultiplier:.75}};
  assert.equal(ask(),key);
  assert.equal(ask([{...pose,kind:"creature"}]),undefined);
  site.blocked=1;
  assert.equal(ask(),undefined);
  site.blocked=0;
  site.refused=Object.fromEntries(room().goods.slice(0,3).map(i=>[i.guid,c.now+1000]));
  assert.equal(ask(),undefined);
  delete site.refused;
  m.prospects.recent.push({at:c.now-10,gain:5000});
  assert.equal(ask(),undefined);
  h.TryGetBurden=()=>88;
  const tight={freeItemSlots:3,main:{free:3}};
  h.TryGetPackRoomCached=()=>tight;
  c.trophySlots=5;
  assert.equal(ask(),undefined);
  m.prospects.recent=Array.from({length:6},(_,i)=>({wcid:42,gain:1040,at:c.now-10000*(6-i)}));
  c.research.creatureLevels={42:12};
  assert.equal(ask(),key);
  tight.freeItemSlots=5;
  assert.equal(ask(),undefined);
  tight.freeItemSlots=3;
  c.research.creatureLevels[42]=30;
  assert.equal(ask(),undefined);
  delete c.trophySlots;
  delete h.TryGetPackRoomCached;
  h.TryGetBurden=()=>95;
  c.research.stamina={elixir:2470,refs:["ACC"]};
  m.staminaDemand={level:30,at:c.now-3000,n:3,low:.02};
  assert.equal(ask(),key);
  stats.vitals[3].current=55;
  assert.equal(ask(),undefined);
  assert.equal(prepareSupply(c,pose,items,[]),true);
  assert.equal(m.fatigue.supplier,key);
  assert.equal(m.fatigue.target,Math.ceil(.55*stats.vitals[3].max));
  delete m.fatigue;
  stats.vitals[3].current=150;
  cash.stackSize=350;
  assert.equal(ask(),undefined);
});

test("a depleted hunter can recall and walk straight to a quoted +65 healer",()=>{
  const {h,c,m,items,stats,cash}=healer();
  c.kitUses=212;
  c.now=m.elapsed=9000000;
  c.variant="adaptive";
  c.health={deficit:1,pressure:.2};
  c.bot.combat={underAttack:()=>false};
  h.TryGetPackRoomCached=h.TryGetPackRoom;
  h.nearbyRangeM=60;
  h.RecallToLifestone=()=>true;
  const home=m.returnPoint={objCellId:0x12340001,x:10,y:10,z:5,at:c.now-6100000};
  const pose={...home,objCellId:0x17340001};
  const p={...home,kind:"vendor",via:"placed",objCellId:0x12340100,wcid:30039,name:"Healer Deme du Laur",x:145};
  c.research.provisionVendors=[p];
  c.research.stamina={potion:378,elixir:2470,refs:["ACC"]};
  m.staminaDemand={level:30,at:c.now-600000,n:23,low:.11};
  stats.vitals[3].current=45;
  const ask=(live=[])=>buyerReturn(c,pose,items,live);
  const key="shop:30039:"+p.objCellId;
  const site=m.markets[key]={blocked:0};
  const q={at:c.now-6000000,prices:{378:102}};
  m.staminaStock={[key]:q};
  assert.equal(ask(),undefined);
  q.prices[2470]=203;
  assert.equal(ask(),key);
  c.health={deficit:7,pressure:.89,expected:110,enduranceReview:{expected:200}};
  assert.equal(ask(),key);
  m.injury={at:c.now-80000};
  assert.equal(ask(),undefined);
  m.injury.at-=30000;
  c.health.vitae={multiplier:.95};
  assert.equal(ask(),undefined);
  delete c.health.vitae;
  stats.vitals[1].current=100;
  assert.equal(ask(),undefined);
  stats.vitals[1].current=105;
  assert.equal(ask([{...pose,kind:"creature"}]),undefined);
  const near=[{...pose,kind:"creature",x:pose.x+44}];
  assert.equal(prepareSupply(c,pose,items,near),true);
  assert.equal(m.fatigue.target,40);
  const rest=fieldFatigue(c);
  c.goal={kind:"scout",conserve:true};
  c.finish=why=>{assert.equal(why,"superseded");c.goal=null;};
  assert.equal(rest.observe(pose,near),true);
  assert.ok(c.goal);
  assert.equal(rest.observe(pose,[]),false);
  assert.equal(c.goal,null);
  m.roaming={departing:true};
  assert.equal(ask(),key);
  delete m.roaming;
  site.blocked=1;
  assert.equal(ask(),undefined);
  site.blocked=0;
  q.prices[2470]=cash.stackSize;
  assert.equal(ask(),undefined);
  q.prices[2470]=203;
  stats.vitals[3].current=39;
  assert.equal(ask(),undefined);
  stats.vitals[3].current=45;
  assert.equal(townCounters(c,home,items,[]),undefined);
  m.saleVisit={key,until:c.now+120000};
  assert.equal(townCounters(c,home,items,[])?.get(key)?.errand,"stamina");
  q.at=c.now-21600000;
  assert.equal(townCounters(c,home,items,[]),undefined);
  delete m.saleVisit;
  assert.equal(ask(),undefined);
});

function networkHealer() {
  const ctx=healer();
  const {h,c,m,items,stats,cash,add}=ctx;
  c.now=m.elapsed=9000000;
  c.variant="adaptive";
  c.health={deficit:7,pressure:.89,expected:110,enduranceReview:{expected:200}};
  stats.vitals[3].current=94;
  c.bot.combat={underAttack:()=>false};
  h.TryGetPackRoomCached=h.TryGetPackRoom;
  h.TryGetBurden=()=>82;
  h.nearbyRangeM=60;
  h.RecallToLifestone=()=>true;
  c.kitUses=212;
  cash.stackSize=39000;
  add(378,"Stamina Potion",128,{value:75,weight:15});
  c.research.stamina={potion:378,elixir:2470,refs:["ACC"]};
  m.staminaDemand={level:30,at:c.now-600000,n:23,low:.24};
  const home=m.returnPoint={objCellId:0x12340001,x:10,y:10,z:5,at:c.now-120000};
  const pose={...home,objCellId:0x17340001};
  const landing={...home,objCellId:0x24440001};
  const p={...landing,kind:"vendor",via:"placed",objCellId:0x24440100,wcid:30039,name:"Healer Deme du Laur",x:129};
  c.research.provisionVendors=[p];
  const key="shop:30039:"+p.objCellId;
  const site=m.markets[key]={blocked:0};
  const q={at:c.now-6000000,prices:{378:102,2470:203}};
  m.staminaStock={[key]:q};
  const town={name:"Sanamar",gate:{...pose,wcid:42824},landing,grounds:[]};
  c.research.dungeons={network:{lb:7,gates:[{...home,wcid:29111}],towns:[town]}};
  m.dungeons={};
  const pack={kitUses:212,burdenPercent:82,pyreals:cash.stackSize};
  return {...ctx,pack,pose,p,home,key,q,site,landing};
}

test("a recovered hunter can get four or more elixirs through the network despite a small potion",()=>{
  const {h,c,m,items,cash,add,pack,pose,home,key,q,site,landing}=networkHealer();
  const trip=(live=[])=>counterTrip(c,pose,items,live,()=>true,pack,true);
  assert.equal(trip()?.plan.supplier,key);
  assert.equal(trip().plan.elixir,2470);
  assert.deepEqual(trip().home,home);
  assert.equal(townCounters(c,landing,items,[])?.get(key)?.errand,"stamina");
  assert.equal(trip([{...pose,x:54,kind:"creature"}]),undefined);
  site.blocked=1;
  assert.equal(trip(),undefined);
  site.blocked=0;
  pack.pyreals=900;
  assert.equal(trip(),undefined);
  pack.pyreals=cash.stackSize;
  h.TryGetBurden=()=>95;
  assert.equal(trip(),undefined);
  h.TryGetBurden=()=>82;
  q.at=c.now-21600000;
  assert.equal(trip(),undefined);
  q.at=c.now;
  m.returnPoint=landing;
  assert.equal(trip(),undefined);
  assert.equal(buyerReturn(c,pose,items,[]),key);
  m.returnPoint=home;
  assert.equal(trip()?.plan.supplier,key);
  add(2470,"Stamina Elixir",128,{value:150,weight:75});
  assert.equal(trip(),undefined);
});

test("an unpaid kilometre walk can yield to a quicker, verified heavy elixir refill",()=>{
  for(const mode of ["refill","closer","slow","contact","paid","group","arrived","blind","combat","weak",
      "missing","stock","busy","reserve","price","recent","partial","mixed","task"]) {
    const {h,c,m,items,pack,pose,key,stats,site,q,add}=networkHealer();
    c.pack=()=>pack;
    const net=c.research.dungeons.network;
    c.research.dungeons.sites=[{lb:643,entrances:[]}];
    c.research.creatureLevels={42:30};
    m.dungeons.bounds={};
    m.dungeons.sites={};
    if(mode==="slow") {
      Object.assign(net.gates[0],{objCellId:pose.objCellId+0x2000000,x:90});
      Object.assign(c.health,{pressure:.2,deficit:1});
      stats.vitals[3].current=152;
    }
    const walk={start:c.now-6000,challenge:true,source:"sighting",target:30,
      samples:mode==="group"?2:1,awardNearby:mode==="paid",recentPeer:mode==="recent",
      remaining:mode==="closer"?900:mode==="slow"?1030:1599};
    if (mode==="arrived") walk.arrived=c.now-500;
    if (mode==="partial") walk.matched=1;
    if (mode==="mixed") walk.viaTown="East";
    if (mode==="task") walk.contract=true;
    if (mode==="stock") add(2470,"Stamina Elixir",128,{value:150,weight:75});
    if (mode==="weak") stats.vitals[3].current=89;
    if (mode==="price") pack.pyreals=950;
    if (mode==="missing") delete q.prices[2470];
    if (mode==="blind") h.nearbyRangeM=46;
    if (mode==="combat") c.bot.combat.underAttack=()=>true;
    if (mode==="busy") site.blocked=1;
    if (mode==="reserve") pack.kitUses=5;
    m.prospects={open:walk,recent:[]};
    c.routes={at:c.now,hunts:{}};
    const field={active:true,canUpgrade:false,finish(reason){this.reason=reason;this.active=false;}};
    const controller=dungeonStudy(c,field);
    controller.consider(pose,items,mode==="contact"?[{...pose,x:82,kind:"creature",wcid:42}]:[]);
    assert.equal(field.reason,mode==="refill"?"upgrade":undefined,mode);
    assert.equal(m.dungeons.open?.outdoor?.supplier,mode==="refill"?key:undefined,mode);
  }
});

test("a measured break can enable a new refill check without reserving a seller",()=>{
  for(const mode of ["rest","unmeasured","blocked","no-cash","unknown","weak"]) {
    const {c,m,pack,items,pose,stats,site,q,events}=networkHealer();
    c.health.pressure=.4;
    c.pack=()=>pack;
    stats.vitals[3].current=mode==="weak"?35:65;
    c.research.dungeons.sites=[{lb:643,entrances:[]}];
    c.research.vitals={rest:{refs:["rest"]}};
    m.dungeons.bounds={};
    m.dungeons.sites={};
    if(mode!=="unmeasured")m.lastBreak={at:c.now-5000,rate:10};
    if(mode==="blocked")site.blocked=1;
    if(mode==="no-cash")pack.pyreals=750;
    if(mode==="unknown")delete q.prices[2470];
    const d=dungeonStudy(c,{active:false});
    d.consider(pose,items,[]);
    assert.equal(m.fatigue?.target,mode==="rest"?96:undefined,mode);
    assert.equal(m.dungeons.open,undefined);
    assert.equal(events.find(([k])=>k==="shop-rest")?.[1].elixir,mode==="rest"?2470:undefined,mode);
    if (mode==="rest") {
      stats.vitals[3].current=96;
      delete m.fatigue;
      site.blocked=1;
      c.now=m.elapsed+=24000;
      d.consider(pose,items,[]);
      assert.equal(m.dungeons.open,undefined);
    }
  }
});

test("finish an interrupted multi-vendor sale at a proven pawn shop in another town",()=>{
  const {h,c,items,m,add,cash}=healer();
  c.kitUses=17;
  c.bot.combat={underAttack:()=>false};
  c.health={pressure:.1,deficit:0};
  h.nearbyRangeM=60;
  h.TryGetBurden=()=>92;
  const pack={kitUses:17,burdenPercent:92};
  const pose={objCellId:0x12340001,x:8,y:8,z:5};
  const landing={...pose,x:50,objCellId:0x24440001};
  const town={name:"Market",gate:{...pose,wcid:42824},landing,grounds:[]};
  c.research.dungeons={network:{lb:7,gates:[{...pose,wcid:29111}],towns:[town]}};
  m.dungeons={};
  const p={...landing,x:130,objCellId:0x25440119,wcid:12308,name:"Pawn Shopkeep",kind:"vendor",via:"placed"};
  c.research.townBuyers=[p];
  const key="shop:12308:"+p.objCellId;
  for(let k=0;k<8;k++)add(303,"Hand Axe",1,{validLocations:0x100000,skill:45});
  const first={sold:c.now-60000,blocked:0},second={failedAt:c.now-10000,blocked:1};
  m.markets={first,second};
  const trip=(live=[])=>counterTrip(c,pose,items,live,()=>true,pack,true);
  assert.equal(trip(),undefined);
  const seen={name:p.name,wcid:p.wcid,kind:p.kind,predicate:"soldKitInside",basis:"observation",
    value:p.objCellId,samples:1,until:Date.now()+120000};
  c.research.evidence=[seen];
  assert.equal(trip().plan.pawn,key);
  assert.equal(trip().plan.offers,8);
  assert.equal(trip([{...pose,kind:"creature"}]),undefined);
  // A training shortfall after a close call can persist long after
  // the pilot has healed. Check the actual capacities and clearance.
  const hp=c.stats.vitals[1],st=c.stats.vitals[3];
  c.health={pressure:.55,deficit:4,expected:112,enduranceReview:{expected:204},vitae:{multiplier:.98}};
  m.injury={at:c.now-100000};
  assert.equal(trip().plan.pawn,key);
  assert.equal(trip([{...pose,kind:"creature",x:49}]),undefined);
  assert.equal(trip([{...pose,kind:"creature",x:60}]).plan.pawn,key);
  for (const [obj,k,v] of [[c.health,"deficit",6],[c.health,"pressure",.8],[hp,"current",101],
    [st,"current",135],[hp,"max",105],[st,"max",190],[c.health.vitae,"multiplier",.93],
    [c.health,"enduranceReview",undefined],[m.injury,"at",c.now-89000]]) {
    const old=obj[k];obj[k]=v;
    assert.equal(trip(),undefined,k);
    obj[k]=old;
  }
  c.health={pressure:.1,deficit:0};
  delete m.injury;
  c.research.stamina={elixir:2470,refs:["acc"]};
  pack.burdenPercent=48;
  h.TryGetBurden=()=>pack.burdenPercent;
  const dose={...seen,predicate:"soldElixirInside"};
  m.staminaDemand={at:c.now-110000,n:2,low:0,level:30};
  assert.equal(trip(),undefined);
  c.research.evidence.push(dose);
  assert.equal(trip().plan.pawn,key);
  for (const [obj,k,v] of [[m.staminaDemand,"low",.5],[dose,"until",0],[dose,"value",p.objCellId+1],
    [m.staminaDemand,"at",c.now+1],[m.staminaDemand,"level",31],[cash,"stackSize",20]]) {
    const old=obj[k];obj[k]=v;
    assert.equal(trip(),undefined,k);
    obj[k]=old;
  }
  for(const wcid of [378,2470,23329]) {
    items.push({wcid,stackSize:1});
    assert.equal(trip(),undefined);
    items.pop();
  }
  items.push({wcid:378,guid:97,itemType:128,name:"Stamina Potion",stackSize:12});
  m.supplied={97:{wcid:378,remaining:12}};
  assert.equal(trip().plan.pawn,key);
  items.pop();
  delete m.staminaDemand;
  const clock=c.now;
  c.now=clock+2000000;
  pack.burdenPercent=92;
  m.markets[key]={blocked:2,failedAt:clock};
  assert.equal(trip(),undefined);
  c.routes={counters:{[key]:{reopenedAfter:clock}}};
  assert.equal(trip().plan.retry,true);
  assert.equal(trip([{...pose,kind:"creature"}]),undefined);
  m.markets[key].failedAt++;
  assert.equal(trip(),undefined);
  delete m.markets[key];
  delete c.routes;
  c.now=clock;
  c.research.evidence.pop();
  pack.burdenPercent=92;
  for(const [obj,k,v] of [[first,"sold",-1],[second,"blocked",0],[seen,"until",0],
    [seen,"value",p.objCellId+1],[seen,"predicate","blockedApproach"],[p,"name","Different"],
    [m.markets,key,{blocked:1}],[m.cooldown,key,c.now+1],[pack,"burdenPercent",103]]) {
    const old=obj[k];obj[k]=v;
    assert.equal(trip(),undefined,k);
    if (old===undefined) delete obj[k];
    else obj[k]=old;
  }
  items.pop();
  assert.equal(trip(),undefined);
  assert.equal(townCounters(c,landing,items,[]),undefined);
  m.saleVisit={key,stall:p,offers:8,arrivedAt:c.now,until:c.now+300000};
  assert.equal(townCounters(c,landing,items,[]).get(key).errand,"sell");
  items.splice(-7);
  assert.equal(townCounters(c,landing,items,[]),undefined);
});

test("looted higher quality kits count toward twelve while the receipt counts only Handy kits",()=>{
  const {c,items,add,order,cash}=healer();
  add(629,"Adept Healing Kit",128,{value:50});
  c.kitUses=45;
  const buy={...order(),sent:true};
  assert.equal(buy.before,1);
  assert.equal(buy.amount,10);
  c.kitUses=46;
  assert.equal(order(),null);
  cash.stackSize-=buy.quoted;
  for(let k=0;k<9;k++)add(628,"Handy Healing Kit",128,{value:10});
  assert.equal(confirmed(buy,{items}),false);
  add(628,"Handy Healing Kit",128,{value:10});
  assert.ok(confirmed(buy,{items}));
  c.kitUses=240;
  assert.equal(order(),null);
});

test("kit purchases respect main and reagent slots, price, finite stock and unbuffed burden",()=>{
  const {h,stats,vendor,cash,order}=healer();
  vendor.items[0].supply=2;
  assert.equal(order().amount,2);
  vendor.items[0].supply=-1;
  cash.stackSize=140;
  assert.equal(order().amount,2);
  cash.stackSize=1200;
  h.TryGetBurden=()=>96;
  assert.equal(order().amount,5);
  stats.attributes[1].current=132;
  assert.equal(order(),null);
  stats.attributes[1].current=120;
  h.TryGetBurden=()=>77;
  h.TryGetPackRoom=()=>({freeItemSlots:11,main:{free:9}});
  assert.equal(order().amount,3);
  h.TryGetPackRoom=()=>({freeItemSlots:30,main:{free:6}});
  assert.equal(order().amount,4);
});

test("separate buyers take gems, spare drops and common scrolls even after burden falls",()=>{
  const {m,items,add,order,room,profile}=setup();
  const gem=add(2413,"Agate",2048);
  const spoon=add(243,"Dinner Plate",256,{validLocations:0x400000});
  const axe=add(303,"Hand Axe",1,{validLocations:0x100000,skill:45});
  const scroll=add(5493,"Scroll of Acid Blast III",8192,{value:18});
  add(1637,"Scroll of Acid Blast",8192,{value:18});
  add(1588,"Aura of Blood Drinker Self",8192);
  add(2702,"Scroll of Imperil Other II",8192,{value:18});
  add(15269,"Foci of Artifice",128);
  add(20631,"Prismatic Taper",4096);
  add(2472,"Wand",32768);
  add(10844,"Gardener Pincer",128);
  add(628,"Handy Healing Kit",128);
  add(2470,"Stamina Elixir",128);
  for(let i=0;i<5;i++) add(27331,"Minor Mana Stone",524288);
  for(let i=0;i<3;i++) add(513,"Plain Lockpick",16384);
  assert.equal(needsShop(items,m,room(),80),true);
  profile.buyAcceptCategories=0x808;
  assert.deepEqual(order().batch.map(i=>i.item),[gem.guid]);
  profile.buyAcceptCategories=0x101;
  assert.deepEqual(order().batch.map(i=>i.item),[spoon.guid,axe.guid]);
  profile.buyAcceptCategories=0xcb000;
  assert.deepEqual(order().batch.map(i=>i.wcid).sort((a,b)=>a-b),[scroll.wcid,27331,27331]);
  assert.equal(room().goods.length,7);
});

test("keep equipment, better rolls, trained options, unknown or rare effects and unverified items",()=>{
  const {h,stats,items,add,room,m}=setup();
  const arm=(patch={})=>add(303,"Hand Axe",1,{validLocations:0x100000,skill:45,...patch});
  const ok=arm({spells:[1613,1623]});
  for(const p of [{spells:[2558]},{spells:[5154]},{spells:[999999]},{skill:44,damage:25},
      {equipMask:1},{stackSize:2},{attuned:1},{bonded:1},{requiresBackpackSlot:true},{value:0},
      {skill:46},{wcid:9999},{validLocations:0},{value:10001}]) arm(p);
  stats.skills[46].training=2;
  delete m.loot[arm().guid];
  for (const k of [17,171,179,265]) arm({attribute:k});
  h.TryGetObjectIntProperty=(g,k)=>items.find(i=>i.guid===g)?.attribute===k ? 1:0;
  const retained=arm(),quest=arm(),unknown=arm();
  h.TryGetObjectBoolProperty=(g,k)=>g===retained.guid && k===91;
  h.TryGetObjectStringProperty=(g,k)=>g===quest.guid && k===33 ? "quest":null;
  h.TryGetObjectDescFlags=g=>g===unknown.guid?undefined:0;
  assert.deepEqual(room().goods,[ok]);
  m.magicSwap={};
  assert.deepEqual(room().goods,[]);
});

test("the drop template and appraisal must agree before selling untrained weapons",()=>{
  const {add,room,stats}=setup();
  const weapon=(wcid,name,skill,weight,spells=[])=>add(wcid,name,1,
    {skill,weight,spells,validLocations:skill===41 ? 0x2000000 : 0x100000});
  const spear=weapon(3876,"Frost Spear",45,682,[1604,1614]);
  const claw=weapon(31786,"Lightning Claw",46,85);
  const sword=weapon(40760,"Nodachi",41,550,[1589,1613]);
  weapon(3876,"Frost Spear",46,682);
  weapon(31786,"Lightning Claw",45,85);
  weapon(40760,"Nodachi",45,550);
  weapon(45120,"Lightning Hand Wraps",46,85,[2550]);
  weapon(3876,"Frost Spear",45,682,[1605]);
  add(294,"Amulet",8,{spells:[1604]});
  add(312,"Light Crossbow",256,{validLocations:0x400000,spells:[1613,2550]});
  assert.deepEqual(room().goods,[spear,sword,claw]);
  stats.skills[45].training=2;
  stats.skills[41].training=2;
  assert.deepEqual(room().goods,[claw]);
});

test("compare each part of common armor with the gear actually worn",()=>{
  const {add,h,room}=setup();
  const al=new Map();
  h.TryGetObjectIntProperty=(g,k)=>k===28 ? al.get(g):undefined;
  function armor(wcid,name,validLocations,value,equipMask=0) {
    const item=add(wcid,name,2,{validLocations,equipMask,spells:[1483]});
    al.set(item.guid,value);
    return item;
  }
  armor(414,"Chainmail Breastplate",0x200,100,0x200);
  const arms=armor(101,"Chainmail Sleeves",0x1800,70,0x1800);
  const waist=armor(415,"Chainmail Girth",0x400,90,0x400);
  const body=armor(42,"Studded Leather Breastplate",0x200,95);
  const shirt=armor(96,"Chainmail Shirt",0xe00,80);
  const spare=armor(101,"Chainmail Sleeves",0x1800,60);
  const boots=armor(7897,"Steel Toed Boots",0x180,75);
  armor(7897,"Steel Toed Boots",0x180,90);
  const hammer=add(359,"War Hammer",1,{validLocations:0x100000,skill:45});
  assert.deepEqual(room().goods,[body,spare,boots,hammer]);
  al.set(arms.guid,80);
  assert.deepEqual(room().goods,[body,shirt,spare,boots,hammer]);
  al.delete(waist.guid);
  assert.deepEqual(room().goods,[body,spare,boots,hammer]);
  waist.equipMask=0;
  al.set(waist.guid,90);
  assert.deepEqual(room().goods,[body,spare,boots,hammer]);
  const cuirass=armor(25641,"Leather Cuirass",0x600,60);
  assert.deepEqual(room().goods,[body,spare,boots,hammer]);
  waist.equipMask=0x400;
  assert.deepEqual(room().goods,[body,shirt,spare,boots,hammer,cuirass]);
});

test("find useful packed jewelry and clothing, respect Lore and reserve them before a sale",()=>{
  const {add,h,room,c,items,stats,m}=setup();
  stats.skills[14]={training:2,current:15};
  const bag={containerId:912},known=new Map();
  const left=add(295,"Bracelet",8,{...bag,validLocations:0x30000,equipMask:0x10000});
  const wrist=add(295,"Bracelet",8,{...bag,validLocations:0x30000,spells:[1109]});
  const neck=add(622,"Necklace",8,{validLocations:0x8000,spells:[275]});
  const pants=add(2599,"Trousers",4,{validLocations:0xc4,equipMask:0xc4});
  const armor=add(2599,"Trousers",4,{...bag,validLocations:0xc4,spells:[24]});
  const ring=add(297,"Ring",8,{validLocations:0xc0000,spells:[703]});
  add(115,"Leather Boots",2,{validLocations:0x180,equipMask:0x180});
  add(134,"Tunic",4,{validLocations:0xe,equipMask:0xe});
  for (const i of items) known.set(i.guid,{...appraisal(h,i),
    difficulty:i===neck?54:2,mana:100,armor:0});
  assert.deepEqual(room().goods,[ring]);
  const next=()=>accessories(items,known,c,room());
  assert.equal(next().mask,0x20000);
  assert.equal(next().item,wrist.guid);
  wrist.equipMask=0x20000;
  const change=next();
  assert.equal(change.item,armor.guid);
  assert.equal(change.replace.item,pants.guid);
  pants.equipMask=0;
  m.headChange={previous:change.replace,next:change};
  assert.equal(headOrder(items,m).item,armor.guid);
  delete m.headChange;
  armor.equipMask=0xc4;
  assert.equal(next(),undefined);
  stats.skills[14].current=54;
  assert.equal(next().item,neck.guid);
  known.get(neck.guid).mana=1;
  assert.equal(next(),undefined);
  left.equipMask=0;
  assert.equal(next(),undefined);
});

function loreStudy() {
  const env=setup(),{c,m,h,stats}=env;
  stats.skills[14]={training:2,current:16,ranks:8,nextCost:257};
  stats.skills[32].nextCost=12500;
  stats.unspentXp=1000;
  m.auraAt=c.now-1;
  Object.assign(c,{outfit:"auto",life:{conversion:{training:2}},health:{pressure:0,deficit:0,load:{percent:97}}});
  h.TryGetPackRoomCached=h.TryGetPackRoom;
  return env;
}

test("a depleted accessory can be exchanged on the correct side and restored after a failed equip",()=>{
  for (const [wcid,name,type,validLocations,mask,other] of [
    [295,"Bracelet",8,0x30000,0x10000,0x20000],[297,"Ring",8,0xc0000,0x80000,0x40000],
    [295,"Bracelet",8,0x30000,0x20000,0x10000],[297,"Ring",8,0xc0000,0x40000,0x80000],
    [622,"Necklace",8,0x8000,0x8000],[2599,"Trousers",4,0xc4,0xc4]
  ]) for (const fail of [true,false]) {
    const {c,m,h,items,add,tx}=loreStudy();
    const old=add(wcid,name,type,{validLocations,equipMask:mask,spells:[1109]});
    const next=add(wcid,name,type,{validLocations,containerId:901,spells:[275]});
    const opposite=other && add(wcid,name,type,{validLocations,equipMask:other,spells:[1109]});
    c.bot.combat={locked:false,underAttack:()=>false};
    h.TryGetObjectIntProperty=(g,k)=>({109:15,107:g===old.guid?0:400})[k];
    h.TryGetSelfEnchantments=()=>[];
    h.UnwieldItem=id=>{assert.equal(id,old.guid);old.equipMask=0;return true;};
    h.SetWielded=(id,slot)=>{
      assert.equal(slot,mask);
      if (fail && id===next.guid) return false;
      items.find(p=>p.guid===id).equipMask=mask;
      return true;
    };
    const clothes=outfit(c),order=()=>clothes.order(items);
    clothes.survey(items);
    const change=order();
    assert.equal(change.item,old.guid);
    assert.equal(change.next.item,next.guid);
    assert.equal(change.mask,mask);
    tx.issue(change);
    tx.reconcile({},items);
    assert.equal(order().item,next.guid);
    tx.issue(order());
    c.now+=10000;
    tx.reconcile({},items);
    if (fail) {
      const restore=order();
      assert.equal(restore.item,old.guid);
      assert.equal(restore.restore,true);
      tx.issue(restore);
      tx.reconcile({},items);
    }
    assert.equal(old.equipMask,fail?mask:0);
    assert.equal(next.equipMask||0,fail?0:mask);
    if (other) assert.equal(opposite.equipMask,other);
    assert.ok(!m.headChange);
    assert.equal(order(),undefined);
  }
});

test("prefer an empty wrist and retain gear with active spells, armor, unknown mana or no space to swap",()=>{
  for (const mode of ["empty","active","armor","set","stale","no-mana","locked","threat","unknown","no-room","no-spells"]) {
    const {c,h,items,add}=loreStudy();
    const old=add(295,"Bracelet",8,{validLocations:0x30000,equipMask:0x10000,spells:[1109]});
    add(295,"Bracelet",8,{validLocations:0x30000,equipMask:mode==="empty"?0:0x20000});
    const next=add(295,"Bracelet",8,{validLocations:0x30000,spells:[275]});
    c.bot.combat={locked:mode==="locked",underAttack:()=>mode==="threat"};
    h.TryGetSelfEnchantments=()=>mode==="unknown"?undefined:mode==="active"?[{spellId:1109}]:[];
    h.TryGetObjectIntProperty=(g,k)=>k===107 ? (g===old.guid ? (mode==="stale"?1:0) : mode==="no-mana"?0:400) : undefined;
    const known=new Map(items.map(i=>[i.guid,{...appraisal(h,i),difficulty:15,mana:i===old?0:400}]));
    if (mode==="armor") known.get(old.guid).armor=10;
    if (mode==="set") known.get(old.guid).set=51;
    if (mode==="no-spells") known.get(old.guid).book=[];
    const change=accessories(items,known,c,{main:{free:mode==="no-room"?0:1}});
    if (mode==="empty") {
      assert.equal(change.item,next.guid);
      assert.equal(change.mask,0x20000);
      assert.equal(change.replace,undefined);
    } else assert.equal(change,undefined,mode);
  }
});

test("pace Lore ranks against real, reachable effects and stop as soon as the slot is usable",()=>{
  const {c,m,h,stats,items,room,add,tx}=loreStudy();
  const necklace=add(622,"Necklace",8,{validLocations:0x8000,spells:[275],containerId:451});
  const seen=new Map(),rank=()=>gearRank(items,seen,c,room());
  assert.equal(rank(),undefined);
  const row={...appraisal(h,necklace),difficulty:54,mana:650};
  seen.set(necklace.guid,row);
  for(const [field,value] of Object.entries({mana:1,limit:2,restricted:true,useSkill:44,specialized:7,level:50,book:[703]})) {
    seen.set(necklace.guid,{...row,[field]:value,useLevel:900});
    assert.equal(rank(),undefined,field);
  }
  seen.set(necklace.guid,row);
  const other=add(294,"Amulet",8,{validLocations:0x8000,equipMask:0x8000});
  assert.equal(rank(),undefined);
  other.equipMask=0;
  c.health.load.percent=101;
  assert.equal(rank(),undefined);
  c.health.load.percent=92;
  c.health.pressure=.8;
  assert.equal(rank(),undefined);
  c.health.pressure=0;
  assert.deepEqual(rank(),{group:"skills",key:"skills:14",id:14,unlock:622,difficulty:54,before:8,cost:257});
  h.RaiseSkill=()=>true;
  tx.issue({kind:"raise",...rank()});
  stats.skills[14].ranks++;
  tx.reconcile({},items);
  assert.equal(m.gearAfter,c.now+12000);
  assert.equal(rank(),undefined);
  c.now=m.gearAfter;
  assert.ok(rank());
  stats.skills[14].current=54;
  assert.equal(rank(),undefined);
  assert.equal(accessories(items,seen,c,room()).item,necklace.guid);
});

test("a known blocked armor spell is retried once at the actual Lore and skill limits",()=>{
  const {c,m,h,stats,items,add,tx}=loreStudy();
  const mask=0x1000,armor=add(101,"Chainmail Bracers",2,{validLocations:mask,equipMask:mask,spells:[1482]});
  h.TryGetObjectIntProperty=(g,k)=>g===armor.guid ? ({28:168,109:38,107:501,115:116,176:6})[k]:undefined;
  h.UnwieldItem=()=>{ armor.equipMask=0; return true; };
  h.SetWielded=()=>{ armor.equipMask=mask; return true; };
  const clothes=outfit(c),order=()=>clothes.order(items);
  stats.skills[6].current=115;
  clothes.survey(items);
  assert.equal(gearRank(items,clothes.known,c),undefined);
  stats.skills[6].current++;
  c.now+=2000;
  clothes.survey(items);
  assert.equal(gearRank(items,clothes.known,c).difficulty,38);
  assert.equal(order(),undefined);
  stats.skills[14].current=38;
  c.bot.combat={locked:true};
  assert.equal(order(),undefined);
  c.bot.combat.locked=false;
  const clear=order();
  assert.equal(clear.item,armor.guid);
  assert.equal(clear.next.awaken,true);
  tx.issue(clear);
  tx.reconcile({},items);
  tx.issue(order());
  tx.reconcile({},items);
  assert.equal(armor.equipMask,mask);
  assert.equal(order(),undefined);
  assert.equal(m.metrics.upgrades ?? 0,0);
});

test("boots coexist with trousers, and an inactive coif can give way to an appraised cap",()=>{
  const {add,h,room,items,stats,m}=setup();
  stats.skills[14]={training:2,current:15};
  const pants=add(2599,"Trousers",4,{validLocations:0xc4,equipMask:0xc4});
  const boots=add(115,"Leather Boots",2,{validLocations:0x180,equipMask:0x180,al:130});
  const shoe=add(133,"Slippers",4,{validLocations:0x100,al:205,containerId:22});
  const coif=add(723,"Studded Leather Coif",2,{validLocations:1,equipMask:1,spells:[1483],al:174});
  const cap=add(118,"Cap",4,{validLocations:1,al:217,containerId:44});
  const known=new Map(items.map(i=>[i.guid,{...appraisal(h,i),armor:i.al,difficulty:15,mana:45}]));
  const next=()=>upgrade(items,known,stats,m,room(),true);
  const change=next();
  assert.equal(change.replace.item,boots.guid);
  assert.equal(change.item,shoe.guid);
  m.headChange={previous:change.replace,next:change};
  boots.equipMask=0;
  assert.equal(headOrder(items,m).mask,0x100);
  m.headChange.restore=true;
  assert.equal(headOrder(items,m).mask,0x180);
  delete m.headChange;
  shoe.equipMask=0x100;
  assert.equal(pants.equipMask,0xc4);
  assert.equal(next(),undefined);
  known.get(coif.guid).difficulty=37;
  assert.equal(next().item,cap.guid);
  assert.equal(next().replace.item,coif.guid);
});

test("replace a coat only with complete coverage, undo a partial wear on failure and resume safely",()=>{
  for (const fail of [false,true]) {
    const {add,h,room,c,items,stats,m,tx}=setup();
    const piece=(wcid,mask,al,worn=false)=>add(wcid,String(wcid),2,{validLocations:mask,al,
      equipMask:worn?mask:0,containerId:worn?0:83});
    const coat=piece(13213,0x1e00,30,true);
    const sleeves=piece(105,0x1800,157);
    const waist=piece(63,0x400,182);
    const chest=piece(414,0x200,132);
    const known=new Map(items.map(i=>[i.guid,{...appraisal(h,i),armor:i.al}]));
    const next=()=>upgrade(items,known,stats,m,room(),true);
    known.get(chest.guid).armor=30;
    assert.equal(next(),undefined);
    known.get(chest.guid).armor=132;
    const {replace,...plan}=next();
    assert.equal(plan.item,sleeves.guid);
    h.UnwieldItem=g=>{items.find(i=>i.guid===g).equipMask=0;return true;};
    h.SetWielded=(g,mask)=>{
      if (fail && g===chest.guid) return false;
      items.find(i=>i.guid===g).equipMask=mask;
      return true;
    };
    tx.issue({kind:"removeHead",key:"headChange",...replace,next:plan});
    tx.reconcile({},items);
    const operations=[];
    for(let k=0;k<8 && m.headChange;k++){
      m.headChange=structuredClone(m.headChange);
      const p=headOrder(items,m);
      assert.ok(p);
      operations.push(p.key);
      tx.issue(p);
      tx.reconcile({},items);
      c.now+=500;
    }
    assert.equal(m.headChange,undefined);
    assert.equal(coat.equipMask,fail ? 0x1e00:0);
    for(const p of [sleeves,waist,chest]) assert.equal(p.equipMask,fail ? 0:p.validLocations);
    assert.deepEqual(operations,["wearHead","wearHead","wearHead",
      ...(fail?["undoArmor","undoArmor","restoreHead"]:[])]);
    if(fail) assert.equal(next(),undefined);
  }
});

test("a plain looted shield needs an identified alternative with at least its AL and no more burden",()=>{
  const {add,h,room,items,m}=setup(), mask=0x200000;
  const int=h.TryGetObjectIntProperty, identify=h.TryGetObjectAppraisal;
  h.TryGetObjectIntProperty=(g,k)=>k===28 ? items.find(i=>i.guid===g)?.armor :
    k===158 ? items.find(i=>i.guid===g)?.requirement : int(g,k);
  const shield=(id,name,armor,weight,rest)=>add(id,name,2,{validLocations:mask,armor,weight,...rest});
  const worn=shield(92,"Large Kite Shield",117,1380,{equipMask:mask,spells:[1483]});
  const starter=shield(93,"Round Shield",20,690);
  delete m.loot[starter.guid];
  const drop=shield(93,"Round Shield",77,690);
  const equal=shield(94,"Large Round Shield",117,1380);
  shield(94,"Large Round Shield",120,1500);
  shield(93,"Round Shield",70,690,{spells:[1483]});
  shield(93,"Round Shield",70,690,{attuned:true});
  shield(93,"Quest Shield",70,690);
  assert.deepEqual(room().goods,[equal]);
  const buckler=shield(44,"Buckler",84,420,{spells:[1483]});
  assert.deepEqual(room().goods,[equal,drop]);
  buckler.requirement=7;
  assert.deepEqual(room().goods,[equal]);
  delete buckler.requirement;
  h.TryGetObjectAppraisal=g=>g===buckler.guid || g===worn.guid ? undefined : identify(g);
  assert.deepEqual(room().goods,[]);
  h.TryGetObjectAppraisal=identify;
  delete buckler.weight;
  const twin=shield(93,"Round Shield",77,690);
  assert.deepEqual(room().goods,[equal,twin]);
  delete drop.armor;
  assert.deepEqual(room().goods,[equal]);
});

test("appraise two-handed drops separately and sell only untrained, verified common weapons",()=>{
  const {stats,h,add,room,m,order}=setup();
  const arm=(extra={})=>add(extra.wcid || 41053,"Acid Greataxe",1,{validLocations:0x2000000,skill:41,
    weight:600,spells:[49,1599,1612],...extra});
  const good=arm(),other=arm({wcid:41071,name:"Frost Shashqa",weight:500});
  assert.equal(tradeAppraisal(good),true);
  assert.equal(tradeAppraisal(arm({validLocations:0x100000})),false);
  assert.equal(tradeAppraisal(arm({name:"Acid Spadone"})),false);
  assert.equal(tradeAppraisal(arm({wcid:41051})),false);
  for (const attrs of [{skill:44},{weaponSkill:45},{attuned:true},{equipMask:0x2000000},
    {spells:[5154]},{spells:[35,49,1599,1612]}]) arm(attrs);
  delete m.loot[arm().guid];
  const noId=arm(),lookup=h.TryGetObjectAppraisal;
  h.TryGetObjectAppraisal=g=>g===noId.guid ? undefined:lookup(g);
  assert.deepEqual(room().goods,[good,other]);
  assert.deepEqual(order().batch.map(i=>i.item),[good.guid,other.guid]);
  stats.skills[41].training=2;
  assert.deepEqual(room().goods,[]);
});

test("sell up to eight current items and require their removal plus the exact receipt",()=>{
  const {add,c,items,cash,tx,order,sent,m,events}=setup();
  for(let i=0;i<10;i++) add(2414,"Azurite",2048);
  const p={...order(),key};
  assert.equal(p.batch.length,8);
  assert.equal(tx.issue(p),true);
  assert.equal(tx.issue(p),false);
  assert.equal(sent[0][1].length,8);
  cash.stackSize+=p.quoted;
  assert.equal(confirmed(m.pending,{items}),false);
  items.splice(2,8);
  cash.stackSize--;
  tx.reconcile({},items);
  assert.ok(m.pending);
  cash.stackSize++;
  tx.reconcile({},items);
  assert.equal(m.pending,null);
  assert.equal(m.metrics.sales,8);
  assert.equal(events.find(([k])=>k==="confirmed")[1].sold.length,8);
  assert.equal(order().batch.length,2);
  assert.equal(c.vendor,1);
});

test("recheck the entire offer before sending and reconcile a rejected subset once",()=>{
  const {add,c,items,cash,tx,order,sent,m,events,profile}=setup();
  const x=add(2416,"Malachite",2048);
  add(2413,"Agate",2048);
  const p={...order(),key};
  x.bonded=1;
  assert.equal(tx.issue(p),false);
  x.bonded=0;
  const categories=profile.buyAcceptCategories;
  profile.buyAcceptCategories=1;
  assert.equal(tx.issue(p),false);
  profile.buyAcceptCategories=categories;
  assert.equal(tx.issue({...p,quoted:1}),false);
  assert.equal(sent.length,0);
  assert.equal(tx.issue(p),true);
  items.splice(2,1);
  cash.stackSize+=p.batch[0].price;
  tx.reconcile({},items);
  assert.ok(m.pending);
  m.elapsed=c.now+=8000;
  tx.reconcile({},items);
  const result=events.find(([k])=>k==="confirmed")[1];
  assert.deepEqual(result.sold,[2416]);
  assert.equal(result.rejected,1);
  assert.equal(m.metrics.sales,1);
  assert.equal(order(),null);
  assert.equal(sent.length,1);
});
