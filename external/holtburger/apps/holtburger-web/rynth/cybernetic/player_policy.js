// Only the protocol's property, category and equip-slot enums belong here.
// Template numbers, names, prices and level bands are observations.
import { meets, wieldRequirements } from "./armor.js";
import { priceRanks } from "./player_growth.js";
import { vendorPurchasePrice, vendorSaleCredit } from "../../plugins/commerce_logic.js";

export function fraction(vital) {
  return vital?.max > 0 && vital.current >= 0 && vital.current <= vital.max ? vital.current / vital.max : 0;
}

export function hostile(flags, type) {
  return Number.isInteger(flags) && (flags & 0x10) !== 0 && !(flags & (8|0x200|0x1000|0x40000)) && type === 16;
}

// Risky probes are short, close, solitary, and require a way back.
// A disappearing level never licenses an otherwise unsafe pull.
export function engage(p, {hp, stamina, level, crowd, retreat, escaping, ready, defended, probing, waiting, challenge, continuing}) {
  if (!ready || escaping || !p || p.kind !== "creature" || !(p.distance >= 0) ||
      !hostile(p.flags,p.type) || hp < .5 || stamina < .18) return false;
  if (defended && p.distance < 5) return true;
  if (p.avoid || hp < .72 || stamina < .4 || crowd > 2 && !continuing || !(level > 0)) return false;
  if (p.level > 0) return (p.level <= Math.max(level + 1, level * 1.2) ||
    p.level===challenge && p.level<=2.5*level) && p.distance <= 24;
  return !!(retreat && !waiting && crowd === 1 && hp >= (probing ? .8 : .92) &&
    stamina >= (probing ? .55 : .75) && p.distance <= 7);
}

export function advance(stats, weaponSkill, blocked, demand={},returns,upkeep={}) {
  const choices = [];
  const learned=Object.keys({...upkeep,...demand}).filter(k=>/^skills:\d+$/.test(k) && (demand[k]>0 || upkeep[k]>0))
    .map(k=>Number(k.slice(7)));
  const pools=demand["vitals:5"]>0?[1,3,5]:[1,3];
  for (const [group, ids] of [["vitals",pools],["attributes",[2,1,4,3]],
                             ["skills",[weaponSkill,21,...learned]]]) {
    for (const id of new Set(ids)) {
      const row = stats[group]?.[id], key = group+":"+id;
      if (!row || (group === "skills" && !(row.training >= 2)) || !Number.isInteger(row.ranks) ||
          !(Number.isSafeInteger(row.nextCost) && row.nextCost > 0) ||
          blocked(key)) continue;
      const weight = group === "vitals" && id === 1 ? 3 : group === "skills" && id === weaponSkill ? 2 :
        upkeep[key]>0 && !demand[key] ? Math.max(.25,Math.min(1,upkeep[key])) :
        Math.max(1,Math.min(2,demand[key] || 1));
      choices.push({group,id,key,before:row.ranks,cost:row.nextCost,score:row.nextCost/weight,
        ...(demand[key]>0 && {basis:"practice"})});
    }
  }
  priceRanks(choices,stats,returns,blocked);
  // Compare before checking the balance. Filtering first spends every
  // small payout on the cheapest rank and can starve health and weapon
  // training. Recheck the live sheet before each purchase.
  const first=choices.sort((a,b)=>a.score-b.score)[0];
  return first && Number.isSafeInteger(stats.unspentXp) && first.cost<=stats.unspentXp ? first : undefined;
}

// Appraisals can spell out a property instead of using its numeric key.
// The client exposes four triples of requirement, skill and threshold.
const wearFields=new Map([158,270,273,276].flatMap((base,i)=>
  ["WieldRequirements","WieldSkillType","WieldDifficulty"].map((name,j)=>
    [base+j,name+(i?String(i+1):"")])));

export function inspectItem(h, item) {
  return inspectSnapshot(h,item,h.TryGetObjectAppraisal(item.guid));
}

// A failed identification can replace the reply without advancing
// GetLastIdTime. Compare the current wire text on every survey. Only
// decoding is shared, never the inventory row or live property checks.
export function packInspector(h) {
  if (!h.has?.("GetObjectAppraisal") || typeof h.call!=="function")
    return item=>inspectItem(h,item);
  const decoded=new Map();
  return item=>{
    const guid=item.guid, raw=h.call("GetObjectAppraisal",guid);
    const old=decoded.get(guid);
    if (old && old.raw===raw) return inspectSnapshot(h,item,old.reply);
    decoded.delete(guid);
    if (typeof raw!=="string" || !raw) return;
    let reply;
    try { reply=JSON.parse(raw); } catch { return; }
    if (reply?.identifySuccess && reply.guid===guid && raw.length<=2048) {
      if (decoded.size>=160) decoded.delete(decoded.keys().next().value);
      decoded.set(guid,{raw,reply});
    }
    return inspectSnapshot(h,item,reply);
  };
}

function inspectSnapshot(h,item,a) {
  const guid=item.guid;
  if (!a?.identifySuccess || a.guid !== guid) return;
  const props = a.properties || {};
  const prop = (id,name=wearFields.get(id)) => props.ints?.[name] ?? props.ints?.[id] ?? h.TryGetObjectIntProperty(guid,id);
  const flags = h.TryGetObjectDescFlags(guid);
  const protectedItem = !!(item.attuned || item.bonded || prop(114,"Attuned") || prop(33,"Bonded") ||
    flags & 0x11000000 || props.bools?.Retained || props.bools?.[91] || h.TryGetObjectBoolProperty?.(guid,91) ||
    ["Quest","QuestRestriction","Inscription",33,37,7].some(k=>props.strings?.[k] ||
      typeof k==="number" && h.TryGetObjectStringProperty?.(guid,k)) ||
    a.spellBook?.length || prop(188) || prop(257) || prop(259));
  const booster = prop(89,"BoosterEnum"), boost = prop(90,"BoostValue");
  // Charges change in the inventory before an old appraisal is replaced.
  const live=h.TryGetObjectIntProperty(guid,92), snapshot=prop(92,"Structure");
  const charges=Number.isInteger(live) && live>=0 ? Math.min(live,snapshot ?? live) : snapshot;
  const kit = props.floats?.HealkitMod ?? props.floats?.[100] ?? h.TryGetObjectDoubleProperty?.(guid,100);
  const weapon = a.weaponProfile;
  const lesson=item.itemType===0x2000 && (props.dids?.Spell ?? props.dids?.[28] ??
    h.TryGetObjectDataIdProperty?.(guid,28));
  const conversion=props.floats?.ManaConversionMod ?? props.floats?.[144];
  // A healer's boost is a skill modifier. Use the disclosed vital and
  // the remaining charges, even if the object also carries a food flag.
  // Keep the ordinary healer default on clients that omit the vital.
  let role;
  if (!protectedItem && kit>0) {
    if (Number.isFinite(kit) && Number.isSafeInteger(charges) && charges>0) {
      if (booster==null || booster===0 || booster===1 || booster===2) role="kit";
      else if (booster===3 || booster===4) role="stamina";
    }
  } else if (!protectedItem && (flags & 0x8000 || item.itemType===32) && boost>0) {
    if (booster===2) role="health";
    else if (booster===4) role="stamina";
  }
  return { ...item, flags, protectedItem, role, boost, charges, targetedKit:!!role && kit>0,
    validLocations:item.validLocations || prop(9,"ValidLocations"),
    requirements:wieldRequirements(prop), armor:prop(28,"ArmorLevel"),
    ...(Number.isFinite(conversion) && {conversion}),
    ...(Number.isSafeInteger(lesson) && lesson>0 && lesson<=0x7fffffff && {lesson}),
    skill:weapon?.weapon_skill || prop(48,"WeaponSkill") || item.weaponSkill,
    damage:weapon?.damage, variance:weapon?.damage_variance };
}

const wearMask=row=>row.itemType===1 ? 0x100000 : row.validLocations;

export function upgrade(items, known, stats, blocked) {
  const choices = [];
  const score = item => {
    if (!item) return 0;
    if (item.itemType === 1) {
      if (!(item.validLocations & 0x100000) || !(stats.skills?.[item.skill]?.training >= 2) ||
          !(item.damage > 0 && item.variance >= 0 && item.variance <= 1)) return 0;
      return item.damage * (1-item.variance/2);
    }
    return [2,4].includes(item.itemType) && item.armor > 0 ? item.armor : 0;
  };
  for (const item of items) {
    const row = known.get(item.guid);
    if (item.equipMask || !row || !score(row) || blocked("equip:"+item.guid) ||
        !meets(row.requirements,stats)) continue;
    const mask = wearMask(row);
    if (!mask || mask & ~0x307f21 || blocked("wear:"+mask)) continue;
    const worn = items.filter(i=>i.equipMask & mask);
    if (worn.length && (worn.length !== 1 || worn[0].equipMask !== mask)) continue;
    // A protected armor candidate cannot take part in an occupied-slot
    // exchange. Do not let it hide a usable find or consume the slot retry.
    if (worn.length && row.protectedItem && [2,4].includes(row.itemType)) continue;
    const old = known.get(worn[0]?.guid);
    if (worn.length && (!score(old) || old.protectedItem || old.itemType !== item.itemType ||
        score(row) <= score(old)*1.1)) continue;
    choices.push({guid:item.guid,mask,gain:score(row)-score(old)});
  }
  return choices.sort((a,b)=>b.gain-a.gain)[0];
}

// The same appraisal and wear checks apply on the ground and in the pack.
// Leave space for requests and recovery. Never discard anything to make room.
export const roomForDrops=free=>free>8;
// The category and the public description use different bit fields.
// Food and healer flags can prompt an appraisal in any ordinary category.
export const supplyFlags=0x18000;
function needSupply(known,role) {
  let supply=0;
  for (const stock of known.values()) if (stock.role===role)
    supply+=role==="kit" || stock.targetedKit ? stock.charges : stock.stackSize || 1;
  return supply<(role==="kit"?12:4);
}
export function ordinaryDrop(h,guid,items,known,stats,free,kitTypes) {
  const type=h.TryGetObjectIntProperty(guid,1);
  const wcid=h.TryGetObjectWcid(guid);
  if (!roomForDrops(free) || !wcid || !(type>0)) return "skip";
  const flagged=h.TryGetObjectDescFlags(guid)&supplyFlags || kitTypes?.includes(wcid);
  if (!flagged && ![1,2,4,32,64,128,0x400000].includes(type)) return "skip";
  const same=items.filter(i=>i.wcid===wcid);
  if (type===64) {
    const size=h.TryGetObjectIntProperty(guid,12);
    return same.length<2 || size>0 && same.some(i=>i.maxStackSize-i.stackSize>=size) ? "pickup":"skip";
  }
  const gear=[1,2,4].includes(type);
  if (gear && free<=12) return "skip";
  if (type===128 && !flagged) {
    // Novel miscellaneous items can establish a source. Stop taking
    // samples once there are two, or when pack space is at a premium.
    return free>48 && same.length<2?"pickup":"skip";
  }
  const row=inspectItem(h,{guid,wcid,itemType:type,equipMask:0});
  if (!row) return "pending";
  if (gear) {
    const candidates=new Map(known);
    candidates.set(guid,row);
    // Compare this find only with spares for the same location. A large
    // armor gain elsewhere cannot disqualify a weapon or another slot.
    // Keep every worn piece in the check for conflicts and protected gear.
    const mask=wearMask(row);
    const competing=items.filter(i=>i.equipMask || wearMask(known.get(i.guid) || i)===mask);
    const next=upgrade([...competing,row],candidates,stats,()=>false);
    return next?.guid===guid?"pickup":"skip";
  }
  return row.role && needSupply(known,row.role)?"pickup":"skip";
}

export function balance(h, items, currency) {
  if (currency) return items.filter(i=>i.wcid===currency).reduce((n,i)=>n+i.stackSize,0);
  const value = h.TryGetObjectIntProperty(h.GetPlayerId(),20);
  if (Number.isSafeInteger(value) && value >= 0) return value;
  const coins = items.filter(i=>i.itemType===64);
  if (new Set(coins.map(i=>i.wcid)).size!==1 || coins.some(i=>!(i.value>0))) return;
  return coins.reduce((n,i)=>n+i.value,0);
}

// Limit exposure to a single unit, keep a reserve and stop trading on a
// discrepant receipt. The next session must open the vendor again.
export function trade(vendor, profile, items, known, loot, money, offers, free) {
  if (!Number.isSafeInteger(money) || money<0 || !vendor || vendor.alternateCurrencyWcid == null) return;
  const currency = vendor.alternateCurrencyWcid;
  let purchase;
  for (const i of vendor.items) {
    const row = offers.get(i.itemGuid);
    if (!row?.role || row.protectedItem || row.wcid!==i.wcid || !i.wcid || i.wcid===currency || !i.itemGuid ||
        !needSupply(known,row.role) || ((row.role==="kit" || row.targetedKit) && !(row.charges>0)) ||
        !(vendor.sellMultiplier>0 && i.value>0 && free>4) || i.stackSize!==1) continue;
    const cost = vendorPurchasePrice(i,vendor,1);
    const count = items.filter(x=>x.wcid===i.wcid).reduce((n,x)=>n+x.stackSize,0);
    if (Number.isSafeInteger(cost) && cost>0 && cost<=money/5 && count<2) {
      const order={kind:"buy",item:i.itemGuid,wcid:i.wcid,currency,money,cost,count};
      if (row.role==="kit") return order;
      purchase ??= order;
    }
  }
  if (purchase) return purchase;
  if (currency || !(vendor.buyMultiplier>0) || !profile || profile.vendorGuid!==vendor.vendorGuid) return;
  for (const item of items) {
    const row = known.get(item.guid);
    if (!loot.has(item.guid) || !row || row.protectedItem || row.flags == null || item.equipMask ||
        item.stackSize!==1 || ![1,2,4].includes(item.itemType) || !(item.value>0) ||
        !(item.itemType & profile.buyAcceptCategories) || !(item.value >= profile.minValue && item.value <= profile.maxValue) ||
        !items.some(i=>i.equipMask && i.itemType===item.itemType && i.wcid===item.wcid &&
          i.validLocations===item.validLocations && (item.itemType===1 ?
          known.get(i.guid)?.damage>=row.damage : known.get(i.guid)?.armor>=row.armor))) continue;
    const credit = vendorSaleCredit(item,vendor,1);
    if (Number.isSafeInteger(credit) && credit>0)
      return {kind:"sell",item:item.guid,wcid:item.wcid,currency,money,cost:-credit,count:1};
  }
}

// Reclaim one occupied slot without throwing anything away. Only compare
// partial stacks observed in this inventory, never gear, packs or scrolls.
// Track the smallest main stack too. A smaller side stack can otherwise
// hide a main stack that fits when a third stack turns up.
export function partialStack(i) {
  return !!(i.guid && i.wcid && [32,64,128,0x100,0x1000].includes(i.itemType) &&
    !i.attuned && !i.bonded && !i.equipMask && !i.requiresBackpackSlot && !i.itemsCapacity &&
    Number.isSafeInteger(i.stackSize) && i.stackSize>0 && Number.isSafeInteger(i.maxStackSize) &&
    i.stackSize<i.maxStackSize && i.maxStackSize<=0x7fffffff);
}

export function stackPlan(items,known,free,wanted,blocked) {
  if (!Number.isSafeInteger(free) || free<0 || free>12) return;
  const smallest=new Map();
  let fallback;
  for (const i of items) {
    if (!partialStack(i)) continue;
    const a=known.get(i.guid);
    if (!a || a.wcid!==i.wcid || a.guid!==i.guid || a.flags==null || a.protectedItem ||
        a.role==="kit" || a.targetedKit || a.lesson || wanted(i.wcid) || blocked("merge:"+i.wcid)) continue;
    const group=[i.wcid,i.itemType,i.maxStackSize,a.flags,a.role,a.boost].join("/");
    let pair=smallest.get(group);
    if (!pair) smallest.set(group,pair={});
    const other=i.containerId && pair.main && pair.main.stackSize+i.stackSize<=i.maxStackSize ?
      pair.main : pair.any;
    if (!pair.any || i.stackSize<pair.any.stackSize) pair.any=i;
    if (!i.containerId && (!pair.main || i.stackSize<pair.main.stackSize)) pair.main=i;
    if (!other || i.guid===other.guid || i.stackSize+other.stackSize>i.maxStackSize) continue;
    // Keep looking if this would only free a side-pack slot. The main
    // pack also needs space for equipping tools and restoring gear.
    const [src,dst]=i.containerId && !other.containerId || !!i.containerId===!!other.containerId &&
      other.stackSize<i.stackSize ? [other,i]:[i,other];
    if (src.containerId && fallback) continue;
    const order={kind:"merge",key:"merge:"+src.wcid,wcid:src.wcid,itemType:src.itemType,
      src:src.guid,dst:dst.guid,amount:src.stackSize,dstSize:dst.stackSize};
    if (!src.containerId) return order;
    fallback=order;
  }
  return fallback;
}

export function receipt(order, items, known, stats, money) {
  switch (order.kind) {
    case "merge":
      return !order.interrupted && !order.refused && !items.some(i=>i.guid===order.src) &&
        items.some(i=>i.guid===order.dst && i.wcid===order.wcid && i.itemType===order.itemType &&
          i.stackSize===order.dstSize+order.amount);
    case "raise": return stats[order.group]?.[order.id]?.ranks > order.before;
    case "repack": return items.some(i=>i.guid===order.guid && i.wcid===order.wcid &&
      i.equipMask===0 && i.containerId===order.pack);
    case "unwear": return items.some(i=>i.guid===order.guid && i.wcid===order.wcid && i.equipMask===0);
    case "equip": return items.some(i=>i.guid===order.guid && (!order.wcid || i.wcid===order.wcid) &&
      (order.change ? i.equipMask===order.mask : (i.equipMask & order.mask)===order.mask));
    case "heal": {
      if (order.refused || order.interrupted || order.errorCode) return false;
      const item = items.find(i=>i.guid===order.item);
      if (order.kit && order.toolWcid) {
        const row=known.get(order.item);
        const used=!item ? order.count===1 :
          item.wcid===order.toolWcid && row?.wcid===order.toolWcid &&
          row.charges===order.count-1 && (row.charges===0 ||
            row.targetedKit && row.role===(order.vital===3?"stamina":"kit"));
        return used && stats.vitals[order.vital]?.current>order.before;
      }
      const used = !item || (order.kit ? known.get(order.item)?.charges : item.stackSize)<order.count;
      return used && stats.vitals[order.vital]?.current>order.before;
    }
    case "buy":
    case "sell": {
      const changed = order.kind==="buy" ?
        items.filter(i=>i.wcid===order.wcid).reduce((n,i)=>n+i.stackSize,0)===order.count+1 :
        !items.some(i=>i.guid===order.item);
      return changed && money===order.money-order.cost;
    }
    default: return false;
  }
}
