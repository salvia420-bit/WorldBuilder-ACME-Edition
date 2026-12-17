import test from "node:test";
import assert from "node:assert/strict";
import {keepLight,meleeBuild,tradeRoom,shopOrder,needsShop} from "../rynth/cybernetic/economy.js";

test("pause before 100% without oscillating or requiring a kit",()=>{
  const m={quests:{earlyExit:true}};
  for (const [percent,paused] of [[97,false],[98,true],[145,true],[97,true],[93,true],[92,false],[97,false]]) {
    m.limitLoot=keepLight(m,percent);
    assert.equal(m.limitLoot,paused);
  }
  m.quests.earlyExit=false;
  assert.equal(keepLight(m,130),false);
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
