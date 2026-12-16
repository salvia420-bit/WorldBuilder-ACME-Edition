// Use the Live API's in-page preview against resident collision meshes.
// A clear preview is only a candidate. The drive still measures displacement.
import { spatialPreview } from "../../live-api/spatial.js";
import { isEnvCellId, worldX, worldY, worldToOutdoorCell } from "../nav_frame.js";

const position = p => ({ landblockId: p.lb ?? p.objCellId, coords: { x: p.x, y: p.y, z: p.z } });

// The ordinary router has a 30 second deadline per leg. Replan long
// outdoor approaches at a nearby point, where more terrain and town
// geometry are resident. Preserve portal, stitch and custom deadlines.
export function approachStep(pose, leg, terrain) {
  if (!leg || leg.portal || leg.stitch || leg.timeoutMs != null ||
      isEnvCellId(pose.objCellId) || isEnvCellId(leg.lb)) return;
  const x = worldX(pose.objCellId, pose.x), y = worldY(pose.objCellId, pose.y);
  const dx = worldX(leg.lb, leg.x) - x, dy = worldY(leg.lb, leg.y) - y;
  const d = Math.hypot(dx, dy);
  if (!(d > 96)) return;
  const wx = x + 72 * dx / d, wy = y + 72 * dy / d;
  const z = terrain?.(wx, wy);
  return { ...worldToOutdoorCell(wx, wy, Number.isFinite(z) ? z : pose.z), arriveM: 1.6 };
}

function sweep(session, preview, from, to) {
  return preview(session, position(from), {
    kind: "sphere-sweep", to: position(to), heightOffset: 1, radius: .4,
  });
}

// A single sidestep can only solve a one-corner problem. Search a small
// grid for a path with a clear final segment to a known shop entrance.
// Bound the number of probes even in a completely enclosed courtyard.
export function approach(session, pose, target, { preview = spatialPreview, stalled = false } = {}) {
  if (!session?.getRenderSet || isEnvCellId(pose.objCellId) || isEnvCellId(target.lb)) return null;
  const x = worldX(pose.objCellId, pose.x), y = worldY(pose.objCellId, pose.y);
  const tx = worldX(target.lb, target.x), ty = worldY(target.lb, target.y);
  const range = Math.hypot(tx - x, ty - y);
  if (range > 120 || range < 4) return null;
  const clear = (from, to) => {
    // A miss outside resident geometry isn't proof. Once a walk has
    // actually stalled, avoid the next three metres of that failed line.
    if (stalled) {
      const ax = worldX(from.lb ?? from.objCellId, from.x), ay = worldY(from.lb ?? from.objCellId, from.y);
      const dx = worldX(to.lb, to.x) - ax, dy = worldY(to.lb, to.y) - ay;
      const rx = x + 3 * (tx - x) / range - ax, ry = y + 3 * (ty - y) / range - ay;
      const t = Math.max(0, Math.min(1, (rx * dx + ry * dy) / (dx * dx + dy * dy || 1)));
      if (Math.hypot(rx - t * dx, ry - t * dy) < 2.9) return false;
    }
    return !sweep(session, preview, from, to).blocked;
  };
  const queue = [{ i: 0, j: 0, point: pose, path: [], cost: 0, score: 0 }];
  const visited = new Set(["0,0"]);
  const step = 6;
  for (let n = 0; queue.length && n < 24; n++) {
    queue.sort((a, b) => a.score - b.score);
    const node = queue.shift();
    if (clear(node.point, target)) return node.path;
    if (node.path.length >= 8) continue;
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
      const i = node.i + di, j = node.j + dj;
      const key = i + "," + j;
      if (visited.has(key)) continue;
      const wx = x + step * i, wy = y + step * j;
      const terrain = session.terrainHeightAt?.(wx, wy);
      const z = Number.isFinite(terrain) ? terrain : node.point.z;
      const length = step * Math.hypot(di, dj);
      if (Math.abs(z - node.point.z) > length * .6) continue;
      const point = { ...worldToOutdoorCell(wx, wy, z), arriveM: 1 };
      if (!clear(node.point, point)) continue;
      visited.add(key);
      const cost = node.cost + length;
      queue.push({ i, j, point, path: [...node.path, point], cost, score: cost + 1.4 * Math.hypot(tx - wx, ty - wy) });
    }
  }
  return null;
}

export function detour(session, pose, target, attempt, preview = spatialPreview) {
  if (!session?.getRenderSet) return null;
  const x = worldX(pose.objCellId, pose.x), y = worldY(pose.objCellId, pose.y);
  const dx = worldX(target.lb, target.x) - x, dy = worldY(target.lb, target.y) - y;
  const heading = Math.atan2(dy, dx);
  const side = attempt % 2 ? -1 : 1;
  const reach = 7 + attempt * 4;
  let best = null;
  for (const angle of [45, -45, 75, -75, 100, -100, 135, -135]) {
    const a = heading + angle * side * Math.PI / 180;
    const wx = x + reach * Math.cos(a), wy = y + reach * Math.sin(a);
    const terrain = session.terrainHeightAt?.(wx, wy);
    const z = Number.isFinite(terrain) ? terrain : pose.z;
    if (Math.abs(z - pose.z) > reach * .6) continue;
    const hop = worldToOutdoorCell(wx, wy, z);
    if (sweep(session, preview, pose, hop).blocked) continue;
    const onward = sweep(session, preview, hop, target);
    // Prefer a clear second leg, then the shortest remaining ground distance.
    const cost = (onward.blocked ? reach * 3 : 0) + Math.hypot(x + dx - wx, y + dy - wy);
    if (!best || cost < best.cost) best = { cost, hop };
  }
  return best && { ...best.hop, arriveM: 1.5, timeoutMs: 8000 };
}
