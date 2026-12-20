// Trade notes are bonded and never drop on death. Loose pyreals drop
// half above level 5. Vendors charge 1.15x face and pay 1.0x face, so
// a round trip costs 15% of face and there is no vendor arbitrage.
import {
  PROMISSORY_NOTE_TYPE, VENDOR_ACCEPT, shopBuyPrice, shopSellPrice, unitValueOf,
  vendorAcceptability, vendorLineCost, vendorRemaining, vendorSaleCredit,
} from "../../plugins/commerce_logic.js";

export const PYREAL_WCID = 273;
export const NOTE_TYPE = PROMISSORY_NOTE_TYPE;
export const NOTE_BUY_RATE = 1.15;
export const NOTE_SELL_RATE = 1.0;
export const CASH_RESERVE = 10000;
export const CASH_FLOOR = 2000;
export const SMALL_NOTE_FACE = 5000;
export const MIN_BUY_FACE = 1000;
export const LARGE_TARGET = 20000;
export const NOTE_RETRY_MS = 1800000;
export const NOTE_BUY_AFTER_SELL_MS = 1800000;
export const DEATH_COIN_DROP = 0.5;
export const DEATH_DROP_MIN_LEVEL = 6;

export const isNote = item => (Number(item?.itemType) >>> 0) === NOTE_TYPE;

// An inventory object's value covers the entire stack. A vendor purchase
// orders one unit, whereas ACE removes the whole object on a sale.
export function noteFace(item) {
  return isNote(item) ? Math.max(0, Math.floor(Number(item?.value) || 0)) : 0;
}

export function countWcid(items, wcid) {
  return (items || []).reduce((n, i) =>
    n + (i?.wcid === wcid ? Math.max(1, Number(i.stackSize) || 1) : 0), 0);
}

export function cashOf(items) {
  return countWcid(items, PYREAL_WCID);
}

export function noteItems(items) {
  return (items || []).filter(i => isNote(i) && noteFace(i) > 0);
}

export function noteTotalFace(items) {
  return noteItems(items).reduce((sum, i) => sum + noteFace(i), 0);
}

export function smallNoteTotal(items) {
  return noteItems(items)
    .filter(i => noteFace(i) >= MIN_BUY_FACE && noteFace(i) <= SMALL_NOTE_FACE)
    .reduce((sum, i) => sum + noteFace(i), 0);
}

export function smallNoteCount(items) {
  return noteItems(items)
    .filter(i => noteFace(i) >= MIN_BUY_FACE && noteFace(i) <= SMALL_NOTE_FACE).length;
}

export function noteMath(face, buyCost = shopSellPrice(face, NOTE_TYPE, NOTE_BUY_RATE, 1),
  sellCredit = shopBuyPrice(face, NOTE_TYPE, NOTE_SELL_RATE, 1)) {
  const f = Math.max(0, Math.floor(Number(face) || 0));
  const buy = Math.max(0, Math.floor(Number(buyCost) || 0));
  const sell = Math.max(0, Math.floor(Number(sellCredit) || 0));
  const fee = buy - sell;
  return {
    face: f, buyCost: buy, sellCredit: sell, fee,
    feePct: f > 0 ? fee / f : null,
    cashLossPct: buy > 0 ? fee / buy : null,
    breakEvenRisk: buy > 0 ? fee / (DEATH_COIN_DROP * buy) : null,
    arbitrage: sell > buy,
  };
}

export function cashReserve(c) {
  const focus = c?.magic && c.magic.training >= 2 && !c.magic.focus &&
    (c.stats?.level ?? 0) >= 10 ? 25000 : 0;
  return CASH_RESERVE + focus;
}

export function noteNeeds(c, items, room) {
  if (!items?.length || !room?.main || !Number.isInteger(room.main.free) ||
      !Number.isInteger(room.freeItemSlots)) return null;
  const cash = cashOf(items);
  const reserve = cashReserve(c);
  const notes = noteItems(items);
  const noteTotal = noteTotalFace(items);
  const smallTotal = smallNoteTotal(items);
  const smallCount = smallNoteCount(items);
  const now = c?.now ?? c?.memory?.elapsed ?? 0;
  if (notes.length && cash < CASH_FLOOR && room.main.free >= 1) {
    return { mode: "sell", cash, reserve, floor: CASH_FLOOR, needed: CASH_FLOOR - cash,
      notes, noteTotal, smallTotal, smallCount };
  }
  if (now < (c?.memory?.noteBuyAfter ?? -Infinity)) return null;
  const budget = cash - reserve;
  if (budget >= 1150 && room.main.free >= 2 && room.freeItemSlots >= 2) {
    return { mode: "buy", cash, reserve, budget, notes, noteTotal, smallTotal, smallCount,
      slots: Math.min(room.main.free, room.freeItemSlots) - 1 };
  }
  return null;
}

export function chooseNoteBuy(stock, budget, state = {}) {
  if (!(budget >= 1150) || !Array.isArray(stock) || !stock.length) return null;
  if ((state.slots ?? Infinity) <= 0) return null;
  const available = stock.filter(n => n && n.itemGuid && n.face >= MIN_BUY_FACE &&
    n.cost > 0 && n.cost <= budget && (n.remaining == null || n.remaining > 0));
  if (!available.length) return null;
  const projected = (state.noteTotal || 0) + Math.floor(budget / NOTE_BUY_RATE);
  if ((state.smallCount ?? 0) === 0 && (state.smallTotal ?? 0) < SMALL_NOTE_FACE &&
      projected >= LARGE_TARGET) {
    const small = available.filter(n => n.face <= SMALL_NOTE_FACE)
      .sort((a, b) => b.face - a.face || a.cost - b.cost)[0];
    if (small) return small;
  }
  const floor = Math.min(50000, Math.max(MIN_BUY_FACE, Math.floor(budget / 10)));
  return available.filter(n => n.face >= floor)
    .sort((a, b) => b.face - a.face || a.cost - b.cost)[0] || null;
}

export function chooseNoteSell(notes, needed) {
  const list = (notes || []).filter(n => noteFace(n) > 0)
    .map(n => ({ ...n, face: noteFace(n) }))
    .sort((a, b) => a.face - b.face || (a.guid ?? 0) - (b.guid ?? 0));
  if (!list.length || !(needed > 0)) return null;
  const covering = list.find(n => n.face >= needed);
  if (!covering) return list[list.length - 1];
  // Keep the cheapest cover using at most six whole inventory rows.
  // Only subtotals below the cash shortfall need further work. Re-plan
  // from live inventory after each sale instead of queuing a batch.
  let best = { total: covering.face, first: covering };
  const sums = new Map([[0, 0]]);
  for (const row of list) {
    if (row.face >= needed) break;
    // Snapshot the previous sums so a row cannot be used twice.
    for (const [sum, used] of [...sums]) {
      const total = sum + row.face;
      const count = used + 1;
      if (total >= needed) {
        if (total < best.total) best = { total, first: row };
      } else if (count < 6 && count < (sums.get(total) ?? Infinity)) {
        sums.set(total, count);
      }
    }
  }
  return best.first;
}

export function noteMarket(m, needs, shop, key, metres) {
  if (!needs || shop?.kind !== "vendor" || !(metres <= 270)) return 0;
  const now = m?.elapsed ?? 0;
  if ((m?.cooldown?.[key] ?? 0) > now || (m?.shopAfter ?? 0) > now) return 0;
  const learned = m?.noteMarkets?.[key];
  if (learned?.after > now) return 0;
  const lead = /\b(shopkeep(?:er)?|merchant|grocer|pawn|barkeep|healer|blacksmith|archmage|scrivener|provisioner)\b/i
    .test(shop.name || "");
  if (needs.mode === "buy") {
    if (learned && Array.isArray(learned.faces) && learned.faces.length === 0 &&
        learned.at >= 0 && now - learned.at < 3600000) return 0;
    if (!learned?.faces?.length && !lead && metres > 5) return 0;
    const floor = Math.min(50000, Math.max(MIN_BUY_FACE, Math.floor((needs.budget ?? 0) / 10)));
    if (learned?.faces?.length && Math.max(...learned.faces) < floor) return 0;
    return learned?.faces?.length ? 176 : 172;
  }
  if (needs.mode === "sell") {
    if (learned?.buys === false && learned.at >= 0 && now - learned.at < 3600000) return 0;
    if (!learned?.buys && !lead && metres > 5) return 0;
    return needs.cash < 500 ? 186 : 174;
  }
  return 0;
}

export function noteOrder(c, vendor, items, room, key) {
  if (!vendor?.vendorGuid || !Array.isArray(vendor.items) || !room || !items?.length) return null;
  const stockNotes = vendor.items.filter(i => i?.itemGuid && isNote(i) && vendorRemaining(i) > 0);
  const profile = c.bot?.host?.TryGetVendorProfile?.(vendor.vendorGuid);
  const buysNotes = !!(profile && Number.isInteger(profile.buyAcceptCategories) &&
    (profile.buyAcceptCategories & NOTE_TYPE));
  const faces = [...new Set(stockNotes.map(unitValueOf).filter(v => v > 0))].sort((a, b) => a - b);
  const market = (c.memory.noteMarkets ??= {});
  const prior = market[key];
  const stamp = { at: c.now, faces, buys: buysNotes, count: stockNotes.length };
  if (!prior || prior.count !== stamp.count || prior.buys !== stamp.buys ||
      prior.faces?.join(",") !== faces.join(",") || c.now - (prior.at ?? -Infinity) >= 3600000) {
    c.emit("note-quote", { key, faces, count: stockNotes.length, buysNotes,
      buyRate: NOTE_BUY_RATE, sellRate: NOTE_SELL_RATE, feePct: NOTE_BUY_RATE - NOTE_SELL_RATE,
      deathDropPct: 50, ...(faces.length ? noteMath(faces[0]) : {}) });
  }
  market[key] = { ...(prior || {}), ...stamp };
  if (!Number.isInteger(room.main?.free) || !Number.isInteger(room.freeItemSlots)) return null;
  const needs = noteNeeds(c, items, room);
  if (!needs) return null;
  if (needs.mode === "sell") {
    if (!buysNotes) return null;
    const slots = Math.min(room.main.free, room.freeItemSlots);
    const candidates = needs.notes.filter(n => n.guid && n.itemType === NOTE_TYPE &&
      Number.isSafeInteger(n.stackSize ?? 1) && (n.stackSize ?? 1) > 0 &&
      vendorAcceptability(profile, n) === VENDOR_ACCEPT.OK &&
      vendorSaleCredit(n, vendor, n.stackSize) === noteFace(n) &&
      Math.ceil(noteFace(n) / 25000) <= slots);
    const chosen = chooseNoteSell(candidates, needs.needed);
    if (!chosen) return null;
    const face = noteFace(chosen);
    const amount = chosen.stackSize ?? 1;
    const credit = vendorSaleCredit(chosen, vendor, amount);
    const math = noteMath(face, shopSellPrice(face, NOTE_TYPE, NOTE_BUY_RATE, 1), credit);
    c.emit("note-policy", { action: "sell", key, wcid: chosen.wcid, face,
      buyCost: math.buyCost, sellCredit: math.sellCredit, fee: math.fee,
      feePct: math.feePct, cashLossPct: math.cashLossPct, breakEvenRisk: math.breakEvenRisk,
      arbitrage: math.arbitrage, cash: needs.cash, reserve: needs.reserve,
      noteTotal: needs.noteTotal, smallTotal: needs.smallTotal, needed: needs.needed,
      reason: "cash-below-floor" });
    return { kind: "sell", guid: vendor.vendorGuid, item: chosen.guid, wcid: chosen.wcid,
      amount, coins: needs.cash, quoted: credit, noteSell: true, noteFace: face,
      noteFee: math.fee, noteFeePct: math.feePct, noteBreakEven: math.breakEvenRisk };
  }
  if (needs.mode === "buy") {
    if (!stockNotes.length) {
      market[key] = { ...(market[key] || {}), at: c.now, faces: [], buys: buysNotes,
        after: c.now + NOTE_RETRY_MS };
      return null;
    }
    const rows = stockNotes.map(i => {
      const face = unitValueOf(i);
      return { ...i, face, cost: vendorLineCost(i, vendor, 1), remaining: vendorRemaining(i) };
    }).filter(r => r.face >= MIN_BUY_FACE && r.cost > 0 && r.remaining > 0);
    const chosen = chooseNoteBuy(rows, needs.budget, {
      noteTotal: needs.noteTotal, smallTotal: needs.smallTotal, smallCount: needs.smallCount,
      slots: Math.min(room.main.free, room.freeItemSlots) - 1,
    });
    if (!chosen) {
      market[key] = { ...(market[key] || {}), at: c.now, after: c.now + NOTE_RETRY_MS };
      return null;
    }
    const face = chosen.face;
    const cost = chosen.cost;
    const credit = vendorSaleCredit(chosen, vendor);
    const math = noteMath(face, cost, credit);
    const before = countWcid(items, chosen.wcid);
    c.emit("note-policy", { action: "buy", key, wcid: chosen.wcid, face,
      buyCost: math.buyCost, sellCredit: math.sellCredit, fee: math.fee,
      feePct: math.feePct, cashLossPct: math.cashLossPct, breakEvenRisk: math.breakEvenRisk,
      arbitrage: math.arbitrage, cash: needs.cash, reserve: needs.reserve,
      budget: needs.budget, noteTotal: needs.noteTotal, smallTotal: needs.smallTotal,
      projectedFace: (needs.noteTotal || 0) + Math.floor(needs.budget / NOTE_BUY_RATE),
      reason: "excess-above-reserve" });
    return { kind: "buy", guid: vendor.vendorGuid, item: chosen.itemGuid, wcid: chosen.wcid,
      amount: 1, coins: needs.cash, before, quoted: cost, noteBuy: true, noteFace: face,
      noteFee: math.fee, noteFeePct: math.feePct, noteBreakEven: math.breakEvenRisk };
  }
  return null;
}
