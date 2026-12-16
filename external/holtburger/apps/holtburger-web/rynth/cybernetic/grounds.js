import { isEnvCellId, worldX, worldY } from "../nav_frame.js";
import { distance } from "./trail.js";

// Track productive outdoor areas independently of individual spawns. A
// defeated creature may be gone by the time the next walk starts.
const hour = 3600000;
function area(p) {
  return Math.floor(worldX(p.objCellId, p.x) / 48) + "," + Math.floor(worldY(p.objCellId, p.y) / 48);
}

export function visit(grounds, pose, at, kills = 0) {
  if (!pose?.objCellId || isEnvCellId(pose.objCellId)) return;
  const key = area(pose);
  const prior = grounds[key];
  if (kills > 0) {
    const { objCellId, x, y, z } = pose;
    grounds[key] = { objCellId, x, y, z, last: at, previous: kills > 1 ? at : prior?.last, visited: at };
    for (const [k, p] of Object.entries(grounds)) if (at - p.last > hour) delete grounds[k];
  } else if (prior) prior.visited = at;
}

export function productiveAreas(grounds, pose, now, reach = 192) {
  if (!grounds || !pose?.objCellId || isEnvCellId(pose.objCellId)) return [];
  return Object.values(grounds).filter(p => p.previous != null && now - p.previous <= hour &&
    now - p.visited >= 60000 && distance(pose, p) <= reach);
}

// Older checkpoints contain kill totals reset on each login. Use the
// first accompanying sample only, and never assign kills across a portal.
export function replayGrounds(rows) {
  const result = {};
  let kills, pending = 0;
  for (const { type, data } of rows) {
    const e = JSON.parse(data);
    if (type === "session") kills = 0;
    if (type === "activity") {
      if (kills != null) pending += Math.max(0, e.kills - kills);
      kills = e.kills;
    } else {
      if (type === "sample" && e.hp > 0) visit(result, e.pose, e.at, pending);
      pending = 0;
    }
  }
  return result;
}
