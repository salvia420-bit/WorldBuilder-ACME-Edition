// Local corrections to an existing indoor route. Only the movement
// session's resident physics, in world metres. No model or map lookups.
import { isEnvCellId, worldX, worldY } from "../nav_frame.js";
import { doorTooLow, edgeKey, isDropEdge, toLegs } from "../indoor_router.js";

const layers=["sweepSphereAgainstCellMesh","sweepSphereAgainstCellStatics",
  "sweepSphereAgainstEntities","sweepSphereAgainstObjects"];
const kinds=["room","prop","entity","body"];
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
  let here, trial, anchor, close, corrected;
  const waiting=new Map();
  function entered(id) {
    if (id!==here || !id) {
      here=id;
      trial=anchor=close=corrected=undefined;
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
  function observe(p,quiet) {
    entered(p?.objCellId);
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
  return {entered,observe,stranded,excluded,stall,noAlternative,finishEntry};
}

export function roomPath(s,pose,leg,object=false) {
  return probe(s,pose,leg,object,false);
}

function probe(s,pose,leg,object,finish) {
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
  if (finish ? !(d>.05 && d<=.75) : !(d>=2 && d<=12)) return;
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

function search(s,pose,from,end,d,z,cells,enter,finish) {
  const cell=cells[0], to=cells.at(-1);
  let probes=0, queries=2, limited=false, touching=false; // two render-set queries
  function support(x,y) {
    // A level walkway can be a placed solid above a lower room floor.
    for (let layer=0;layer<2;layer++) {
      queries++;
      const hit=s[layers[layer]](x,y,z+.65,x,y,z-.55,.05,cells);
      if (!hit) continue;
      try {
        if (hit.normalZ>=.8 && Math.abs(.6-1.2*hit.t)<=.23) return true;
      } finally { hit.free?.(); }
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
  function blocked(a,b) {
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
    const radius=a===from ? .5 : .61;
    for (let layer=0;layer<layers.length;layer++)
      if (wall(layer,a,b,.7,radius) || wall(layer,a,b,1.3,radius)) return kinds[layer];
    queries++;
    if (s.clipCameraToCellSpace(a.x,a.y,z+1,b.x,b.y,z+1,.45,cell)!=null) return "boundary";
    // Added turns stay in this room. Only the original leg may cross
    // into its already authorized neighbour. Check floor support along
    // the segment too, including gaps with no wall in front of them.
    let crossed=false;
    for (let i=1;i<=n;i++) {
      const x=a.x+(b.x-a.x)*i/n, y=a.y+(b.y-a.y)*i/n;
      queries++;
      const id=s.resolveViewerCell(a.x,a.y,z+1,x,y,z+1,.3,cell);
      if (id!==cell) {
        if (b!==end || id!==to) return "boundary";
        crossed=true;
      } else if (crossed) return "boundary";
      if (!support(x,y)) return "floor";
    }
    // Intermediate approach points can deliberately be on this side
    // of the opening, even though the route uses the neighbour's id.
    // Require a crossing on a requested entry or a proposed bypass.
    if (b===end && to!==cell && !crossed && (enter || a!==from)) return "boundary";
  }
  const kind=blocked(from,end);
  if (finish) return !kind && support(from.x,from.y);
  if (!kind || !support(from.x,from.y)) return;
  const result=via=>({kind,probes,queries,via,...(touching && {touching:true})});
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
