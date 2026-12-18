// No generic "sell everything". Only newly looted, unequipped, unbound
// treasure with an observed price and an accepting shop is eligible.
import { vendorLineCost, vendorSaleCredit, vendorAcceptability, vendorRemaining, VENDOR_ACCEPT } from "../../plugins/commerce_logic.js";
import { planCram, planStack } from "../vt/support/inventory_mgr.js";
import { accepts, townGoods } from "./town_trade.js";

export const reserveSlots = 2;
export const kitTarget = 12;

// Recover space in a full pack with VTank's same-WCID merge planner.
// Require known capacity and leave equipped and bound items alone.
export function makeRoom(items, memory, room) {
  if (!room) return null;
  // Change from several purchases occupied nine slots on one pilot.
  // Consolidate known coin stacks before there is no space for a kit
  // or a quest reward. Leave unrelated stacks alone until the reserve.
  const change = room.freeItemSlots > reserveSlots;
  if (change && !(memory.quests?.earlyExit && room.freeItemSlots <= 6)) return null;
  const stack = planStack(items.filter(i => i.wcid && (!change || i.wcid === 273) &&
    i.maxStackSize > 1 && !i.bonded && !i.attuned), {
    blocked: guid => memory.cooldown["merge:" + guid] > memory.elapsed,
  });
  if (!stack) return null;
  return { kind: "merge", key: "merge:" + stack.src, src: stack.src, dst: stack.dst,
    srcSize: stack.srcSize, dstSize: stack.dstSize, amount: stack.amount };
}

export const count = (items, wcid) => items.filter(i => i.wcid === wcid)
  .reduce((sum, i) => sum + i.stackSize, 0);

// Only actual stock / owned items count. Do not infer availability
// from a vendor title or an old wiki sale listing.
export function healingKit(item) {
  return item.wcid === 628 || !!(item.wcid && /\b(healing|health) kit$/i.test(item.name));
}

// Only the autonomous melee build can part with unused launchers.
// A known equipped weapon, actual specialization and a witnessed pickup
// are independent of the contents of the pack on the last login.
export function meleeBuild(stats,items) {
  return !!(stats?.level>=10 && stats.skills?.[44]?.training===3 &&
    stats.skills[47]?.training<3 && items.some(i=>i.itemType===1 && i.equipMask===0x100000) &&
    !items.some(i=>i.equipMask & 0x400000));
}

// A Heavy Crossbow or Arbalest alone can cost 1,920 burden units.
// Check the exact template and ammo. Do not infer a weapon from the
// missile category, which also covers some food containers.
const launchers=new Map([
  [311,["Heavy Crossbow",2,1920]], [30616,["Arbalest",2,1920]],
  [312,["Light Crossbow",2,960]], [306,["Longbow",1,980]],
  [334,["Nayin",1,980]], [363,["Yumi",1,980]], [30625,["War Bow",1,980]]
]);
function unusedLauncher(host,i,m) {
  const spec=launchers.get(i.wcid);
  if (!spec || i.name!==spec[0] || !i.guid || i.itemType!==256 || i.validLocations!==0x400000 ||
      i.weaponSkill && i.weaponSkill!==47 || i.ammoType && i.ammoType!==spec[1] || !freeLoot(i,m)) return false;
  return ordinaryWeapon(host,i);
}
function ordinaryWeapon(host,i) {
  const flags=host.TryGetObjectDescFlags?.(i.guid);
  return Number.isInteger(flags) && !(flags & 0x11000000) &&
    !host.TryGetObjectBoolProperty?.(i.guid,91) &&
    ![33,37].some(id=>host.TryGetObjectStringProperty?.(i.guid,id));
}

// Ordinary Light and Finesse drops from the world templates, never a
// Heavy weapon, heirloom, quest item or skill the character trained.
// Names and WCIDs establish template identity. Require an independent
// appraisal of this particular copy as well as a live skill sheet.
const otherWeapons=new Map([
  ...[[303,"Hand Axe"],[309,"Club"],[336,"Ono"],[340,"Shamshir"],
    [3754,"Acid Hand Axe"],[3755,"Lightning Hand Axe"],[3842,"Acid Ono"],
    [3875,"Flaming Spear"],[3905,"Acid War Hammer"],[3907,"Flaming War Hammer"],
    [7788,"Fire Spiked Club"],[7790,"Electric Spiked Club"],[22168,"Quarter Staff"],
    [30561,"Dolabra"],[30562,"Acid Dolabra"],[30564,"Flaming Dolabra"]]
    .map(([id,name])=>[id,{name,skill:45}]),
  ...[[313,"Dabus"],[321,"Jitte"],[342,"Shou-ono"],[352,"Short Sword"],
    [361,"Yaoji"],[3852,"Frost Scimitar"],[3870,"Lightning Simi"],[3872,"Frost Simi"],
    [7797,"Acid Naginata"],[30556,"Hatchet"],[30567,"Lightning Sabra"]]
    .map(([id,name])=>[id,{name,skill:46}])
]);
// Successive recoveries can hide earlier lows. Count separate entries
// into the bottom quarter while defense was impaired. Time passing on
// one low plateau must never qualify as a series of incidents.
export function repeatedLoad(m,now) {
  let last=-Infinity,n=0;
  for (const at of m.loadLows || []) {
    if (!(Number.isFinite(at) && at>=0 && at<=now && now-at<3600000 && at-last>=60000)) continue;
    last=at;
    n++;
  }
  return n>=3;
}

// At 109% load the remaining Light/Finesse drops were mostly plain
// weapon buffs in pairs. Only these low-tier self auras are known.
// Keep cantrips, unknown effects, rarer combinations and every weapon
// from a trained skill. The normal single-copy appraisal still applies.
function basicPair(book,i,m,burden) {
  const d=m.staminaDemand;
  if (!(book.length===2 && d?.n>=2 && d.low>=0 &&
        (d.low<=.12 || d.low<=.25 && burden>=105 && repeatedLoad(m,m.elapsed)) &&
        d.at>=0 && d.at<=m.elapsed &&
        m.elapsed-d.at<=3600000 && i.value<=1600)) return false;
  // Blood Drinker II / III, Swift Killer II and Defender III.
  return (book.includes(1612) || book.includes(1613)) && (book.includes(1623) || book.includes(1602));
}

function weaponOffers(host,items,m) {
  const choices=[];
  let stats;
  for (const i of items) {
    if (unusedLauncher(host,i,m)) {
      choices.push({item:i,weight:launchers.get(i.wcid)[2],priority:0});
      continue;
    }
    const spec=otherWeapons.get(i.wcid);
    if (!spec || !i.guid || i.name!==spec.name || i.itemType!==1 || i.validLocations!==0x100000 ||
        i.weaponSkill && i.weaponSkill!==spec.skill || !freeLoot(i,m) || !ordinaryWeapon(host,i)) continue;
    stats ??= host.TryGetPlayerStats?.();
    if (stats?.skills?.[spec.skill]?.training!==1 || !meleeBuild(stats,items)) continue;
    const row=host.TryGetObjectAppraisal?.(i.guid);
    if (row?.guid!==i.guid || !row.identifySuccess || row.weaponProfile?.weapon_skill!==spec.skill ||
        !Array.isArray(row.spellBook) || row.spellBook.length>1 &&
          !basicPair(row.spellBook,i,m,host.TryGetBurden?.())) continue;
    const weight=host.TryGetObjectIntProperty?.(i.guid,5);
    if (!(Number.isSafeInteger(weight) && weight>=300 && weight<=800)) continue;
    choices.push({item:i,weight,priority:1+row.spellBook.length});
  }
  return choices.sort((a,b)=>a.priority-b.priority || b.weight-a.weight ||
    a.item.value-b.item.value).map(p=>p.item);
}

// At 145% load ACE already applies a 0.55 multiplier to defense.
// A buying trip can still prefer a healer when there is nothing to sell.
export function tradeRoom(host, items, memory, guide) {
  const room = host.TryGetPackRoom();
  const burden=host.TryGetBurden?.();
  if (room && guide && memory?.meleeBuild) {
    const goods=townGoods(host,items,memory,guide,i=>freeLoot(i,memory) && ordinaryWeapon(host,i)) || [];
    return {...room,goods,heavy:burden>100,weapons:goods.filter(i=>i.itemType===1 || i.itemType===256)};
  }
  const trim=memory?.meleeBuild && memory.quests?.earlyExit && !memory.magicSwap && !memory.headChange &&
    Number.isFinite(burden) && burden>100;
  if (!room || !(trim || burden>=150)) return room;
  const weapons=trim ? weaponOffers(host,items,memory) : [];
  if (!weapons.length && !surplus(items, memory).length) return room;
  return { ...room, heavy:true, ...(weapons.length && {weapons}) };
}

export function keepLight(memory,burden,ceiling=98) {
  return memory.quests?.earlyExit && Number.isFinite(burden) &&
    (memory.limitLoot ? burden>ceiling-6 : burden>=ceiling);
}

// A loaded hunter can have plenty of kits. Plan a return only on
// evidence that this exact placement has paid for our loot and its
// last terms still cover the particular weapons now in the pack.
export function paidOffers(memory,key,room) {
  const site=memory.markets?.[key],quote=site?.quote,t=quote?.terms,now=memory.elapsed;
  const goods=room?.goods || room?.weapons;
  if (!(room?.heavy && room.main?.free>=1 && room.freeItemSlots>=2 && goods?.length &&
      site?.blocked===0 && Number.isFinite(site.sold) && site.sold>=0 && now>=site.sold && now-site.sold<43200000 &&
      Number.isFinite(quote?.at) && quote.at>=0 && now>=quote.at && now-quote.at<21600000 &&
      Number.isInteger(t?.buyAcceptCategories) && Number.isFinite(t.buyMultiplier) && t.buyMultiplier>0) ||
      memory.cooldown?.[key]>now) return 0;
  return goods.filter(i=>accepts(t,i)).length;
}

export function rememberStock(memory, { wcid, name }, rows) {
  if (!wcid || !name || !rows?.length) return;
  const missing = memory.noKits ??= {};
  if (rows.some(healingKit)) delete missing[wcid];
  else missing[wcid] = { name, at: memory.elapsed };
}

export const healer = vendor => /\bhealer\b|herbalist|apothecary/i.test(vendor.name);

// The XP watchdog can end a productive walk before reaching a town
// stall. Reconsider one timed-out approach after fifteen minutes,
// only for a stall where this character actually paid for a kit.
// A second failure, a blocked route or contrary stock ends the retry.
export function retrySupplier(memory,stall,coins) {
  const key=stall?.supplierKey,now=memory.elapsed;
  const site=memory.markets?.[key], visit=memory.places?.[key];
  return !!(key && stall.samples>=2 && stall.objCellId && (stall.objCellId & 65535)<=64 &&
    site?.blocked===1 && site.failedAt<=now-900000 && now-site.failedAt<=7200000 &&
    visit?.outcome==="timeout" && visit.at===site.failedAt && !visit.failedEntrance &&
    site.bought>=Math.max(0,now-21600000) && site.bought<site.failedAt && site.kitPaid>0 &&
    site.quote?.kitCost===site.kitPaid && site.quote.at>=Math.max(0,now-21600000) && site.quote.at<=now &&
    coins>=site.kitPaid+50 && !(memory.cooldown[key]>now) &&
    !(memory.noKits?.[stall.wcid]?.at>=site.quote.at));
}

// With no kit, a character that has measured a full natural health
// rest may use part of the reserve for one replacement. Require its
// own recent purchase or a corroborated outdoor stall reached in
// person. Never transfer prices. Retain ten pyreals for change.
export function kitLimit(memory,items,key) {
  const coins=count(items,273), normal=coins-50;
  if (!key || !(memory?.level>=10 && memory.quests.earlyExit && memory.healthRestStudy?.lying?.n>0) ||
      items.some(healingKit)) return normal;
  const v=memory.markets?.[key], now=memory.elapsed;
  const visit=memory.resupply;
  if (visit?.key===key && visit.stall?.supplierKey===key && visit.stall.samples>=2 &&
      visit.stall.via==="placed" && v?.blocked===0 && visit.until>=now-600000 &&
      (visit.until>now || v.quote?.at<=now && now-v.quote.at<600000 && v.quote.kitCost>0))
    return Math.max(normal,Math.min(v.quote?.kitCost ?? Infinity,coins-10));
  if (v?.blocked!==0 || !(v.bought>=0 && v.bought<=now && now-v.bought<21600000 &&
      v.quote?.at>=0 && v.quote.at<=now && now-v.quote.at<21600000 && v.quote.kitCost>0) ||
      memory.noKits?.[key.split(":")[1]]?.at>=v.quote.at) return normal;
  const paid=v.kitPaid ?? (Math.abs(v.bought-v.quote.at)<10000 ? v.quote.kitCost : 0);
  return Math.max(normal,Math.min(paid,v.quote.kitCost,coins-10));
}

function kitBudget(memory, items, key) {
  const coins=count(items,273);
  if (coins>=100) return true;
  if (!(coins>10 && memory?.quests.earlyExit)) return false;
  const valid=(k,v)=>v?.blocked===0 && !(memory.cooldown[k]>memory.elapsed) &&
    (v.bought>=0 && v.bought<=memory.elapsed && memory.elapsed-v.bought<21600000 ||
     memory.resupply?.stall?.supplierKey===k && memory.resupply.stall.samples>=2 &&
      memory.resupply.until>=memory.elapsed-600000 && memory.elapsed-v.quote?.at<600000) &&
    v.quote?.at>=0 && v.quote.at<=memory.elapsed && memory.elapsed-v.quote.at<21600000 &&
    v.quote.kitCost>0 && v.quote.kitCost<=kitLimit(memory,items,k) &&
    !(memory.noKits?.[k.split(":")[1]]?.at>=v.quote.at);
  return key ? valid(key,memory.markets?.[key]) :
    Object.entries(memory.markets || {}).some(([k,v])=>valid(k,v));
}

export function outOfKits(room, items, memory) {
  return room?.main.free > 1 && !items.some(healingKit) && kitBudget(memory,items);
}

// A single kit with two charges was counted as stocked for a whole
// expedition. Require an actual structure reading before topping up.
export function lowKit(items,uses) {
  return Number.isInteger(uses) && uses>=0 && uses<6 && items.filter(healingKit).length===1;
}

// Stock up while already at the counter. Reconcile each paid purchase
// with the pack before requesting another. Keep travel driven by need.
function stocking(m,items,key,uses,room,burden) {
  const site=m.markets?.[key], now=m.elapsed;
  if (!(m.quests?.earlyExit && m.level>=10 &&
      site?.blocked===0 && site.handyCount>=2 && site.bought>=0 && site.bought<=now && now-site.bought<30000 &&
      site.kitPaid>0 && site.kitPaid<=20 && site.quote?.kitCost===site.kitPaid &&
      !(m.shopAfter>now || m.cooldown?.[key]>now || m.burdenHold || m.assignment ||
        m.withdrawing || m.fatigue || m.danger?.until>now || m.noKits?.[key.split(":")[1]]?.at>=site.quote.at) &&
      burden>0 && burden<=98 && room?.freeItemSlots>=5 &&
      Number.isInteger(uses) && count(items,273)>=100+site.kitPaid)) return false;
  const held=items.filter(healingKit);
  // Leave the four missing tier I reagents, a change slot and the
  // caster swap available. Two spare slots also cover a scroll and
  // a stamina bottle. Optional stock must not crowd out the first cast.
  if (m.meleeBuild && m.magicPack && m.auraAt==null && room.freeItemSlots<=8) return false;
  return held.length===site.handyCount && held.length<kitTarget &&
    uses>=held.length && uses<=20*held.length &&
    held.every(i=>i.wcid===628 && i.name==="Handy Healing Kit" && i.stackSize===1);
}

export function reserveKit(m,items,key,uses,room,burden) {
  return !!(room?.main?.free>=3 && stocking(m,items,key,uses,room,burden));
}

// Buying also needs room in the main pack for change. Move one
// ordinary item or a spare Handy kit to an existing side pack.
export function stockRoom(m,items,key,uses,room,burden) {
  if (!(room?.main?.free<3) || m.cooldown.cram>m.elapsed ||
      !stocking(m,items,key,uses,room,burden)) return;
  return clearMain(m,items,room);
}

// Armor changes, a wand swap and payment all need room on the
// character. A free slot inside a side pack cannot serve directly.
export function equipmentRoom(m,items,room) {
  if (!(m.armor && m.quests.earlyExit && m.meleeBuild && !m.withdrawing &&
      !m.headChange && !m.magicSwap && !m.pending && !m.fatigue && m.recoveringSince==null &&
      room?.main?.free<3 && room.freeItemSlots>=3) || m.cooldown.cram>m.elapsed) return;
  return clearMain(m,items,room,true);
}

function clearMain(m,items,room,gear=false) {
  const movable=items.filter(i=>i.containerId===0 && (ordinaryLoot(i,m) ||
    gear && [256,32768].includes(i.itemType) && freeLoot(i,m)));
  if (!gear || items.filter(healingKit).length>=2)
    movable.push(...items.filter(i=>i.containerId===0 && i.wcid===628 && !i.requiresBackpackSlot &&
      !i.attuned && !i.bonded && !i.equipMask));
  const move=planCram(movable,room,gear ? {minFree:1}:undefined);
  if (move?.pack) return {kind:"cram",key:"cram",item:move.item,pack:move.pack,
    wcid:movable.find(i=>i.guid===move.item).wcid};
}

// A job title can suggest where to ask for terms. It never makes an
// item sellable. Limit these leads to categories eligible for resale.
const specialties = [
  [/\b(?:bowyer|fletcher)\b/i, 256],
  [/\b(?:jewell?er|gem seller)\b/i, 8], [/\btailor\b/i, 4],
  [/\barmou?rer\b/i, 2], [/\bweaponsmith\b/i, 1],
  [/\b(?:jewell?er|gem seller)\b/i, 2048], [/\b(?:scrivener|archmage)\b/i,8192],
  [/\barchmage\b/i,524288], [/\b(?:healer|apothecary)\b/i,128],
];
function matchesTrade(vendor, spares) {
  return specialties.some(([pattern, category]) =>
    pattern.test(vendor.name) && spares.some(i => i.itemType === category));
}

export function shopPriority(vendor, room, memory, items) {
  const available = memory ? sparesForSpace(items, memory, room) : [];
  if (memory?.quests.earlyExit && matchesTrade(vendor, available)) return 139;
  return priorityFor(vendor, room, memory, items, available);
}

function priorityFor(vendor, room, memory, items, spares) {
  const selling = memory ? spares.length > 0 :
    room.heavy || room.freeItemSlots < 10 || room.main.free <= 1;
  const missing = memory?.noKits?.[vendor.wcid];
  if (!selling && missing && missing.name === vendor.name && memory.elapsed - missing.at < 3600000) return 0;
  if (selling && /shopkeep|merchant|blacksmith|armorer/i.test(vendor.name)) return 135;
  if (healer(vendor)) return memory?.quests.earlyExit && outOfKits(room, items) ? 115 : 85;
  if (/shopkeep|merchant|provisioner/i.test(vendor.name)) return 62;
  return 0;
}

// An entrance belongs to a particular placement. Two shops with the same
// WCID can have completely different approaches. Keep the evidence local
// to this character and use it to choose travel, never to authorize a trade.
export function observeMarket(memory, type, e) {
  if (!["confirmed", "outcome", "shop-quote"].includes(type) ||
      !/^shop:[1-9]\d*:\d+(,\d+)?$/.test(e.key) || !Number.isFinite(e.at)) return;
  const rows = memory.markets ??= {};
  const site = rows[e.key] ??= { blocked: 0 };
  if (type === "outcome") {
    if (["blocked", "timeout", "unreachable"].includes(e.outcome)) {
      site.blocked++;
      site.failedAt = e.at;
    }
    return;
  }
  if (type === "confirmed" && !["shop", "buy", "sell"].includes(e.kind)) return;
  site.blocked = 0;
  if (type === "confirmed") {
    // Keep a paid elixir stop distinct from a kit purchase. A quote,
    // another counter or a partial fill cannot complete this order.
    const visit=memory.saleVisit;
    if (e.kind==="buy" && e.stamina && e.wcid===2470 && visit?.elixir===e.wcid &&
        visit.key===e.key && visit.arrivedAt<=e.at && e.at<visit.until &&
        Number.isInteger(e.amount) && e.amount>0 && e.added===e.amount &&
        e.spent>0 && e.quoted===e.spent) visit.paidAt=e.at;
    // Only a healing kit purchase proves personal resupply.
    if (e.kind === "buy" && !e.magic && !e.stamina && !e.ration && !e.armor) {
      site.bought = e.at;
      const n=e.amount ?? 1;
      if (Number.isInteger(n) && n>0 && n<=kitTarget && e.spent>0 && e.spent%n===0) site.kitPaid=e.spent/n;
      if (e.wcid===628 && Number.isInteger(e.before) && e.before>=0 && e.spent>0 &&
          Number.isInteger(n) && n>0 && n<=kitTarget && e.before+n<=kitTarget)
        site.handyCount=e.before+n;
      else delete site.handyCount;
    }
    if (e.kind === "sell") site.sold = e.at;
  } else if (e.stock > 0) {
    site.quote = { at: e.at, kitCost: e.kitCost, terms: e.terms };
  }
}

// A final empty order after a purchase or sale means this counter
// is finished. A failed walk or a look at the stock is insufficient.
export function recentTrade(site,now) {
  return site?.blocked===0 && [site.sold,site.bought].some(at=>at>=0 && at<=now && now-at<=30000);
}

export function marketRoute(vendor, key, metres, room, memory, items, uses) {
  if (metres<=240 && kitFundingOffer(memory,items,room,uses,key))
    return {priority:139,buyer:"quote",funding:true};
  const available = memory ? sparesForSpace(items, memory, room) : [];
  const lead = memory?.quests.earlyExit && matchesTrade(vendor, available) ? "title" : undefined;
  const priority = lead ? 139 : priorityFor(vendor, room, memory, items, available);
  if (!memory?.quests.earlyExit) return { priority };
  const budget=kitBudget(memory,items,key);
  if (metres>5 && !available.length && !budget) return { priority:0 };
  const site = memory.markets?.[key];
  if (!site) return { priority, buyer: lead };
  // Leave local sightings and nearby approaches available. The prior
  // travel cooldown still applies. Reopening resets even a long streak.
  if (!vendor.guid && metres > 60 && site.blocked >= 3) {
    const traded = site.bought != null || site.sold != null;
    const delay = traded ? 900000 : 900000 * 2 ** Math.min(2, site.blocked - 3);
    if (memory.elapsed - site.failedAt < delay) return { priority: 0 };
  }
  const age = memory.elapsed - site.quote?.at;
  const quote = age < 3600000 ? site.quote : null;
  const terms = quote?.terms;
  const canSell = available.some(i => !terms ||
    (vendorAcceptability(terms, i) === VENDOR_ACCEPT.OK && vendorSaleCredit(i, terms) > 0));
  const quoted = canSell && Number.isInteger(terms?.buyAcceptCategories) && terms.buyMultiplier > 0;
  const buyer = quoted ? "quote" : lead;
  if (metres <= 5) return { priority: quoted ? Math.max(priority, 139) : priority, buyer };
  const held=items.filter(healingKit).length;
  const wantsKit = room.main.free > 1 && (room.goods ? !held || metres<=90 && held<kitTarget : held<2) && budget;
  // A stale price cannot predict today's sale. But a distant blocked
  // shop that refused every category we carry is a poor retry while
  // there is no room or budget to buy. Keep local observations, new
  // categories and actual resupply needs eligible immediately.
  const previous = site.quote?.terms;
  if (!quote && age < 6 * 3600000 && !wantsKit && !vendor.guid && metres > 60 &&
      site.blocked && Number.isInteger(previous?.buyAcceptCategories) && available.length &&
      available.every(i => vendorAcceptability(previous, i) === VENDOR_ACCEPT.WRONG_TYPE))
    return { priority: 0 };
  const offer = quote?.kitCost > 0 && quote.kitCost <= kitLimit(memory,items,key);
  const empty = memory.noKits?.[vendor.wcid];
  const knownEmpty = empty?.name === vendor.name && memory.elapsed - empty.at < 3600000;
  const supplier = wantsKit && (quote ? offer : site.bought != null && !knownEmpty);
  if (quote && !canSell && !(wantsKit && offer)) return { priority: 0 };
  // Prefer a known source when empty. Losing a route cannot increase
  // priority, and the usual travel caps still gate each candidate.
  if (!site.blocked && supplier && outOfKits(room, items, memory))
    return { priority: Math.max(priority, 141), supplier: true, buyer };
  const bonus = priority && !site.blocked && canSell && site.sold != null ? 8 : 0;
  return { priority: Math.max(priority + bonus, quoted ? 139 : 0), supplier: supplier || undefined, buyer };
}

function freeLoot(i, memory) {
  if (i.wcid===1481 && i.name==="Quarter Staff of Fire" && !(memory.trip?.id==="staff" && memory.trip.paid))
    return false;
  return i.wcid && memory.loot?.[i.guid] === i.wcid && !i.attuned && !i.bonded &&
    !i.equipMask && !i.requiresBackpackSlot && i.value > 0 && i.stackSize === 1;
}

function ordinaryLoot(i, memory) {
  return [1, 2, 4, 8].includes(i.itemType) && freeLoot(i,memory);
}

// ACE groups mugs and dinner plates with missile weapons. Match only
// these ordinary templates and keep a copy. Retain two plain lockpicks
// and three minor mana stones for doors and magic. Never offer a rare
// variant, a whole stack or a useful weapon by category alone.
const extras = new Map([
  ...[[148,"Cup"],[150,"Flagon"],[154,"Goblet"],[161,"Mug"],[168,"Tankard"],
    [243,"Dinner Plate"],[254,"Stoup"]].map(([id,name])=>[id,{name,kind:256,keep:1}]),
  [513,{name:"Plain Lockpick",kind:16384,keep:2}],
  [27331,{name:"Minor Mana Stone",kind:524288,keep:3}]
]);

export function surplus(items, memory) {
  const spares=items.filter(i => ordinaryLoot(i, memory) && items.some(other => other.wcid === i.wcid && other.guid !== i.guid));
  if (!memory.quests?.earlyExit) return spares;
  const groups=new Map();
  for (const i of items) {
    const rule=extras.get(i.wcid);
    if (!rule || rule.name!==i.name || rule.kind!==i.itemType || !i.guid || !freeLoot(i,memory)) continue;
    if (!groups.has(i.wcid)) groups.set(i.wcid,new Map());
    groups.get(i.wcid).set(i.guid,i);
  }
  for (const [id,group] of groups) {
    const copies=[...group.values()].sort((a,b)=>b.value-a.value);
    spares.push(...copies.slice(extras.get(id).keep));
  }
  return spares;
}

// After the blacksmith paid us, Sanamar had 22 free slots but only
// one on the character. Let VTank move one piece of loot to a side
// pack to make room for a kit, preserving a main slot for change.
export function roomForKit(items, memory, room, makeQuestRoom = false, uses) {
  if (!memory.quests.earlyExit || !room || !(room.main.free < 2) || room.freeItemSlots < 1 ||
      memory.cooldown.cram > memory.elapsed) return null;
  const kits = items.filter(healingKit).length, budget=kitBudget(memory,items);
  // Moving an existing item leaves the total number of free slots
  // unchanged. With exactly two left, put them where they are usable
  // for a first kit and change, or to receive payment for a spare.
  const tight = room.freeItemSlots === reserveSlots &&
    (((kits === 0 || lowKit(items,uses)) && budget) ||
      (room.main.free === 0 && surplus(items, memory).length > 0));
  if (!makeQuestRoom && !tight && (room.freeItemSlots <= reserveSlots || kits >= 2 || !budget)) return null;
  const move = planCram(items.filter(i => i.containerId === 0 && ordinaryLoot(i, memory)), room,
    tight || lowKit(items,uses) && budget ? { minFree: 1 } : undefined);
  if (!move?.pack) return null;
  const { item, pack } = move;
  return { kind: "cram", key: "cram", item, pack, wcid: items.find(i => i.guid === item).wcid };
}

// A death can leave 31 pyreals, one charge and thirteen open slots.
// A previous outdoor buyer can fund a kit without waiting for the
// pack to fill. Choose one eligible duplicate that covers the whole
// shortage. Reprice it from the live vendor before offering it.
function kitFundingOffer(m,items,room,uses,key,live) {
  if (!(m?.level>=10 && m.quests?.earlyExit && room?.main?.free>=2 &&
      room.freeItemSlots>=10 && !room.heavy && !m.assignment && !m.withdrawing &&
      !m.fatigue && !m.burdenHold && !(m.danger?.until>m.elapsed) &&
      (uses===0 && !items.some(healingKit) || uses===1 && lowKit(items,uses)))) return;
  const need=100-count(items,273);
  if (!(need>0)) return;
  const keys=key ? [key]:Object.keys(m.markets || {});
  for (const id of keys) {
    const site=m.markets?.[id];
    if (!/^shop:\d+:\d+,\d+$/.test(id) || site?.blocked!==0 || m.cooldown?.[id]>m.elapsed ||
        ![site.sold,site.quote?.at].every(t=>t>=0 && t<=m.elapsed && m.elapsed-t<21600000)) continue;
    const terms=live || site.quote.terms;
    if (!(Number.isInteger(terms?.buyAcceptCategories) && (terms.buyAcceptCategories&8) &&
        terms.buyMultiplier>0)) continue;
    const spare=surplus(items,m).filter(i=>i.itemType===8 &&
      vendorAcceptability(terms,i)===VENDOR_ACCEPT.OK && vendorSaleCredit(i,terms)>=need)
      .sort((a,b)=>a.value-b.value)[0];
    if (spare) return spare;
  }
}

export function needsShop(items, memory, room, uses) {
  if (!room || room.freeItemSlots < 1 || memory.shopAfter > memory.elapsed) return false;
  return sparesForSpace(items, memory, room).length > 0 ||
    (room.main.free > 1 && items.filter(healingKit).length < (room.goods ? 1:2) && kitBudget(memory,items)) ||
    !!kitFundingOffer(memory,items,room,uses);
}

function sparesForSpace(items, memory, room) {
  if (room.goods) return room.goods.slice();
  const full = room.heavy || room.freeItemSlots < 10;
  if (!full && room.main.free > 1) return [];
  // A second copy is not permission to bypass the skill, quest or
  // appraisal checks on this class of weapon.
  const spares = surplus(items, memory).filter(i=>!memory.meleeBuild || !otherWeapons.has(i.wcid));
  if (room.heavy && room.weapons?.length) spares.unshift(...room.weapons);
  // A side-pack sale cannot free a main slot for a new purchase.
  if (room.main.free > 1) return spares;
  const main = spares.filter(i => !i.containerId);
  return full ? [...main, ...spares.filter(i => i.containerId)] : main;
}

// ACE MaxStructure (property 91) for healing kits. A looted Adept
// kit occupies one of the twelve slots even with 25 uses remaining.
const kitCapacity=new Map([[628,20],[629,25],[630,30],[631,35],[632,40],
  [9229,50],[13233,20],[22449,100],[43479,30]]);

// One Handy kit takes one slot, weighs 50 BU and starts with 20 uses.
// Never count the remaining uses as whole kits. Keep room for elixirs,
// change, wand swaps and the first set of reagents.
function townKits(host,m,items,room,kit,cost,coins,uses,guid) {
  const held=items.filter(healingKit);
  if (!(kit?.wcid===628 && kit.name==="Handy Healing Kit" && kit.stackSize===1 &&
        kit.value===10 && !kit.packSlot && cost>0 && cost<=20 && held.length<kitTarget &&
        Number.isInteger(uses) && uses>=held.length &&
        held.every(i=>kitCapacity.has(i.wcid) && i.stackSize===1) &&
        uses<=held.reduce((n,i)=>n+kitCapacity.get(i.wcid),0) && !m.fatigue && !m.withdrawing &&
        !host.TryGetObjectDataIdProperty?.(guid,57))) return;
  const strength=host.TryGetPlayerStats?.()?.attributes?.[1], load=host.TryGetBurden?.();
  if (!(strength?.base>0 && strength.current>0 && load>0)) return;
  const slots=m.auraAt==null ? 8:4;
  const maximum=Math.min(kitTarget-held.length,room.main.free-2,room.freeItemSlots-slots,vendorRemaining(kit));
  for(let amount=maximum;amount>=1;amount--) {
    const quoted=cost*amount;
    const projected=((load+.5)*strength.current+100*amount*50/150)/Math.min(strength.current,strength.base);
    if (projected<=98 && coins-quoted>=100)
      return {kind:"buy",guid,item:kit.itemGuid,wcid:628,amount,before:count(items,628),coins,quoted,
        reserveKit:true,projected:Math.ceil(projected)};
  }
}

// A quote is evidence for a future travel decision. Keep live object IDs
// and complete vendor inventories out of the remembered terms.
export function shopOrder(host, guid, items, memory, report, key, uses, reserve=false, guide) {
  const v = host.TryGetVendorState(guid);
  const room = tradeRoom(host, items, memory, guide);
  if (v?.vendorGuid !== guid || !room || room.freeItemSlots < 1) return null;
  const coins = count(items, 273);
  const profile = host.TryGetVendorProfile(guid);
  const spares = sparesForSpace(items, memory, room);
  if (!room.goods && !spares.length && key && profile?.vendorGuid===guid) {
    const offer=kitFundingOffer(memory,items,room,uses,key,{...profile,buyMultiplier:v.buyMultiplier});
    if (offer) spares.push(offer);
  }
  const terms={...profile,buyMultiplier:v.buyMultiplier};
  const refused=memory.markets?.[key]?.refused;
  const eligible = profile?.vendorGuid === guid ? spares.filter(i => room.goods ?
    accepts(terms,i) && !(refused?.[i.guid]>memory.elapsed) :
    (!(launchers.has(i.wcid) || otherWeapons.has(i.wcid)) || Number.isFinite(v.buyMultiplier) && v.buyMultiplier>0 &&
      Number.isInteger(profile.buyAcceptCategories) && (profile.buyAcceptCategories & i.itemType)) &&
    vendorAcceptability(profile, i) === VENDOR_ACCEPT.OK && vendorSaleCredit(i, v) > 0) : null;
  const kit = v.items.filter(healingKit).filter(i => i.itemGuid && i.stackSize === 1)
    .sort((a, b) => vendorLineCost(a, v, 1) - vendorLineCost(b, v, 1))[0];
  const cost = kit ? vendorLineCost(kit, v, 1) : undefined;
  const limit=kitLimit(memory,items,key);
  if (report) {
    const terms = {};
    if (eligible) {
      for (const k of ["buyAcceptCategories", "minValue", "maxValue", "hasNoMin", "hasNoMax"])
        if (Number.isFinite(profile[k]) || typeof profile[k] === "boolean") terms[k] = profile[k];
      if (Number.isFinite(v.buyMultiplier)) terms.buyMultiplier = v.buyMultiplier;
    }
    // A mask refusal only describes these categories at this placement.
    // Price limits and retained goods don't make a whole category unsellable.
    const declined = Number.isInteger(terms.buyAcceptCategories) ? [...new Set(spares
      .map(i=>i.itemType).filter(t=>t && !(terms.buyAcceptCategories & t)))] : undefined;
    report(v.items, { stock: v.items.length, spares: spares.length, accepted: eligible?.length, declined,
      kitCost: cost, terms: eligible ? terms : undefined });
  }
  const sale = eligible?.[0];
  const held=items.filter(healingKit).length;
  // Each sale reopens the vendor. A traveller with four uses and ten
  // offers spent half a minute selling before obtaining the first kit.
  // Buy as soon as there is room for both the kit and the change.
  const urgent=memory.quests?.earlyExit && (lowKit(items,uses) || !held && uses===0);
  if (kit && room.main.free > 1 && held < 2 && (!room.goods || !held) &&
      cost > 0 && cost <= limit && (!sale || urgent))
    return { kind: "buy", guid, item: kit.itemGuid, wcid: kit.wcid, coins, before: count(items, kit.wcid),
      amount:1, quoted:cost };
  if (room.goods && sale && room.main.free>=1) {
    const batch=[];
    let quoted=0;
    // Leave room for the payout before ACE removes the goods. Keep
    // the entire receipt within one 25,000-pyreal coin stack.
    for(const i of eligible) {
      // ACE rounds its single-precision multiplication before flooring.
      const price=Math.max(1,Math.floor(Math.fround(Math.fround(v.buyMultiplier)*i.value)+.1));
      if (batch.length>=8 || quoted+price>25000) break;
      if (batch.some(b=>b.item===i.guid)) continue;
      batch.push({item:i.guid,wcid:i.wcid,price});
      quoted+=price;
    }
    if (batch.length) return {kind:"sell",item:sale.guid,wcid:sale.wcid,guid,coins,batch,quoted};
  }
  if (room.goods && sale) return null;
  if (room.goods) {
    const stock=townKits(host,memory,items,room,kit,cost,coins,uses,guid);
    if (stock) return stock;
    return null;
  }
  if (reserve && kit?.wcid===628 && kit.name==="Handy Healing Kit" &&
      reserveKit(memory,items,key,uses,room,host.TryGetBurden?.()) && cost===memory.markets[key].kitPaid)
    return {kind:"buy",guid,item:kit.itemGuid,wcid:628,coins,before:held,reserveKit:true,amount:1,quoted:cost};
  if (sale) return { kind: "sell", item: sale.guid, wcid: sale.wcid, guid, coins,
    quoted:Number.isFinite(v.buyMultiplier) ? vendorSaleCredit(sale,v) : undefined };
  return null;
}
