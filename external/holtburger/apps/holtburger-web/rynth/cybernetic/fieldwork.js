// Start with a named contact and a bounded outdoor search. Only a live
// Polardillo sighting can turn the search into a hunt. The public quest
// guide says to head north, but the ACC atlas contains no fixed spawns.
import { distance } from "./trail.js";
import { worldX, worldY, worldToOutdoorCell, isEnvCellId } from "../nav_frame.js";

export const supplyKey = i => i.wcid === 33608 && i.name === "Pathwarden Supply Key" && !i.equipMask;
export const trinket = i => i.wcid === 41513 && i.name === "Pathwarden Trinket";

export function fieldGoals(work, pose, items, live, memory, room, stats) {
  const goals = [];
  if (!work || !memory.quests.earlyExit || isEnvCellId(pose.objCellId)) return goals;
  const q = memory.quests, now = memory.elapsed;
  const add = (target, kind, quest, extra = {}) => {
    const p = live.find(i => i.wcid === target.wcid && i.name === target.name &&
      distance(i, target) < 15) || target;
    const key = kind + ":" + (target.wcid || "") + ":" + quest;
    if (memory.cooldown[key] > now || memory.places[key]?.streak >= 3) return;
    goals.push({ ...p, key, distance: distance(pose, p), kind, quest, score: 300 - goals.length,
      refs: work.refs, ...extra });
  };
  const token = items.find(i => i.wcid === 33613 && i.name === "Pathwarden Token" && !i.equipMask);
  const key = items.find(supplyKey), charm = items.find(trinket);
  const chest = live.find(p => p.wcid === work.chest && p.name === work.chestName && p.kind === "other");
  if (!charm && room?.main?.free >= 1 && room.freeItemSlots >= 2) {
    if (token && !q.pathKey && distance(pose, work.greeter) < 260)
      add(work.greeter, "exchange", "pathKey", { item: token.guid });
    if (chest && (key || q.pathUnlocked) && !q.pathLoot)
      add(chest, "chest", "pathLoot", { item: q.pathUnlocked ? undefined : key.guid });
    if (key && !chest && distance(pose, work.greeter) < 260 && !q.pathLocate)
      add(work.greeter, "talk", "pathLocate");
  }
  if (!work.contact || stats.level < 10 || q.polarReward) return goals;
  if (!q.polarStart) {
    if (distance(pose, work.contact) < 290) add(work.contact, "talk", "polarStart", { refs: work.taskRefs });
    return goals;
  }
  const search = memory.polar;
  if (!search || search.ended) return goals;
  if (search.count >= 10 || search.kills >= 10) {
    add(work.contact, "talk", "polarReward", { refs: work.taskRefs });
    return goals;
  }
  const matches = live.filter(i => i.kind === "creature" && i.wcid === work.quarry.wcid && i.name === work.quarry.name);
  for (const p of matches.sort((a, b) => distance(pose, a) - distance(pose, b))) {
    const key = "hunt:" + p.wcid + ":" + p.guid;
    if (!(memory.cooldown[key] > now))
      goals.push({ ...p, key, kind: "hunt", score: 250, distance: distance(pose, p), refs: work.taskRefs });
  }
  if (now - search.last > 300000 || now - search.start > 900000 || search.deaths >= 2) return goals;
  const x = worldX(work.contact.objCellId, work.contact.x), y = worldY(work.contact.objCellId, work.contact.y);
  // Offset the transect on each trip through the snow line. Keep steps
  // short so the local collision preview can find a usable approach.
  const dx = worldX(pose.objCellId, pose.x) - x, dy = worldY(pose.objCellId, pose.y) - y;
  // The Pathwarden chest is just SOUTH of the contact. Negative offsets
  // still need to travel north. At the far end sweep sideways rather
  // than oscillating between two cells on opposite sides of a boundary.
  const north = dy < 850 ? 70 : 18;
  const col = Math.floor((now - search.start) / 60000) % 3;
  for (const offset of [0, 38, -38]) {
    const aim = worldToOutdoorCell(x + dx + Math.max(-38, Math.min(38, [45, -80, 160][col] - dx)) + offset,
      y + dy + north, pose.z);
    const key = "scout::polar-" + aim.lb;
    if (memory.cooldown[key] > now) continue;
    const target = { ...aim, objCellId: aim.lb };
    goals.push({ ...target, key, kind: "scout", score: 200, distance: distance(pose, { ...target, z: pose.z }),
      refs: work.taskRefs, search: true });
  }
  return goals;
}
