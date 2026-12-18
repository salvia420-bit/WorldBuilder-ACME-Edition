// Track real coverage independently of a particular copy of the equipment.
import { vendorLineCost } from "../../plugins/commerce_logic.js";
import { count } from "./economy.js";
import { loadAfter } from "./stamina.js";
// Only accept known requirement types. Skill and raw skill differ under
// vitae and enchantments. An invalid requirement is never a free pass.
export function meets(requirements, stats) {
  return Array.isArray(requirements) && requirements.every(([kind, id, threshold]) => {
    if (!Number.isInteger(threshold) || threshold < 0) return false;
    switch (kind) {
      case 1: return stats.skills?.[id]?.current >= threshold;
      case 2: return stats.skills?.[id]?.base >= threshold;
      case 3: return stats.attributes?.[id]?.current >= threshold;
      case 4: return stats.attributes?.[id]?.base >= threshold;
      case 7: return stats.level >= threshold;
      case 8: return stats.skills?.[id]?.training >= threshold;
      default: return false;
    }
  });
}

// ACE tests clothing priority. Both boots (0x180) and shoes (0x100)
// cover the foot alone and can coexist with long trousers (0xc4).
export const slot=mask=>mask===0x180 ? 0x100 : mask===0xe || mask===0x1e ? 0x1a : mask===0x44 ? 0xc4:mask;
const shield=0x200000;
const locations=[1,0x20,0x100,0x200,0x400,0x800,0x1000,0x2000,0x4000,shield];
const covers=i=>[2,4].includes(i.itemType) ? slot(i.equipMask || i.validLocations) : 0;
const fits=(row,i)=>row && row.wcid===i.wcid && row.name===i.name &&
  row.validLocations===i.validLocations && row.itemType===i.itemType && row.armor>0;

// Two settled surveys prevent a reconnect, casting swap, split suit or
// ordinary upgrade from turning into an errand. Keep the last good AL per
// body part so a starter piece can protect it while seeking better loot.
export function surveyArmor(c,items,known) {
  const {memory:m,now,stats}=c;
  if (m.pending || m.headChange || m.magicSwap || m.recoveringSince!=null ||
      !(stats.vitals?.[1]?.current>0) || !items.some(i=>i.equipMask===0x100000)) return;
  const worn=items.filter(i=>i.equipMask && (covers(i)&0x207f21));
  const spares=[];
  let examining=0;
  for (const i of items) {
    const mask=covers(i),a=known.get(i.guid);
    if (!a) examining|=mask&0x207f21;
    if (i.equipMask || !(mask>0 && !(mask&~0x207f21)) ||
        !fits(a,i) || !meets(a.requirements,stats) || m.cooldown["upgrade:"+i.guid]>now) continue;
    spares.push({i,a,mask});
  }
  const state=m.armor ??= {best:{},need:0,bare:0};
  state.examining=examining;
  let need=0,bare=0,shop=0;
  const keep={};
  for (const bit of locations) {
    const i=worn.find(p=>covers(p)&bit),a=i && known.get(i.guid);
    if (i && !fits(a,i)) {
      // The occupied location may still be awaiting an appraisal.
      need|=state.need&bit;
      continue;
    }
    const al=i ? a.armor:0;
    const best=Math.max(state.best[bit] || 0,al);
    if (!best) continue;
    state.best[bit]=best;
    if (al<.75*best) need|=bit;
    if (!i) bare|=bit;
    const cut=i ? covers(i):bit;
    // A spare legging cannot replace a single greave while the other
    // leg slot is occupied. Keep only pieces that can actually fit.
    const usable=spares.filter(p=>(p.mask&bit) && !(p.mask&~cut));
    if (al<Math.min(60,best) && (!i || bit!==shield && cut===bit && !a.spells) &&
        !usable.some(p=>p.a.armor>al)) shop|=bit;
    if (m.level<34 && !(need&bit)) continue;
    let choice,score=0;
    for (const p of usable) {
      const n=locations.filter(b=>p.mask&b).length;
      if (!(p.a.armor>=.5*best && p.a.burden>0 && p.a.burden<=700*n)) continue;
      const value=p.a.armor/(1+p.a.burden/(900*n));
      if (value>score) { choice=p.i; score=value; }
    }
    if (choice) keep[choice.guid]=choice.wcid;
  }
  state.keep=keep;
  if (state.bare!==bare || state.need!==need) {
    if (state.check?.bare!==bare || state.check.need!==need) {
      state.check={bare,need,at:now};
      return;
    }
    if (now-state.check.at<1000) return;
    c.emit("armor-coverage",{lost:bare&~state.bare,covered:state.bare&~bare,
      restored:state.need&~need,need,bare,shop});
  }
  delete state.check;
  Object.assign(state,{need,bare,shop:shop&need,at:now});
}

// ACE world stock, one location per piece. The server omits armor
// level and burden from vendor rows. Only match unlimited, ordinary
// stock with the exact template name, base value and item type.
const stock=new Map([
  [45,"Leather Cap",1,130,100,1100],[46,"Metal Cap",1,140,120,73],
  [85,"Chainmail Coif",1,140,140,1200],
  [55,"Chainmail Gauntlets",32,140,450,1210],[56,"Leather Gauntlets",32,130,270,1100],
  [115,"Leather Boots",256,130,420,1100],
  [107,"Sollerets",256,150,540,653],[28625,"Diforsa Sollerets",256,150,540,653],
  [39,"Leather Breastplate",512,90,420,1400],[42,"Studded Leather Breastplate",512,90,675,1450],
  [414,"Chainmail Breastplate",512,100,932,1500],
  [60,"Leather Girth",1024,90,270,1350],[63,"Studded Leather Girth",1024,90,350,160],
  [415,"Chainmail Girth",1024,100,466,1350],
  [86,"Leather Pauldrons",2048,90,420,1250],[89,"Studded Leather Pauldrons",2048,90,350,110],
  [416,"Chainmail Pauldrons",2048,100,400,1200],
  [36,"Leather Bracers",4096,90,270,1100],[38,"Studded Leather Bracers",4096,90,330,110],
  [413,"Chainmail Bracers",4096,100,300,1280],
  [108,"Chainmail Tassets",8192,100,280,1275],[109,"Leather Tassets",8192,90,420,1100],
  [112,"Studded Leather Tassets",8192,90,450,110],
  [65,"Leather Greaves",16384,90,420,1200],[68,"Studded Leather Greaves",16384,90,450,110],
  [2605,"Chainmail Greaves",16384,100,280,1400],
  [44,"Buckler",shield,10,420,1100],[91,"Kite Shield",shield,20,690,120],
  [25637,"Leather Bracers",4096,90,270,30],[25638,"Leather Vest",512,90,420,80],
  [25642,"Leather Gauntlets",32,130,270,30],[25643,"Leather Girth",1024,90,270,50],
  [25644,"Leather Greaves",16384,90,420,30],[25648,"Leather Pauldrons",2048,90,420,30],
  [25652,"Leather Tassets",8192,90,420,30],[25661,"Leather Boots",256,90,420,70]
].map(([id,name,bit,al,weight,value])=>[id,{name,bit,al,weight,value}]));

// A pending boot appraisal can hold a boot purchase, but should not
// send a pilot with bare arms past the blacksmith. Older checkpoints
// only recorded a boolean. Wait for the first survey in that case.
function ready(c,room) {
  const {memory:m,now}=c,s=m.armor;
  return s?.need && !s.check && s.examining!==true && s.at<=now && now-s.at<=4500 &&
    !m.pending && !m.headChange && !m.magicSwap && m.recoveringSince==null &&
    room?.main?.free>=2 && room.freeItemSlots>=3 ? s.need&~s.examining : 0;
}

// Allow a targeted pickup past the ordinary loot stop, never past
// the kit reserve or the safe carrying limit. Check the live pack
// again because several items may come from one open corpse.
export function armorRoom(c) {
  const h=c.bot.host;
  return c.memory.armor?.need && c.kitUses>=6 && !!ready(c,h.TryGetPackRoomCached?.()) &&
    !c.memory.withdrawing && !c.memory.fatigue && loadAfter(c,100)<=98;
}

export function armorPickup(c,id) {
  if (!armorRoom(c)) return false;
  const h=c.bot.host,a=h.TryGetObjectAppraisal?.(id),s=c.memory.armor;
  if (!a?.identifySuccess || a.guid!==id || !h.TryGetObjectIntProperty) return false;
  const prop=k=>h.TryGetObjectIntProperty(id,k),mask=slot(prop(9)),al=prop(28),weight=prop(5);
  if (![2,4].includes(prop(1)) || !(mask && !(mask&~s.need) && !(mask&s.examining) && al>0 && weight>0 &&
      loadAfter(c,weight)<=98) || !meets(wieldRequirements(prop),c.stats)) return false;
  const items=h.TryGetPlayerInventory?.();
  return !!items?.length && !items.some(p=>!p.equipMask && covers(p)===mask &&
    h.TryGetObjectIntProperty(p.guid,28)>=al) && locations.every(bit=>
      !(bit&mask) || (bit&s.bare) || al>=.75*s.best[bit]);
}

export function wieldRequirements(prop) {
  return [158,270,273,276].filter(k=>prop(k)).map(k=>[prop(k),prop(k+1),prop(k+2)]);
}

// Only spend part of the supply reserve to cover a bare location.
// Keep enough for a refill of elixirs, kits and casting components.
function reserve(c,mask) {
  if (mask&c.memory.armor.bare && c.kitUses>=12) {
    const s=c.routeStock?.();
    if (s?.elixirs>=3 && s.active>=3 && s.tapers>=3) return 2500;
  }
  return 4000;
}

export function armorMarket(c,room,site,p,metres,coins) {
  const {memory:m,now}=c;
  let mask=ready(c,room)&m.armor?.shop;
  const quoted=site?.armorAt<=now && now-site.armorAt<900000;
  if (quoted) mask&=site.armorStock;
  if (!(mask && metres<=180 && coins>=reserve(c,mask)+200 &&
      loadAfter(c,100)<=98 && !site?.blocked)) return false;
  if (quoted) return true;
  return /\b(?:armou?rer|blacksmith)\b/i.test(p.name) ||
    metres<=100 && /\bshopkeep(?:er)?\b/i.test(p.name);
}

export function armorOrder(c,vendor,items,room,key) {
  const {memory:m,bot:{host:h},now}=c;
  const mask=ready(c,room)&m.armor?.shop;
  if (!(mask && vendor?.vendorGuid &&
      vendor.sellMultiplier>0 && vendor.sellMultiplier<=1.900001 &&
      key.startsWith("shop:"+h.TryGetObjectWcid?.(vendor.vendorGuid)+":") &&
      !h.TryGetObjectDataIdProperty?.(vendor.vendorGuid,57)) || m.cooldown[key]>now) return;
  const coins=count(items,273);
  let offered=0,best;
  for (const i of vendor.items) {
    const r=stock.get(i.wcid);
    if (!r || !i.itemGuid || i.name!==r.name || i.itemType!==2 || i.value!==r.value ||
        i.packSlot || i.stackSize!==1 || ![-1,0].includes(i.supply)) continue;
    offered|=r.bit;
    if (!(r.bit&mask) || items.some(p=>p.wcid===i.wcid ||
        p.equipMask && (covers(p)&r.bit&m.armor.bare))) continue;
    const quoted=vendorLineCost(i,vendor,1),projected=loadAfter(c,r.weight);
    if (!(quoted>0 && quoted+reserve(c,r.bit)<=coins && projected<=98)) continue;
    const score=(m.armor.bare&r.bit ? 200:0)+r.al-r.weight/15-quoted/200;
    if (!best || score>best.score) best={score,order:{kind:"buy",guid:vendor.vendorGuid,
      item:i.itemGuid,amount:1,wcid:i.wcid,armor:r.bit,coins,before:0,quoted,projected:Math.ceil(projected)}};
  }
  const site=m.markets?.[key];
  if (site) Object.assign(site,{armorStock:offered,armorAt:now});
  return best?.order;
}
