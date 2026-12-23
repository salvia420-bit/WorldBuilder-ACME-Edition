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
export function escapeTurn(s,pose,leg,live,misses=[],ranged=false,preferHop=false) {
  return flightProbe(s,pose,leg,live,misses,false,false,ranged,undefined,preferHop);
}

// Closest horizontal approach to a runner moving along a segment during
// [start,end]. Work in metres along and across the original escape line.
function approachGap(p,start,end,x,y,vx,vy) {
  const a=p.x+start*p.vx-x, b=p.y+start*p.vy-y;
  const dx=p.vx-vx, dy=p.vy-vy, speed2=dx*dx+dy*dy;
  const dt=speed2>0 ? Math.min(end-start,Math.max(0,-(a*dx+b*dy)/speed2)) : 0;
  const t=start+dt;
  const z=p.z+p.vz*t-(p.gravity?4.9*t*t:0);
  return {gap:z<-.5 || z>2.6?Infinity:Math.hypot(a+dx*dt,b+dy*dt),t};
}

// A brief outward step and a return to the same line, only during an
// existing outdoor escape. Estimate both paths against all visible shots.
// Never treat an estimated gap or a launch as a registered miss or hit.
export function dodgeTurn(s,pose,leg,live,stride,shots,lastSide) {
  if (!shots?.length || !stride || !pose?.objCellId || pose.cellResolved===false ||
      !leg?.lb || leg.escapeStep || leg.dodgeStep || leg.portal || leg.door || leg.localStep ||
      isEnvCellId(pose.objCellId) || isEnvCellId(leg.lb)) return;
  const x=worldX(pose.objCellId,pose.x), y=worldY(pose.objCellId,pose.y);
  const dx=worldX(leg.lb,leg.x)-x,dy=worldY(leg.lb,leg.y)-y,d=Math.hypot(dx,dy);
  const ux=dx/d,uy=dy/d,speed=Math.hypot(stride.vx,stride.vy);
  if (!(d>=14 && speed>=2 && speed<=20 && stride.vx*ux+stride.vy*uy>=.97*speed)) return;
  const paths=[];
  const limit=Math.min(1.8,10/speed);
  let first;
  for (const shot of shots) {
    const {vx,vy,vz,age,gravity}=shot;
    const a=shot.x+age*vx-x,b=shot.y+age*vy-y;
    const p={x:a*ux+b*uy,y:b*ux-a*uy,vx:vx*ux+vy*uy,vy:vy*ux-vx*uy,
      z:shot.z+age*vz-(gravity?4.9*age*age:0)-pose.z,vz:vz-(gravity?9.8*age:0),gravity};
    const straight=approachGap(p,0,limit,0,0,speed,0);
    paths.push({p,straight});
    if (straight.gap<1.35 && straight.t>.15 && straight.t<limit &&
        (!first || straight.t<first.t)) first=straight;
  }
  if (!first) return;
  const etaMs=Math.round(1000*first.t);
  const hold=reason=>({reason,etaMs});
  if (live.some(p=>p.kind==="creature" && p.distance<4)) return hold("contact");
  if (!s?.terrainHeightAt || escapeLayers.some(k=>typeof s[k]!=="function")) return hold("scene");
  const span=5,width=2.25,seconds=Math.hypot(span,width)/speed;
  function benefit(side) {
    // Allow for the command reaching the mover and for early handoff
    // within the turn radius. Refuse to trade one collision for another.
    const delay=.12,mid=seconds+delay,back=mid+seconds;
    const wing=side*width*.8, run=span/seconds, lateral=wing/seconds;
    let clearance=Infinity;
    for (const {p,straight} of paths) {
      const gap=Math.min(approachGap(p,0,delay,0,0,speed,0).gap,
        approachGap(p,delay,mid,speed*delay,0,run,lateral).gap,
        approachGap(p,mid,back,speed*delay+span,wing,run,-lateral).gap);
      if (!(gap>=1.35 && (straight.gap>=1.35 || gap>=straight.gap+.45))) return 0;
      clearance=Math.min(gap,clearance);
    }
    return clearance;
  }
  const candidates=[lastSide===1?-1:1,lastSide===1?1:-1].map(side=>({side,gap:benefit(side)}))
    .filter(p=>p.gap>0).sort((a,b)=>b.gap-a.gap);
  if (!candidates.length) return hold("clearance");
  const {wall}=localCollision(s);
  const portals=live.filter(p=>p.kind==="portal").map(portalDisk);
  const bodies=live.filter(p=>p.kind==="creature" && !isEnvCellId(p.objCellId) && p.distance<24)
    .map(p=>metres(p));
  function point(f,l) {
    const u=x+f*ux-l*uy,v=y+f*uy+l*ux;
    if (!(Math.min(u,v)>=0 && Math.max(u,v)<255*192)) return;
    const z=s.terrainHeightAt(u,v);
    if (Number.isFinite(z)) return {x:u,y:v,z,leg:worldToOutdoorCell(u,v,z)};
  }
  function clear(a,b) {
    if (!a || !b || Math.abs(b.z-a.z)>1.25 || crossesSea(s,a.x,a.y,b.x,b.y) ||
        crossesOpening(a.leg,b.leg,portals)) return false;
    const dx=b.x-a.x,dy=b.y-a.y;
    for (const p of bodies) {
      const rx=p.wx-a.x,ry=p.wy-a.y,t=Math.min(1,(rx*dx+ry*dy)/(dx*dx+dy*dy));
      if (t>0 && Math.hypot(rx-t*dx,ry-t*dy)<14) return false;
    }
    for (const t of [.25,.5,.75]) {
      const z=s.terrainHeightAt(a.x+t*dx,a.y+t*dy);
      if (!Number.isFinite(z) || Math.abs(z-a.z-t*(b.z-a.z))>.25) return false;
    }
    for (let i=0;i<4;i++)
      if (wall(i,a,b,.8,b.leg.lb) || wall(i,a,b,1.35,b.leg.lb)) return false;
    return true;
  }
  try {
    const start=point(0,0),end=point(2*span,0);
    if (!start || Math.abs(start.z-pose.z)>.35) return hold("ground");
    for (const {side} of candidates) {
      const mid=point(span,side*width);
      if (clear(start,mid) && clear(mid,end))
        return {side,etaMs,via:[mid,end].map(p=>({...p.leg,arriveM:1.15,dodgeStep:true}))};
    }
    return hold("obstacle");
  } catch { return hold("scene"); }
}

// A recheck can be useful while the mover is still turning toward an
// escape leg. Use the live yaw, including when the step crosses a seam.
export function hopFacing(pose,leg) {
  if (!pose?.objCellId || !leg?.lb || !Number.isFinite(pose.heading) ||
      isEnvCellId(pose.objCellId) || isEnvCellId(leg.lb)) return;
  const dx=worldX(leg.lb,leg.x)-worldX(pose.objCellId,pose.x);
  const dy=worldY(leg.lb,leg.y)-worldY(pose.objCellId,pose.y);
  if (Math.hypot(dx,dy)>=4) return Math.cos(pose.heading+Math.PI/2-Math.atan2(dy,dx))>.98;
}

// A previously clear turn can close while the player is trying to walk.
// Recheck the actual facing and headroom on the same turn immediately
// before a minimum-height jump. This cannot select a new route.
export function clearHop(s,pose,leg,live,quiet=false,ranged=false,proof) {
  if (!leg?.lb || !Number.isFinite(pose?.heading) ||
      (quiet ? leg.escapeStep || leg.portal || leg.door ||
        live.some(p=>p.kind==="creature" && !(distance(pose,p)>24)) : !leg.escapeStep)) {
    if (proof) proof.obstacle="route";
    return false;
  }
  if (live.some(p=>["portal","door","shop"].includes(p.kind) && distance(pose,p)<12)) {
    if (proof) proof.obstacle="nearby";
    return false;
  }
  const ok=flightProbe(s,pose,leg,live,[],true,quiet,ranged,proof)===true;
  if (proof && !ok) proof.obstacle ??= "scene";
  return ok;
}

function flightProbe(s,pose,leg,live,misses,hop,quiet=false,ranged=false,proof,preferHop=false) {
  function blocked(reason) {
    if (hop && proof) proof.obstacle=reason;
  }
  if (!pose?.objCellId || !leg?.lb || isEnvCellId(pose.objCellId) || isEnvCellId(leg.lb) ||
      !s?.terrainHeightAt || escapeLayers.some(k=>typeof s[k]!=="function")) return;
  const x=worldX(pose.objCellId,pose.x), y=worldY(pose.objCellId,pose.y);
  const dx=worldX(leg.lb,leg.x)-x,dy=worldY(leg.lb,leg.y)-y;
  const reach=4.5,heading=Math.atan2(dy,dx);
  if (!(Math.hypot(dx,dy)>=(hop?reach-.5:reach))) return blocked("short");
  const close=live.filter(p=>p.kind==="creature" && p.distance<=12 && !isEnvCellId(p.objCellId))
    .slice(0,12).map(p=>[worldX(p.objCellId,p.x)-x,worldY(p.objCellId,p.y)-y]);
  const remote=ranged && !quiet && live.some(p=>p.kind==="creature" && p.distance>12 &&
    p.distance<=60 && p.objCellId && !isEnvCellId(p.objCellId));
  if (quiet ? !hop || close.length || Math.hypot(dx,dy)>12 : !close.length && !remote) return blocked("range");
  const collision=localCollision(s), wall=collision.wall;
  const from={x,y,z:pose.z};
  function test(a) {
    const ux=Math.cos(a),uy=Math.sin(a),u=x+reach*ux,v=y+reach*uy;
    if (Math.min(u,v)<0 || Math.max(u,v)>=255*192 || crossesSea(s,x,y,u,v)) return blocked("boundary");
    const z=s.terrainHeightAt(u,v);
    if (!Number.isFinite(z) || Math.abs(z-pose.z)>(hop ? .5 : reach*.6)) return blocked("grade");
    for (const t of [1/3,2/3]) {
      const floor=s.terrainHeightAt(x+t*reach*ux,y+t*reach*uy);
      if (!Number.isFinite(floor) || Math.abs(floor-pose.z-t*(z-pose.z))>.25) return blocked("uneven");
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
    return {gap,score:gap+2*Math.cos(a-heading),step:{...p,arriveM:1,escapeStep:true},end};
  }
  try {
    const floor=s.terrainHeightAt(x,y);
    if (!Number.isFinite(floor) || Math.abs(floor-pose.z)>.35) return blocked("ground");
    if (hop) {
      // LocalPlayerPose yaw is counterclockwise from north.
      const facing=pose.heading+Math.PI/2;
      const aligned=Math.cos(facing-heading);
      if (!(aligned>.98)) return blocked("yaw");
      const path=test(facing);
      if (!path?.step) return path?.reason ? blocked(path.reason) : undefined;
      if (quiet && !(aligned>.9999)) {
        const route=test(heading);
        if (!route?.step) return route?.reason ? blocked(route.reason) : undefined;
      }
      return true;
    }
    const reason=misses.length?"stalled":test(heading)?.reason;
    if (!reason) return;
    const pinned=preferHop==="pinned" && misses.length===1;
    const options=pinned || preferHop && misses.length>=2 ? [] : undefined;
    let best;
    function consider(angle) {
      const path=test(angle);
      if (path?.step && (!best || path.score>best.score)) best=path;
      if (path?.step && options && Math.abs(path.end.z-pose.z)<=.5) options.push(path);
    }
    for (const n of [1,-1,2,-2,3,-3,4,-4,5,-5,6]) {
      const angle=heading+n*Math.PI/6;
      if (!misses.some(a=>Math.cos(angle-a)>.75)) consider(angle);
    }
    // A narrow gap or a level landing can fall between coarse rays.
    // After two failed directions, keep the original walk as a fallback
    // while looking for a level step with at least as much separation.
    // A full ray can cost two sweeps per layer at each walking height.
    let refined=0;
    const landing=best && options && !pinned && !options.length;
    if ((!best || landing) && misses.length) for (const n of [1,-1,3,-3,5,-5,7,-7,9,-9,11,-11]) {
      if (collision.queries>192-16-(options && !pinned?8:0)) break;
      const angle=heading+n*Math.PI/12;
      if (misses.some(a=>Math.cos(angle-a)>.75)) continue;
      refined++;
      if (!landing) consider(angle);
      else {
        const path=test(angle);
        if (path?.step && Math.abs(path.end.z-pose.z)<=.5 &&
            path.gap+1e-8>=best.gap && path.score+1>=best.score) options.push(path);
      }
    }
    // Repeated hits or a close crowd can make the first stalled turn
    // the only chance to line up a hop. For that turn, keep at least
    // the original separation and stay close to the best walking score.
    // Each layer can also require a reverse sweep for initial contact.
    if (options) for (const path of options.sort((a,b)=>b.score-a.score)) {
      if (collision.queries>192-8) break;
      if (pinned && (path.gap+1e-8<best.gap || path.score+1<best.score)) continue;
      if (!escapeLayers.some((_,i)=>wall(i,from,path.end,1.85,path.step.lb)))
        return {reason,queries:collision.queries,step:path.step,headroom:true,...(refined && {refined})};
    }
    return {reason,queries:collision.queries,step:best?.step,...(refined && {refined})};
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

// Check a short street-side approach with the player's physical
// clearance. A separate narrow sight line must also pass through the
// opening. The player never tries to follow that line into the room.
export function clearCounter(session,lead,post,vendor,portals) {
  if (!session?.terrainHeightAt || escapeLayers.some(k=>typeof session[k]!=="function") ||
      !lead?.lb || !post?.lb || !vendor?.objCellId || !isEnvCellId(vendor.objCellId) ||
      isEnvCellId(lead.lb) || isEnvCellId(post.lb) ||
      crossesOpening(lead,post,portals)) return false;
  const point=p=>({x:worldX(p.lb ?? p.objCellId,p.x),y:worldY(p.lb ?? p.objCellId,p.y),z:p.z});
  const a=point(lead),b=point(post),c=point(vendor);
  if (![a,b,c].every(p=>[p.x,p.y,p.z].every(Number.isFinite)) ||
      crossesSea(session,a.x,a.y,b.x,b.y)) return false;
  try {
    for (let j=0;j<=4;j++) {
      const t=j/4,z=session.terrainHeightAt(a.x+t*(b.x-a.x),a.y+t*(b.y-a.y));
      if (!Number.isFinite(z) || Math.abs(z-a.z-t*(b.z-a.z))>.2) return false;
    }
    const {wall}=localCollision(session);
    for (let j=0;j<4;j++)
      if (wall(j,a,b,.75,post.lb) || wall(j,a,b,1.35,post.lb)) return false;
    for (const k of escapeLayers.slice(0,2)) {
      const hit=session[k](b.x,b.y,b.z+1.6,c.x,c.y,c.z+1.6,.08,post.lb);
      if (hit) {hit.free?.();return false;}
    }
    return true;
  } catch { return false; }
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
