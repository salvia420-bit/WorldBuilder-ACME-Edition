// Pure planning. Static rows are hypotheses. Only an observed GUID can become
// the target of an interaction, and a name alone never authorizes a transfer.
import { isEnvCellId, worldX, worldY, worldToOutdoorCell } from "../nav_frame.js";
import { findPath, findExitPath, toLegs, isUprightDoor, walkableExitDoor, edgeKey, isDropEdge } from "../indoor_router.js";
import { count, needsShop, outOfKits, marketRoute, healingKit, lowKit, kitLimit, kitTarget, retrySupplier, reserveKit, paidOffers } from "./economy.js";
import { utility, random } from "./memory.js";
import { distance, outdoorTile } from "./trail.js";
import { productiveAreas } from "./grounds.js";
import { poorAward, yieldBonus } from "./yields.js";
import { doorCost, doorGraph } from "./doors.js";
import { inSection } from "./rooms.js";
import { screenedResident, trialContact } from "./prospect.js";
import { awareness } from "./awareness.js";
import { magicMarket } from "./magic_shop.js";
import { staminaMarket } from "./stamina.js";
import { rationMarket } from "./rations.js";
export { distance };

// Random outdoor frontiers have no authoritative elevation. The shared
// router evaluates horizontal arrival. NPCs and indoor goals still use Z.
export function distanceToGoal(pose, goal) {
  return distance(pose, goal.kind === "scout" && !isEnvCellId(goal.objCellId)
    ? { ...goal, z: pose.z } : goal);
}

export function tile(p) {
  return isEnvCellId(p.objCellId) ? String(p.objCellId)
    : outdoorTile(worldX(p.objCellId, p.x), worldY(p.objCellId, p.y));
}

// A short alternative gets its own tile, visit history and utility.
// Never inherit the cooldown or prediction of an unreachable endpoint.
export function shortScout(pose, far, m) {
  const x = worldX(pose.objCellId, pose.x), y = worldY(pose.objCellId, pose.y);
  const dx = worldX(far.objCellId, far.x) - x, dy = worldY(far.objCellId, far.y) - y;
  const metres = Math.hypot(dx,dy);
  if (!(metres > 36)) return;
  const p = worldToOutdoorCell(x + 24*dx/metres, y + 24*dy/metres, pose.z);
  const dest = { ...p, objCellId: p.lb };
  const id = tile(dest);
  if (id === tile(pose)) return;
  const g = { ...dest, kind: "scout", key: "scout::" + id,
    priority: m.visits[id] ? -16 : 6, reward: 10, distance: 24, shortStep: true };
  g.score = utility(g, m, true);
  if (Number.isFinite(g.score)) return g;
}

export function advancement(stats, memory, loadout) {
  // ACE can grant skill XP, then invest it on the next server tick.
  if (memory.elapsed < memory.creditAfter) return;
  const choices = [];
  // A Soldier's Endurance also buys half a point of Health and one of
  // Stamina per rank. Quickness and Coordination both feed Melee Defense.
  // Use observed marginal XP prices, never spend a wiki estimate.
  const geared = loadout && memory.quests.earlyExit && stats.skills?.[44]?.training === 3;
  const shield = stats.skills?.[48];
  const capped = shield && loadout?.shieldAL > 0 &&
    shield.current >= loadout.shieldAL * (shield.training === 3 ? 1 : 2);
  const choicesByBuild = geared ? [
    ["skills", 44, 3], ["skills", 6, 4], ["skills", 48, capped ? 0 : 1],
    ["skills", 52, stats.skills[52]?.current < stats.skills[44].current ? .55 : 0],
    ["vitals", 1, 2.5], ["attributes", 2, 1.8], ["attributes", 3, .8],
    ["attributes", 1, memory.burdenHold ? 4 : 1.5], ["attributes", 4, 1.5],
    ["skills", 21, loadout.kits ? 1 : .4], ["vitals", 3, .35],
  ] : [
    ["skills", 44, 3], ["skills", 6, 3], ["skills", 48, 1], ["vitals", 1, 2],
    ["attributes", 1, memory.burdenHold ? 4 : 1], ["attributes", 4, 1], ["skills", 21, 1], ["vitals", 3, 1],
  ];
  for (const [group, id, weight] of choicesByBuild) {
    if (!weight) continue;
    const row = stats[group]?.[id];
    if (!Number.isFinite(row?.ranks) || (group === "skills" && row.training < 2)) continue;
    const key = group + ":" + id;
    if (memory.cooldown[key] > memory.elapsed) continue;
    if (row.nextCost > 0 && row.nextCost <= stats.unspentXp) {
      choices.push({ key, group, id, before: row.ranks, cost: row.nextCost, price: row.nextCost / weight });
    }
  }
  return choices.sort((a, b) => a.price - b.price)[0];
}

// A window or gallery can connect two cells without being a walkable
// passage. Require matching evidence from both sides. Preserve ramps,
// measured stair connections and unmeasured seams.
export function raisedBarriers(graph, excluded) {
  const flat=n=>n?.floorZMax-n?.floorZMin<=.05;
  const blocked=new Set(excluded);
  for (const [id,a] of graph || []) {
    if (!flat(a)) continue;
    for (const bId of a.neighbors || []) {
      const b=graph.get(bId);
      if (!flat(b) || !(b.floorZMin>a.floorZMax+.75) ||
          a.floorLinks?.has(bId) || b.floorLinks?.has(id) ||
          a.stairs?.has(bId) || b.stairs?.has(id)) continue;
      const high=(node,other)=>{
        const doors=node.doors?.filter(d=>d.other===other);
        return doors?.length && doors.every(d=>isUprightDoor(d) && d.bottom>a.floorZMax+.75);
      };
      if (high(a,bId) && high(b,id)) blocked.add(edgeKey(id,bId));
    }
  }
  return blocked;
}

// Only after the measured route failed, describe one reachable exit
// from the original graph. A rejected opening never supplies route legs.
function rejectedExit(graph,cell,excludeEdges) {
  if (!graph?.has(cell)) return "room";
  const raw=findExitPath(graph,cell,{bodySized:true,excludeEdges});
  if (!raw) return "exit";
  const door=raw.exitDoor;
  if (!door) return "polygon";
  if (!isUprightDoor(door)) return "orientation";
  if (!walkableExitDoor(door)) return "height";
  const room=graph.get(raw.exitCell), floor=room.floorZMin ?? room.pos.z;
  if (![door.height,door.bottom,floor].every(Number.isFinite)) return "unmeasured";
  return "sill";
}

// A sloping room can meet the street at its high edge. Verify both
// ends of the actual floor and the ground outside before treating the
// high opening as a street door. Never move the room's floor plane.
function rampDoor(graph,id,node,door,heightAt) {
  const ramp=node.ramp;
  if (!ramp || !heightAt || !isUprightDoor(door) || door.passage?.mode==="blocked") return;
  const {low,high,dx,dy}=ramp;
  const matches=(d,p,sign)=>Math.hypot(p.x-d.at.x,p.y-d.at.y,p.z-d.bottom)<.18 &&
    (d.normal.x*dx+d.normal.y*dy)*sign>.96;
  if (!matches(door,high,1)) return;
  const landing=heightAt(high.x+2.5*dx,high.y+2.5*dy);
  if (!Number.isFinite(landing) || Math.abs(landing-high.z)>.45) return;
  const near=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z)<.2;
  const inside=node.doors.some(d=>walkableExitDoor(d) && matches(d,low,-1) &&
    graph.get(d.other)?.doors?.some(r=>r.other===id && walkableExitDoor(r) &&
      matches(r,low,1) && near(d.at,r.at)));
  if (!inside) return;
  if (walkableExitDoor(door) && Number.isFinite(door.height)) return door;
  // A low face may be only the bottom of the opening. The cell above
  // must share a reciprocal ceiling portal and a contiguous upper face
  // onto the same street. An isolated window remains too low.
  if (!(door.height>=1.5) || door.passage) return;
  const seam=door.bottom+door.height;
  for (const d of node.doors) {
    const centreX=(low.x+high.x)/2,centreY=(low.y+high.y)/2;
    if (!(d.normal.z>.8 && Math.abs(d.bottom+d.height-seam)<.05 &&
        Math.hypot(d.at.x-centreX,d.at.y-centreY)<.35 && d.height>0 &&
        node.neighbors?.includes(d.other)) || d.passage) continue;
    const above=graph.get(d.other);
    if (!above?.neighbors?.includes(id) || !above.exits?.includes(door.other) ||
        !above.doors?.some(r=>r.other===id && near(r.at,d.at) && r.normal.z<-.8 && !r.passage &&
          Math.abs(r.height-d.height)<.05 && Math.abs(r.bottom-d.bottom)<.05)) continue;
    for (const top of above.doors) {
      if (top.other!==door.other || top.passage || !isUprightDoor(top) ||
          !(Math.abs(top.bottom-seam)<.05 && Math.hypot(top.at.x-door.at.x,top.at.y-door.at.y)<.25 &&
            top.normal.x*dx+top.normal.y*dy>.96 && top.height>0 && Number.isFinite(top.height))) continue;
      const opening={...door,height:top.bottom+top.height-door.bottom};
      if (walkableExitDoor(opening)) return opening;
    }
  }
}

// An indoor vendor can be visible from the street through a wall or a
// low window. Only cross the boundary via a measured, walkable opening.
function street(graph, cell, excludeEdges, approachFrom, avoid, heightAt, onMiss) {
  if (!graph) {
    onMiss?.("room");
    return null;
  }
  // Sanamar has 1.83 m openings with 1.14 m sills. Filter these *before*
  // the search so it can walk through the next room to a real entrance.
  const grounded = new Map(graph);
  for (const [id, node] of graph) {
    if (!node.exits?.length) continue;
    const floor = node.floorZMin ?? node.pos.z;
    const doors = [];
    for (const d of node.doors || []) {
      if (!node.exits.includes(d.other) || walkableExitDoor(d) && Number.isFinite(d.height) &&
          Math.abs(d.bottom-floor)<=.45) doors.push(d);
      else {
        const entry=rampDoor(graph,id,node,d,heightAt);
        if (entry) doors.push(entry);
      }
    }
    const exits = node.exits.filter(other => doors.some(d => d.other === other));
    grounded.set(id, { ...node, doors, exits });
  }
  const exit = findExitPath(grounded, cell, { bodySized: true, excludeEdges });
  if (!exit?.exitDoor) {
    onMiss?.(rejectedExit(graph,cell,excludeEdges));
    return null;
  }
  let best;
  const sensed = [...grounded.values()].some(n => n.doors?.some(d => d.passage));
  const compare = sensed || !!avoid || approachFrom?.kind === "leave" || !!heightAt;
  const exits = compare ? [...grounded.keys()].filter(id => grounded.get(id).exits?.length) : [exit.exitCell];
  for (const exitCell of exits) {
    const room = grounded.get(exitCell);
    const path = compare ? findPath(grounded, cell, exitCell, { bodySized: true, excludeEdges,
      edgePenalty: (a,b) => doorCost(grounded,a,b) }) : exit.path;
    if (!path) continue;
    let travel = 0;
    for (let i = 1; i < path.length; i++) {
      const a = grounded.get(path[i-1]).pos, b = grounded.get(path[i]).pos;
      travel += Math.hypot(a.x-b.x,a.y-b.y) + doorCost(grounded,path[i-1],path[i]);
    }
    // The healer's two doors lead to the SAME outdoor cell. Rank the
    // actual openings, preserving the selected polygon for both leg lists.
    for (const door of room.doors) {
      if (!room.exits.includes(door.other)) continue;
      const { at, normal, bottom } = door;
      const scale = 2.5 / Math.hypot(normal.x, normal.y);
      if (!Number.isFinite(scale)) continue;
      const outside = worldToOutdoorCell(at.x + normal.x * scale, at.y + normal.y * scale, bottom);
      const point = { ...outside, objCellId: outside.lb };
      // A fresh open leaf is better evidence than yesterday's failed
      // approach. A failure may demote a door, never ban the only exit.
      const retry = avoid && door.passage?.mode !== "open" && distance(avoid, point) < 1;
      // An upper balcony and the door we used can share a LandCell.
      // Prefer a recently observed street height over a floor change.
      // When executing a chosen exit, preserve that exact opening if
      // it is still accessible in the new observation.
      const metres = approachFrom ? distance(approachFrom, point) : 0;
      const balcony = approachFrom && metres <= 12 && Math.abs(approachFrom.z - bottom) > 1.5;
      // After both ground-floor doors failed, an exterior balcony was
      // the only graph exit left. Check the actual outdoor landing before
      // sending a street approach there. Preserve elevated walks and
      // ordinary exits from the building when terrain is unavailable.
      let aboveStreet=false;
      if (heightAt && approachFrom && approachFrom.kind!=="leave" &&
          Math.abs(approachFrom.z-bottom)>1.5) {
        const floor=heightAt(worldX(outside.lb,outside.x),worldY(outside.lb,outside.y));
        aboveStreet=Number.isFinite(floor) && bottom-floor>1.5;
        if (balcony && Number.isFinite(floor) && Math.abs(floor-approachFrom.z)<.8 &&
            Math.abs(floor-bottom)>1.5) continue;
      }
      // A free choice of exit can prefer a ground-level landing over
      // an open balcony. A named exit continues to keep its exact door.
      const chooseGround=approachFrom?.kind==="leave" && approachFrom.preferGround && heightAt;
      const landing=chooseGround ? heightAt(worldX(outside.lb,outside.x),worldY(outside.lb,outside.y)) : null;
      const elevated=Number.isFinite(landing) && Math.abs(bottom-landing)>1.5;
      const alternate = approachFrom?.kind === "leave" && !chooseGround && metres > 1;
      const score = travel + (door.passage?.cost ?? 0) + metres +
        (elevated?256:balcony || aboveStreet ? 96 : 0) + (retry ? 48 : 0) + (alternate ? 1000 : 0);
      if (!best || score < best.score)
        best = { path, exitCell, exitDoor: door, outside: { ...outside, arriveM: 1 }, score };
    }
  }
  if (!best) onMiss?.("landing");
  return best ?? null;
}

// A short outdoor walk can go through a covered passage. From the
// observed room, find a real exit on that walk and independently check
// that the original approach still works from its outdoor landing.
export function courtyardExit(graph,pose,goal,exclude,heightAt,course) {
  if (goal?.kind!=="portal" || !goal.enter || !goal.untried || !heightAt ||
      !isEnvCellId(pose?.objCellId) || pose.cellResolved!==true || !graph?.has(pose.objCellId) ||
      !graph.has(goal.objCellId) || !Array.isArray(course) || course.length<3 || course.length>13) return;
  const block=pose.objCellId>>>16;
  const point=l=>({objCellId:l.lb,x:l.x,y:l.y,z:l.z});
  const ground=l=>l && l.lb>>>16===block && (l.lb&65535)>0 && (l.lb&65535)<=64 &&
    !l.portal && !l.enterCell && !l.doorway && Math.abs(l.z-pose.z)<=.45;
  if (goal.objCellId>>>16!==block || !course.every(ground)) return;
  const step=point(course.at(-1));
  if (!(distance(pose,step)<=24)) return;
  const legs=route(graph,pose,{...step,kind:"leave",preferGround:true},exclude,heightAt);
  if (!legs || legs.length<3 || legs.length>9 || !ground(legs.at(-1))) return;
  const landing=point(legs.at(-1)), door=point(legs.at(-2));
  if (!(distance(landing,step)+2<=distance(pose,step) && distance(door,pose)>=2 &&
        Math.abs(heightAt(worldX(landing.objCellId,landing.x),worldY(landing.objCellId,landing.y))-landing.z)<=.45)) return;
  // Stay on the path that led to the door. Do not route an untried
  // entrance through another floor or a distant part of the building.
  function along(leg) {
    // Only the turns are stored. The next door can be in the middle
    // of a straight leg between them, including on a landcell seam.
    return course.some((q,i)=>{
      if (!i) return false;
      const a=course[i-1], dx=q.x-a.x, dy=q.y-a.y, n=dx*dx+dy*dy;
      const u=leg.x-a.x, v=leg.y-a.y;
      const t=n>0 ? Math.max(0,Math.min(1,(u*dx+v*dy)/n)) : 0;
      return Math.hypot(u-t*dx,v-t*dy)<=1.25;
    });
  }
  for (const leg of legs.slice(0,-1)) {
    if (!leg.doorway || leg.portal || leg.lb>>>16!==block || !isEnvCellId(leg.lb) ||
        !(Math.abs(leg.z-pose.z)<=.45) || !along(leg)) return;
  }
  const next=route(graph,landing,goal,exclude,heightAt);
  if (!next?.[1]?.doorway || next.at(-1).lb!==goal.objCellId ||
      !ground(next[0]) || !(distance(step,point(next[0]))<1)) return;
  return {legs,landing,step};
}

// Prefer the opening we actually crossed, even after a shop transaction
// replaced the original goal. The other door can lead to the same cell.
function wayOut(graph, pose, memory) {
  const p = memory.streetPose, failed = memory.blockedExit;
  const from = p && memory.elapsed - p.at < 600000 && distance(pose, p) < 24 ? p : null;
  const avoid = failed && memory.elapsed - failed.at < 300000 ? failed : null;
  return street(graph, pose.objCellId, raisedBarriers(graph), from, avoid);
}

// A cooldown belongs to an opening. Two doors on the same building can
// lead to the same outdoor tile, even on different floors.
function leaveKey(p) {
  return "leave::" + tile(p) + ":" + [p.x,p.y,p.z].map(v => Math.round(2*v)).join(",");
}

// A one-way drop can leave the arrival portal visible upstairs. Require
// a known portal with no walkable path, no outdoor exit, and evidence
// that every reachable cell was explored or repeatedly attempted.
export function sealedFloor(graph, pose, memory, live) {
  const cell = pose?.objCellId;
  if (!memory.quests.earlyExit || !isEnvCellId(cell) || !graph?.has(cell) ||
      memory.elapsed - memory.progress < 300000 || memory.recallAfter > memory.elapsed ||
      memory.assignment || memory.pending || memory.recoveringSince != null ||
      live.some(p => p.kind === "creature")) return false;
  const portals = live.filter(p => p.kind === "portal" && p.objCellId >>> 16 === cell >>> 16);
  const path = id => findPath(graph, cell, id, { bodySized: true });
  if (!portals.length || portals.some(p => !graph.has(p.objCellId) || path(p.objCellId)) ||
      wayOut(graph, pose, memory)) return false;
  let tried = false;
  for (const id of graph.keys()) {
    if (id === cell || memory.visits[id]) continue;
    const row = memory.places["scout::" + id];
    if (row && (row.streak >= 3 || row.success >= 3)) {
      if (row.at > memory.progress && memory.elapsed - row.at < 180000 && path(id)) tried = true;
      continue;
    }
    if (path(id)) return false;
  }
  return tried;
}

// A shop can remain physically closed despite an acknowledged use.
// Limit recall to a repeated failure at the current exit.
export function stranded(graph, pose, memory, doors, live, clear) {
  if (!memory.quests.earlyExit || !isEnvCellId(pose.objCellId) ||
      memory.assignment || memory.pending || memory.recoveringSince != null || memory.cooldown?.recall>memory.elapsed)
    return false;
  const last = memory.blockedExit, street = memory.streetPose;
  if (memory.recallAfter>memory.elapsed) {
    // One field rescue failed just before death. The subsequent shop
    // visit got ten failed exits while still waiting on that attempt.
    // Require the respawn between the interrupted cast and this visit.
    // Any new attempt moves the timer past the death and closes this path.
    const died=memory.danger?.until-120000, attempted=memory.recallAfter-900000;
    const home=memory.returnPoint;
    if (!(memory.recallAfter===memory.rescueAfter && attempted>=0 && attempted<died && died-attempted<30000 &&
        home?.at>=died && home.at-died<30000 && home.objCellId && !isEnvCellId(home.objCellId) &&
        street?.at>=home.at && memory.elapsed-street.at>=120000 && last?.attempts>=3 &&
        last.at>street.at && last.at<=memory.elapsed && memory.elapsed-last.at<=60000 &&
        distance(pose,home)>24 && distance(pose,street)<24 && distance(pose,last)<24 &&
        !memory.dungeons?.open && !memory.prospects?.open && !memory.magicSwap &&
        clear && Array.isArray(live) && !live.some(p=>p.kind==="creature" &&
          (isEnvCellId(p.objCellId) || !(distance(pose,p)>36))))) return false;
    return memory.elapsed-(memory.metrics?.lastXpMs || 0)>=90000;
  }
  // An indoor loop can alternate between doors and keep resetting
  // exploration progress. Bound the whole visit after failed exits.
  if (last?.attempts >= 1 && street && last.at > street.at &&
      memory.elapsed - last.at <= 60000 && memory.elapsed - street.at >= 90000 &&
      memory.elapsed - (memory.metrics?.lastXpMs || 0) >= 90000 &&
      distance(pose,street) < 24 && distance(pose,last) < 24) {
    if (last.attempts>=3) return true;
    // One failed exit can include two different uses. Both appraisals
    // said open, but neither physical test let the pilot back outside.
    // Require a paid stop on this visit, a known return point and a
    // graph where those two checks alone remove every usable exit.
    const home=memory.returnPoint, now=memory.elapsed;
    if (doors?.length>=2 && graph?.has(pose.objCellId) && !memory.dungeons?.open &&
        home?.objCellId && !isEnvCellId(home.objCellId) && home.at<=street.at && now-home.at<=7200000 &&
        distance(pose,home)>24) {
      const paid=Object.entries(memory.markets || {}).find(([key,v])=>key.startsWith("shop:") &&
        v.bought>street.at && v.bought<=last.at && v.kitPaid>0 && graph.has(Number(key.split(":")[2])))?.[1];
      const checks=paid && doors.filter(d=>{
        const row=memory.places?.["door:"+d.guid];
        return d.guid && !d.locked && d.mode==="blocked" && row?.outcome==="unconfirmed" &&
          row.at>=paid.bought && row.checkUntil===row.at+6500 && row.checkUntil<=last.at &&
          row.avoidUntil>now;
      });
      if (checks && new Set(checks.map(d=>d.guid)).size>=2 && wayOut(graph,pose,memory) &&
          !wayOut(doorGraph(graph,checks),pose,memory)) return true;
    }
  }
  if (memory.elapsed - memory.progress < 300000) return false;
  const exit = wayOut(graph, pose, memory);
  if (!exit) return false;
  const point = { ...exit.outside, objCellId: exit.outside.lb };
  const site = memory.places[leaveKey(point)] ?? memory.places["leave::" + tile(point)];
  return !!site && site.streak >= 3 && ["blocked", "timeout"].includes(site.outcome)
    && site.at > memory.progress && memory.elapsed - site.at <= 300000;
}

// A window may occupy its own thin cell. Require matching apertures on
// both sides and measure the use range from the outer edge of the sill.
function* streetWindows(graph,id,room,floor) {
  for (const inner of room.doors || []) {
    if (!isUprightDoor(inner)) continue;
    if (room.exits?.includes(inner.other)) {
      yield inner;
      continue;
    }
    const bay = graph.get(inner.other);
    if (bay?.neighbors?.length !== 1 || bay.neighbors[0] !== id || bay.exits?.length !== 1 ||
        !(inner.bottom >= floor + .75 && inner.bottom <= floor + 1.4 && inner.bottom + inner.height > floor + 1.8)) continue;
    const back = bay.doors?.find(d => d.other === id && isUprightDoor(d));
    const outer = bay.doors?.find(d => d.other === bay.exits[0] && isUprightDoor(d));
    if (!back || !outer || Math.hypot(back.at.x-inner.at.x,back.at.y-inner.at.y) > .05 ||
        Math.abs(outer.bottom-inner.bottom) > .1 || Math.abs(back.bottom-inner.bottom) > .1) continue;
    const { x,y } = inner.normal;
    const dx = outer.at.x - inner.at.x, dy = outer.at.y - inner.at.y;
    if (x * back.normal.x + y * back.normal.y < -.98 && x * outer.normal.x + y * outer.normal.y > .98 &&
        dx * x + dy * y > 0 && Math.hypot(dx,dy) <= 1 && Math.abs(x*dy-y*dx) <= .1) yield outer;
  }
}

// Some merchants stand directly behind an open counter. Stop on the
// pavement and try a normal use from there. Never walk over the sill.
function counter(graph, vendor, pose) {
  const room = graph?.get(vendor.objCellId);
  if (!room || vendor.skipCounter) return null;
  const floor = room.floorZMin ?? room.pos?.z;
  for (const door of streetWindows(graph,vendor.objCellId,room,floor)) {
    const { normal, at, bottom, height } = door;
    if (!(bottom - floor >= .75 && bottom - floor <= 1.4 && bottom + height > floor + 1.8)) continue;
    const h = Math.hypot(normal.x, normal.y);
    const nx = normal.x / h, ny = normal.y / h;
    const dx = at.x - worldX(vendor.objCellId, vendor.x), dy = at.y - worldY(vendor.objCellId, vendor.y);
    const behind = nx * dx + ny * dy;
    if (!(behind > 0 && Math.abs(nx * dy - ny * dx) < .3)) continue;
    // A deeper counter needs a closer stop. Leave room for the 0.6 m
    // MoveTo stopping distance within the normal 2.7 m shop range.
    const step = behind < 1 ? 1.2 : 2.04 - behind;
    if (step < .4 || (behind >= 1 && Math.abs(vendor.z - floor) > .2)) continue;
    const post = { ...worldToOutdoorCell(at.x + nx * step, at.y + ny * step, floor), counter: true, arriveM: .5 };
    // The street grid is four metres across. Its final diagonal can
    // graze a narrow window. Approach a recessed counter straight on
    // without sending someone already at the sill away again.
    if (behind < 1 || distance(pose, { ...post, objCellId: post.lb }) < 4) return [post];
    const approach = worldToOutdoorCell(at.x + nx * 4.5, at.y + ny * 4.5, floor);
    return [{ ...approach, arriveM: .75 }, post];
  }
  return null;
}

// A merchant may stand a little to one side of a service window.
// When the street search found no usable door, project a line from
// the merchant through the centre of a measured opening onto the
// pavement. Both waypoints stay outside. Never walk across the sill.
export function serviceWindow(graph,pose,vendor,ground,clear) {
  const id=vendor?.objCellId, room=graph?.get(id), floor=room?.floorZMin;
  if (!room || vendor.kind!=="shop" || !isEnvCellId(id) || !pose?.objCellId ||
      pose.cellResolved===false || isEnvCellId(pose.objCellId) || vendor.skipCounter ||
      !(Math.abs(vendor.z-floor)<=.2 && typeof ground==="function" && typeof clear==="function")) return;
  const x=worldX(id,vendor.x),y=worldY(id,vendor.y);
  let checks=0;
  for (const d of streetWindows(graph,id,room,floor)) {
    if (++checks>8) break;
    const {at,normal,height,bottom}=d;
    if (d.passage || !at || !(Number.isFinite(height) && height>0 && bottom-floor>=.75 &&
        bottom-floor<=1.4 && bottom+height>floor+1.8)) continue;
    const h=Math.hypot(normal.x,normal.y),dx=at.x-x,dy=at.y-y,r=Math.hypot(dx,dy);
    const along=(normal.x*dx+normal.y*dy)/h,offset=Math.abs(normal.x*dy-normal.y*dx)/h;
    if (!(h>.9 && h<=1.01 && offset>=.3 && offset<=.85 && along>=.8*r && r<=1.18)) continue;
    const ux=dx/r,uy=dy/r;
    const point=t=>{
      const a=x+t*ux,b=y+t*uy;
      if (!(a>=0 && a<49152 && b>=0 && b<49152)) return;
      let z;
      try { z=ground(a,b); } catch { return; }
      if (!Number.isFinite(z) || Math.abs(z-floor)>.25) return;
      return worldToOutdoorCell(a,b,z);
    };
    const post=point(1.84),approach=point(4);
    if (!post || !approach || (post.lb>>>16)!==(id>>>16) ||
        (approach.lb>>>16)!==(id>>>16) || !clear(approach,post,vendor)) continue;
    const end={...post,counter:true,arriveM:.19};
    return distance(pose,{...post,objCellId:post.lb})<2 ? [end]:[{...approach,arriveM:.55},end];
  }
}

// In a transfer hall a loft can have a hole in its floor. Require
// reciprocal horizontal apertures, centred on both cells, an empty
// upper cell and a solid landing one storey down. This is a fallback
// for a portal or its attendant when ordinary stairs do not connect.
function hallDescent(graph, start, end, excludeEdges) {
  const shafts = new Set();
  const centred = (p,q) => Math.hypot(p.x-q.x,p.y-q.y) < .1;
  for (const [id,top] of graph) {
    if (top.floorZMin != null || top.floorZMax != null) continue;
    for (const d of top.doors || []) {
      if (!(d.normal?.z < -.99 && d.height === 0 && d.at && centred(top.pos,d.at) &&
          Math.abs(top.pos.z-d.at.z) < .1)) continue;
      const below = graph.get(d.other);
      const depth = top.pos.z - below?.pos.z;
      if (!(depth >= 2 && depth <= 6.1 && centred(below.pos,d.at) &&
          Math.abs(below.floorZMax-below.pos.z) < .1 && Math.abs(below.floorZMin-below.pos.z) < .1)) continue;
      const ceiling = below.doors?.some(r => r.other === id && r.normal?.z > .99 &&
        r.height === 0 && r.at && centred(r.at,d.at) && Math.abs(r.at.z-d.at.z) < .1);
      if (ceiling) shafts.add(edgeKey(id,d.other));
    }
  }
  if (!shafts.size) return;
  // The override set is undirected. Exclude the ascent before scoring
  // so that a reversed edge can never win or mask a valid descent.
  const edgePenalty = (a,b) => shafts.has(edgeKey(a,b)) && graph.get(a).pos.z < graph.get(b).pos.z
    ? Infinity : doorCost(graph,a,b);
  return findPath(graph,start,end,{ bodySized:true,excludeEdges,edgePenalty,walkableOverrides:shafts });
}

// Combat or a newly visible target can interrupt a crossing. The room ID
// often changes on the first step. Rejoin the flight at the nearest segment
// at the observed height, in the direction of the newly planned path.
function resumeStairs(graph,pose,path,exitDoor) {
  const room=graph.get(path[0]);
  if (!room?.stairs) return;
  const x=worldX(pose.objCellId,pose.x),y=worldY(pose.objCellId,pose.y);
  let best=1.65, match;
  for (const [other,points] of room.stairs) {
    if (isDropEdge(room,graph.get(other)) || !room.neighbors.includes(other)) continue;
    const first=points[0].z,last=points.at(-1).z;
    if (!(pose.z>Math.min(first,last)+.45 && pose.z<Math.max(first,last)-.45)) continue;
    for (let i=1;i<points.length;i++) {
      const a=points[i-1],b=points[i],dx=b.x-a.x,dy=b.y-a.y;
      const t=Math.max(0,Math.min(1,((x-a.x)*dx+(y-a.y)*dy)/(dx*dx+dy*dy)));
      const dz=pose.z-a.z-t*(b.z-a.z);
      const d=Math.hypot(x-a.x-t*dx,y-a.y-t*dy,dz);
      if (Math.abs(dz)<.75 && d<best) {
        best=d;
        match=path[1]===other ? {ids:path,skip:i} : {ids:[other,...path],skip:points.length-i};
      }
    }
  }
  if (match)
    return toLegs(graph,match.ids,{doorways:true,lastCentre:false,exitDoor}).slice(match.skip);
}

export function route(graph, pose, goal, excludeEdges, heightAt, onStreetMiss) {
  const edgePenalty = (a,b) => doorCost(graph,a,b) + (goal.hub && goal.occupied?.includes(b) ? 24 : 0);
  if (goal.kind === "retrace") {
    return goal.trail.slice(0, -1).reverse().map(p =>
      ({ lb: p.objCellId, x: p.x, y: p.y, z: p.z, arriveM: 1.5 }));
  }
  const streetVendor = goal.kind === "shop" && !isEnvCellId(goal.objCellId);
  if (goal.kind==="leave" || goal.kind==="shop" && !streetVendor ||
      goal.kind==="scout" && isEnvCellId(pose.objCellId) && graph?.has(pose.objCellId))
    excludeEdges=raisedBarriers(graph,excludeEdges);
  const end = { lb: goal.objCellId, x: goal.x, y: goal.y, z: goal.z,
    arriveM: goal.destination ? .35 : goal.inquiry ? .6 : streetVendor ? 1.1 : 1.6 };
  if (!isEnvCellId(pose.objCellId)) {
    if (!isEnvCellId(goal.objCellId)) return [end];
    if (goal.kind !== "shop" && !goal.enter) return null;
    const window = goal.kind === "shop" && counter(graph, goal, pose);
    if (window) return window;
    const entry = street(graph, goal.objCellId, excludeEdges, pose, goal.avoidEntrance, heightAt, onStreetMiss);
    if (!entry) return null;
    const path = findPath(graph, entry.exitCell, goal.objCellId, { bodySized: true, excludeEdges, edgePenalty });
    if (!path) {
      onStreetMiss?.("inbound");
      return null;
    }
    // Build the doorway sequence together. Two faces of a thin vestibule
    // can be closer together than the router's usual approach distance.
    const inward = toLegs(graph, path.reverse(), { doorways: true, exitDoor: entry.exitDoor }).reverse();
    return [entry.outside, ...inward, end];
  }
  if (!graph) return null;
  if (goal.kind === "leave") {
    const exit = street(graph, pose.objCellId, excludeEdges, goal,undefined,heightAt);
    if (!exit) return exit;
    const through=resumeStairs(graph,pose,exit.path,exit.exitDoor) ??
      toLegs(graph,exit.path,{doorways:true,exitDoor:exit.exitDoor});
    return [...through,exit.outside];
  }
  let path = findPath(graph, pose.objCellId, goal.objCellId, { bodySized: true, excludeEdges, edgePenalty });
  if (!path && goal.hub && pose.objCellId >>> 16 === goal.hub &&
      goal.objCellId >>> 16 === goal.hub && pose.z > goal.z + 1.5)
    path = hallDescent(graph,pose.objCellId,goal.objCellId,excludeEdges);
  if (!path) return null;
  if (goal.minZ!=null && (!Number.isFinite(goal.z) || goal.z<goal.minZ ||
      !path.every(id=>inSection(graph,id,goal.minZ)))) return null;
  const resumed=resumeStairs(graph,pose,path);
  if (resumed) return [...resumed,end];
  if (goal.kind === "shop" || goal.dungeon || path.some((id,i) => i &&
      (graph.get(path[i-1])?.stairs?.has(id) || doorCost(graph,path[i-1],id))))
    return [...toLegs(graph, path, { doorways: true, lastCentre: false }),end];
  const legs = toLegs(graph, path).slice(1).map(l => ({ ...l, arriveM: 1.65 }));
  if (goal.kind !== "scout" || !legs.length) legs.push(end);
  return legs;
}

// A stationary portal approach can have a clear parallel aisle. Only
// bypass a real adjacent edge on a level floor and retain all door checks.
export function hallBypass(graph,pose,goal,remaining,blocked) {
  const from=pose.objCellId;
  if (!goal.hub || goal.kind!=="portal" || from>>>16!==goal.hub || goal.rerouted) return;
  const to=remaining.find(p=>p.lb!==from)?.lb;
  if (!graph?.get(from)?.neighbors.includes(to) || !graph.get(to) ||
      Math.abs(graph.get(from).pos.z-graph.get(to).pos.z)>1) return;
  const edge=edgeKey(from,to), avoid=new Set(blocked);
  avoid.add(edge);
  const legs=route(graph,pose,goal,avoid);
  if (legs?.length && legs.length<=remaining.length+16 &&
      legs.find(p=>p.lb!==from)?.lb!==to) return {edge,legs};
}

// Move across the line of travel, then resume past the point of contact.
// Samuel in the Academy can block the straight line to an already-open door.
export function sidestep(pose, leg, attempt) {
  const dx = worldX(leg.lb, leg.x) - worldX(pose.objCellId, pose.x);
  const dy = worldY(leg.lb, leg.y) - worldY(pose.objCellId, pose.y);
  const d = Math.hypot(dx, dy) || 1;
  const side = attempt % 2 ? -2.5 : 2.5;
  return { lb: pose.objCellId, x: pose.x - side * dy / d, y: pose.y + side * dx / d,
    z: pose.z, arriveM: 1.4, timeoutMs: 3500 };
}

// A failed sidestep is a temporary waypoint. Taking another perpendicular
// to it aimed back at the original obstruction, then at the first failed
// step again. Keep the sequence at the same stop even after the router
// retires the temporary step or the body drifts less than a metre.
export function indoorSidestep(pose,legs,attempt,prior,positions) {
  if (!isEnvCellId(pose.objCellId) || !legs.length) return;
  const sameStop=prior && prior.pose.objCellId===pose.objCellId &&
    distance(pose,prior.pose)<1;
  const onHop=sameStop && prior.hop===legs[0] && prior.next===legs[1];
  const replace=onHop || sameStop && prior.next===legs[0];
  const route=onHop ? legs.slice(1) : legs;
  const next=route[0], count=replace ? prior.count+1 : 1;
  const back=replace ? prior.back : positions?.slice().reverse().find(p=>
    p.objCellId===pose.objCellId && Math.abs(p.z-pose.z)<.3 &&
    distance(pose,p)>=1.5 && distance(pose,p)<=3);
  const hop=sidestep(pose,next,attempt);
  if (count===3) {
    // Try backing up after both sides fail. Prefer the last measured
    // footprint on this floor. Keep the original route and its doors.
    const dx=hop.x-pose.x,dy=hop.y-pose.y;
    hop.x=back?.x ?? pose.x-.8*dy;
    hop.y=back?.y ?? pose.y+.8*dx;
    hop.arriveM=.75;
  }
  return {pose:{...pose},next,count,back,hop,legs:[hop,...route]};
}

export function shoppingDelay(memory) {
  let failed = 0, paid = 0;
  const attempts = [];
  for (const [key, row] of Object.entries(memory.places)) {
    if (!key.startsWith("shop:") || memory.elapsed - row.at > 300000) continue;
    if (row.outcome === "success") paid = Math.max(paid, row.at);
    if (["blocked", "timeout", "unreachable"].includes(row.outcome)) attempts.push(row.at);
  }
  for (const at of attempts) if (at > paid) failed++;
  return failed >= 2;
}

// Prepare geometry only. The committed decision still ranks every candidate,
// uses the actual feet and consumes exactly one draw of the campaign RNG.
function bearings(angle) {
  return Array.from({length:12},(_,i)=>{
    const a = angle + i * Math.PI / 6;
    return [48 * Math.cos(a),48 * Math.sin(a)];
  });
}

function endpoint(pose,[dx,dy]) {
  const p = worldToOutdoorCell(worldX(pose.objCellId,pose.x)+dx,worldY(pose.objCellId,pose.y)+dy,pose.z);
  return {...p,objCellId:p.lb};
}

export function prepareScout(origin,m) {
  const state = {seed:m.seed};
  const offsets = bearings(random(state)*Math.PI*2);
  let best;
  for (const offset of offsets) {
    const p = endpoint(origin,offset), id = tile(p);
    const goal = {...p,kind:"scout",key:"scout::"+id,distance:48,priority:m.visits[id] ? -10 : 12,reward:10};
    const score = utility(goal,m,true);
    if (Number.isFinite(score) && (!best || score>best.score)) best={goal,score};
  }
  const {objCellId,x,y,z}=origin;
  return {seed:m.seed,offsets,origin:{objCellId,x,y,z},key:best?.goal.key,
    leg:best && route(null,origin,best.goal)[0]};
}

export function goals({ pose, live, atlas, memory, graph, items, stats, adaptive, room, academy, exitRefs, facts, nearbyRangeM, visited, autonomous, preview,
  seekXp = false, limitTravel = false, yields = null, kitUses, burden, magicNeeds, bottles, food, counters, outgrown = false }) {
  const result = [];
  const q = memory.quests;
  const indoor = isEnvCellId(pose.objCellId);
  // Scan range is independent of combat acquisition. A moving creature can
  // cross the edge between scans, so leave a margin and cap the inference
  // at the normal scan size even on clients that track a larger area.
  const scanned = Number.isFinite(nearbyRangeM) ? Math.min(60, nearbyRangeM) - 6 : 0;
  const shop = needsShop(items, memory, room,autonomous ? kitUses:undefined) && (!q.training || q.wasp || !indoor);
  // One unreachable merchant can lead straight to a second and third,
  // even with a full supply of kits. Keep observed in-reach stock usable.
  const delayed = shop && adaptive && limitTravel && !indoor && shoppingDelay(memory);
  // The Sanamar lifestone is about 135 m from the healer. A character
  // returning with no kit never saw the shop under the usual 120 m cap.
  const resupply = adaptive && shop && q.earlyExit && outOfKits(room,items,memory);
  const hp = stats.vitals[1], stamina = stats.vitals[3];
  const held=room?.goods && items.filter(healingKit).length;
  const inTown=adaptive && autonomous && q.earlyExit && held>0 && held<kitTarget &&
    room.main.free>=3 && room.freeItemSlots>(memory.auraAt==null ? 8:4) && burden>0 && burden<=96 &&
    count(items,273)>=120 && !memory.assignment && !memory.withdrawing && !memory.burdenHold &&
    !memory.fatigue && !(memory.danger?.until>memory.elapsed || memory.shopAfter>memory.elapsed) &&
    hp?.current>=.75*hp?.max && stamina?.current>=.5*stamina?.max;
  const low = autonomous && shop && q.earlyExit && !room?.goods && lowKit(items,kitUses);
  const canRestock = autonomous && (resupply || low) && !indoor && !memory.assignment && !memory.burdenHold &&
    !memory.withdrawing && !memory.fatigue && !(memory.danger?.until > memory.elapsed) &&
    hp?.max > 0 && hp.current >= .65 * hp.max && stamina?.max > 0 && stamina.current >= .35 * stamina.max;
  const injured = adaptive && q.earlyExit && !indoor && stats.vitals[1]?.current < stats.vitals[1]?.max * .4;
  // The ACC claim suggests a tutorial exit. The offer itself is verified
  // by a new token in inventory. Restrict handoff to the four Academy NPCs.
  const exitToken = items.find(i => i.wcid === 29335);
  const tryExit = indoor && !q.earlyExit && (academy === "exit" ||
    (academy === "auto" && exitRefs?.length && (q.exitOffer || memory.elapsed - memory.progress >= 120000)));
  const token = items.find(i => i.wcid === 12709);
  const wing = items.find(i => i.wcid === 13089);
  const add = (p, kind, priority, reward, extra = {}) => {
    const key = kind + ":" + (p.wcid || "") + ":" + tile(p);
    const g = { ...p, kind, priority, reward, key, distance: distance(pose, p), ...extra };
    if (adaptive && kind === "shop") {
      const last = memory.places[key]?.failedEntrance;
      // Market travel backs off for up to an hour. With only 30 minutes
      // of history a repeatedly blocked shop never tried its other door.
      const keep = memory.markets?.[key]?.blocked >= 3 ? 3 * 3600000 : 1800000;
      if (last && memory.elapsed - last.at < keep) g.avoidEntrance = last;
    }
    g.score = utility(g, memory, adaptive);
    if (Number.isFinite(g.score)) result.push(g);
  };
  const locations = new Set();
  const field = autonomous && q.earlyExit && !indoor && stats.level >= 10;
  // Try returning to a nearby productive area during a dry spell. A
  // position is evidence of past activity, never an interaction target.
  if (adaptive && (seekXp || delayed || memory.elapsed - memory.progress >= 120000)) {
    const danger = memory.danger;
    // Two easy kills are enough for the activity map, but not a reason
    // to spend another minute walking back to an outgrown patch. Use
    // personal outdoor receipts around the actual return point. An
    // unknown area retains its original value until we have evidence.
    const useful = p => {
      if (!field || !facts || !memory.prospects?.recent) return true;
      const x=worldX(p.objCellId,p.x), y=worldY(p.objCellId,p.y);
      let low=0;
      for (const row of memory.prospects.recent) {
        if (!row.here || row.at>memory.elapsed || memory.elapsed-row.at>3600000 ||
            Math.hypot(row.here[0]-x,row.here[1]-y)>48) continue;
        const f=facts.get(row.wcid);
        if (f?.kind!=="creature" || !(f.level>0)) continue;
        if (f.level>=.6*stats.level) return true;
        low++;
      }
      return low<2;
    };
    const nearby = productiveAreas(memory.grounds, pose, memory.elapsed).filter(useful);
    const outer = !nearby.length && limitTravel && (delayed || memory.elapsed - memory.progress >= 120000);
    const patches = outer ? productiveAreas(memory.grounds, pose, memory.elapsed, 360).filter(useful) : nearby;
    for (const p of patches) {
      if (danger?.until > memory.elapsed && distance(danger.pose, p) < 35) continue;
      add(p, "revisit", outer ? 62 : 40, 20, outer ? { extended: true } : {});
    }
  }
  const hasReturn = result.some(g => g.kind === "revisit");
  if (adaptive && memory.trail?.length > 1 && memory.elapsed - memory.progress >= 300000 &&
      distance(pose, memory.trail[0]) > 20)
    add(memory.trail[0], "retrace", 130, 20, { trail: memory.trail });
  // Keep the observed location and identity. Attach a prior only on an
  // exact WCID/name join. Memory rows lack the release's provenance tag.
  const local = new Map(atlas.filter(row => row.via).map(row => [row.wcid, row]));
  // The atlas omits some outdoor creatures. A missing level must not
  // default to a rewarding peer indefinitely. Compare repeated personal
  // receipts with the least lucrative proven peer on this character.
  let peer;
  if (field && facts) for (const [id,row] of Object.entries(memory.yields || {})) {
    const p = facts.get(+id);
    if (p?.kind === "creature" && p.level >= .8*stats.level && p.level <= 1.2*stats.level &&
        row.n >= 2 && row.sum > 0) peer = Math.min(peer ?? Infinity,row.sum / row.n);
  }
  // A single generator can include a suitable creature and alternatives
  // more than twice the character's level. Check the neighbourhood
  // before discarding high-level rows in the candidate loop.
  const hazards = autonomous && q.earlyExit && !indoor ? [...atlas,...live].filter(p => {
    const known = facts?.get(p.wcid);
    const level = known?.name === p.name ? known?.level ?? p.level : p.level;
    return p.kind === "creature" && !isEnvCellId(p.objCellId) && level > stats.level + 3 &&
      !screenedResident(memory,p,live);
  }) : [];
  for (const observation of [...live, ...atlas]) {
    const fact = facts?.get(observation.wcid) || local.get(observation.wcid);
    const match = fact && fact.name === observation.name &&
      (fact.kind === observation.kind || (fact.kind === "npc" && observation.kind === "other"));
    const p = match ? { level: fact.level, difficulty: fact.difficulty, family: fact.family,
      behavior: fact.behavior, via: fact.via, ...observation } : observation;
    const id = p.wcid + ":" + tile(p);
    if (locations.has(id)) continue;
    const sale=memory.saleVisit;
    if (autonomous && shop && !indoor && p.kind==="vendor" && !isEnvCellId(p.objCellId) && kitUses>=6 &&
        q.earlyExit && !memory.assignment && !memory.withdrawing && !memory.fatigue && !memory.burdenHold &&
        sale?.key==="shop:"+id && sale.stall?.supplierKey===sale.key && sale.stall.name===p.name &&
        sale.arrivedAt<=memory.elapsed && sale.until>memory.elapsed && sale.until-sale.arrivedAt<=600000 &&
        distance(pose,p)<=480 &&
        hp?.max>0 && hp.current>=.75*hp.max && stamina?.max>0 && stamina.current>=.35*stamina.max &&
        !(memory.danger?.until>memory.elapsed) && paidOffers(memory,sale.key,room)) {
      add(p,"shop",182,10,{restock:true,buyer:"quote"});
      locations.add(id);
      continue;
    }
    if (autonomous && !indoor && p.kind==="vendor" && !isEnvCellId(p.objCellId) &&
        memory.resupply?.stall?.supplierKey==="shop:"+id &&
        (memory.resupply.until>memory.elapsed || memory.resupply.until>=memory.elapsed-600000 &&
          memory.markets?.["shop:"+id]?.quote?.at>=memory.elapsed-600000 &&
          memory.markets["shop:"+id].quote.kitCost<=kitLimit(memory,items,"shop:"+id)) &&
        memory.resupply.key==="shop:"+id && p.name===memory.resupply.stall.name &&
        distance(pose,p)<=480 && (!memory.markets?.["shop:"+id]?.blocked ||
          retrySupplier(memory,memory.resupply.stall,count(items,273))) && shop &&
        hp?.max>0 && hp.current>=.65*hp.max && stamina?.max>0 &&
        stamina.current>=.3*stamina.max && !items.some(healingKit)) {
      add(p,"shop",184,10,{restock:true,supplier:true});
      locations.add(id);
      continue;
    }
    const counter=autonomous && !indoor && p.kind==="vendor" && counters?.get("shop:"+id);
    if (counter && counter.p.name===p.name) {
      const {p:place,priority,...details}=counter;
      add(p,"shop",priority,15,{...details,skipCounter:memory.counterAfter?.[p.wcid]>memory.elapsed});
      locations.add(id);
      continue;
    }
    const magic=autonomous && magicMarket(memory,magicNeeds,p,"shop:"+id,distance(pose,p));
    const provisions=autonomous && (bottles || food) && p.kind==="vendor" &&
      (staminaMarket(memory,bottles,p,"shop:"+id,distance(pose,p)) ||
        rationMarket(memory,food,p,"shop:"+id,distance(pose,p)));
    if ((magic || provisions) && (!indoor || p.objCellId>>>16===pose.objCellId>>>16) &&
        (!indoor || isEnvCellId(p.objCellId)) && !(memory.danger?.until>memory.elapsed) &&
        (distance(pose,p)<=5 || hp?.max>0 && hp.current>=.75*hp.max &&
          stamina?.max>0 && stamina.current>=.5*stamina.max)) {
      add(p,"shop",Math.max(magic || 0,provisions || 0),15,
        {magicShop:!!magic,provisionShop:!!provisions,restock:true});
      locations.add(id);
      continue;
    }
    if (autonomous && adaptive && p.kind==="vendor" && p.guid && live.includes(observation) &&
        (indoor ? p.objCellId===pose.objCellId : !isEnvCellId(p.objCellId)) &&
        distance(pose,p)<(indoor ? 2.7:1.65) && hp?.current>=.75*hp?.max &&
        stamina?.current>=.5*stamina?.max && reserveKit(memory,items,"shop:"+id,kitUses,room,burden)) {
      add(p,"shop",155,10,{reserveKit:true});
      locations.add(id);
      continue;
    }
    // A partial kit is enough to keep hunting. Only divert for a
    // top-up when the counter is here or already known in this town.
    if (inTown && p.kind==="vendor" && distance(pose,p)<=90 &&
        (!indoor || pose.objCellId===p.objCellId)) {
      const site=memory.markets?.["shop:"+id], quote=site?.quote;
      const known=quote?.at<=memory.elapsed && memory.elapsed-quote.at<21600000;
      if (!site?.blocked && (known ? quote.kitCost>0 && quote.kitCost<=20 :
          p.guid && live.includes(observation) && /\bhealer\b/i.test(p.name)) &&
          !(memory.noKits?.[p.wcid]?.at>=memory.elapsed-3600000)) {
        add(p,"shop",143,10,{restock:true});
        locations.add(id);
        continue;
      }
    }
    const market = shop && p.kind === "vendor" && marketRoute(p, "shop:" + id, distance(pose, p), room,
      adaptive ? memory : undefined, items,autonomous ? kitUses:undefined);
    // A newly proven indoor source deserves a return trip as well.
    // Keep it local and drop the extension after any failed entrance.
    const shopSite=market && memory.markets?.["shop:" + id];
    const verified=p.supplierKey==="shop:"+id && shopSite?.quote?.kitCost<=kitLimit(memory,items,p.supplierKey);
    const inspect=canRestock && resupply && kitUses===0 && market && p.kitLead && p.via==="placed" &&
      p.supplierKey==="shop:"+id && isEnvCellId(p.objCellId) && stats.level>=10 &&
      count(items,273)>=200 && hp.current>=.8*hp.max && stamina.current>=.6*stamina.max &&
      !shopSite?.quote && shopSite?.bought==null && !(memory.noKits?.[p.wcid]?.at>=memory.elapsed-3600000) &&
      (!shopSite?.blocked || shopSite.blocked<=2 && memory.elapsed-shopSite.failedAt>=3600000) &&
      !(memory.places["shop:"+id]?.at>=memory.elapsed-900000);
    const lead=inspect || verified && p.corroborated && count(items,273)>=200 && shopSite.quote.kitCost>0 &&
      (shopSite.blocked===0 || shopSite.blocked===1 && memory.elapsed-shopSite.failedAt>=900000 ||
        p.retry && shopSite.blocked===2 && memory.elapsed-shopSite.failedAt>=3600000 && resupply) &&
      !(memory.noKits?.[p.wcid]?.at>=shopSite.quote.at);
    const repeatIndoor=canRestock && isEnvCellId(p.objCellId) && (lead || market?.supplier &&
      shopSite?.blocked===0 && shopSite.quote?.kitCost>0 && shopSite.bought<=memory.elapsed &&
      memory.elapsed-shopSite.bought<(verified ? 21600000 : 1800000)) &&
      stamina.current>=(memory.resupply?.key==="shop:"+id && memory.resupply.until>memory.elapsed ? .35:.55)*stamina.max;
    const shopLimit = repeatIndoor ? (verified || inspect ? 460 : 360) : market?.buyer ? 240 : resupply ? 180 : 120;
    if (indoor !== isEnvCellId(p.objCellId) &&
        (indoor || !market || distance(pose, p) > shopLimit)) continue;
    locations.add(id);
    if (tryExit && [29317, 29324, 29325, 29326].includes(p.wcid) && p.name === "Jonathan") {
      if (exitToken) add(p, "give", 200, 100, { quest: "earlyExit", item: exitToken.guid, refs: exitRefs });
      else if (!q.exitOffer) add(p, "talk", 195, 80, { quest: "exitOffer", refs: exitRefs });
    }
    if (market) {
      const { priority, supplier, buyer } = market;
      if (autonomous && buyer && priority && memory.saleVisit?.key==="shop:"+id &&
          memory.saleVisit.until>memory.elapsed && !indoor && !isEnvCellId(p.objCellId) &&
          distance(pose,p)<=120 && hp?.max>0 && hp.current>=.75*hp.max && (!items.some(healingKit) || market.funding) &&
          !(memory.danger?.until>memory.elapsed) && !shopSite?.blocked) {
        add(p,"shop",182,10,{buyer});
        continue;
      }
      // Sanamar's successful outdoor supplier was 369 m away. Only a
      // recent personal purchase at this exact placement can extend
      // the normal 300 m travel allowance. Recheck stock on arrival.
      const site = shopSite, metres = distance(pose,p);
      // Seeing a shopkeeper again from the street does not make the
      // blocked entrance passable. In particular a 58 m sighting could
      // bypass an hour of backoff and derail a journey through town.
      if (field && isEnvCellId(p.objCellId) && metres>5 && site?.blocked>=3 &&
          !supplier && buyer!=="quote" && site.bought==null && site.sold==null &&
          site.failedAt<=memory.elapsed &&
          memory.elapsed-site.failedAt<900000 * 2 ** Math.min(2,site.blocked-3)) continue;
      const returning = memory.resupply?.key === "shop:" + id && memory.resupply.until > memory.elapsed;
      const retry = site?.blocked === 1 && (returning || site.failedAt >= site.bought &&
        memory.elapsed - site.failedAt >= 300000 && site.quote?.kitCost > 0);
      const recent = site && !site.blocked && memory.elapsed - site.bought < 1800000 &&
        site.quote?.kitCost > 0 && stamina?.current >= .55*stamina?.max;
      const restock = !!(repeatIndoor || canRestock && supplier && site && (!site.blocked || retry) && !isEnvCellId(p.objCellId) &&
        site.bought >= 0 && site.bought <= memory.elapsed && Number.isFinite(site.bought) &&
        memory.elapsed - site.bought < 6 * 3600000 && metres <= (recent ? 640 : 480));
      // Two failed indoor shops are not evidence against a proven
      // outdoor source on the same walk. Its own cooldown still applies.
      if ((priority || restock) && (!delayed || restock || (p.guid && metres <= 5)) &&
          !((limitTravel || injured) && !p.guid && metres > 300 && !restock) &&
          (!hasReturn || priority >= 100 || restock || metres <= 24))
        add(p, "shop", restock ? Math.max(141,priority) : priority, 10,
          { supplier:lead || supplier, buyer, restock, skipCounter: memory.counterAfter?.[p.wcid] > memory.elapsed });
    }
    if (p.wcid === 29320 && token && !q.training)
      add(p, "give", 160, 100, { item: token.guid, quest: "training" });
    if (p.wcid === 31061 && q.training && !q.central) add(p, "portal", 160, 60, { quest: "central" });
    if (p.wcid === 30995 && q.central && !q.wasp) {
      if (wing) add(p, "give", 160, 100, { item: wing.guid, quest: "wasp" });
      else if (!q.foreman) add(p, "talk", 150, 60, { quest: "foreman" });
    }
    if (p.kind === "creature") {
      // A nearby remembered spawn absent from the current scan has no
      // live target. Do not walk back to its old coordinates after combat.
      if (p.wcid === 12704 && (wing || q.wasp)) continue;
      if (p.wcid === 12698 && (q.training || token)) continue;
      const quest = p.wcid === 12698 || (p.wcid === 12704 && q.foreman && !wing && !q.wasp);
      if (!quest && hazards.length && (!p.guid || distance(pose,p) > 12) &&
          hazards.some(h => distance(h,p) <= 96)) continue;
      // A familiar kill still gives XP, but at a fraction of the
      // character's level it no longer warrants a dedicated trip.
      // Nearby defensive acquisitions remain available to the kernel.
      if (field && outgrown && !quest && (distance(pose,p)>2.5 || match && awareness(p)===0) &&
          (p.guid && p.level>0 && p.level<.6*stats.level ||
           !p.level && facts && poorAward(memory.yields,p.wcid,stats.level,id=>facts.get(id)?.level))) continue;
      if (field && !quest && (!p.guid || distance(pose,p) > 12)) {
        const row = memory.yields?.[p.wcid];
        if (p.level > 0 ? p.level < .6 * stats.level :
            peer != null && row?.n >= 3 && row.sum / row.n < peer * .25) continue;
        // Preserve escapes, local defence and supply searches. Avoid
        // starting a long pursuit while still recovering from the last.
        // A near-level win can consume the margin needed for a second
        // fight. Don't pursue a stronger creature while short of health
        // and out of supplies. This leaves defensive contacts available.
        if (hp?.max > 0 && hp.current < (p.level > stats.level ? .90 : .55)*hp.max &&
            !items.some(healingKit)) continue;
        // A heal restored the bar at the start of a 52 m chase but
        // spent another ten stamina. Use the same reserve as a field
        // challenge for an unfamiliar step up or incomplete recovery.
        if (p.level>stats.level && stamina?.max>0 && stamina.current<.35*stamina.max &&
            (!(row?.n>0 && row.sum>0) || !(hp?.current>=.9*hp?.max))) continue;
        if (memory.fatigueAfter > memory.elapsed && stamina?.max > 0 &&
            stamina.current >= 0 && stamina.current <= stamina.max * .12) continue;
      }
      if (adaptive && q.earlyExit && !indoor && !p.guid) {
        const radius = !quest && p.at != null ? Math.max(28, scanned) : 28;
        if (distance(pose, p) < radius) continue;
        // Backing away beyond scan range cannot make an old sighting
        // new again. The same creature type may return to the same
        // tile, so accept a later observation or a live sighting at once.
        const checked = memory.places["hunt:" + id];
        if (!quest && p.at != null && checked && p.at <= checked.at &&
            memory.elapsed - checked.at < 240000 && ["success", "dry"].includes(checked.outcome)) continue;
      }
      // A remembered cow behind a Holtburg shop drew the character
      // through the same doorway repeatedly. Once the player is close
      // enough to see it, require a fresh sighting after a failed walk.
      if (limitTravel && !p.guid && p.at != null && memory.elapsed - p.at > 30000 &&
          distance(pose, p) <= 48 && memory.places["hunt:" + id]?.streak) continue;
      // The authorized melee test is limited to a live resident on this
      // floor. Its path still goes through the dungeon crowd checks.
      const run=indoor && memory.dungeons?.open;
      const sample=autonomous && run?.phase==="inside" && run.trial && p.guid && match &&
        p.objCellId>>>16===run.lb && pose.objCellId>>>16===run.lb && Math.abs(pose.z-p.z)<=3 &&
        p.level===run.trial.tier && run.trial.residents.includes(p.wcid) &&
        p.behavior==="Melee" && distance(pose,p)<=32;
      if (p.level && p.level > Math.max(5, stats.level + 3) &&
          !sample && !(autonomous && p.guid && match && trialContact(memory,p))) continue;
      const expected = p.level || stats.level;
      const need = stats.vitals[1]?.current / stats.vitals[1]?.max;
      const hard = ["Hard", "Elite", "Legendary"].includes(p.difficulty);
      const ranged = ["Caster", "Magic", "Missile", "Mixed"].includes(p.behavior);
      const hazard = adaptive && memory.danger;
      const recentLoss = hazard && memory.elapsed < hazard.until && distance(hazard.pose, p) < 35;
      const risk = Math.max(0, expected - stats.level) * 5 + (need < .4 ? 40 : 0)
        + (recentLoss ? 35 : 0)
        + (hard ? 20 : 0) + (ranged && need < .7 ? 10 : 0);
      const bonus = q.earlyExit && !quest ? yieldBonus(yields, p.wcid) : 0;
      add(p, "hunt", sample ? 120 : (quest ? 100 : p.guid ? 40 : 25) - risk + bonus, 14 + expected,
        bonus ? { yieldBonus: bonus } : {});
    }
    if (p.kind === "portal" && p.wcid !== 31061 && /^(Exit to |Outer Courtyard)/i.test(p.name))
      add(p, "portal", q.wasp ? 60 : 10, 22);
  }
  // Wait until eligibility checks have ruled out excessive levels,
  // failed sites and stale targets. Never give up a shop for a
  // creature the character cannot approach.
  if (seekXp && (hasReturn || result.some(g => g.kind === "hunt" && g.guid && g.distance <= 72)))
    for (let i = result.length - 1; i >= 0; i--)
      if (result[i].kind === "shop" && !result[i].restock && result[i].distance > 72) result.splice(i, 1);
  if (indoor && graph) {
    const exit = q.earlyExit && wayOut(graph, pose, memory);
    if (exit) {
      const point = { ...exit.outside, objCellId: exit.outside.lb };
      add(point, "leave", 32, 10, { key: leaveKey(point) });
    }
    for (const [id, node] of graph) {
      if ((visited || memory.visits)[id] || id === pose.objCellId) continue;
      const p = { objCellId: id, x: node.pos.x - worldX(id, 0), y: node.pos.y - worldY(id, 0), z: node.pos.z };
      if (distance(p, pose) >= 6) add(p, "scout", 4, 8);
    }
  } else if (!indoor) {
    // A random outdoor endpoint can fall behind an open shop door.
    // Leave real shopping and recovery walks to their own planners.
    const indoorVendors=autonomous && q.earlyExit && !memory.withdrawing && !memory.fatigue ?
      [...live,...atlas].filter(p=>p.kind==="vendor" && (p.guid || p.via==="placed") &&
        isEnvCellId(p.objCellId) && distance(pose,p)<52) : [];
    const seed = memory.seed, angle = random(memory) * Math.PI * 2;
    for (const offset of preview && preview.seed === seed ? preview.offsets : bearings(angle)) {
      const dest = endpoint(pose,offset);
      if (indoorVendors.some(shop=>distance(dest,shop)<4)) continue;
      add(dest, "scout", memory.visits[tile(dest)] ? -10 : 12, 10);
    }
  }
  return result.sort((a, b) => b.score - a.score);
}
