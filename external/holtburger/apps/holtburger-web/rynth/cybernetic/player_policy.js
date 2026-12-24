// Only the protocol's property, category and equip-slot enums belong here.
// Template numbers, names, prices and level bands are observations.
import { meets, wieldRequirements } from "./armor.js";
import { priceRanks } from "./player_growth.js";
import { addsCoverage, meanDamage, lightEnough } from "./player_weapons.js";
import { vendorPurchasePrice, vendorSaleCredit } from "../../plugins/commerce_logic.js";

export function fraction(vital) {
  return vital?.max > 0 && vital.current >= 0 && vital.current <= vital.max ? vital.current / vital.max : 0;
}

export function hostile(flags, type) {
  return Number.isInteger(flags) && (flags & 0x10) !== 0 && !(flags & (8|0x200|0x1000|0x40000)) && type === 16;
}

export const engagementRange=24;
// Risky probes are short, close, solitary, and require a way back.
// A disappearing level never licenses an otherwise unsafe pull.
export function engage(p, {hp, stamina, level, crowd, retreat, escaping, ready, defended, probing, waiting, challenge, continuing}) {
  if (!ready || escaping || !p || p.kind !== "creature" || !(p.distance >= 0) ||
      !hostile(p.flags,p.type) || hp < .5 || stamina < .18) return false;
  if (defended && p.distance < 5) return true;
  if (p.avoid || hp < .72 || stamina < .4 || crowd > 2 && !continuing || !(level > 0)) return false;
  if (p.level > 0) return (p.level <= Math.max(level + 1, level * 1.2) ||
    p.level===challenge && p.level<=2.5*level) && p.distance <= engagementRange;
  return !!(retreat && !waiting && crowd === 1 && hp >= (probing ? .8 : .92) &&
    stamina >= (probing ? .55 : .75) && p.distance <= 7);
}

export const healingSkill=21;
export function advance(stats, weaponSkill, blocked, demand={},returns,upkeep={},values={}) {
  const choices = [];
  const learned=Object.keys({...upkeep,...demand}).filter(k=>/^skills:\d+$/.test(k) && (demand[k]>0 || upkeep[k]>0))
    .map(k=>Number(k.slice(7)));
  const pools=demand["vitals:5"]>0?[1,3,5]:[1,3];
  for (const [group, ids] of [["vitals",pools],["attributes",[2,1,4,3]],
                             ["skills",[weaponSkill,healingSkill,...learned]]]) {
    for (const id of new Set(ids)) {
      const row = stats[group]?.[id], key = group+":"+id;
      if (!row || (group === "skills" && !(row.training >= 2)) || !Number.isInteger(row.ranks) ||
          !(Number.isSafeInteger(row.nextCost) && row.nextCost > 0) ||
          blocked(key)) continue;
      const weight = group === "vitals" && id === 1 ? 3 : group === "skills" && id === weaponSkill ? 2 :
        upkeep[key]>0 && !demand[key] ? Math.max(.25,Math.min(1,upkeep[key])) :
        Math.max(1,Math.min(2,demand[key] || 1));
      const value=group==="skills" && values[key];
      const factor=Number.isFinite(value?.weight) ? Math.max(.75,Math.min(1.25,value.weight)) : 1;
      choices.push({group,id,key,before:row.ranks,cost:row.nextCost,score:row.nextCost/(weight*factor),
        ...(factor!==1 && {returnWeight:Math.round(10000*factor)}),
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

export function inspectItem(h, item, reply=h.TryGetObjectAppraisal(item.guid)) {
  return inspectSnapshot(h,item,reply);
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
  if (!a?.identifySuccess || a.guid !== item.guid) return;
  if (item.itemType===0x1000) {
    const p=a.properties?.ints;
    if (a.wcid!=null && a.wcid!==item.wcid || a.name!=null && item.name && a.name!==item.name ||
        (p?.ItemType ?? p?.[1] ?? item.itemType)!==item.itemType ||
        item.itemGuid && ((p?.Value ?? p?.[19] ?? item.value)!==item.value ||
          (p?.StackSize ?? p?.[12] ?? 1)!==1)) return;
  }
  return itemProperties(h,item,a);
}

// Stock is held separately from entities. Its identify reply is folded
// into the open vendor's inspection, not the entity appraisal cache.
// The public listing has no UnlimitedUse bit. Only a successful merge
// supplies a boolean (including the ordinary false default).
function stockView(h,item,pack=false) {
  if (!item.name || !!item.packSlot!==pack || !h.s?.liveInspection) return;
  try {
    const raw=h.s.liveInspection(item.itemGuid,true);
    if (typeof raw!=="string" || !raw || raw.length>32768) return;
    const a=JSON.parse(raw), v=a?.inspection, props=a?.properties;
    if (a?.reason || a?.wcid!==item.wcid || a.name!==item.name ||
        v?.kind!=="item" || v.guid!==item.itemGuid || v.name!==item.name ||
        !Array.isArray(a.spellBook) || !props?.ints || !props.bools) return;
    const i=props.ints;
    if ((i.ItemType ?? i[1] ?? item.itemType)!==item.itemType ||
        (i.Value ?? i[19])!==item.value || (i.StackSize ?? i[12] ?? 1)!==1) return;
    return a;
  } catch { return; }
}
const merged=a=>a?.properties.bools.UnlimitedUse ?? a?.properties.bools[63];
// Numeric and named property keys can occur together after a merge.
// A disagreement disqualifies a quote even if the preferred key fits.
const agrees=(p,key,id,value)=>(p?.[key]==null || p[key]===value) && (p?.[id]==null || p[id]===value);
// Never combine a stock reply with properties for an unrelated entity
// or a different listing, even if they share a template or a label.
export function stockInspector(h) {
  const asked=new Map();
  function ask(item,request,pack=false) {
    const id=item.itemGuid;
    if (pack && (item.packSlot!==true || asked.size>=24)) return false;
    const before=asked.size<24 && stockView(h,item,pack);
    if (!request(id)) return false;
    const pending=!!before && merged(before)==null;
    if (pack || pending)
      asked.set(id,{wcid:item.wcid,name:item.name,value:item.value,type:item.itemType,next:0,pack,pending,
        ...(pack && item.itemType===512 && before && {initial:before.properties.ints})});
    return true;
  }
  function read(item,now) {
    const guid=item.itemGuid, row={...item,guid}, reply=h.TryGetObjectAppraisal(guid);
    if (reply!=null) return inspectSnapshot(h,row,reply);
    const q=asked.get(guid);
    if (!q || q.pack || now<q.next || item.wcid!==q.wcid || item.value!==q.value || item.name!==q.name ||
        item.itemType!==q.type || item.stackSize!==1 || item.packSlot) return;
    const a=stockView(h,item);
    if (!a || merged(a)!==false) {q.next=now+500;return;}
    const result=itemProperties(undefined,row,a);
    return {...result,stockReply:true};
  }
  // Backpack-slot stock is never a consumable or a written lesson.
  // Keep the public description inside the current appraisal only.
  function packDetails(item,now) {
    const guid=item.itemGuid, q=asked.get(guid);
    if (!q?.pack || now<q.next || item.packSlot!==true || item.stackSize!==1 ||
        item.wcid!==q.wcid || item.value!==q.value || item.name!==q.name || item.itemType!==q.type) return;
    const reply=h.TryGetObjectAppraisal(guid);
    if (reply!=null && (!reply.identifySuccess || reply.guid!==guid ||
        reply.wcid!==item.wcid || reply.name!==item.name)) return;
    const a=reply ?? (q.pending && stockView(h,item,true));
    if (!a || !reply && typeof merged(a)!=="boolean") {q.next=now+500;return;}
    const {ints:i,strings:s}=a.properties || {};
    if (!i || (i.ItemType ?? i[1] ?? item.itemType)!==item.itemType ||
        (i.Value ?? i[19])!==item.value || (i.StackSize ?? i[12] ?? 1)!==1) return;
    const row=itemProperties(reply?h:undefined,{...item,guid},a);
    if (reply && row.flags==null || row.protectedItem || row.role || row.special || row.lesson ||
        row.validLocations || row.armor || row.skill || row.charges) return;
    return {s,i,row,initial:q.initial};
  }
  function readStorage(item,now) {
    if (item.itemType!==512) return;
    const details=packDetails(item,now);
    if (!details || details.row.requirements.length || details.row.boost) return;
    const {i,row}=details;
    const capacity=i.ItemsCapacity ?? i[6], others=i.ContainersCapacity ?? i[7] ?? 0;
    for (const p of [details.initial,i]) if (p && (!agrees(p,"ItemType",1,512) ||
        !agrees(p,"Value",19,item.value) || !agrees(p,"StackSize",12,1) ||
        !agrees(p,"ItemsCapacity",6,capacity) || !agrees(p,"ContainersCapacity",7,0) ||
        !agrees(p,"EncumbranceVal",5,row.weight) || p.MaxStackSize>1 || p[11]>1)) return;
    if (!(Number.isSafeInteger(capacity) && capacity>0 && capacity<=255 && others===0 &&
          Number.isSafeInteger(row.weight) && row.weight>=0)) return;
    return {capacity,weight:row.weight};
  }
  function readPack(item,now) {
    const s=packDetails(item,now)?.s;
    if (!s) return;
    const lines=[s.Use ?? s[14],s.ShortDesc ?? s[15],s.LongDesc ?? s[16]].filter(t=>t!=null);
    if (!lines.length || lines.some(t=>typeof t!=="string" || t.length>768)) return;
    return lines.join(" ");
  }
  return {ask,read,readPack,readStorage};
}

// Some identify replies list the written lesson alongside item magic,
// without a separate Spell field. A single unmarked spell is meaningful
// only when the object's own Use instruction says it teaches a spell.
function writtenSpell(h,item,a,props) {
  if (item.itemType!==0x2000 || !item.wcid || a.wcid!=null && a.wcid!==item.wcid ||
      (props.ints?.ItemType ?? props.ints?.[1] ?? item.itemType)!==item.itemType ||
      props.dids?.ProcSpell || props.dids?.[55]) return;
  const live=h?.TryGetObjectWcid?.(item.guid);
  if (live && live!==item.wcid) return;
  const book=a.spellBook;
  if (book!==undefined && (!Array.isArray(book) || book.length>1)) return;
  const explicit=props.dids?.Spell ?? props.dids?.[28];
  const observed=h?.TryGetObjectDataIdProperty?.(item.guid,28);
  const id=explicit ?? observed ?? book?.[0];
  if (!(Number.isSafeInteger(id) && id>0 && id<=0x7fffffff) ||
      book?.length && book[0]!==id || observed!=null && observed!==id ||
      props.dids?.[28]!=null && props.dids[28]!==id) return;
  if (explicit!=null || observed!=null) return id;
  const use=props.strings?.Use ?? props.strings?.[14];
  if (typeof use==="string" && use.length<=256 &&
      /^\s*(?:use|read)\b[^.!?]*\blearn\s+(?:(?:a|the|this|its|an inscribed)\s+)?spell\b/i.test(use) &&
      !/\b(no|never|not|cannot|can't|unable|instead|chance to destroy)\b/i.test(use)) return id;
}

function itemProperties(h,item,a) {
  const guid=item.guid;
  const props = a.properties || {};
  const prop = (id,name=wearFields.get(id)) => props.ints?.[name] ?? props.ints?.[id] ?? h?.TryGetObjectIntProperty(guid,id);
  const flags = h?.TryGetObjectDescFlags(guid);
  const restricted = !!(item.attuned || item.bonded || prop(114,"Attuned") || prop(33,"Bonded") ||
    flags & 0x11000000 || props.bools?.Retained || props.bools?.[91] || h?.TryGetObjectBoolProperty?.(guid,91) ||
    ["Quest","QuestRestriction","Inscription",33,37,7].some(k=>props.strings?.[k] ||
      typeof k==="number" && h?.TryGetObjectStringProperty?.(guid,k)) ||
    prop(188) || prop(257) || prop(259));
  const protectedItem=restricted || !!a.spellBook?.length;
  const booster = prop(89,"BoosterEnum"), boost = prop(90,"BoostValue");
  // Charges change in the inventory before an old appraisal is replaced.
  const live=h?.TryGetObjectIntProperty(guid,92), snapshot=prop(92,"Structure");
  const charges=Number.isInteger(live) && live>=0 ? Math.min(live,snapshot ?? live) : snapshot;
  const kit = props.floats?.HealkitMod ?? props.floats?.[100] ?? h?.TryGetObjectDoubleProperty?.(guid,100);
  const weapon = a.weaponProfile;
  const lesson=writtenSpell(h,item,a,props);
  const conversion=props.floats?.ManaConversionMod ?? props.floats?.[144];
  // A miscellaneous object must explicitly be unusable before a
  // plain duplicate can be considered for sale. Missing flags do not
  // qualify it. Do not trade magic, crafted or modified equipment.
  const inert=item.itemType===128 && prop(16,"ItemUseable")===1 && !charges && !booster &&
    !boost && !kit && !item.validLocations && !prop(9,"ValidLocations");
  const special=!!(props.dids?.Spell || props.dids?.[28] || props.ints?.RareId || props.ints?.[17] ||
    props.ints?.ItemSpellcraft || props.ints?.[106] || props.ints?.ItemMaxMana || props.ints?.[108] ||
    props.ints?.NumTimesTinkered || props.ints?.[171] || props.strings?.TinkerName || props.strings?.[39] ||
    props.strings?.CraftsmanName || props.strings?.[25] || props.strings?.ScribeName || props.strings?.[8]);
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
    ...(role && kit>0 && {multiplier:kit}),
    ...(inert && {inert:true}),...(special && {special:true}),
    validLocations:item.validLocations || prop(9,"ValidLocations"),
    requirements:wieldRequirements(prop), armor:prop(28,"ArmorLevel"),
    ...(Number.isFinite(conversion) && {conversion}),
    ...(lesson && {lesson,studyOnly:!restricted && !!a.spellBook?.length}),
    skill:weapon?.weapon_skill || prop(48,"WeaponSkill") || item.weaponSkill,
    ...(weapon && {damageType:weapon.damage_type || prop(45,"DamageType")}),
    ...((portableKinds.includes(item.itemType) || item.itemType===512) &&
      {weight:prop(5,"EncumbranceVal"),...(restricted && {restricted:true})}),
    damage:weapon?.damage, variance:weapon?.damage_variance };
}

const wearMask=row=>row.itemType===1 ? 0x100000 : row.validLocations;

export function upgrade(items, known, stats, blocked, holdHand=false) {
  const choices = [];
  const score = item => {
    if (!item) return 0;
    if (item.itemType===1) return holdHand ? 0 : meanDamage(item,stats);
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
// Pack targets count tools and doses. The remaining uses on a tool
// still matter when deciding whether to travel, fight or treat a wound.
export const supplyTarget=12;
export function countSupply(stock,row) {
  if (row.protectedItem || row.equipMask || !row.role) return;
  if (row.targetedKit) {
    if (!(Number.isSafeInteger(row.charges) && row.charges>0)) return;
    if (row.role==="kit") { stock.kits++; stock.kitUses+=row.charges; }
    else if (row.role==="stamina") stock.staminaUses+=row.charges;
    return;
  }
  const n=row.stackSize ?? 1;
  if (!(Number.isSafeInteger(n) && n>0)) return;
  if (row.role==="stamina") stock.staminaDoses+=n;
  else if (row.role==="health") stock.healthDoses+=n;
}
export function supplyStock(known) {
  const stock={kits:0,kitUses:0,staminaDoses:0,healthDoses:0,staminaUses:0};
  if (known) for (const row of known.values()) countSupply(stock,row);
  return stock;
}
export function needSupply(stock,row) {
  if (!row?.role || row.protectedItem || row.equipMask) return false;
  if (row.role==="kit") return row.targetedKit && row.charges>0 && stock.kits<supplyTarget;
  if (row.role==="stamina") return row.targetedKit ? row.charges>0 && stock.staminaUses<4 :
    stock.staminaDoses<supplyTarget;
  return row.role==="health" && stock.healthDoses<4;
}
// Keep a small assortment of light valuables above the value of
// equipment this character stands to lose. No death formula or promise
// of protection. Use inventory value for comparisons, not a vendor bid.
const portableKinds=[1,2,4,8,128,0x100,0x800,0x80000];
function exposure(items) {
  let highest=0, pieces=0;
  for (const i of items) if (i.equipMask && !i.bonded && !i.attuned &&
      Number.isSafeInteger(i.value) && i.value>0) {
    highest=Math.max(highest,i.value);
    pieces++;
  }
  return highest ? {highest,limit:Math.min(5,1+Math.ceil(Math.sqrt(pieces)))} : undefined;
}
const expensive=(value,plan)=>Number.isSafeInteger(value) && value<=0x7fffffff &&
  !!plan && value>plan.highest*1.2;
function portable(i,r,plan) {
  return !!(r && r.guid===i.guid && r.wcid===i.wcid && i.guid && i.wcid && i.itemType===r.itemType &&
    portableKinds.includes(i.itemType) && !i.equipMask && !i.bonded && !i.attuned &&
    !i.requiresBackpackSlot && !i.itemsCapacity && !i.containersCapacity &&
    i.stackSize===1 && !(i.maxStackSize>1) && r.flags!=null && !r.restricted && !r.special &&
    (r.value==null || r.value===i.value) && (r.stackSize==null || r.stackSize===1) && !(r.maxStackSize>1) &&
    !r.lesson && !r.role && !r.charges && !r.boost && Number.isSafeInteger(r.weight) &&
    r.weight>=0 && expensive(i.value,plan));
}
export function portableReserve(items,known) {
  const plan=exposure(items), keep=new Set(), types=new Set(), copies=new Set();
  if (plan) {
    const rows=items.filter(i=>portable(i,known.get(i.guid),plan));
    rows.sort((a,b)=>b.value/(1+known.get(b.guid).weight)-a.value/(1+known.get(a.guid).weight) ||
      b.value-a.value || a.guid-b.guid);
    // Keep different kinds first. Retain no more than one equivalent
    // copy when other ordinary goods could pay for supplies.
    for (const unique of [true,false]) for (const i of rows) {
      if (keep.size>=plan.limit) break;
      if (unique && types.has(i.itemType) || copies.has(i.wcid)) continue;
      keep.add(i.guid);
      copies.add(i.wcid);
      types.add(i.itemType);
    }
  }
  return keep;
}
function portableFind(h,row,items,known,plan) {
  if (!portable(row,row,plan) || !lightEnough(h,row.weight) ||
      !(60*row.weight<=h.TryGetEncumbrance?.())) return false;
  let held=0, same=0;
  for (const i of items) {
    // A previous purchase or pickup may still await appraisal. Reserve
    // space for it now. Do not turn a delayed response into extra loot.
    if (i.equipMask || !portableKinds.includes(i.itemType) || !expensive(i.value,plan) ||
        i.bonded || i.attuned || i.stackSize!==1) continue;
    const r=known.get(i.guid);
    if (r && r.wcid===i.wcid && !portable(i,r,plan)) continue;
    if (i.wcid===row.wcid || ++held>=plan.limit) return false;
    if (i.itemType===row.itemType && ++same>1) return false;
  }
  return true;
}
export function ordinaryDrop(h,guid,items,known,stats,free,kitTypes,observeSupply) {
  const type=h.TryGetObjectIntProperty(guid,1);
  const wcid=h.TryGetObjectWcid(guid);
  if (!roomForDrops(free) || !wcid || !(type>0)) return "skip";
  const flagged=h.TryGetObjectDescFlags(guid)&supplyFlags || kitTypes?.includes(wcid);
  const plan=!flagged && free>16 && portableKinds.includes(type) && exposure(items);
  const value=plan && h.TryGetObjectIntProperty(guid,19);
  const valuable=expensive(value,plan);
  if (!flagged && !valuable && ![1,2,4,32,64,128,0x400000].includes(type)) return "skip";
  const same=items.filter(i=>i.wcid===wcid);
  if (type===64) {
    const size=h.TryGetObjectIntProperty(guid,12);
    return same.length<2 || size>0 && same.some(i=>i.maxStackSize-i.stackSize>=size) ? "pickup":"skip";
  }
  const gear=[1,2,4].includes(type);
  if (gear && free<=12) return "skip";
  if (type===128 && !flagged && !valuable) {
    // Novel miscellaneous items can establish a source. Stop taking
    // samples once there are two, or when pack space is at a premium.
    return free>48 && same.length<2?"pickup":"skip";
  }
  const reply=h.TryGetObjectAppraisal(guid);
  const row=inspectItem(h,{guid,wcid,itemType:type,equipMask:0},reply);
  if (!row) return "pending";
  if (valuable) {
    const p=reply.properties?.ints;
    if (reply.wcid!=null && reply.wcid!==wcid || !agrees(p,"ItemType",1,type) ||
        !agrees(p,"Value",19,value) || !agrees(p,"StackSize",12,1) || p?.MaxStackSize>1 || p?.[11]>1 ||
        !agrees(p,"EncumbranceVal",5,h.TryGetObjectIntProperty(guid,5) ?? row.weight)) return "skip";
    const stackSize=h.TryGetObjectIntProperty(guid,12) ?? 1;
    const maxStackSize=h.TryGetObjectIntProperty(guid,11) ?? 1;
    if (portableFind(h,{...row,value,stackSize,maxStackSize},items,known,plan)) return "pickup";
  }
  if (gear) {
    if (type===1 && free>16 && lightEnough(h,row.weight) && addsCoverage(row,items,known,stats))
      return "pickup";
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
  if (row.role) observeSupply?.(row);
  return row.role && needSupply(supplyStock(known),row)?"pickup":"skip";
}

export function balance(h, items, currency) {
  if (currency) return items.filter(i=>i.wcid===currency).reduce((n,i)=>n+i.stackSize,0);
  const guid=h.GetPlayerId?.();
  const value = guid ? h.TryGetObjectIntProperty?.(guid,20) : undefined;
  if (Number.isSafeInteger(value) && value >= 0) return value;
  const coins = items.filter(i=>i.itemType===64);
  if (new Set(coins.map(i=>i.wcid)).size!==1 || coins.some(i=>!(i.value>0))) return;
  return coins.reduce((n,i)=>n+i.value,0);
}

// One verified receipt and a fresh appraisal are necessary to offer a
// spare. A remembered class, label, price or inventory position alone
// is never sale authority. Keep the last copy and all usable supplies.
export function spareItems(items,known,loot) {
  const reserve=portableReserve(items,known);
  const keep=other=>other && !other.protectedItem && !other.special && !other.role && !other.lesson &&
    !other.attuned && !other.bonded && !other.requiresBackpackSlot && !other.itemsCapacity &&
    !other.containersCapacity && !(other.maxStackSize>1);
  return items.filter(item=>{
    const row=known.get(item.guid);
    if (!loot.has(item.guid) || reserve.has(item.guid) || !keep(row) || row.flags==null || row.guid!==item.guid ||
        row.wcid!==item.wcid || !item.wcid || item.equipMask || item.stackSize!==1 ||
        ![1,2,4,128].includes(item.itemType) || !(item.value>0)) return false;
    return items.some(i=>{
      if (i.guid===item.guid || i.wcid!==item.wcid || i.itemType!==item.itemType ||
          i.validLocations!==item.validLocations) return false;
      const other=known.get(i.guid);
      if (!keep(other) || other.guid!==i.guid || other.wcid!==i.wcid) return false;
      if (item.itemType===128) return !i.equipMask && !i.validLocations && i.stackSize===1 &&
        i.value===item.value && i.name && i.name===item.name && row.flags===other.flags &&
        row.inert && other.inert && (!loot.has(i.guid) || i.guid<item.guid);
      if (!i.equipMask) return false;
      if (item.itemType===1) return row.damageType===other.damageType &&
        row.damage>0 && other.damage>=row.damage && other.skill===row.skill &&
        row.variance>=0 && other.variance<=row.variance;
      return row.armor>0 && other.armor>=row.armor;
    });
  });
}

// A backpack slot can hold other things besides a container. Require
// the actual listing to report ordinary inventory capacity and weight.
// Compare only when short on ordinary space, after any essential trade.
export function extraStorage(h,shop,v,items,money,now,due,request) {
  if (shop.storageSent || !v.vendorGuid || v.vendorGuid!==shop.guid || v.alternateCurrencyWcid!==0 ||
      !Number.isSafeInteger(money) || money<1 || !Number.isSafeInteger(shop.reserve) || shop.reserve<0 ||
      !(v.sellMultiplier>0) || !Number.isFinite(v.sellMultiplier) || !shop.inspector?.readStorage ||
      !v.items.some(i=>i.packSlot===true && i.itemType===512)) return;
  const room=h.TryGetPackRoom?.(), free=room?.freeItemSlots, left=room?.containers?.free;
  if (!(Number.isSafeInteger(free) && free>=0 && free<=16 &&
      Number.isSafeInteger(left) && left>0 && (left>1 || free<=8))) return;
  const quotes=shop.storage ??= new Map();
  let next, best, waiting=false, throttled=false;
  for (const i of v.items) {
    const {itemGuid:id,wcid}=i;
    if (!(Number.isSafeInteger(id) && id>0 && Number.isSafeInteger(wcid) && wcid>0 &&
        i.packSlot===true && i.itemType===512 && i.name && i.stackSize===1 &&
        !(i.maxStackSize>1) && Number.isSafeInteger(i.value) && i.value>0 &&
        !items.some(x=>x.guid===id))) continue;
    const cost=vendorPurchasePrice(i,v,1);
    if (!(Number.isSafeInteger(cost) && cost>0 && cost<=money/5 && money-cost>=shop.reserve)) continue;
    const q=quotes.get(id);
    if (!q) {
      if (quotes.size<4) {
        if (!due(id)) throttled=true;
        else if (!next || cost<next.cost) next={i,cost};
      }
      continue;
    }
    if (wcid!==q.wcid || cost!==q.cost || v.sellMultiplier!==q.multiplier || now<q.at ||
        v.items.some(x=>x!==i && x.itemGuid===id)) continue;
    const observed=h.TryGetObjectWcid?.(id);
    if (observed && observed!==wcid) continue;
    const size=shop.inspector.readStorage(i,now);
    if (!size) {if (now-q.at<2500) waiting=true;continue;}
    const {capacity,weight}=size;
    if (q.size && (capacity!==q.size.capacity || weight!==q.size.weight)) continue;
    q.size=size;
    if (!lightEnough(h,weight)) continue;
    const copies=items.filter(x=>x.wcid===wcid);
    if (copies.some(x=>!actualPack(x,capacity)) || copies.length>32) continue;
    if (!best || capacity>best.capacity || capacity===best.capacity && cost<best.cost)
      best={kind:"buy",item:id,wcid,money,currency:0,cost,count:copies.length,capacity,
        existing:copies.map(x=>x.guid)};
  }
  if (next && shop.until-now>2500 && shop.inspector.ask(next.i,request,true)) {
    quotes.set(next.i.itemGuid,{at:now,cost:next.cost,wcid:next.i.wcid,multiplier:v.sellMultiplier});
    shop.stats.requests++;
    shop.stats.packRequests=(shop.stats.packRequests || 0)+1;
    return {waiting:true};
  }
  if (throttled && quotes.size && now-shop.opened<5500 && shop.until-now>2500)
    return {waiting:true};
  if (waiting && shop.until-now>1500) return {waiting:true};
  if (best && !waiting) return {order:best};
}
function actualPack(i,n) {
  return Number.isSafeInteger(i.guid) && i.guid>0 && i.itemType===512 && i.stackSize===1 &&
    i.requiresBackpackSlot===true && !i.equipMask && i.containerId===0 && i.itemsCapacity===n &&
    !i.containersCapacity && !i.bonded && !i.attuned;
}

// Limit exposure to a single unit, keep a reserve and stop trading on a
// discrepant receipt. The next session must open the vendor again.
export function trade(vendor, profile, items, known, loot, money, offers, free, reserve=0, main,firstKit=false) {
  if (!Number.isSafeInteger(money) || money<0 || !vendor || vendor.alternateCurrencyWcid == null) return;
  const currency = vendor.alternateCurrencyWcid;
  const stock=supplyStock(known);
  let purchase, best=-Infinity;
  for (const i of vendor.items) {
    const row = offers.get(i.itemGuid);
    if (!row?.role || row.protectedItem || row.wcid!==i.wcid || !i.wcid || i.wcid===currency || !i.itemGuid ||
        !needSupply(stock,row) ||
        !(vendor.sellMultiplier>0 && i.value>0 && free>4) || i.stackSize!==1) continue;
    const cost = vendorPurchasePrice(i,vendor,1);
    const same=items.filter(x=>x.wcid===i.wcid);
    const count=same.reduce((n,x)=>n+x.stackSize,0);
    // A delivery can arrive before its appraisal. Wait for the new
    // item's own role and quantity before buying this type again.
    if (!Number.isSafeInteger(count) || count<0 ||
        same.some(x=>known.get(x.guid)?.wcid!==x.wcid)) continue;
    // Prefer any qualifying kit within budget. For a first tool outside
    // the usual reserve, compare quality and the total cash needed.
    const within=cost<=money/5 && money-cost>=reserve;
    const essential=!within && firstKit && currency===0 && cost<money && !count &&
      !stock.kitUses && !stock.healthDoses && row.role==="kit" && row.targetedKit && !row.special &&
      Number.isSafeInteger(row.charges) && row.charges>=6 && !i.packSlot;
    if (Number.isSafeInteger(cost) && cost>0 && (within || essential) && (main==null || main>1)) {
      const priority=row.role==="kit" ? (stock.kitUses<6?6:3) :
        row.role==="stamina" && !row.targetedKit ? (stock.staminaDoses?2:4) : 1;
      const tier=essential?5:priority;
      const price=essential ? cost : cost/(row.targetedKit?row.charges:1);
      const priceScore=1/(1+price);
      const value=tier+(Number.isFinite(row.quality) ? row.quality*(.9+.1*priceScore) : priceScore);
      if (value<=best) continue;
      best=value;
      const supply=row.role==="kit"?"kits":row.role==="health"?"healthDoses":
        row.targetedKit?"staminaUses":"staminaDoses";
      purchase={kind:"buy",item:i.itemGuid,wcid:i.wcid,currency,money,cost,count,supply,before:stock[supply],
        ...(Number.isFinite(row.quality) && {quality:Math.round(row.quality*100)}),
        ...(essential && {essential:true})};
    }
  }
  if (purchase && (best>=5 || roomForDrops(free))) return purchase;
  if (currency || !(vendor.buyMultiplier>0) || !profile || profile.vendorGuid!==vendor.vendorGuid) return purchase;
  let sale;
  for (const item of spareItems(items,known,loot)) {
    if (main!=null && main<=1 && item.containerId) continue;
    if (!(item.itemType & profile.buyAcceptCategories) ||
        !(profile.hasNoMin===true || item.value>=profile.minValue) ||
        !(profile.hasNoMax===true || item.value<=profile.maxValue)) continue;
    const credit = vendorSaleCredit(item,vendor,1);
    if (Number.isSafeInteger(credit) && credit>0 && (!sale || credit>-sale.cost))
      sale={kind:"sell",item:item.guid,wcid:item.wcid,currency,money,cost:-credit,count:1};
  }
  return sale || purchase;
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

export function stackPlan(items,known,free,wanted,blocked,reserve=12) {
  if (!Number.isSafeInteger(free) || free<0 || !Number.isSafeInteger(reserve) || free>reserve) return;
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
        const pool=stats.vitals[order.vital];
        // A solitary point during a retreat can be natural recovery.
        // At the cap the small gain is all that could be observed.
        const noise=(order.retreat || order.flightOverlap) && order.vital===1 && pool?.current<pool?.max?1:0;
        return used && pool?.current>order.before+noise;
      }
      const used = !item || (order.kit ? known.get(order.item)?.charges : item.stackSize)<order.count;
      return used && stats.vitals[order.vital]?.current>order.before;
    }
    case "buy":
    case "sell": {
      if (order.interrupted || order.refused || order.errorCode) return false;
      if (order.capacity!=null) {
        if (order.kind!=="buy" || order.currency!==0 || order.parts || order.focusSpell ||
            !Array.isArray(order.existing) || order.count!==order.existing.length || order.count>32 ||
            !Number.isSafeInteger(order.capacity) || order.capacity<1 || order.capacity>255 ||
            !Number.isSafeInteger(order.cost) || !(order.cost>0 && money===order.money-order.cost)) return false;
        const copies=items.filter(i=>i.wcid===order.wcid), ids=new Set(copies.map(i=>i.guid));
        return copies.length===order.count+1 && copies.length===ids.size &&
          new Set(order.existing).size===order.count && order.existing.every(id=>ids.has(id)) &&
          copies.every(i=>actualPack(i,order.capacity));
      }
      if (order.focusSpell) {
        if (order.kind!=="buy" || order.currency!==0 || order.count!==0 || order.parts ||
            !(order.cost>0 && money===order.money-order.cost)) return false;
        const copies=items.filter(i=>i.wcid===order.wcid);
        const r=copies[0];
        return copies.length===1 && r.guid>0 && r.itemType===order.focusType &&
          r.stackSize===1 && r.requiresBackpackSlot===true && r.containerId===0 && !r.equipMask;
      }
      if (order.parts || order.materialSpell) {
        if (order.kind!=="buy" || !order.materialSpell || order.currency!==0 ||
            !Array.isArray(order.parts) || !order.parts.length || order.parts.length>8 ||
            !(order.cost>0 && money===order.money-order.cost)) return false;
        const types=new Set(),guids=new Set();
        let units=0;
        for (const {wcid,amount,count} of order.parts) {
          if (!Number.isSafeInteger(wcid) || wcid<=0 || types.has(wcid) ||
              !Number.isSafeInteger(amount) || amount<=0 || !Number.isSafeInteger(count) || count<0) return false;
          types.add(wcid);
          units+=amount;
          let received=0;
          for (const i of items) if (i.wcid===wcid) {
            if (!i.guid || guids.has(i.guid) || i.itemType!==0x1000 ||
                !Number.isSafeInteger(i.stackSize) || i.stackSize<=0) return false;
            guids.add(i.guid);
            received+=i.stackSize;
          }
          if (received!==count+amount) return false;
        }
        return units===order.units && units<=8;
      }
      const changed = order.kind==="buy" ?
        items.filter(i=>i.wcid===order.wcid).reduce((n,i)=>n+i.stackSize,0)===order.count+1 :
        !items.some(i=>i.guid===order.item);
      return changed && money===order.money-order.cost;
    }
    default: return false;
  }
}
