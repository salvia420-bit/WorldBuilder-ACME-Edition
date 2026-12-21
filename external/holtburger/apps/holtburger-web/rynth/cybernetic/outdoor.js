// Use the Live API's in-page preview against resident collision meshes.
// A clear preview is only a candidate. The drive still measures displacement.
import { spatialPreview } from "../../live-api/spatial.js";
import { isEnvCellId, worldX, worldY, worldToOutdoorCell } from "../nav_frame.js";
import { firstBlockingDisk, PORTAL_CLEARANCE_M, PORTAL_REACH_M, SIDE_STEP_MARGIN_M } from "../portal_hazards.js";
import { crossesSea } from "../../app/terrain_water.js";
import { distance } from "./trail.js";

const position = p => ({ landblockId: p.lb ?? p.objCellId, coords: { x: p.x, y: p.y, z: p.z } });

const metres=(p,cell=p.lb ?? p.objCellId)=>({wx:worldX(cell,p.x),wy:worldY(cell,p.y),z:p.z});

// Only from a currently visible outdoor portal. Leave room to turn
// inside the arrival radius at an intermediate A* corner.
export const portalDisk=p=>({...metres(p),r:PORTAL_REACH_M+PORTAL_CLEARANCE_M+SIDE_STEP_MARGIN_M});

export function crossesOpening(from,to,disks) {
  const a=from.lb ?? from.objCellId, b=to.lb ?? to.objCellId;
  return !!(disks?.length && a && b && !isEnvCellId(a) && !isEnvCellId(b) &&
    firstBlockingDisk(metres(from,a),metres(to,b),disks));
}

export function seaLeg(session, pose, leg) {
  return !!leg && !isEnvCellId(pose.objCellId) && !isEnvCellId(leg.lb) &&
    crossesSea(session,worldX(pose.objCellId,pose.x),worldY(pose.objCellId,pose.y),
      worldX(leg.lb,leg.x),worldY(leg.lb,leg.y));
}

// The ordinary outdoor preview sees fixed scenery. For a short escape
// also test the solid doors and moving bodies visible in the live scene.
// This only offers a first turn, never a destination or a claim of success.
const escapeLayers=["sweepSphereAgainstStatics","sweepSphereAgainstBuildingMesh",
  "sweepSphereAgainstEntities","sweepSphereAgainstObjects"];
export function escapeTurn(s,pose,leg,live,misses=[]) {
  return flightProbe(s,pose,leg,live,misses,false);
}

// A previously clear turn can close while the player is trying to walk.
// Recheck the actual facing and headroom on the same turn immediately
// before a minimum-height jump. This cannot select a new route.
export function clearHop(s,pose,leg,live,quiet=false) {
  if (!leg?.lb || !Number.isFinite(pose?.heading) ||
      (quiet ? leg.escapeStep || leg.portal || leg.door ||
        live.some(p=>p.kind==="creature" && !(distance(pose,p)>24)) : !leg.escapeStep) ||
      live.some(p=>["portal","door","shop"].includes(p.kind) && distance(pose,p)<12)) return false;
  return flightProbe(s,pose,leg,live,[],true,quiet)===true;
}

function flightProbe(s,pose,leg,live,misses,hop,quiet=false) {
  if (!pose?.objCellId || !leg?.lb || isEnvCellId(pose.objCellId) || isEnvCellId(leg.lb) ||
      !s?.terrainHeightAt || escapeLayers.some(k=>typeof s[k]!=="function")) return;
  const x=worldX(pose.objCellId,pose.x), y=worldY(pose.objCellId,pose.y);
  const dx=worldX(leg.lb,leg.x)-x,dy=worldY(leg.lb,leg.y)-y;
  const reach=4.5,heading=Math.atan2(dy,dx);
  if (!(Math.hypot(dx,dy)>=(hop?reach-.5:reach))) return;
  const close=live.filter(p=>p.kind==="creature" && p.distance<=12 && !isEnvCellId(p.objCellId))
    .slice(0,12).map(p=>[worldX(p.objCellId,p.x)-x,worldY(p.objCellId,p.y)-y]);
  if (quiet ? !hop || close.length || Math.hypot(dx,dy)>12 : !close.length) return;
  const collision=localCollision(s), wall=collision.wall;
  const from={x,y,z:pose.z};
  function test(a) {
    const ux=Math.cos(a),uy=Math.sin(a),u=x+reach*ux,v=y+reach*uy;
    if (Math.min(u,v)<0 || Math.max(u,v)>=255*192 || crossesSea(s,x,y,u,v)) return;
    const z=s.terrainHeightAt(u,v);
    if (!Number.isFinite(z) || Math.abs(z-pose.z)>(hop ? .5 : reach*.6)) return;
    for (const t of [1/3,2/3]) {
      const floor=s.terrainHeightAt(x+t*reach*ux,y+t*reach*uy);
      if (!Number.isFinite(floor) || Math.abs(floor-pose.z-t*(z-pose.z))>.25) return;
    }
    const end={x:u,y:v,z},p=worldToOutdoorCell(u,v,z);
    for (let i=0;i<4;i++) if (wall(i,from,end,.8,p.lb) || wall(i,from,end,1.35,p.lb) ||
        hop && wall(i,from,end,1.85,p.lb))
      return {reason:["static","building","entity","body"][i]};
    let gap=12;
    for (const [rx,ry] of close) {
      const t=Math.min(reach,rx*ux+ry*uy);
      if (t>0 && Math.hypot(rx-t*ux,ry-t*uy)<1.25) return {reason:"crowd"};
      gap=Math.min(gap,Math.hypot(rx-reach*ux,ry-reach*uy));
    }
    return {score:gap+2*Math.cos(a-heading),step:{...p,arriveM:1,escapeStep:true}};
  }
  try {
    const floor=s.terrainHeightAt(x,y);
    if (!Number.isFinite(floor) || Math.abs(floor-pose.z)>.35) return;
    if (hop) {
      // LocalPlayerPose yaw is counterclockwise from north.
      const facing=pose.heading+Math.PI/2;
      const aligned=Math.cos(facing-heading);
      return aligned>.98 && !!test(facing)?.step &&
        (!quiet || aligned>.9999 || !!test(heading)?.step);
    }
    const reason=misses.length?"stalled":test(heading)?.reason;
    if (!reason) return;
    let best;
    for (const n of [1,-1,2,-2,3,-3,4,-4,5,-5,6]) {
      const angle=heading+n*Math.PI/6;
      if (misses.some(a=>Math.cos(angle-a)>.75)) continue;
      const path=test(angle);
      if (path?.step && (!best || path.score>best.score)) best=path;
    }
    return {reason,queries:collision.queries,step:best?.step};
  } catch {
    // Older clients and unloaded terrain leave the ordinary route alone.
    return;
  }
}

function localCollision(s) {
  let queries=0;
  function wall(i,a,b,height,lb,back=false) {
    const args=[a.x,a.y,a.z+height,b.x,b.y,b.z+height,.48];
    queries++;
    const hit=i<2?s[escapeLayers[i]](...args,lb):i===2?s.sweepSphereAgainstEntities(...args,18):
      s.sweepSphereAgainstObjects(...args,0,true);
    if (!hit) return false;
    try {
      // A body already touching the character may allow departure.
      // Check the reverse line too so contact cannot hide another body.
      if (back) return !(hit.t>=.995 && hit.t<=1);
      if (hit.t===0 && hit.normalX*(b.x-a.x)+hit.normalY*(b.y-a.y)>.05)
        return wall(i,b,a,height,lb,true);
      return true;
    } finally {hit.free?.();}
  }
  return {wall,get queries(){return queries;}};
}

// A fight can pin a merchant walk well short of the shop while the
// preview keeps adding detours from the very same spot. Rebuild once
// after contact, within the original trip deadline. A real doorway
// failure or a walk that never made progress keeps its normal backoff.
export function resumeApproach(goal,pose,now) {
  const lock=goal?.streetLock;
  if (!lock || !pose?.objCellId || isEnvCellId(pose.objCellId) || goal.kind!=="shop" ||
      !goal.restock || goal.resumed || goal.triedEntrance || goal.doorFrame || goal.counter ||
      !(goal.attempts>=3 && lock.at>=goal.start && lock.at<=now && now-lock.at<=20000 &&
        distance(pose,lock.pose)<2)) return false;
  const remaining=distance(pose,goal);
  // A third attack pinned a kit buyer 47 m from a verified shop 98 s
  // into a 393 m walk. Budget 4 m/s and six seconds at the counter.
  // The original 120 s timeout and single retry still apply.
  const elapsed=now-goal.start;
  if (elapsed>=90000 && !(goal.supplier && elapsed<105000 && remaining<=72 &&
      elapsed+250*remaining+6000<=120000)) return false;
  return remaining>24 && remaining<=120 && goal.distance-remaining>=60 &&
    (!goal.entrance || distance(pose,goal.entrance)>12);
}

// The ordinary router has a 30 second deadline per leg. Replan long
// outdoor approaches at a nearby point, where more terrain and town
// geometry are resident. Preserve portal, stitch and custom deadlines.
export function approachStep(pose, leg, terrain,goal) {
  // An outdoor guard can be visible to the planner 260 m away. Recheck
  // long deliveries on the way, keeping the final interaction unchanged.
  if (goal && !(goal.kind==="shop" || goal.kind==="revisit" ||
      goal.kind==="talk" && goal.contract || goal.kind==="hunt" && goal.assigned && !goal.guid ||
      goal.kind==="give" && goal.trade?.trophy)) return;
  if (!leg || leg.portal || leg.stitch || leg.timeoutMs != null ||
      isEnvCellId(pose.objCellId) || isEnvCellId(leg.lb)) return;
  const x = worldX(pose.objCellId, pose.x), y = worldY(pose.objCellId, pose.y);
  const dx = worldX(leg.lb, leg.x) - x, dy = worldY(leg.lb, leg.y) - y;
  const d = Math.hypot(dx, dy);
  if (!(d > 96)) return;
  const wx = x + 72 * dx / d, wy = y + 72 * dy / d;
  const z = terrain?.(wx, wy);
  return { ...worldToOutdoorCell(wx, wy, Number.isFinite(z) ? z : pose.z), arriveM: 1.6 };
}

// A synthetic step can land on the lip of an unrelated doorway.
// Inside 12 m the street router cannot retry that same waypoint.
// Rebuild from the actual position toward the original destination
// once, keeping the shop's attempt count and deadline.
export function staleShopStep(goal,pose) {
  const step=goal?.approachStep;
  if (goal?.kind!=="shop" || !step?.lb || !pose?.objCellId || !goal.objCellId ||
      goal.replannedStep || goal.triedEntrance || goal.doorFrame || goal.counter ||
      isEnvCellId(step.lb) || isEnvCellId(pose.objCellId) || step.portal || step.stitch) return false;
  return distance(pose,{...step,objCellId:step.lb,z:pose.z})<12 &&
    distance(pose,goal.entrance || goal)>96;
}

function sweep(session, preview, from, to) {
  return preview(session, position(from), {
    kind: "sphere-sweep", to: position(to), heightOffset: 1, radius: .4,
  });
}

// A detour in Yaraq reached the next clear stretch of street, then
// retraced ten metres to the stuck corner. Use the actual landing to
// retire one intermediate turn. Keep the final step and all thresholds.
export function rejoinStreet(session,pose,goal,legs,route,preview=spatialPreview) {
  const [turn,next]=legs;
  if (goal.kind!=="shop" || !goal.approachStep || legs.at(-1)!==goal.approachStep ||
      !session?.getRenderSet || !pose.objCellId || isEnvCellId(pose.objCellId) ||
      [turn,next].some(l=>!l?.lb || isEnvCellId(l.lb) || l.portal || l.passage || l.doorway ||
        l.stitch || l.timeoutMs!=null || l.counter || Math.abs(l.z-pose.z)>1)) return false;
  const x=worldX(turn.lb,turn.x),y=worldY(turn.lb,turn.y);
  const dx=worldX(next.lb,next.x)-x,dy=worldY(next.lb,next.y)-y,len=Math.hypot(dx,dy);
  const u=worldX(pose.objCellId,pose.x)-x,v=worldY(pose.objCellId,pose.y)-y;
  const along=(u*dx+v*dy)/len;
  if (!(along>=3 && along<len && Math.abs(u*dy-v*dx)<=2*len)) return false;
  try {
    return !seaLeg(session,pose,next) && route(pose,next,false)?.length===0 &&
      sweep(session,preview,pose,next)?.blocked===false;
  } catch { return false; } // streaming out of range leaves the original walk intact
}

// A placed object can be solid even when the town mesh is clear. On a
// measured stall, try a short arc around a unique live statue using
// the observed stopping distance. Keep the actual entrance and all
// threshold legs. Only the last few metres of street routing can change.
export function fixtureBypass(session,pose,legs,atlas,live,preview=spatialPreview) {
  if (!session?.getRenderSet || !atlas?.length || isEnvCellId(pose.objCellId)) return;
  const i = legs.findIndex(l => isEnvCellId(l.lb));
  if (i < 1 || i > 4 || !legs[i].doorway ||
      legs.slice(0,i).some(l => l.stitch || l.portal || l.passage || l.doorway || l.timeoutMs)) return;
  const end = legs[i-1], x = worldX(pose.objCellId,pose.x), y = worldY(pose.objCellId,pose.y);
  const tx = worldX(end.lb,end.x), ty = worldY(end.lb,end.y);
  if (Math.hypot(tx-x,ty-y) > 10 || Math.abs(end.z-pose.z) > .6) return;
  const found = live.filter(p => p.kind === "other" && p.guid && !isEnvCellId(p.objCellId) &&
    distance(p,pose) < 3.5 && Math.abs(p.z-pose.z) < .6 && atlas.some(a =>
      a.kind === "npc" && a.family === "statue" && a.via === "placed" &&
      a.name === p.name && a.wcid === p.wcid && distance(p,a) < .4));
  if (found.length !== 1) return;
  const [obj] = found, cx = worldX(obj.objCellId,obj.x), cy = worldY(obj.objCellId,obj.y);
  const radius = Math.hypot(x-cx,y-cy), range = Math.hypot(tx-cx,ty-cy);
  if (!(radius >= 1 && range >= radius-.2 && (end.arriveM ?? 0) >= .8)) return;
  const dx = worldX(legs[0].lb,legs[0].x)-x, dy = worldY(legs[0].lb,legs[0].y)-y;
  const t = Math.min(1,((cx-x)*dx+(cy-y)*dy)/(dx*dx+dy*dy || 1));
  if (t <= 0 || Math.hypot(x+dx*t-cx,y+dy*t-cy) > radius-.2) return;
  const angle = Math.atan2(y-cy,x-cx), turn = Math.atan2(ty-cy,tx-cx)-angle;
  const delta = Math.atan2(Math.sin(turn),Math.cos(turn));
  if (Math.abs(delta) < .45) return;
  const n = Math.ceil(Math.abs(delta)/.5), arc = [];
  let last = pose;
  for (let k=1;k<=n;k++) {
    const a = angle + delta*k/n;
    const r = radius + (k === n ? .55 : .85);
    const wx = cx + r*Math.cos(a), wy = cy + r*Math.sin(a);
    const z = session.terrainHeightAt?.(wx,wy);
    if (!Number.isFinite(z) || Math.abs(z-pose.z) > .6) return;
    const step = { ...worldToOutdoorCell(wx,wy,z), arriveM:.45, timeoutMs:4000 };
    if (seaLeg(session,{...last,objCellId:last.lb??last.objCellId},step) ||
        sweep(session,preview,last,step).blocked) return;
    arc.push(step);
    last = step;
  }
  if (sweep(session,preview,last,end).blocked || seaLeg(session,{...last,objCellId:last.lb},end)) return;
  return { wcid:obj.wcid, radius, arc, skip:i-1 };
}

// A single sidestep can only solve a one-corner problem. Search a small
// grid for a path with a clear final segment to a known shop entrance.
// Bound the number of probes even in a completely enclosed courtyard.
export function approach(session, pose, target, { preview = spatialPreview, stalled = false, failedStep, portals } = {}) {
  if (!session?.getRenderSet || isEnvCellId(pose.objCellId) || isEnvCellId(target.lb)) return null;
  const x = worldX(pose.objCellId, pose.x), y = worldY(pose.objCellId, pose.y);
  const tx = worldX(target.lb, target.x), ty = worldY(target.lb, target.y);
  const range = Math.hypot(tx - x, ty - y);
  if (range > 120 || range < 4) return null;
  const misses = stalled ? [[x + 3 * (tx - x) / range, y + 3 * (ty - y) / range]] : [];
  let collision;
  if (failedStep) {
    if (!stalled || !failedStep.lb || isEnvCellId(failedStep.lb) ||
        escapeLayers.some(k=>typeof session[k]!=="function")) return null;
    const dx=worldX(failedStep.lb,failedStep.x)-x, dy=worldY(failedStep.lb,failedStep.y)-y;
    const d=Math.hypot(dx,dy);
    if (!(d>=4 && d<=12)) return null;
    misses.push([x+3*dx/d,y+3*dy/d]);
    collision=localCollision(session);
  }
  const clear = (from, to) => {
    if (portals?.length && crossesOpening(from,to,portals)) return false;
    const ax = worldX(from.lb ?? from.objCellId, from.x), ay = worldY(from.lb ?? from.objCellId, from.y);
    if (crossesSea(session,ax,ay,worldX(to.lb,to.x),worldY(to.lb,to.y))) return false;
    // A miss outside resident geometry isn't proof. Once a walk has
    // actually stalled, avoid the next three metres of that failed line.
    for (const [mx,my] of misses) {
      const dx = worldX(to.lb, to.x) - ax, dy = worldY(to.lb, to.y) - ay;
      const rx = mx - ax, ry = my - ay;
      const t = Math.max(0, Math.min(1, (rx * dx + ry * dy) / (dx * dx + dy * dy || 1)));
      if (Math.hypot(rx - t * dx, ry - t * dy) < 2.9) return false;
    }
    // Extra sweeps are limited to the eight neighbours of the actual
    // feet on the second stall. A distant actor can move before arrival.
    if (collision && from===pose) {
      const start={x,y,z:pose.z}, end={x:worldX(to.lb,to.x),y:worldY(to.lb,to.y),z:to.z};
      try {
        for (let i=0;i<4;i++) if (collision.wall(i,start,end,.8,to.lb) ||
            collision.wall(i,start,end,1.35,to.lb)) return false;
      } catch { return false; }
    }
    return !sweep(session, preview, from, to).blocked;
  };
  const queue = [{ i: 0, j: 0, point: pose, path: [], cost: 0, score: 0 }];
  const visited = new Set(["0,0"]);
  const step = 6;
  for (let n = 0; queue.length && n < 24; n++) {
    queue.sort((a, b) => a.score - b.score);
    const node = queue.shift();
    if (clear(node.point, target)) return node.path;
    if (node.path.length >= 8) continue;
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
      const i = node.i + di, j = node.j + dj;
      const key = i + "," + j;
      if (visited.has(key)) continue;
      const wx = x + step * i, wy = y + step * j;
      const terrain = session.terrainHeightAt?.(wx, wy);
      const z = Number.isFinite(terrain) ? terrain : node.point.z;
      const length = step * Math.hypot(di, dj);
      if (Math.abs(z - node.point.z) > length * .6) continue;
      const point = { ...worldToOutdoorCell(wx, wy, z), arriveM: 1 };
      if (!clear(node.point, point)) continue;
      visited.add(key);
      const cost = node.cost + length;
      queue.push({ i, j, point, path: [...node.path, point], cost, score: cost + 1.4 * Math.hypot(tx - wx, ty - wy) });
    }
  }
  return null;
}

export function detour(session, pose, target, attempt, preview = spatialPreview) {
  if (!session?.getRenderSet) return null;
  const x = worldX(pose.objCellId, pose.x), y = worldY(pose.objCellId, pose.y);
  const dx = worldX(target.lb, target.x) - x, dy = worldY(target.lb, target.y) - y;
  const heading = Math.atan2(dy, dx);
  const side = attempt % 2 ? -1 : 1;
  const reach = 7 + attempt * 4;
  let best = null;
  for (const angle of [45, -45, 75, -75, 100, -100, 135, -135]) {
    const a = heading + angle * side * Math.PI / 180;
    const wx = x + reach * Math.cos(a), wy = y + reach * Math.sin(a);
    if (crossesSea(session,x,y,wx,wy) || crossesSea(session,wx,wy,x+dx,y+dy)) continue;
    const terrain = session.terrainHeightAt?.(wx, wy);
    const z = Number.isFinite(terrain) ? terrain : pose.z;
    if (Math.abs(z - pose.z) > reach * .6) continue;
    const hop = worldToOutdoorCell(wx, wy, z);
    if (sweep(session, preview, pose, hop).blocked) continue;
    const onward = sweep(session, preview, hop, target);
    // Prefer a clear second leg, then the shortest remaining ground distance.
    const cost = (onward.blocked ? reach * 3 : 0) + Math.hypot(x + dx - wx, y + dy - wy);
    if (!best || cost < best.cost) best = { cost, hop };
  }
  return best && { ...best.hop, arriveM: 1.5, timeoutMs: 8000 };
}
