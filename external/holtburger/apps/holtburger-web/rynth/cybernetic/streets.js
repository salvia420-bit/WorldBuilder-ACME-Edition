// Residents of a walled town may be close across a wall but a long walk
// through the gates. The live collision preview can miss distant buildings.
// Use the same DAT placements as the scene, even with rendering disabled.
import { isEnvCellId, worldX, worldY, worldToOutdoorCell } from "../nav_frame.js";
import { steepTerrain } from "./terrain.js";

// Cut the triangle soup at torso height relative to the building origin.
// Projecting all triangles would close archways with their own lintels.
function slice(positions, walls) {
  for (let i = 0; i + 8 < positions.length; i += 9) {
    const segment = [];
    for (let j = 0; j < 9; j += 3) {
      const a = i + j, b = i + ((j + 3) % 9);
      const z = positions[a + 2], next = positions[b + 2];
      if ((z <= 1) === (next <= 1)) continue;
      const t = (1 - z) / (next - z);
      segment.push([positions[a] + t * (positions[b] - positions[a]),
        positions[a + 1] + t * (positions[b + 1] - positions[a + 1])]);
    }
    if (segment.length === 2) walls.push(segment);
  }
}

async function modelWalls(wasm, modelId) {
  const building = await wasm.fetchBuildingPlacement(modelId, false);
  let meshes;
  try { meshes = building.takePartMeshes(); }
  finally { building.free(); }
  const walls = [];
  try {
    for (const mesh of meshes) slice(mesh.positions, walls);
  } finally {
    for (const mesh of meshes) mesh.free();
  }
  return walls;
}

export async function blockWalls(wasm, block) {
  const base = (block << 16) >>> 0;
  const all = await wasm.fetch_landblock_objects(new Uint32Array([base | 0xfffe]), false);
  let buildings;
  try {
    buildings = all.filter(p => p.isBuilding && Math.abs(p.qx) < .01 && Math.abs(p.qy) < .01)
      .map(p => ({ id: p.modelId, x: worldX(base, p.x), y: worldY(base, p.y),
        cos: 1 - 2 * p.qz * p.qz, sin: 2 * p.qw * p.qz }));
  } finally {
    for (const p of all) p.free();
  }
  const models = new Map(), walls = [];
  for (const { id, x, y, cos, sin } of buildings) {
    if (!models.has(id)) models.set(id, await modelWalls(wasm, id));
    for (const segment of models.get(id))
      walls.push(segment.map(([a, b]) => [x + a * cos - b * sin, y + b * cos + a * sin]));
  }
  return walls;
}

// Four metre grid, fitting the whole 49,152 m world in a row of 16,384.
const step = 4, stride = 16384;
const grid = x => Math.round(x / step);
const key = (x, y) => x + stride * y;
const xy = n => [(n % stride) * step, Math.floor(n / stride) * step];

function obstacles(walls) {
  const blocked = new Set();
  for (const [[a, b], [c, d]] of walls) {
    const size = Math.max(1, Math.ceil(Math.hypot(c - a, d - b) / .5));
    for (let i = 0; i <= size; ++i) {
      const x = a + (c - a) * i / size, y = b + (d - b) * i / size;
      const u = grid(x), v = grid(y);
      for (let j = u - 1; j <= u + 1; j++) for (let k = v - 1; k <= v + 1; k++)
        if ((j * step - x) ** 2 + (k * step - y) ** 2 < 3.2 ** 2) blocked.add(key(j, k));
    }
  }
  return blocked;
}

// The way to a gate can take us out of the block and back into it.
// Include one neighbour along an axis if an endpoint is near a seam.
function axis(a, b) {
  let lo = Math.floor(Math.min(a, b) / 192), hi = Math.floor(Math.max(a, b) / 192);
  if (lo === hi && Math.min(a, b) - lo * 192 < 48 && lo > 0) lo--;
  else if (lo === hi && (hi + 1) * 192 - Math.max(a, b) < 48 && hi < 255) hi++;
  return [lo, hi];
}

function bounds(pose, target) {
  const x = worldX(pose.objCellId, pose.x), y = worldY(pose.objCellId, pose.y);
  const tx = worldX(target.lb, target.x), ty = worldY(target.lb, target.y);
  return { x, y, tx, ty, xs: axis(x, tx), ys: axis(y, ty) };
}

// Never search beyond the rectangle of loaded landblocks. The outdoor
// approach and the final few metres at the door are separate problems.
export function streetPlan(walls, pose, target, terrain) {
  const { x, y, tx, ty, xs, ys } = bounds(pose, target);
  const left = xs[0] * 48, right = (xs[1] + 1) * 48;
  const bottom = ys[0] * 48, top = (ys[1] + 1) * 48;
  if (right - left > 96 || top - bottom > 96) return null;
  const start = key(grid(x), grid(y)), end = key(grid(tx), grid(ty));
  const blocked = obstacles(walls);
  // The actual start is occupied by us, and the tested street-side
  // waypoint can lie inside the clearance margin of the doorway.
  blocked.delete(start);
  blocked.delete(end);
  const steep = steepTerrain(terrain);
  const obstructed = (i,j) => {
    const id = key(i,j);
    return blocked.has(id) || (id !== start && id !== end && steep(i * step, j * step));
  };
  function clear([a, b], [c, d]) {
    const n = Math.ceil(Math.hypot(c - a, d - b));
    let u = grid(a), v = grid(b);
    for (let i = 1; i <= n; i++) {
      const j = grid(a + (c - a) * i / n), k = grid(b + (d - b) * i / n);
      if (obstructed(j, k) || obstructed(u, k) || obstructed(j, v)) return false;
      u = j;
      v = k;
    }
    return true;
  }
  if (clear([x, y], [tx, ty])) return [];
  // At most four 48 by 48 blocks. Four-way BFS prevents diagonal
  // corner cutting. String pulling below recovers long diagonal legs.
  const queue = [start], prev = new Map([[start, null]]);
  for (let i = 0; i < queue.length && !prev.has(end); i++) {
    const p = queue[i];
    for (const q of [p + 1, p - 1, p + stride, p - stride]) {
      if (prev.has(q)) continue;
      const j = q % stride, k = Math.floor(q / stride);
      if (j <= left || j >= right || k <= bottom || k >= top) continue;
      if (obstructed(j, k)) continue;
      prev.set(q, p);
      queue.push(q);
    }
  }
  if (!prev.has(end)) return null;
  const path = [[tx, ty]];
  for (let p = prev.get(end); p !== start; p = prev.get(p)) path.push(xy(p));
  path.push([x, y]);
  const legs = [];
  for (let i = path.length - 1; i > 0;) {
    let j = Math.max(0, i - 64);
    while (j < i && !clear(path[i], path[j])) j++;
    if (j === i) return null;
    // Simplify before splitting long walks. Truncating a grid path
    // first can turn even a clear diagonal into a pair of right angles.
    const [a, b] = path[i], dx = path[j][0] - a, dy = path[j][1] - b;
    const n = Math.ceil(Math.hypot(dx, dy) / 40);
    for (let k = 1; k <= n; k++) {
      if (!j && k === n) break; // caller owns the final doorway leg
      const wx = a + k * dx / n, wy = b + k * dy / n;
      const z = terrain?.(wx, wy);
      legs.push({ ...worldToOutdoorCell(wx, wy, Number.isFinite(z) ? z : pose.z), arriveM: 1.2 });
    }
    i = j;
  }
  return legs;
}

export function streetRouter() {
  const cache = new Map();
  return (wasm, pose, target, now, terrain) => {
    if (!wasm?.fetchBuildingPlacement || !wasm.fetch_landblock_objects ||
        isEnvCellId(pose.objCellId) || isEnvCellId(target.lb)) return null;
    const { x, y, tx, ty, xs, ys } = bounds(pose, target);
    const d = Math.hypot(x - tx, y - ty);
    if (!(d >= 12 && d <= 192)) return null;
    const blocks = new Set();
    for (const i of xs) for (const j of ys) blocks.add(i * 256 + j);
    const district = [];
    for (const block of blocks) {
      let entry = cache.get(block);
      if (!entry || entry.failed && now >= entry.retry) {
        entry = { until: now + 10000, retry: now + 120000 };
        blockWalls(wasm, block).then(walls => { entry.walls = walls; })
          .catch(() => { entry.failed = true; });
      }
      cache.delete(block);
      cache.set(block, entry);
      district.push(entry);
    }
    while (cache.size > 4) cache.delete(cache.keys().next().value);
    if (district.some(e => e.failed || !e.walls && now >= e.until)) return null;
    if (district.some(e => !e.walls)) return undefined;
    return streetPlan(district.flatMap(e => e.walls), pose, target, terrain);
  };
}
