// Outdoor terrain consists of 24 m cells cut on either diagonal. The
// four sectors meeting at the centre each belong to one floor triangle
// regardless of that diagonal. Sample its plane away from the seams.
// Use the same up-normal threshold as the Rynth indoor router and DAT.
import { isEnvCellId, worldX, worldY } from "../nav_frame.js";

const FLOOR_Z = 0.66417414618662751;

export function steepTerrain(height) {
  if (!height) return () => false;
  // Cache only within this decision. A missing block can become
  // resident later, and missing terrain does not rule out a route.
  const seen = new Map();
  return (x, y) => {
    const i = Math.floor(x / 24), j = Math.floor(y / 24);
    const a = i * 24 + 12, b = j * 24 + 12;
    const dx = x - a, dy = y - b;
    const side = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 0 : 1) : (dy > 0 ? 2 : 3);
    const key = (i * 2048 + j) * 4 + side;
    if (seen.has(key)) return seen.get(key);
    const u = a + (side === 0 ? 8 : side === 1 ? -8 : 0);
    const v = b + (side === 2 ? 8 : side === 3 ? -8 : 0);
    const gx = height(u + .5, v) - height(u - .5, v);
    const gy = height(u, v + .5) - height(u, v - .5);
    const steep = Number.isFinite(gx) && Number.isFinite(gy) && 1 / Math.hypot(gx, gy, 1) < FLOOR_Z;
    seen.set(key, steep);
    return steep;
  };
}

export function fieldRoutes(options, pose, height) {
  if (!height || !pose?.objCellId || isEnvCellId(pose.objCellId)) return options;
  const steep = steepTerrain(height);
  const x = worldX(pose.objCellId, pose.x), y = worldY(pose.objCellId, pose.y);
  let alternative = false;
  const passable = options.filter(g => {
    if (!["scout","hunt","revisit"].includes(g.kind) || g.quest || g.search || g.nest ||
        g.investigation || !g.objCellId || isEnvCellId(g.objCellId) || g.distance <= 12) return true;
    const dx = worldX(g.objCellId, g.x) - x, dy = worldY(g.objCellId, g.y) - y;
    const metres = Math.hypot(dx, dy);
    for (let d = 2; d < Math.min(120, metres); d += 2) {
      if (steep(x + dx * d / metres, y + dy * d / metres)) return false;
    }
    if (g.kind === "scout") alternative = true;
    return true;
  });
  // A route across a bridge or a floor above the terrain can still be
  // possible. Leave the original fallback intact if every scout fails.
  return alternative && passable.length < options.length ? passable : options;
}
