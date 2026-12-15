import { test } from "node:test";
import assert from "node:assert/strict";
import { createInventoryMgr } from "../rynth/vt/support/inventory_mgr.js";
import { nextSalvageSale, parsePackRules, sortPacks } from "../rynth/vt/support/pack_jobs.js";
import { makeBus, makeClock, makeHost, makeOptions, row } from "../rynth/testdata/vt/support/fakes.mjs";

const packs = [11, 12].map((id, idx) => row(id, "Pack", { itemType: 512, itemsCapacity: 5, requiresBackpackSlot: true, placement: 1 - idx }));
const rules = { Rules: [
  { On: false, Names: ["gold"], Pack: 2 },
  { Classes: [39], Names: ["gold"], Pack: 2, PackId: 12 },
  { Classes: ["gem"], Pack: 2 },
] };
const bag = row(42, "Salvage (Silver)", { itemType: 0x40000000, bonded: 1, value: 500 });
const gem = row(45, "Gold nugget", { itemType: 0x800 });
function setup(values) {
  const clock = makeClock(), bus = makeBus(), host = makeHost(clock, { me: 1234 });
  const vendor = { vendorGuid: 55, buyAcceptCategories: 0x40000000, buyMultiplier: 0.8 };
  host.inv = [bag, gem, ...packs].map(r => ({ ...r }));
  const profile = { classify(guid, { out }) { out.action = null; return "skip"; } };
  Object.assign(host, {
    TryGetVendorProfile: () => vendor, HasAppraisalData: () => true, TryGetObjectStringProperty: () => "",
    TryGetObjectDataIdProperty: () => 0, TryGetObjectBoolProperty: () => undefined,
    SellToVendor(g, rows) { this.calls.push(["sell", g, rows]); return true; },
    RequestId(g) { this.calls.push(["identify", g]); return true; },
  });
  const bot = { kernel: { running: true } };
  const mgr = createInventoryMgr({ host, options: makeOptions(values), bot, subscribe: bus.on, getClassify: () => profile.classify, now: clock.now });
  function tick(held = false) {
    clock.advance(2100);
    mgr.reflex.tick(clock.t, { held, kernelAction: "Idle" });
  }
  return { mgr, bot, host, tick, profile, vendor, bus };
}

test("class or substring, first match wins, GUID before slot, full and missing packs", () => {
  const parsed = parsePackRules(JSON.stringify(rules));
  const room = { packs: [{ guid: 11, free: 2 }, { guid: 12, free: 2 }] };
  assert.deepEqual(sortPacks([bag, ...packs], room, parsed).move, { item: 42, pack: 12 });
  assert.deepEqual(sortPacks([gem, ...packs], room, parsed).move, { item: 45, pack: 12 });
  room.packs[1].free = 0;
  const full = sortPacks([bag, ...packs], room, parsed);
  assert.ok(full.reserved.has(bag.guid));
  assert.equal(full.move, undefined);
  parsed[0].id = 90;
  assert.deepEqual(sortPacks([bag, ...packs], room, parsed).move, { item: 42, pack: 11 });
  assert.deepEqual(parsePackRules("[oops"), []);
});

test("sorting runs one move at a time and waits for the destination pack", () => {
  const { mgr, host, tick } = setup({ PackSortRules: JSON.stringify(rules), EnableAutocram: true });
  tick(true);
  assert.deepEqual(host.calls, []);
  tick();
  host.inv[0].containerId = 11;
  tick();
  assert.equal(mgr.status().pending.kind, "sort");
  assert.deepEqual(host.calls, [["MoveItemToContainer", 42, 12, 0]]);
  host.inv[0].containerId = 12;
  tick();
  assert.equal(mgr.status().sorts, 1);
  tick();
  assert.deepEqual(host.calls[1], ["MoveItemToContainer", 45, 12, 0]);
});

test("sale requires opt-in, running bot, active vendor, profile and identification", () => {
  const s = setup({});
  s.bus.emit({ type: "vendorOpen", guid: 55 });
  s.tick();
  assert.deepEqual(s.host.calls, []);
  const { bot, tick, host, mgr, bus, profile } = setup({ SellSalvageBags: true });
  tick();
  bot.kernel.running = false;
  bus.emit({ type: "vendorOpen", guid: 55 });
  tick();
  bot.kernel.running = true;
  const fn = profile.classify;
  profile.classify = null;
  tick();
  assert.deepEqual(host.calls, []);
  profile.classify = fn;
  host.HasAppraisalData = () => false;
  tick();
  assert.deepEqual(host.calls, [["identify", 42]]);
  host.HasAppraisalData = () => true;
  tick();
  tick();
  assert.deepEqual(host.calls[1], ["sell", 55, [{ itemGuid: 42, amount: 1 }]]);
  host.inv.shift();
  tick();
  assert.equal(mgr.status().sales, 1);
  bus.emit({ type: "vendorClose" });
  host.inv.push(bag);
  tick();
  assert.equal(host.calls.length, 2);
});

test("protection checks run before selling, including a Keep # rule whose count is met", () => {
  const { host, profile, vendor } = setup({});
  const check = (r = bag, classify = profile.classify, free = 2) =>
    nextSalvageSale(host, [r], { main: { free } }, 55, classify, new Set(), () => false);
  assert.equal(check().kind, "sell");
  for (const diff of [{ equipMask: 2 }, { attuned: 1 }, { itemType: 0x80 }, { value: 0 }])
    assert.equal(check({ ...bag, ...diff }), undefined);
  for (const action of ["keep", "keepUpTo", "salvage"]) {
    assert.equal(check(bag, (id, { out }) => { out.action = action; return "skip"; }), undefined);
  }
  assert.equal(check(bag, () => "pending"), undefined);
  assert.equal(check(bag, profile.classify, 1), undefined);
  host.TryGetObjectIntProperty = (id, key) => key === 171 ? 2 : 0;
  assert.equal(check(), undefined);
  host.TryGetObjectIntProperty = () => 0;
  vendor.alternateCurrencyWcid = 123;
  assert.equal(check(), undefined);
  vendor.alternateCurrencyWcid = 0;
  host.TryGetObjectAppraisal = () => ({ identifySuccess: false });
  assert.equal(check(), undefined);
  host.TryGetObjectAppraisal = () => ({ identifySuccess: true });
  vendor.buyAcceptCategories = 0x800;
  assert.equal(check(), undefined);
});
