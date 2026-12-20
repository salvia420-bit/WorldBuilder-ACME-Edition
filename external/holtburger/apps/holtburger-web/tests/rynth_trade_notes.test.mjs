import test from "node:test";
import assert from "node:assert/strict";
import { confirmed, transactions } from "../rynth/cybernetic/actions.js";
import { noteReturn } from "../rynth/cybernetic/resupply.js";
import {
  CASH_FLOOR, CASH_RESERVE, NOTE_TYPE, cashOf, cashReserve, chooseNoteBuy, chooseNoteSell,
  noteFace, noteMarket, noteMath, noteNeeds, noteOrder, noteTotalFace,
} from "../rynth/cybernetic/trade_notes.js";

const note = (wcid, value, guid = value) => ({
  wcid, guid, itemGuid: guid, name: `Trade Note (${value})`, value, stackSize: 1,
  itemType: NOTE_TYPE, supply: 1,
});
const pyreals = amount => ({ wcid: 273, stackSize: amount });
const room = (main = 10, free = 10) => ({ main: { free: main }, freeItemSlots: free });
const vendorState = (notes = []) => ({
  vendorGuid: 99, buyMultiplier: 0.7, sellMultiplier: 1.5,
  items: notes.map(n => ({ ...n, stackSize: 1, supply: 1 })),
});
const profile = (buys = true) => ({
  vendorGuid: 99, buyAcceptCategories: buys ? NOTE_TYPE | 1 : 1, buyMultiplier: 0.7,
});
const host = (buys = true) => ({ TryGetVendorProfile: guid => guid === 99 ? profile(buys) : null });

const stack = (size, guid = 10) => ({ ...note(2623, size * 1000, guid), stackSize: size });

function counter() {
  const events = [], sent = [];
  const h = { ...host(), snap: {}, tryClaimItemAction: () => true, releaseItemAction() {},
    SellToVendor: (_, rows) => { sent.push(...rows); return true; },
    BuyFromVendor: (_, rows) => { sent.push(...rows); return true; } };
  const c = { now: 1000, memory: { elapsed: 1000, cooldown: {}, metrics: { purchases: 0, sales: 0 } },
    bot: { host: h }, stats: { level: 24 }, emit: (type, data) => events.push({ type, ...data }),
    finish: result => assert.equal(result, "success") };
  return { c, tx: transactions(c), events, sent };
}

test("a note purchase counts units before and after consolidation, and requires both exact deltas", () => {
  const { c, tx, events } = counter();
  const order = noteOrder(c, vendorState([note(2623, 1000, 1)]),
    [pyreals(11177), stack(3), stack(2, 11)], room(), "shop");
  assert.equal(order.before, 5);
  assert.ok(tx.issue({ ...order, key: "shop" }));
  for (const items of [[pyreals(10027), stack(5)], [pyreals(10027), stack(7)],
    [pyreals(10028), stack(6)], [pyreals(11177), stack(6)]]) {
    tx.reconcile({}, items);
    assert.ok(c.memory.pending);
    assert.equal(c.memory.noteLedger, undefined);
  }
  c.now += 500;
  tx.reconcile({}, [pyreals(10027), stack(6)]);
  assert.equal(c.memory.pending, null);
  assert.equal(c.memory.noteLedger.faceBought, 1000);
  assert.equal(c.memory.noteLedger.fees, 150);
  assert.equal(c.memory.noteLedger.noteTotal, 6000);
  assert.equal(events.filter(e => e.type === "note-trade").length, 1);
});

test("stock quotes and the fee for a one-note order use the unit denomination", () => {
  const { c, events } = counter();
  const vendor = { ...vendorState(), items: [stack(5)] };
  const order = noteOrder(c, vendor, [pyreals(11150)], room(), "shop");
  assert.deepEqual(c.memory.noteMarkets.shop.faces, [1000]);
  assert.equal(order.noteFace, 1000);
  assert.equal(order.quoted, 1150);
  assert.equal(order.noteFee, 150);
  assert.equal(events.find(e => e.type === "note-policy").arbitrage, false);
});

test("a whole stack sale requires removal and exact credit before suppressing purchases", () => {
  const { c, tx, events, sent } = counter();
  const big = note(2626, 50000, 11);
  const order = noteOrder(c, vendorState(), [pyreals(250), stack(2), big], room(), "shop");
  assert.equal(order.quoted, 2000);
  assert.equal(order.noteFee, 300);
  assert.ok(tx.issue({ ...order, key: "shop" }));
  assert.deepEqual(sent, [{ itemGuid: 10, amount: 2 }]);
  tx.reconcile({}, [pyreals(1250), big]);
  tx.reconcile({}, [pyreals(2250), stack(2), big]);
  assert.equal(c.memory.noteBuyAfter, undefined);
  assert.equal(c.memory.noteLedger, undefined);
  c.now += 500;
  tx.reconcile({}, [pyreals(2250), big]);
  assert.equal(c.memory.noteLedger.faceSold, 2000);
  assert.equal(c.memory.noteLedger.fees, 0);
  assert.equal(c.memory.noteLedger.noteTotal, 50000);
  assert.equal(events.filter(e => e.type === "note-trade").length, 1);
  c.now += 1800000 - 1;
  assert.equal(noteNeeds(c, [pyreals(15000), big], room()), null);
  c.now++;
  assert.equal(noteNeeds(c, [pyreals(15000), big], room()).mode, "buy");
});

test("the six-sale limit applies to the required small notes, not the whole wallet", () => {
  const many = Array.from({ length: 9 }, (_, i) => stack(1, i + 1));
  assert.equal(chooseNoteSell([...many, note(2624, 5000)], 1750).value, 1000);
  assert.equal(chooseNoteSell([...many, note(2625, 10000)], 6000).value, 1000);
  assert.equal(chooseNoteSell([...many, note(2625, 10000)], 7000).value, 10000);
  assert.equal(chooseNoteSell([stack(3), note(2624, 5000)], 1750).value, 3000);
  assert.equal(chooseNoteSell([stack(1), note(2624, 5000)], 1750).value, 5000);
});

test("a sale needs space for all coin stacks and a consistent inventory value", () => {
  const { c } = counter();
  const sell = (n, slots) => noteOrder(c, vendorState(), [pyreals(500), n], slots, "shop");
  assert.equal(sell(stack(2), room(1, 1)).quoted, 2000);
  assert.equal(sell(stack(26), room(1, 2)), null);
  assert.equal(sell(stack(26), room(2, 1)), null);
  assert.equal(sell(stack(51), room(2, 2)), null);
  assert.equal(sell({ ...stack(2), value: 2001 }, room()), null);
  assert.equal(sell({ ...stack(2), stackSize: 0 }, room()), null);
});

test("trade-note fee math matches the 15% tax and death-drop break-even", () => {
  const m = noteMath(10000);
  assert.equal(m.face, 10000);
  assert.equal(m.buyCost, 11500);
  assert.equal(m.sellCredit, 10000);
  assert.equal(m.fee, 1500);
  assert.equal(m.feePct, 0.15);
  assert.ok(Math.abs(m.cashLossPct - 1500 / 11500) < 1e-12);
  assert.ok(Math.abs(m.breakEvenRisk - 1500 / (0.5 * 11500)) < 1e-12);
  assert.equal(m.arbitrage, false);
  assert.equal(noteMath(50000).buyCost, 57500);
  assert.equal(noteMath(100).buyCost, 115);
});

test("noteNeeds protects excess cash, keeps a working reserve, and sells only when cash is low", () => {
  const c = { now: 1000, memory: { elapsed: 1000 }, magic: { training: 2, focus: true }, stats: { level: 16 } };
  const buy = noteNeeds(c, [pyreals(192021)], room());
  assert.equal(buy.mode, "buy");
  assert.equal(buy.reserve, CASH_RESERVE);
  assert.equal(buy.budget, 192021 - CASH_RESERVE);

  const quiet = noteNeeds(c, [pyreals(5000)], room());
  assert.equal(quiet, null);

  const sell = noteNeeds(c, [pyreals(500), note(2623, 1000), note(2624, 5000)], room());
  assert.equal(sell.mode, "sell");
  assert.equal(sell.needed, CASH_FLOOR - 500);

  const waiting = { ...c, memory: { elapsed: 1000, noteBuyAfter: 2000 } };
  assert.equal(noteNeeds(waiting, [pyreals(192021)], room()), null);

  const focus = { ...c, magic: { training: 2, focus: false } };
  assert.equal(cashReserve(focus), CASH_RESERVE + 25000);
  assert.equal(noteNeeds(focus, [pyreals(30000)], room()), null);
  assert.equal(noteNeeds(focus, [pyreals(50000)], room()).budget, 15000);

  assert.equal(noteNeeds(c, [pyreals(192021)], room(1, 10)), null);
});

test("chooseNoteBuy builds a small-note buffer first and then uses large denominations", () => {
  const stock = [note(2626, 50000, 1), note(2625, 10000, 2), note(2624, 5000, 3), note(2623, 1000, 4)]
    .map(n => ({ ...n, face: noteFace(n), cost: Math.ceil(1.15 * noteFace(n) - 0.1), remaining: 1 }));
  const first = chooseNoteBuy(stock, 182021, { noteTotal: 0, smallTotal: 0, smallCount: 0, slots: 5 });
  assert.equal(first.face, 5000);
  const bulk = chooseNoteBuy(stock, 176271, { noteTotal: 5000, smallTotal: 5000, smallCount: 1, slots: 4 });
  assert.equal(bulk.face, 50000);
  const small = chooseNoteBuy(stock, 3000, { noteTotal: 5000, smallTotal: 5000, smallCount: 1, slots: 4 });
  assert.equal(small.face, 1000);
  const smallOnly = stock.filter(n => n.face <= 1000);
  assert.equal(chooseNoteBuy(smallOnly, 199000, { noteTotal: 5000, smallTotal: 5000, smallCount: 1, slots: 4 }), null);
  const large = [...stock, { wcid: 20628, itemGuid: 9, face: 150000, cost: 172500, remaining: 1 },
    { wcid: 2627, itemGuid: 8, face: 100000, cost: 115000, remaining: 1 }];
  assert.equal(chooseNoteBuy(large, 199000, { noteTotal: 5000, smallTotal: 5000, smallCount: 1, slots: 4 }).face, 150000);
  assert.equal(chooseNoteBuy(stock, 500, { slots: 4 }), null);
  assert.equal(chooseNoteBuy(stock, 100000, { slots: 0 }), null);
  assert.equal(chooseNoteBuy(stock.map(n => ({ ...n, remaining: 0 })), 100000, { slots: 4 }), null);
});

test("chooseNoteSell avoids breaking a big note when smaller notes cover the need", () => {
  const notes = [note(2623, 1000, 1), note(2624, 5000, 2), note(2626, 50000, 3)];
  assert.equal(chooseNoteSell(notes, 900).value, 1000);
  assert.equal(chooseNoteSell(notes, 6000).value, 5000);
  assert.equal(chooseNoteSell(notes.filter(n => n.value !== 5000), 1000).value, 1000);
  assert.equal(chooseNoteSell(notes, 30000).value, 50000);
  assert.equal(chooseNoteSell([note(2626, 50000, 3)], 900).value, 50000);
  assert.equal(chooseNoteSell(notes, 0), null);
});

test("noteOrder buys properly sized notes and records the tax and vendor stock", () => {
  const events = [];
  const c = {
    now: 1000, memory: { elapsed: 1000 }, magic: { training: 2, focus: true },
    stats: { level: 16 }, bot: { host: host() }, emit: (type, data) => events.push({ type, ...data }),
  };
  const vendor = vendorState([note(2626, 50000, 1), note(2625, 10000, 2), note(2624, 5000, 3), note(2623, 1000, 4)]);
  const order = noteOrder(c, vendor, [pyreals(192021)], room(), "shop:99:abc");
  assert.equal(order.kind, "buy");
  assert.equal(order.wcid, 2624);
  assert.equal(order.quoted, 5750);
  assert.equal(order.noteBuy, true);
  assert.equal(order.noteFace, 5000);
  assert.equal(order.noteFee, 750);
  assert.ok(events.some(e => e.type === "note-quote" && e.faces.includes(50000) && e.buysNotes));
  const policy = events.find(e => e.type === "note-policy" && e.action === "buy");
  assert.equal(policy.feePct, 0.15);
  assert.equal(policy.arbitrage, false);
  assert.equal(c.memory.noteMarkets["shop:99:abc"].faces.join(","), "1000,5000,10000,50000");
});

test("noteOrder sells the smallest sufficient note and rejects vendors that do not buy notes", () => {
  const events = [];
  const c = {
    now: 1000, memory: { elapsed: 1000 }, magic: { training: 2, focus: true },
    stats: { level: 16 }, bot: { host: host() }, emit: (type, data) => events.push({ type, ...data }),
  };
  const notes = [note(2623, 1000, 10), note(2624, 5000, 11), note(2626, 50000, 12)];
  const order = noteOrder(c, vendorState([]), [pyreals(1100), ...notes], room(), "shop:99:abc");
  assert.equal(order.kind, "sell");
  assert.equal(order.wcid, 2623);
  assert.equal(order.quoted, 1000);
  assert.equal(order.noteSell, true);
  assert.ok(events.some(e => e.type === "note-policy" && e.action === "sell" && e.feePct === 0.15));
  const noBuyer = { ...c, memory: { elapsed: 1000 }, bot: { host: host(false) } };
  assert.equal(noteOrder(noBuyer, vendorState([]), [pyreals(1100), ...notes], room(), "shop:99:abc"), null);
});

test("noteMarket chooses known vendors and respects empty-stock backoff", () => {
  const needs = { mode: "buy", cash: 200000, reserve: 10000, budget: 190000 };
  const shop = { kind: "vendor", name: "Shopkeeper" };
  assert.equal(noteMarket({ elapsed: 1000 }, needs, shop, "shop:99:abc", 40), 172);
  const learned = { elapsed: 1000, noteMarkets: { "shop:99:abc": { at: 900, faces: [5000, 50000], buys: true } } };
  assert.equal(noteMarket(learned, needs, shop, "shop:99:abc", 40), 176);
  const tiny = { elapsed: 1000, noteMarkets: { "shop:99:abc": { at: 900, faces: [100, 500, 1000], buys: true } } };
  assert.equal(noteMarket(tiny, needs, shop, "shop:99:abc", 40), 0);
  const empty = { elapsed: 1000, noteMarkets: { "shop:99:abc": { at: 900, faces: [], buys: true } } };
  assert.equal(noteMarket(empty, needs, shop, "shop:99:abc", 40), 0);
  const backoff = { elapsed: 1000, noteMarkets: { "shop:99:abc": { at: 900, faces: [5000], buys: true, after: 1500 } } };
  assert.equal(noteMarket(backoff, needs, shop, "shop:99:abc", 40), 0);
  assert.equal(noteMarket(learned, needs, { kind: "creature", name: "Drudge" }, "x", 40), 0);
});

test("note buy and sell orders confirm through the normal transaction checks", () => {
  const buy = { kind: "buy", sent: true, quoted: 5750, coins: 192021, wcid: 2624, before: 0, amount: 1 };
  const afterBuy = [pyreals(192021 - 5750), note(2624, 5000, 3)];
  assert.equal(confirmed(buy, { stats: {}, items: afterBuy, pose: {}, host: {} }), true);
  assert.equal(cashOf(afterBuy), 186271);
  assert.equal(noteTotalFace(afterBuy), 5000);
  const sell = { kind: "sell", sent: true, quoted: 1000, coins: 1100, wcid: 2623, item: 10 };
  const afterSell = [pyreals(2100), note(2624, 5000, 11)];
  assert.equal(confirmed(sell, { stats: {}, items: afterSell, pose: {}, host: {} }), true);
});

test("noteReturn recalls a distant, safe pilot to a town vendor when excess cash is large", () => {
  const home = { objCellId: 0x86020000, x: 10, y: 10, z: 0, at: 500 };
  const far = { objCellId: 0x86020000, x: 600, y: 10, z: 0 };
  const vendor = { kind: "vendor", name: "Shopkeeper", wcid: 123, via: "placed",
    objCellId: 0x86020000, x: 20, y: 10, z: 0 };
  const make = (extra = {}) => {
    const bag = extra.room || room(10, 10);
    return {
      now: 1000,
      memory: { elapsed: 1000, returnPoint: home, meleeBuild: true, quests: { earlyExit: true },
        ...(extra.memory || {}) },
      stats: { level: 16, vitals: { 1: { current: 100, max: 100 }, 3: { current: 100, max: 120 } } },
      magic: { training: 2, focus: true },
      bot: { combat: { locked: false, underAttack: () => false },
        host: { RecallToLifestone: () => true, nearbyRangeM: 48, TryGetPackRoomCached: () => bag } },
      research: { trade: {}, townBuyers: [vendor] },
      ...(extra.c || {}),
    };
  };
  const key = noteReturn(make(), far, [pyreals(192021)], []);
  assert.ok(key && key.startsWith("shop:123:"));
  const indoor = make();
  indoor.research.townBuyers = [{ ...vendor, objCellId: 0x86020100 }];
  assert.ok(noteReturn(indoor, far, [pyreals(192021)], [])?.startsWith("shop:123:"));
  assert.equal(noteReturn(make(), far, [pyreals(5000)], []), undefined);
  assert.equal(noteReturn(make(), far, [pyreals(192021)], [{ kind: "creature", x: 620, y: 10, z: 0, objCellId: 0x86020000 }]), undefined);
  assert.equal(noteReturn(make({ memory: { shopAfter: 2000 } }), far, [pyreals(192021)], []), undefined);
  assert.equal(noteReturn(make({ memory: { recallAfter: 2000 } }), far, [pyreals(192021)], []), undefined);
  assert.equal(noteReturn(make(), { ...far, x: 100 }, [pyreals(192021)], []), undefined);
  assert.equal(noteReturn(make({ room: room(1, 10) }), far, [pyreals(192021)], []), undefined);
});
