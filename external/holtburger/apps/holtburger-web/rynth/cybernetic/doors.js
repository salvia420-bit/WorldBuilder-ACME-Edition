// A DAT portal is an opening in a wall. Only a live ACE object with
// ObjectDescriptionFlag.Door can make that opening an interaction.
import { worldX, worldY } from "../nav_frame.js";
import { walkableExitDoor, edgeKey } from "../indoor_router.js";
import { distance } from "./trail.js";

const ETHEREAL = 4;
const HAS_PHYSICS_BSP = 0x10000;
const wx = p => worldX(p.objCellId ?? p.lb, p.x);
const wy = p => worldY(p.objCellId ?? p.lb, p.y);

function buildingPart(h, guid) {
  const part = h.GetBuildingPartForDoor?.(guid);
  if (!part) return;
  try {
    const { landblockId, modelId, originX, originY, partIndex } = part;
    return { landblockId, modelId, originX, originY, partIndex };
  } finally { part.free?.(); }
}

export function senseDoors(h, live, m) {
  const doors = [];
  for (const p of live) {
    if (p.kind !== "door" || !p.guid) continue;
    const state = h.TryGetObjectState(p.guid);
    const open = h.TryGetObjectBoolProperty?.(p.guid, 2);
    const locked = h.TryGetObjectBoolProperty?.(p.guid, 3);
    const key = "door:" + p.guid, last = m.places[key];
    const streak = last && m.elapsed - last.at < 120000 ? last.streak : 0;
    const cooling = m.cooldown[key] > m.elapsed;
    // Open can precede the physics update. Never toggle it closed.
    // Only ETHEREAL confirms passage. IGNORE_COLLISIONS alone does not.
    const mode = state & ETHEREAL ? "open" : locked || last?.lockedUntil > m.elapsed || (cooling && streak >= 3) ? "blocked" :
      open || cooling ? "wait" : "use";
    const cost = mode === "open" ? 0 : mode === "blocked" ? Infinity : 12 + 8 * streak;
    doors.push({ ...p, wx: wx(p), wy: wy(p), state, open, locked, mode, cost, streak,
      part: buildingPart(h, p.guid) });
  }
  return doors;
}

function matchPortal(portal, doors) {
  if (!walkableExitDoor(portal) || !portal.at) return;
  let best, gap = Infinity, next = Infinity;
  for (const p of doors) {
    if (!(Math.abs(p.z - portal.bottom) <= 1.4)) continue;
    const d = Math.hypot(portal.at.x - p.wx, portal.at.y - p.wy);
    if (d < gap) { next = gap; gap = d; best = p; }
    else if (d < next) next = d;
  }
  if (gap <= 1.6 && next - gap > .25) return best;
}

// Derive a view per observation. Never bake a lock, retry, or open
// state into the cached geometry. Two portals may share a neighbour.
export function doorGraph(graph, doors) {
  if (!graph || !doors.length) return graph;
  const result = new Map(graph), blocked = new Set();
  for (const [id,node] of graph) {
    if (!node.doors?.length) continue;
    const keep = [], locked = new Set();
    let changed = false;
    for (const d of node.doors) {
      const p = matchPortal(d,doors);
      if (!p) { keep.push(d); continue; }
      changed = true;
      if (p.mode === "blocked") locked.add(d.other);
      else keep.push({ ...d, passage: { guid: p.guid, mode: p.mode, cost: p.cost } });
    }
    if (!changed) continue;
    for (const other of locked)
      if (!keep.some(d => d.other === other && walkableExitDoor(d))) blocked.add(edgeKey(id,other));
    keep.sort((a,b) => (a.passage?.cost ?? 0) - (b.passage?.cost ?? 0));
    result.set(id,{ ...node, doors: keep });
  }
  // One side can lack portal data, including the reverse of a lock.
  if (blocked.size) for (const [id,node] of result) {
    const allowed = other => !blocked.has(edgeKey(id,other));
    if (node.neighbors?.every(allowed) && (!node.exits || node.exits.every(allowed))) continue;
    result.set(id,{ ...node, neighbors: (node.neighbors || []).filter(allowed), exits: (node.exits || []).filter(allowed) });
  }
  return result;
}

export function doorCost(graph, a, b) {
  const find = (i,j) => graph.get(i)?.doors?.find(d => d.other === j && walkableExitDoor(d));
  return (find(a,b) ?? find(b,a))?.passage?.cost ?? 0;
}

// A Setup may place multiple identical GfxObjs. Require the exact
// placement and part, and never remove a long wall on an AABB hit.
export function doorWalls(walls, doors = []) {
  const registered = doors.filter(p => p.part && p.mode !== "blocked");
  const gates = new Map();
  if (!registered.length) return { solid: walls, gates };
  const parts = new Map();
  for (const line of walls) {
    const part = line.part;
    if (!part) continue;
    if (!parts.has(part)) {
      const matches = registered.filter(p => p.part.landblockId === part.landblockId &&
        p.part.modelId === part.modelId && p.part.partIndex === part.partIndex &&
        Math.abs(p.part.originX - part.originX) < .02 && Math.abs(p.part.originY - part.originY) < .02 &&
        Math.abs(p.z - part.z) <= 1.4);
      parts.set(part,matches.length === 1 ? matches[0] : null);
    }
    // Sanamar's whole shop is a single GfxObj, including both jambs.
    // A registration on such a part never makes any of its walls a leaf.
    const door = parts.get(part);
    if (door && line.some(([x,y]) => Math.hypot(x - door.wx,y - door.wy) > 2.1)) parts.set(part,null);
  }
  const solid = walls.filter(line => {
    const door = parts.get(line.part);
    if (!door) return true;
    if (door.mode !== "open") {
      if (!gates.has(door.guid)) gates.set(door.guid,{ door, lines: [] });
      gates.get(door.guid).lines.push(line);
    }
    return false;
  });
  return { solid, gates };
}

// The entity sweep returns contact geometry without an object ID. It
// can corroborate a live door on the segment, never create a target.
function contact(h, x,y,z, dx,dy) {
  const hit = h.s?.sweepSphereAgainstEntities?.(x,y,z+1, x+dx,y+dy,z+1, .28,10);
  if (!hit) return;
  try {
    if (hit.t >= 0 && hit.t <= 1) return [x + hit.t * dx, y + hit.t * dy];
  } finally { hit.free?.(); }
}

export function doorOnPath(h, pose, legs, doors, close = false) {
  const near = doors.filter(p => p.mode !== "open" && Math.abs(p.z - pose.z) <= 1.4 && distance(pose,p) < 4.5);
  if (!near.length) return;
  let x = wx(pose), y = wy(pose), remaining = 5;
  for (const leg of legs.slice(0,4)) {
    const dx = wx(leg)-x, dy = wy(leg)-y;
    const length = Math.hypot(dx,dy);
    if (length < .01) continue;
    const nx = dx / length, ny = dy / length, span = Math.min(length,remaining);
    const hit = contact(h,x,y,pose.z,nx*span,ny*span);
    const candidates = [];
    for (const p of near) {
      const tagged = leg.passage?.guid === p.guid;
      if (leg.passage && !tagged) continue;
      const along = (p.wx-x)*nx + (p.wy-y)*ny;
      const across = Math.abs((p.wx-x)*ny - (p.wy-y)*nx);
      if (along < -.1 || along > span + .1 || across > 1.6) continue;
      const bsp = hit && (p.state & HAS_PHYSICS_BSP) && Math.hypot(p.wx-hit[0],p.wy-hit[1]) < 1.6;
      if (hit && !bsp) continue;
      if (!tagged && !bsp && across > (p.part ? 1 : .65)) continue;
      // When the client knows the object has a BSP, require a contact or
      // a matched threshold. A parallel walk beside a door must pass by.
      if (!tagged && !p.part && !hit && (p.state & HAS_PHYSICS_BSP) && h.s?.sweepSphereAgainstEntities) continue;
      const source = bsp ? "physics" : tagged ? "portal" : p.part ? "building" : "segment";
      candidates.push({ door: p, along, across, source, nx, ny });
    }
    candidates.sort((a,b) => a.along - b.along || a.across - b.across);
    const first = candidates[0], second = candidates[1];
    if (first) {
      if (second && second.along - first.along < .6 && Math.abs(second.across - first.across) < .5) return;
      if (first.door.mode === "use" && (close || first.door.streak) && distance(pose,first.door) >= 1.9) return;
      return first;
    }
    if (hit || (remaining -= span) < .01) return;
    x += dx;
    y += dy;
  }
}

// An open-state acknowledgement and a successful walk are separate
// observations. Require a near, same-floor crossing of the approach line.
export function crossedDoor({ door, nx, ny }, pose) {
  const dx = wx(pose) - door.wx, dy = wy(pose) - door.wy;
  const beyond = dx*nx + dy*ny;
  return beyond >= .7 && beyond <= 5 && Math.abs(dx*ny - dy*nx) <= 1.6 && Math.abs(pose.z - door.z) <= 1.4;
}
