// Bounded A* over the browser's resident terrain and indoor support polygons.
// Keep routing camera-independent and never treat missing terrain as height 0.
import { isEnvCellId, worldToOutdoorCell } from "../rynth/nav_frame.js";
import { probeFromSession, probeSegment } from "../rynth/sweep_probe.js";
import { worldPosition } from "../app/player_location.js";
import { distance, globalPoint } from "./spatial.js";
import { geometry, floorAt } from "./cells.js";
import { invalid } from "./contract.mjs";

export function bounded(value, fallback, min, max) {
  value ??= fallback;
  if (!Number.isFinite(value) || value < min || value > max) throw invalid("Expected a value between " + min + " and " + max);
  return value;
}

export function outdoors(x, y, z) {
  const p = worldToOutdoorCell(x, y, z);
  return { landblockId: p.lb, coords: { x: p.x, y: p.y, z } };
}

function horizontal(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

export function obstructions(s, p) {
  const zones = (p.avoidPositions ?? []).map(z => ({ ...globalPoint(z.position), radius: bounded(z.radius, 1, .01, 100) }));
  if (zones.length > 64) throw invalid("Use at most 64 avoidance zones");
  if (p.avoidPortals !== false || p.includeDynamicDoors !== false) {
    for (const guid of s.h.nearbyEntityGuids(250)) {
      const flags = s.h.objectDescFlags(guid);
      const portal = p.avoidPortals !== false && flags & 0x40000;
      const door = p.includeDynamicDoors !== false && flags & 0x1000 &&
        !s.h.objectBoolProperty(guid, 2) && !(s.h.objectPhysicsState(guid) & 4);
      if (!(portal || door)) continue;
      const position = worldPosition(s.host.TryGetObjectPosition(guid));
      if (position) zones.push({ ...globalPoint(position), radius: door ? .9 : 1.8, door: door ? guid : null });
    }
  }
  return zones;
}

export function intersection(a, b, zones, radius) {
  const dx = b.x - a.x, dy = b.y - a.y;
  let nearest = null;
  for (const zone of zones) {
    const t = Math.min(1, Math.max(0, ((zone.x - a.x) * dx + (zone.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    if (Math.abs(zone.z - (a.z + (b.z - a.z) * t)) > 2.5) continue;
    const d = Math.hypot(a.x + dx * t - zone.x, a.y + dy * t - zone.y);
    if (d <= zone.radius + radius && (!nearest || nearest.t > t)) nearest = { ...zone, t };
  }
  return nearest;
}

export function sweep(h, a, b, radius, height, cellIds) {
  return probeSegment(probeFromSession(h), { lb: a.landblockId, ...a.coords },
    { lb: b.landblockId, ...b.coords }, { radius, zOffset: height, cellIds });
}

class Frontier {
  heap = [];
  push(n) {
    let i = this.heap.length;
    this.heap.push(n);
    while (i > 0) {
      const j = (i - 1) >> 1;
      if (this.heap[j].f <= n.f) break;
      this.heap[i] = this.heap[j];
      i = j;
    }
    this.heap[i] = n;
  }
  pop() {
    const top = this.heap[0], end = this.heap.pop();
    if (this.heap.length) {
      let i = 0;
      while (2 * i + 1 < this.heap.length) {
        let j = 2 * i + 1;
        if (this.heap[j+1]?.f < this.heap[j].f) j++;
        if (end.f <= this.heap[j].f) break;
        this.heap[i] = this.heap[j];
        i = j;
      }
      this.heap[i] = end;
    }
    return top;
  }
}

export function path(s, p) {
  const from = p.from ?? s.position(), to = p.to, indoor = p.kind === "indoor-path";
  if (!from?.landblockId || !to.landblockId || [from, to].some(q => isEnvCellId(q.landblockId) !== indoor))
    throw invalid("Endpoints must both match the requested path type");
  if (indoor && (from.landblockId >>> 16) !== (to.landblockId >>> 16)) throw invalid("Use one dungeon landblock");
  const start = globalPoint(from), goal = globalPoint(to);
  if (horizontal(start, goal) > 8192) throw invalid("Path exceeds 8192 m");
  const spacing = indoor ? bounded(p.spacing, .75, .4, 1.5) : bounded(p.spacing, 2, 1, 4);
  const radius = bounded(p.clearanceRadius, indoor ? .45 : .55, .25, indoor ? 1 : 1.5);
  const arrive = bounded(p.arrivalRadius, 0, 0, 16);
  const maxDrop = bounded(p.maxDropHeight, 1.5, .5, 48);
  const slope = bounded(p.minSlopeNormalZ, .66417414, .0001, 1);
  const zones = obstructions(s, p);
  const cells = indoor ? geometry(s.h, from.landblockId) : null;
  const avoid = new Set(p.avoidCellIds ?? []);
  const corridor = p.corridorCellIds && new Set(p.corridorCellIds);
  if (corridor) {
    if (!corridor.size || corridor.size > 256) throw invalid("Use 1 to 256 corridor cells");
    for (const id of p.corridorCellIds) {
      if (!cells.has(id)) throw invalid("Missing corridor cell");
      for (const portal of cells.get(id).portals) corridor.add(portal.otherCellId);
    }
  }
  const allowed = id => !avoid.has(id) && (!corridor || corridor.has(id));
  const result = { kind: p.kind, reachable: false, totalDistance: 0, waypoints: [],
    ...(indoor ? { visitedCellIds: [], dropWaypointIndices: [] } : { reachedGoal: false }) };
  const fail = failureReason => ({ ...result, failureReason });
  const offsetX = start.x - from.coords.x, offsetY = start.y - from.coords.y;
  function support(x, y, z, id) {
    if (!indoor) {
      if (x < 0 || y < 0 || x >= 255 * 192 || y >= 255 * 192) return null;
      const terrain = s.h.terrainHeightAt(x, y);
      if (!Number.isFinite(terrain)) return null;
      const deck = s.h.probeContainerSurface?.(x, y, z + .65);
      return outdoors(x, y, deck?.normalZ >= slope && deck.z > terrain ? deck.z : terrain);
    }
    const q = { x: x - offsetX, y: y - offsetY, z };
    const floor = floorAt(cells.get(id), q, .65);
    return floor == null || !allowed(id) ? null : { landblockId: id, coords: { ...q, z: floor } };
  }
  let blockedByDoor;
  function clear(a, b, transition = false) {
    const x = globalPoint(a), y = globalPoint(b);
    const block = intersection(x, y, zones, radius);
    if (block) { if (block.door) blockedByDoor ??= block.door; return false; }
    const span = horizontal(x, y), samples = Math.max(1, Math.ceil(span / .6));
    let z = x.z;
    if (!transition) for (let i = 1; i <= samples; i++) {
      const t = i / samples;
      const q = support(x.x + (y.x - x.x) * t, x.y + (y.y - x.y) * t, z, a.landblockId);
      if (!q) return false;
      const dz = q.coords.z - z, run = span / samples;
      if (dz > .65 || dz < -maxDrop || (!indoor && run > 0 && run / Math.hypot(run, dz) < slope)) return false;
      z = q.coords.z;
    }
    if (!transition && Math.abs(z - y.z) > .65) return false;
    const ids = indoor ? [a.landblockId, b.landblockId] : null;
    const lift = Math.max(.9, radius + .15);
    return !sweep(s.h, a, b, radius, lift, ids).blocked;
  }
  const first = support(start.x, start.y, start.z, from.landblockId);
  const last = support(goal.x, goal.y, goal.z, to.landblockId);
  if (!first || indoor && Math.abs(first.coords.z - start.z) > maxDrop) return fail(indoor ? "start-off-mesh" : "start-unwalkable");
  if (indoor && (!last || Math.abs(last.coords.z - goal.z) > maxDrop)) return fail("goal-off-mesh");
  if (last && !arrive && intersection(goal, goal, zones.filter(z => !z.door), radius))
    return fail(indoor ? "goal-off-mesh" : "goal-unwalkable");

  const open = new Frontier(), cost = new Map();
  function push(position, prev, key, drop = false) {
    const g = prev ? prev.g + distance(prev.position, position) : 0;
    if (g >= (cost.get(key) ?? Infinity)) return;
    const heuristic = distance(position, to);
    cost.set(key, g);
    open.push({ position, g, key, prev, drop, heuristic, f: g + heuristic });
  }
  push(first, null, "start");
  let end, best, count = 0;
  while (open.heap.length && ++count <= 4096) {
    const n = open.pop();
    if (n.g !== cost.get(n.key)) continue;
    if (!best || best.heuristic > n.heuristic) best = n;
    const a = n.position, g = globalPoint(a), id = a.landblockId;
    if (!indoor || id === to.landblockId) {
      if (horizontal(g, goal) <= arrive && Math.abs(g.z - goal.z) <= 1.5 &&
          !intersection(g, goal, zones.filter(z => z.door), 0)) { end = n; break; }
      if (last && (n === best || n.heuristic < 3 * spacing) && n.heuristic < 192 && clear(a, last)) {
        end = { position: last, prev: n };
        break;
      }
    }
    if (indoor) for (const portal of cells.get(id).portals) {
      const nextId = portal.otherCellId;
      if (!nextId || !allowed(nextId) || !cells.has(nextId) || portal.width < 2 * radius ||
          !(portal.walkable || portal.traversal === "drop" && portal.dropHeight <= maxDrop)) continue;
      const { x, y, z } = portal.floorCenter, normal = portal.inwardNormal;
      const side = sign => support(offsetX + x + sign * normal.x * .35, offsetY + y + sign * normal.y * .35,
        z, sign > 0 ? id : nextId);
      const lip = side(1), landing = side(-1);
      if (!lip || !landing || distance(a, lip) > 2.5 * spacing || !clear(a, lip) || !clear(lip, landing, true)) continue;
      const prev = { position: lip, g: n.g + distance(a, lip), prev: n };
      push(landing, prev, "door/" + nextId + "/" + x + "/" + y, portal.traversal === "drop");
    }
    const ix = Math.round((g.x - start.x) / spacing), iy = Math.round((g.y - start.y) / spacing);
    for (let i = ix - 1; i <= ix + 1; i++) for (let j = iy - 1; j <= iy + 1; j++) {
      if (i === ix && j === iy) continue;
      const key = (indoor ? id : 0) + "/" + i + "/" + j;
      if ((cost.get(key) ?? Infinity) <= n.g) continue;
      const b = support(start.x + i * spacing, start.y + j * spacing, g.z, id);
      if (!b || (cost.get(key) ?? Infinity) <= n.g + distance(a, b) || !clear(a, b)) continue;
      push(b, n, key);
    }
  }
  if (!end && !indoor && !last && best?.prev && best.heuristic < distance(from, to) - spacing) {
    end = best;
    result.macroRemainingDistance = end.heuristic;
  }
  if (!end) {
    if (blockedByDoor) { result.blockedByDoor = blockedByDoor; return fail("blocked-by-door"); }
    return fail(count > 4096 ? "node-budget-exceeded" : "goal-unreachable");
  }
  const nodes = [];
  for (let n = end; n; n = n.prev) nodes.push(n);
  nodes.reverse();
  if (indoor) result.visitedCellIds.push(first.landblockId);
  for (let i = 1; i < nodes.length; i++) {
    const a = nodes[i - 1].position, b = nodes[i].position;
    if (indoor && b.landblockId !== a.landblockId) result.visitedCellIds.push(b.landblockId);
    if (nodes[i].drop) result.dropWaypointIndices.push(result.waypoints.length);
    result.totalDistance += distance(a, b);
    result.waypoints.push(b);
  }
  result.reachable = true;
  if (!indoor) result.reachedGoal = result.macroRemainingDistance == null;
  return result;
}
