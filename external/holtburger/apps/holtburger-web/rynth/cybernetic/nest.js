// The Holtburg nest is open to the landscape. No portal or paid
// teleport. The guide and world disagree about level, so measure the
// approach, credit and payout separately and bound the detour.
import { isEnvCellId, worldToOutdoorCell, worldX, worldY } from "../nav_frame.js";
import { distance } from "./trail.js";

const active = (m) => m.nest && !m.nest.ended && !m.quests.mukkirReward;
const returning = r => Math.max(r.count, r.kills) >= 15;
const quarry = p => p.wcid === 33804 && p.name === "Small Fledgling Mukkir";

export function noteNest(c, pose, live, killed) {
  const plan = c.townTasks?.nest, m = c.memory;
  if (!plan || m.recoveringSince != null || !m.quests.earlyExit) return;
  if (!m.nest && c.stats.level >= 18 && m.charm?.active && m.metrics.upgrades >= 3 &&
      !isEnvCellId(pose.objCellId) && distance(pose, plan.guard) < 900) {
    m.nest = { start: c.now, last: c.now, count: 0, kills: 0, deaths: 0, xp: m.lastXp };
    c.emit("task-start", { task: "mukkir", level: c.stats.level, distance: distance(pose, plan.guard), refs: plan.refs });
  }
  // One nearby rematch after a verified change in protection. A timeout
  // on its own never authorizes another trip across the river.
  const old = m.nest;
  if (old?.ended && old.first && !old.retried && old.deaths && !old.count && !old.kills &&
      m.quests.mukkirStart && !m.quests.mukkirReward && m.headUpgradeAt > old.ended &&
      distance(pose, plan.outside[0]) <= 330 && c.stats.vitals[1].current >= 60 && !isEnvCellId(pose.objCellId)) {
    m.nest = { start: c.now, last: c.now, count: 0, kills: 0, deaths: 0, xp: m.lastXp, retried: true };
    c.emit("task-start", { task: "mukkir", reason: "armor", level: c.stats.level,
      distance: distance(pose, plan.outside[0]), refs: plan.refs });
  }
  if (!active(m)) return;
  const r = m.nest;
  if (m.quests.mukkirStart && killed === 33804) {
    r.kills++;
    r.last = c.now;
    c.emit("task-kill", { task: "mukkir", kills: r.kills });
  }
  const sighting = live.find(p => p.kind === "creature" && quarry(p));
  if (sighting && !r.first) {
    r.first = c.now;
    c.emit("task-sighting", { task: "mukkir", wcid: sighting.wcid, pose, after: c.now - r.start });
  }
  if (c.goal?.nest && !m.pending && (returning(r) && c.goal.kind === "hunt" ||
      sighting && c.goal.search && m.quests.mukkirStart && !returning(r))) c.finish("superseded");
  // World travel can be slow. Reaching a new closest point extends
  // the local budget, never the hard cap. Death alone isn't a timeout.
  const guard = !m.quests.mukkirStart || returning(r);
  const d = distance(pose, guard ? plan.guard : plan.outside[0]);
  const stage = returning(r) ? "return" : guard ? "guard" : "nest";
  if (stage !== r.stage || d < r.best - 20) {
    r.best = d;
    r.last = c.now;
    r.stage = stage;
  }
  if (c.now - r.last > 150000 || c.now - r.start > 1200000) {
    r.ended = c.now;
    c.emit("task-end", { task: "mukkir", reason: "timeout", count: r.count, kills: r.kills, deaths: r.deaths,
      duration: c.now - r.start, xp: m.lastXp - r.xp });
    if (c.goal?.nest && !m.pending) c.finish("timeout");
  }
}

export function nestGoals(plan, m, pose, live) {
  if (!plan || !active(m)) return [];
  const r = m.nest, back = returning(r);
  const indoor = isEnvCellId(pose.objCellId);
  const guard = !m.quests.mukkirStart || back;
  const goals = [];
  function add(p, kind, suffix, other = {}) {
    const key = kind + ":" + (p.wcid || "") + ":mukkir-" + suffix;
    if (m.cooldown[key] > m.elapsed) return;
    goals.push({ ...p, kind, key, score: 280 - goals.length, nest: true,
      refs: plan.refs, distance: distance(pose, p), ...other });
  }
  if (!guard) {
    const matches = live.filter(p => p.kind === "creature" && quarry(p) && isEnvCellId(p.objCellId) === indoor);
    for (const p of matches.sort((a, b) => distance(pose, a) - distance(pose, b))) add(p, "hunt", p.guid);
    if (goals.length) return goals;
    if (indoor) {
      for (const p of plan.spawns.filter(p => isEnvCellId(p.objCellId))
        .sort((a, b) => distance(pose, a) - distance(pose, b))) add(p, "hunt", p.objCellId);
      return goals;
    }
  }
  if (indoor) return goals; // Let the ordinary exit planner take us out.
  const dest = guard ? plan.guard : plan.outside[0];
  const x = worldX(pose.objCellId, pose.x), y = worldY(pose.objCellId, pose.y);
  const dx = worldX(dest.objCellId, dest.x) - x, dy = worldY(dest.objCellId, dest.y) - y;
  const d = Math.hypot(dx, dy);
  if (d <= 72) {
    if (guard) add(dest, "talk", r.stage, { quest: back ? "mukkirReward" : "mukkirStart" });
    else {
      for (const p of plan.outside) add(p, "hunt", p.x);
      const first = plan.spawns.find(p => isEnvCellId(p.objCellId));
      if (first) add(first, "hunt", "entry", { enter: true });
    }
    return goals;
  }
  // Run in short steps so each leg can use the normal town collision
  // preview. On a blocked cell try approaching from an offset.
  for (const offset of [0, 36, -36]) {
    const aim = worldToOutdoorCell(x + (68 * dx - offset * dy) / d, y + (68 * dy + offset * dx) / d, pose.z);
    add({ ...aim, objCellId: aim.lb }, "scout", aim.lb, { search: true });
  }
  return goals;
}
