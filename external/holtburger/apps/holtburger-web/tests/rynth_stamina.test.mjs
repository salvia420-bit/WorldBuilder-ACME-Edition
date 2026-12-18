import assert from "node:assert/strict";
import test from "node:test";
import { RynthWebHost } from "../rynth/webhost.js";
import { transactions, confirmed } from "../rynth/cybernetic/actions.js";
import { keepLight, observeMarket, repeatedLoad } from "../rynth/cybernetic/economy.js";
import { freshMemory } from "../rynth/cybernetic/memory.js";
import { provision } from "../rynth/cybernetic/provision.js";
import { localPreparation, shopArrival } from "../rynth/cybernetic/resupply.js";
import { createSupplies } from "../rynth/vt/support/supplies.js";
import { lootCeiling, lootFits, staminaGuide, replayFatigue, replayLoad, observeStamina, staminaNeeds, staminaMarket, staminaOrder,
  recordedSupply, rememberSupply, bottleChecks } from "../rynth/cybernetic/stamina.js";

const claims=[["base_value","75"],["burden","15"],["effect","restores 25 Stamina via boost property pair"]]
  .map(([property,value])=>({name:"Stamina Potion",kind:"item",property,value,refs:["acc"]}));
const potion={wcid:378,name:"Stamina Potion",itemType:128,itemGuid:90,stackSize:1,value:75};
const elixir={wcid:2470,name:"Stamina Elixir",itemType:128,itemGuid:91,stackSize:1,value:150};
const key="shop:30039:104,98";

function setup() {
  const m=freshMemory(1);
  Object.assign(m,{level:30,elapsed:1000000});
  m.quests.earlyExit=true;
  const hp={current:142,max:149},st={current:185,max:213},str={base:120,current:120};
  const stats={level:30,vitals:{1:hp,3:st},attributes:{1:str}};
  const vendor={vendorGuid:34,items:[potion,elixir],sellMultiplier:1.5};
  const items=[{guid:5,wcid:628,stackSize:1},{guid:7,wcid:273,stackSize:500}];
  const room={main:{free:2},freeItemSlots:5};
  const events=[],used=[];
  const h={snap:{},TryGetObjectWcid:()=>30039,TryGetBurden:()=>98,GetPlayerId:()=>50,
    TryGetPlayerStats:()=>stats,TryGetPlayerInventory:()=>items,TryGetObjectDescFlags:()=>0x8000,
    TryGetObjectIntProperty:(id,k)=>k===92 ? 16:k===89 ? 4:k===90 ? id===40?25:65:null,
    BuyFromVendor:()=>true,releaseItemAction(){},tryClaimItemAction:()=>true,
    UseObject:id=>!!used.push(id),UseItemOnTarget:id=>!!used.push(id)};
  const c={variant:"adaptive",bot:{host:h,combat:{underAttack:()=>false}},now:m.elapsed,stats,
    kitUses:16,research:{stamina:staminaGuide(claims)},memory:m,finish(){},
    emit:(kind,e)=>events.push([kind,e])};
  const order=()=>staminaOrder(c,vendor,items,room,key);
  return {c,h,m,hp,st,str,room,vendor,items,events,used,order};
}

test("recheck pincer capacity during a corpse pickup without blocking a needed elixir",()=>{
  const {c,h,room}=setup();
  c.trophySlots=5;
  h.TryGetBurden=()=>82;
  h.TryGetObjectWcid=id=>id===91?2470:378;
  h.TryGetObjectName=id=>id===91?"Stamina Elixir":"Stamina Potion";
  h.TryGetPackRoomCached=()=>room;
  h.TryGetObjectIntProperty=(g,k)=>({1:128,12:1,5:75})[k];
  room.freeItemSlots=6;
  assert.equal(lootFits(c,90),true);
  room.freeItemSlots--;
  assert.equal(lootFits(c,90),false);
  assert.equal(lootFits(c,91),true);
  c.trophySlots=0;
  assert.equal(lootFits(c,90),true);
});

test("a stack of exact stamina elixirs may use supply capacity even at the ordinary loot ceiling",()=>{
  const {c,h,m,items,room}=setup();
  m.limitLoot=true;
  h.TryGetBurden=()=>91;
  h.TryGetObjectWcid=id=>id===91?2470:378;
  h.TryGetObjectName=id=>id===91?"Stamina Elixir":"Stamina Potion";
  h.TryGetPackRoomCached=()=>room;
  let n=2;
  h.TryGetObjectIntProperty=(g,k)=>({1:128,12:n,5:75*n})[k];
  assert.equal(lootFits(c,90),false);
  assert.equal(lootFits(c,91),true);
  items.push({...elixir,stackSize:11});
  assert.equal(lootFits(c,91),false);
  n=1;
  assert.equal(lootFits(c,91),true);
  room.freeItemSlots=2;
  assert.equal(lootFits(c,91),false);
  room.freeItemSlots=6;
  h.TryGetBurden=()=>98;
  assert.equal(lootFits(c,91),false);
  h.TryGetBurden=()=>91;
  h.TryGetObjectName=()=>"Other";
  assert.equal(lootFits(c,91),false);
});

test("a verified looted elixir can sustain a harder fight before retreat, respecting user thresholds",()=>{
  for (const mode of ["use","ordinary","light","early","disabled","custom","unknown","wrong","return"]) {
    const {c,h,m,items,st,used}=setup();
    const id=mode==="light"?40:42;
    const drop={...(id===40?potion:elixir),guid:id};
    items.push(drop);
    if(mode!=="unknown") m.loot={[id]:drop.wcid};
    m.dungeons={open:{phase:mode==="return"?"return":"inside",stepUp:mode!=="ordinary",returnFloor:110}};
    st.current=mode==="early"?110:100;
    if(mode==="wrong") h.TryGetObjectIntProperty=(g,k)=>k===89?4:k===90?25:null;
    const options={getValue:key=>key==="RestamAt"?(mode==="disabled"?0:mode==="custom"?31:30):undefined};
    const supplies=createSupplies({host:h,now:()=>c.now,log(){},options,subscribe(){}});
    c.bot.vt={support:{supplies}};
    const refresh=provision(c),fight={inCombat:true};
    refresh(items,items);
    if(supplies.slot.wants(fight)) supplies.slot.tick(fight);
    assert.deepEqual(used,mode==="use"?[42]:[],mode);
  }
});

test("inventory changes refresh live burden between stat snapshots on a hydrated character",()=>{
  let units=17460,bonus=0,strength=120;
  const session={playerBurden:.97,playerStats:()=>({attributes:[1,strength,120,20]}),
    objectIntProperty:(g,id)=>g!==181 ? undefined : id===5 ? units : id===230 ? bonus : undefined};
  const h=new RynthWebHost(session);
  h.snap={playerGuid:181};
  h.TryGetPlayerStats();
  assert.equal(h.TryGetBurden(),97);
  units=9900;
  assert.equal(h.TryGetEncumbrance(),9900);
  assert.equal(h.TryGetBurden(),55);
  units=18450;
  assert.equal(h.TryGetBurden(),103);
  bonus=8;
  assert.equal(h.TryGetBurden(),51);
  strength=100;
  h.TryGetPlayerStats();
  assert.equal(h.TryGetBurden(),62);
  h.snap={playerGuid:99};
  assert.equal(h.TryGetBurden(),97);
  h.snap={playerGuid:181};
  units=undefined;
  assert.equal(h.TryGetBurden(),97);
  session.playerBurden=undefined;
  assert.equal(h.TryGetBurden(),null);
});

test("a funded pilot leaves the observed Strength loss in reserve for supplies and combat",()=>{
  const {h,c,m,str,items,order,room}=setup();
  c.research.trade={};
  room.freeItemSlots=24;
  str.base=str.current=181;
  items[1].stackSize=5000;
  assert.equal(lootCeiling(c,items),98);
  m.auraAt=0;
  c.lootCeiling=lootCeiling(c,items);
  assert.equal(c.lootCeiling,100*161/181);
  let burden=88;
  h.TryGetBurden=()=>burden;
  h.TryGetObjectIntProperty=(id,k)=>k===5 ? id:null;
  assert.equal(lootFits(c,75),true);
  assert.equal(lootFits(c,175),false);
  assert.equal(lootFits(c,null),false);
  str.current=191;
  assert.equal(lootFits(c,75),false);
  str.current=181;
  burden=89;
  m.limitLoot=keepLight(m,burden,c.lootCeiling);
  assert.equal(m.limitLoot,true);
  assert.equal(keepLight(m,87,c.lootCeiling),true);
  assert.equal(keepLight(m,82,c.lootCeiling),false);
  assert.equal(order().amount,12);
  c.kitUses=0;
  assert.equal(lootCeiling(c,items),98);
  c.kitUses=12;
  items[1].stackSize=100;
  assert.equal(lootCeiling(c,items),98);
});

test("project each pickup against current and unbuffed strength before it adds burden",()=>{
  const {h,c,m,str}=setup();
  let burden=91;
  h.TryGetBurden=()=>burden;
  h.TryGetObjectIntProperty=(id,k)=>k===5 ? id:null;
  assert.equal(lootFits(c,800),true);
  burden=95;
  assert.equal(lootFits(c,800),false);
  assert.equal(lootFits(c,75),true);
  assert.equal(lootFits(c,null),false);
  str.current=130;
  assert.equal(lootFits(c,75),false);
  burden=85;
  assert.equal(lootFits(c,null),true);
  const kits=Array.from({length:11},()=>({wcid:628}));
  h.TryGetPlayerInventory=()=>kits;
  h.TryGetObjectWcid=id=>id===75 ? 628 : 2470;
  assert.equal(lootFits(c,75),true);
  kits.push({wcid:628});
  assert.equal(lootFits(c,75),false);
  assert.equal(lootFits(c,74),true);
  kits.pop();
  m.limitLoot=true;
  assert.equal(lootFits(c,75),false);
  m.quests.earlyExit=false;
  assert.equal(lootFits(c,75),true);
});

test("separate lows at impaired defense survive a shallower incident for one hour",()=>{
  const {m,c,h}=setup();
  h.TryGetBurden=()=>109;
  const event=(at,burden=109,hp=100,fraction=.25)=>({data:JSON.stringify({at,hp,burden,fraction})});
  replayLoad(m,[event(-1),event(0),event(10000),event(60000,104),event(80000,109,0),
    event(120000,109,100,.26),event(180000),event(1000001)]);
  assert.deepEqual(m.loadLows,[0,180000]);
  assert.equal(repeatedLoad(m,c.now),false);
  observeStamina(c,.22);
  c.now+=120000;
  observeStamina(c,.03);
  assert.deepEqual(m.loadLows,[0,180000,1000000]);
  assert.equal(repeatedLoad(m,c.now),true);
  assert.equal(repeatedLoad(m,3600000),false);
  observeStamina(c,.5);
  observeStamina(c,.23);
  assert.deepEqual(m.loadLows,[180000,1000000,1120000]);
  replayLoad(m,[event(999999)]);
  assert.equal(m.loadLows.length,3);
  assert.equal(repeatedLoad({loadLows:[1,30000,60000,60001,120002]},120001),false);
});

test("one fatigue plateau is one incident, with a bounded migration from older sessions",()=>{
  const {c,m}=setup();
  assert.equal(staminaGuide([...claims,{...claims[0],value:"300"}]),undefined);
  replayFatigue(m,[{at:0,hp:0},{at:100,hp:70},{at:200,hp:65},{at:900000,hp:78}]
    .map(p=>({data:JSON.stringify({...p,fraction:.23})})));
  assert.equal(m.staminaDemand.n,2);
  observeStamina(c,.2);
  c.now+=70000;
  observeStamina(c,0);
  assert.equal(m.staminaDemand.n,3);
  assert.equal(m.staminaDemand.low,0);
  observeStamina(c,.5);
  observeStamina(c,.2);
  assert.equal(m.staminaDemand.n,4);
  replayFatigue(m,[]);
  assert.equal(m.staminaDemand.n,4);
});

test("a sale can route the last paid elixir to a nearby restock even after an hour without low stamina",()=>{
  const {m,c,items,room,h}=setup();
  c.research.trade={};
  items[1].stackSize=5000;
  room.freeItemSlots=28;
  h.TryGetBurden=()=>84;
  const shop={wcid:12308,name:"Pawn Shopkeep",via:"placed",kind:"vendor"};
  const here="shop:718:122";
  const find=()=>staminaMarket(m,staminaNeeds(c,items,room),shop,key,185);
  m.markets={[key]:{blocked:4,failedAt:0}};
  m.elapsed=c.now=6000000;
  m.staminaDemand={level:29,n:7,low:0,at:1000000};
  assert.equal(find(),undefined);
  observeMarket(m,"confirmed",{key:here,at:c.now,kind:"sell"});
  assert.ok(find()>0);
  items.push({...elixir,guid:43,stackSize:1});
  assert.equal(find(),undefined);
  m.supplied={43:{wcid:2470,remaining:1}};
  assert.ok(find()>0);
  h.TryGetBurden=()=>96;
  assert.equal(find(),undefined);
  h.TryGetBurden=()=>84;
  m.markets[key].failedAt=m.elapsed-600000;
  assert.equal(find(),undefined);
  m.markets[key].blocked=0;
  c.now=m.elapsed+=31000;
  assert.ok(find()>0);
  c.now=m.elapsed+=90000;
  assert.equal(find(),undefined);
});

test("a town counter funds multiple elixirs and leaves room for kits and reagents",()=>{
  const {m,c,items,room,h,vendor,order}=setup();
  c.research.trade={};
  items[1].stackSize=5000;
  room.freeItemSlots=28;
  h.TryGetBurden=()=>80;
  assert.equal(staminaNeeds(c,items,room),undefined);
  const first={...order(),sent:true};
  assert.equal(first.amount,12);
  assert.equal(first.quoted,2700);
  assert.equal(first.wcid,2470);
  vendor.items[1]={...elixir,supply:3};
  assert.equal(order().amount,3);
  vendor.items[1]=elixir;
  items[1].stackSize=1000;
  assert.equal(order().amount,2);
  items[1].stackSize=5000;
  h.TryGetBurden=()=>93;
  assert.equal(order().amount,3);
  h.TryGetBurden=()=>80;
  const bottle={...elixir,guid:43,stackSize:12};
  items.push(bottle);
  rememberSupply(m,first,items);
  assert.equal(order(),undefined);
  bottle.stackSize=4;
  observeStamina(c,.1);
  assert.equal(staminaNeeds(c,items,room),undefined);
  const refill={...order(),sent:true};
  assert.equal(refill.amount,8);
  assert.equal(refill.before,4);
  bottle.stackSize=12;
  rememberSupply(m,refill,items);
  assert.equal(recordedSupply(m,bottle).boost,65);
  bottle.stackSize=4;
  items.push({...bottle,guid:49});
  assert.equal(order(),undefined);
});

test("a low paid reserve permits a nearby proven elixir stop between sales",()=>{
  const {m,c,items,room,h,vendor,order}=setup();
  c.research.trade={};
  items[1].stackSize=5000;
  room.freeItemSlots=28;
  h.TryGetBurden=()=>80;
  const first={...order(),sent:true}, shop={kind:"vendor",wcid:30039,name:"Healer Deme du Laur"};
  const stack={...elixir,guid:43,stackSize:first.amount};
  items.push(stack);
  rememberSupply(m,first,items);
  c.now=m.elapsed+=7200000;
  const stop=(metres=75)=>staminaMarket(m,staminaNeeds(c,items,room),shop,key,metres);
  stack.stackSize=3;
  assert.equal(stop(),undefined);
  stack.stackSize=1;
  assert.ok(stop()>0);
  assert.equal(stop(91),undefined);
  assert.equal(order().amount,11);
  h.TryGetBurden=()=>98;
  assert.equal(stop(),undefined);
  h.TryGetBurden=()=>80;
  vendor.items=[potion];
  assert.equal(order(),undefined);
  assert.equal(stop(),undefined);
  vendor.items=[elixir];
  assert.equal(order().amount,11);
  delete m.supplied[stack.guid];
  assert.equal(stop(),undefined);
  m.supplied[stack.guid]={wcid:2470,remaining:1};
  c.now=m.elapsed+=21600001;
  assert.equal(stop(),undefined);
});

test("a looted potion can coexist with a new elixir purchase without becoming a paid stack",()=>{
  const {m,c,items,room,h,order}=setup();
  c.research.trade={};
  items[1].stackSize=39952;
  room.freeItemSlots=14;
  h.TryGetBurden=()=>82;
  const drop={...potion,guid:40};
  items.push(drop);
  assert.equal(order(),undefined);
  m.loot={40:378};
  m.staminaDemand={level:30,at:c.now-10000,n:18,low:.21};
  m.staminaStock={[key]:{at:c.now,prices:{2470:203}}};
  const shop={kind:"vendor",via:"placed",wcid:30039,name:"Healer Deme du Laur"};
  const stop=metres=>staminaMarket(m,staminaNeeds(c,items,room),shop,key,metres);
  m.markets={[key]:{blocked:0}};
  assert.ok(stop(200)>0);
  assert.equal(stop(201),undefined);
  m.markets[key].blocked=1;
  assert.equal(stop(119),undefined);
  m.markets[key].blocked=0;
  m.staminaDemand.low=.3;
  assert.equal(stop(119),undefined);
  m.staminaDemand.low=.21;
  const sale=order();
  assert.equal(sale.wcid,2470);
  assert.equal(sale.amount,12);
  assert.equal(sale.before,0);
  assert.equal(sale.paidStacks,undefined);
  assert.equal(recordedSupply(m,drop),undefined);
  drop.attuned=1;
  assert.equal(order(),undefined);
  delete drop.attuned;
  items.push({...elixir,guid:42});
  m.loot[42]=2470;
  assert.equal(order(),undefined);
});

test("a potion-only healer does not block elixirs at the next buyer",()=>{
  const {m,c,items,room,h,vendor,order}=setup();
  c.research.trade={};
  items[1].stackSize=39422;
  room.freeItemSlots=30;
  h.TryGetBurden=()=>79;
  vendor.items=[potion];
  const first={...order(),sent:true};
  assert.equal(first.wcid,378);
  assert.equal(first.amount,12);
  items.push({...potion,guid:45,stackSize:12});
  rememberSupply(m,first,items);
  assert.equal(order(),undefined);
  vendor.items=[potion,elixir];
  const second={...order(),sent:true};
  assert.equal(second.wcid,2470);
  assert.equal(second.before,0);
  assert.equal(second.amount,12);
  h.TryGetBurden=()=>98;
  assert.equal(order(),undefined);
  h.TryGetBurden=()=>79;
  items.push({...elixir,guid:46,stackSize:12});
  rememberSupply(m,second,items);
  assert.equal(order(),undefined);
  items.at(-1).stackSize=9;
  assert.deepEqual(order().paidStacks,[[46,9]]);
  assert.equal(order().amount,3);
  items.at(-2).stackSize=13;
  assert.equal(order(),undefined);
});

test("live pricing and burden choose a light alternative before the reserve or capacity is exceeded",()=>{
  const {c,h,m,str,vendor,room,items,order}=setup();
  assert.equal(order(),undefined);
  observeStamina(c,.2);
  assert.equal(order().wcid,378);
  observeStamina(c,0);
  assert.equal(order().wcid,2470);
  const needs=staminaNeeds(c,items,room);
  const stall={kind:"vendor",wcid:30039,name:"Healer Deme du Laur"};
  assert.ok(staminaMarket(m,needs,stall,key,210)>0);
  assert.equal(staminaMarket(m,needs,stall,key,500),undefined);
  str.current=130;
  assert.equal(order(),undefined);
  str.current=120;
  h.TryGetBurden=()=>99.25;
  assert.equal(order().amount,2);
  assert.equal(order().wcid,378);
  h.TryGetBurden=()=>100;
  assert.equal(order(),undefined);
  h.TryGetBurden=()=>90;
  items[1].stackSize=230;
  assert.equal(order().amount,1);
  items[1].stackSize=200;
  assert.equal(order(),undefined);
  items[1].stackSize=500;
  vendor.items=[{...potion,name:"Healing Potion"},{...elixir,value:149}];
  assert.equal(order(),undefined);
  assert.equal(staminaMarket(m,needs,stall,key,60),0);
  vendor.items=[elixir];
  c.kitUses=5;
  assert.equal(order(),undefined);
  c.kitUses=10;
  h.TryGetObjectDataIdProperty=()=>99;
  assert.equal(order(),undefined);
});

test("a charged hunter with repeated depletion checks a nearby healer before a new departure",()=>{
  const {m,c,items,h,room}=setup();
  const pose={objCellId:0x12340001,x:5,y:12,z:4};
  const seller={...pose,x:125,wcid:30039,name:"Healer",via:"placed",kind:"vendor"};
  c.research.provisionVendors=[seller];
  h.TryGetPackRoomCached=()=>room;
  const stop=()=>localPreparation(c,pose,items,[]);
  m.staminaDemand={level:m.level,n:2,low:.14,at:c.now};
  assert.equal(stop()?.need,"stamina");
  m.staminaDemand.n=1;
  assert.equal(stop(),undefined);
  m.staminaDemand.low=.06;
  assert.equal(stop()?.need,"stamina");
  items.push(elixir);
  assert.equal(stop(),undefined);
});

test("a recent trade opens one wider search for a placed healer with severe stamina demand",()=>{
  const {c,m,items,room}=setup();
  observeStamina(c,0);
  const needs=staminaNeeds(c,items,room);
  const shop={wcid:30039,name:"Healer Deme du Laur",via:"placed",kind:"vendor"};
  const here="shop:31224:403,1755";
  const rank=(p=shop,d=412)=>staminaMarket(m,needs,p,key,d);
  observeMarket(m,"shop-quote",{key:here,at:m.elapsed,stock:30});
  assert.equal(rank(),undefined);
  observeMarket(m,"confirmed",{key:here,at:m.elapsed,kind:"sell"});
  m.shopAfter=m.elapsed+3000;
  assert.equal(rank(),undefined);
  m.elapsed+=3000;
  assert.ok(rank()>0);
  assert.equal(rank(shop,451),undefined);
  assert.equal(rank({...shop,via:"generator"}),undefined);
  assert.equal(staminaMarket(m,{...needs,strong:false},shop,key,410),undefined);
  assert.ok(rank({...shop,wcid:12308,name:"Pawn Shopkeep"})>0);
  assert.equal(rank({...shop,name:"Pawn Shopkeep"}),undefined);
  m.elapsed+=27001;
  assert.equal(rank(),undefined);
  observeMarket(m,"confirmed",{key:here,at:m.elapsed,kind:"buy",spent:17});
  assert.ok(rank()>0);
  m.markets[key]={blocked:2};
  assert.equal(rank(),undefined);
});

test("repeat exhaustion above capacity allows just one light dose after sales and never crosses capacity",()=>{
  const {c,h,m,str,items,vendor,order}=setup();
  h.TryGetBurden=()=>107;
  observeStamina(c,0);
  assert.equal(order(),undefined);
  c.now=m.elapsed+=70000;
  observeStamina(c,.6);
  observeStamina(c,.1);
  const purchase=order();
  assert.equal(purchase.wcid,potion.wcid);
  assert.equal(purchase.amount,1);
  assert.equal(purchase.lightReserve,true);
  assert.equal(purchase.projected,108);
  vendor.items=[elixir];
  assert.equal(order(),undefined);
  vendor.items=[potion,elixir];
  for (const value of [100,150,undefined]) {
    h.TryGetBurden=()=>value;
    assert.equal(order(),undefined);
  }
  h.TryGetBurden=()=>107;
  str.current=str.base=95;
  assert.equal(order(),undefined);
  str.current=str.base=120;
  m.burdenHold=true;
  assert.equal(order(),undefined);
  delete m.burdenHold;
  rememberSupply(m,{...purchase,sent:true},[...items,{...potion,guid:50}]);
  assert.equal(order(),undefined);
  c.now=m.elapsed+=900000;
  assert.equal(order().amount,1);
  c.now=m.elapsed+=900001;
  assert.equal(order(),undefined);
  h.TryGetBurden=()=>92;
  assert.equal(order().wcid,elixir.wcid);
});

test("a 411 m supply walk gets one bounded approach to the loaded healer at the door",()=>{
  const {c,m,h,events}=setup();
  h.nearbyRangeM=48;
  const pose={objCellId:853082163,x:152.35,y:65.76,z:52};
  const seller={objCellId:853082417,x:153,y:59,z:52,kind:"vendor",guid:34,wcid:30039,name:"Healer Deme du Laur"};
  const g=c.goal={...seller,kind:"shop",key:"shop:30039:853082417",distance:410.82,
    entrance:{...pose,y:67.49},start:c.now-120115,restock:true,provisionShop:true};
  const check=(live=[seller])=>shopArrival(c,pose,live);
  assert.equal(check([]),undefined);
  assert.equal(check([{...seller,wcid:30040}]),undefined);
  assert.equal(check([{...seller,objCellId:853082418}]),undefined);
  assert.equal(check([seller,{...pose,kind:"creature"}]),undefined);
  assert.equal(shopArrival(c,{...pose,x:172},[seller]),undefined);
  m.markets={[g.key]:{blocked:2}};
  assert.equal(check(),undefined);
  m.markets={};
  g.provisionShop=false;
  assert.equal(check(),undefined);
  g.magicShop=true;
  g.distance=116;
  assert.equal(check(),undefined);
  g.distance=410.82;
  assert.equal(check(),true);
  c.now+=3000;
  g.magicShop=false;
  g.provisionShop=true;
  assert.equal(shopArrival(c,{...seller,x:154},[seller]),true);
  assert.equal(check([]),undefined);
  assert.equal(events.length,1);
  assert.equal(events[0][0],"shop-arrival");
  c.now+=22000;
  assert.equal(check(),undefined);
  assert.equal(c.now-g.start,145115);
});

test("an active kill task allows a purchase at the current healer without starting a shopping trip",()=>{
  const {c,h,m,items,vendor,room}=setup();
  c.research.trade={};
  m.assignment={contact:33805,progress:0,count:15};
  const key="shop:1384:2897674496";
  const pose=h.snap.pose={objCellId:2897674496,x:23,y:20,z:70};
  const healer={...pose,guid:34,wcid:1384,kind:"vendor",x:24};
  Object.assign(room,{freeItemSlots:13,main:{free:7}});
  items[1].stackSize=54640;
  h.TryGetBurden=()=>87;
  h.TryGetObjectWcid=()=>1384;
  Object.assign(vendor,{items:[elixir],sellMultiplier:1.55});
  const buy=(seller=healer)=>staminaOrder(c,vendor,items,room,key,seller);
  assert.equal(buy(),undefined);
  c.vendor=healer.guid;
  assert.equal(staminaNeeds(c,items,room),undefined);
  assert.equal(staminaNeeds(c,items,room,healer),undefined);
  assert.equal(buy().wcid,2470);
  assert.equal(buy().amount,12);
  for(const change of [{x:35},{guid:88},{wcid:19},{kind:"other"},{cellResolved:false},{objCellId:2897674497}])
    assert.equal(buy({...healer,...change}),undefined);
  c.bot.combat.underAttack=()=>true;
  assert.equal(buy(),undefined);
  c.bot.combat.underAttack=()=>false;
  m.pending={kind:"give"};
  assert.equal(buy(),undefined);
  assert.deepEqual(m.assignment,{contact:33805,progress:0,count:15});
});

test("a distant death mark keeps its travel veto but permits a safe purchase already at the respawn healer",()=>{
  const {c,h,m,vendor,items,room,hp}=setup();
  observeStamina(c,0);
  c.now=m.elapsed+=70000;
  observeStamina(c,.6);
  observeStamina(c,.05);
  h.TryGetBurden=()=>109;
  m.returnPoint={objCellId:2847146009,x:84,y:7,z:94,at:c.now-107762};
  m.danger={pose:{objCellId:836894724,x:15,y:79,z:42},until:c.now+6738};
  h.snap.pose={objCellId:2847146257,x:29,y:158,z:66};
  const seller={...h.snap.pose,x:30,guid:34,wcid:715,kind:"vendor"};
  c.vendor=34;
  h.TryGetObjectWcid=()=>715;
  const counter="shop:715:2847146257";
  const buy=(p=seller)=>staminaOrder(c,vendor,items,room,counter,p);
  assert.equal(staminaNeeds(c,items,room),undefined);
  assert.equal(staminaOrder(c,vendor,items,room,counter),undefined);
  assert.equal(buy().wcid,378);
  assert.equal(buy().amount,1);
  assert.equal(m.danger.until,c.now+6738);
  for (const change of [{x:38},{objCellId:2847146258},{kind:"other"},{guid:25},
      {wcid:716},{cellResolved:false}]) assert.equal(buy({...seller,...change}),undefined);
  m.injury={at:c.now-1300};
  assert.equal(buy(),undefined);
  delete m.injury;
  c.bot.combat.underAttack=()=>true;
  assert.equal(buy(),undefined);
  c.bot.combat.underAttack=()=>false;
  hp.current=98;
  assert.equal(buy(),undefined);
  hp.current=149;
  m.returnPoint.at-=10000;
  assert.equal(buy(),undefined);
  m.returnPoint.at+=10000;
  m.danger.pose=m.returnPoint;
  assert.equal(buy(),undefined);
});

test("a confirmed bottle is reserved in town, used by VT at 82 HP and zero stamina, then the kit is eligible again",()=>{
  const {c,h,m,hp,st,items,events,used,order}=setup();
  observeStamina(c,0);
  const tx=transactions(c),purchase={...order(),key};
  assert.equal(tx.issue(purchase),true);
  const held={...elixir,guid:42};
  items.push(held);
  assert.equal(confirmed(m.pending,{items}),false);
  items[1].stackSize-=purchase.quoted;
  tx.reconcile({},items);
  assert.equal(recordedSupply(m,held).wcid,2470);
  const sale=events.find(([k])=>k==="confirmed")[1];
  observeMarket(m,"confirmed",{...sale,at:c.now});
  assert.equal(m.markets[key].bought,undefined);
  let done;
  const supplies=createSupplies({host:h,now:()=>c.now,log(){},
    subscribe:(event,cb)=>{if(event==="useDone")done=cb;}});
  c.bot.vt={support:{supplies}};
  const refresh=provision(c),fight={inCombat:true};
  st.current=115;
  refresh(items,items);
  assert.equal(supplies.slot.wants({inCombat:false}),false);
  hp.current=82;st.current=0;
  refresh(items,items);
  assert.ok(supplies.slot.wants(fight));
  supplies.slot.tick(fight);
  assert.deepEqual(used,[42]);
  refresh(items,items);
  c.supplyMessage("The Stamina Elixir restores 65 points of your Stamina.");
  const before=items.slice();
  items.pop();st.current=65;done();c.now+=3000;
  refresh(items,before);
  const result=events.find(([k])=>k==="supply-outcome")?.[1];
  assert.equal(result?.restored,65);
  assert.ok(result.reduced);
  supplies.slot.tick(fight);
  c.now+=500;
  refresh(items,items);
  if (used.length===1 && supplies.slot.wants(fight)) supplies.slot.tick(fight);
  assert.deepEqual(used,[42,5]);
});

test("a paid refill cannot hide the final elixir on a different stack",()=>{
  const {c,h,m,items,st,used}=setup();
  const requests=[],replies=new Map();
  h.TryGetObjectIntProperty=()=>undefined;
  h.RequestId=id=>requests.push(id);
  h.TryGetObjectAppraisal=id=>replies.get(id);
  const supplies=createSupplies({host:h,now:()=>c.now,log(){}});
  c.bot.vt={support:{supplies}};
  const refresh=provision(c);
  const stack={...elixir,guid:41,stackSize:5},single={...elixir,guid:42};
  items.push(stack,single);
  m.supplied={41:{wcid:2470,remaining:5},42:{wcid:2470,remaining:1}};
  const good={identifySuccess:true,properties:{ints:{BoosterEnum:4,BoostValue:65}}};
  refresh(items,items);
  replies.set(41,good);
  c.now+=2100;
  refresh(items,items);
  assert.deepEqual(requests,[41,42]);
  items.splice(items.indexOf(stack),1);
  st.current=6;
  c.now+=6000;
  refresh(items,items);
  assert.equal(supplies.slot.wants({inCombat:true}),false);
  replies.set(42,good);
  c.now+=250;
  refresh(items,items);
  assert.ok(supplies.slot.wants({inCombat:true}));
  supplies.slot.tick({inCombat:true});
  assert.deepEqual(requests,[41,42]);
  assert.deepEqual(used,[42]);
});

test("a restored dose needs its own recent paid GUID and a new appraisal before VT may spend it",()=>{
  for(const mode of ["paid","missing","changed","other","over","special","wrong","no-id","retained","attack"]) {
    const {c,h,m,items,events,st}=setup();
    const requests=[];
    st.current=3;
    const row=remaining=>({paid:JSON.stringify({42:{wcid:2470,remaining}})});
    m.bottleChecks=bottleChecks([{paid:null},row(2),row(3),row(0),row(15)]);
    const held={...elixir,guid:mode==="other"?43:42,stackSize:mode==="over"?4:3};
    let offered,appraisal;
    c.bot.vt={support:{supplies:{setSessionItems:r=>offered=r,status:()=>({})}}};
    h.RequestId=id=>requests.push(id);
    h.TryGetObjectAppraisal=()=>appraisal;
    const refresh=provision(c);
    if (mode==="missing") refresh(items,[]);
    items.push(held);
    if (mode==="attack") c.bot.combat.underAttack=()=>true;
    refresh(items,items);
    assert.ok(!offered.some(a=>a.type==="StaminaPotion"));
    if (mode==="changed") {held.stackSize=4;refresh(items,items);held.stackSize=3;}
    if (mode==="retained") h.TryGetObjectDescFlags=()=>0x1008000;
    if (mode!=="no-id") appraisal={identifySuccess:true,spellBook:mode==="special"?[35]:[],
      properties:{ints:{BoosterEnum:4,BoostValue:mode==="wrong"?25:65}}};
    c.now+=6000;
    refresh(items,items);
    const valid=mode==="paid" || mode==="attack";
    assert.equal(offered.some(a=>a.type==="StaminaPotion" && a.guid===42),valid,mode);
    assert.equal(events.filter(([k])=>k==="supply-rechecked").length,valid?1:0,mode);
    assert.equal(!!recordedSupply(m,held),valid,mode);
    if(valid) {
      assert.deepEqual(requests,[42]);
      assert.equal(m.supplied[42].remaining,3);
      assert.ok(!events.some(([k])=>k==="confirmed"));
    }
  }
});

test("ownership, spell, quest and appraisal guards survive the emergency",()=>{
  for(const reason of ["foreign","quest","inscription","retained","spell","wrong boost","unknown use","attuned","larger stack"]) {
    const {c,h,m,hp,st,items}=setup();
    const held={...elixir,guid:42};
    items.push(held);
    if (reason!=="foreign") rememberSupply(m,{sent:true,before:0,kind:"buy",stamina:true,wcid:2470,amount:1},items);
    if (reason==="quest")h.TryGetObjectStringProperty=(_,k)=>k===33?"Quest":null;
    if (reason==="inscription")h.TryGetObjectStringProperty=(_,k)=>k===7?"Keeper":null;
    if (reason==="retained")h.TryGetObjectDescFlags=()=>0x1008000;
    if (reason==="spell")h.TryGetObjectAppraisal=()=>({spellBook:[35],properties:{ints:{}}});
    if (reason==="wrong boost")h.TryGetObjectIntProperty=(_,k)=>k===89?4:25;
    if (reason==="unknown use")h.TryGetObjectDescFlags=()=>null;
    if (reason==="attuned")held.attuned=1;
    if (reason==="larger stack")held.stackSize=3;
    let offered;
    c.bot.vt={support:{supplies:{setSessionItems:rows=>offered=rows,status:()=>({})}}};
    hp.current=42;st.current=0;
    provision(c)(items,items);
    assert.deepEqual(offered,[],reason);
  }
});

test("a current outdoor pack under attack may use a full elixir before the last quarter",()=>{
  for (const mode of ["ambush","withdrawing","quiet","distant","outdated","lower","above half","small"]) {
    const {c,m,items,st}=setup();
    for (const [spec,guid] of [[potion,40],[elixir,42]]) {
      items.push({...spec,guid});
      rememberSupply(m,{sent:true,before:0,kind:"buy",stamina:true,wcid:spec.wcid,amount:1},items);
    }
    st.max=mode==="small"?106:230;
    st.current=mode==="small"?51:mode==="above half"?116:115;
    m.withdrawing=mode==="withdrawing";
    m.withdrawalOrigin={crowd:true};
    c.fieldContext=()=>mode==="outdated"?undefined:{underAttack:mode!=="quiet",within12:mode==="distant"?2:6,
      above120:["withdrawing","lower"].includes(mode)?0:5};
    let rows;
    c.bot.vt={support:{supplies:{setSessionItems:list=>rows=list,status:()=>({})}}};
    provision(c)(items,items);
    const doses=rows.filter(r=>r.type==="StaminaPotion");
    assert.deepEqual(doses.map(r=>[r.wcid,r.combatAt]),
      ["ambush","withdrawing"].includes(mode)?[[2470,50]]:[],mode);
  }
});

test("a funded peer dungeon break can spend at most two small doses or one spare elixir",()=>{
  for (const mode of ["small","last","large","attack","short","unknown","pressure","late","new","wrong","kit",
      "health","buffs","reserve","empty","no-goal","close","insufficient","assignment","pending"]) {
    const {c,m,h,st,hp,items}=setup();
    const n=mode==="large"?5:mode==="last" || mode==="reserve"?1:3;
    for (const [spec,guid,size] of [[potion,40,8],[elixir,42,n]]) {
      items.push({...spec,guid,stackSize:size});
      rememberSupply(m,{sent:true,before:0,kind:"buy",stamina:true,wcid:spec.wcid,amount:size},items);
    }
    st.max=231;st.current=mode==="close"?174:mode==="insufficient"?105:125;
    const start=c.now-(mode==="late"?86000:mode==="new"?9000:30000);
    m.fatigue={start,dungeon:7,target:181,prepDoses:0};
    m.dungeons={preparation:{start}};
    if (mode==="wrong") m.dungeons.preparation.start--;
    if (mode==="no-goal") delete m.fatigue.prepDoses;
    if (mode==="pending") m.pending={};
    if (mode==="assignment") m.assignment={};
    if (mode==="health") hp.current=125;
    if (mode==="kit") h.TryGetObjectIntProperty=()=>0;
    c.fieldContext=()=>mode==="short"?undefined:{underAttack:mode==="attack",within12:mode==="pressure"?1:0,
      above120:0,unknown:mode==="unknown"?1:0};
    c.routeStock=()=>({quest:"free",active:mode==="buffs"?2:4,elixirs:n,
      potions:mode==="empty"?3:mode==="reserve"?7:8-m.fatigue.prepDoses});
    let rows,lastAction;
    c.bot.vt={support:{supplies:{setSessionItems:list=>rows=list,status:()=>({lastAction})}}};
    const load=provision(c);
    function offers() {
      load(items,items);
      return rows.filter(r=>r.type==="StaminaPotion").map(r=>r.wcid);
    }
    const small=mode==="small" || mode==="last";
    const expected=small?[378]:mode==="large"?[2470]:[];
    assert.deepEqual(offers(),expected,mode);
    if (!expected.length) continue;
    lastAction={kind:"use",type:"StaminaPotion",guid:small?40:42};
    st.current+=25;
    assert.deepEqual(offers(),[]);
    c.now+=3500;
    assert.deepEqual(offers(),small?[378]:[],mode);
    if (small) lastAction={...lastAction};
    assert.deepEqual(offers(),[]);
    c.now+=3500;
    assert.deepEqual(offers(),[]);
    assert.equal(m.fatigue.prepDoses,2);
  }
});

test("use the full elixir under pressure when it fits, preserving the small dose at rest",()=>{
  for (const [mode,value,preferred] of [["quiet",41,378],["retreat",41,2470],["attacked",41,2470],
      ["depleted",10,2470],["short",17,378],["reserve",54,undefined]]) {
    const {c,m,st,items}=setup();
    for (const [spec,guid] of [[potion,40],[elixir,42]]) {
      items.push({...spec,guid});
      rememberSupply(m,{sent:true,before:0,kind:"buy",stamina:true,wcid:spec.wcid,amount:1},items);
    }
    st.current=value;
    if (mode==="short") st.max=80;
    m.withdrawing=mode==="retreat";
    c.bot.combat.underAttack=()=>["short","attacked","reserve"].includes(mode);
    let rows;
    c.bot.vt={support:{supplies:{setSessionItems:list=>rows=list,status:()=>({})}}};
    provision(c)(items,items);
    const offered=rows.filter(r=>r.type==="StaminaPotion");
    assert.equal(offered[0]?.wcid,preferred,mode);
    if (preferred) assert.equal(offered.length,2,mode);
  }
});
