// Sanamar field trial. The starter quest has an optional introduction.
// The chest and necklace are inventory types in WorldBuilder, absent
// from ACC's list of placed creatures, vendors and portals.
import { distance } from "./trail.js";
import { isEnvCellId, worldToOutdoorCell, worldX, worldY } from "../nav_frame.js";

export const sameObject = (a, b) => !!a && !!b && a.wcid === b.wcid && a.name === b.name;

export function den(c, plan) {
  const { bot: { host, loot }, memory: m, emit } = c;
  if (m.trip?.id !== plan.id || m.trip.run !== plan.run) {
    m.trip = { id: plan.id, run: plan.run, phase: "prepare", at: c.now };
    emit("expedition", { id: plan.id, listedXp: plan.listedXp, refs: plan.refs, population: plan.population });
  }
  const trip = m.trip;
  function change(phase, reason) {
    if (trip.phase === phase) return;
    trip.phase = phase;
    trip.at = c.now;
    emit("journey", { id: plan.id, phase, reason, duration: c.now - trip.start,
      xp: m.lastXp - trip.xp, kills: m.metrics.kills - trip.kills });
  }
  const necklace = items => items.find(i => sameObject(i, plan.relic) && !i.equipMask);
  const inside = p => p.objCellId >>> 16 === plan.destination;
  function observe(pose, items, live) {
    if (trip.phase === "done" || m.recoveringSince != null) return;
    if (trip.phase === "prepare") {
      if (!m.quests.earlyExit || c.stats.level < 7 || !items.length) return;
      Object.assign(trip, { start: c.now, xp: m.lastXp, kills: m.metrics.kills });
      if (m.quests.necklace || m.necklaceGiven) return change("done", "already-given");
      if (!inside(pose) && distance(pose, plan.gate) > 950) return change("done", "distant");
      change(inside(pose) ? "hunt" : "approach", "start");
    }
    if (loot) loot.deferNewCorpses = true;
    if (m.quests.necklace || (m.necklaceGiven && !m.pending))
      return change("done", m.quests.necklace ? "reward" : "unconfirmed");
    if (trip.phase === "approach") {
      if (inside(pose)) change("hunt", "observed");
      else if (c.now - trip.at > 240000 || m.cooldown["portal:28793:den"] > c.now + 60000)
        change("done", "approach-timeout");
    }
    if (trip.phase === "hunt") {
      const chests = live.filter(i => i.name === "Chest" && inside(i));
      for (const chest of chests) {
        const seen = trip.seen ??= {};
        if (seen[chest.wcid]) continue;
        seen[chest.wcid] = true;
        emit("den-chest", { wcid: chest.wcid, locked: host.TryGetObjectBoolProperty?.(chest.guid, 3),
          matched: sameObject(chest, plan.chest) });
      }
      if (necklace(items)) change("leave", "proof");
      else if (!inside(pose) && !m.pending) change("done", "outside");
      else if (c.now - Math.max(trip.at, m.metrics.lastXpMs || 0) > 120000) change("leave", "no-xp");
      else if (c.now - trip.at > 600000 && (m.lastXp - trip.xp) * 60000 / (c.now - trip.start) < 3000)
        change("leave", "low-rate");
    }
    if (trip.phase === "leave" && !m.pending && !inside(pose))
      change(necklace(items) ? "deliver" : "done", "back");
    if (trip.phase === "leave" && (trip.recalls || 0) >= 2 && c.now - trip.at > 60000)
      change("done", "recall-failed");
    if (trip.phase === "deliver" && c.now - trip.at > 180000) change("done", "delivery-timeout");
    if (trip.phase === "approach" && necklace(items)) change("deliver", "owned");
  }
  return {
    observe, target() {}, detach() {},
    died() { if (trip.start != null) change("done", "death"); },
    focus: () => trip.phase === "leave",
    reserve: () => ["approach", "hunt"].includes(trip.phase),
    goals(pose, items, live) {
      const result = [];
      function add(p, kind, key, extra) {
        if (!(m.cooldown[key] > c.now))
          result.push({ ...p, distance: distance(pose, p), kind, key, score: 290,
            refs: plan.refs, den: true, ...extra });
      }
      if (trip.phase === "hunt") {
        if (host.TryGetPackRoomCached?.()?.main.free >= 1) {
          for (const p of live) if (inside(p) && sameObject(p, plan.chest) &&
              host.TryGetObjectBoolProperty?.(p.guid, 3) !== true)
            add(p, "treasure", "treasure:" + p.wcid + ":" + p.guid, { quest: "denLoot" });
        }
        if (!result.length) return; // Standard combat and exploration.
      } else if (["approach", "deliver"].includes(trip.phase)) {
        if (isEnvCellId(pose.objCellId)) return;
        const back = trip.phase === "deliver";
        const goal = back ? plan.owner : plan.gate;
        const p = live.find(i => sameObject(i, goal) && distance(goal, i) < 10) || goal;
        const x = worldX(pose.objCellId, pose.x), y = worldY(pose.objCellId, pose.y);
        const dx = worldX(p.objCellId, p.x) - x, dy = worldY(p.objCellId, p.y) - y;
        const d = Math.hypot(dx, dy);
        if (d > 75) {
          for (const offset of [0, 36, -36]) {
            const leg = worldToOutdoorCell(x + (68 * dx - offset * dy) / d, y + (68 * dy + offset * dx) / d, pose.z);
            add({ ...leg, objCellId: leg.lb }, "scout", "scout::den-" + leg.lb, { search: true });
          }
        } else if (!back) add(p, "portal", "portal:28793:den", { destination: plan.destination, search: true });
        else if (necklace(items) && !m.necklaceGiven) add(p, "give", "give:28704:den", {
          item: necklace(items).guid, quest: "necklace", search: true });
      } else return;
      return result.length ? result : undefined;
    },
    order(pose) {
      if (trip.phase === "leave" && (trip.recalls || 0) < 2 &&
          c.now >= (trip.nextRecall || 0) && host.RecallToLifestone)
        return { kind: "recall", key: "recall", from: pose };
    },
    sent() {
      trip.recalls = (trip.recalls || 0) + 1;
      trip.nextRecall = c.now + 30000;
    },
  };
}
