// Outdoor terrain consists of 24 m cells cut on either diagonal. The
// four sectors meeting at the centre each belong to one floor triangle
// regardless of that diagonal. Sample its plane away from the seams.
// Use the same up-normal threshold as the Rynth indoor router and DAT.
import { isEnvCellId, worldX, worldY } from "../nav_frame.js";
import { crossesSea } from "../../app/terrain_water.js";

const FLOOR_Z = 0.66417414618662751;

export function steepTerrain(height,requireFloor=false) {
  if (!height) return () => requireFloor;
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
    const steep = Number.isFinite(gx) && Number.isFinite(gy) ?
      1 / Math.hypot(gx, gy, 1) < FLOOR_Z : requireFloor;
    seen.set(key, steep);
    return steep;
  };
}

// Intersect the actual walk with the torso-height slice of each wall.
// Grid rounding alone misses the first metre beside an arbitrary facade.
export function crossesWall(x, y, dx, dy, walls) {
  for (const [[a,b],[c,d]] of walls) {
    const u = c-a, v = d-b;
    const det = dx*v - dy*u;
    if (Math.abs(det) < 1e-8) continue;
    const s = ((a-x)*dy - (b-y)*dx) / det;
    if (s < 0 || s > 1) continue;
    const t = ((a-x)*v - (b-y)*u) / det;
    if (t > 0 && t <= 1) return true;
  }
  return false;
}

export function fieldRoutes(options, pose, height, walls = [], shorter, skipped, session, rules) {
  if ((!height && !walls.length && !session) || !pose?.objCellId || isEnvCellId(pose.objCellId)) return options;
  const steep = steepTerrain(height);
  const x = worldX(pose.objCellId, pose.x), y = worldY(pose.objCellId, pose.y);
  if (session) {
    // Do this before the slope fallback. No bridge can make the client
    // walk into an entirely water block, even during a retreat.
    const safe = options.filter(g => !["scout","hunt","revisit","attune"].includes(g.kind) ||
      !g.objCellId || isEnvCellId(g.objCellId) ||
      !crossesSea(session,x,y,worldX(g.objCellId,g.x),worldY(g.objCellId,g.y)));
    if (safe.length < options.length) {
      if (skipped) skipped.water = options.length - safe.length;
      options = safe;
    }
  }
  let wallsHit = 0;
  const open = (g, original) => {
    const dx = worldX(g.objCellId, g.x) - x, dy = worldY(g.objCellId, g.y) - y;
    const metres = Math.hypot(dx, dy);
    if ((g.kind === "scout" || g.kind === "attune") && crossesWall(x,y,dx,dy,walls)) {
      if (original) wallsHit++;
      return false;
    }
    for (let d = 2; d < Math.min(120, metres); d += 2) {
      if (steep(x + dx * d / metres, y + dy * d / metres)) return false;
    }
    return true;
  };
  let count = 0;
  const blocked = [];
  const passable = options.filter(g => {
    if (!["scout","hunt","revisit","attune"].includes(g.kind) || g.quest || g.search || g.nest ||
        g.investigation || !g.objCellId || isEnvCellId(g.objCellId) ||
        g.kind!=="attune" && g.distance <= 12) return true;
    const good = open(g, true);
    if (g.kind === "scout") {
      if (good) count++;
      else if (g.distance > 36) blocked.push(g);
    }
    return good;
  });
  const removed = options.length - passable.length;
  if (shorter && count <= 3 && blocked.length >= 4) {
    const keys = new Set(passable.map(g => g.key));
    for (const g of blocked) {
      const step = shorter(g);
      if (!step || keys.has(step.key) || !open(step)) continue;
      keys.add(step.key);
      passable.push(step);
      count++;
    }
  }
  // A route across a bridge or a floor above the terrain can still be
  // possible. Leave the original fallback intact if every scout fails.
  if (!removed) return options;
  // Extra detour candidates never need a fallback through blocked ground.
  if (rules?.strict) return passable;
  // Even a solitary stone must pass the physical reachability check.
  // The scout fallback below concerns ordinary exploratory movement.
  if (!count) {
    if (skipped) skipped.terrainFallback=true;
    if (!options.some(g=>g.kind==="attune")) return options;
    const clear = new Set(passable);
    return options.filter(g=>g.kind!=="attune" || clear.has(g));
  }
  if (skipped) Object.assign(skipped, { walls: wallsHit, steep: removed - wallsHit });
  return passable;
}
