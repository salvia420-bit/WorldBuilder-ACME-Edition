// Local corrections to an existing indoor route. Only the movement
// session's resident physics, in world metres. No model or map lookups.
import { isEnvCellId, worldX, worldY, worldToOutdoorCell } from "../nav_frame.js";
import { doorTooLow, edgeKey, isDropEdge, toLegs } from "../indoor_router.js";

const layers=["sweepSphereAgainstCellMesh","sweepSphereAgainstCellStatics",
  "sweepSphereAgainstEntities","sweepSphereAgainstObjects"];
const kinds=["room","prop","entity","body"];
const streetLayers=[...layers,"sweepSphereAgainstStatics","sweepSphereAgainstBuildingMesh"];
const streetKinds=[...kinds,"static","building"];
const methods=[...layers,"getRenderSet","clipCameraToCellSpace","resolveViewerCell"];
const distance=(a,b)=>Math.hypot(b.x-a.x,b.y-a.y);
const segmentLimit=96, queryLimit=1024;

export function optionalWalk(g) {
  return ["read","hunt","scout","revisit"].includes(g.kind) && isEnvCellId(g.objCellId) &&
    !g.objective && !g.contact && !g.plan && !g.returnPortal && !g.departure && !g.refuge &&
    !g.recheck && !g.lookForPortal;
}

// Forget a jam once we get out of the room. A collision at one approach
// says nothing about the reverse trip, a different floor or a later visit.
export function roomCrossings(c) {
  let here, trial, anchor, close, corrected, approach, entrance;
  const waiting=new Map();
  function entered(id) {
    if (id!==here || !id) {
      here=id;
      trial=anchor=close=corrected=undefined;
      approach=entrance=undefined;
      waiting.clear();
    }
  }
  function excluded() {
    for (const [key,until] of waiting) if (c.now>=until) waiting.delete(key);
    if (waiting.size) return new Set(waiting.keys());
  }
  function noAlternative() {
    for (const [key,until] of waiting) waiting.set(key,Math.min(until,c.now+8000));
  }
  // New appraisals through a wall do not demonstrate movement. Keep
  // requiring a fresh quiet spell at the feet, including after login.
  function observe(p,quiet,continuous=false) {
    const previous=approach;
    approach=undefined;
    entered(p?.objCellId);
    if (!continuous || p?.cellResolved!==true) entrance=undefined;
    // Keep at most two actual outdoor steps during the same walk. A
    // teleport, login, missing observation or room change breaks the link.
    if (continuous && quiet && p?.cellResolved===true && c.goal?.moving &&
        ["scout","revisit","shop","talk"].includes(c.goal.kind) &&
        [p.x,p.y,p.z].every(Number.isFinite)) {
      const prior=previous?.owner===c.goal && previous.at<c.now &&
        c.now-previous.at<=1000 && previous.objCellId>>>16===here>>>16 &&
        distance(previous,p)<=8 && Math.abs(previous.z-p.z)<=.45;
      const point={objCellId:here,x:p.x,y:p.y,z:p.z,at:c.now};
      if ((here&65535)>0 && (here&65535)<=64) {
        if (prior) delete previous.before;
        approach={...point,owner:c.goal,...(prior && {before:previous})};
      } else if (prior && isEnvCellId(here)) {
        entrance={point,outside:[previous,previous.before].filter(q=>q &&
          c.now-q.at<=1500 && distance(q,p)<=12 && Math.abs(q.z-p.z)<=.45)
          .map(({objCellId,x,y,z})=>({objCellId,x,y,z}))};
      }
    }
    if (!quiet || !isEnvCellId(here) || p.cellResolved===false ||
        ![p.x,p.y,p.z].every(Number.isFinite)) {
      anchor=undefined;
      return;
    }
    if (!anchor || c.now<anchor.at || c.now-anchor.last>5000 ||
        Math.hypot(p.x-anchor.x,p.y-anchor.y)>2.5 || Math.abs(p.z-anchor.z)>.45)
      anchor={at:c.now,x:p.x,y:p.y,z:p.z};
    anchor.last=c.now;
  }
  function stranded() {
    const m=c.memory;
    if (!anchor || c.now-anchor.at<60000 || c.now-anchor.last>1200 ||
        !(c.now-Math.max(m.progress,m.metrics.lastXpMs||0)>180000)) return false;
    const episodes=m.discovery?.episodes || [], targets=new Set();
    let attempts=0, spent=0;
    for (let i=episodes.length-1;i>=0;i--) {
      const e=episodes[i];
      if (e.at<=m.progress || e.at>c.now || c.now-e.at>240000 || e.kind==="acquired" ||
          e.kind==="transfer" || e.kind==="receipt" && e.ok && e.action==="door") break;
      if (e.kind!=="effect") continue;
      if (!e.approach || e.changed || e.from!==String(here) || e.to!==e.from ||
          !["blocked","timeout"].includes(e.result) || !["scout","revisit","hunt","read"].includes(e.action) ||
          !(Math.abs(e.startZ-anchor.z)<=.5)) break;
      if (e.duration<3000) continue;
      if (!attempts && e.at<anchor.at) break;
      targets.add(e.action+":"+e.target);
      spent+=Math.min(30000,e.duration);
      if (++attempts>=5 && targets.size>=3 && spent>=45000) return true;
    }
    return false;
  }
  // The mover can finish inside its stopping cylinder with the feet
  // still on the near side of a thin cell. Measure the residual distance
  // while still, then compensate once, only over a supported crossing.
  function finishEntry(s,pose,leg,quiet) {
    const g=c.goal;
    if (!quiet || !g || g===corrected || g.kind!=="scout" || !optionalWalk(g) ||
        pose.objCellId!==here || !isEnvCellId(here) || pose.cellResolved===false ||
        !leg?.enterCell || leg.lb!==g.objCellId || leg.lb===here || leg.lb>>>16!==here>>>16 ||
        !(Math.abs(leg.z-pose.z)<=.12)) {
      close=undefined;
      return;
    }
    const gap=distance(pose,leg);
    if (!(gap>.05 && gap<=.75)) { close=undefined; return; }
    if (!close || close.goal!==g || close.leg!==leg || c.now<close.at || c.now-close.at>2200 ||
        distance(pose,close)>.05 || Math.abs(pose.z-close.z)>.05) {
      close={goal:g,leg,x:pose.x,y:pose.y,z:pose.z,at:c.now};
      return;
    }
    if (c.now-close.at<850) return;
    corrected=g;
    close=undefined;
    if (!probe(s,pose,leg,false,true)) return;
    c.emit("entry-retry",{gapCm:Math.round(100*gap)});
    return {...leg,entryGap:gap};
  }
  // Measure failures of the next actual room transition. Do not attach
  // them to distant objectives, stairs, passage actions or a moving body.
  function stall(rooms,pose,legs,attempt) {
    const goal=c.goal;
    if (!goal || goal.bodyBlocked || !optionalWalk(goal) || !rooms || pose.objCellId!==here) return;
    const i=legs.findIndex(l=>l.lb!==here);
    if (i<0 || i>2 || legs.slice(0,i+1).some(l=>l.stair || l.passage || l.stitch || l.portal)) return;
    const to=legs[i].lb, a=rooms.get(here), b=rooms.get(to);
    if (!isEnvCellId(to) || !a?.neighbors?.includes(to) || !b || isDropEdge(a,b) ||
        Math.abs(a.pos.z-b.pos.z)>.35 || Math.abs(pose.z-a.pos.z)>.5 ||
        a.stairs?.has(to) || b.stairs?.has(here) || a.floorLinks?.has(to) || b.floorLinks?.has(here)) return;
    const doors=(a.doors || []).filter(d=>d.other===to);
    if (!doors.length) doors.push(...(b.doors || []).filter(d=>d.other===here));
    if (doors.length && doors.every(doorTooLow)) return;
    const key=edgeKey(here,to);
    const pair=toLegs(rooms,[here,to],{doorways:true,lastCentre:false});
    if (pair.some(l=>l.stair || l.passage)) return;
    if (attempt===0) {
      trial={key,goal,x:pose.x,y:pose.y,attempt};
      // A room centre can be behind a partition. Re-aim at the actual
      // opening once before trying another direction.
      if (!i && !legs[0].doorway && pair.length===2 && pair.every(l=>l.doorway &&
          Number.isFinite(l.x) && Number.isFinite(l.y) && Math.abs(l.z-pose.z)<.35)) return pair;
    } else if (trial?.goal===goal && trial.key===key && attempt===trial.attempt+1 &&
        Math.hypot(pose.x-trial.x,pose.y-trial.y)<=3) {
      trial.attempt=attempt;
      if (attempt===2) {
        if (waiting.size>=8) waiting.delete(waiting.keys().next().value);
        waiting.set(key,c.now+60000);
        c.emit("crossing-blocked",{kind:goal.kind});
        trial=undefined;
      }
    }
  }
  function backToStreet(s,pose,room,clear) {
    const r=entrance;
    if (!r || r.point.objCellId!==here || pose.objCellId!==here || pose.cellResolved!==true ||
        !(c.now>=r.point.at && c.now-r.point.at<240000 && Math.abs(pose.z-r.point.z)<=.45) ||
        !room?.exits?.length || !room.doors?.length) return;
    for (const p of r.outside) {
      if (!clear(p)) continue;
      const leg=reverseEntry(s,pose,room,r.point,p);
      if (leg) {
        entrance=undefined;
        return leg;
      }
    }
  }
  return {entered,observe,stranded,excluded,stall,noAlternative,finishEntry,backToStreet};
}

export function roomPath(s,pose,leg,object=false) {
  return probe(s,pose,leg,object,false);
}

// A trigger can extend to the room boundary. Verify a direct line
// across loaded, connected cells, using both heights and the floor.
// This is an observation only. It cannot change the route or click.
export function nearTrigger(s,pose,p) {
  return probe(s,pose,{lb:p.objCellId,x:p.x,y:p.y,z:p.z,enterCell:true},false,true,2.3);
}

function probe(s,pose,leg,object,finish,limit=.75) {
  const cell=pose?.objCellId, to=leg?.lb;
  if (!isEnvCellId(cell) || !isEnvCellId(to) || pose.cellResolved===false || leg.portal || leg.stitch || leg.stair ||
      leg.doorway || leg.passage || leg.localStep || !(Math.abs(leg.z-pose.z)<=.25) ||
      methods.some(name=>typeof s?.[name]!=="function")) return;
  const from={x:worldX(cell,pose.x),y:worldY(cell,pose.y)};
  const end={x:worldX(to,leg.x),y:worldY(to,leg.y)};
  let d=distance(from,end);
  // An object can obstruct a sweep aimed right at its centre. Test the
  // walk to interaction range, preserving the original final approach.
  if (object) {
    if (cell!==to || !(d>=3.5)) return;
    end.x-=1.5*(end.x-from.x)/d;
    end.y-=1.5*(end.y-from.y)/d;
    d-=1.5;
  }
  if (finish ? !(d>.05 && d<=limit) : !(d>=2 && d<=12)) return;
  try {
    const resident=s.getRenderSet(1);
    if (!resident?.includes(cell) || !resident.includes(to) || !s.getRenderSet(0)?.includes(cell)) return;
    const cells=cell===to ? Uint32Array.of(cell) : Uint32Array.of(cell,to);
    const plan=search(s,pose,from,end,d,pose.z,cells,leg.enterCell,finish);
    if (finish) return plan;
    if (object && plan?.via.length) plan.via.push({lb:cell,x:pose.x+end.x-from.x,
      y:pose.y+end.y-from.y,z:pose.z,arriveM:.7,localStep:true});
    return plan;
  } catch {
    // A streamed-out scene or older client cannot certify a detour.
    return;
  }
}

// Use the same short downward probe for a room and for the indoor side
// of a street entrance. A placed solid can support a level walkway.
function floorAt(s,layer,x,y,z,cells) {
  const hit=s[layers[layer]](x,y,z+.65,x,y,z-.55,.05,cells);
  if (!hit) return false;
  try {
    return hit.normalZ>=.8 && Math.abs(.6-1.2*hit.t)<=.23;
  } finally { hit.free?.(); }
}

// A conservative height estimate can reject a passage already walked.
// Verify the same threshold from both sides. Require body clearance on
// every resident collision layer and an unbroken floor out to the exact
// outdoor point. This supplies one departure only, never a way inside.
function reverseEntry(s,pose,room,entry,p) {
  const cell=pose.objCellId, d=distance(pose,p);
  if (!(d>=1.5 && d<=15 && Math.abs(pose.z-p.z)<=.45) ||
      streetLayers.some(name=>typeof s?.[name]!=="function")) return;
  const x=worldX(cell,pose.x), y=worldY(cell,pose.y);
  const u=worldX(p.objCellId,p.x), v=worldY(p.objCellId,p.y);
  if (worldToOutdoorCell(u,v).lb!==p.objCellId) return;
  const crosses=door=>{
    if (!room.exits.includes(door.other) || door.passage || !doorTooLow(door) ||
        !(door.height>=1.35 && Math.abs(door.bottom-p.z)<=.45)) return false;
    const {at,normal:n}=door;
    const side=q=>(worldX(cell,q.x)-at.x)*n.x+(worldY(cell,q.y)-at.y)*n.y;
    const out=side(p);
    if (!(out>=1.2 && side(entry)<0 && side(pose)<0)) return false;
    // The straight return must meet the plane near the original crossing.
    const offset=q=>{
      const t=out/(out-side(q));
      return (u+t*(q.x-p.x)-at.x)*n.y-(v+t*(q.y-p.y)-at.y)*n.x;
    };
    const there=offset(entry), back=offset(pose);
    return Math.abs(there)<=4 && Math.abs(back-there)<=1;
  };
  try {
    if (!room.doors.some(crosses) || !s.getRenderSet(0)?.includes(cell)) return;
    const cells=Uint32Array.of(cell);
    for (const h of [.72,1.35]) for (const [i,k] of streetLayers.entries()) {
      const extra=i<2 ? [cells] : i===2 ? [18] : i===3 ? [0,true] : [p.objCellId];
      const hit=s[k](x,y,pose.z+h,u,v,p.z+h,.48,...extra);
      if (hit) { hit.free?.();return; }
    }
    let outside=0;
    // A shallow sill can be level with either observed side. A single
    // midpoint band bounds the total change across the indoor approach.
    const steps=Math.ceil(d/.45), floorZ=(pose.z+p.z)/2;
    for (let i=1;i<=steps;i++) {
      const t=i/steps,a=x+t*(u-x),b=y+t*(v-y);
      const id=s.resolveViewerCell(x,y,pose.z+1,a,b,pose.z+1+t*(p.z-pose.z),.3,cell);
      if (id===cell) {
        if (outside || !(floorAt(s,0,a,b,floorZ,cells) || floorAt(s,1,a,b,floorZ,cells))) return;
      } else {
        const floor=s.terrainHeightAt(a,b);
        if (id!==worldToOutdoorCell(a,b).lb || !Number.isFinite(floor) || Math.abs(floor-p.z)>.23) return;
        outside++;
      }
    }
    if (outside>=2) return {lb:p.objCellId,x:p.x,y:p.y,z:p.z,arriveM:.8};
  } catch {
    // Incomplete geometry cannot justify an exit.
  }
}

// On a stalled street crossing the next few doorway legs may all sit
// inside the mover's stopping distance. Only join faces of the same
// observed leaf. Require a supported landing in the planned room.
export function streetStep(s,pose,legs,door,{nx,ny}) {
  const cell=pose.objCellId,z=pose.z;
  if (!cell || isEnvCellId(cell) || pose.cellResolved===false || !door?.guid ||
      door.locked || door.mode!=="open" || !(Math.abs(Math.hypot(nx,ny)-1)<.01)) return;
  const x=worldX(cell,pose.x),y=worldY(cell,pose.y);
  const dx=door.wx-x,dy=door.wy-y,gap=dx*nx+dy*ny;
  if (!(gap>=-.2 && gap<=1.45 && Math.abs(dx*ny-dy*nx)<=.6 && Math.abs(door.z-z)<.45)) return;
  let skip=0;
  const rooms=[];
  for (const l of legs) {
    if (l.passage?.guid!==door.guid) break;
    if (++skip>4 || !l.doorway || l.stair || l.portal || l.stitch || l.localStep ||
        !isEnvCellId(l.lb) || l.lb>>>16!==cell>>>16 || !(Math.abs(l.z-z)<=.2)) return;
    const u=worldX(l.lb,l.x)-door.wx,v=worldY(l.lb,l.y)-door.wy;
    if (!(Math.abs(u*ny-v*nx)<=.6 && Math.abs(u*nx+v*ny)<=1.45)) return;
    if (rooms.at(-1)!==l.lb) rooms.push(l.lb);
  }
  if (!skip || rooms.length>2 || skip===legs.length) return;
  const cells=Uint32Array.from(rooms),to=rooms.at(-1);
  let queries=0;
  function test(side) {
    const u=door.wx+nx*1.6-ny*side,v=door.wy+ny*1.6+nx*side;
    const steps=Math.ceil(Math.hypot(u-x,v-y)/.45);
    if (steps>8) return {reason:"distance"};
    for (const h of [.72,1.35]) {
      const args=[x,y,z+h,u,v,z+h,.48];
      for (const [i,method] of streetLayers.entries()) {
        queries++;
        const extra=i<2 ? [cells] : i===2 ? [18] : i===3 ? [0,true] : [cell];
        const hit=s[method](...args,...extra);
        if (hit) {
          hit.free?.();
          return {reason:streetKinds[i]};
        }
      }
    }
    // Outdoors resolveViewerCell identifies the volume at the endpoint.
    // Check each sample in order as well as the final point.
    let room=-1;
    for (let i=1;i<=steps;i++) {
      const a=x+(u-x)*i/steps,b=y+(v-y)*i/steps;
      queries++;
      const id=s.resolveViewerCell(x,y,z+1,a,b,z+1,.3,cell);
      if (i>=steps-1 && id!==to) return {reason:"boundary"};
      if (id===cell && room===-1) {
        queries++;
        if (!(Math.abs(s.terrainHeightAt(a,b)-z)<=.23)) return {reason:"terrain"};
        continue;
      }
      const index=rooms.indexOf(id);
      if (index<0 || index<room) return {reason:"boundary"};
      room=index;
      queries++;
      if (!floorAt(s,0,a,b,z,cells)) {
        queries++;
        if (!floorAt(s,1,a,b,z,cells)) return {reason:"floor"};
      }
    }
    if (rooms[room]!==to) return {reason:"boundary"};
    return {step:{lb:to,x:pose.x+u-x,y:pose.y+v-y,z,doorway:true,enterCell:true,
      passage:legs[skip-1].passage,arriveM:.8},skip};
  }
  try {
    const first=test(0);
    if (!first.step && ["room","prop","static","building"].includes(first.reason)) {
      for (const offset of [.25,-.25]) {
        const other=test(offset);
        if (other.step) return {...other,reason:first.reason,queries};
      }
    }
    return {...first,queries};
  } catch { return {reason:"unavailable",queries}; }
}

// A furnishing can block the middle of a perfectly good opening.
// Only offset a measured, level indoor seam. A real door, stairs or
// the actual outdoor transition keep their original movement rules.
export function clearDoorway(s,graph,pose,legs) {
  const [a,b]=legs,cell=pose?.objCellId,to=b?.lb;
  if (pose?.cellResolved!==true || !isEnvCellId(cell) || !isEnvCellId(to) ||
      cell!==a?.lb || cell===to || cell>>>16!==to>>>16 || methods.some(k=>typeof s?.[k]!=="function") ||
      [a,b].some(p=>!p.doorway || p.localStep || p.stair || p.stitch || p.portal || p.passage ||
        !(Math.abs(p.z-pose.z)<=.12))) return;
  const from={x:worldX(cell,pose.x),y:worldY(cell,pose.y)};
  const end={x:worldX(to,b.x),y:worldY(to,b.y)};
  const d=distance(from,end);
  if (!(d>=2 && d<=11 && distance(a,b)>.55 && distance(a,b)<=1)) return;
  // Both legs must straddle the same single opening. Never infer
  // width from cell centres or collision-free endpoints alone.
  const seam={x:(worldX(cell,a.x)+end.x)/2,y:(worldY(cell,a.y)+end.y)/2};
  const w=distance(a,b),u=(b.x-a.x)/w,v=(b.y-a.y)/w;
  for (const [id,other,dir] of [[cell,to,1],[to,cell,-1]]) {
    const room=graph?.get(id), doors=room?.doors?.filter(p=>p.other===other);
    if (!room?.neighbors?.includes(other) || room.stairs?.has(other) || room.floorLinks?.has(other) ||
        !(Math.abs(room.floorZMin-pose.z)<=.12 && Math.abs(room.floorZMax-pose.z)<=.12) ||
        doors?.length!==1) return;
    const p=doors[0];
    if (p.passage || !p.at || !p.normal || !(p.height>=1.9 && Math.abs(p.bottom-pose.z)<=.12 &&
        distance(p.at,seam)<.06 && Math.abs(p.normal.z)<.02 &&
        dir*(u*p.normal.x+v*p.normal.y)>.99)) return;
  }
  const gap=(seam.x-from.x)*u+(seam.y-from.y)*v;
  if (!(gap>=1.2 && gap<=10.5)) return;
  try {
    const resident=s.getRenderSet(1);
    if (!resident?.includes(cell) || !resident.includes(to) || !s.getRenderSet(0)?.includes(cell)) return;
    return search(s,pose,from,end,d,pose.z,Uint32Array.of(cell,to),true,false,{opening:{seam,u,v,gap}});
  } catch { return; }
}

// A fresh mover completion can still be on this side of an open
// frame. Before a lateral turn, check one straight continuation into
// the planned room, including the extra aim used by the mover.
export function finishDoorTurn(s,pose,legs,i) {
  const here=pose?.objCellId, next=legs[i], far=legs[i-1], mid=legs[i-2];
  if (pose?.cellResolved!==true || !isEnvCellId(here) || !far?.doorway || !mid?.doorway ||
      here===far.lb || mid.lb===far.lb || next?.lb!==far.lb || next.portal || next.passage ||
      next.stitch || next.localStep || !(next.doorway || next.stair && next.landing) ||
      !(Math.abs(next.z-pose.z)<=.12) || methods.some(k=>typeof s?.[k]!=="function")) return;
  const width=distance(mid,far), run=distance(far,next);
  if (!(width>=.45 && width<=1 && run>=1.8)) return;
  const u=(far.x-mid.x)/width,v=(far.y-mid.y)/width;
  const across=p=>(p.y-far.y)*u-(p.x-far.x)*v;
  const ahead=p=>(far.x-p.x)*u+(far.y-p.y)*v;
  if (!(Math.abs(across(next))>=.55*run && ahead(pose)>=.25 && ahead(pose)<=1.5 &&
      Math.abs(across(pose))<=.35)) return;
  const framed=mid.lb!==here;
  if (framed) {
    const a=legs[i-4], b=legs[i-3];
    if (a?.lb!==here || b?.lb!==mid.lb || !(distance(b,mid)<.06 &&
        Math.abs(across(a))<.06 && ahead(a)>=width+.4 && ahead(a)<=1.65)) return;
  }
  for (let j=i-(framed?4:2);j<i;j++) {
    const p=legs[j];
    if (!p.doorway || p.passage || p.stair || p.enterCell || p.localStep || p.stitch ||
        p.portal || !isEnvCellId(p.lb) || p.lb>>>16!==here>>>16 ||
        !(Math.abs(p.z-pose.z)<=.12)) return;
  }
  const step={lb:far.lb,x:far.x+.7*u,y:far.y+.7*v,z:far.z,
    arriveM:.7,enterCell:true,localStep:true,doorway:true};
  const from={x:worldX(here,pose.x),y:worldY(here,pose.y)};
  const d=distance(pose,step);
  const end={x:from.x+(step.x-pose.x)*(1+.6/d),y:from.y+(step.y-pose.y)*(1+.6/d)};
  try {
    const cells=framed ? Uint32Array.of(here,mid.lb,far.lb) : Uint32Array.of(here,far.lb);
    const resident=s.getRenderSet(cells.length-1);
    if (!s.getRenderSet(0)?.includes(here) || !cells.every(id=>resident?.includes(id))) return;
    if (search(s,pose,from,end,d+.6,pose.z,cells,true,true,{turn:true})) return step;
  } catch {
    // A scene change leaves the original route intact.
  }
}

function search(s,pose,from,end,d,z,cells,enter,finish,{opening,turn}={}) {
  const cell=cells[0], to=cells.at(-1);
  let probes=0, queries=2, limited=false, touching=false; // two render-set queries
  function support(x,y) {
    for (let layer=0;layer<2;layer++) {
      queries++;
      if (floorAt(s,layer,x,y,z,cells)) return true;
    }
    return false;
  }
  function wall(layer,a,b,height,radius,reverseOf) {
    queries++;
    const args=[a.x,a.y,z+height,b.x,b.y,z+height,radius];
    const hit=layer<2 ? s[layers[layer]](...args,cells) :
      layer===2 ? s.sweepSphereAgainstEntities(...args,18) :
        s.sweepSphereAgainstObjects(...args,0,true);
    if (!hit) return false;
    try {
      // A first contact right at the feet can mask a second obstruction.
      // Allow a step away only when the reverse sweep is clear up to it.
      if (!reverseOf) {
        if (hit.t===0 && a===from) {
          touching=true;
          if (hit.normalX*(b.x-a.x)+hit.normalY*(b.y-a.y)>.05)
            return wall(layer,b,a,height,radius,hit);
        }
        return true;
      }
      if (hit.t>=.995 && hit.t<=1) return false;
      // The first sweep has 2 cm of padding over the movement
      // sphere. A wall can therefore meet it before the feet move.
      // Accept only the same nearby surface, in that padding, while
      // moving away. The body and door layers get no extra allowance.
      if (layer>=2 || !(hit.t>0 && hit.t<1)) return true;
      const t=1-hit.t;
      const normalDistance=t*(hit.normalX*(a.x-b.x)+hit.normalY*(a.y-b.y));
      return !(normalDistance>0 && normalDistance<=.025 && t*distance(a,b)<=.08 &&
        hit.normalX*reverseOf.normalX+hit.normalY*reverseOf.normalY>=.99 &&
        Math.hypot(hit.x-reverseOf.x,hit.y-reverseOf.y,hit.z-reverseOf.z)<=.09);
    } finally { hit.free?.(); }
  }
  function blocked(a,b,origin=cell,target=b===end?to:cell) {
    const n=Math.ceil(distance(a,b)/.5);
    // Reserve the worst case before each segment. Two heights in four
    // layers, possible reverse sweeps, boundary and initial floor checks,
    // then cell and floor for each sample. Never accept a partial test.
    if (limited || probes>=segmentLimit || queries+19+3*n>queryLimit) {
      limited=true;
      return "budget";
    }
    probes++;
    // Leave extra horizontal room on turns. Successive early waypoint
    // completions can shorten more than one corner of the grid walk.
    const radius=turn ? .68 : a===from ? .5 : .61;
    for (let layer=0;layer<layers.length;layer++)
      if (wall(layer,a,b,.7,radius) || wall(layer,a,b,1.3,radius)) return kinds[layer];
    queries++;
    if (s.clipCameraToCellSpace(a.x,a.y,z+1,b.x,b.y,z+1,.45,origin)!=null) return "boundary";
    // An ordinary detour stays in the current room up to its last
    // segment. A checked continuation can pass the intervening frame
    // in route order. The last metre must resolve to the intended room.
    let crossed=false, index=0;
    for (let i=1;i<=n;i++) {
      const x=a.x+(b.x-a.x)*i/n, y=a.y+(b.y-a.y)*i/n;
      queries++;
      const id=s.resolveViewerCell(a.x,a.y,z+1,x,y,z+1,.3,origin);
      if (turn) {
        const at=cells.indexOf(id);
        if (at<index || i>=n-2 && id!==to) return "boundary";
        index=at;
        crossed=id===to;
      } else if (id!==origin) {
        if (id!==target) return "boundary";
        crossed=true;
      } else if (crossed) return "boundary";
      if (!support(x,y)) return "floor";
    }
    // Intermediate approach points can deliberately be on this side
    // of the opening, even though the route uses the neighbour's id.
    // Require a crossing on a requested entry or a proposed bypass.
    if (target!==origin && !crossed && (enter || a!==from)) return "boundary";
  }
  const kind=blocked(from,end);
  if (finish) return !kind && support(from.x,from.y);
  if (!kind || !support(from.x,from.y)) return;
  const result=via=>({kind,probes,queries,via,...(touching && {touching:true})});
  // A bypassed doorway retains the original far-side leg. Test the
  // departure, the offset crossing and the return to that leg. Repeat
  // the checks at the earliest possible turn from each arrival radius.
  if (opening) {
    if (kind!=="prop") return;
    const {seam,u,v,gap}=opening;
    const at=(forward,side)=>({x:seam.x+forward*u-side*v,y:seam.y+forward*v+side*u});
    const turn=(a,b)=>{
      const t=Math.min(1,.65/distance(a,b));
      return {x:b.x+t*(a.x-b.x),y:b.y+t*(a.y-b.y)};
    };
    const waypoint=(q,lb)=>({lb,x:pose.x+q.x-from.x,y:pose.y+q.y-from.y,z,
      arriveM:.65,localStep:true,...(lb===to && {doorway:true,enterCell:true})});
    const side=(from.y-seam.y)*u-(from.x-seam.x)*v<0 ? -1 : 1;
    for (const offset of [1.45,-1.45,2.1,-2.1,2.7,-2.7]) {
      if (limited) break;
      const ahead=at(-Math.min(3.2,gap+.75),side*offset);
      const across=at(1.1,side*offset);
      if (!(distance(from,ahead)>.8) || blocked(from,ahead) ||
          blocked(ahead,across,cell,to) || blocked(across,end,to,to)) continue;
      const short=turn(from,ahead);
      if (blocked(short,across,cell,to) || blocked(turn(short,across),end,to,to) ||
          blocked(turn(ahead,across),end,to,to)) continue;
      return result([waypoint(ahead,cell),waypoint(across,to)]);
    }
    return result([]);
  }
  // Every detour needs the same last point. If the floor breaks there
  // too, expanding the grid cannot yield a supported walk.
  if (kind==="floor" && !support(end.x,end.y)) return result([]);
  // A* on a one-metre grid oriented along the existing leg. A visible
  // final segment realizes the Euclidean lower bound. Check each edge
  // as it is considered. Failed edges do not invalidate a whole node.
  const u=(end.x-from.x)/d, v=(end.y-from.y)/d;
  const pending=[Object.assign(from,{i:0,j:0,g:0,f:d})], costs=new Map([[0,0]]);
  while (pending.length && !limited && probes<segmentLimit) {
    let best=0;
    for (let i=1;i<pending.length;i++) if (pending[i].f<pending[best].f) best=i;
    const p=pending[best];
    pending[best]=pending.at(-1);
    pending.pop();
    if (p.g!==costs.get(16*p.i+p.j)) continue;
    if (p!==from && !blocked(p,end)) {
      const turns=[];
      for (let q=p,child;q!==from;child=q,q=q.parent) {
        if (child && child.forward===q.forward) continue;
        turns.unshift(q);
      }
      if (canFollow(turns)) {
        const via=turns.map(q=>({lb:cell,x:pose.x+q.x-from.x,y:pose.y+q.y-from.y,z,
          arriveM:.7,localStep:true}));
        return result(via);
      }
    }
    for (const [i,j] of [[p.i+1,p.j],[p.i,p.j+1],[p.i,p.j-1],[p.i-1,p.j]]) {
      if (limited || probes>=segmentLimit) break;
      const key=16*i+j, g=p.g+1;
      if (i < -2 || i>d+1 || Math.abs(j)>4 || g>10 || costs.get(key)<=g) continue;
      const q={i,j,g,x:from.x+u*i-v*j,y:from.y+v*i+u*j,parent:p,forward:key-(16*p.i+p.j)};
      q.f=g+distance(q,end);
      if (q.f>d+8 || blocked(p,q)) continue;
      costs.set(key,g);
      pending.push(q);
    }
  }
  return result([]);
  // Carry the mover's stopping margin through successive turns. The
  // next segment starts from the predicted feet, not the grid corner.
  function canFollow(turns) {
    let feet=from;
    for (const turn of turns) {
      if (blocked(feet,turn)) return false;
      const t=Math.min(1,.7/distance(feet,turn));
      feet={x:turn.x+t*(feet.x-turn.x),y:turn.y+t*(feet.y-turn.y)};
    }
    return !blocked(feet,end);
  }
}
