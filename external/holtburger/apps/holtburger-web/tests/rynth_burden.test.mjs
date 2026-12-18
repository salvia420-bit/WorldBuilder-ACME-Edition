import test from "node:test";
import assert from "node:assert/strict";
import {keepLight,meleeBuild,tradeRoom,shopOrder,needsShop} from "../rynth/cybernetic/economy.js";
import {upgrade,outfit,tuskerWeapon,huntSwap} from "../rynth/cybernetic/outfit.js";

test("a short Tusker hunt uses an identified, affordable weakness and restores the ordinary weapon",()=>{
  const hand=0x100000, shield=0x200000;
  const old={guid:1,wcid:4199,name:"Lightning Nekode",validLocations:hand,equipMask:hand,itemType:1};
  const fire={...old,guid:2,wcid:3796,name:"Flaming Jambiya",equipMask:0};
  const spear={...fire,guid:3,wcid:7772,name:"Trident"};
  const guard={...old,guid:4,wcid:44,name:"Shield",itemType:2,validLocations:shield,equipMask:shield};
  const bag=[old,spear,guard,fire];
  const record={skill:44,offense:1.03,defense:1,requirements:[]};
  const known=new Map([
    [1,{...old,...record,damage:16,variance:.53,burden:133,delay:19,damageType:64}],
    [2,{...fire,...record,damage:8,variance:.48,burden:29,delay:15,damageType:16}],
    [3,{...spear,...record,damage:19,variance:.75,burden:850,delay:55,damageType:2}],
    [4,{...guard,requirements:[],burden:420}],
  ]);
  const stats={level:34,skills:{44:{training:3,current:246}},attributes:{3:{current:124}}};
  const pick=(items=bag,free=3)=>tuskerWeapon(items,known,stats,{main:{free}});
  assert.equal(pick(bag,1),undefined);
  assert.equal(pick([old,spear,fire]).item,3);
  assert.equal(pick([old,guard]),undefined);
  known.get(2).requirements=[[7,0,35]];
  assert.equal(pick().item,3);
  known.get(2).requirements=[];
  const plan=pick();
  assert.equal(plan.item,2);
  assert.equal(plan.previous.item,1);
  const run={phase:"prepare",trial:{hand:plan}};
  const m={cooldown:{},dungeons:{open:run}};
  const c={stats,now:200,memory:m,bot:{combat:{underAttack:()=>false},host:{}},tuskerWeapon:pick};
  const choose=()=>huntSwap(c,bag,known);
  assert.equal(choose().key,"hunt-equip");
  assert.equal(choose().item,2);
  m.huntHand=plan;
  old.equipMask=0;
  fire.equipMask=hand;
  assert.equal(pick().previous,undefined);
  assert.equal(choose(),undefined);
  delete m.dungeons.open;
  c.bot.combat.locked=true;
  assert.equal(choose(),undefined);
  c.bot.combat.locked=false;
  assert.equal(choose().key,"hunt-restore");
  assert.equal(choose().item,1);
  bag.shift();
  assert.equal(choose(),undefined);
  assert.equal(m.huntHand,undefined);
});

test("compare the stowed weapon after a fresh appraisal during an ordinary casting swap",()=>{
  const hand=0x100000,wand=0x1000000,requests=[];
  const old={guid:1,wcid:10,validLocations:hand,itemType:1,name:"Acid Dirk",equipMask:hand};
  const next={...old,guid:2,wcid:11,name:"Flaming Nekode",equipMask:0};
  const items=[old,next,{guid:3,wcid:12,itemType:32768,validLocations:wand}];
  const m={elapsed:1,level:26,cooldown:{}},stats={level:26,attributes:{3:{current:114}},skills:{44:{training:3,current:213}}};
  let stamp=100;
  const host={snap:{},RequestId:g=>requests.push(g),GetLastIdTime:()=>stamp,
    TryGetObjectIntProperty:(g,k)=>k===5?(g===1?198:135):undefined,
    TryGetObjectDoubleProperty:(g,k)=>g===2?1.03:1.04,
    TryGetObjectAppraisal:g=>({guid:g,identifySuccess:true,spellBook:[],weaponProfile:{
      weapon_skill:44,damage:g===2 || stamp===100?18:16,damage_variance:g===2?.53:.5,
      weapon_offense:g===2?1.03:stamp===100?1.07:1.04,weapon_time:g===2?20:stamp===100?30:40}})};
  const c={memory:m,stats,now:300,bot:{host},emit(){}},f=outfit(c);
  const choose=()=>upgrade(items,f.known,stats,m,{main:{free:1}},true);
  f.survey(items);
  assert.equal(choose(),undefined);
  m.magicSwap=[{guid:1,wcid:10,mask:hand}];
  old.equipMask=0;
  items[2].equipMask=wand;
  f.survey(items);
  f.survey(items);
  assert.deepEqual(requests,[1]);
  assert.equal(f.known.get(1).damage,18);
  stamp++;
  f.survey(items);
  assert.equal(f.known.get(1).damage,16);
  old.equipMask=hand;
  items[2].equipMask=0;
  delete m.magicSwap;
  assert.equal(choose().item,2);
  const saved=f.known.get(2);
  for (const change of [{offense:1.02},{defense:1.02},{defense:undefined},{burden:230},{delay:38}]) {
    f.known.set(2,{...saved,...change});
    assert.equal(choose(),undefined);
  }
});

test("a Heavy specialist leaves the Training Dirk without adding a stamina band",()=>{
  const hand=0x100000, shield=0x200000;
  const stats={attributes:{3:{current:96}},skills:{44:{training:3,current:210},46:{training:1,current:68}}};
  const items=[
    {guid:1,wcid:12739,name:"Training Dirk",equipMask:hand,itemType:1,validLocations:hand,burden:50,
      damage:10,variance:.5,offense:1,delay:25,skill:44,spells:0},
    {guid:2,wcid:22441,name:"Acid Dirk",validLocations:hand,itemType:1,burden:198,
      damage:16,variance:.5,offense:1.04,delay:40,skill:44,requirements:[],spells:0},
    {guid:3,wcid:23,name:"Large Kite Shield",validLocations:shield,equipMask:shield,itemType:2,burden:1380}
  ];
  const known=new Map(items.map(i=>[i.guid,{...i}]));
  const choose=(experiment=true,free=1)=>upgrade(items,known,stats,{cooldown:{},elapsed:1},{main:{free}},experiment);
  assert.equal(choose().wcid,22441);
  assert.equal(choose().hand.heldBurden,1578);
  assert.equal(choose(false),undefined);
  assert.equal(choose(true,0),undefined);
  for (const change of [{burden:220},{delay:125},{offense:.99},{requirements:[[1,44,215]]},
    {burden:0},{damage:10},{skill:46},{name:"unknown"}]) {
    known.set(2,{...items[1],...change});
    assert.equal(choose(),undefined,JSON.stringify(change));
  }
  known.set(2,{...items[1]});
  known.delete(3);
  assert.equal(choose(),undefined);
  known.set(3,items[2]);
  known.get(1).spells=2;
  assert.equal(choose(),undefined);
  Object.assign(known.get(1),{skill:46,burden:450,delay:20,variance:.35,damage:13});
  Object.assign(known.get(2),{damage:14,variance:.45,delay:29,burden:150});
  known.get(3).burden=690;
  assert.equal(choose().hand.fromSkill,46);
  assert.equal(choose().hand.heldBurden,840);
  for(const row of [undefined,{training:1,current:185},{training:2,current:100}]) {
    stats.skills[46]=row;
    assert.equal(choose(),undefined);
  }
});

test("pause before 100% without oscillating or requiring a kit",()=>{
  const m={quests:{earlyExit:true}};
  for (const [percent,paused] of [[97,false],[98,true],[145,true],[97,true],[93,true],[92,false],[97,false]]) {
    m.limitLoot=keepLight(m,percent);
    assert.equal(m.limitLoot,paused);
  }
  m.quests.earlyExit=false;
  assert.equal(keepLight(m,130),false);
});

test("a paid buyer gets only identified, ordinary off-skill drops while over capacity",()=>{
  const stats={level:30,skills:{44:{training:3},45:{training:1},46:{training:1},47:{training:2}}};
  const held={wcid:4199,guid:3,equipMask:0x100000,itemType:1};
  const club={wcid:7790,name:"Electric Spiked Club",guid:6,value:137,stackSize:1,
    itemType:1,validLocations:0x100000,weaponSkill:45};
  const m={quests:{earlyExit:true},meleeBuild:true,elapsed:1,loot:{6:7790,8:7797}};
  const room={freeItemSlots:15,main:{free:3}};
  const reply={guid:6,identifySuccess:true,weaponProfile:{weapon_skill:45},spellBook:[]};
  const h={TryGetVendorState:vendorGuid=>({items:[],vendorGuid,buyMultiplier:.5}),
    TryGetPackRoom:()=>room,TryGetBurden:()=>110,TryGetObjectDescFlags:()=>0,
    TryGetObjectAppraisal:guid=>guid===6 ? reply :
      {...reply,guid,weaponProfile:{weapon_skill:46},spellBook:[123]},
    TryGetPlayerStats:()=>stats,TryGetObjectIntProperty:(id,k)=>k===5 ? id===6 ? 793 : 750 : null,
    TryGetVendorProfile:vendorGuid=>({vendorGuid,buyAcceptCategories:1})};
  const offer=(host={},item={},memory={})=>shopOrder({...h,...host},21,[held,{...club,...item}],{...m,...memory});
  assert.equal(offer().item,6);
  const naginata={...club,wcid:7797,guid:8,name:"Acid Naginata",weaponSkill:0};
  assert.equal(offer({},naginata).item,8);
  const pair=(spellBook,change={},item={})=>offer({TryGetObjectAppraisal:()=>({...reply,spellBook})},
    item,{staminaDemand:{n:3,low:0,at:0,...change}});
  assert.equal(pair([1612,1623]).item,6);
  assert.equal(pair([1602,1613]).item,6);
  for (const book of [[1612,2598],[1612,1613],[1612,1623,1588],[1602,1623],[1612,5154],[1612,null]])
    assert.equal(pair(book),null);
  assert.equal(pair([1612,1623],{n:1}),null);
  assert.equal(pair([1612,1623],{at:2}),null);
  assert.equal(pair([1612,1623],{low:.13}),null);
  assert.equal(pair([1612,1623],{},{value:1601}),null);
  const repeated={elapsed:240000,loadLows:[0,90000,240000],staminaDemand:{n:3,low:.2,at:240000}};
  const buffs={TryGetObjectAppraisal:()=>({...reply,spellBook:[1612,1623]})};
  assert.equal(offer(buffs,{},repeated)?.item,6);
  assert.equal(offer({...buffs,TryGetBurden:()=>104},{},repeated),null);
  assert.equal(offer(buffs,{}, {...repeated,elapsed:3600000}),null);
  assert.deepEqual(tradeRoom(h,[held,naginata,club],m).weapons.map(i=>i.guid),[6,8]);
  for (const change of [{identifySuccess:false},{guid:8},{weaponProfile:{weapon_skill:44}},
    {spellBook:[1,2]},{spellBook:null},{weaponProfile:null}])
    assert.equal(offer({TryGetObjectAppraisal:()=>({...reply,...change})}),null);
  for (const change of [{TryGetPlayerStats:()=>null},{TryGetBurden:()=>100},{TryGetObjectDescFlags:()=>0x1000000},
    {TryGetObjectBoolProperty:()=>true},{TryGetObjectStringProperty:()=>"quest"},
    {TryGetVendorProfile:vendorGuid=>({vendorGuid,buyAcceptCategories:2})},
    {TryGetObjectIntProperty:()=>0},{TryGetVendorState:vendorGuid=>({items:[],vendorGuid,buyMultiplier:0})}])
    assert.equal(offer(change),null);
  for (const change of [{wcid:0},{guid:0},{name:"Spiked Club"},{equipMask:0x100000},{value:0},
    {bonded:1},{attuned:1},{stackSize:2},{weaponSkill:44},{validLocations:0}])
    assert.equal(offer({},change),null);
  for(const change of [{magicSwap:[{}]},{headChange:{}},{loot:{}},{meleeBuild:false}])
    assert.equal(offer({},{},change),null);
  for(const training of [undefined,0,2,3]) {
    stats.skills[45].training=training;
    assert.equal(offer(),null);
  }
});

test("check observed equipment as well as skills before liquidating unused bows",()=>{
  const stats={level:23,skills:{44:{training:3},47:{training:2}}};
  const items=[{itemType:1,equipMask:0x100000}];
  assert.ok(meleeBuild(stats,items));
  assert.equal(meleeBuild(stats,[]),false);
  assert.equal(meleeBuild(stats,[...items,{equipMask:0x400000}]),false);
  stats.skills[47].training=3;
  assert.equal(meleeBuild(stats,items),false);
});

test("confirmed heavy melee loot goes to an actual buyer, heaviest first",()=>{
  const bow={wcid:363,name:"Yumi",guid:5,itemType:256,validLocations:0x400000,ammoType:1,
    value:1145,weaponSkill:47,stackSize:1};
  const heavy={...bow,wcid:30616,name:"Arbalest",guid:6,ammoType:2,value:440};
  const items=[bow,heavy], room={freeItemSlots:22,main:{free:4}};
  const m={level:28,quests:{earlyExit:true},meleeBuild:true,loot:{5:363,6:30616},elapsed:20000};
  const h={TryGetVendorState:vendorGuid=>({items:[],vendorGuid,buyMultiplier:.5}),
    TryGetPackRoom:()=>room,TryGetBurden:()=>101,TryGetObjectDescFlags:()=>0,
    TryGetVendorProfile:vendorGuid=>({vendorGuid,buyAcceptCategories:256})};
  assert.equal(tradeRoom(h,items,m).heavy,true);
  assert.ok(needsShop(items,m,tradeRoom(h,items,m)));
  assert.equal(shopOrder(h,12,items,m).item,6);
  assert.equal(shopOrder(h,12,[bow],m).item,5);
  for (const override of [{guid:9},{equipMask:1},{wcid:311},{itemType:1},{name:"Yumi of Fire"},
      {validLocations:0},{weaponSkill:44},{ammoType:2},{attuned:1},{bonded:1},{requiresBackpackSlot:true},
      {stackSize:2},{value:0}])
    assert.equal(shopOrder(h,12,[{...bow,...override}],m),null,JSON.stringify(override));
  for (const override of [{TryGetBurden:()=>100},{TryGetObjectStringProperty:()=>"quest"},
      {TryGetObjectBoolProperty:()=>true},{TryGetObjectDescFlags:()=>null},
      {TryGetObjectDescFlags:()=>0x1000000},{TryGetObjectDescFlags:()=>0x10000000},
      {TryGetVendorProfile:vendorGuid=>({vendorGuid,buyAcceptCategories:1})},
      {TryGetVendorState:vendorGuid=>({items:[],vendorGuid,buyMultiplier:0})}])
    assert.equal(shopOrder({...h,...override},12,items,m),null);
  m.meleeBuild=false;
  assert.equal(shopOrder(h,12,items,m),null);
});
