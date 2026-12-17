// A building can put the stair treads in its static Setup placements,
// separate from the EnvCell mesh. The room mesh alone then reports
// a vertical shaft. Recognize the measured flights and check both seams.
import { buildStitchedGraphFromWasm } from "../indoor_router.js";

// Setup 0x020002F8 has five horizontal treads, each .5 m deep and 2 m
// wide. In local coordinates their centres run from (-1,0,-.4) to
// (1,0,1.19). Check the model bounds as well as its resource id.
const stepModel=0x020002f8;
const bounds=[-1.5,-1,-.8,1.25,1,1.19];
// The archmages' other setup climbs along local +Y. Its 1.6 m wide
// treads start at y=-1.17 and reach a flat landing at y=1.65.
const singleModel=0x020001b4;
const singleBounds=[-.8,-1.75,0,1.15,3.451,3.005];
// The two mirrored flights in the Yaraq scrivener's building turn
// on a 1.2 m platform. Their last five risers run along local +Y.
const turns=new Map([
  [0x02000340,[-1,-1,0,2.6875,3.5,3.6]],
  [0x02000341,[-2.6875,-1,0,1,3.5,3.6]]
]);
const close=(x,y,t=.05)=>Number.isFinite(x) && Number.isFinite(y) && Math.abs(x-y)<=t;
function flight(p,model,shape) {
  if (p.did!==model || ![p.x,p.y,p.z,p.qx,p.qy,p.qz,p.qw].every(Number.isFinite) ||
      Math.abs(p.qx)>.001 || Math.abs(p.qy)>.001 || !close(p.qw*p.qw+p.qz*p.qz,1,.001)) return;
  const box=p.aabbLocal;
  if (box?.length!==6 || !shape.every((n,i)=>close(n,box[i],.01))) return;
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
    if (!shaft || shaft.floorLinks || shaft.neighbors?.length!==2 || shaft.exits?.length ||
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

function singleFlight(graph,id,a) {
  const room=graph.get(id);
  if (!a || !room || !close(room.floorZMin,a.z) || !close(room.floorZMax,room.floorZMin)) return;
  const localX=p=>(p.x-a.x)*a.dx+(p.y-a.y)*a.dy;
  const localY=p=>(p.y-a.y)*a.dx-(p.x-a.x)*a.dy;
  const onFloor=p=>p && localX(p)>=3 && localX(p)<=5 && close(localY(p),1.25,.15);
  if (!onFloor(room.pos)) return;
  for (const mid of room.neighbors || []) {
    const shaft=graph.get(mid);
    if (!shaft || shaft.floorLinks || shaft.neighbors?.length!==2 || shaft.exits?.length ||
        shaft.floorZMin!=null || shaft.floorZMax!=null) continue;
    const high=shaft.neighbors.find(x=>x!==id), upper=graph.get(high);
    if (!onFloor(upper?.pos) || high>>>16!==id>>>16 || mid>>>16!==id>>>16 ||
        !close(upper.floorZMin,a.z+3) || !close(upper.floorZMin,upper.floorZMax)) continue;
    const at=(p,z)=>p && close(localX(p),0) && close(localY(p),1.05) && close(p.z,a.z+z);
    if (!(at(seam(room,mid,1),2.8) && at(seam(shaft,id,-1),2.8) &&
        at(seam(upper,mid,-1),3) && at(seam(shaft,high,1),3))) continue;
    // Approach the first tread from below the end post. Leave at the
    // side of the landing once the feet are above the last riser.
    const point=(x,y,z)=>({x:a.x+a.dx*x-a.dy*y,y:a.y+a.dy*x+a.dx*y,z});
    const floorLinks=new Map([
      [id,[point(0,.33,a.z+1.505),point(0,-2.35,room.floorZMin)]],
      [high,[point(0,2.65,upper.floorZMin),point(2.1,2.65,upper.floorZMin)]]
    ]);
    graph.set(mid,{...shaft,floorZMin:room.floorZMin,floorZMax:upper.floorZMin,floorLinks});
    return true;
  }
}

function turningFlight(graph,id,model) {
  const shape=turns.get(model.did),a=shape && flight(model,model.did,shape);
  if (!a) return;
  const sign=model.did===0x02000340 ? 1 : -1;
  const point=(x,y,z)=>({x:a.x+a.dx*sign*x-a.dy*y,y:a.y+a.dy*sign*x+a.dx*y,z:a.z+z});
  // All four openings are upright. The lower three are drawn below
  // the treads. Check each face on both sides before using the setup.
  function through(from,x,y,z,nx,ny) {
    const p=point(x,y,z),src=graph.get(from);
    const match=(d,side)=>d?.at && close(d.at.x,p.x) && close(d.at.y,p.y) &&
      close(d.bottom,p.z) && close(d.height,z ? 2.8:4) && close(d.normal?.z,0,.01) &&
      close(d.normal.x,side*(a.dx*sign*nx-a.dy*ny),.01) &&
      close(d.normal.y,side*(a.dy*sign*nx+a.dx*ny),.01);
    const doors=src?.doors?.filter(d=>match(d,1));
    if (doors?.length!==1 || src.exits?.length || src.neighbors?.length!==2 || src.floorLinks) return;
    const to=doors[0].other,dest=graph.get(to);
    if (to>>>16!==id>>>16 || !src.neighbors.includes(to) || !dest?.neighbors?.includes(from) ||
        src.doors.filter(d=>d.other===to).length!==1 ||
        dest.doors?.filter(d=>d.other===from).length!==1 ||
        !match(dest.doors.find(d=>d.other===from),-1) ||
        !close(dest.floorZMin,p.z) || !close(dest.floorZMax,p.z)) return;
    return to;
  }
  const foot=through(id,1,0,0,1,0),bend=through(id,0,0,0,-Math.SQRT1_2,Math.SQRT1_2);
  const rise=bend && through(bend,0,1,0,0,1),top=rise && through(rise,0,3.5,3.2,0,1);
  if (!foot || !top || new Set([foot,id,bend,rise,top]).size!==5 ||
      !close(graph.get(id).floorZMin,a.z) || !close(graph.get(id).floorZMax,a.z)) return;
  const link=(from,to,start,end,first=from)=>{
    const room=graph.get(from);
    (room.floorLinks??=new Map()).set(to,[{...start,cell:first},{...end,cell:to}]);
  };
  // Both lower waypoints lie below the seam in the foot cell.
  link(id,foot,point(1.75,0,.8),point(2.95,0,0),foot);
  link(id,bend,point(.6,0,1.2),point(0,.25,1.2));
  link(bend,rise,point(0,.9,1.2),point(0,1.75,2));
  link(rise,top,point(0,2.75,2.8),point(0,3.63,3.2));
  graph.get(rise).floorZMax=graph.get(top).floorZMin;
  return true;
}

export function attachStairs(graph,parts) {
  if (!graph) return 0;
  let n=0;
  for (const [id,models] of parts) {
    if (models.length===1 && (turningFlight(graph,id,models[0]) ||
        singleFlight(graph,id,flight(models[0],singleModel,singleBounds)))) {
      n++;
      continue;
    }
    const flights=models.map(p=>flight(p,stepModel,bounds)).filter(Boolean).sort((a,b)=>a.z-b.z);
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
        const matches=objects?.filter(p=>p.did===stepModel || p.did===singleModel || turns.has(p.did));
        if (matches?.length===2 || matches?.length===1 && matches[0].did!==stepModel)
          parts.set(row.cellId>>>0,matches.map(p=>({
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
