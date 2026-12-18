import { isEnvCellId, worldX, worldY } from "../nav_frame.js";

export const distance = (a, b) => Math.hypot(
  worldX(a.objCellId, a.x) - worldX(b.objCellId, b.x),
  worldY(a.objCellId, a.y) - worldY(b.objCellId, b.y), a.z - b.z);

export const outdoorTile = (x,y) => Math.floor(x/24) + "," + Math.floor(y/24);

// The endpoints of two parallel steps can occupy different 24 m
// tiles while covering the same patch. Use actual outdoor positions,
// including the middle of the proposed step. A long stop counts once.
export function trailOverlap(recent,now,[x,y],[u,v]) {
  let middle=30,end=36;
  for (const p of recent || []) {
    const age=now-p.at;
    if (!(age>=5000 && age<=600000)) continue;
    const [a,b]=p.xy;
    if (Math.abs(u-a)>72 || Math.abs(v-b)>72) continue;
    // A 48 m scout can reverse in seven seconds. During the first
    // fifteen seconds count only ground we actually left by a tile.
    if (age<15000 && Math.hypot(x-a,y-b)<24) continue;
    middle=Math.min(middle,Math.hypot((x+u)/2-a,(y+v)/2-b));
    end=Math.min(end,Math.hypot(u-a,v-b));
  }
  return (30-middle)+(36-end);
}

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
