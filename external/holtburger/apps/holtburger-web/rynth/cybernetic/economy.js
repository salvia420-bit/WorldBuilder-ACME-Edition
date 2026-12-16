// No generic "sell everything". Only newly looted, unequipped, unbound
// treasure with an observed price and an accepting shop is eligible.
import { vendorLineCost, vendorSaleCredit, vendorAcceptability, VENDOR_ACCEPT } from "../../plugins/commerce_logic.js";
import { planCram, planStack } from "../vt/support/inventory_mgr.js";

export const reserveSlots = 2;

// Recover space in a full pack with VTank's same-WCID merge planner.
// Require known capacity and leave equipped and bound items alone.
export function makeRoom(items, memory, room) {
  if (!room || room.freeItemSlots > reserveSlots) return null;
  const stack = planStack(items.filter(i => i.wcid && i.maxStackSize > 1 && !i.bonded && !i.attuned), {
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

// Sanamar reached 174% of carrying capacity with 34 slots still open.
// A buying trip can still prefer a healer when there is nothing to sell.
export function tradeRoom(host, items, memory) {
  const room = host.TryGetPackRoom();
  if (!room || !(host.TryGetBurden?.() >= 150) || !surplus(items, memory).length) return room;
  return { ...room, heavy: true };
}

export function rememberStock(memory, { wcid, name }, rows) {
  if (!wcid || !name || !rows?.length) return;
  const missing = memory.noKits ??= {};
  if (rows.some(healingKit)) delete missing[wcid];
  else missing[wcid] = { name, at: memory.elapsed };
}

export const healer = vendor => /\bhealer\b|herbalist|apothecary/i.test(vendor.name);

export function outOfKits(room, items) {
  return room?.main.free > 1 && !items.some(healingKit) && count(items, 273) >= 100;
}

// A job title can suggest where to ask for terms. It never makes an
// item sellable. Limit these leads to categories eligible for resale.
const specialties = [
  [/\bjewell?er\b/i, 8], [/\btailor\b/i, 4],
  [/\barmou?rer\b/i, 2], [/\bweaponsmith\b/i, 1],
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
    // The only purchase this controller makes is a single healing kit.
    if (e.kind === "buy") site.bought = e.at;
    if (e.kind === "sell") site.sold = e.at;
  } else if (e.stock > 0) {
    site.quote = { at: e.at, kitCost: e.kitCost, terms: e.terms };
  }
}

export function marketRoute(vendor, key, metres, room, memory, items) {
  const available = memory ? sparesForSpace(items, memory, room) : [];
  const lead = memory?.quests.earlyExit && matchesTrade(vendor, available) ? "title" : undefined;
  const priority = lead ? 139 : priorityFor(vendor, room, memory, items, available);
  if (!memory?.quests.earlyExit) return { priority };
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
  const coins = count(items, 273);
  const wantsKit = room.main.free > 1 && items.filter(healingKit).length < 2 && coins >= 100;
  // A stale price cannot predict today's sale. But a distant blocked
  // shop that refused every category we carry is a poor retry while
  // there is no room or budget to buy. Keep local observations, new
  // categories and actual resupply needs eligible immediately.
  const previous = site.quote?.terms;
  if (!quote && age < 6 * 3600000 && !wantsKit && !vendor.guid && metres > 60 &&
      site.blocked && Number.isInteger(previous?.buyAcceptCategories) && available.length &&
      available.every(i => vendorAcceptability(previous, i) === VENDOR_ACCEPT.WRONG_TYPE))
    return { priority: 0 };
  const offer = quote?.kitCost > 0 && quote.kitCost <= coins - 50;
  const empty = memory.noKits?.[vendor.wcid];
  const knownEmpty = empty?.name === vendor.name && memory.elapsed - empty.at < 3600000;
  const supplier = wantsKit && (quote ? offer : site.bought != null && !knownEmpty);
  if (quote && !canSell && !(wantsKit && offer)) return { priority: 0 };
  // Prefer a known source when empty. Losing a route cannot increase
  // priority, and the usual travel caps still gate each candidate.
  if (!site.blocked && supplier && outOfKits(room, items))
    return { priority: Math.max(priority, 141), supplier: true, buyer };
  const bonus = priority && !site.blocked && canSell && site.sold != null ? 8 : 0;
  return { priority: Math.max(priority + bonus, quoted ? 139 : 0), supplier: supplier || undefined, buyer };
}

function ordinaryLoot(i, memory) {
  return i.wcid && memory.loot?.[i.guid] === i.wcid && !i.attuned && !i.bonded &&
    !i.equipMask && !i.requiresBackpackSlot && i.value > 0 && i.stackSize === 1 &&
    [1, 2, 4, 8].includes(i.itemType);
}

export function surplus(items, memory) {
  return items.filter(i => ordinaryLoot(i, memory) && items.some(other => other.wcid === i.wcid && other.guid !== i.guid));
}

// After the blacksmith paid us, Sanamar had 22 free slots but only
// one on the character. Let VTank move one piece of loot to a side
// pack to make room for a kit, preserving a main slot for change.
export function roomForKit(items, memory, room, makeQuestRoom = false) {
  if (!memory.quests.earlyExit || !room || !(room.main.free < 2) || room.freeItemSlots < 1 ||
      memory.cooldown.cram > memory.elapsed) return null;
  const kits = items.filter(healingKit).length, coins = count(items, 273);
  // Moving an existing item leaves the total number of free slots
  // unchanged. With exactly two left, put them where they are usable
  // for a first kit and change, or to receive payment for a spare.
  const tight = room.freeItemSlots === reserveSlots &&
    ((kits === 0 && coins >= 100) || (room.main.free === 0 && surplus(items, memory).length > 0));
  if (!makeQuestRoom && !tight && (room.freeItemSlots <= reserveSlots || kits >= 2 || coins < 100)) return null;
  const move = planCram(items.filter(i => i.containerId === 0 && ordinaryLoot(i, memory)), room,
    tight ? { minFree: 1 } : undefined);
  if (!move?.pack) return null;
  const { item, pack } = move;
  return { kind: "cram", key: "cram", item, pack, wcid: items.find(i => i.guid === item).wcid };
}

export function needsShop(items, memory, room) {
  if (!room || room.freeItemSlots < 1 || memory.shopAfter > memory.elapsed) return false;
  return sparesForSpace(items, memory, room).length > 0 ||
    (room.main.free > 1 && items.filter(healingKit).length < 2 && count(items, 273) >= 100);
}

function sparesForSpace(items, memory, room) {
  const full = room.heavy || room.freeItemSlots < 10;
  if (!full && room.main.free > 1) return [];
  const spares = surplus(items, memory);
  // A side-pack sale cannot free a main slot for a new purchase.
  if (room.main.free > 1) return spares;
  const main = spares.filter(i => !i.containerId);
  return full ? [...main, ...spares.filter(i => i.containerId)] : main;
}

// A quote is evidence for a future travel decision. Keep live object IDs
// and complete vendor inventories out of the remembered terms.
export function shopOrder(host, guid, items, memory, report) {
  const v = host.TryGetVendorState(guid);
  const room = tradeRoom(host, items, memory);
  if (v?.vendorGuid !== guid || !room || room.freeItemSlots < 1) return null;
  const coins = count(items, 273);
  const profile = host.TryGetVendorProfile(guid);
  const spares = sparesForSpace(items, memory, room);
  const eligible = profile?.vendorGuid === guid ? spares.filter(i =>
    vendorAcceptability(profile, i) === VENDOR_ACCEPT.OK && vendorSaleCredit(i, v) > 0) : null;
  const kit = v.items.filter(healingKit).filter(i => i.itemGuid && i.stackSize === 1)
    .sort((a, b) => vendorLineCost(a, v, 1) - vendorLineCost(b, v, 1))[0];
  const cost = kit ? vendorLineCost(kit, v, 1) : undefined;
  if (report) {
    const terms = {};
    if (eligible) {
      for (const k of ["buyAcceptCategories", "minValue", "maxValue", "hasNoMin", "hasNoMax"])
        if (Number.isFinite(profile[k]) || typeof profile[k] === "boolean") terms[k] = profile[k];
      if (Number.isFinite(v.buyMultiplier)) terms.buyMultiplier = v.buyMultiplier;
    }
    report(v.items, { stock: v.items.length, spares: spares.length, accepted: eligible?.length,
      kitCost: cost, terms: eligible ? terms : undefined });
  }
  const sale = eligible?.[0];
  if (sale) return { kind: "sell", item: sale.guid, wcid: sale.wcid, guid, coins };
  if (kit && room.main.free > 1 && items.filter(healingKit).length < 2) {
    if (cost > 0 && cost <= coins - 50)
      return { kind: "buy", guid, item: kit.itemGuid, wcid: kit.wcid, coins, before: count(items, kit.wcid) };
  }
  return null;
}
