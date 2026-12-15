import { vendorLineCost, vendorSaleCredit, vendorAcceptability, vendorRejectText,
  countCurrency, PYREAL_WCID, vendorRemaining } from "../plugins/commerce_logic.js";
import { fillDraft } from "../plugins/component_restock.js";
import { componentTargets, content } from "./content.js";
import { invalid } from "./contract.mjs";

function snapshot(s, id) {
  if (!id || s.ui.currentVendor?.() !== id) throw invalid("Open the matching vendor first");
  const profile = s.host.TryGetVendorProfile(id), state = s.host.TryGetVendorState(id);
  if (!state || !profile) throw invalid("Vendor closed");
  const inventory = s.host.TryGetPlayerInventory();
  const currency = profile.alternateCurrencyWcid || PYREAL_WCID;
  const balance = currency === PYREAL_WCID ? s.host.TryGetCoins() : countCurrency(inventory, currency);
  return { vendor: { ...profile, ...state, vendorGuid: id }, inventory, currency, balance };
}

function quote({ vendor, inventory, currency, balance }, draft) {
  const stock = new Map(vendor.items.map(i => [i.itemGuid, i]));
  const owned = new Map(inventory.map(i => [i.guid, i]));
  const seen = new Set();
  const buys = (draft.buys ?? []).map(({ item, amount }) => {
    const i = stock.get(item);
    if (!i || seen.has(item) || !Number.isInteger(amount) || amount < 1 ||
        amount > Math.min(vendorRemaining(i), 5000)) throw invalid("Invalid purchase or stock changed");
    seen.add(item);
    return { item, amount, total: vendorLineCost(i, vendor, amount), mergeKey: i.wcid };
  });
  const sells = (draft.sells ?? []).map(item => {
    const i = owned.get(item);
    if (!i || i.equipMask || seen.has(item) || inventory.some(row => row.containerId === item))
      throw invalid("Unavailable sale item or nonempty pack");
    seen.add(item);
    const code = vendorAcceptability(vendor, i);
    if (code) throw invalid(vendorRejectText(code));
    return { item, amount: i.stackSize || 1, total: vendorSaleCredit(i, vendor, i.stackSize || 1) };
  });
  const sum = rows => rows.reduce((n, row) => n + row.total, 0);
  const projected = balance - sum(buys) + (currency === PYREAL_WCID ? sum(sells) : 0);
  const currencies = [{ name: vendor.alternateCurrencyName || "Pyreal", wcid: currency, current: balance, projected }];
  if (currency !== PYREAL_WCID && sells.length) {
    const current = countCurrency(inventory, PYREAL_WCID);
    currencies.push({ name: "Pyreal", wcid: PYREAL_WCID, current, projected: current + sum(sells) });
  }
  return { buys, sells, currencies, affordable: projected >= 0 };
}

export async function previewVendor(s, p) {
  const sequence = ++s.vendorSequence;
  const answer = { kind: "vendor", sequence, vendor: p.vendor };
  try {
    const components = p.fill ? await content(s, { kind: "content-spell-components" }) : [];
    s.assertWorld();
    const state = snapshot(s, p.vendor);
    const base = quote(state, p);
    const fill = p.fill && fillDraft({ ...state, items: state.vendor.items, components, targets: componentTargets(s).targets,
      buys: p.buys ?? [], sells: p.sells ?? [], category: p.fill.category,
      budget: p.fill.budget ?? state.balance + (state.currency === PYREAL_WCID ? base.sells.reduce((n,r) => n+r.total, 0) : 0) });
    return { ...answer, outcome: { kind: "ready", quote: fill ? quote(state, fill.draft) : base, fill } };
  } catch (error) {
    return { ...answer, outcome: { kind: "rejected", reason: error.message ?? String(error) } };
  }
}

function quantity(rows, wcid) {
  return rows.filter(r => r.wcid === wcid).reduce((n, r) => n + (r.stackSize || 1), 0);
}

// ACE emits independent sale and purchase acknowledgements. Require the
// inventory transition as well, especially before spending sale proceeds.
export class VendorOrders {
  constructor(s) { this.s = s; }
  start(c, id) {
    if (this.active || this.s.busy) throw invalid("Wait for the current order or use");
    const state = snapshot(this.s, c.vendor);
    const order = quote(state, c);
    if (!order.sells.length && !order.buys.length) throw invalid("Empty order");
    if (!order.affordable) throw invalid("Insufficient currency");
    this.active = { c, order, id, sequence: ++this.s.vendorSequence, sold: [], currency: state.currency };
    try { this.send(state, order.sells.length ? "selling" : "buying"); }
    catch (error) { this.active = null; throw error; }
  }
  send(state, phase) {
    const { h } = this.s;
    const job = this.active, { order, c } = job;
    const selling = phase === "selling";
    const lines = selling ? order.sells : order.buys;
    const ids = Uint32Array.from(lines, i => i.item), amounts = Int32Array.from(lines, i => i.amount);
    Object.assign(job, { phase, before: state.inventory, deadline: performance.now() + 15000, checkAfter: 0 });
    if (selling) h.sellToVendor(c.vendor, ids, amounts);
    else h.buyFromVendor(c.vendor, ids, amounts, state.vendor.alternateCurrencyWcid || undefined);
    this.s.beginUse(selling ? "sell" : "buy", null, false);
  }
  tick(now) {
    const job = this.active;
    if (!job || now < job.checkAfter) return;
    job.checkAfter = now + 100;
    const { c, order, phase, before } = job;
    try {
      const state = snapshot(this.s, c.vendor);
      if (phase === "selling") {
        job.sold = order.sells.filter(r => !state.inventory.some(i => i.guid === r.item)).map(r => r.item);
        if (job.sold.length === order.sells.length) {
          if (!order.buys.length) return this.finish();
          const fresh = quote(state, { buys: c.buys });
          if (job.currency !== state.currency || JSON.stringify(fresh.buys) !== JSON.stringify(order.buys))
            return this.finish("Vendor offer changed");
          if (fresh.affordable) {
            this.s.endUse(null);
            return this.send(state, "buying");
          }
        }
      } else {
        const expected = new Map();
        for (const row of order.buys) expected.set(row.mergeKey, (expected.get(row.mergeKey) ?? 0) + row.amount);
        if ([...expected].every(([wcid, n]) => quantity(state.inventory, wcid) >= quantity(before, wcid) + n)) return this.finish();
      }
      if (now >= job.deadline) this.finish("Vendor confirmation timed out", true);
    } catch (error) { this.finish(error.message ?? String(error)); }
  }
  finish(message, timedOut = false) {
    if (!this.active) return;
    const { phase, sold, id, sequence, c } = this.active;
    this.active = null;
    this.s.endUse(message, timedOut);
    const outcome = message ? { kind: "failed", phase, message } : { kind: "completed" };
    const result = { sequence, vendor: c.vendor, sold, outcome };
    this.s.emit("vendor", { kind: "vendor-trade-finished", result });
    this.s.settled(id, { kind: "vendor-trade", ...result });
  }
}
