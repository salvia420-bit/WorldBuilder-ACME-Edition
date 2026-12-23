// Rank indoor work by reachable path, including known closed doors. A
// placement is a lead. Recheck the room scan along the way to a distant
// lead instead of committing to a long walk through unexplored rooms.
import { doorTooLow, edgeKey, findPath, walkableExitDoor } from "../indoor_router.js";
import { worldX, worldY } from "../nav_frame.js";
import { clearOfPortals, doorCost } from "./doors.js";
import { distance } from "./trail.js";

// Graph positions are in world metres. Player goals use the destination
// cell's landblock-local coordinates, which can be negative indoors.
export function centre(graph, objCellId) {
  const { x,y,z } = graph.get(objCellId).pos;
  return { objCellId, x: x - worldX(objCellId,0), y: y - worldY(objCellId,0), z };
}

// The ordinary sidestep is perpendicular to the *next leg*. On a
// ramp it can aim uphill into the same obstruction several times.
// Use the two opposite walkable openings to step back onto the line
// between them. Require a measured height consistent with this slope.
export function rampDetour(graph,pose,leg) {
  const room=graph?.get(pose.objCellId);
  if (!room || !(room.floorZMax-room.floorZMin>=2) || !leg) return;
  const exits=room.doors?.filter(d=>d.at && room.neighbors?.includes(d.other) &&
    walkableExitDoor(d) && !d.passage?.cost);
  if (exits?.length!==2) return;
  const [a,b]=exits.slice().sort((a,b)=>a.bottom-b.bottom);
  const dx=b.at.x-a.at.x,dy=b.at.y-a.at.y,rise=b.bottom-a.bottom;
  const span=Math.hypot(dx,dy);
  if (!(rise>=2 && span>=5 && rise<=span && a.normal.x*b.normal.x+a.normal.y*b.normal.y<-.9)) return;
  const id=pose.objCellId;
  const fraction=(cell,x,y)=>((worldX(cell,x)-a.at.x)*dx+(worldY(cell,y)-a.at.y)*dy)/(span*span);
  const t=fraction(id,pose.x,pose.y),toward=fraction(leg.lb,leg.x,leg.y);
  if (!(t>=0 && t<=1 && Math.abs(a.bottom+rise*t-pose.z)<.5 && Math.abs(toward-t)>.1)) return;
  const f=Math.max(.15,Math.min(.85,t-Math.sign(toward-t)*1.8/span));
  const x=a.at.x+dx*f-worldX(id,0),y=a.at.y+dy*f-worldY(id,0);
  const metres=Math.hypot(x-pose.x,y-pose.y);
  if (!(metres>=1.2 && metres<=4)) return;
  return {lb:id,x,y,z:a.bottom+rise*f,arriveM:.65,timeoutMs:3500};
}

// A character can stop just outside a portal's collision volume. A
// second click from the same spot taught us nothing. Try approaching
// from the centre of this same flat room, away from the other portals.
export function portalApproach(graph, pose, gate, live) {
  const id = pose.objCellId, room = graph?.get(id);
  if (!room?.pos || !gate?.guid || id !== gate.objCellId || distance(pose,gate) > 2 ||
      !(Math.abs(room.floorZMax - room.floorZMin) < .15 && Math.abs(room.floorZMax - pose.z) < .25 &&
        Math.abs(room.pos.z - pose.z) < .25 && Math.abs(gate.z - pose.z) < .6)) return;
  const mid = centre(graph,id);
  if (distance(mid,pose) < 1.5 || distance(mid,gate) < 2 || distance(mid,gate) > 5) return;
  if (clearOfPortals(pose,mid,gate,live) && clearOfPortals(mid,gate,gate,live))
    return { lb:id, x:mid.x, y:mid.y, z:mid.z, arriveM:.75, timeoutMs:4000 };
}

// Placements describe a population, not where today's fight will be.
// Count distinct live attackable creatures, ignoring weaker bystanders,
// other floors and rooms separated by more than two open connections.
export function roomPressure(graph, live, site, level, excluded, depleted, visited, doorRange, limitOverride) {
  const levels = new Map(site.population.map(p=>[p.wcid,p.level]));
  const seen = new Set(), threats = [];
  for (const p of live) {
    if (p.kind !== "creature" || !p.guid || seen.has(p.guid) || p.objCellId >>> 16 !== site.lb ||
        (levels.get(p.wcid) ?? site.peak) < level * .7) continue;
    seen.add(p.guid);
    threats.push(p);
  }
  // A hostile can open a side door itself while we pass the junction.
  // Screen a short stretch against the distinct live actors that can
  // follow through it. Do not count them as already hitting the pilot.
  const mobile=doorRange && threats.filter(p=>doorRange[p.wcid]>0 && levels.get(p.wcid)>=level*.8);
  const reaches=new Map();
  function pursuit(here) {
    if (reaches.has(here)) return reaches.get(here);
    const close=[];
    for (const p of mobile) {
      if (Math.abs(p.z-here.z)>3 || !(distance(p,here)<=Math.min(24,doorRange[p.wcid]))) continue;
      const route=findPath(graph,here.objCellId,p.objCellId,{bodySized:true,excludeEdges:excluded});
      if (!route || route.length>9) continue;
      let length=0,prev=here;
      for (const id of route.slice(1,-1)) {
        const at=centre(graph,id);
        if (Math.abs(at.z-here.z)>3) { length=Infinity; break; }
        length+=distance(prev,at);
        prev=at;
      }
      if (length+distance(prev,p)<=32) close.push(p.guid);
    }
    reaches.set(here,close);
    return close;
  }
  const centres=new Map();
  function ahead(id) {
    if (!centres.has(id)) centres.set(id,centre(graph,id));
    return pursuit(centres.get(id));
  }
  const counts = new Map();
  function scan(id,origin,fringe=false) {
    if (!graph?.has(id)) return 0;
    const here = origin || centre(graph,id);
    const near = new Set([id]);
    for (let i = 0; i < (fringe ? 4:2); i++) for (const a of [...near]) {
      for (const b of graph.get(a)?.neighbors || []) {
        if (near.has(b) || excluded?.has(edgeKey(a,b)) ||
            (origin || fringe) && (doorCost(graph,a,b) || doorCost(graph,b,a))) continue;
        if (fringe && (!graph.get(b)?.pos || Math.abs(graph.get(b).pos.z-here.z)>3 ||
            distance(centre(graph,b),here)>24)) continue;
        near.add(b);
      }
    }
    return threats.filter(p => near.has(p.objCellId) && Math.abs(p.z-here.z) <= 3 &&
      distance(p,here) <= (fringe ? 23:13) &&
      (!fringe || (levels.get(p.wcid) ?? 0)>=level*.8)).length;
  }
  function around(id) {
    if (counts.has(id)) return counts.get(id);
    const room = graph?.get(id);
    if (!room || !threats.length) return 0;
    let n = scan(id);
    // A pair in a connected corridor can draw reinforcements from
    // beyond melee range. Count distinct, live peers through open
    // passages before committing a tired character to that approach.
    // Never use the wider radius to infer current contact.
    if (limitOverride || depleted && n>=1 && n<3) n=Math.max(n,scan(id,null,true));
    // The DAT anchor of a sloped cell is at its low end. Moving to
    // its centre can put us in sight of the group just over the crest.
    if (room.floorZMax - room.floorZMin >= 2) {
      for (const d of room.doors || []) {
        if (room.neighbors?.includes(d.other) && !excluded?.has(edgeKey(id,d.other)) &&
            Math.abs(d.bottom-room.floorZMax) <= .5) n = Math.max(n,scan(d.other));
      }
    }
    counts.set(id,n);
    return n;
  }
  // Short vestibules can put the two sides of a slope six to ten
  // cells apart. At a split between two populated floors, take a
  // second look from the flat approach. Never add map counts to the
  // observed crowd. Require live peers before deferring the crossing.
  const slopes = new Map();
  function slope(id) {
    const room = graph?.get(id);
    if (!site.floors || !room || !(room.floorZMax-room.floorZMin >= 2)) return;
    if (slopes.has(id)) return slopes.get(id);
    slopes.set(id,null);
    const here = centre(graph,id);
    const candidates = site.floors.filter(([,x,y,z,lv]) => lv >= .8*level &&
      z >= room.floorZMin-4 && z <= room.floorZMax+4 && Math.hypot(x-here.x,y-here.y) <= 18);
    if (candidates.length < 4) return;
    const near = new Map([[id,0]]);
    for (let frontier=[id],i=0; i<10 && frontier.length && near.size<128; i++) {
      const next = [];
      for (const a of frontier) for (const b of graph.get(a)?.neighbors || []) {
        if (!graph.get(b)?.pos || excluded?.has(edgeKey(a,b))) continue;
        const metres = near.get(a)+distance(centre(graph,a),centre(graph,b));
        if (metres <= 32 && metres < (near.get(b) ?? Infinity)) {
          near.set(b,metres);
          next.push(b);
        }
      }
      frontier = next;
    }
    const high = z => z >= room.floorZMax-.5;
    const low = z => z <= room.floorZMin+.5;
    const upper = candidates.filter(([cell,,,z])=>near.has(cell) && high(z));
    const lower = candidates.filter(([cell,,,z])=>near.has(cell) && low(z));
    if (upper.length<2 || lower.length<2) return;
    const seen = threats.filter(p=>near.has(p.objCellId) && (levels.get(p.wcid) ?? 0) >= .8*level &&
      Math.hypot(p.x-here.x,p.y-here.y)<=18);
    const guarded = seen.length>=3 || (seen.filter(p=>high(p.z)).length>=2 &&
      lower.filter(([cell])=>!visited?.[cell]).length>=2) || (seen.filter(p=>low(p.z)).length>=2 &&
      upper.filter(([cell])=>!visited?.[cell]).length>=2);
    const result={id,guarded,live:seen.length,upper:upper.length,lower:lower.length};
    slopes.set(id,result);
    return result;
  }
  const limit=limitOverride ?? (depleted ? 3 : 6);
  return { around, slope, present:pose=>scan(pose.objCellId,pose),
    follow:mobile?.length>=limit ? {pursuit,ahead} : undefined, limit, maximum:0, blocked:0 };
}

// A tall doorway on the ramp side can lead to a tiny ceiling cell
// whose own face is less than a metre high. Do not seek out that
// cell as a scout destination. Missing geometry alone is inconclusive.
function overhead(room) {
  return room && room.floorZMin == null && room.floorZMax == null && room.doors?.some(doorTooLow) &&
    room.doors.every(d=>d.normal && !walkableExitDoor(d));
}

export function inSection(graph,id,minZ) {
  const floor=graph?.get(id)?.floorZMin;
  return Number.isFinite(floor) && floor>=minZ;
}

function costed(graph, pose, g, excludeEdges, pressure, minZ) {
  const edgePenalty = (a,b) => doorCost(graph,a,b);
  const path = findPath(graph,pose.objCellId,g.objCellId,{ bodySized: true, excludeEdges, edgePenalty });
  if (!path || minZ!=null && !path.every(id=>inSection(graph,id,minZ))) return;
  let metres = 0, delay = 0, crowd = 0, from = pose, step, lookout;
  const follow=pressure?.follow, exposed=follow && new Set(follow.pursuit(pose));
  for (let i = 1; i < path.length; i++) {
    if (pressure) {
      const ramp = !step && !lookout && pressure.slope?.(path[i]);
      if (ramp?.guarded) {
        pressure.guarded = ramp;
        pressure.blocked++;
        return;
      }
      if (ramp) {
        const end=centre(graph,path[i]);
        for(let j=i-1; j>0; --j) {
          const spot=centre(graph,path[j]), room=graph.get(path[j]);
          if (distance(spot,end)>=7 && distance(pose,spot)>=5 && room.floorZMax-room.floorZMin<.5) {
            lookout=spot;
            break;
          }
        }
      }
      const nearby = pressure.around(path[i]);
      pressure.maximum = Math.max(nearby,pressure.maximum);
      if (nearby >= pressure.limit) {
        pressure.blocked++;
        return;
      }
      crowd = Math.max(crowd,nearby);
    }
    const p = centre(graph,path[i]);
    const gap = distance(p,from);
    delay += edgePenalty(path[i-1],path[i]);
    metres += gap;
    // Two individually tolerable pairs can converge before the next
    // assessment. Only veto a walk that brings new pursuers into range.
    // A walk away from the same group remains available.
    if (follow && metres<=32) {
      const before=exposed.size;
      for (const guid of follow.ahead(path[i])) exposed.add(guid);
      if (exposed.size>before && exposed.size>=pressure.limit) {
        pressure.pursuit=Math.max(pressure.pursuit || 0,exposed.size);
        pressure.blocked++;
        return;
      }
    }
    // Don't end a walk in a thin frame between two larger rooms.
    if (!step && i < path.length - 1 && gap >= 3 && (metres >= 14 || delay > 0) && distance(pose,p) >= 5)
      step = p;
    from = p;
  }
  metres += distance(from,g);
  return { metres, delay, step:lookout || step, lookout:!!lookout, crowd };
}

// Compare the cost of a few already eligible rooms on the loaded
// graph. A position across a floor or a wall can look close even
// when the only route goes all the way around. Keep the first choice
// unless a plain scout saves a material walk at the existing price.
export function shorterScout(graph,pose,choices,excluded,price) {
  const first=choices[0];
  if (!(price>0 && graph?.size<=384 && graph.has(pose.objCellId) &&
      first?.distance>0 && first.objCellId!==pose.objCellId && choices.length>1)) return;
  const leading=costed(graph,pose,first,excluded);
  if (!leading || !(leading.metres>=first.distance+24)) return;
  let best=first.score-price*(leading.metres+leading.delay-first.distance), winner, probes=0;
  for (const g of choices) {
    if (g===first) continue;
    if (g.score<=best || probes>=4) break;
    if (g.kind!=="scout" || g.guid || g.paidRoom || g.refuge || g.plan || g.contact || g.interaction ||
        g.objective || g.departure || g.lookForPortal || g.returnPortal || g.recheck ||
        !(g.distance>0 && g.distance+24<=leading.metres)) continue;
    probes++;
    const r=costed(graph,pose,g,excluded);
    if (!r || r.delay || !(r.metres+24<=leading.metres)) continue;
    const score=g.score-price*Math.max(0,r.metres-g.distance);
    if (!(score>best)) continue;
    best=score;
    winner={...g,roomWalk:Math.round(r.metres),roomSaving:Math.round(leading.metres-r.metres)};
  }
  return winner;
}

export function roomGoals(graph, pose, choices, run, memory, excluded, pressure) {
  // A walk can descend through a lower floor and come back up to a
  // plausible destination. Require geometry for every intermediate
  // cell and pass the same limit to the final route calculation.
  const {minZ}=run;
  if (minZ!=null && !inSection(graph,pose.objCellId,minZ)) return [];
  const eligible = choices.filter(g => g.objCellId >>> 16 === run.lb &&
    (minZ==null || Number.isFinite(g.z) && g.z>=minZ && inSection(graph,g.objCellId,minZ)) &&
    (g.kind === "scout" && !overhead(graph?.get(g.objCellId)) ||
      (g.kind === "hunt" && (g.guid || !run.cells[g.objCellId]))));
  if (!graph?.has(pose.objCellId)) return eligible.map(g => ({ ...g, dungeon: run.lb }));
  // Keep the search bounded even on several-hundred-room floors. Use
  // the original list as a fallback if the nearest pockets are sealed.
  const near = eligible.slice().sort((a,b) => a.distance - b.distance);
  const probes = new Set([...near.filter(g => g.guid).slice(0,8), ...near.slice(0,10),
    ...near.filter(g => g.kind === "hunt").slice(0,8), ...eligible.slice(0,4),
    ...near.filter(g=>g.trophy).slice(0,8)]);
  const goals = new Map();
  for (const g of probes) {
    const path = costed(graph,pose,g,excluded,pressure,minZ);
    if (!path) continue;
    const { metres, delay, step, crowd } = path;
    // A verified drop can be several hundred metres from the entrance.
    // Keep a distant source competitive with the same nearby respawns.
    // Door delay and crowd costs still apply to the whole path.
    const score = g.score + (g.guid ? 30 : 0) - (g.trophy ? .24:.65)*metres -
      .65*delay - 8 * Math.max(0,crowd-1);
    let goal = g;
    if (step && (metres > 24 || path.lookout)) {
      if (overhead(graph.get(step.objCellId))) continue;
      const key = "scout::" + step.objCellId;
      if (memory.cooldown[key] > memory.elapsed) continue;
      goal = { ...step, key, kind: "scout", distance: distance(pose,step), leadsTo: g.key,
        ...(g.trophy && {trophy:g.trophy}) };
    }
    if (!goals.has(goal.key) || goals.get(goal.key).score < score)
      goals.set(goal.key,{ ...goal, score, dungeon: run.lb, routeMetres: metres, doorPenalty: delay, crowd, minZ });
  }
  if (!goals.size && !pressure?.blocked && minZ==null)
    return eligible.filter(g => !g.trophy && !probes.has(g)).map(g => ({ ...g,dungeon:run.lb }));
  return [...goals.values()].sort((a,b) => b.score - a.score);
}
