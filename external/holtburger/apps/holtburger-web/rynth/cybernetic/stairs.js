// A building can put the stair treads in its static Setup placements,
// separate from the EnvCell mesh. The room mesh alone then reports
// a vertical shaft. Recognize only the measured pair of stair flights.
import { buildStitchedGraphFromWasm } from "../indoor_router.js";

// Setup 0x020002F8 has five horizontal treads, each .5 m deep and 2 m
// wide. In local coordinates their centres run from (-1,0,-.4) to
// (1,0,1.19). Check the model bounds as well as its resource id.
const stepModel=0x020002f8;
const bounds=[-1.5,-1,-.8,1.25,1,1.19];
const close=(x,y,t=.05)=>Math.abs(x-y)<=t;
function flight(p) {
  if (p.did!==stepModel || ![p.x,p.y,p.z,p.qx,p.qy,p.qz,p.qw].every(Number.isFinite) ||
      Math.abs(p.qx)>.001 || Math.abs(p.qy)>.001 || !close(p.qw*p.qw+p.qz*p.qz,1,.001)) return;
  const box=p.aabbLocal;
  if (box?.length!==6 || !bounds.every((n,i)=>close(n,box[i],.01))) return;
  return {x:p.x,y:p.y,z:p.z,dx:1-2*p.qz*p.qz,dy:2*p.qw*p.qz};
}

function seam(a,id,up) {
  if (!a?.neighbors?.includes(id)) return;
  const doors=a.doors?.filter(d=>d.other===id);
  if (doors?.length!==1 || !close(doors[0].height,0,.01) ||
      !close(doors[0].normal?.z,up,.001)) return;
  return doors[0].at;
}

// Require a two-sided, empty connector directly between measured
// floors. Narrow the exception to that single cell. Do not unprune
// a vertical edge elsewhere in the same building.
function connect(graph,id,a,b) {
  const room=graph.get(id);
  if (!room || !close(room.floorZMin,a.z-.8) || !close(room.floorZMax,room.floorZMin) ||
      !close(b.z-a.z,2) || !close(a.dx,b.dx,.005) || !close(a.dy,b.dy,.005) ||
      !close(b.x-a.x,2.5*a.dx) || !close(b.y-a.y,2.5*a.dy)) return;
  const along=(p)=>(p.x-a.x)*a.dx+(p.y-a.y)*a.dy;
  const side=(p)=>(p.y-a.y)*a.dx-(p.x-a.x)*a.dy;
  for(const mid of room.neighbors || []) {
    const shaft=graph.get(mid);
    if (!shaft || shaft.stairs || shaft.neighbors?.length!==2 || shaft.exits?.length ||
        shaft.floorZMin!=null || shaft.floorZMax!=null) continue;
    const high=shaft.neighbors.find(x=>x!==id),upper=graph.get(high);
    if (!upper || high>>>16!==id>>>16 || mid>>>16!==id>>>16 ||
        !close(upper.floorZMin,b.z+1.19) || !close(upper.floorZMin,upper.floorZMax)) continue;
    const lo=seam(room,mid,1),hi=seam(upper,mid,-1);
    const down=seam(shaft,id,-1),up=seam(shaft,high,1);
    if (!lo || !hi || !down || !up ||
        ![lo,hi,down,up].every(p=>Math.abs(side(p))<.65 && along(p)>.6 && along(p)<2.1) ||
        !close(lo.z,down.z) || !close(hi.z,up.z) || !close(hi.z,upper.floorZMin) ||
        !(hi.z>=lo.z && hi.z-lo.z<=.65)) continue;
    const landing=side(upper.pos);
    if (!(Math.abs(landing)>=1.5 && Math.abs(landing)<=4)) continue;
    const point=(offset,cross,z)=>({x:a.x+a.dx*offset-a.dy*cross,
      y:a.y+a.dy*offset+a.dx*cross,z});
    const stairs={low:id,high,
      foot:point(-2,0,room.floorZMin),
      first:point(0,0,a.z+.4),
      top:point(3.28,0,b.z+1.19),
      landing:point(3.28,Math.sign(landing)*2,upper.floorZMin)};
    // The same two points per transition work in reverse on exit.
    // Keep the alignment on the treads instead of aiming straight at
    // the upper room centre through the side of the stairwell.
    const floorLinks=new Map([
      [id,[stairs.first,stairs.foot]],
      [high,[stairs.top,stairs.landing]]
    ]);
    graph.set(mid,{...shaft,floorZMin:room.floorZMin,floorZMax:upper.floorZMin,floorLinks});
    return true;
  }
}

export function attachStairs(graph,parts) {
  if (!graph) return 0;
  let n=0;
  for (const [id,models] of parts) {
    const flights=models.map(flight).filter(Boolean).sort((a,b)=>a.z-b.z);
    if (flights.length===2 && connect(graph,id,...flights)) n++;
  }
  return n;
}

export async function buildingGraph(cell,fetchCells,observe) {
  const parts=new Map();
  if (!fetchCells || !observe)
    return buildStitchedGraphFromWasm([cell],{fetchEnvCells:fetchCells,expand:false});
  const fetchEnvCells=async block=>{
    const cells=await fetchCells(block);
    for (const row of cells || []) {
      // These placements belong to the router's private read. Copy only
      // the candidate shapes before releasing every temporary wasm object.
      let objects;
      try {
        objects=row.takeStaticObjects?.();
        const matches=objects?.filter(p=>p.did===stepModel);
        if (matches?.length===2) parts.set(row.cellId>>>0,matches.map(p=>({
          did:p.did,x:p.x,y:p.y,z:p.z,qw:p.qw,qx:p.qx,qy:p.qy,qz:p.qz,
          aabbLocal:Array.from(p.aabbLocal)
        })));
      } catch { /* an absent static mesh cannot prove a staircase */ }
      finally { for (const p of objects || []) p.free?.(); }
    }
    return cells;
  };
  const graph=await buildStitchedGraphFromWasm([cell],{fetchEnvCells,expand:false});
  const count=attachStairs(graph,parts);
  if (count) observe("geometry-stairs",{lb:cell>>>16,count});
  return graph;
}
