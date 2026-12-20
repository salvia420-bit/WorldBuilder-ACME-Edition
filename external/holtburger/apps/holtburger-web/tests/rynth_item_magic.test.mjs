import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {itemMagicGuide,itemSheet,itemTraining,magicRank} from "../rynth/cybernetic/item_magic.js";
import {transactions,confirmed} from "../rynth/cybernetic/actions.js";
import {chargeOrder,sendCharge} from "../rynth/cybernetic/mana_charge.js";
import {freshMemory} from "../rynth/cybernetic/memory.js";
import {magicInventory,magicMarket,magicNeeds,magicOrder,scrivenerScroll,tryShopStairs} from "../rynth/cybernetic/magic_shop.js";
import {missingAura,weaponMagic,weaponReadiness} from "../rynth/cybernetic/weapon_magic.js";
import {buyerReturn,focusArrival,localPreparation,prepareSupply} from "../rynth/cybernetic/resupply.js";
import {focusTrip,scrollRest} from "../rynth/cybernetic/dungeons.js";
import {starterSkills} from "../rynth/cybernetic/character.js";
import {computeSkillBudget} from "../plugins/character-creation.js";
import {RynthWebHost,observeLoginSkills} from "../rynth/webhost.js";
import {RynthBuffLoop} from "../rynth/buff_loop.js";

test("campaign startup captures transient login credits once, only for a matching session and sheet",()=>{
  for(const mode of ["same","relogin","level","training","present zero","twice"]) {
    let snapshot=0,level=23,training=1,property;
    const h={playerGuid:()=>21,objectIntProperty:()=>property,
      get playerSkillCredits(){return snapshot;},
      playerStats:()=>({levelInfo:[level],skills:[16,10,10,0,training,100,32,37,37,27,2,500]})};
    const read=observeLoginSkills(h);
    read();snapshot=7;read();snapshot=0;read();
    if(mode==="level")level++;
    if(mode==="training")training++;
    if(mode==="present zero")property=0;
    const opts={noEventTap:true};
    if(mode==="twice")new RynthWebHost(h,opts);
    const host=new RynthWebHost(mode==="relogin"?{...h}:h,opts);
    host.TryGetPlayerStats();
    assert.equal(host.TryGetSkillCredits(),mode==="same"?7:0,mode);
  }
});

test("login credits survive an absent property only for the same live skill sheet",()=>{
  let guid=21, credits=10, snapshot=10, level=32, training=1;
  const session=()=>({playerGuid:()=>guid,
    get playerSkillCredits(){return snapshot;},
    objectIntProperty:(id,key)=>id===guid && key===24?credits:undefined,
    playerStats:()=>({levelInfo:[level],skills:[16,10,10,0,training,100,32,37,37,27,2,500]}),
    trainSkill:()=>true});
  const host=new RynthWebHost(session(),{noEventTap:true});
  const read=()=>{host.TryGetPlayerStats();return host.TryGetSkillCredits();};
  assert.equal(read(),10);
  credits=undefined;snapshot=0;
  assert.equal(read(),10);
  credits=0;
  assert.equal(read(),0);
  credits=undefined;
  assert.equal(read(),0);
  snapshot=13;
  assert.equal(read(),13);
  assert.equal(host.skillCreditSource,"snapshot");
  snapshot=0;
  assert.equal(read(),13);
  assert.equal(host.skillCreditSource,"session");
  for (const change of ["new-level","changed-skill","new-player","relog","spend"]) {
    credits=snapshot=9;
    assert.equal(read(),9);
    credits=undefined;snapshot=0;
    if (change==="new-level") level++;
    if (change==="changed-skill") training=2;
    if (change==="new-player") guid++;
    if (change==="relog") host.attach(session());
    if (change==="spend") host.TrainSkill(16,6);
    assert.equal(read(),0,change);
  }
});

test("a private level, XP and credits gap cannot fabricate a debit or change raw XP",()=>{
  for (const varied of ["none","changed-training","present-zero","spent","new-level"]) {
    let balance=10,level=32,xp=8434355,training=1,property;
    const h={playerGuid:()=>21,objectIntProperty:()=>property,trainSkill:()=>true,
      get playerSkillCredits(){return balance;},
      playerStats:()=>({levelInfo:[level,xp,0,0,0],skills:[16,10,10,0,training,100,32,37,37,27,2,500]})};
    const read=observeLoginSkills(h);
    read();
    balance=0;level=1;xp=0;
    read();
    const host=new RynthWebHost(h,{noEventTap:true});
    if(varied==="changed-training")training=2;
    if(varied==="present-zero")property=0;
    if(varied==="spent")host.TrainSkill(16,6);
    if(varied==="new-level")level=33;
    const stats=host.TryGetPlayerStats();
    assert.equal(stats.level,level);
    assert.equal(stats.totalXp,0);
    assert.equal(host.TryGetSkillCredits(),varied==="none"?10:0,varied);
    level=32;xp=8434355;property=undefined;host.TryGetPlayerStats();
    assert.equal(host.TryGetSkillCredits(),varied==="none"?10:0,varied);
  }
});

test("only the adaptive default can exchange exactly eight Soldier credits in the retail catalog",()=>{
  const table=JSON.parse(readFileSync(new URL("../data/skill-table.json",import.meta.url)));
  const skills=table.skills.map(s=>({...s,skillId:s.skillIdInt,retired:false}));
  const costs=id=>id===14 ? {trainedCost:0,specializedCost:2}:skills.find(s=>s.skillId===id);
  const soldier={name:"Soldier",normalSkills:[47,21],primarySkills:[44,48,6,52]};
  const plan=(magic,name="Soldier",c=costs)=>starterSkills(skills,{...soldier,name},c,52,magic);
  const ordinary=plan(),magic={skill:32,cost:8},fresh=plan(magic);
  assert.equal(computeSkillBudget(fresh,costs,52).spent,52);
  assert.deepEqual([32,47,52,44,48,6,21].map(i=>fresh[i].class),[2,1,2,3,3,3,2]);
  assert.deepEqual(plan({...magic,cost:7}),ordinary);
  assert.deepEqual(plan(magic,"Other"),ordinary);
  assert.deepEqual(plan(magic,"Soldier",id=>id===32 ? {...costs(32),trainedCost:9}:costs(id)),ordinary);
});

const ladders=JSON.parse(readFileSync(new URL("../rynth/spell_ladders.json",import.meta.url)));
const claims=[
  ["skill","Item Enchantment","train_cost","8"],
  ["skill","Item Enchantment","formula","(Focus + Self) / 4"],
  ["item","Foci of Artifice","school","Item magic"],
  ["spell","Lifestone Tie","client_spell_id","2644"],
  ["spell","Lifestone Recall","client_spell_id","1635"],
  ["spell","Aura of Blood Drinker I","mana_cost","10"],
  ["spell","Aura of Blood Drinker II","mana_cost","20"],
  ["spell","Aura of Blood Drinker III","mana_cost","30"],
  ["spell","Aura of Blood Drinker IV","mana_cost","40"],
  ...["Blood Drinker","Swift Killer","Defender","Heart Seeker"].map(n=>
    ["spell","Aura of "+n+" I","target","self weapon aura"])
].map(([kind,name,property,value])=>({kind,name,property,value,refs:["acc"]}));

function fixture() {
  const m=freshMemory(1);
  m.quests.earlyExit=true;
  const training=[],events=[];
  const row={training:1,current:20,base:20,ranks:0,nextCost:55};
  const host={snap:{},TryGetKnownSpells:()=>[35,49,1612,1613,1635],TryGetSkillCredits:()=>16,
    TrainSkill:(id,cost)=>{training.push([id,cost]);return true;},releaseItemAction(){}};
  const c={memory:m,variant:"adaptive",now:1040000,emit:(k,e)=>events.push([k,e]),
    bot:{combat:{},host},research:{itemMagic:itemMagicGuide(claims,ladders)},
    stats:{level:26,unspentXp:120,skills:{32:row},vitals:{5:{current:100}}}};
  const items=[{validLocations:0x1000000,wcid:2472,guid:17}];
  const sheet=()=>c.magic=itemSheet(c,items);
  return {m,c,items,host,row,training,events,sheet};
}

test("training uses only the ACC training cost and verifies both live sheet changes",()=>{
  const {m,c,host,row,training,events,sheet,items}=fixture();
  assert.equal(c.research.itemMagic.auras.length,4);
  assert.equal(itemMagicGuide([...claims,{...claims[0],value:"16"}],ladders),undefined);
  assert.equal(itemMagicGuide(claims.slice(1),ladders),undefined);
  const order=itemTraining(c,sheet());
  assert.equal(order.cost,8);
  const tx=transactions(c);
  host.TryGetSkillCredits=()=>7;
  assert.equal(itemTraining(c,sheet()),undefined);
  assert.equal(tx.issue(order),false);
  host.TryGetSkillCredits=()=>16;
  assert.equal(tx.issue(order),true);
  assert.equal(tx.issue(order),false);
  assert.deepEqual(training,[[32,8]]);
  row.training=2;
  assert.equal(confirmed(order,{stats:c.stats,host}),false);
  host.TryGetSkillCredits=()=>8;
  tx.reconcile({},items);
  assert.ok(!m.pending);
  assert.equal(events.at(-1)[0],"skill-trained");
  assert.equal(itemTraining(c,sheet()),undefined);
});

test("trained spell tiers use the known book and the actual RynthSuite skill thresholds",()=>{
  const {c,row,sheet,items}=fixture();
  assert.equal(sheet().tier,0);
  assert.equal(magicRank(c),undefined);
  row.training=2;
  assert.equal(sheet().tier,0);
  assert.equal(magicRank(c).id,32);
  for (const [value,tier,id] of [[35,1,35],[84,1,35],[85,2,1612],[135,3,1613],[435,8,1613]]) {
    row.current=row.base=value;
    const report=sheet();
    assert.equal(report.tier,tier);
    assert.equal(report.auras[0].spell.id,id);
    assert.equal(report.auras.find(p=>p.family==="Defender").spell,undefined);
    assert.equal(report.recall,true);
    assert.equal(report.tie,false);
  }
  assert.equal(magicRank(c),undefined);
  assert.equal(sheet().focus,false);
  items.push({wcid:15269},{wcid:20631,stackSize:12});
  assert.equal(sheet().focus,true);
  assert.equal(sheet().tapers,12);
});

function market() {
  const f=fixture(),{c,row,items,sheet}=f;
  row.training=2;row.current=row.base=35;
  c.kitUses=15;
  const money={wcid:273,stackSize:1110};
  items.push(money);
  const room={main:{free:2},containers:{free:2},packs:[],freeItemSlots:2};
  const goods=(wcid,name,itemType,value)=>({wcid,name,itemType,value,itemGuid:wcid+200,stackSize:1});
  const vendor={vendorGuid:100,items:[goods(136,"Pack",512,65),goods(15269,"Foci of Artifice",128,500),
    goods(691,"Lead Scarab",4096,10),goods(20631,"Prismatic Taper",4096,22)],sellMultiplier:1};
  const key="shop:22:77";
  const order=()=>{sheet();return magicOrder(c,vendor,items,room,key);};
  return {...f,money,room,vendor,order,key};
}

function depletedCharm() {
  const f=market(),{m,c,host,room,items,money,vendor}=f;
  money.stackSize=58000;
  c.stats.attributes={1:{base:135,current:135}};
  room.main.free=room.freeItemSlots=4;
  m.quests.pathLoot=m.meleeBuild=true;
  m.charm={active:false,equipped:true,difficulty:15,lore:16,xpSpell:true,mana:0};
  c.bot.combat.underAttack=()=>false;
  const charm={name:"Pathwarden Trinket",guid:10001,wcid:41513,validLocations:0x4000000,equipMask:0x4000000};
  items.push(charm,{wcid:15269},{wcid:20631,stackSize:20},{wcid:691,stackSize:30});
  const charge={wcid:4616,name:"Great Mana Charge",itemType:524288,stackSize:1,value:5500};
  vendor.items=[{...charge,itemGuid:880}];
  const sent=[],asks=[],mana={[charm.guid]:0,500:1000};
  Object.assign(host,{TryGetBurden:()=>95,TryGetPlayerInventory:()=>items,
    TryGetObjectAppraisal:guid=>({identifySuccess:true,guid}),
    TryGetObjectIntProperty:(g,k)=>k===107?mana[g]:k===108?6000:k===5?50:undefined,
    RequestId:id=>asks.push(id),tryClaimItemAction:()=>true,
    UseItemOnTarget:(i,g)=>{sent.push([i,g]);return true;}});
  return {...f,charge:{...charge,guid:500},sent,asks,charm,mana};
}

test("buy one prefilled charge within the remaining capacity and preserve supply money",()=>{
  const {m,c,host,items,money,charge,vendor,order}=depletedCharm();
  const purchase=order();
  assert.deepEqual([purchase.wcid,purchase.amount,purchase.quoted,purchase.refill],[4616,1,5500,1000]);
  money.stackSize=11499;
  assert.equal(order(),undefined);
  money.stackSize=58000;
  host.TryGetBurden=()=>100;
  assert.equal(order(),undefined);
  host.TryGetBurden=()=>88;
  items.push(charge);
  assert.equal(order(),undefined);
  items.pop();
  m.charm.active=true;
  assert.equal(order(),undefined);
  m.charm.active=false;
  vendor.items[0].value=1;
  assert.equal(order(),undefined);
  vendor.items[0].value=5500;
  m.chargeAfter=c.now+1;
  assert.equal(order(),undefined);
});

test("never drain gear with an empty stone and require both consumption and increased trinket mana",()=>{
  const {m,c,items,host,charge,mana,sent,asks,charm}=depletedCharm();
  items.push({wcid:2434,name:"Lesser Mana Stone",itemType:524288,guid:490,stackSize:1});
  assert.equal(chargeOrder(c,items),undefined);
  items.push(charge);
  const p=chargeOrder(c,items);
  assert.equal(p.mana,1000);
  for(const bad of [undefined,null,0,100]) {
    mana[500]=bad;
    assert.equal(sendCharge(c,p),false);
  }
  mana[500]=1000;
  assert.equal(sendCharge(c,{...p,guid:1}),false);
  assert.equal(sendCharge(c,{...p,item:490}),false);
  c.bot.combat.locked=true;
  assert.equal(sendCharge(c,p),false);
  c.bot.combat.locked=false;
  const tx=transactions(c);
  m.triedCharm=true;
  assert.ok(tx.issue(p));
  assert.deepEqual(sent,[[500,charm.guid]]);
  items.pop();
  c.now+=700;
  tx.reconcile({},items);
  assert.deepEqual(asks,[charm.guid]);
  assert.ok(m.pending);
  mana[charm.guid]=1000;
  assert.equal(confirmed(m.pending,{items:[...items,charge],host}),false);
  tx.reconcile({},items);
  assert.equal(m.pending,null);
  assert.equal(m.triedCharm,undefined);
  assert.ok(m.chargeAfter>c.now);
});

test("cash a Gardener reward once only with a live focus quote, full payment and pack capacity",()=>{
  const {items,room,m,c,host,money,vendor,order,key}=market();
  const note={guid:221,wcid:2626,name:"Trade Note (50,000)",itemType:0x40000,
    stackSize:1,value:50000,bonded:1};
  items.push(note);
  room.main.free=4;
  room.freeItemSlots=10;
  const stock=vendor.items[1];
  vendor.items=[stock];
  vendor.sellMultiplier=50;
  const profile={vendorGuid:100,buyAcceptCategories:270464};
  host.TryGetVendorProfile=()=>profile;
  c.bot.combat.underAttack=()=>false;
  c.research.trophies=[{wcid:10844}];
  const task="trophy:10844:1000";
  m.trophies={10844:{lb:643,at:1000,paid:2000,note:221}};
  m.quests[task]=true;
  assert.equal(order(),undefined);
  m.submitted={[task]:true};
  const cash=order();
  assert.equal(cash.kind,"sell");
  assert.equal(cash.item,221);
  assert.equal(cash.wcid,2626);
  const scribe={kind:"vendor",name:"Master Scrivener of Item Magic",wcid:20211};
  assert.ok(magicMarket(m,magicNeeds(c,items,room),scribe,key,100));
  for (const [obj,prop,value] of [[room.main,"free",2],[room.containers,"free",0],
      [vendor,"items",[]],[c,"kitUses",5],[profile,"buyAcceptCategories",64],
      [c.bot.combat,"underAttack",()=>true],[vendor,"sellMultiplier",51],[profile,"vendorGuid",5]]) {
    const old=obj[prop];obj[prop]=value;
    assert.equal(order(),undefined,prop);
    obj[prop]=old;
  }
  let calls=0;
  host.tryClaimItemAction=()=>true;
  host.SellToVendor=()=>{calls++;return true;};
  c.finish=()=>{};
  const tx=transactions(c);
  assert.ok(tx.issue({...cash,key}));
  assert.equal(order(),undefined);
  items.pop();
  money.stackSize+=25000;
  assert.equal(confirmed(m.pending,{items}),false);
  assert.equal(order(),undefined);
  money.stackSize+=25000;
  assert.equal(confirmed(m.pending,{items}),true);
  tx.reconcile({},items);
  assert.equal(m.trophies[10844].credited,true);
  assert.equal(tx.issue({...cash,key}),false);
  assert.equal(calls,1);
  assert.equal(order().wcid,15269);
  delete m.trophies[10844].credited;
  money.stackSize-=25000;
  assert.equal(order(),undefined);
  money.stackSize+=25000;
  assert.equal(order().wcid,15269);
  assert.equal(m.trophies[10844].credited,true);
});

test("a second Pack needs matching full inventory, capacity and space for the focus",()=>{
  const {items,room,m,money,order}=market();
  m.magicPack=true;
  const pack={wcid:136,name:"Pack",itemType:512,guid:222,stackSize:1};
  items.push(pack);
  room.packs=[{guid:223,cap:24,free:1}];
  assert.equal(order().wcid,15269);
  room.packs[0].guid=222;
  assert.equal(order().wcid,136);
  room.containers.free=1;
  assert.equal(order().wcid,15269);
  room.containers.free=2;
  money.stackSize=210;
  assert.notEqual(order()?.wcid,136);
  money.stackSize=1200;
  items.push({...pack,guid:224});
  assert.equal(order().wcid,15269);
});

test("a stocked merchant must actually sell the right items and leave money and room for healing",()=>{
  const {c,m,items,money,vendor,room,key,order}=market();
  assert.equal(order().wcid,136);
  room.containers.free=1;
  assert.equal(order().wcid,15269);
  room.containers.free=0;
  money.stackSize=52;
  assert.equal(order(),undefined);
  money.stackSize=1110;
  items.push({wcid:15269,stackSize:1});
  const buy=order();
  assert.equal(buy.wcid,691);
  assert.equal(buy.amount,4);
  assert.equal(confirmed(buy,{items}),false);
  money.stackSize-=buy.quoted;
  const stack={wcid:691,stackSize:1};
  items.push(stack);
  assert.equal(confirmed(buy,{items}),false);
  stack.stackSize=4;
  assert.equal(confirmed({...buy,sent:false},{items}),false);
  assert.equal(confirmed({...buy,sent:true},{items}),true);
  money.stackSize--;
  assert.equal(confirmed({...buy,sent:true},{items}),false);
  money.stackSize++;
  assert.equal(order().wcid,20631);
  vendor.items[3].name="Used Taper";
  assert.equal(order(),undefined);
  const needs=magicNeeds(c,items,room);
  assert.equal(magicMarket(m,needs,{name:"Archmage",kind:"vendor"},key,100),undefined);
  assert.ok(magicMarket(m,needs,{name:"Archmage",kind:"vendor"},"untried",100));
  assert.equal(magicMarket(m,needs,{name:"Archmage",kind:"creature"},"untried",100),undefined);
});

test("read only a matching scroll at the trained tier and confirm both loss and a new known spell",()=>{
  const {c,host,items,room,sheet}=market();
  sheet();
  const scroll={guid:77,itemType:8192,name:"Aura of Defender Self",wcid:1880,stackSize:1};
  assert.equal(magicInventory(c,[{...scroll,wcid:1599}],room),undefined);
  assert.equal(magicInventory(c,[{...scroll,itemType:1}],room),undefined);
  const order=magicInventory(c,[...items,scroll],room);
  assert.equal(order.spell,1599);
  assert.equal(confirmed(order,{items,host}),false);
  host.TryGetKnownSpells=()=>[1599];
  assert.equal(confirmed(order,{items:[...items,scroll],host}),false);
  assert.equal(confirmed(order,{items,host}),true);
  assert.equal(magicInventory(c,[scroll],room),undefined);
});

function ready() {
  const f=market();
  const {c,host,items,sheet,row}=f;
  const main={guid:94,wcid:301,equipMask:0x100000};
  row.current=row.base=85;
  items[0].itemType=32768;
  items.push(main,{wcid:15269},{wcid:691,stackSize:3},{wcid:20631,stackSize:6},{wcid:689,stackSize:2});
  Object.assign(c.stats.vitals,{1:{max:110,current:110},3:{max:130,current:130}});
  sheet();
  c.bot.combat.underAttack=()=>false;
  const casts=[],orders=[],registry=[];
  Object.assign(host,{nearbyRangeM:80,TryGetSelfEnchantments:()=>registry,
    TryGetPackRoomCached:()=>({main:{free:4}}),GetPlayerId:()=>101});
  host.snap.combatMode=1;
  c.bot.setBuffs=async ids=>{
    c.bot.buffSpec=ids;
    casts.push(ids);
    c.bot.buff={status:{},setDesired(){},setSkillCap(fn){this.cap=fn;}};
    return ids;
  };
  const tx={issue:order=>{orders.push(order);return true;}};
  const buffs=weaponMagic(c,tx);
  const pose={objCellId:0x12340001,x:15,y:20,z:7};
  return {...f,buffs,main,casts,orders,pose,registry,tx};
}

test("the actual wand swap favors mana conversion, active link and then defense",()=>{
  for (const [lore,mana,base,level,expect] of [[41,200,.02,26,82],[42,200,.02,26,81],
      [42,0,.02,26,82],[42,200,0,26,82],[42,200,.02,27,82]]) {
    const {c,items,tx,pose,orders}=ready();
    const linked={...items[0],guid:81,wcid:2366},plain={...items[0],guid:82,wcid:2548};
    items.push(linked,plain);
    c.stats.skills[14]={current:lore};
    const known=new Map([[81,{...linked,defense:1.03,conversion:base,difficulty:42,mana,book:[1476],
        requirements:[[7,0,level]]}],[82,{...plain,defense:1.04,conversion:.02,requirements:[]}]]);
    const buffs=weaponMagic(c,tx,known);
    assert.ok(buffs.tick(pose,[],items));
    assert.equal(orders[0].item,expect);
  }
});

test("route readiness separates a book above skill, a supplied cast and a verified aura",()=>{
  const {c,host,items,row,sheet,registry}=ready();
  const observe=()=>{sheet();return weaponReadiness(c,items);};
  row.current=73;
  host.TryGetKnownSpells=()=>[1612];
  const above=observe();
  assert.equal(above.learned,1);
  assert.equal(above.withinSkill,0);
  assert.equal(above.usable,0);
  host.TryGetKnownSpells=()=>[35,1612];
  c.stats.vitals[5].current=9;
  assert.equal(observe().withinSkill,1);
  assert.equal(observe().usable,0);
  c.stats.vitals[5].current=10;
  assert.equal(observe().usable,1);
  assert.equal(observe().active,0);
  registry.push({family:154,spellId:35,remainingS:119});
  assert.equal(observe().active,1);
  items.find(i=>i.wcid===20631).stackSize=0;
  assert.equal(observe().usable,0);
  assert.equal(observe().active,1);
  registry[0].remainingS=0;
  assert.equal(observe().active,0);
});

test("weapon aura selection needs mana, components, a live registry and a usable known tier",()=>{
  const {c,items,row,sheet}=ready();
  const choose=()=>missingAura(c,items,[])?.id;
  assert.equal(choose(),1612);
  assert.equal(missingAura(c,items,null),undefined);
  assert.equal(missingAura(c,items,[{family:154,spellId:1612,remainingS:300}]),undefined);
  row.current=84;sheet();
  assert.equal(choose(),35);
  row.current=85;sheet();
  c.magic.mana=10;
  assert.equal(choose(),35);
  c.magic.mana=9;
  assert.equal(choose(),undefined);
  sheet();
  items.at(-1).stackSize=0;
  assert.equal(choose(),35);
  c.magic.focus=false;
  assert.equal(choose(),undefined);
  sheet();
  c.magic.tapers=0;
  assert.equal(choose(),undefined);
});

test("weapon tiers come from the registry with one entry per family even during a wand swap",()=>{
  const {c,m,row,items,sheet,registry}=ready();
  c.life={conversion:{training:2,current:62}};
  row.current=120;
  sheet();
  registry.push({family:154,spellId:1612,remainingS:60},{family:154,spellId:1613,remainingS:1500},
    {family:156,spellId:1602,remainingS:Infinity,permanent:true},
    {family:152,spellId:1589,remainingS:0},{family:152,spellId:975312,remainingS:30});
  const show=()=>weaponReadiness(c,items);
  assert.deepEqual(show().auraTiers,[3,3,-1,0]);
  assert.equal(show().active,3);
  m.magicSwap=[items[0]];
  assert.deepEqual(show().auraTiers,[3,0,-1,0]);
  assert.equal(show().itemSkill,120);
  assert.equal(show().manaConversion,62);
});

test("a lower spell can preserve two travel casts until the link is confirmed",()=>{
  const {c,m,row,items,sheet,host}=ready();
  host.TryGetKnownSpells=()=>[35,1612,1613,1635,2644];
  row.current=row.base=135;
  const copper={wcid:686,stackSize:2};
  items.push(copper);
  const tapers=items.find(i=>i.wcid===20631);
  const pick=()=>{sheet();return missingAura(c,items,[])?.id;};
  tapers.stackSize=9;
  assert.equal(pick(),1612);
  copper.stackSize++;
  assert.equal(pick(),1613);
  tapers.stackSize--;
  assert.equal(pick(),1612);
  tapers.stackSize--;
  assert.equal(pick(),35);
  m.magicLink={at:c.now};
  assert.equal(pick(),1613);
  copper.stackSize=1;
  assert.equal(pick(),1612);
});

function traditional() {
  const f=ready(),{c,room,host,sheet,items}=f;
  const read=name=>JSON.parse(readFileSync(new URL("../data/"+name+".json",import.meta.url)));
  c.research.itemMagic=itemMagicGuide(claims,ladders,{spells:read("spells-catalog").spells,
    components:read("spell-components").components,attrs:read("spell-table-attrs").attrs});
  items.splice(items.findIndex(p=>p.wcid===15269));
  host.TryGetKnownSpells=()=>[35,1612];
  room.freeItemSlots=room.main.free=7;
  sheet();
  const formula=c.research.itemMagic.auras[0].spells[0].formula;
  f.vendor.items=formula.map(({wcid,type,name})=>({wcid,name,itemType:type,value:wcid===774 || wcid===691 ? 10:5,
    itemGuid:wcid+100,stackSize:1}));
  f.vendor.sellMultiplier=1.55;
  return f;
}

test("make room for a first formula after two real packs filled, preserving the focus slot",()=>{
  const {items,room,m,order,vendor}=traditional();
  m.magicPack=true;
  const bag={wcid:136,name:"Pack",itemType:512,stackSize:1};
  vendor.items.push({...bag,itemGuid:45,value:65});
  for(const guid of [222,223]) items.push({...bag,guid});
  room.packs=[222,223].map(guid=>({guid,cap:24,free:1}));
  room.main.free=2;
  room.freeItemSlots=4;
  room.containers.free=2;
  assert.equal(order()?.wcid,136);
  for(const [obj,key,value] of [[m,"auraAt",100],[room.containers,"free",1],[room,"freeItemSlots",7],
      [room.packs[0],"guid",225],[room.packs[0],"free",4]]) {
    const old=obj[key];obj[key]=value;
    assert.notEqual(order()?.wcid,136,key);
    obj[key]=old;
  }
  items.push({...bag,guid:224});
  room.packs.push({guid:224,cap:24,free:0});
  assert.notEqual(order()?.wcid,136);
});

test("fund a known first focus through a personally quoted counter on the Town Network",()=>{
  const {c,items,host,pose,m,room,money,sheet}=traditional();
  Object.assign(m,{meleeBuild:true,level:26,elapsed:c.now,dungeons:{townUntil:{}}});
  c.health={deficit:0,pressure:0};
  c.life={conversion:{training:2}};
  c.research.trade={};
  items.push({wcid:691,stackSize:4},{wcid:20631,stackSize:4});
  sheet();
  money.stackSize=28319;
  const gate={...pose,x:35,wcid:29111},landing={...pose,objCellId:0x24440001};
  const town={name:"Market",gate:{...pose,wcid:42824},landing,grounds:[]};
  c.research.dungeons={network:{lb:7,gates:[gate],towns:[town]}};
  const seller={...landing,x:125,objCellId:0x24440125,wcid:20215,name:"Apprentice Scrivener of Item and War Magic",
    kind:"vendor",via:"placed"};
  const key="shop:20215:"+seller.objCellId;
  c.research.magicVendors=[seller];
  const line={wcid:15269,price:25000};
  const q={at:c.now-300000,lines:[line]};
  m.markets={[key]:{blocked:0,quote:{at:q.at}}};
  host.TryGetPackRoomCached=()=>room;
  host.RecallToLifestone=()=>true;
  const pack={kitUses:11,burdenPercent:98};
  const trip=(live=[],admits=()=>true)=>focusTrip(c,pose,items,live,admits,pack);
  assert.equal(trip(),undefined);
  m.magicStock={[key]:q};
  assert.equal(trip().plan.focusSeller,key);
  assert.equal(trip().plan.price,25000);
  assert.equal(trip([{...pose,kind:"creature"}]),undefined);
  assert.equal(trip([],p=>p.wcid!==42824),undefined);
  for (const [obj,k,v] of [[line,"price",30000],[money,"stackSize",25005],[m.markets[key],"blocked",1],
      [c.magic,"lead",0],[c.magic,"focus",true],[c.magic,"tapers",0],[c.life.conversion,"training",1],
      [room.containers,"free",0],[m.dungeons.townUntil,42824,c.now+1],[q,"at",c.now-21600001],
      [pack,"burdenPercent",105],[seller,"x",260]]) {
    const old=obj[k];obj[k]=v;
    assert.equal(trip(),undefined,k);
    obj[k]=old;
  }
  m.returnPoint={...pose,objCellId:0x39340001,at:c.now-3600000};
  gate.objCellId=m.returnPoint.objCellId;
  assert.deepEqual(trip().home,m.returnPoint);
  m.recallAfter=c.now+90;
  assert.equal(trip(),undefined);
});

test("a focus without spells can use a proven tier-one apprentice in a different town",()=>{
  const {c,items,host,pose,m,room,money,sheet}=traditional();
  Object.assign(m,{meleeBuild:true,level:26,elapsed:c.now,dungeons:{townUntil:{}}});
  c.health={deficit:0,pressure:0};
  c.life={conversion:{training:2}};
  c.research.trade={};
  items.push({wcid:15269},{wcid:691,stackSize:4},{wcid:20631,stackSize:4});
  host.TryGetKnownSpells=()=>[];
  host.TryGetPackRoomCached=()=>room;
  room.containers.free=0;
  sheet();
  const landing={...pose,objCellId:0x24440001};
  const town={name:"Yaraq",gate:{...pose,wcid:42824},landing,grounds:[]};
  c.research.dungeons={network:{lb:7,gates:[{...pose,wcid:29111}],towns:[town]}};
  const name="Apprentice Scrivener of Item and War Magic";
  const seller={...landing,x:125,objCellId:0x24440125,wcid:20215,name,kind:"vendor",via:"placed"};
  const local={...seller,objCellId:0x12340120};
  const key="shop:20215:"+seller.objCellId,here="shop:20215:"+local.objCellId;
  c.research.magicVendors=[seller,local];
  m.markets={[here]:{blocked:3,failedAt:c.now}};
  const pack={kitUses:142,burdenPercent:65};
  const trip=()=>focusTrip(c,pose,items,[],()=>true,pack);
  const seen={basis:"observation",name,kind:"vendor",predicate:"openedShop",wcid:20215,
    value:seller.objCellId,samples:1};
  assert.equal(trip(),undefined);
  c.research.evidence=[seen,{...seen,value:local.objCellId}];
  assert.equal(trip().plan.focusSeller,key);
  assert.equal(trip().plan.scroll,1588);
  assert.equal(trip().plan.price,50);
  const stamina=c.stats.vitals[3], before=stamina.current;
  const forecast=(live=[],admits=()=>true)=>scrollRest(c,pose,items,live,admits,pack);
  assert.equal(forecast(),undefined);
  stamina.current=65;
  assert.equal(trip(),undefined);
  assert.equal(forecast(),undefined,"a starter allowance is not measured stamina");
  m.lastBreak={at:c.now-910000,rate:25};
  assert.equal(forecast(),undefined,"stale measurement");
  m.staminaStudy={standing:{n:1,rate:4}};
  assert.equal(forecast(),undefined,"too little recovery for the reserve");
  m.staminaStudy.standing.rate=11;
  assert.deepEqual(forecast(),{lb:7,name:town.name,reserve:85,scroll:1588,
    metres:Math.hypot(seller.x-landing.x,seller.y-landing.y)});
  assert.equal(stamina.current,65);
  assert.equal(forecast([{...pose,kind:"creature"}]),undefined);
  assert.equal(forecast([],()=>false),undefined);
  for(const [obj,k,v] of [[c.life.conversion,"training",1],[c.magic,"tapers",0],
    [c.magic.auras[0],"spell",35],[m,"auraAt",c.now],[m,"pending",{}],[money,"stackSize",100],
    [seen,"samples",0],[stamina,"current",1],[c.stats.vitals[1],"current",70]]) {
    const old=obj[k];obj[k]=v;
    assert.equal(forecast(),undefined,k);
    if(old===undefined) delete obj[k];
    else obj[k]=old;
  }
  stamina.current=before;
  const pumpkin={...pose,wcid:32205,x:pose.x+85,level:42,kind:"creature",via:"generator"};
  const rule={month:new Date().getUTCMonth()+1,refs:["acc"]};
  c.research.creatureLevels={32205:42};
  c.research.regional=[pumpkin];
  c.research.seasonal={32205:rule};
  assert.equal(trip(),undefined);
  rule.month=rule.month%12+1;
  assert.equal(trip().plan.scroll,1588);
  c.research.grounds=[pumpkin];
  assert.equal(trip(),undefined);
  c.research.grounds=[];
  pumpkin.via="placed";
  assert.equal(trip(),undefined);
  c.research.regional=[];
  for(const [obj,k,v] of [[seen,"value",0],[seen,"samples",0],[seen,"name","Wrong"],
    [seen,"predicate","blockedApproach"],[m.markets[here],"blocked",0],[money,"stackSize",149],
    [c.magic,"tapers",0],[room.main,"free",1],[c.life.conversion,"training",1]]) {
    const old=obj[k];obj[k]=v;
    assert.equal(trip(),undefined,k);
    obj[k]=old;
  }
  m.magicStock={[key]:{at:c.now,lines:[{wcid:15269,price:25000}]}};
  assert.equal(trip(),undefined);
  m.magicStock[key].lines.push({wcid:1880,price:56});
  assert.equal(trip().plan.scroll,1880);
  seller.wcid=seen.wcid=20216;
  assert.equal(trip(),undefined);
});

test("an established melee caster can reach the appropriate scrivener for upgrades and travel",()=>{
  const {c,items,host,pose,m,room,money,sheet,row}=traditional();
  Object.assign(m,{meleeBuild:true,level:26,elapsed:c.now,auraAt:c.now-1,dungeons:{townUntil:{}}});
  c.health={deficit:0,pressure:0};
  c.life={conversion:{training:2}};
  c.research.trade={};
  items.push({wcid:15269},{wcid:20631,stackSize:6});
  host.TryGetKnownSpells=()=>[35,1599,1587,49];
  host.TryGetPackRoomCached=()=>room;
  host.TryGetBurden=()=>90;
  money.stackSize=15000;
  const landing={...pose,objCellId:0x24440001};
  const town={name:"Holtburg",gate:{...pose,wcid:42824},landing,grounds:[]};
  c.research.dungeons={network:{lb:7,gates:[{...pose,wcid:29111}],towns:[town]}};
  const seller={...landing,x:125,objCellId:0x24440125,wcid:20216,
    name:"Apprentice Scrivener of Item and War Magic",kind:"vendor",via:"placed"};
  const journeyman={...seller,x:155,objCellId:0x24440126,wcid:20213,name:"Journeyman Scrivener of Item Magic"};
  c.research.magicVendors=[seller,journeyman];
  c.research.evidence=c.research.magicVendors.map(p=>({basis:"observation",name:p.name,kind:"vendor",
    predicate:"openedShop",wcid:p.wcid,value:p.objCellId,samples:1}));
  const trip=()=>focusTrip(c,pose,items,[],()=>true,{kitUses:142,burdenPercent:90});
  sheet();
  assert.equal(trip().plan.scroll,2782);
  assert.equal(trip().plan.price,250);
  assert.ok(magicNeeds(c,items,room).wanted.some(r=>r.wcid===689 && r.amount===4));
  row.current=row.base=135;
  sheet();
  const key="shop:20213:"+journeyman.objCellId;
  assert.equal(trip().plan.focusSeller,key);
  assert.equal(trip().plan.scroll,2903);
  assert.equal(trip().plan.price,1000);
  journeyman.x+=300;
  assert.equal(trip().plan.scroll,2782,"the preferred scroll is too far from the town gate");
  journeyman.x-=300;
  assert.ok(magicNeeds(c,items,room).wanted.some(r=>r.wcid===686 && r.amount===4));
  row.current=row.base=185;
  host.TryGetKnownSpells=()=>[35,1599,1587,49,1635,2644,48];
  Object.assign(c.research.itemMagic.travel,{primaryTie:47,primaryRecall:48});
  sheet();
  assert.equal(trip().plan.scroll,1565);
  assert.equal(trip().plan.price,5000);
  m.magicStock={[key]:{at:c.now,lines:[]}};
  assert.notEqual(trip()?.plan.focusSeller,key);
  m.magicStock[key].lines.push({wcid:1565,price:4720});
  assert.equal(trip().plan.price,4720);
  c.research.evidence[1].value++;
  assert.notEqual(trip()?.plan.focusSeller,key);
});

test("a trained traveller studies the next tier on a paid visit and keeps Rynth's cast limit",()=>{
  const {c,items,m,host,room,money,row,sheet}=traditional();
  row.current=row.base=124;
  c.stats.vitals[5].max=85;
  c.life={conversion:{training:2,current:50}};
  host.TryGetBurden=()=>86;
  m.auraAt=c.now-1;
  items.push({wcid:15269},{wcid:20631,stackSize:4});
  money.stackSize=19000;
  const book=[35,1599,1587,49];
  host.TryGetKnownSpells=()=>book;
  const list=()=>{sheet();return magicNeeds(c,items,room).wanted;};
  const offer=wcid=>list().find(r=>r.wcid===wcid);
  assert.equal(list()[0].wcid,2903);
  assert.equal(offer(20618).spell,2644);
  assert.equal(offer(2783).spell,1613);
  assert.equal(offer(20620),undefined);
  assert.equal(offer(686).amount,6);
  assert.equal(offer(20631).amount,14);
  assert.equal(offer(689).amount,4);
  const read=()=>magicInventory(c,[...items,{guid:123,wcid:2903,name:"Scroll of Lifestone Recall",
    itemType:8192,stackSize:1}],room);
  assert.equal(read().spell,1635);
  for(const [obj,key,value] of [[m,"auraAt",undefined],[c.life.conversion,"current",39],
      [row,"current",99],[c.stats.vitals[5],"max",49],[c,"kitUses",5],
      [money,"stackSize",4000],[room.main,"free",2],[c.life.conversion,"training",1]]) {
    const old=obj[key];obj[key]=value;
    assert.equal(offer(2903),undefined,key);
    obj[key]=old;
  }
  book.push(1613,1635,2644);
  assert.equal(offer(2903),undefined);
  assert.equal(c.magic.auras[0].spell.id,35);
  assert.equal(travelReady(c,"recall"),undefined);
  row.current=row.base=135;
  assert.equal(sheet().auras[0].spell.id,1613);
  row.current=row.base=165;
  Object.assign(c.research.itemMagic.travel,{primaryTie:47,primaryRecall:48});
  assert.equal(offer(1565).spell,47);
  assert.equal(offer(2784).spell,1614);
  assert.equal(offer(688).amount,4);
  assert.equal(c.magic.tier,3);
});

test("recall directly to a verified nearby scrivener and recheck the arrival",()=>{
  const {c,m,items,host,pose,room,money,row,sheet}=traditional();
  const home={...pose,objCellId:0xa9b40019,at:c.now-300000};
  const p={...home,x:home.x+159,wcid:20213,name:"Journeyman Scrivener of Item Magic",kind:"vendor",via:"placed"};
  const away={...home,objCellId:0xa6b40019,x:home.x+46};
  Object.assign(m,{meleeBuild:true,level:28,elapsed:c.now,auraAt:c.now-20,returnPoint:home,markets:{}});
  m.metrics.lastXpMs=c.now-120000;
  c.health={pressure:.36,deficit:3};
  c.research.trade={};
  c.research.magicVendors=[p];
  const report={basis:"observation",name:p.name,kind:"vendor",predicate:"openedShop",
    wcid:p.wcid,value:p.objCellId,samples:1};
  c.research.evidence=[report];
  c.life={conversion:{training:2,current:50}};
  items.push({wcid:15269},{wcid:20631,stackSize:8},{wcid:689,stackSize:4});
  host.TryGetPackRoomCached=()=>room;
  host.TryGetBurden=()=>89;
  host.RecallToLifestone=()=>true;
  money.stackSize=65000;
  row.current=row.base=119;
  c.stats.vitals[5].max=85;
  sheet();
  const ask=(at=away,live=[])=>buyerReturn(c,at,items,live);
  const key=ask();
  assert.match(key,/^shop:20213:/);
  assert.equal(m.focusVisit,undefined);
  assert.equal(ask(home),undefined);
  assert.equal(ask(away,[{...away,kind:"creature"}]),undefined);
  for(const [obj,k,v] of [[report,"samples",0],[m.metrics,"lastXpMs",c.now-30000],[m,"assignment",{}],
      [m,"recallAfter",c.now+1],[m,"prospects",{open:{}}],[c.health,"pressure",.7],
      [m,"magicShopAfter",c.now+1000],[home,"at",c.now-7200000],[m,"pending",{}]]) {
    const old=obj[k];obj[k]=v;
    assert.equal(ask(),undefined,k);
    obj[k]=old;
  }
  m.metrics.lastXpMs=c.now-10000;
  c.research.creatureLevels={8:8,30:30};
  m.prospects={recent:[100000,60000,10000].map(ms=>({at:c.now-ms,gain:1040,wcid:8}))};
  assert.equal(ask(),key);
  m.prospects.recent[1].wcid=30;
  assert.equal(ask(),undefined);
  m.prospects.recent[1].wcid=99;
  assert.equal(ask(),undefined);
  m.metrics.lastXpMs=c.now-120000;
  c.magic.tie=c.magic.recall=true;
  c.magic.current=120;
  c.stats.vitals[3].current=Math.floor(c.stats.vitals[3].max*.48);
  assert.equal(prepareSupply(c,away,items,[]),true);
  assert.equal(m.fatigue.supplier,key);
  assert.equal(m.fatigue.target,Math.ceil(.7*c.stats.vitals[3].max));
  delete m.fatigue;
  c.stats.vitals[3].current=c.stats.vitals[3].max;
  assert.equal(focusArrival(c,items,key,away),undefined);
  assert.equal(focusArrival(c,items,key,home),true);
  assert.equal(m.focusVisit.scroll,2903);
  assert.equal(ask(),undefined);
});

test("a proven caster out of tapers can return to a confirmed component seller",()=>{
  const {c,items,host,pose,m,room,money,sheet}=traditional();
  Object.assign(m,{meleeBuild:true,level:26,elapsed:c.now,auraAt:c.now-1,dungeons:{townUntil:{}}});
  c.health={deficit:0,pressure:0};
  c.life={conversion:{training:2}};
  c.research.trade={};
  items.push({wcid:15269},{wcid:689,stackSize:5});
  host.TryGetKnownSpells=()=>[35,1612];
  host.TryGetPackRoomCached=()=>room;
  host.TryGetBurden=()=>90;
  money.stackSize=15000;
  const landing={...pose,objCellId:0x24440001};
  const town={name:"Holtburg",gate:{...pose,wcid:42824},landing,grounds:[]};
  c.research.dungeons={network:{lb:7,gates:[{...pose,wcid:29111}],towns:[town]}};
  const p={...landing,x:125,objCellId:0x24440125,wcid:2304,name:"Archmage",kind:"vendor",via:"placed"};
  c.research.magicVendors=[p];
  const key="shop:2304:"+p.objCellId;
  const trip=()=>focusTrip(c,pose,items,[],()=>true,{kitUses:142,burdenPercent:90});
  sheet();
  assert.equal(trip(),undefined);
  m.markets={[key]:{blocked:0,quote:{at:c.now}}};
  m.magicStock={[key]:{at:c.now,lines:[{wcid:20631,price:30}]}};
  assert.equal(trip().plan.component,20631);
  assert.equal(localPreparation(c,landing,items,[]).need,"ingredients");
  m.markets[key].blocked=1;
  assert.equal(trip(),undefined);
  m.markets[key].blocked=0;
  m.magicStock[key].at=c.now-21600000;
  assert.equal(trip(),undefined);
  m.magicStock[key].at=c.now;
  items.push({wcid:20631,stackSize:3});
  sheet();
  assert.equal(trip(),undefined,"topping off tapers alone cannot justify travel");
});

test("a nearby ingredient stop can precede a departure after reading the first scroll",()=>{
  const {c,items,host,pose,m,room,money}=traditional();
  const seller={...pose,x:pose.x+77,wcid:2307,name:"Archmage Inyamkaya bint Ruz",kind:"vendor",via:"placed"};
  const stop=(live=[])=>localPreparation(c,pose,items,live);
  c.research.magicVendors=[seller];
  host.TryGetPackRoomCached=()=>room;
  const key=stop()?.key;
  assert.equal(stop()?.need,"ingredients");
  assert.equal(stop([{...pose,kind:"creature"}]),undefined);
  for(const [obj,k,v] of [[m,"auraAt",0],[seller,"via","reported"],[seller,"x",pose.x+181],
      [m.cooldown,key,c.now+10],[c,"kitUses",5],[money,"stackSize",124],[room.main,"free",6]]) {
    const old=obj[k];obj[k]=v;
    assert.equal(stop(),undefined,k);
    obj[k]=old;
  }
  m.magicStock={[key]:{formula:true,at:m.elapsed,lines:[]}};
  assert.equal(stop(),undefined);
});

test("combine single free pack slots only when a first known recipe can fit",()=>{
  const {c,items,room,m,order,money}=traditional();
  const spare={guid:134,wcid:628,itemType:128,stackSize:1};
  items.push(spare,{guid:222,wcid:136,name:"Pack",itemType:512},
    {wcid:691,stackSize:4,name:"Lead Scarab",itemType:4096});
  c.kitUses=90;
  room.packs=[{guid:222,free:1,cap:24},{guid:223,free:1,cap:24}];
  room.main.free=5;
  room.freeItemSlots=7;
  const move=()=>magicInventory(c,items,room);
  assert.equal(order(),undefined);
  assert.equal(move()?.item,134);
  assert.equal(move()?.pack,222);
  for (const [obj,k,v] of [[room,"freeItemSlots",5],[m,"auraAt",1],[money,"stackSize",84],
      [room.packs[0],"guid",224],[spare,"equipMask",1],[c,"kitUses",5],[m.cooldown,"cram",c.now+1]]) {
    const before=obj[k];obj[k]=v;
    assert.equal(move(),undefined,k);
    obj[k]=before;
  }
  spare.containerId=222;
  room.main.free++;
  room.packs[0].free--;
  assert.equal(order()?.wcid,774);
  assert.equal(move(),undefined);
});

test("a known aura without a focus uses exact traditional ingredients at a live archmage",async()=>{
  const {c,items,order,room,vendor,m,sheet,pose,main,casts,buffs,registry,events}=traditional();
  const choose=()=>missingAura(c,items,[])?.id;
  assert.equal(choose(),undefined);
  room.main.free=6;
  assert.equal(order(),undefined);
  room.main.free=7;
  for (const id of [691,774,792,759,750]) {
    const next=order();
    assert.equal(next.wcid,id);
    assert.equal(next.amount,4);
    const p=vendor.items.find(i=>i.wcid===id);
    items.push({...p,guid:p.itemGuid,stackSize:next.amount});
    room.main.free--;room.freeItemSlots--;
    sheet();
    assert.equal(choose(),id===750?35:undefined);
  }
  assert.equal(order(),undefined);
  items.at(-1).name="Willow Talisman";
  assert.equal(choose(),undefined);
  items.at(-1).name="Rowan Talisman";
  items.push({wcid:15269});sheet();
  assert.equal(choose(),undefined);
  items.pop();sheet();
  assert.ok(buffs.tick(pose,[],items));
  main.equipMask=0;items[0].equipMask=0x1000000;
  buffs.tick(pose,[],items);
  await Promise.resolve();
  assert.deepEqual(casts,[[35]]);
  items.at(-1).stackSize=0;
  registry.push({family:154,spellId:35,remainingS:1777,casterGuid:101});
  buffs.observe(pose,[],items);
  assert.equal(events.at(-1)[1].observed,35);
  assert.equal(m.auraAt,c.now);
});

test("a lower aura already active before the wand swap cannot confirm an upgrade",async()=>{
  const {items,pose,main,registry,buffs,events,m}=ready();
  registry.push({family:154,spellId:35,remainingS:1000,casterGuid:101});
  buffs.tick(pose,[],items);
  main.equipMask=0;items[0].equipMask=0x1000000;
  buffs.tick(pose,[],items);
  await Promise.resolve();
  buffs.observe(pose,[],items);
  assert.equal(m.auraAt,undefined);
  assert.equal(events.at(-1)[0],"aura-plan");
});

test("named spells above tier VI use Rynth ranks, DAT mana, the right scarab and four tapers",()=>{
  const {c,host,row,sheet,items}=ready();
  const dat={
    spells:JSON.parse(readFileSync(new URL("../data/spells-catalog.json",import.meta.url))).spells,
    components:JSON.parse(readFileSync(new URL("../data/spell-components.json",import.meta.url))).components
  };
  c.research.itemMagic=itemMagicGuide(claims,ladders,dat);
  for (const a of c.research.itemMagic.auras)
    assert.deepEqual(a.spells.map(p=>p.mana),[10,20,30,40,50,60,70,80]);
  const stack=items.find(p=>p.wcid===20631);
  const platinum={wcid:8897,stackSize:2};
  items.push(platinum);
  host.TryGetKnownSpells=()=>[2096,5183];
  row.current=row.base=435;
  const pick=()=>{sheet();return missingAura(c,items,[])?.id;};
  stack.stackSize=3;
  assert.equal(pick(),undefined);
  stack.stackSize=4;
  assert.equal(pick(),2096);
  items.push({wcid:37155,stackSize:1});
  assert.equal(pick(),5183);
  c.stats.vitals[5].current=75;
  assert.equal(pick(),2096);
  row.current=334;
  assert.equal(pick(),undefined);
});

test("four learned weapon spells can earn a recovery reserve after a confirmed cast",()=>{
  const {c,m}=ready();
  c.life={conversion:{training:2}};
  c.health={pressure:.1,deficit:0};
  c.kitUses=40;
  c.magic.recall=false;
  c.magic.auras=[35,1599,1587,49].map(id=>({spell:{id,tier:1,mana:10},highest:1}));
  const mana=c.stats.vitals[5]={current:6,max:20,ranks:10,nextCost:100};
  const buying=()=>magicRank(c)?.key==="vitals:5";
  assert.equal(buying(),false);
  m.auraAt=c.now;
  assert.equal(buying(),true);
  mana.max=40;
  assert.equal(buying(),false);
  for (const a of c.magic.auras) a.spell.mana=20;
  assert.equal(buying(),true);
  mana.max=50;
  assert.equal(buying(),false);
  mana.max=40;
  for (const [row,key,value] of [[c.health,"pressure",.4],[c.health,"deficit",3],[c.health,"vitae",{}],
      [c.magic,"focus",false],[c.magic,"tapers",0],[c.life.conversion,"training",1],
      [c,"kitUses",5],[c.stats,"unspentXp",75],[m.cooldown,"vitals:5",c.now+1]]) {
    const prior=row[key];
    row[key]=value;
    assert.equal(buying(),false,key);
    row[key]=prior;
  }
  c.magic.recall=true;
  mana.max=50;
  assert.equal(buying(),true);
});

test("a learned but unusable third tier still prices Focus, Self and full recall mana",()=>{
  const {c,m,row,sheet,host}=ready();
  host.TryGetKnownSpells=()=>[35,1613];
  Object.assign(row,{base:101,current:105,ranks:96,nextCost:69956});
  sheet();
  assert.equal(c.magic.tier,2);
  assert.equal(c.magic.auras[0].highest,3);
  c.life={conversion:{training:2}};
  c.health={pressure:.1,deficit:1,load:{percent:88}};
  c.stats.attributes={6:{base:10,ranks:0,nextCost:110}};
  const mana=c.stats.vitals[5]={current:40,max:40,ranks:30,nextCost:250};
  c.stats.unspentXp=70000;
  m.auraAt=c.now-1;
  assert.equal(magicRank(c).key,"vitals:5");
  mana.max=50;
  assert.equal(magicRank(c).key,"attributes:6");
  m.practiceAfter=c.now+5000;
  assert.equal(magicRank(c),undefined);
  c.now+=5000;
  c.stats.unspentXp=100;
  m.metrics.lastXpMs=c.now;
  m.lastXp=330;m.practiceXp=0;
  assert.deepEqual(magicRank(c),{saving:true,cost:110});
  m.lastXp--;
  assert.equal(magicRank(c),undefined);
});

test("a live aura receipt can fund practice to the next tier without a higher scroll in the book",()=>{
  const {c,m,host,row,sheet}=ready();
  host.TryGetKnownSpells=()=>[35];
  row.current=row.base=35;
  c.stats.level=7;
  sheet();
  assert.equal(magicRank(c),undefined);
  m.auraAt=c.now;
  assert.equal(magicRank(c).id,32);
  m.practiceAfter=c.now+1000;
  assert.equal(magicRank(c),undefined);
  c.now+=1100;
  row.current=row.base=85;
  sheet();
  assert.equal(magicRank(c),undefined);
  c.stats.level=12;
  assert.equal(magicRank(c).id,32);
  c.kitUses=0;
  assert.equal(magicRank(c),undefined);
});

test("a recovered melee caster with light vitae still compares cheaper attributes before recall",()=>{
  const {c,m,row,sheet}=ready();
  Object.assign(row,{current:114,base:115,nextCost:69906});
  c.kitUses=30;
  c.stats.vitals[5].max=85;
  c.stats.unspentXp=13000;
  c.stats.attributes={5:{base:69,ranks:59,nextCost:3300},6:{base:70,ranks:60,nextCost:3500}};
  c.health={pressure:.5,deficit:4,vitae:{multiplier:Math.fround(.95)},load:{percent:85}};
  c.life={conversion:{training:2,current:48}};
  m.auraAt=c.now-10;
  sheet();
  assert.equal(magicRank(c).key,"attributes:5");
  for(const [obj,k,v] of [[m,"practiceAfter",c.now+1000],[c.health,"pressure",.7],
      [c.health,"deficit",6],[c.health.vitae,"multiplier",.94],[c.health.load,"percent",96],
      [c.stats.vitals[1],"current",80],[c.stats.vitals[3],"current",35],[c,"kitUses",19]]) {
    const old=obj[k];obj[k]=v;
    assert.equal(magicRank(c),undefined,k);
    obj[k]=old;
  }
});

test("practice compares four Focus or Self points with a skill rank and waits for the real increase",()=>{
  const {c,m,host,row,sheet,items}=ready();
  const raises=[];
  host.TryGetKnownSpells=()=>[35];
  host.RaiseAttribute=(id,cost)=>!!raises.push([id,cost]);
  Object.assign(row,{current:99,base:94,ranks:89,nextCost:41805});
  sheet();
  c.stats.unspentXp=500;
  const focus={base:10,ranks:0,nextCost:110},self={...focus};
  c.stats.attributes={5:focus,6:self};
  c.health={pressure:.2,deficit:0,load:{percent:98}};
  c.life={conversion:{training:2}};
  assert.equal(magicRank(c),undefined);
  m.auraAt=c.now-1;
  m.lastXp=m.practiceXp=9000000;
  const request={kind:"raise",...magicRank(c)},tx=transactions(c);
  assert.deepEqual(request,{kind:"raise",key:"attributes:6",group:"attributes",id:6,
    before:0,cost:110,practice:true});
  assert.equal(tx.issue(request),true);
  assert.deepEqual(raises,[[6,110]]);
  tx.reconcile({},items);
  assert.ok(m.pending);
  assert.ok(!m.practiceAfter);
  Object.assign(self,{base:11,ranks:1,nextCost:130});
  tx.reconcile({},items);
  assert.ok(!m.pending);
  assert.equal(m.practiceAfter,c.now+9000);
  assert.equal(magicRank(c),undefined);
  c.now=m.practiceAfter;
  assert.equal(magicRank(c).id,5);
  m.cooldown["attributes:5"]=c.now+5000;
  assert.equal(magicRank(c).id,6);
  c.stats.unspentXp=100000;
  row.nextCost=520;
  assert.equal(magicRank(c).id,32);
  row.nextCost=521;
  assert.equal(magicRank(c).id,6);
  for(const [state,key,value] of [[c.health,"pressure",.4],[c.health,"deficit",3],[c.health,"vitae",{}],
      [c.health.load,"percent",101],[c.life.conversion,"training",1],[self,"nextCost",0],
      [self,"ranks",undefined],[c,"kitUses",5]]) {
    const original=state[key];
    state[key]=value;
    assert.equal(magicRank(c).id,32,key);
    state[key]=original;
  }
});

test("small XP awards can fund a single practice rank without outranking health or holding a dry budget",()=>{
  const {c,m,host,row,sheet}=ready();
  host.TryGetKnownSpells=()=>[35];
  row.current=row.base=38;
  row.nextCost=960;
  c.stats.level=12;
  sheet();
  m.auraAt=c.now-1;
  m.metrics.lastXpMs=c.now;
  c.health={pressure:.1,deficit:1};
  m.lastXp=180000;
  m.practiceXp=m.lastXp-8*row.nextCost+1;
  c.stats.unspentXp=810;
  assert.equal(magicRank(c),undefined);
  m.lastXp++;
  assert.deepEqual(magicRank(c),{saving:true,cost:960});
  c.health.deficit=3;
  assert.equal(magicRank(c),undefined);
  c.health.deficit=0;
  c.now+=45000;
  assert.equal(magicRank(c),undefined);
  m.metrics.lastXpMs=c.now;
  c.stats.unspentXp=1000;
  assert.equal(magicRank(c).id,32);
  m.practiceXp=m.lastXp;
  assert.equal(magicRank(c),undefined);
});

test("the apprentice pair share a title but only one can fill each tier, and a recent live quote wins",()=>{
  const {c,m,room,items,sheet,money}=market();
  sheet();
  money.stackSize=8500;
  const needs=magicNeeds(c,items,room);
  const pair="Apprentice Scrivener of Item and War Magic";
  const choose=(wcid,name=pair,list=needs,range=432)=>magicMarket(m,list,
    {wcid,name,kind:"vendor",via:"placed"},"shop:"+wcid+":test",range);
  assert.ok(choose(20215));
  assert.ok(choose(30009));
  assert.equal(choose(20216),undefined);
  assert.equal(choose(30010),undefined);
  const journeyman="Journeyman Scrivener of Item Magic";
  assert.equal(choose(20213,journeyman),undefined);
  assert.equal(choose(20214,"Scrivener of Item Magic"),undefined);
  const tie={...needs,wanted:[{wcid:1565,spell:47,tier:4}]};
  assert.ok(choose(20213,journeyman,tie));
  assert.equal(choose(20214,"Scrivener of Item Magic",tie),undefined);
  assert.equal(choose(20213,journeyman,{...tie,coins:5049}),undefined);
  const focus={...needs,wanted:[{wcid:15269}],coins:25049};
  assert.equal(choose(20213,journeyman,focus),undefined);
  assert.ok(choose(20213,journeyman,focus,4));
  assert.ok(choose(20213,journeyman,{...focus,coins:25050}));
  m.magicStock={"shop:20215:test":{at:m.elapsed,lines:[]},
    "shop:20216:test":{at:m.elapsed,lines:[{wcid:1880,price:50}]}};
  assert.equal(choose(20215),undefined);
  assert.equal(choose(20216),168);
});

test("weakly supplied characters avoid distant magic errands and retry a surveyed shop only after its delay",()=>{
  const {c,items,m,room,sheet,key}=market();
  const vendor={kind:"vendor",name:"Apprentice Scrivener of Item and War Magic",via:"placed"};
  sheet();
  m.elapsed=1000000;
  m.markets={[key]:{blocked:2,failedAt:m.elapsed-299999}};
  const select=()=>magicMarket(m,magicNeeds(c,items,room),vendor,key,350);
  assert.equal(select(),undefined);
  m.elapsed++;
  assert.ok(select()>0);
  m.magicShopAfter=m.elapsed+1000;
  assert.equal(select(),undefined);
  m.elapsed+=1000;
  c.kitUses=0;
  assert.equal(select(),undefined);
  c.kitUses=10;
  m.markets[key].blocked=4;
  assert.equal(select(),undefined);
});

test("a previously exhausted ingredient seller gets one verified stair approach after a quiet hour",()=>{
  const m=freshMemory(12), key="shop:30038:853082430";
  m.elapsed=7200000;
  const site={blocked:4,failedAt:3600001};
  m.markets={[key]:site};
  const arch={wcid:30038,kind:"vendor",via:"placed",objCellId:853082430,name:"Archmage",z:55};
  const need={coins:450,reserve:50,wanted:[{wcid:774,type:4096,formula:true}]};
  const select=(p=arch,n=need)=>magicMarket(m,n,p,key,137);
  assert.equal(select(),undefined);
  m.elapsed++;
  assert.ok(select());
  assert.equal(select({...arch,via:"generator"}),undefined);
  assert.equal(select(arch,{...need,empty:true}),undefined);
  assert.equal(select(arch,{...need,wanted:[{wcid:136}]}),undefined);
  const g={...arch,key,kind:"shop",magicShop:true,distance:137};
  const levels=[52,53.51,55,55];
  const legs=levels.map((z,i)=>({lb:i<2?853082425:853082430,z,stair:true})).concat({lb:g.objCellId,z:g.z});
  assert.equal(tryShopStairs(m,g,legs.slice(1)),false);
  assert.equal(tryShopStairs(m,{...g,z:59},legs),false);
  assert.equal(tryShopStairs(m,g,legs.toReversed()),false);
  assert.ok(select());
  assert.equal(tryShopStairs(m,g,legs),true);
  assert.equal(tryShopStairs(m,g,legs),false);
  m.elapsed+=86400000;
  assert.equal(select(),undefined);
  site.blocked=0;
  assert.ok(select());
  const focusOnly={...need,coins:27000,wanted:[{wcid:15269}]};
  assert.equal(select(arch,focusOnly),undefined);
  assert.equal(select({...arch,wcid:2304},focusOnly),undefined);
  assert.ok(select({...arch,wcid:795},focusOnly));
});

test("an empty landing scan does not authorize a wand swap before the town loads",()=>{
  for (const visit of ["resupply","saleVisit"]) {
    const {c,m,buffs,items,orders,pose}=ready();
    m[visit]={arrivedAt:c.now};
    assert.equal(buffs.tick(pose,[],items),false);
    c.now+=1300;
    const live=[{...pose,kind:"creature"}];
    assert.equal(buffs.tick(pose,live,items),false);
    c.now+=2000;
    assert.equal(buffs.tick(pose,live,items),false);
    assert.equal(orders.length,0);
    assert.equal(buffs.tick(pose,[],items),true);
  }
});

test("a clear distant respawn allows a fresh weapon buff while the fatal area remains avoided",()=>{
  for (const mode of ["clear","close","missing","stale","route","injury","short","near","stamina","health","interior","busy"]) {
    const {c,m,buffs,items,orders,pose,host}=ready();
    m.danger={pose:{...pose,objCellId:mode==="close"?0x12350001:0x123a0001},until:c.now+109000};
    if (mode!=="missing") m.returnPoint={...pose,at:c.now-(mode==="stale"?12000:1000)};
    if (mode==="interior") m.danger.pose.objCellId=0x123a0101;
    if (mode==="injury") m.injury={at:c.now-500};
    if (mode==="short") host.nearbyRangeM=48;
    if (mode==="stamina") c.stats.vitals[3].current=69;
    if (mode==="health") c.stats.vitals[1].current=101;
    if (mode==="busy") m.pending={};
    c.kitUses=20;
    const live=mode==="near"?[{...pose,kind:"creature",x:pose.x+48}]:[];
    const here=mode==="route"?{...pose,x:pose.x+13}:pose;
    assert.equal(buffs.tick(here,live,items),mode==="clear",mode);
    assert.equal(orders.length,mode==="clear"?1:0,mode);
    assert.ok(m.danger.until>c.now);
  }
});

test("a distant respawn waits briefly with weapon drawn for the fatal swing to age out",()=>{
  for (const mode of ["clear","close","expired","mob","hurt","busy","healing","assigned","stock","short","first","old"]) {
    const {c,m,buffs,items,orders,pose,host}=ready();
    m.danger={pose:{...pose,objCellId:mode==="close"?0x12350001:0x123a0001},until:c.now+110000};
    m.returnPoint={...pose,at:c.now-1500};
    m.auraAt=c.now-70000;
    c.bot.combat.underAttack=()=>true;
    if (mode==="expired") m.returnPoint.at=c.now-7000;
    if (mode==="hurt") m.injury={at:c.now-100};
    if (mode==="busy") m.pending={};
    if (mode==="assigned") m.assignment={};
    if (mode==="healing") c.urgentHeal=true;
    if (mode==="stock") c.magic.mana=0;
    if (mode==="short") host.nearbyRangeM=48;
    if (mode==="first") delete m.auraAt;
    if (mode==="old") m.danger.until=c.now;
    const live=mode==="mob"?[{...pose,kind:"creature",x:pose.x+49}]:[];
    assert.equal(buffs.settle(pose,live,items),mode==="clear",mode);
    assert.equal(buffs.tick(pose,live,items),false,mode);
    assert.equal(orders.length,0);
    assert.equal(m.magicSwap,undefined);
    if (mode!=="clear") continue;
    c.now+=3200;
    c.bot.combat.underAttack=()=>false;
    assert.equal(buffs.settle(pose,live,items),false);
    assert.equal(buffs.tick(pose,live,items),true);
    assert.equal(orders.length,1);
  }
});

test("only a campaign-created buff loop defers automatic armor casts across wand swaps",async()=>{
  for (const existing of [false,true]) {
    const {c,m,buffs,main,items,pose,registry}=ready();
    const toggles=[];
    const loop={status:{},setSkillCap(){},setDesired(){},setWornArmorEnabled(v){toggles.push(v);}};
    if (existing) c.bot.buff=loop;
    c.bot.setBuffs=async ids=>{
      c.bot.buffSpec=ids;
      c.bot.buff=loop;
      return ids;
    };
    assert.equal(buffs.tick(pose,[],items),true);
    main.equipMask=0;items[0].equipMask=0x1000000;
    buffs.tick(pose,[],items);
    await Promise.resolve();
    registry.push({family:154,spellId:1612,remainingS:1790,casterGuid:101});
    buffs.observe(pose,[],items);
    assert.equal(m.auraAt,c.now);
    assert.deepEqual(toggles,existing?[]:[false]);
    buffs.dispose();
    assert.deepEqual(toggles,existing?[]:[false,true]);
  }
});

test("a clear pause between long scouting legs can prepare an aura, ending immediately on contact",()=>{
  const {c,m,host,buffs,items,pose,events}=ready();
  const run={start:c.now-25000,remaining:240};
  m.prospects={open:run};
  const near=[{...pose,x:pose.x+46,kind:"creature"}];
  const check=(live=[])=>buffs.tick(pose,live,items,true);
  assert.equal(buffs.tick(pose,[],items),false);
  assert.equal(check(near),false);
  for (const [obj,key,v] of [[run,"arrived",c.now],[run,"remaining",100],[run,"start",c.now],
    [m,"injury",{at:c.now-43000}],[c,"goal",{kind:"scout"}],[c,"kitUses",4],
    [host,"nearbyRangeM",48],[c.stats.vitals[3],"current",80],[c.stats.vitals[1],"current",101]]) {
    const orig=obj[key];obj[key]=v;
    assert.equal(check(),false,key);
    obj[key]=orig;
  }
  assert.equal(check(),true);
  assert.equal(events.at(-1)[1].leg,true);
  buffs.observe(pose,near,items);
  assert.equal(events.at(-1)[1].reason,"interrupted");
  assert.equal(m.prospects.open,run);
});

test("a verified unfinished kill contract permits a quiet refresh between goals",()=>{
  const {c,m,buffs,items,pose,events}=ready();
  m.assignment={subject:"Mukkir",count:15,progress:8,contact:33805,target:"Small Fledgling Mukkir"};
  m.auraAt=c.now-5000;
  const ask=()=>buffs.tick(pose,[],items);
  assert.equal(ask(),false);
  c.research.contracts=[{subject:"Mukkir",value:{...m.assignment,minimum:10,quarry:[33804]}}];
  for (const [obj,k,v] of [[m.assignment,"progress",15],[m.assignment,"contact",3],
      [m,"injury",{at:c.now-20000}],[c,"goal",{kind:"talk"}],[c,"kitUses",5]]) {
    const old=obj[k];obj[k]=v;
    assert.equal(ask(),false,k);
    obj[k]=old;
  }
  assert.equal(ask(),true);
  assert.equal(events.at(-1)[0],"aura-plan");
  assert.equal(m.assignment.progress,8);
});

test("after a confirmed aura a funded second one can finish before departure",async()=>{
  const {c,host,buffs,main,items,casts,pose,registry,orders,sheet}=ready();
  c.research.itemMagic=itemMagicGuide([...claims,{kind:"spell",name:"Aura of Swift Killer I",
    property:"mana_cost",value:"10",refs:["acc"]}],ladders);
  host.TryGetKnownSpells=()=>[35,49];
  sheet();
  assert.ok(buffs.tick(pose,[],items));
  main.equipMask=0;items[0].equipMask=0x1000000;
  buffs.tick(pose,[],items);
  await Promise.resolve();
  assert.deepEqual(casts,[[35]]);
  registry.push({family:154,spellId:35,remainingS:1799,casterGuid:101});
  buffs.observe(pose,[],items);
  assert.ok(buffs.restore(items));
  main.equipMask=0x100000;items[0].equipMask=0;
  c.now+=1200;
  assert.equal(buffs.tick(pose,[{...pose,kind:"creature"}],items),false);
  c.magic.mana=8;
  assert.equal(buffs.tick(pose,[],items),false);
  c.magic.mana=12;
  assert.equal(buffs.tick(pose,[],items),true);
  assert.equal(orders.length,2);
  c.now+=800;
  assert.equal(buffs.tick(pose,[],items),true);
  assert.equal(orders.at(-1).item,17);
  main.equipMask=0;items[0].equipMask=0x1000000;
  buffs.tick(pose,[],items);
  await Promise.resolve();
  assert.deepEqual(casts,[[35],[49]]);
});

test("a quiet interval after arrival can restore an aura before the next spawn",()=>{
  for(const mode of ["clear","injured","approach","new","threat","left","low"]) {
    const {c,m,items,pose,buffs}=ready();
    m.auraAt=c.now-400000;
    const walk={start:c.now-200000,arrived:c.now-45000,remaining:20};
    m.prospects={open:walk};
    c.stats.vitals[1].current=98;
    c.stats.vitals[3].current=mode==="low"?60:72;
    if(mode==="injured")m.injury={at:c.now-50000};
    if(mode==="approach")delete walk.arrived;
    if(mode==="new")walk.arrived=c.now-18000;
    if(mode==="left")walk.left=c.now-1200;
    const live=mode==="threat"?[{...pose,x:pose.x+55,kind:"creature"}]:[];
    assert.equal(buffs.tick(pose,live,items,true),mode==="clear",mode);
  }
});

test("a proven caster can replace a missing aura at 43% stamina only with a full clear scan",()=>{
  for (const mode of ["ready","on-site","contact","short","early","vitae","loaded","hp","sta","uses",
      "conversion","injury","first","approach","leaving","combat","abort"]) {
    const {c,m,items,pose,buffs,events,host}=ready();
    const leg=["on-site","approach","leaving"].includes(mode);
    c.stats.vitals[1].current=mode==="hp"?97:105;
    c.stats.vitals[3]={current:mode==="sta"?91:100,max:233};
    c.life={conversion:{current:mode==="conversion"?49:80}};
    c.kitUses=mode==="uses"?11:60;
    c.pack=()=>({burdenPercent:mode==="loaded"?101:89});
    if (mode!=="first") m.auraAt=c.now-2300000;
    if (mode==="injury") m.injury={at:c.now-59000};
    if (mode==="vitae") c.health={vitae:{multiplier:.95}};
    if (mode==="early") c.goal={kind:"scout"};
    if (mode==="combat") c.bot.combat.underAttack=()=>true;
    if (mode==="short") host.nearbyRangeM=48;
    if (leg) m.prospects={open:{start:c.now-72000,remaining:40,
      arrived:mode==="approach"?undefined:c.now-45000,left:mode==="leaving"?c.now-300:undefined}};
    const live=[{...pose,kind:"creature",x:pose.x+57}];
    assert.equal(buffs.tick(pose,mode==="contact"?live:[],items,leg),["ready","on-site","abort"].includes(mode),mode);
    if (mode==="abort") {
      buffs.observe(pose,live,items);
      assert.equal(events.at(-1)[1].reason,"interrupted");
      assert.ok(m.magicSwap);
    }
  }
});

test("a quiet approach can renew a personal spell without spending the return reserve",()=>{
  for (const mode of ["ready","unknown","permanent","other","long","stronger","duplicate","injury",
    "mana","tapers","link","near","closing","assigned","foreign"]) {
    const {m,c,buffs,pose,items,registry,events}=ready();
    m.auraAt=c.now-120000;
    m.prospects={open:{start:c.now-90000,remaining:mode==="closing"?151:260}};
    const e={family:154,spellId:1612,remainingS:380,casterGuid:101};
    if (mode==="permanent") e.permanent=true;
    if (mode==="unknown") delete e.casterGuid;
    if (mode==="other") e.casterGuid=102;
    if (mode==="long") e.remainingS=421;
    if (mode==="stronger") e.spellId=1613;
    if (mode==="duplicate") registry.push({...e,remainingS:720});
    if (mode==="injury") m.injury={at:c.now-23000};
    if (mode==="assigned") m.assignment={};
    if (mode==="foreign") c.bot.buff={status:{}};
    if (mode==="mana") c.magic.mana=52;
    if (mode==="tapers") c.magic.tapers=4;
    if (mode==="link") { m.magicLink={}; c.magic.recall=true; }
    registry.push(e);
    const live=[{...pose,kind:"creature",x:pose.x+(mode==="near"?47:53)}];
    assert.equal(buffs.tick(pose,live,items,true),mode==="ready",mode);
    if (mode==="ready") assert.equal(events.at(-1)[1].renew,380);
  }
});

test("renewal requires a fresh personal timer and stops the campaign's one forced cast",async()=>{
  for(const mode of ["renew","stale","other","same","contact","reserve"]) {
    const {c,m,items,main,buffs,pose,registry,events}=ready();
    const before=m.auraAt=c.now-300000;
    registry.push({family:154,spellId:1612,remainingS:300,casterGuid:101});
    let forced=0,cancelled=0;
    const loop={status:{},desired:[1612],setSkillCap(){},setDesired(){},
      setWornArmorEnabled(v){this.wornArmorEnabled=v;},forceRebuff(){forced++;},cancelForceRebuff(){cancelled++;}};
    c.bot.setBuffs=async ids=>{c.bot.buff=loop;c.bot.buffSpec=ids;return ids;};
    assert.equal(buffs.tick(pose,[],items),true);
    main.equipMask=0;items[0].equipMask=0x1000000;
    buffs.tick(pose,[],items);
    await Promise.resolve();
    loop.status={ready:true,desired:1,active:1,pending:0,itemBuffs:0,parked:[]};
    if (mode==="reserve") c.magic.mana=52;
    buffs.observe(pose,mode==="contact"?[{...pose,kind:"creature"}]:[],items);
    assert.equal(m.auraAt,before);
    const allowed=mode!=="contact" && mode!=="reserve";
    assert.equal(forced,+allowed,mode);
    if(mode!=="stale") registry[0].remainingS=mode==="same"?301:1799;
    if(mode==="other") registry[0].casterGuid=103;
    buffs.observe(pose,[],items);
    assert.equal(forced,+allowed);
    assert.equal(cancelled,+allowed);
    assert.equal(events.at(-1)[1].reason,mode==="renew"?"active":"retained",mode);
    assert.equal(m.auraAt,mode==="renew"?c.now:before);
  }
});

test("a single supplied aura upgrade can use the campaign's own RynthSuite refresh once",async()=>{
  for(const mode of ["upgrade","repeat","existing","items","walked","parked","contact","mana","changed"]) {
    const {c,m,items,main,buffs,pose,registry,events}=ready();
    registry.push({family:154,spellId:35,remainingS:1590,casterGuid:101});
    let forced=0,cancelled=0;
    const loop={status:{},desired:[mode==="walked"?35:1612],setSkillCap(){},setDesired(){},
      setWornArmorEnabled(v){this.wornArmorEnabled=v;},forceRebuff(){forced++;},cancelForceRebuff(){cancelled++;}};
    if(mode==="existing") c.bot.buff=loop;
    c.bot.setBuffs=async ids=>{c.bot.buff=loop;c.bot.buffSpec=ids;return ids;};
    buffs.tick(pose,[],items);
    main.equipMask=0;items[0].equipMask=0x1000000;
    buffs.tick(pose,[],items);
    await Promise.resolve();
    loop.status={ready:true,desired:1,active:1,pending:0,itemBuffs:mode==="items"?1:0,parked:mode==="parked"?[1612]:[]};
    if(mode==="mana") c.magic.mana=5;
    if(mode==="changed") items.at(-1).stackSize=0;
    buffs.observe(pose,mode==="contact"?[{...pose,kind:"creature"}]:[],items);
    const expected=mode==="upgrade" || mode==="repeat";
    assert.equal(forced,+expected,mode);
    assert.equal(m.auraAt,undefined);
    if(mode==="upgrade") registry.push({family:154,spellId:1612,remainingS:1790,casterGuid:101});
    buffs.observe(pose,[],items);
    assert.equal(forced,+expected,mode);
    assert.equal(cancelled,+expected,mode);
    assert.equal(events.at(-1)[1].reason,mode==="upgrade"?"active":"retained",mode);
  }
});

test("an orb granting Defender only while held cannot confirm or suppress the melee cast",async()=>{
  const guide=traditional().c.research.itemMagic;
  for(const mode of ["caster","appraised","other","unidentified","pending","missing"]) {
    const {c,m,host,items,main,pose,registry,events,sheet,tx}=ready();
    const orb=items[0],known=new Map([[orb.guid,{...orb,requirements:[],book:mode==="unidentified"?[]:[1602]}]]);
    const buffs=weaponMagic(c,tx,known);
    c.research.itemMagic=guide;
    host.TryGetKnownSpells=()=>[1599,1601,1602];
    sheet();
    let forced=0,cancelled=0;
    const loop={status:{},desired:[1601],setSkillCap(){},setDesired(){},
      setWornArmorEnabled(v){this.wornArmorEnabled=v;},forceRebuff(){forced++;},cancelForceRebuff(){cancelled++;}};
    c.bot.setBuffs=async ids=>{c.bot.buff=loop;c.bot.buffSpec=ids;return ids;};
    assert.ok(buffs.tick(pose,[],items));
    main.equipMask=0;orb.equipMask=0x1000000;
    registry.push({family:156,spellId:1602,permanent:true,remainingS:Infinity,
      casterGuid:mode==="other"?918:mode==="caster"?orb.guid:0});
    buffs.tick(pose,[],items);
    await Promise.resolve();
    loop.status={ready:true,desired:1,active:1,pending:mode==="pending"?1601:0,itemBuffs:0};
    if(mode==="missing") items.at(-1).stackSize=0;
    buffs.observe(pose,[],items);
    assert.equal(m.auraAt,undefined);
    const expected=mode==="caster" || mode==="appraised";
    assert.equal(forced,+expected,mode);
    if(!expected)continue;
    registry.push({family:156,spellId:1601,remainingS:1800,casterGuid:101});
    buffs.observe(pose,[],items);
    assert.equal(cancelled,1);
    assert.equal(events.at(-1)[1].observed,1601);
    assert.equal(m.auraAt,c.now);
  }
});

test("a standing lower tier can release the wand only when RynthSuite itself has no pending cast",async()=>{
  for (const mode of ["held","pending","expired","gone","loading","upgrade"]) {
    const {c,m,buffs,main,items,casts,orders,pose,registry,events}=ready();
    registry.push({family:154,spellId:35,remainingS:580,casterGuid:101});
    assert.ok(buffs.tick(pose,[],items));
    main.equipMask=0;items[0].equipMask=0x1000000;
    buffs.tick(pose,[],items);
    await Promise.resolve();
    assert.deepEqual(casts,[[1612]]);
    c.bot.buff.status={ready:mode!=="loading",desired:1,active:1,pending:mode==="pending"?1612:0};
    if(mode==="expired")registry[0].remainingS=0;
    if(mode==="gone")registry.length=0;
    if(mode==="upgrade")registry.push({family:154,spellId:1612,remainingS:1799,casterGuid:101});
    buffs.observe(pose,[],items);
    if(mode==="held" || mode==="upgrade") {
      const e=events.at(-1)[1];
      assert.equal(e.reason,mode==="held"?"retained":"active");
      assert.equal(e.observed,mode==="held"?undefined:1612);
      assert.equal(m.auraAt,mode==="held"?undefined:c.now);
      assert.ok(buffs.restore(items));
      assert.equal(orders.at(-1).item,main.guid);
    } else assert.equal(events.at(-1)[0],"aura-plan",mode);
  }
});

test("the campaign uses RynthSuite only during a quiet weapon swap and waits for the live enchantment",async()=>{
  for (const result of ["active","danger","refusal","reconnect"]) {
    const {c,m,buffs,main,items,casts,orders,pose,registry,events,tx}=ready();
    const threats=[{...pose,kind:"creature"}];
    assert.equal(buffs.tick(pose,threats,items),false);
    assert.equal(buffs.tick(pose,[],items),true);
    assert.equal(orders[0].item,17);
    main.equipMask=0;items[0].equipMask=0x1000000;
    const action=result==="reconnect"?weaponMagic(c,tx):buffs;
    if (result!=="reconnect") {
      c.now+=500;
      buffs.tick(pose,[],items);
      await Promise.resolve();
      assert.deepEqual(casts,[[1612]]);
      assert.equal(c.bot.buff.cap(3),2);
      buffs.observe(pose,[],items);
      assert.equal(events.at(-1)[0],"aura-plan");
      if (result==="active") registry.push({family:154,spellId:1612,remainingS:1764,casterGuid:101});
      if (result==="refusal") c.bot.buff.status.blocked="components";
      buffs.observe(pose,result==="danger"?threats:[],items);
      assert.equal(events.at(-1)[0],"aura-result");
      assert.equal(events.at(-1)[1].observed,result==="active"?1612:undefined);
      assert.deepEqual(c.bot.buffSpec,[]);
    }
    assert.equal(action.restore(items),true);
    assert.equal(orders.at(-1).item,94);
    main.equipMask=0x100000;items[0].equipMask=0;
    assert.equal(action.restore(items),false);
    assert.ok(!m.magicSwap);
    assert.equal(events.at(-1)[0],"aura-restore");
  }
});

import { attuneOrder,linkCandidate,linkedRecall,portalCandidate,portalRecall,recordHunt,passage,travelReady,stoneGoal }
  from "../rynth/cybernetic/recall_magic.js";

function traveller() {
  const f=ready(),{c,host,items,row,sheet,pose,m}=f;
  const dat=JSON.parse(readFileSync(new URL("../data/spells-catalog.json",import.meta.url)));
  const parts=JSON.parse(readFileSync(new URL("../data/spell-components.json",import.meta.url)));
  const more=[
    ["Portal Recall","client_spell_id","2645"],
    ["Primary Portal Tie","client_spell_id","47"],["Primary Portal Recall","client_spell_id","48"],
    ["Secondary Portal Tie","effect","links caster to a targeted portal"],
    ["Secondary Portal Recall","effect","transports caster to destination of portal last linked with Secondary Portal Tie"]
  ].map(([name,property,value])=>({name,kind:"spell",property,value,refs:["acc"]}));
  c.research.itemMagic=itemMagicGuide([...claims,...more],ladders,{spells:dat.spells,components:parts.components});
  assert.deepEqual(c.research.itemMagic.travel,{primaryTie:47,primaryRecall:48,secondaryTie:2646,
    secondaryRecall:2647,lastRecall:2645,tie:2644,recall:1635});
  const known=[47,48,2646,2647,2644,1635],sent=[],equip=[];
  const gate={...pose,x:22,guid:87,wcid:1011,name:"Hunting ground",kind:"portal"};
  const landing={...pose,objCellId:0x87650001};
  const probe={...gate,mask:17,checked:true,min:18,max:30};
  const stone={...pose,x:18,guid:89,wcid:509,name:"Life Stone"};
  Object.assign(host,{TryGetKnownSpells:()=>known,TryGetObjectIntProperty:(id,k)=>({111:probe.mask,86:probe.min,87:probe.max}[k]),
    TryGetObjectDescFlags:id=>id===89 ? 0x4000 : 0x40000,
    TryGetSpellRecord:id=>({id,school:3,power:[47,2646].includes(id)?150:100,isSelfTargeted:[48,2647,1635,2645].includes(id)}),
    CastSpellAt:(id,s)=>!!sent.push([id,s]),CastSelf:s=>!!sent.push([s]),RecallToLifestone:()=>!!sent.push(["home"]),
    SetWielded:(id,mask)=>!!equip.push([id,mask]),ChangeCombatMode:mode=>host.snap.combatMode=mode,tryClaimItemAction:()=>true});
  c.pack=()=>({kitUses:10});
  m.returnPoint={...pose,at:c.now-5000};
  c.research.stones=[stone];
  row.current=row.base=185;
  items.push({wcid:686,stackSize:3});
  sheet();
  const trip={near:3,known:4,level:26,gain:15600,duration:180000,baseline:2300,safe:true};
  const pass=()=>passage(c,gate,probe,landing);
  const remember=(override={})=>recordHunt(c,pass(),{...trip,...override});
  return {...f,tx:transactions(c),known,sent,equip,gate,landing,probe,stone,pass,remember};
}

test("quiet weapon casting at Power + 20 rechecks conversion and keeps link components",()=>{
  const {c,m,known,items,row,sheet}=traveller();
  known.push(1612,1613,1614);
  m.auraAt=c.now-1000;
  c.stats.vitals[5].max=116;
  c.life={conversion:{training:2,current:50}};
  items.find(p=>p.wcid===20631).stackSize=18;
  items.push({wcid:688,stackSize:4});
  const choose=n=>{ row.current=row.base=n;sheet();return missingAura(c,items,[])?.id; };
  assert.equal(choose(119),1612);
  assert.equal(choose(120),1613);
  assert.equal(c.magic.tier,2);
  assert.equal(travelReady(c,"recall"),undefined);
  c.life.conversion.current--;
  assert.equal(choose(134),1612);
  c.life.conversion.current++;
  assert.equal(choose(169),1613);
  assert.equal(choose(170),1614);
  assert.equal(c.magic.tier,3);
  items.find(p=>p.wcid===686).stackSize=2;
  assert.equal(choose(120),1612);
});

test("buy the eighteenth taper locally without taking a 517 metre detour",()=>{
  const {c,m,host,items,sheet,room,money}=traveller();
  const shop={name:"Archmage",kind:"vendor",wcid:2304,via:"placed"},key="shop:2304:1";
  host.TryGetBurden=()=>88;
  m.elapsed=c.now;
  m.auraAt=c.now-1000;
  room.main.free=4;
  money.stackSize=75000;
  const stack=items.find(i=>i.wcid===20631);
  stack.stackSize=17;
  sheet();
  const offer=()=>magicNeeds(c,items,room).wanted.find(i=>i.wcid===20631);
  const needs={coins:money.stackSize,reserve:50,wanted:[offer(),{wcid:1564,spell:2645,tier:3}]};
  m.magicStock={[key]:{formula:true,at:c.now,lines:[{wcid:20631,price:3}]}};
  const visit=metres=>magicMarket(m,needs,shop,key,metres);
  assert.equal(needs.wanted[0].amount,1);
  assert.equal(visit(517),undefined);
  assert.ok(visit(90));
  delete m.magicStock[key];
  assert.equal(visit(517),undefined);
  assert.ok(visit(90));
  stack.stackSize=7;
  needs.wanted=[offer()];
  assert.ok(visit(517));
});

test("an old filtered quote can omit Portal Recall but a new visit settles the price or absence",()=>{
  const {c,m,host,items,sheet,room,money,vendor,pose}=traveller();
  const shop={...pose,wcid:20213,name:"Journeyman Scrivener of Item Magic",kind:"vendor",via:"placed"};
  const key="shop:20213:test";
  host.TryGetBurden=()=>86;
  m.elapsed=c.now;
  m.auraAt=c.now-1000;
  room.main.free=4;
  money.stackSize=12000;
  host.TryGetKnownSpells=()=>[47,48,2646,2647,1635,2644,35,1612,1613,1614,1602,1589,1624];
  sheet();
  c.research.evidence=[{basis:"observation",predicate:"openedShop",...shop,value:shop.objCellId,samples:1}];
  const wanted=magicNeeds(c,items,room).wanted.filter(r=>r.wcid===1564);
  const need={coins:money.stackSize,reserve:50,wanted};
  const stop=()=>scrivenerScroll(c,shop,key,need);
  const local=()=>magicMarket(m,need,shop,key,102);
  m.magicStock={[key]:{formula:true,at:c.now,lines:[{wcid:2903,price:1000}]}};
  assert.equal(stop().price,1000);
  assert.ok(local());
  magicOrder(c,vendor,items,room,key);
  assert.equal(stop(),undefined);
  assert.equal(local(),undefined);
  vendor.items.push({wcid:1564,name:"Scroll of Portal Recall",itemType:8192,itemGuid:534,stackSize:1,value:975});
  magicOrder(c,vendor,items,room,key);
  assert.equal(stop().price,975);
  assert.ok(local());
});

test("Portal Recall uses the last personal crossing, keeps it through NoRecall and requires paid combat",()=>{
  const {c,m,host,known,gate,probe,pass,remember,pose,row,sheet,items,tx,money,room}=traveller();
  m.auraAt=c.now-1000;
  c.stats.vitals[5].max=116;
  c.life={conversion:{training:2,current:50}};
  items.find(p=>p.wcid===20631).stackSize=18;
  row.current=row.base=120;
  host.TryGetBurden=()=>84;
  room.main.free=4;
  money.stackSize=9000;
  sheet();
  assert.equal(magicNeeds(c,items,room).wanted.find(r=>r.wcid===1564)?.spell,2645);
  known.push(2645);
  sheet();
  const check=(live=[])=>portalRecall(c,pose,gate,live);
  assert.equal(check(),undefined);
  pass();
  assert.equal(check(),undefined);
  remember();
  assert.equal(check().slot,"last");
  assert.equal(check().spell,2645);
  assert.equal(check([{...pose,kind:"creature"}]),undefined);
  assert.equal(m.portalLinks.primary,undefined);
  host.UseObject=()=>true;
  probe.mask=49;
  assert.ok(tx.issue({kind:"portal",key:"portal:other",guid:44,from:pose}));
  delete m.pending;
  assert.equal(check().spell,2645);
  probe.mask=undefined;
  assert.ok(tx.issue({kind:"portal",key:"portal:unknown",guid:45,from:pose}));
  delete m.pending;
  assert.equal(check(),undefined);
});

test("a recovered caster can repeat a measured recall on the reduced sheet with lower creatures out of reach",()=>{
  const {c,m,known,gate,remember,stone,landing,pose,row,sheet,items}=traveller();
  m.auraAt=c.now-1000;
  c.stats.vitals[5].max=116;
  c.life={conversion:{training:2,current:63}};
  c.health={vitae:{multiplier:.97},pressure:.12};
  c.research.creatureLevels={5:15,6:21};
  c.pack=()=>({kitUses:160,burdenPercent:92});
  items.find(p=>p.wcid===20631).stackSize=16;
  row.current=134;row.base=133;
  known.push(2645);
  sheet();
  remember();
  const earned=m.portalHunts[gate.wcid];
  earned.dungeon=658;
  m.magicLink={...stone,at:c.now-8000};
  const paid={recovering:true};
  m.dungeons={open:{outdoor:{paid}}};
  const leg={kind:"recall",network:gate.wcid};
  const weak={kind:"creature",wcid:5};
  const check=(p,near=38,extra={})=>{
    const live=from=>[{...from,...p,x:from.x+near}];
    return [linkedRecall(c,landing,{...leg,...extra},live(landing))?.spell,
      portalRecall(c,pose,gate,live(pose))?.spell];
  };
  const veto=[undefined,undefined],both=[1635,2645];
  assert.deepEqual(check(weak),veto);
  m.magicReturnAt=m.dungeons.confirmedLink=c.now-5000;
  assert.deepEqual(check(weak),both);
  assert.deepEqual(check(weak,30),veto);
  assert.deepEqual(check({...weak,wcid:6}),veto);
  assert.deepEqual(check({...weak,wcid:99}),veto);
  assert.deepEqual(check(weak,38,{rescue:true}),[undefined,2645]);
  for (const [o,k,v] of [[c.magic,"current",119],[c.magic,"tapers",8],[c.life.conversion,"current",49],
      [c.health.vitae,"multiplier",.94],[c.health,"pressure",.45],[m,"injury",{at:c.now-3000}]]) {
    const before=o[k];o[k]=v;
    assert.deepEqual(check(weak),veto,k);
    o[k]=before;
  }
  m.portalLinks.last.mask|=0x100;
  assert.deepEqual(check(weak),[1635,undefined]);
  paid.recovering=false;
  assert.deepEqual(check(weak),veto);
});

import {reportRecall} from "../rynth/cybernetic/contracts.js";
test("a distant completed quota can use the proven life stone without retiring the task",()=>{
  const {c,m,row,sheet,items,stone,pose,landing}=traveller();
  row.current=row.base=121;
  m.auraAt=c.now-1000;
  c.stats.vitals[5].max=116;
  c.life={conversion:{training:2,current:62}};
  items.find(p=>p.wcid===20631).stackSize=18;
  sheet();
  m.magicLink={...stone,at:c.now};
  const task=m.assignment={subject:"Patrol",contact:33805,target:"Mukkir",count:15,progress:14,last:c.now};
  const locations=[{...pose,x:pose.x+110}];
  c.research.contracts=[{subject:task.subject,value:{...task,minimum:10,quarry:[33804],locations}}];
  const order={kind:"recall",from:landing,report:task.subject};
  const ask=(live=[])=>linkedRecall(c,landing,order,live);
  assert.equal(ask(),undefined);
  task.progress=15;
  assert.equal(reportRecall(c,landing,[]),task.subject);
  assert.equal(ask().spell,1635);
  assert.equal(linkedRecall(c,landing,{...order,report:"Other"},[]),undefined);
  assert.equal(reportRecall(c,pose,[]),undefined);
  assert.equal(ask([{...landing,kind:"creature"}]),undefined);
  locations.push(pose);
  assert.equal(ask(),undefined);
  locations.pop();
  m.recallAfter=c.now+1;
  assert.equal(ask(),undefined);
  delete m.recallAfter;
  m.returnPoint.at=c.now-7200001;
  assert.equal(ask(),undefined);
  assert.equal(m.assignment,task);
});

test("move a poor physical bind only after a paying outdoor visit and an exact local attunement",()=>{
  for (const mode of ["complete","no-reply","ordinary-chat","elsewhere","no-gate","no-kit","no-archmage",
      "low","loss","stale","dungeon","duplicate","crowd","outdated","no-stone","wrong-guid","refused",
      "potions","insufficient"]) {
    const {c,m,host,tx,gate,landing,remember,pose,stone,events}=traveller();
    const here={...landing,x:18}, local={...stone,...here};
    const complete="You have attuned your spirit to this Lifestone. You will resurrect here after you die.";
    const use=[];
    host.UseObject=id=>!!use.push(id) && mode!=="refused";
    m.magicLink={...stone,at:c.now-5000};
    const old=m.returnPoint,link=m.magicLink;
    c.finish=status=>events.push(["finish",status]);
    c.pack=()=>({burdenPercent:94,kitUses:24});
    c.routeStock=()=>({elixirs:["potions","insufficient"].includes(mode)?2:4,potions:mode==="potions"?3:2,quest:"free"});
    const points=Array.from({length:24},(_,i)=>[i%6,Math.floor(i/6),1]).flat();
    c.research.landscape={blocks:{[pose.objCellId>>>16]:points,
      [here.objCellId>>>16]:points.map((v,i)=>i%3===2?2:v)},profiles:{1:[[8,1]],2:[[30,1]]}};
    c.research.stones.push(local);
    c.research.provisionVendors=mode==="no-kit"?[]:[here];
    c.research.magicVendors=mode==="no-archmage"?[]:[here];
    c.research.dungeons={network:{gates:mode==="no-gate"?[]:[here],towns:[
      {name:"Town",gate,landing:{...landing,z:0},grounds:[]}]}};
    if (mode==="low") c.stats.vitals[3].current=99;
    assert.equal(stoneGoal(c,here,[]),undefined);
    remember({safe:mode!=="loss"});
    if (mode==="stale") c.now+=1800001;
    if (mode==="dungeon") m.portalHunts[gate.wcid].dungeon=658;
    if (mode==="outdated") c.research.landscape.profiles[1]=[[30,1]];
    const goal=stoneGoal(c,{...here,x:40},[]);
    if (["no-gate","no-kit","no-archmage","low","loss","stale","dungeon","outdated","insufficient"].includes(mode)) {
      assert.equal(goal,undefined,mode);
      continue;
    }
    assert.equal(goal?.errand,"attune",mode);
    const live=mode==="no-stone"?[]:[local];
    if (mode==="duplicate") live.push({...local});
    if (mode==="crowd") live.push({...local,kind:"creature"});
    if (mode==="wrong-guid") live[0]={...local,guid:155};
    const order=attuneOrder(c,here,live,goal);
    if (["duplicate","crowd","no-stone","wrong-guid"].includes(mode)) {
      assert.equal(order,undefined,mode);
      continue;
    }
    assert.equal(order.kind,"attune");
    tx.issue(order);
    assert.deepEqual(use,[89]);
    assert.equal(m.returnPoint,old);
    if (mode!=="no-reply") c.message(complete,mode==="ordinary-chat"?1:7);
    c.now+=9100;
    tx.reconcile(mode==="elsewhere"?pose:here,[]);
    assert.equal(m.pending,null);
    if (mode==="complete" || mode==="potions") {
      assert.equal(m.returnPoint.objCellId,here.objCellId);
      assert.equal(m.magicLink,undefined);
      assert.equal(linkCandidate(c,here,[local]).spell,2644);
      assert.equal(events.at(-1)[1],"success");
    } else {
      assert.equal(m.returnPoint,old);
      assert.equal(m.magicLink,link);
      assert.equal(events.at(-1)[1],"failure");
    }
  }
});

test("a supplied caster can measure a first sheltered life stone trip before tier III",()=>{
  const {c,m,host,row,sheet,items,stone,pose,landing}=traveller();
  row.current=row.base=119;
  m.auraAt=c.now-1000;
  c.stats.vitals[5].max=116;
  c.life={conversion:{training:2,current:50}};
  items.find(p=>p.wcid===20631).stackSize=18;
  sheet();
  const at={...pose,x:pose.x+145};
  const ask=(live=[])=>stoneGoal(c,at,live);
  const tie=(live=[stone])=>linkCandidate(c,pose,live);
  const leg={kind:"recall",from:landing,network:42820};
  assert.equal(travelReady(c,"tie"),undefined);
  const visit=ask();
  assert.equal(visit.errand,"tie");
  assert.equal(visit.objCellId,pose.objCellId);
  assert.equal(stoneGoal(c,pose,[]),undefined);
  assert.equal(stoneGoal(c,landing,[]),undefined);
  assert.equal(ask([{...at,kind:"creature"}]),undefined);
  (m.places??={})[visit.key]={at:c.now};
  assert.equal(ask(),undefined,"do not revisit the same landing");
  assert.equal(tie().spell,2644);
  assert.equal(tie([stone,{...pose,kind:"creature"}]),undefined);
  host.TryGetObjectDescFlags=id=>[89,91].includes(id)?0x4000:0;
  assert.equal(tie([stone,{...stone,guid:91}]),undefined);
  for(const [obj,k,v] of [[c.life.conversion,"current",49],[m,"auraAt",undefined],
      [m,"injury",{at:c.now-12000}],[c.magic,"current",114],[c.magic,"copper",2],
      [c.magic,"tapers",8],[c.magic,"mana",49],[host,"nearbyRangeM",24],
      [c.stats.vitals[1],"current",83],[c.stats.vitals[3],"current",46],[c,"health",{vitae:{}}]]) {
    const old=obj[k];obj[k]=v;
    assert.equal(tie(),undefined,k);
    obj[k]=old;
  }
  assert.equal(linkedRecall(c,landing,leg,[]),undefined);
  m.magicLink={...stone,at:c.now};
  assert.equal(linkedRecall(c,landing,leg,[]).spell,1635);
  assert.equal(linkedRecall(c,landing,leg,[{...landing,kind:"creature"}]),undefined);
  assert.equal(linkedRecall(c,landing,{...leg,rescue:true},[]),undefined);
  assert.equal(linkedRecall(c,landing,{...leg,returnTrip:true},[]),undefined);
  assert.equal(linkedRecall(c,{...landing,objCellId:0x87650101},leg,[]),undefined);
  assert.equal(travelReady(c,"primaryRecall"),undefined);
  m.magicReturnAt=c.now;
  assert.equal(linkedRecall(c,landing,leg,[]),undefined);
});

test("life stone location, book, skill, surplus components and mana must all be real",()=>{
  const {c,m,host,row,sheet,stone,pose,landing,known}=traveller();
  const tie=()=>linkCandidate(c,pose,[stone]);
  const back=()=>linkedRecall(c,landing,{kind:"recall",from:landing});
  assert.equal(tie().spell,2644);
  assert.equal(back(),undefined);
  row.current=134;sheet();
  assert.equal(tie(),undefined);
  row.current=135;sheet();
  assert.equal(tie().spell,2644);
  c.magic.copper=1;
  assert.equal(tie(),undefined);
  m.magicLink={...stone,at:c.now};
  assert.equal(back().spell,1635);
  c.magic.mana=49;
  assert.equal(back(),undefined);
  sheet();
  known.pop();
  assert.equal(back(),undefined);
  known.push(1635);
  host.TryGetSpellRecord=()=>({id:1635,power:100,school:3,isSelfTargeted:false});
  assert.equal(back(),undefined);
});

test("only the just-confirmed physical home stop can start a stone tie during a network trip",()=>{
  for (const mode of ["home","stale","unsafe","pending","late","hub","walking","low","wrong"]) {
    const {c,m,items,pose,stone,buffs}=traveller();
    const run={phase:"approach",town:12,home:{...pose},homeSent:c.now-22000};
    m.dungeons={open:run};
    const live=[stone];
    if (mode==="stale") m.returnPoint.at=run.homeSent-1;
    if (mode==="unsafe") live.push({...pose,kind:"creature"});
    if (mode==="pending") m.pending={kind:"recall"};
    if (mode==="late") m.returnPoint.at=c.now-12001;
    if (mode==="hub") run.phase="hub";
    if (mode==="walking") c.goal={kind:"scout"};
    if (mode==="low") c.stats.vitals[3].current=60;
    if (mode==="wrong") stone.x+=80;
    assert.equal(!!buffs.tieHome(pose,live,items),mode==="home",mode);
    assert.equal(!!m.magicSwap,mode==="home",mode);
  }
});

test("a network departure briefly waits for the live Life Stone after a physical landing",()=>{
  for (const mode of ["streamed","missing","unsafe","no-mana"]) {
    const {c,m,items,pose,stone,buffs}=traveller();
    m.returnPoint.at=c.now;
    m.dungeons={open:{phase:"approach",town:12,home:{...pose},homeSent:c.now-15000}};
    if (mode==="no-mana") c.magic.mana=34;
    assert.equal(buffs.tieHome(pose,[],items),mode!=="no-mana",mode);
    assert.equal(m.magicSwap,undefined);
    c.now+=mode==="missing"?2000:1200;
    const live=mode==="streamed"?[stone]:mode==="unsafe"?[{...pose,kind:"creature"}]:[];
    assert.equal(!!buffs.tieHome(pose,live,items),mode==="streamed",mode);
    assert.equal(!!m.magicSwap,mode==="streamed",mode);
    assert.equal(m.magicLink,undefined);
  }
});

test("a placed landblock-only Life Stone can guide the walk, never prove the link",()=>{
  const {c,m,stone}=traveller();
  const pose={objCellId:0xa9b40019,x:84,y:7.1,z:94.005};
  m.returnPoint={...pose,at:c.now-40000};
  const at={...pose,x:156,y:148};
  const placed={...stone,objCellId:0xa9b40000,x:81.33,y:11.8,z:94};
  const live={...placed,objCellId:pose.objCellId};
  c.research.stones=[placed];
  assert.equal(stoneGoal(c,at,[]).objCellId,pose.objCellId);
  assert.equal(linkCandidate(c,pose,[]),undefined);
  for (const p of [live,placed]) assert.equal(linkCandidate(c,pose,[p]).stone.objCellId,pose.objCellId);
  for (const p of [{...live,x:84},{...live,objCellId:0xa9b40100},{...live,guid:90},
      {...live,name:"Different stone"},{...live,wcid:510}])
    assert.equal(linkCandidate(c,pose,[p]),undefined);
  c.research.stones.push({...placed,x:82});
  assert.equal(stoneGoal(c,at,[]),undefined);
  assert.equal(linkCandidate(c,pose,[live]),undefined);
  c.research.stones=[placed];
  m.returnPoint.objCellId=placed.objCellId;
  assert.equal(stoneGoal(c,at,[]),undefined);
  assert.equal(linkCandidate(c,pose,[live]),undefined);
});

test("a link requires an explicit ACE magic message for the outstanding spell",()=>{
  const {tx,c,m,items,pose,stone,sent}=traveller();
  const order=linkCandidate(c,pose,[stone]);
  m.recallAfter=c.now+600000;
  m.rescueAfter=0;
  tx.issue(order);
  const text="You have successfully linked with the life stone.";
  c.message(text,1);
  c.message("You have successfully linked with the portal.",7);
  tx.reconcile(pose,items);
  assert.ok(!m.magicLink && m.pending);
  assert.equal(m.recallAfter,c.now+600000);
  c.message(text,7);
  tx.reconcile(pose,items);
  assert.equal(m.magicLink.wcid,509);
  assert.equal(m.recallAfter,c.now+120000);
  assert.equal(m.rescueAfter,0);
  assert.equal(linkCandidate(c,pose,[stone]),undefined);
  assert.deepEqual(sent,[[89,2644]]);
});

test("tying at a recent rescue never shortens its cooldown",()=>{
  const {tx,c,m,items,pose,stone}=traveller();
  m.recallAfter=m.rescueAfter=c.now+600000;
  tx.issue(linkCandidate(c,pose,[stone]));
  c.message("You have successfully linked with the life stone.",7);
  tx.reconcile(pose,items);
  assert.equal(m.magicLink.wcid,509);
  assert.equal(m.recallAfter,c.now+600000);
  assert.equal(m.rescueAfter,c.now+600000);
});

test("a confirmed spell recall preserves the observed mana drop through regeneration and landing",()=>{
  const {tx,c,m,items,stone,pose,landing,events}=traveller();
  m.magicLink={...stone,at:c.now};
  c.life={conversion:{current:47}};
  const mana=c.stats.vitals[5];
  mana.current=57;
  assert.equal(tx.issue(linkedRecall(c,landing,{kind:"recall",key:"recall",from:landing})),true);
  for (mana.current of [58,22,23]) {
    c.now+=500;
    tx.reconcile(landing,items);
  }
  m.pending.destination=pose.objCellId;
  tx.reconcile(pose,items);
  const [,e]=events.find(([k])=>k==="magic-recall");
  assert.deepEqual([e.ok,e.spell,e.manaBefore,e.manaAfter,e.manaDrop,e.conversion],[true,1635,58,22,36,47]);
});

test("a trip based only on a magical landing cannot fall back to a physical bind",()=>{
  const {tx,c,m,items,stone,landing,sent}=traveller();
  m.magicLink={...stone,at:c.now};
  const leg={kind:"recall",key:"recall",network:411,spellOnly:true,from:landing};
  tx.issue(linkedRecall(c,landing,leg,[]));
  m.pending.refused=true;
  tx.reconcile(landing,items);
  c.now+=22000;
  tx.reconcile(landing,items);
  assert.deepEqual(sent,[[1635]]);
  assert.ok(!m.pending);
  assert.ok(!m.metrics.recalls);
});

test("an interrupted Lifestone Recall can fall back to ordinary recall once, never after a teleport",()=>{
  const {tx,c,m,items,stone,pose,landing,sent}=traveller();
  m.magicLink={...stone,at:c.now};
  tx.issue(linkedRecall(c,landing,{kind:"recall",key:"recall",from:landing}));
  m.pending.refused=true;
  tx.reconcile(landing,items);
  c.now+=3000;
  tx.reconcile(landing,items);
  assert.deepEqual(sent,[[1635],["home"]]);
  m.pending.destination=pose.objCellId;
  tx.reconcile(pose,items);
  assert.equal(m.metrics.recalls,1);
  assert.equal(m.magicReturnAt,undefined);
  c.now+=400000;
  tx.issue(linkedRecall(c,landing,{kind:"recall",key:"recall",from:landing}));
  m.pending.destination=0x77770001;
  c.now+=21000;
  tx.reconcile({...pose,objCellId:0x77770001},items);
  assert.equal(m.metrics.recalls,1);
  assert.ok(!m.magicLink);
  assert.deepEqual(sent,[[1635],["home"],[1635]]);
});

test("a walk into Town Network replaces the destination and cannot be mistaken for the old hunt",()=>{
  const {c,m,known,remember,gate,pose,sheet}=traveller();
  known.push(2645);
  sheet();
  remember();
  assert.equal(portalRecall(c,pose,gate,[]).wcid,gate.wcid);
  const entry={wcid:43065,name:"Portal to Town Network"}, landing={...pose,objCellId:0x70143};
  c.research.dungeons={network:{lb:7,gates:[entry]}};
  const cross=mask=>passage(c,entry,{...entry,checked:true,mask},landing);
  cross(33);
  assert.equal(portalRecall(c,pose,gate,[]).wcid,gate.wcid);
  cross(129);
  assert.equal(portalRecall(c,pose,gate,[]),undefined);
  const cast=portalRecall(c,pose,entry,[]);
  assert.equal(cast.network,true);
  assert.equal(cast.landing.objCellId,landing.objCellId);
  assert.equal(m.portalHunts[entry.wcid],undefined);
  assert.equal(m.portalHunts[gate.wcid].near,3);
  c.research.dungeons.network.gates=[];
  assert.equal(portalRecall(c,pose,entry,[]),undefined);
  cross(undefined);
  assert.equal(m.portalLinks.last,undefined);
});

test("portal eligibility requires a live bitmask and fresh personal successes at a viable level",()=>{
  const {c,m,probe,pass,gate,remember,pose,row,sheet}=traveller();
  const tie=()=>portalCandidate(c,pose,[gate],gate);
  assert.equal(tie(),undefined);
  for(const change of [{near:1},{near:2,known:5},{gain:500},{safe:false},{level:20}]){
    remember(change);
    assert.equal(tie(),undefined);
  }
  remember();
  assert.equal(tie().slot,"primary");
  for(const mask of [undefined,0,49,129|32,65,9]){
    probe.mask=mask;
    assert.equal(pass(),undefined);
    assert.equal(tie(),undefined);
  }
  probe.mask=129;
  probe.max=25;
  assert.equal(tie(),undefined);
  probe.max=30;
  assert.equal(tie().spell,47);
  row.current=184;sheet();
  assert.equal(tie(),undefined);
  assert.equal(travelReady(c,"primaryRecall"),48);
  row.current=185;sheet();
  m.portalLinks={primary:{wcid:88}};
  assert.equal(tie().spell,2646);
  c.now+=21600001;
  assert.equal(tie(),undefined);
});

test("the two portal links are independent and a portal receipt never rebinds home",()=>{
  const {c,m,tx,items,gate,pose,landing,remember,sent}=traveller();
  const home=m.returnPoint;
  m.portalLinks={primary:{wcid:88}};
  remember();
  tx.issue(portalCandidate(c,pose,[gate],gate));
  c.message("You have successfully linked with the portal.",7);
  tx.reconcile(pose,items);
  assert.equal(m.portalLinks.primary.wcid,88);
  assert.equal(m.portalLinks.secondary.wcid,gate.wcid);
  assert.equal(portalCandidate(c,pose,[gate],gate),undefined);
  const order=portalRecall(c,pose,gate);
  assert.equal(order.spell,2647);
  assert.equal(portalRecall(c,landing,gate),undefined);
  tx.issue(order);
  assert.equal(confirmed(m.pending,{pose:landing}),false);
  m.pending.destination=landing.objCellId;
  assert.equal(confirmed(m.pending,{pose:{...landing,x:70}}),false);
  tx.reconcile(landing,items);
  assert.equal(m.returnPoint,home);
  assert.deepEqual(sent,[[87,2646],[2647]]);
  remember({safe:false});
  assert.equal(portalRecall(c,pose,gate),undefined);
});

test("a real travel job equips the wand, rechecks the target, waits for a receipt and restores melee",()=>{
  const {c,m,main,items,tx,pose,landing,stone,sent,equip,host}=traveller();
  const controller=weaponMagic(c,tx);
  const order={kind:"recall",from:landing,key:"recall",returnTrip:34};
  m.magicLink={...stone,at:c.now};
  const tick=()=>{c.now+=500;controller.observe(landing,[],items);controller.tick(landing,[],items);};
  let count=0;
  assert.ok(controller.travel(landing,[],items,order,()=>count++));
  tick();
  assert.deepEqual(equip,[[17,0x1000000]]);
  main.equipMask=0;items[0].equipMask=0x1000000;
  tx.reconcile(landing,items);
  tick();
  assert.equal(host.snap.combatMode,8);
  tick();
  assert.deepEqual(sent,[[1635]]);
  assert.equal(count,1);
  m.pending.destination=pose.objCellId;
  tx.reconcile(pose,items);
  assert.equal(m.magicReturnAt,c.now);
  tick();tick();tick();
  assert.deepEqual(equip.at(-1),[94,0x100000]);
  assert.equal(m.pending.restoring,true);
});

test("continuity skips a parked aura before swapping and returns when the park expires",()=>{
  const {c,items,buffs,orders,pose}=ready();
  c.execution={auras:true};
  let parked=true;
  c.bot.buff={status:{},castReadiness:(id,fam)=>{
    assert.equal(id,1612);
    assert.equal(fam,154);
    return {parked, pending:0};
  }};
  assert.equal(buffs.tick(pose,[],items),false);
  assert.equal(orders.length,0);
  parked=false;
  assert.equal(buffs.tick(pose,[],items),true);
  assert.equal(orders.length,1);
});

test("the real loop's first no-show can retry, the second parks and a late receipt wins",async()=>{
  for (const landed of [false,true]) {
    const {c,m,buffs,main,items,pose,events,registry,host}=ready();
    c.execution={auras:true};
    host.s={};
    c.bot.setBuffs=async ids=>{
      c.bot.buffSpec=ids;
      c.bot.buff=new RynthBuffLoop(host,ids,{log(){},tierLadders:false});
      return ids;
    };
    buffs.tick(pose,[],items);
    main.equipMask=0; items[0].equipMask=0x1000000;
    c.now+=500;
    buffs.tick(pose,[],items);
    await Promise.resolve();
    const loop=c.bot.buff;
    loop._noShow(1612,154,Date.now());
    buffs.observe(pose,[],items);
    assert.equal(events.at(-1)[0],"aura-plan");
    loop._noShow(1612,154,Date.now());
    if (landed) registry.push({family:154,spellId:1612,remainingS:600,casterGuid:101});
    c.now+=500;
    buffs.observe(pose,[],items);
    const [kind,result]=events.at(-1);
    assert.equal(kind,"aura-result");
    assert.equal(result.duration,1000);
    if (landed) {
      assert.equal(result.reason,"active");
      assert.equal(m.auraAt,c.now);
    } else {
      assert.match(result.reason,/^(spell|family)-park$/);
      assert.equal(result.castResult,"no-show");
      assert.ok(result.retryMs>0);
      assert.equal(m.auraAt,undefined);
    }
    assert.equal(buffs.restore(items),true);
  }
});

test("continuity ends a parked aura promptly, protects an in-flight cast and restores equipment",async()=>{
  const {c,m,buffs,main,items,orders,pose,events}=ready();
  c.execution={auras:true};
  buffs.tick(pose,[],items);
  main.equipMask=0; items[0].equipMask=0x1000000;
  c.now+=500;
  buffs.tick(pose,[],items);
  await Promise.resolve();
  const status={parked:true, reason:"family-park", resolved:1612, pending:1612};
  c.bot.buff.castReadiness=()=>status;
  buffs.observe(pose,[],items);
  assert.equal(events.at(-1)[0],"aura-plan");
  status.pending=0;
  c.now+=500;
  buffs.observe(pose,[],items);
  assert.equal(events.at(-1)[0],"aura-result");
  assert.equal(events.at(-1)[1].reason,"family-park");
  assert.equal(events.at(-1)[1].duration,1000);
  assert.equal(m.auraAt,undefined);
  assert.equal(buffs.restore(items),true);
  assert.equal(orders.at(-1).item,94);
});
