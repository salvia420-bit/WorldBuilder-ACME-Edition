// A DAT portal is an opening in a wall. Only a live ACE object with
// ObjectDescriptionFlag.Door can make that opening an interaction.
import { isEnvCellId, worldX, worldY } from "../nav_frame.js";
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

// Keep a usable approach distance only for a confirmed street use
// followed by a physical crossing of this same leaf. A route estimate,
// appraisal or shop receipt does not supply this observation.
export function streetCrossing(m,use,crossing) {
  if (!use?.fromStreet || use.source!=="physics" || !use.guid || !use.wcid ||
      !use.pose?.objCellId || isEnvCellId(use.pose.objCellId) || !use.entrance ||
      !(use.range>=1 && use.range<=2.8) || use.guid!==crossing.guid ||
      !crossing.confirmed || crossing.source!=="physics" || crossing.at-use.at!==crossing.duration ||
      !(crossing.duration>=0 && crossing.duration<=15000)) return;
  const row=m.places["door:"+use.guid];
  if (row?.outcome==="success" && row.at>=use.at && row.at<=crossing.at)
    row.street={at:crossing.at,range:use.range,wcid:use.wcid};
}

// Only use the reply for the door we just examined. Cached property
// bags may still contain the Open flag from an earlier visit.
export function examineDoor(host, order, guid) {
  if (order?.kind !== "door" || !order.examined || order.guid !== guid) return;
  const reply = host.TryGetObjectAppraisal?.(guid);
  if (reply?.guid !== guid || !reply.identifySuccess) return;
  const props = reply.properties ?? reply;
  return { guid, open: props.bools?.Open ?? props.bools?.[2],
    locked: props.bools?.Locked ?? props.bools?.[3], state: host.TryGetObjectState(guid) };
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
    let mode = "use";
    if (state & ETHEREAL) mode = "open";
    else if (locked || last?.lockedUntil > m.elapsed) mode = "blocked";
    else if (last?.checkUntil > m.elapsed || last?.passUntil > m.elapsed) mode = "wait";
    else if (last?.avoidUntil > m.elapsed || (cooling && streak >= 3)) mode = "blocked";
    else if (open || cooling) mode = "wait";
    const cost = mode === "open" ? 0 : mode === "blocked" ? Infinity :
      last?.passUntil > m.elapsed || last?.checkUntil > m.elapsed ? 2 : 12 + 8 * streak;
    const missed = last?.outcome === "unconfirmed" && last.checkUntil > last.at;
    const previous=last?.street;
    const approach=last?.outcome==="success" && previous?.wcid===p.wcid && previous &&
      previous.at<=m.elapsed && m.elapsed-previous.at<=21600000 ? previous.range : undefined;
    doors.push({ ...p, wx: wx(p), wy: wy(p), state, open, locked, mode, cost, streak, missed,
      approach,part: buildingPart(h, p.guid) });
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
      // On the street we can get a positive appraisal at contact but
      // miss the state change and stay outside. On a later approach try
      // a normal Use from in front of the leaf. Require a unique physical
      // hit and permission at both scans. Never retry a reported open.
      const repeat=Math.abs(distance(pose,first.door)-first.door.approach)<=.45;
      if (first.door.mode === "use" && (first.door.missed || repeat) && first.source === "physics" &&
          !isEnvCellId(pose.objCellId) && first.across <= .85 &&
          distance(pose,first.door) <= 2.8 && h.CanUseObject?.(first.door.guid) === true)
        return { ...first, door:{ ...first.door, fromStreet:true } };
      if (first.door.mode === "use" && (close || first.door.streak) && distance(pose,first.door) >= 1.9) return;
      return first;
    }
    if (hit || (remaining -= span) < .01) return;
    x += dx;
    y += dy;
  }
}

// A waypoint can be consumed while our centre is still in a thin door
// frame. The remaining line may already point around the next corner,
// leaving the pivot behind us. Require the same unique live door on
// both faces and a route through the forward face of this exact cell.
export function frameDoor(graph,pose,legs,doors) {
  const id = pose?.objCellId, here = graph?.get(id);
  if (!isEnvCellId(id) || !here?.doors?.length || !doors.length) return;
  const leg = legs.find(l => l.lb !== id);
  if (!leg || !isEnvCellId(leg.lb)) return;
  if (here.neighbors?.includes(leg.lb)) return throughFrame(here,pose,leg,doors);
  // If the last half-metre step was consumed at the jamb, the pose
  // can still belong to the approach room. Allow exactly one skipped
  // cell with a reciprocal face and no alternative through this leaf.
  let match;
  for (const entry of here.doors) {
    if (!here.neighbors?.includes(entry.other) || !entry.at ||
        Math.hypot(entry.at.x-wx(pose),entry.at.y-wy(pose)) > 1.65) continue;
    const candidate = throughFrame(graph.get(entry.other),pose,leg,doors,entry);
    if (!candidate) continue;
    if (match) return;
    match = candidate;
  }
  return match;
}

function throughFrame(room,pose,leg,doors,entry) {
  if (room?.doors?.length !== 2) return;
  const [front,back] = room.doors[0].other === leg.lb ? room.doors : [room.doors[1],room.doors[0]];
  if (front.other !== leg.lb || back.other === leg.lb || !room.neighbors?.includes(leg.lb) ||
      !room.neighbors.includes(back.other) || Math.abs(front.bottom-back.bottom) > .25) return;
  const door = matchPortal(front,doors);
  if (!door || door.mode === "open" || door !== matchPortal(back,doors) ||
      distance(pose,door) > 1.65 || Math.abs(door.z-pose.z) > .65) return;
  if (entry && (back.other !== pose.objCellId || door !== matchPortal(entry,doors) ||
      Math.hypot(entry.at.x-back.at.x,entry.at.y-back.at.y) > .15 ||
      Math.abs(entry.bottom-back.bottom) > .25)) return;
  const dx = front.at.x-back.at.x, dy = front.at.y-back.at.y;
  const width = Math.hypot(dx,dy);
  if (!(width >= .2 && width <= 1.5)) return;
  const nx = dx / width, ny = dy / width;
  if (!(nx*front.normal?.x + ny*front.normal?.y > .9 && nx*back.normal?.x + ny*back.normal?.y < -.9 &&
        (wx(leg)-front.at.x)*nx + (wy(leg)-front.at.y)*ny > .05)) return;
  const along = (door.wx-wx(pose))*nx + (door.wy-wy(pose))*ny;
  const across = Math.abs((door.wx-wx(pose))*ny - (door.wy-wy(pose))*nx);
  // A jamb can stop the avatar just past the pivot. Confirm there is
  // still frame ahead of us, even if the next leg turns immediately.
  const ahead = (front.at.x-wx(pose))*nx + (front.at.y-wy(pose))*ny;
  if (along < -.25 || along > width || across > 1.5 || ahead < .05) return;
  return {door,along,across,source:"portal",nx,ny,frame:true,through:entry?.other};
}

// Detecting an obstacle several metres ahead is useful for planning,
// but stopping there leaves the server to walk the character into range.
// For a solid leaf keep following the threshold until we make contact.
// An offset pivot or a thick frame can stop us short of its origin.
export function approachDoor(pose, door, now, previous) {
  if (door?.mode !== "use") return;
  const gap = Math.hypot(wx(pose) - door.wx, wy(pose) - door.wy);
  const closer = previous?.guid !== door.guid || gap < previous.gap - .10;
  const at = closer ? now : previous.at;
  const contact = gap <= .45;
  const stalled = gap <= 1.65 && gap <= previous?.gap + .15 && now - at >= 1250;
  return { guid: door.guid, gap: closer ? gap : previous.gap, at,
    ready: !(door.state & HAS_PHYSICS_BSP) || contact || stalled || !!door.fromStreet };
}

// In a half-metre vestibule the next waypoint can be behind the
// character, or to one side after contact with a jamb. Measure passage
// along the original pair of threshold legs, in actual route order.
export function passageBearing(match, legs, graph, from, to) {
  const { door, nx, ny } = match;
  // The leaf can become visible after planning. A tiny sideways move
  // onto the next leg in a 0.5 m frame is a poor estimate of the way
  // through. Use the exact live match on the next directed edge, even
  // if this walk predates that match. Never infer a door from a wall.
  const openings = graph?.get(from)?.doors?.filter(d => d.other === to &&
    d.passage?.guid === door.guid && walkableExitDoor(d));
  if (openings?.length === 1) {
    const { x,y } = openings[0].normal;
    const length = Math.hypot(x,y);
    if (length > .7 && Number.isFinite(length)) return { nx:x/length, ny:y/length };
  }
  const thru = legs.filter(l => l.passage?.guid === door.guid);
  if (thru.length >= 2) {
    const a = thru[0], b = thru.at(-1);
    const dx = wx(b) - wx(a), dy = wy(b) - wy(a);
    const length = Math.hypot(dx,dy);
    const along = (door.wx - wx(a)) * dx + (door.wy - wy(a)) * dy;
    if (length >= .2 && length <= 4 && along >= 0 && along <= length * length)
      return { nx: dx / length, ny: dy / length };
  }
  return { nx, ny };
}

// A smoothed walk can skip a half-metre frame. If both openings
// belong to the same observed leaf, keep the actual adjacent edge
// for blocking and backing out. Do not guess at a junction.
export function passageEdge(graph,from,to,door,bearing) {
  if (!from || !to) return;
  const fallback=edgeKey(from,to), node=graph?.get(from);
  if (!door?.guid || !bearing || node?.doors?.length!==2 || node.neighbors?.includes(to) ||
      !node.doors.every(d=>node.neighbors?.includes(d.other) && d.passage?.guid===door.guid &&
        walkableExitDoor(d))) return fallback;
  const aligned=node.doors.filter(d=>d.normal.x*bearing.nx+d.normal.y*bearing.ny>.95);
  if (aligned.length!==1) return fallback;
  const first=aligned[0], next=graph.get(first.other);
  if (!next?.neighbors?.includes(to) || !next.neighbors.includes(from)) return fallback;
  return edgeKey(from,first.other);
}

// Replanning after Use normally sends an outdoor walker back to the
// street waypoint 2.5 m away. If still aligned with this same entrance,
// resume at the threshold. Keep every doorway leg and collision check.
export function atThreshold(pose, legs, attempt, memory) {
  const guid = attempt?.door.guid, face = legs[1], p = face?.passage;
  if (!guid || !attempt.from || isEnvCellId(attempt.from) || isEnvCellId(pose.objCellId) ||
      isEnvCellId(legs[0].lb) || !face?.doorway || p?.guid !== guid ||
      legs[2]?.passage?.guid !== guid || memory.elapsed - attempt.at > 15000) return false;
  const row = memory.places["door:" + guid];
  if (p.mode !== "open" && !(p.mode === "wait" && row?.at >= attempt.at && row.checkUntil > memory.elapsed))
    return false;
  const { door, nx, ny } = attempt;
  const dx = wx(pose) - door.wx, dy = wy(pose) - door.wy;
  const along = dx*nx + dy*ny;
  const bearing = passageBearing(attempt,legs);
  return bearing.nx*nx + bearing.ny*ny > .9 && Math.abs(pose.z - face.z) < .65 &&
    along >= -1.2 && along <= .35 && Math.abs(dx*ny - dy*nx) <= .55;
}

// A normal click on a nearby vendor also asks ACE to approach them.
// Try that once if walking through a recently appraised open entrance
// has stalled. Require a straight approach through this one leaf into
// the vendor's room. An acknowledgement of the click proves no trade.
export function vendorFromDoor(pose, legs, attempt, memory, goal, live, doors) {
  if (!attempt || isEnvCellId(pose.objCellId) || !attempt.from || isEnvCellId(attempt.from) ||
      goal.kind !== "shop" || !goal.triedEntrance || goal.viaDoor || !legs?.length) return;
  return throughDoor(pose,legs,attempt,memory,goal,live,doors,"vendor");
}

// Don't target a portal if approaching it could walk over a different
// one. Compare only placements on this floor and within this block.
export function clearOfPortals(a,b,gate,live) {
  const dx = b.x-a.x, dy = b.y-a.y, sq = dx*dx + dy*dy;
  return sq > 0 && live.every(p => {
    if (p.kind !== "portal" || p.guid === gate.guid || p.objCellId >>> 16 !== a.objCellId >>> 16 ||
        Math.abs(p.z - a.z) > 2) return true;
    const t = Math.min(1,Math.max(0,((p.x-a.x)*dx+(p.y-a.y)*dy)/sq));
    return Math.hypot(p.x-a.x-dx*t,p.y-a.y-dy*t) >= 2;
  });
}

// The same approach is possible from a Hub vestibule. Require the
// exact current portal in the next room, with only this door between.
// The caller also rechecks admission before issuing the ordinary use.
export function portalFromDoor(pose,legs,attempt,memory,goal,live,doors) {
  if (!attempt || !isEnvCellId(pose.objCellId) || !isEnvCellId(attempt.from) ||
      goal.kind !== "portal" || !goal.dungeon || goal.destination !== goal.dungeon || goal.viaDoor ||
      goal.hub !== pose.objCellId >>> 16 || goal.hub !== goal.objCellId >>> 16 ||
      pose.objCellId === goal.objCellId || !legs?.length || legs[0].lb !== pose.objCellId) return;
  const gate = throughDoor(pose,legs,attempt,memory,goal,live,doors,"portal");
  if (gate && (!goal.guid || gate.guid === goal.guid) && distance(pose,gate) <= 8 &&
      clearOfPortals(pose,gate,gate,live)) return gate;
}

function throughDoor(pose,legs,attempt,memory,goal,live,doors,kind) {
  const { guid } = attempt.door;
  const row = memory.places["door:" + guid];
  const door = doors.find(d => d.guid === guid);
  if (door?.mode !== "wait" || door.locked || !(row?.at >= attempt.at &&
      memory.elapsed - row.at >= 2250 && row.checkUntil > memory.elapsed) ||
      distance(pose,door) > 1.35) return;
  const faces = legs.slice(0,-1);
  if (![2,4].includes(faces.length) || faces.at(-1).lb !== goal.objCellId ||
      !faces.every(l => l.doorway && l.passage?.guid === guid && Math.abs(l.z-pose.z) <= .5)) return;
  const matching = live.filter(v => v.kind === kind && v.guid && v.wcid === goal.wcid && v.name === goal.name &&
    v.objCellId === goal.objCellId && distance(v,goal) < .4);
  const [target] = matching;
  if (matching.length !== 1 || Math.abs(target.z-pose.z) > .6) return;
  const x = wx(pose), y = wy(pose), dx = wx(target)-x, dy = wy(target)-y;
  const length = Math.hypot(dx,dy);
  if (!(length > 0 && length <= 10 && dx*attempt.nx + dy*attempt.ny > .75*length)) return;
  // Test the ray at each threshold centre, including both faces of
  // a narrow vestibule. Exclude targets around a corner or up stairs.
  for (const f of faces) {
    const u = wx(f)-x, v = wy(f)-y;
    if (Math.abs(u*dy-v*dx) > .55*length || u*dx+v*dy > length*length) return;
  }
  return target;
}

// Only back up to a position actually observed on this approach. Don't
// invent a step across the frame, down a stair or onto a different floor.
export function retryStep(door, bearing, positions) {
  if (!(door.state & HAS_PHYSICS_BSP)) return;
  for (let i = positions.length - 1; i >= 0; i--) {
    const p = positions[i];
    if (Math.abs(p.z - door.z) > .65) break;
    const dx = wx(p) - door.wx, dy = wy(p) - door.wy;
    const behind = -(dx * bearing.nx + dy * bearing.ny);
    if (behind < 1.8 || behind > 5.5 || Math.abs(dx * bearing.ny - dy * bearing.nx) > 1.8) continue;
    return { lb: p.objCellId, x: p.x, y: p.y, z: p.z, arriveM: .65, timeoutMs: 3000 };
  }
}

// A thin frame is a cell in its own right. Both faces can match the
// same locked object and disappear from the planning graph while the
// character stands between them. Step back out through the approach
// face only. Never make a blocked edge routable to get out of a frame.
export function frameExit(graph, pose, door, edge, bearing, nearby = [door]) {
  const id = pose?.objCellId, node = graph?.get(id);
  if (!bearing || !door || door.mode === "open" || node?.doors?.length !== 2 ||
      distance(pose,door) > 1.7 || !edge) return;
  const [front, back] = edgeKey(id,node.doors[0].other) === edge
    ? node.doors : [node.doors[1],node.doors[0]];
  if (front.other === back.other || edgeKey(id,front.other) !== edge ||
      !node.doors.every(d => node.neighbors?.includes(d.other) && matchPortal(d,nearby) === door) ||
      Math.abs(front.bottom-back.bottom) > .25) return;
  const x = back.at.x, y = back.at.y;
  const dx = x - front.at.x, dy = y - front.at.y;
  const width = Math.hypot(dx,dy);
  if (width < .2 || width > 1.5 || !(dx*bearing.nx + dy*bearing.ny <= -.7 * width)) return;
  let exit = back;
  // Some halls have two facing half-metre frames around the same
  // leaf. The centre just behind us is still inside its collision area.
  // Continue only across the reciprocal, straight, same-floor frame.
  const adjacent = graph.get(back.other);
  if (adjacent?.pos && Math.hypot(adjacent.pos.x-x,adjacent.pos.y-y) < 1) {
    if (adjacent.doors?.length !== 2 || Math.abs(adjacent.pos.z-pose.z) > .65 ||
        !adjacent.doors.every(d => adjacent.neighbors?.includes(d.other) &&
          matchPortal(d,nearby) === door && Math.abs(d.bottom-back.bottom) < .25)) return;
    const incoming = adjacent.doors.find(d => d.other === id);
    const outgoing = adjacent.doors.find(d => d.other !== id);
    if (!incoming || !outgoing || outgoing.other === front.other ||
        Math.hypot(incoming.at.x-x,incoming.at.y-y) > .15) return;
    const ox = outgoing.at.x-x, oy = outgoing.at.y-y, span = Math.hypot(ox,oy);
    if (!(span >= .2 && span <= 1.5 && ox*dx+oy*dy > .95*span*width)) return;
    exit = outgoing;
  }
  const room = graph.get(exit.other)?.pos;
  if (!room || Math.abs(room.z - pose.z) > .65 || Math.abs(back.bottom - pose.z) > .65) return;
  const ux = room.x-exit.at.x, uy = room.y-exit.at.y, length = Math.hypot(ux,uy);
  if (length < 1 || ux*dx + uy*dy < .7 * length * width) return;
  const scale = Math.min(1,1.5 / length);
  return { lb: exit.other, x: exit.at.x + ux*scale - worldX(exit.other,0),
    y: exit.at.y + uy*scale - worldY(exit.other,0), z: exit.bottom, arriveM: .45, timeoutMs: 3000 };
}

// An open-state acknowledgement and a successful walk are separate
// observations. Require a near, same-floor crossing of the approach line.
export function crossedDoor({ door, nx, ny }, pose) {
  const dx = wx(pose) - door.wx, dy = wy(pose) - door.wy;
  const beyond = dx*nx + dy*ny;
  return beyond >= .7 && beyond <= 5 && Math.abs(dx*ny - dy*nx) <= 1.6 && Math.abs(pose.z - door.z) <= 1.4;
}

// An appraised-open street door can admit us even when its physics
// update never arrives. Retain a short route back to the street. Neither
// a use reply nor walking past the outside of the shop proves entry.
export function rememberPassage(m, attempt, pose) {
  if (!attempt.from || isEnvCellId(attempt.from) || !isEnvCellId(pose.objCellId) ||
      !crossedDoor(attempt,pose)) return false;
  const key = "door:" + attempt.door.guid, row = m.places[key];
  if (!row?.checkUntil || row.at < attempt.at || row.lockedUntil > m.elapsed ||
      row.outcome !== "unconfirmed" || !(row.avoidUntil > m.elapsed)) return false;
  row.passUntil = m.elapsed + 15000;
  if (m.cooldown[key] === row.avoidUntil) m.cooldown[key] = row.passUntil;
  delete row.avoidUntil;
  return true;
}
