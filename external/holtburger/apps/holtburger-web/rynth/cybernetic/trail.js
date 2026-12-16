import { isEnvCellId, worldX, worldY } from "../nav_frame.js";

export const distance = (a, b) => Math.hypot(
  worldX(a.objCellId, a.x) - worldX(b.objCellId, b.x),
  worldY(a.objCellId, a.y) - worldY(b.objCellId, b.y), a.z - b.z);

// Keep the path actually walked since earning XP in the open world.
// Elide loops only when revisiting the same cell at the same elevation.
// Never invent a straight return path across a death, portal, or large gap.
export function trace(trail, pose, earned = false) {
  if (!pose?.objCellId) return null;
  const { objCellId, x, y, z } = pose;
  const point = { objCellId, x, y, z };
  if (earned) return isEnvCellId(objCellId) ? null : [point];
  if (!trail?.length || distance(trail.at(-1), pose) > 40) return null;
  const at = trail.findIndex(p => p.objCellId === objCellId && distance(p, pose) < 2.5);
  if (at >= 0) trail.length = at + 1;
  else if (trail.length < 320) trail.push(point);
  else return null;
  return trail;
}

// Older checkpoints lack a trail. Reconstruct from the same character's
// ordinary observations only when the log covers the entire interval.
export function replayTrail(rows, lastXpMs) {
  let trail;
  for (const { type, data } of rows) {
    if (type !== "sample") return null;
    const { pose, at } = JSON.parse(data);
    if (trail === undefined && at - lastXpMs > 5000) return null;
    trail = trace(trail, pose, trail === undefined);
    if (!trail) return null;
  }
  return trail ?? null;
}
