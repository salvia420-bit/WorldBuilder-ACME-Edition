// A multi-item order advances only after the game reports the exact previous
// transfer. Never resend a mutation on timeout or assume a missing row merged.
import { invalid } from "./contract.mjs";

export function current(s) {
  return new Map(s.host.TryGetPlayerInventory().map(i => [i.guid, {
    ...i, container: i.containerId || s.guid, instance: s.h.liveInstanceSequence?.(i.guid),
  }]));
}

function same(a, b) {
  return !!a && !!b && a.instance === b.instance && a.wcid === b.wcid;
}

export function changes(before, after) {
  const removedItems = [], updatedItems = [];
  for (const [guid, row] of before) {
    const next = after.get(guid);
    const detail = { guid, name: row.name, wcid: row.wcid, container: row.container, previousStackCount: row.stackSize };
    if (!same(row, next)) removedItems.push(detail);
    else if (next.stackSize !== row.stackSize) updatedItems.push({ ...detail, stackCount: next.stackSize });
  }
  return { removedItems, updatedItems };
}

function preferred(item, rows, alternate) {
  const mask = item?.validLocations;
  if (!mask) throw invalid("Item has no equipment locations");
  const worn = [...rows.values()].reduce((m, i) => m | i.equipMask, 0);
  for (const group of [[0x10000, 0x20000], [0x40000, 0x80000], [0x100000, 0x200000], [0x10000000, 0x20000000, 0x40000000]]) {
    const options = group.filter(bit => mask & bit);
    if (options.length > 1) {
      const first = options.find(bit => !(bit & worn)) ?? options[0];
      return alternate ? options.find(bit => bit !== first) : first;
    }
  }
  return mask;
}

function mergeStep(s, from, to, amount) {
  if (!from?.wcid || from.wcid !== to?.wcid || from.guid === to.guid || from.maxStackSize < 2 ||
      to.maxStackSize < 2 || from.equipMask || to.equipMask) return null;
  const max = Math.min(from.stackSize, to.maxStackSize - to.stackSize);
  if (max <= 0) return null;
  const count = amount ?? max;
  if (!(count >= 1 && count <= max)) throw invalid("Stack transfer exceeds capacity");
  const remainder = from.stackSize - count;
  const total = to.stackSize + count;
  return {
    ids: [from.guid, to.guid],
    send: () => s.h.mergeStacks(from.guid, to.guid, count),
    done(rows) {
      const a = rows.get(from.guid), b = rows.get(to.guid);
      if (!same(b, to) || b.container !== to.container || ![total, to.stackSize].includes(b.stackSize) ||
          (a && (!same(a, from) || a.container !== from.container || ![remainder, from.stackSize].includes(a.stackSize))) ||
          (!a && remainder)) throw invalid("Stack changed during merge");
      return (remainder ? a?.stackSize === remainder : !a) && b.stackSize === total;
    },
  };
}

function equipment(s, rows, bindings) {
  const seen = new Map();
  let occupied = 0;
  if (!bindings.length) throw invalid("No equipment bindings");
  for (const { item, equipMask } of bindings) {
    if (!equipMask || occupied & equipMask) throw invalid("Duplicate or empty equipment slot");
    occupied |= equipMask;
    if (item == null) continue;
    const row = rows.get(item);
    if (!row || seen.has(item) || !row.validLocations || (row.validLocations & equipMask) !== equipMask)
      throw invalid("Item unavailable or incompatible with equipment slot");
    seen.set(item, row);
  }
  const matches = (list, b) => b.item == null ? !list.some(i => i.equipMask & b.equipMask) :
    list.some(i => i.guid === b.item && (i.equipMask & b.equipMask) === b.equipMask);
  return {
    next(rows) {
      for (const [id, row] of seen) if (!same(row, rows.get(id))) throw invalid("Equipment changed during order");
      const list = [...rows.values()];
      const pending = bindings.filter(b => !matches(list, b));
      if (!pending.length) return;
      const release = list.find(i => i.equipMask && pending.some(b => b.equipMask & i.equipMask || b.item === i.guid));
      if (release) return {
        ids: [release.guid], send: () => s.h.unwieldToPack(release.guid),
        done: next => next.get(release.guid)?.equipMask === 0,
      };
      const b = pending[0];
      return {
        ids: [b.item], send: () => s.h.wieldFromPack(b.item, b.equipMask),
        done: next => matches([...next.values()], b),
      };
    },
    result(rows, error) {
      const list = [...rows.values()];
      return { kind: "equipment-set", satisfied: bindings.filter(b => matches(list, b)).length,
        total: bindings.length, settledBy: error ? "interrupted" : "snapshot", error };
    },
  };
}

function consolidation(s, before, container) {
  if (container !== s.guid && !(before.get(container)?.itemType & 0x200)) throw invalid("Select a carried pack");
  const originals = new Map([...before].filter(([, i]) => i.container === container && !i.equipMask && i.maxStackSize > 1));
  return {
    next(rows) {
      const candidates = [];
      for (const [id, item] of originals) {
        const row = rows.get(id);
        if (!row) continue;
        if (!same(item, row) || row.container !== container || row.equipMask) throw invalid("Pack contents changed");
        if (row.wcid && row.stackSize > 0 && row.stackSize < row.maxStackSize) candidates.push(row);
      }
      candidates.sort((a, b) => b.stackSize - a.stackSize || a.guid - b.guid);
      for (const to of candidates) {
        const from = candidates.findLast(i => i.wcid === to.wcid && i.guid !== to.guid);
        if (from) return mergeStep(s, from, to);
      }
    },
    result(rows, error) {
      const delta = changes(originals, rows);
      const slotsFreed = delta.removedItems.length;
      return { kind: "auto-merge", status: error ? "stopped" : "completed", slotsFreed, reason: error,
        changed: !!(slotsFreed || delta.updatedItems.length), ...delta };
    },
  };
}

function transfer(s, before, { item, target: t }) {
  const { h } = s;
  const row = before.get(item);
  const amount = row?.stackSize ?? h.objectIntProperty(item, 12) ?? 1;
  const container = t.container ?? s.guid;
  if (t.amount != null && (t.amount < 1 || t.amount > amount)) throw invalid("Invalid stack amount");
  if (t.kind === "equip-preferred") t = { kind: "equipment", mask: preferred(row, before, t.alternate) };
  function step() {
    switch (t.kind) {
      case "pickup": return [() => h.putItemInContainer(item, container, 0), i => i?.container === container];
      case "ground": return [() => h.dropItem(item), i => !i];
      case "give": return [() => h.giveObject(t.guid, item, amount), i => !i];
      case "split":
        if (t.amount >= amount) throw invalid("Leave at least one item in the original stack");
        return [() => h.splitStackToContainer(item, container, 0, t.amount), i => i?.stackSize === amount - t.amount];
      case "item": case "stack": {
        if (t.guid === item) throw invalid("Select another item");
        const dst = before.get(t.guid);
        const merge = mergeStep(s, row, dst, t.amount);
        if (merge) return merge;
        if (t.kind === "stack" || !dst || dst.equipMask) throw invalid("Unavailable stack or destination");
        return [() => h.moveItem(item, dst.container, Math.max(0, dst.placement)), i =>
          i?.container === dst.container && (row?.container !== dst.container || i.placement !== row.placement)];
      }
      case "container": return [() => h.moveItem(item, t.guid, 0), i => i?.container === t.guid && !i.equipMask];
      case "pack": {
        const pack = before.get(t.guid);
        if (!row?.requiresBackpackSlot || !pack?.requiresBackpackSlot) throw invalid("Select two packs");
        return [() => h.moveItem(item, pack.container, Math.max(0, pack.placement)), i =>
          i?.container === pack.container && i.placement === pack.placement];
      }
      case "equipment": return [() => h.wieldFromPack(item, t.mask), i => !!(i?.equipMask & t.mask)];
      case "unequip": return [() => h.unwieldToPack(item), i => i?.equipMask === 0];
      default: throw invalid("Unknown inventory action");
    }
  }
  const op = step();
  return {
    next: () => Array.isArray(op) ? { ids: [item], send: op[0], done: rows => op[1](rows.get(item)) } : op,
    result: (rows, error) => ({ kind: "inventory", item, sourceStackCount: rows.get(item)?.stackSize,
      settledBy: error ? "interrupted" : "snapshot", error }),
    single: true,
  };
}

export class InventoryOrders {
  constructor(session) { this.s = session; }
  start(c, id) {
    if (this.active) throw invalid("Wait for the current inventory order");
    const rows = current(this.s);
    const plan = c.kind === "apply-equipment-set" ? equipment(this.s, rows, c.bindings) :
      c.kind === "auto-merge-container" ? consolidation(this.s, rows, c.container) : transfer(this.s, rows, c);
    this.active = { plan, id, steps: 0, limit: rows.size * 2 + 2 };
    try { this.advance(rows, performance.now()); }
    catch (error) { this.active = null; throw error; }
  }
  advance(rows, now) {
    const job = this.active;
    if (job.step && !job.step.done(rows)) {
      if (now >= job.deadline) this.stop("Inventory confirmation timed out", rows);
      return;
    }
    if (job.step && job.plan.single) return this.stop(null, rows);
    const step = job.plan.next(rows);
    if (!step) return this.stop(null, rows);
    if (++job.steps > job.limit) return this.stop("Inventory did not converge", rows);
    Object.assign(job, { step, deadline: now + 10000 });
    step.send();
  }
  tick(now) {
    if (!this.active || now < (this.active.checkAfter ?? 0)) return;
    this.active.checkAfter = now + 100;
    const rows = current(this.s);
    try { this.advance(rows, now); }
    catch (error) { this.stop(error.message ?? String(error), rows); }
  }
  fail(guid, reason) {
    if (this.active?.step?.ids.includes(guid)) this.stop(reason || "Inventory action failed");
  }
  stop(error, rows) {
    if (!this.active) return;
    const { id, plan } = this.active;
    this.active = null;
    const outcome = plan.result(rows ?? current(this.s), error);
    this.s.settled(id, outcome);
    if (outcome.kind === "auto-merge") {
      const { kind, ...result } = outcome;
      this.s.emit("inventory", { kind: "auto-merge-finished", outcome: result });
    }
  }
}
