// RynthSuite NavigationEngine.PickNearestByWalk. Price the candidate
// waypoints together over the resident indoor cells, using actual floor and
// doorway coordinates. No second movement controller or network request.
import { isEnvCellId, worldXY } from "./nav_frame.js";
import { floorAt, readCells } from "../live-api/cells.js";

const distance = (a,b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

export function indoorWalkLengths(host, pose) {
  const id = pose?.objCellId;
  if (!isEnvCellId(id) || !host?.TryGetIndoorCells) return null;
  let cells;
  try {
    const snapshot = host.TryGetIndoorCells(id);
    if (!snapshot) return null;
    cells = readCells(snapshot, id);
  } catch {
    // Arrival can precede scene streaming. Fall back to map distance.
    return null;
  }
  const [ox, oy] = worldXY(id, 0, 0);
  const entry = { id, at: pose, cost: 0 };
  // Dijkstra over doorways. A cell can have multiple ways in, and going via
  // its geometric centre would overestimate travel between adjacent doors.
  const arrivals = new Map([[id, [entry]]]);
  const costs = new Map();
  const queue = [entry];
  while (queue.length) {
    const cur = queue.pop();
    if (cur.edge && cur.cost !== costs.get(cur.edge)) continue;
    for (const edge of cells.get(cur.id).portals) {
      const dest = edge.otherCellId;
      if (!edge.walkable || !cells.has(dest)) continue;
      const cost = cur.cost + distance(cur.at, edge.floorCenter);
      if ((costs.get(edge) ?? Infinity) <= cost) continue;
      const next = { id: dest, at: edge.floorCenter, edge, cost };
      costs.set(edge, cost);
      if (!arrivals.has(dest)) arrivals.set(dest, []);
      arrivals.get(dest).push(next);
      let lo = 0, hi = queue.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (queue[mid].cost > cost) lo = mid + 1;
        else hi = mid;
      }
      queue.splice(lo, 0, next);
    }
  }
  return point => {
    const target = { x: point.wx - ox, y: point.wy - oy, z: point.z };
    let best = Infinity;
    for (const [cellId, paths] of arrivals) {
      const z = floorAt(cells.get(cellId), target);
      if (z == null || Math.abs(z - target.z) > 1.5) continue;
      for (const p of paths) best = Math.min(best, p.cost + distance(p.at, target));
    }
    return Number.isFinite(best) ? best : null;
  };
}
