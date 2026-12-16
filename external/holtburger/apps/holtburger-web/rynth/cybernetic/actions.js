// One outstanding transaction. Verify the effect, including after a relog.
// A sent packet or a use-done event alone cannot confirm a reward.
import { hearContract, acceptContract } from "./contracts.js";
import { count } from "./economy.js";
import { distance } from "./planner.js";
import { isEnvCellId } from "../nav_frame.js";
import { progress, record } from "./memory.js";
import { supplyKey, trinket } from "./fieldwork.js";

export function confirmed(order, { stats, items, pose, host }) {
  switch (order.kind) {
    case "shop": return order.opened && host.TryGetVendorState(order.guid)?.vendorGuid === order.guid;
    case "buy": return count(items, 273) < order.coins && count(items, order.wcid) > order.before;
    case "sell": return count(items, 273) > order.coins && !items.some(i => i.guid === order.item);
    case "cram": return items.some(i => i.guid === order.item && i.wcid === order.wcid && i.containerId === order.pack);
    case "merge": return items.find(i => i.guid === order.dst)?.stackSize === order.dstSize + order.amount &&
      (items.find(i => i.guid === order.src)?.stackSize ?? 0) === order.srcSize - order.amount;
    case "raise": return stats[order.group][order.id]?.ranks > order.before;
    case "equip": return items.some(i => i.guid === order.item && i.equipMask === order.mask &&
      (!order.wcid || i.wcid === order.wcid));
    case "removeHead": return items.some(i => i.guid === order.item && i.wcid === order.wcid &&
      i.validLocations === (order.next?.mask ?? 1) && !i.equipMask);
    case "unwear": return items.some(i => i.guid === order.item && trinket(i) && !i.equipMask);
    case "door": return !!(host.TryGetObjectState(order.guid) & 4);
    case "talk":
      if (order.contract) return order.contract.report ? !!order.answered && !!order.rewarded &&
        stats.totalXp > order.before : !!order.accepted;
      if (order.quest === "polarStart") return !!order.accepted;
      if (order.quest === "mukkirStart") return !!order.accepted;
      if (order.quest === "mukkirReward") return !!order.answered && stats.totalXp > order.before && !!order.rewarded;
      if (order.quest === "polarReward") return !!order.answered && stats.totalXp > order.before;
      return order.quest === "exitOffer" ? items.some(i => i.wcid === 29335) : !!order.answered;
    case "exchange": return !items.some(i => i.guid === order.item) && items.some(supplyKey);
    case "unlock": return !items.some(i => i.guid === order.item) || host.GetGroundContainerId() === order.guid;
    case "open": return host.GetGroundContainerId() === order.guid;
    case "retrieve": return items.some(i => i.guid === order.item && (order.quest === "denLoot"
      ? i.wcid === 28763 && i.name === "Lorca Sammel's Necklace" : trinket(i)));
    case "give":
      if (order.trade) return !!order.rewarded && stats.totalXp >= order.before + order.trade.xp &&
        items.length > 0 && !items.some(i => i.guid === order.item);
      if (order.quest === "necklace") return !items.some(i => i.guid === order.item) &&
        !!order.rewarded && stats.totalXp >= order.before + 30000;
      return !items.some(i => i.guid === order.item) &&
      (order.quest === "earlyExit" ? !!order.arrived : !!order.rewarded || stats.totalXp >= order.before + 1000);
    case "portal": return order.expected ? order.arrived >>> 16 === order.expected && pose?.objCellId >>> 16 === order.expected
      : !!order.arrived || distance(order.from, pose) > 12;
    case "travel": return !!order.expected && order.destination >>> 16 === order.expected &&
      pose?.objCellId >>> 16 === order.expected;
    case "show": return !!order.rewarded && stats.totalXp >= order.before + order.expectedXp &&
      items.some(i => i.wcid === order.wcid);
    case "recall": return !!order.destination && !!pose?.objCellId && !isEnvCellId(pose.objCellId) &&
      pose.objCellId >>> 16 === order.destination >>> 16 && distance(order.from, pose) > 12;
    default: return false;
  }
}

export function transactions(c) {
  const { memory: m, emit, bot: { host: h } } = c;
  const owner = "cybernetic";
  c.message = text => {
    if (c.research) hearContract(c, text);
    const p = m.pending;
    if (p?.kind === "door" && /^The door is locked!$/i.test(text.trim())) p.locked = true;
    if (p?.kind === "talk" && text.startsWith(p.name + " tells you,")) p.answered = true;
    if (p?.quest === "polarStart" && /^Alessandro Mardor tells you,.*polardillo/i.test(text)) p.accepted = true;
    if (p?.quest === "mukkirStart" && /^Royal Guard tells you,.*mukkir/i.test(text)) p.accepted = true;
    if (p?.quest === "mukkirReward" && /You.ve earned [\d,]+ experience/i.test(text)) p.rewarded = true;
    const nest = m.nest && !m.nest.ended && m.quests.mukkirStart &&
      /^You have killed (\d+) (?:Small Fledgling Mukkirs?|Small Mukkir Fledglings?)\b/i.exec(text);
    if (nest && +nest[1] > m.nest.count && +nest[1] <= 15) {
      m.nest.count = +nest[1];
      m.nest.last = c.now;
      emit("task-count", { task: "mukkir", count: m.nest.count });
    }
    const credit = m.polar && /^You have killed (\d+) Polardillos?\b/i.exec(text);
    if (credit) {
      const count = Number(credit[1]);
      if (count > m.polar.count && count <= 10) {
        m.polar.count = count;
        m.polar.last = c.now;
        emit("task-count", { count });
      }
    }
    if (c.expedition?.id === "helm" && m.trip?.phase === "hub" && !m.trip.verified &&
        (p?.quest === "warden-helm" || c.now - m.trip.heard < 12000) &&
        /^Warden tells you,.*(?:Halls of (?:the )?Helm|Guardian of the Helm|Superior Helmet|Fiery Shield)/i.test(text)) {
      m.trip.verified = true;
      emit("warden-verified", { id: c.expedition.id });
    }
    if (p?.kind === "show" && /You.ve earned [\d,]+ experience/i.test(text)) p.rewarded = true;
    if (p?.kind === "give" && /You.ve earned [\d,]+ experience/i.test(text)) p.rewarded = true;
  };
  function issue(order) {
    if (m.pending || m.cooldown[order.key] > c.now || h.snap.busy || h.snap.castBusy) return false;
    if (order.quest === "earlyExit" && m.exitReadyAt > c.now) return false;
    if (order.kind !== "raise" && !h.tryClaimItemAction(owner)) return false;
    const { kind, guid, item, group, id, cost, mask } = order;
    const request = {
      shop: () => h.UseObject(guid),
      buy: () => h.BuyFromVendor(guid, [{ itemGuid: item, amount: 1 }]),
      sell: () => h.SellToVendor(guid, [{ itemGuid: item, amount: 1 }]),
      merge: () => h.MergeStacks(order.src, order.dst, order.amount),
      cram: () => h.MoveItemToContainer(item, order.pack, 0),
      equip: () => h.SetWielded(item, mask),
      removeHead: () => h.UnwieldItem(item),
      unwear: () => h.UnwieldItem(item),
      raise: () => h[{ skills: "RaiseSkill", attributes: "RaiseAttribute", vitals: "RaiseVital" }[group]](id, cost),
      give: () => h.GiveObject(guid, item, 1),
      talk: () => h.UseObject(guid),
      door: () => h.UseObject(guid),
      portal: () => h.UseObject(guid),
      travel: () => h.UseObject(guid),
      show: () => h.GiveObject(guid, item, 1),
      exchange: () => h.GiveObject(guid, item, 1),
      unlock: () => h.UseItemOnTarget(item, guid),
      open: () => h.UseObject(guid),
      retrieve: () => h.MoveItemToContainer(item, h.GetPlayerId(), 0),
      recall: () => h.RecallToLifestone(),
    };
    const sent = request[kind]();
    if (order.trade && sent) (m.submitted ??= {})[order.quest] = true;
    if (order.quest === "necklace" && sent) m.necklaceGiven = true;
    if (kind === "unwear" && sent) {
      m.triedCharm = true;
      m.restoreCharm = item;
    }
    if (kind === "recall") {
      m.recallAfter = c.now + 900000;
      if (sent && c.bot.loot) c.bot.loot.deferNewCorpses = true;
    }
    m.pending = { ...order, at: c.now, sent };
    emit("issue", m.pending);
    return sent;
  }
  function reconcile(pose, items) {
    const p = m.pending;
    if (!p) return;
    const ok = confirmed(p, { stats: c.stats, items, pose, host: h });
    const wait = p.kind === "door" ? 3000 :
      (p.kind === "portal" || p.kind === "recall" || p.kind === "travel" || p.quest === "earlyExit") ? 20000 : 8000;
    // Holtburg published the destination one snapshot before the XP grant.
    // Hold the next order until it settles. A missing reward must not cause
    // an accomplished transfer to be sent again.
    if (ok && p.quest === "earlyExit" && m.lastXp <= p.before && c.now - p.at < wait) return;
    if (!ok && p.sent && !(p.kind === "door" && p.locked) && c.now - p.at < wait) return;
    h.releaseItemAction(owner);
    m.pending = null;
    if (p.kind === "talk" && p.quest?.startsWith("warden-") && m.trip) {
      m.trip.spoken = true;
      if (ok) m.trip.heard = c.now;
    }
    if (p.kind === "show" && m.trip) {
      // A missing acknowledgement is not permission to hand it over again.
      m.trip.shown = true;
      if (ok) m.metrics.rewards++;
    }
    emit(ok ? "confirmed" : "unconfirmed", { key: p.key, kind: p.kind, duration: c.now - p.at,
      ...(p.kind === "buy" && ok && { spent: p.coins - count(items, 273) }),
      ...(p.upgrade && { wcid: p.wcid, mask: p.mask, before: p.before, value: p.value, skill: p.skill }) });
    if (p.kind === "removeHead" && ok) {
      m.headChange = { previous: { item: p.item, wcid: p.wcid }, next: p.next };
    }
    if (p.change || p.restore) {
      if (ok && p.change && p.mask === 1) m.headUpgradeAt = c.now;
      if (!ok) m.cooldown.headChange = c.now + 900000;
      if (ok || p.restore) delete m.headChange;
      else if (m.headChange) m.headChange.restore = true;
    }
    if (p.upgrade) {
      if (ok) m.metrics.upgrades = (m.metrics.upgrades || 0) + 1;
      else {
        if (!p.change) m.cooldown[p.key] = c.now + 900000;
        return;
      }
    }
    if (p.kind === "door") {
      // A later visit should get its own approach attempts. Keep the
      // lifetime failure count, but expire the previous visit's streak.
      const previous = m.places[p.key];
      if (previous && p.at - previous.at >= 120000) previous.streak = 0;
      record(m, p.key, ok ? "success" : "unconfirmed", c.now - p.at);
      if (!ok && (p.locked || m.places[p.key].streak >= 3)) {
        if (p.locked) m.cooldown[p.key] = c.now + 120000;
        if (c.variant === "adaptive" && c.goal?.kind === "leave") m.cooldown[p.key] = c.now + 30000;
        if (c.expedition && m.trip?.phase === "hub") m.cooldown[p.key] = c.now + 20000;
        if (p.locked) m.places[p.key].lockedUntil = m.cooldown[p.key];
        if (p.edge) (m.edges ??= {})[p.edge] = m.cooldown[p.key];
        emit("door-blocked", { key: p.key, edge: p.edge, until: m.cooldown[p.key], locked: p.locked });
        c.finish("blocked");
        return;
      }
    }
    if (!ok) {
      // NPC dialogue can still be in progress as a gift appears in the pack.
      // Retry once, through follow()'s live checks, only for the original item.
      if (p.kind === "give" && !p.trade && p.quest !== "necklace" && !p.arrived && !p.rewarded && c.goal?.key === p.key &&
          !c.goal.retried && items.some(i => i.guid === p.item)) {
        c.goal.retried = true;
        m.cooldown[p.key] = c.now + 2000;
        emit("retry", { key: p.key, kind: p.kind });
        return;
      }
      m.cooldown[p.key] = c.now + (p.kind === "door" ? 1500 : 15000);
      if (p.quest || p.expected || ["show", "shop", "buy", "sell"].includes(p.kind)) c.finish("failure");
      return;
    }
    acceptContract(c, p);
    if (p.kind === "shop") c.vendor = p.guid;
    if (p.kind === "equip" && p.item === m.restoreCharm) delete m.restoreCharm;
    if (p.kind === "exchange") m.chestAfter = c.now + 4000;
    if (p.kind === "unlock") m.quests.pathUnlocked = true;
    if (p.kind === "retrieve" && h.GetGroundContainerId?.() === p.guid) h.CloseContainer?.(p.guid);
    if (p.quest === "polarStart") m.polar = { start: c.now, last: c.now, count: 0, deaths: 0, kills: 0 };
    if (p.quest === "polarReward") m.metrics.rewards++;
    if (p.quest === "mukkirReward" && m.nest) {
      m.metrics.rewards++;
      m.nest.ended = c.now;
      emit("task-end", { task: "mukkir", reason: "reward", kills: m.nest.kills, count: m.nest.count,
        duration: c.now - m.nest.start, xp: m.lastXp - m.nest.xp, reward: m.lastXp - p.before });
    }
    if (p.kind === "recall") {
      m.metrics.recalls = (m.metrics.recalls || 0) + 1;
      m.shopAfter = c.now + 120000;
      m.exploreUntil = 0;
    }
    if (p.kind === "buy") m.metrics.purchases++;
    if (p.kind === "sell") m.metrics.sales++;
    if (p.kind === "merge") m.metrics.merges = (m.metrics.merges || 0) + 1;
    if (p.kind === "cram") m.metrics.packMoves = (m.metrics.packMoves || 0) + 1;
    if (p.kind === "raise") {
      m.metrics.raises++;
      c.confirmRaise?.(p);
      if (p.duringCombat) m.metrics.combatRaises = (m.metrics.combatRaises || 0) + 1;
    }
    if (p.kind === "give") m.metrics.rewards++;
    if (p.quest === "exitOffer") m.exitReadyAt = c.now + 1500;
    if (p.quest === "earlyExit") {
      m.metrics.exitXp = m.lastXp - p.before;
      m.metrics.exitMs = c.now;
    }
    if (p.quest && !["unlock", "open"].includes(p.kind)) m.quests[p.quest] = true;
    if (p.kind === "unlock" || p.kind === "open") return;
    // Spending an existing XP balance proves the actuator works. It must
    // not conceal a character that has stopped earning or reaching goals.
    progress(m, ["give", "portal", "buy", "sell", "exchange", "retrieve"].includes(p.kind));
    if (p.quest || ["portal", "buy", "sell", "show"].includes(p.kind)) c.finish("success");
  }
  return { issue, reconcile };
}
