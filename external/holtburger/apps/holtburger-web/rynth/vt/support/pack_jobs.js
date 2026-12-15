// The portable portions of RynthSort.SortRules and RynthAi.AutoVendorPlanner.
// Owner, timing and server confirmations stay in the VT inventory manager.
import { OBJECT_CLASS, objectClassFrom } from "../cmd/actions_lib.js";
import { vendorAcceptability, vendorSaleCredit, VENDOR_ACCEPT } from "../../../plugins/commerce_logic.js";

const classes = new Map(Object.entries(OBJECT_CLASS).map(([name, id]) => [name.toLowerCase(), id]));
const array = x => Array.isArray(x) ? x : [];

// Accept the desktop rule keys and camelCase equivalents. First match wins.
// A pack guid tracks the bag across changes to the order of the side packs.
export function parsePackRules(value) {
  let input;
  try { input = typeof value === "string" ? JSON.parse(value) : value; }
  catch { return []; }
  const rules = array(input?.rules ?? input?.Rules ?? input);
  const result = [];
  for (const r of rules) {
    if (!r || (r.On ?? r.on) === false) continue;
    const pack = Number(r.Pack ?? r.pack ?? 1);
    const id = Number(r.PackId ?? r.packId) >>> 0;
    const types = array(r.Classes ?? r.classes).map(x => classes.get(String(x).toLowerCase()) ?? Number(x))
      .filter(x => Number.isInteger(x) && x > 0).slice(0, 32);
    const names = array(r.Names ?? r.names).filter(x => typeof x === "string")
      .map(x => x.trim().toLowerCase()).filter(x => x && x.length <= 64).slice(0, 16);
    if ((types.length || names.length) && Number.isInteger(pack) && pack > 0)
      result.push({ pack, id, types, names });
  }
  return result;
}

export function sortPacks(inv, room, rules, excluded = new Set(), blocked = () => false) {
  const reserved = new Set();
  if (!rules.length) return { reserved };
  const placements = new Map(inv.map(r => [r.guid, r.placement]));
  const packs = [...(room?.packs ?? [])].sort((a, b) => (placements.get(a.guid) ?? -1) - (placements.get(b.guid) ?? -1));
  let move;
  for (const r of inv) {
    if (!r.guid || excluded.has(r.guid) || r.equipMask || r.itemsCapacity || r.containersCapacity ||
        r.requiresBackpackSlot || packs.some(p => p.guid === r.guid)) continue;
    const name = String(r.name ?? "").toLowerCase();
    const type = objectClassFrom(r.itemType, r.descFlags, r.spellDid);
    if (type === OBJECT_CLASS.Container || type === OBJECT_CLASS.Foci) continue;
    const rule = rules.find(x => x.types.includes(type) || x.names.some(s => name.includes(s)));
    if (!rule) continue;
    // Never let AutoCram undo a rule or silently substitute a different pack.
    reserved.add(r.guid);
    const dest = packs.find(p => p.guid === rule.id) ?? packs[rule.pack - 1];
    if (!move && dest?.guid && dest.free > 0 && dest.guid !== r.containerId && !blocked(r.guid))
      move = { item: r.guid, pack: dest.guid };
  }
  return { move, reserved };
}

// Restrict this automation to already-salvaged bags. Never infer permission
// from a name, a missing profile, an unappraised object or a stale vendor.
export function nextSalvageSale(host, inv, room, vendorGuid, classify, excluded, blocked) {
  if (!vendorGuid || typeof classify !== "function" || !(room?.main?.free > 1)) return;
  const vendor = host.TryGetVendorProfile?.(vendorGuid);
  if (vendor?.vendorGuid !== vendorGuid || vendor.alternateCurrencyWcid ||
      !vendor.buyAcceptCategories || !(vendor.buyMultiplier > 0)) return;
  for (const r of inv) {
    const g = r.guid;
    if (!g || r.itemType !== 0x40000000 || r.equipMask || r.attuned || r.itemsCapacity || r.containersCapacity ||
        r.stackSize > 1 || !(r.value > 0) || excluded.has(g) || blocked(g)) continue;
    if (vendorAcceptability(vendor, r) !== VENDOR_ACCEPT.OK) continue;
    const price = vendorSaleCredit(r, vendor);
    if (!(price > 0) || Math.ceil(price / 25000) >= room.main.free) continue;
    if (!host.HasAppraisalData(g)) return { kind: "identify", item: g };
    if (host.TryGetObjectAppraisal?.(g)?.identifySuccess === false) continue;
    // Bonded alone is permitted. Retained, attuned, rare and modified bags stay.
    const int = key => host.TryGetObjectIntProperty(g, key);
    if (int(114) || int(17) || int(171) || int(179) || host.TryGetObjectBoolProperty(g, 91) ||
        host.TryGetObjectBoolProperty(g, 69) === false || host.TryGetObjectStringProperty(g, 7) ||
        (host.TryGetObjectDataIdProperty(g, 52) & 0xffff) === 23308) continue;
    const out = {};
    const verdict = classify(g, { host, out });
    if (verdict !== "skip" || out.action !== null) continue;
    return { kind: "sell", item: g, vendor: vendorGuid, price };
  }
}
