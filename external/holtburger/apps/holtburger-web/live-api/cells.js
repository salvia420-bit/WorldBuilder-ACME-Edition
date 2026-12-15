// All coordinates here are in the owning landblock, including indoor
// positions. The WASM snapshot is limited to the resident scene.
import { isEnvCellId } from "../rynth/nav_frame.js";
import { fault, invalid } from "./contract.mjs";

const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const length = v => Math.hypot(v.x, v.y, v.z);
function cross(a, b) {
  return { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x };
}
function unit(v, sign = 1) {
  const scale = sign / (length(v) || 1);
  return { x: v.x * scale, y: v.y * scale, z: v.z * scale };
}
export function center(vertices) {
  const out = { x: 0, y: 0, z: 0 };
  for (const v of vertices) for (const k of ["x", "y", "z"]) out[k] += v[k] / vertices.length;
  return out;
}
export function triangle([a, b, c]) {
  const n = cross(sub(b, a), sub(c, a));
  return { area: length(n) / 2, normal: unit(n) };
}

// Barycentric support height under a point, choosing the nearest floor in
// stacked rooms. Also used to qualify both sides of a doorway independently.
export function floorAt(cell, p, ceiling = 1.5) {
  let best = null;
  for (const [a, b, c] of cell?.floors ?? []) {
    const u = sub(b, a), v = sub(c, a), w = sub(p, a);
    const d = u.x * v.y - u.y * v.x;
    if (Math.abs(d) < 1e-6) continue;
    const s = (w.x * v.y - w.y * v.x) / d, t = (w.y * u.x - w.x * u.y) / d;
    if (s < -.001 || t < -.001 || s + t > 1.001) continue;
    const z = a.z + u.z * s + v.z * t;
    if (z <= p.z + ceiling && (best == null || Math.abs(z - p.z) < Math.abs(best - p.z))) best = z;
  }
  return best;
}

function doorway(cell, { other, vertices }, cells) {
  const c = center(vertices), [a, b, d] = vertices;
  const minZ = Math.min(...vertices.map(p => p.z));
  const height = Math.max(...vertices.map(p => p.z)) - minZ;
  const n = cross(sub(b, a), sub(d, a));
  const inwardNormal = unit(n, dot(n, sub(cell.floorPoint ?? cell.origin, c)) < 0 ? -1 : 1);
  const isOutdoor = (other & 65535) >= 65534;
  const across = cells.get(other);
  const horizontal = vertices.map(p => p.x * inwardNormal.y - p.y * inwardNormal.x);
  const width = Math.max(...horizontal) - Math.min(...horizontal);
  const near = sign => ({ x: c.x + sign * inwardNormal.x * .3, y: c.y + sign * inwardNormal.y * .3, z: minZ });
  const src = floorAt(cell, near(1)), dst = isOutdoor ? minZ : floorAt(across, near(-1));
  const drop = src != null && dst != null ? src - dst : null;
  const fits = width >= .65 && height >= 1.55 && Math.abs(inwardNormal.z) < .5;
  const traversal = !fits || drop == null ? "none" : drop > 1.5 ? "drop" : drop < -.65 ? "ledge" : "walk";
  return { otherCellId: isOutdoor ? null : other, isOutdoor, center: c, vertices,
    floorCenter: { ...c, z: src ?? minZ }, minZ, height, width, inwardNormal,
    traversal, walkable: traversal === "walk", dropHeight: drop > 0 ? drop : null };
}

export function geometry(h, landblock) {
  if (!landblock) throw invalid("Expected a nonzero cell ID");
  const json = h.liveCellGeometry(landblock);
  if (!json) throw fault("not_found", "Landblock geometry is not loaded");
  return readCells(json, landblock);
}

export function readCells(json, landblock) {
  const cells = new Map();
  for (const cell of JSON.parse(json)) {
    const support = floorAt(cell, cell.origin);
    const largest = cell.floors.reduce((best, v) => !best || triangle(v).area > triangle(best).area ? v : best, null);
    cell.floorPoint = support != null ? { ...cell.origin, z: support } : largest ? center(largest) : null;
    cells.set(cell.cellId, cell);
  }
  for (const cell of cells.values()) {
    cell.portals = cell.portals.map(p => doorway(cell, p, cells));
  }
  if (isEnvCellId(landblock) && !cells.has(landblock)) throw fault("not_found", "Indoor geometry is still loading");
  return cells;
}

export function worldCells(session, landblock) {
  const pose = session.position();
  const current = isEnvCellId(pose?.landblockId) ? pose.landblockId : session.h.getCurrentCellId?.() || pose?.landblockId;
  const landblockId = ((landblock ?? current) | 65535) >>> 0;
  const isOutdoor = !isEnvCellId(current);
  const currentCellId = !isOutdoor && (current >>> 16) === (landblockId >>> 16) ? current : null;
  const cells = Array.from(geometry(session.h, landblock ?? current).values(), ({ floors, ...cell }) => cell);
  cells.sort((a, b) => a.cellId - b.cellId);
  return { landblockId, currentCellId, isOutdoor, cells };
}
