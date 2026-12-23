// Measure static scenery in the player's private client graph. The floor of
// an EnvCell can be a storey below the stairs rendered inside it. Never use
// a model's bounding box alone to open a vertical connection.
import { buildStitchedGraphFromWasm, isDropEdge, rotateByQuat, walkableExitDoor } from "../indoor_router.js";

const STEP=.42, WIDTH=1.1, SEAM=.055;
const gap=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
const mid=(a,b)=>({x:(a.x+b.x)/2,y:(a.y+b.y)/2,z:(a.z+b.z)/2});
const same=(a,b)=>gap(a,b)<.01 && Math.abs(a.z-b.z)<.01;
const key=p=>[p.x,p.y,p.z].map(n=>Math.round(n*1000)).join(",");
const project=(p,o,d)=>(p.x-o.x)*d.x+(p.y-o.y)*d.y;

// Pair upward-facing triangles sharing a diagonal. A rectangle supplies
// evidence for the *whole* surface between opposite edges, including on
// inclined ramps. Bounding rectangles of arbitrary triangles would bridge
// holes. Edges run counterclockwise, with their normals pointing out.
function surfaces(positions,placement) {
  const halves=new Map(), patches=[];
  const vertex=i=>{
    const [x,y,z]=rotateByQuat(positions[i],positions[i+1],positions[i+2],...placement.q);
    return {x:x+placement.x,y:y+placement.y,z:z+placement.z};
  };
  for (let i=0;i+8<positions.length;i+=9) {
    const tri=[vertex(i),vertex(i+3),vertex(i+6)];
    for (let j=0;j<3;j++) {
      const a=tri[j],b=tri[(j+1)%3],c=tri[(j+2)%3];
      const w=gap(a,b),d=gap(a,c);
      if (!(Math.min(w,d)>=.26 && Math.max(w,d)>=WIDTH &&
          (b.x-a.x)*(c.y-a.y)-(c.x-a.x)*(b.y-a.y)>.9999*w*d)) continue;
      const reverse=halves.get(key(c)+"|"+key(b));
      if (!reverse) { halves.set(key(b)+"|"+key(c),a); break; }
      if (!same(mid(a,reverse),mid(b,c))) break;
      const corners=[a,b,reverse,c],edges=[];
      for (let n=0;n<4;n++) {
        const p=corners[n],q=corners[(n+1)%4],length=gap(p,q);
        if (length<WIDTH || Math.abs(p.z-q.z)>.025) continue;
        edges.push({at:mid(p,q),length,x:(q.y-p.y)/length,y:(p.x-q.x)/length});
      }
      if (edges.length>=2 && Math.abs(edges[0].at.z-edges[1].at.z)<=gap(edges[0].at,edges[1].at))
        patches.push({centre:mid(a,reverse),edges});
      if (patches.length>128) return [];
      break;
    }
  }
  return patches;
}

// Two treads must meet along a common, body-wide portion of an edge.
// Allow the small seams and height quantisation in rendered meshes.
function touches(a,b) {
  if (a.x*b.x+a.y*b.y>-.999 || Math.abs(project(b.at,a.at,a))>SEAM) return false;
  const offset=Math.abs((b.at.y-a.at.y)*a.x-(b.at.x-a.at.x)*a.y);
  // Don't join staggered strips whose centre lines would step off the side.
  return offset<=Math.min(a.length,b.length)-WIDTH;
}

function floor(room,z) {
  return Math.abs(room?.floorZMin-z)<.12 && Math.abs(room.floorZMax-z)<.12;
}

// A flight can end exactly at a wall opening. In that case line up on
// the neighbouring floor before starting the flight. An empty upper
// shaft without a supported approach is not a landing.
function landing(graph,id,edge,z,offset=1) {
  const room=graph.get(id);
  let cell=id;
  for (const door of room.doors || []) {
    if (!walkableExitDoor(door) || Math.abs(door.bottom-z)>.12 ||
        edge.x*door.normal.x+edge.y*door.normal.y<.995 ||
        Math.abs(project(door.at,edge.at,edge))>.15) continue;
    const other=graph.get(door.other);
    if (!room.neighbors.includes(door.other) || !other?.neighbors.includes(id) || !floor(other,z) ||
        !other.doors?.some(r=>r.other===id && walkableExitDoor(r) && same(r.at,door.at) &&
          Math.abs(r.bottom-z)<.12 && r.normal.x*edge.x+r.normal.y*edge.y<-.995)) return;
    cell=door.other;
    break;
  }
  if (cell===id && !floor(room,z)) return;
  return {cell,x:edge.at.x+offset*edge.x,y:edge.at.y+offset*edge.y,z,landing:true};
}

// Keep bends and changes of grade. A straight run needs only a few
// intermediate points, not a stop at every riser.
function waypoints(points) {
  const out=[points[0]];
  for (let i=1;i<points.length-1;i++) {
    const a=out.at(-1),b=points[i],c=points[i+1],length=gap(a,c);
    const t=project(b,a,{x:c.x-a.x,y:c.y-a.y})/(length*length);
    if (length<4 && t>0 && t<1 && gap(b,{x:a.x+t*(c.x-a.x),y:a.y+t*(c.y-a.y)})<.1 &&
        Math.abs(b.z-a.z-t*(c.z-a.z))<.2) continue;
    out.push(b);
  }
  return [...out,points.at(-1)];
}

function measure(graph,low,high,patches,hatch) {
  const bottom=graph.get(low).pos.z,top=graph.get(high).pos.z;
  const queue=[],seen=new Set();
  for (const patch of patches) for (const edge of patch.edges) {
    // A trim lip on the model can sit just above the floor. Keep the
    // normal riser limit between treads, including inside a narrow shaft.
    if (edge.at.z<bottom-SEAM || edge.at.z>bottom+STEP+(hatch?SEAM:0)) continue;
    const foot=landing(graph,low,edge,bottom,hatch ? .75 : 1);
    if (foot) queue.push({patch,entry:edge,points:[foot]});
  }
  let best, error=Infinity;
  for (const {patch,entry,points} of queue) {
    for (const exit of patch.edges) {
      if (entry===exit || exit.at.z<entry.at.z-SEAM || exit.at.z>top+SEAM) continue;
      const path=[...points,{...patch.centre,cell:low}];
      const remaining=Math.abs(exit.at.z-top);
      if (remaining<=STEP && remaining<error) {
        const head=landing(graph,high,exit,top);
        if (head && (!hatch || path[0].cell===low && head.cell===high &&
            path.some(p=>!p.landing && gap(p,hatch)<=WIDTH/2))) {
          best=[...path,head];
          error=remaining;
        }
      }
      for (const next of patches) {
        if (next===patch) continue;
        for (const edge of next.edges) {
          const rise=edge.at.z-exit.at.z;
          if (!seen.has(edge) && rise>=-SEAM && rise<=STEP && touches(exit,edge)) {
            seen.add(edge);
            queue.push({patch:next,entry:edge,points:path});
          }
        }
      }
    }
  }
  return best && waypoints(best);
}

function aperture(a,b,low,high) {
  const up=a.doors?.find(d=>d.other===high && d.normal.z>.99 && d.height<.05);
  const down=b.doors?.find(d=>d.other===low && d.normal.z<-.99 && d.height<.05);
  if (up && down && !up.passage && !down.passage && same(up.at,down.at) &&
      Math.abs(up.at.z-b.pos.z)<.12) return up.at;
}
// Some stairwells have a thin empty cell between two horizontal openings.
// Its centre is above the flight. Only a pair of matching openings and a
// supported upper floor can nominate it for measurement.
function opening(graph,low,high) {
  const a=graph.get(low),b=graph.get(high);
  if (!a || !b || !(b.pos.z-a.pos.z>=1) || !floor(a,a.pos.z) ||
      !b.neighbors.includes(low)) return;
  const at=aperture(a,b,low,high);
  if (!at) return;
  if (b.floorZMin==null && b.floorZMax==null && b.neighbors.length===2 &&
      !b.exits.length && b.doors.length===2) {
    const top=b.neighbors.find(id=>id!==low),room=graph.get(top);
    const cap=b.doors.find(d=>d.other===top && d.normal.z>.99 && d.height<.05);
    if (cap && cap.at.z>at.z && cap.at.z-at.z<=STEP) {
      const hatch=room?.neighbors.includes(high) && floor(room,room.pos.z) &&
        aperture(b,room,high,top);
      if (hatch && gap(at,hatch)<SEAM) return {at:hatch,top,hatch};
      return {unsupported:true};
    }
  }
  if (isDropEdge(a,b)) return {at,top:high};
}

function candidate(p) {
  const box=Array.from(p.aabbLocal || []),q=[p.qw,p.qx,p.qy,p.qz];
  if (box.length!==6 || ![...box,...q,p.x,p.y,p.z].every(Number.isFinite) ||
      Math.abs(Math.hypot(...q)-1)>.001 || Math.hypot(p.qx,p.qy)>.001 ||
      box[5]-box[2]<.5 || Math.max(box[3]-box[0],box[4]-box[1])<WIDTH) return;
  return {did:p.did,x:p.x,y:p.y,z:p.z,q,box};
}

function spans(p,bottom,at) {
  const [w,x,y,z]=p.q;
  const [u,v]=rotateByQuat(at.x-p.x,at.y-p.y,at.z-p.z,w,-x,-y,-z);
  const b=p.box;
  return u>=b[0]-SEAM && u<=b[3]+SEAM && v>=b[1]-SEAM && v<=b[4]+SEAM &&
    p.z+b[2]<=bottom+STEP && p.z+b[5]>=at.z-STEP;
}

// Bound the extra work per graph, even when a client streams a complex of
// several landblocks. Fetch sequentially and never retain wasm handles.
export async function playerGraph(cell,wasm,emit) {
  const fetchCells=wasm?.fetchEnvCellsInLandblock,fetchModel=wasm?.fetch_model_mesh;
  if (!fetchCells)
    return buildStitchedGraphFromWasm(cell,{fetchEnvCells:fetchCells});
  const parts=new Map();
  let count=0;
  const fetchEnvCells=async block=>{
    const cells=await fetchCells(block);
    for (const row of cells || []) {
      let models;
      try {
        if (!fetchModel || count>=512) break;
        models=row.takeStaticObjects?.();
        const placements=[];
        for (const model of models || []) {
          const p=candidate(model);
          if (p) { placements.push(p); if (++count>=512) break; }
        }
        if (placements.length) parts.set(row.cellId>>>0,placements);
      } catch { /* optional geometry */ }
      finally { for (const m of models || []) m.free?.(); }
    }
    return cells;
  };
  const graph=await buildStitchedGraphFromWasm(cell,{fetchEnvCells});
  if (!graph) return graph;
  const cache=new Map();
  let found=0,checks=0;
  for (const [low,a] of graph) for (const high of a.neighbors) {
    const span=opening(graph,low,high);
    if (!span) continue;
    const {at,top,hatch}=span;
    const models=span.unsupported ? [] : [...(parts.get(low)||[]),...(parts.get(high)||[])];
    if (hatch) models.push(...(parts.get(top)||[]));
    for (const p of models) {
      if (!spans(p,a.pos.z,at) || checks++>=64) continue;
      if (!cache.has(p.did)) {
        if (cache.size>=24) continue;
        let mesh;
        cache.set(p.did,null);
        try {
          mesh=await fetchModel(p.did);
          const vertices=mesh?.positions;
          if (vertices?.length<=4096*9) cache.set(p.did,vertices);
        } catch { /* the existing drop guard stays in effect */ }
        finally { mesh?.free?.(); }
      }
      const vertices=cache.get(p.did);
      if (!vertices) continue;
      const points=measure(graph,low,top,surfaces(vertices,p),hatch);
      if (!points) continue;
      const b=graph.get(high);
      a.cellId=low; b.cellId=high;
      (a.stairs??=new Map()).set(high,points);
      (b.stairs??=new Map()).set(low,points.slice().reverse());
      found++;
      break;
    }
    // A long room can put its centre far enough from the hole to look
    // like a slope. Never route through a verified shaft on that alone.
    if (span.unsupported || hatch && !a.stairs?.has(high)) {
      const b=graph.get(high);
      a.neighbors=a.neighbors.filter(id=>id!==high);
      b.neighbors=b.neighbors.filter(id=>id!==low);
    }
  }
  // Avoid routing across the empty space over the stairs via another
  // open shaft. Keep the walls with actual approach floors available.
  if (found) for (const [id,room] of graph) {
    if (!room.stairs || room.floorZMin!=null) continue;
    for (const other of room.neighbors) {
      const adj=graph.get(other);
      if (!adj || adj.floorZMin!=null || Math.abs(room.pos.z-adj.pos.z)>.12) continue;
      room.neighbors=room.neighbors.filter(n=>n!==other);
      adj.neighbors=adj.neighbors.filter(n=>n!==id);
    }
  }
  if (found) emit?.("geometry-stairs",{count:found});
  return graph;
}
