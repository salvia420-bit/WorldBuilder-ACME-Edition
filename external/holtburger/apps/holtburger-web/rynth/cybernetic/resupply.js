// At the ordinary loot reserve, the character may already be standing
// beside the next source of supplies. Inspect one accessible corpse
// after a kill. Eligibility, ownership and pickup stay in the VT loop.
import { isEnvCellId } from "../nav_frame.js";
import { count, healingKit, reserveSlots } from "./economy.js";

export function supplySearch(c) {
  const { bot: { host, loot }, emit, memory: m } = c;
  let kills = m.metrics.kills, until = 0, probe;
  return (pose, hp, items) => {
    const now = c.now;
    if (m.metrics.kills > kills) {
      kills = m.metrics.kills;
      until = now + 4000;
    }
    if (!loot || (!probe && now >= until)) return;
    if (probe?.started && loot.state === "SCAN") {
      // A request can be refused, and a stack can merge without an
      // inventory event. Require both confirmation and the inventory delta.
      const received = probe.sent && loot.lootedCount > probe.before;
      const kit = !!received && probe.type !== 273 &&
        items.some(i => i.guid === probe.item && i.wcid === probe.type && healingKit(i));
      const coins = received && probe.type === 273 && count(items, 273) - probe.coins === probe.amount
        ? probe.amount : 0;
      m.emptySearches = kit || coins ? 0 : Math.min(8, (m.emptySearches || 0) + 1);
      const wait = 45000 + Math.floor(m.emptySearches / 4) * 45000;
      emit("supply-search", { duration: now - probe.at, sent: !!probe.sent, kit, coins, wait,
        sawKit: !!probe.sawKit, sawCoins: !!probe.sawCoins, cancelled: !!probe.cancelled });
      m.searchAfter = now + wait;
      until = 0;
      loot.reservePickup = probe = null;
      return;
    }
    const room = host.TryGetPackRoomCached?.();
    const load = host.TryGetBurden?.();
    const safe = m.quests.earlyExit && !isEnvCellId(pose.objCellId) && !m.pending &&
      !m.assignment && !m.withdrawing && !loot.deferNewCorpses && m.recoveringSince == null &&
      hp?.max > 0 && hp.current >= hp.max * .4 && items.length && !items.some(healingKit) &&
      room?.freeItemSlots === reserveSlots && room.main?.free > 0 && Number.isFinite(load) && load < 150;
    if (probe) {
      // Finish confirmations in the normal loop. An interruption must
      // not let the rest of this corpse consume another reserved slot.
      if (!probe.sent && (!safe || now - probe.at >= 6000)) probe.cancelled = true;
      if (!probe.started && (now >= until || !safe)) loot.reservePickup = probe = null;
      return;
    }
    if (!safe || m.searchAfter > now || loot.state !== "SCAN" || loot.reservePickup) return;
    probe = loot.reservePickup = {
      at: now, before: loot.lootedCount,
      accept(id) {
        if (this.cancelled || this.sent) return false;
        const type = host.TryGetObjectWcid(id);
        if (type !== 273 && !healingKit({ wcid: type, name: host.TryGetObjectName?.(id) })) return false;
        const held = host.TryGetPlayerInventory();
        if (!held.length || held.some(healingKit)) return false;
        this.type = type;
        this.item = id;
        if (type !== 273) {
          this.sawKit = true;
          return true;
        }
        this.sawCoins = true;
        const amount = host.TryGetObjectIntProperty?.(id, 12);
        this.amount = amount;
        this.coins = count(held, 273);
        return Number.isInteger(amount) && amount > 0 && held.some(i =>
          i.wcid === 273 && i.stackSize > 0 && i.maxStackSize - i.stackSize >= amount);
      },
    };
  };
}
