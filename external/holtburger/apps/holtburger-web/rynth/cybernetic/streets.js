// Residents of a walled town may be close across a wall but a long walk
// through the gates. The live collision preview can miss distant buildings.
// Use the same DAT placements as the scene, even with rendering disabled.
import { isEnvCellId, worldX, worldY, worldToOutdoorCell } from "../nav_frame.js";
import { steepTerrain, crossesWall } from "./terrain.js";
import { doorWalls } from "./doors.js";
import { platformFlight } from "./player_stairs.js";
import { MinHeap } from "../indoor_router.js";
import { STREET_AIM_M } from "../router.js";
import { openSea, crossesSea } from "../../app/terrain_water.js";

// Cut the triangle soup at torso height relative to the building origin.
// Projecting all triangles would close archways with their own lintels.
function slice(positions, walls) {
  for (let i = 0; i + 8 < positions.length; i += 9) {
    const segment = [];
    for (let j = 0; j < 9; j += 3) {
      const a = i + j, b = i + ((j + 3) % 9);
      const z = positions[a + 2], next = positions[b + 2];
      if ((z <= 1) === (next <= 1)) continue;
      const t = (1 - z) / (next - z);
      segment.push([positions[a] + t * (positions[b] - positions[a]),
        positions[a + 1] + t * (positions[b + 1] - positions[a + 1])]);
    }
    if (segment.length === 2) walls.push(segment);
  }
}

async function modelWalls(wasm, modelId) {
  const building = await wasm.fetchBuildingPlacement(modelId, false);
  let meshes;
  try { meshes = building.takePartMeshes(); }
  finally { building.free(); }
  const walls = [];
  try {
    for (const [partIndex,mesh] of meshes.entries()) {
      const segments = [];
      const vertices=mesh.positions;
      slice(vertices, segments);
      const flight=meshes.length===1 && segments.length && platformFlight(vertices);
      for (const line of segments) walls.push({ line, partIndex, flight });
    }
  } finally {
    for (const mesh of meshes) mesh.free();
  }
  return walls;
}

export async function blockWalls(wasm, block) {
  const base = (block << 16) >>> 0;
  const all = await wasm.fetch_landblock_objects(new Uint32Array([base | 0xfffe]), false);
  let buildings;
  try {
    buildings = all.filter(p => p.isBuilding && Math.abs(p.qx) < .01 && Math.abs(p.qy) < .01)
      .map(p => ({ id: p.modelId, x: worldX(base, p.x), y: worldY(base, p.y), z: p.z,
        cos: 1 - 2 * p.qz * p.qz, sin: 2 * p.qw * p.qz }));
  } finally {
    for (const p of all) p.free();
  }
  const models = new Map(), walls = [];
  for (const { id, x, y, z, cos, sin } of buildings) {
    if (!models.has(id)) models.set(id, await modelWalls(wasm, id));
    const parts = new Map();
    for (const { line, partIndex, flight } of models.get(id)) {
      const segment = line.map(([a, b]) => [x + a * cos - b * sin, y + b * cos + a * sin]);
      if (!parts.has(partIndex)) {
        const part={landblockId:base,modelId:id,originX:x,originY:y,z,partIndex};
        if (flight && Math.abs(cos*cos+sin*sin-1)<.001) {
          const {x:a,y:b,dx,dy}=flight;
          part.flight={...flight,x:x+a*cos-b*sin,y:y+b*cos+a*sin,
            dx:dx*cos-dy*sin,dy:dx*sin+dy*cos};
        }
        parts.set(partIndex,part);
      }
      segment.part = parts.get(partIndex);
      walls.push(segment);
    }
  }
  return walls;
}

// A row spans the whole world even at half-metre spacing.
const stride = 131072;
const key = (x, y) => x + stride * y;

function obstacles(walls, grid, step) {
  const blocked = new Set();
  const radius = step<1 ? .75 : step===1 ? 1.35 : 3.2;
  const reach=step<1 ? 2 : 1;
  for (const [[a, b], [c, d]] of walls) {
    const size = Math.max(1, Math.ceil(Math.hypot(c - a, d - b) / .5));
    for (let i = 0; i <= size; ++i) {
      const x = a + (c - a) * i / size, y = b + (d - b) * i / size;
      const u = grid(x), v = grid(y);
      for (let j = u - reach; j <= u + reach; j++) for (let k = v - reach; k <= v + reach; k++)
        if ((j * step - x) ** 2 + (k * step - y) ** 2 < radius ** 2) blocked.add(key(j, k));
    }
  }
  return blocked;
}

// The way to a gate can take us out of the block and back into it.
// Include one neighbour along an axis if an endpoint is near a seam.
function axis(a, b) {
  let lo = Math.floor(Math.min(a, b) / 192), hi = Math.floor(Math.max(a, b) / 192);
  if (lo === hi && Math.min(a, b) - lo * 192 < 48 && lo > 0) lo--;
  else if (lo === hi && (hi + 1) * 192 - Math.max(a, b) < 48 && hi < 255) hi++;
  return [lo, hi];
}

function bounds(pose, target) {
  const x = worldX(pose.objCellId, pose.x), y = worldY(pose.objCellId, pose.y);
  const tx = worldX(target.lb, target.x), ty = worldY(target.lb, target.y);
  return { x, y, tx, ty, xs: axis(x, tx), ys: axis(y, ty) };
}

// Never search beyond the rectangle of loaded landblocks. The outdoor
// approach and the final few metres at the door are separate problems.
// A synthetic intermediate step may land inside a building. In that
// mode include the selected endpoint in the result so the caller can
// verify arrival there and replan toward the unchanged destination.
export function streetPlan(walls, pose, target, terrain, doors, intermediate = false, session, inward) {
  const area = bounds(pose,target);
  const { x, y, tx, ty, xs, ys } = area;
  if (xs[1] - xs[0] > 1 || ys[1] - ys[0] > 1) return null;
  const view = doorWalls(walls,doors);
  const regular = gridRoute(4,area,view,pose,target,terrain,intermediate,session);
  // The narrowest gap can be half a town away from either endpoint.
  // Retry with one-metre spacing before a direct preview walks us
  // into that wall. Stay in the four resident blocks and preserve the
  // exact solid checks. Only synthetic steps may move.
  if (regular || !walls.length) return regular;
  if (Math.hypot(tx-x,ty-y)<=(intermediate ? 96 : 192)) {
    const fine=gridRoute(1,area,view,pose,target,terrain,intermediate,session);
    if (fine) return fine;
  }
  if (intermediate) return null;
  // A narrow inset entrance can fall between coarse grid points. The
  // fine search cannot see a distant gate in the perimeter wall. Use
  // the real doorway normal to join the two searches on the street.
  if (!inward?.doorway || !isEnvCellId(inward.lb) || Math.abs(inward.z-target.z)>1) return null;
  const dx=tx-worldX(inward.lb,inward.x),dy=ty-worldY(inward.lb,inward.y),len=Math.hypot(dx,dy);
  if (!(len>=.2 && len<=6)) return null;
  for (const d of [3,6,9]) {
    const wx=tx+dx*d/len,wy=ty+dy*d/len;
    if (wx<xs[0]*192 || wx>=(xs[1]+1)*192 || wy<ys[0]*192 || wy>=(ys[1]+1)*192 ||
        openSea(session,wx,wy) || steepTerrain(terrain)(wx,wy)) continue;
    const height=terrain?.(wx,wy);
    const start={...worldToOutdoorCell(wx,wy,Number.isFinite(height)?height:target.z),arriveM:.55};
    const inner={...area,x:wx,y:wy}, point={...start,objCellId:start.lb};
    // A frame narrower than two clearance radii can still admit the
    // normal straight walking line. Never round away a solid crossing.
    const near=gridRoute(1,inner,view,point,target,terrain,false,session) ??
      (d<=4 && !crossesWall(wx,wy,tx-wx,ty-wy,view.solid) &&
        gridRoute(4,inner,view,point,target,terrain,false,session));
    if (!near) continue;
    const far=gridRoute(4,{...area,tx:wx,ty:wy},view,pose,start,terrain,false,session);
    if (far) return [...far,start,...near];
  }
  return null;
}

// A corner can leave the player inside the one-metre grid's clearance
// margin. Test the actual cylinder from that pose to an unblocked cell.
// For two non-intersecting segments the closest pair contains an endpoint.
function clearDeparture(a,b,near,radius=.5) {
  function distance2([x,y],[u,v],[s,t]) {
    const dx=s-u, dy=t-v;
    const f=Math.min(1,Math.max(0,((x-u)*dx+(y-v)*dy)/(dx*dx+dy*dy || 1)));
    return (x-u-f*dx)**2+(y-v-f*dy)**2;
  }
  if (crossesWall(a[0],a[1],b[0]-a[0],b[1]-a[1],near)) return false;
  for (const [p,q] of near) {
    // A server correction may already have left us within half a metre.
    // Never reduce the existing separation from that part of the wall.
    const margin=Math.min(radius**2,distance2(a,p,q));
    if (radius>.5 && margin<.5**2) return false;
    if (!margin || distance2(b,p,q)<margin || distance2(p,a,b)<margin || distance2(q,a,b)<margin)
      return false;
  }
  return true;
}

// A horizontal cut can close the front of a raised platform through
// the middle of its steps. Reach the foot by ordinary streets. Only a
// measured stair and its supported landing can cross that part's cut.
export function platformApproach(walls,pose,target,terrain,session) {
  if (!terrain || !pose?.objCellId || pose.cellResolved===false || !target?.lb ||
      isEnvCellId(pose.objCellId) || isEnvCellId(target.lb)) return;
  const {x,y,tx,ty}=bounds(pose,target);
  if (!(Math.hypot(tx-x,ty-y)<=96 && Math.abs(terrain(x,y)-pose.z)<.5)) return;
  const checked=new Set();
  for (const {part} of walls) {
    const f=part?.flight;
    if (!f || checked.has(part)) continue;
    checked.add(part);
    const top=part.z+f.height;
    const along=(a,b)=>(a-f.x)*f.dx+(b-f.y)*f.dy;
    const across=(a,b)=>(b-f.y)*f.dx-(a-f.x)*f.dy;
    const at=(d,v=0)=>[f.x+d*f.dx-v*f.dy,f.y+d*f.dy+v*f.dx];
    const depth=along(tx,ty);
    if (!(Math.abs(top-target.z)<=.15 && Math.abs(across(tx,ty))<=1.2 &&
        depth>=f.deck+3 && depth<=f.end-1 && Math.abs(terrain(tx,ty)-part.z)<.15)) continue;
    // Allow for the client's stopping distance and the player's radius.
    // A different part crossing the walking strip still blocks the path.
    if (walls.some(w=>w.part!==part && !w.every(p=>along(...p)<-5.4) &&
        !w.every(p=>along(...p)>depth+1) && !w.every(p=>across(...p)>f.band) &&
        !w.every(p=>across(...p)<-f.band))) continue;
    const [a,b]=at(-3.5);
    if (crossesSea(session,a,b,tx,ty)) continue;
    let clear=true;
    for (let i=-10;i<=2*(depth+1);i++) for (const v of [-f.band,0,f.band]) {
      const h=terrain(...at(i/2,v));
      if (!(Number.isFinite(h) && (i>0 ? h<=part.z+.1 : Math.abs(h-part.z)<.1))) clear=false;
    }
    if (!clear) continue;
    // Include the lower treads below torso height in the approach.
    const side=f.width/2, left=at(0,-side), right=at(0,side);
    const closed=[...walls,[left,right],[left,at(f.deck,-side)],[right,at(f.deck,side)]];
    const foot={...worldToOutdoorCell(a,b,part.z),arriveM:1.3,localStep:true};
    const route=streetPlan(closed,pose,foot,terrain,[],false,session);
    if (!route || route.length>6) continue;
    let u=x,v=y,walk=0;
    const grade=terrainGrade(terrain,steepTerrain(terrain));
    for (const step of [...route,foot]) {
      const i=worldX(step.lb,step.x), j=worldY(step.lb,step.y);
      walk+=Math.hypot(i-u,j-v);
      if (walk>144 || !grade(u,v,i,j) || !clearDeparture([u,v],[i,j],closed)) clear=false;
      u=i;v=j;
    }
    if (!clear) continue;
    const landing={...worldToOutdoorCell(...at(f.deck+2),top),arriveM:1.3,localStep:true,stair:true};
    return [...route,foot,landing];
  }
}

const STREET_ARRIVAL_M=1.2;

function gridRoute(step,area,{ solid,gates },pose,target,terrain,intermediate,session,grade) {
  const { x, y, tx, ty, xs, ys } = area;
  const grid = x => Math.round(x / step);
  const xy = n => [(n % stride) * step, Math.floor(n / stride) * step];
  const start = key(grid(x), grid(y)), end = key(grid(tx), grid(ty));
  const blocked = obstacles(solid,grid,step);
  const narrow=step<1, fine=step<=1;
  const pinned = step===1 && blocked.has(start) &&
    [start-1,start+1,start-stride,start+stride].every(p=>blocked.has(p));
  // Leave the usual 14 m search margin beyond a possible 8 m backout.
  const margin = fine ? (pinned ? 22 : 14) : Infinity;
  const left = Math.max(xs[0] * 192,Math.min(x,tx)-margin)/step;
  const right = Math.min((xs[1]+1) * 192,Math.max(x,tx)+margin)/step;
  const bottom = Math.max(ys[0] * 192,Math.min(y,ty)-margin)/step;
  const top = Math.min((ys[1]+1) * 192,Math.max(y,ty)+margin)/step;
  // Removing endpoint clearance must never let a path pass through
  // the wall inside the same rounded tile. Check the actual segment.
  const exact = fine || blocked.has(start) || blocked.has(end);
  const departures = new Set();
  const toll = ([a,b],[c,d]) => {
    let cost = 0;
    for (const { door, lines } of gates.values())
      if (crossesWall(a,b,c-a,d-b,lines)) cost += door.cost;
    return cost;
  };
  // The actual start is occupied by us, and the tested street-side
  // waypoint can lie inside the clearance margin of the doorway.
  blocked.delete(start);
  if (!intermediate) blocked.delete(end);
  const steep = steepTerrain(terrain);
  const obstructed = (i,j) => {
    const id = key(i,j);
    return blocked.has(id) || openSea(session,i * step,j * step) ||
      (id !== start && (intermediate || id !== end) && steep(i * step, j * step));
  };
  function clear([a, b], [c, d]) {
    if (crossesSea(session,a,b,c,d) || exact && crossesWall(a,b,c-a,d-b,solid)) return false;
    if (pinned && a===x && b===y && Number.isInteger(c) && Number.isInteger(d) && departures.has(key(c,d))) return true;
    const n = Math.ceil(Math.hypot(c - a, d - b)/Math.min(1,step));
    let u = grid(a), v = grid(b);
    for (let i = 1; i <= n; i++) {
      const j = grid(a + (c - a) * i / n), k = grid(b + (d - b) * i / n);
      if (obstructed(j, k) || obstructed(u, k) || obstructed(j, v)) return false;
      u = j;
      v = k;
    }
    if (narrow && !clearDeparture([a,b],[c,d],solid,.75)) return false;
    return !grade || grade(a,b,c,d);
  }
  if (clear([x, y], [tx, ty]) && !toll([x,y],[tx,ty])) return intermediate ? [target] : [];
  if (start === end) return null;
  // A* over four-way movement with a Manhattan lower bound. String
  // pulling below recovers diagonal walks without cutting corners.
  // From a broad street, search out of the confined doorway first.
  // Keep the same grid, budget and forward checks on every walked leg.
  const backward=narrow && !intermediate && !grade && !gates.size &&
    (right-left)*(top-bottom)>12288;
  const origin=backward?end:start, finish=backward?start:end;
  const gx=grid(backward ? x : tx), gy=grid(backward ? y : ty);
  const queue = new MinHeap(), prev = new Map([[origin, null]]);
  const costs = new Map([[origin,0]]), closed = new Set();
  let alternative, best = Infinity;
  queue.push(origin,0);
  if (pinned) {
    // Seed only the first edge. All subsequent legs use the normal
    // clearance, sea, slope and gate rules. Don't bypass a door.
    const near=solid.filter(([[a,b],[c,d]])=>Math.max(a,c)>=x-9 && Math.min(a,c)<=x+9 &&
      Math.max(b,d)>=y-9 && Math.min(b,d)<=y+9);
    for (let u=Math.ceil(x-8);u<=x+8;u++) for (let v=Math.ceil(y-8);v<=y+8;v++) {
      const id=key(u,v), cost=Math.hypot(u-x,v-y);
      if (id===start || id===end || cost>8 || u<=left || u>=right || v<=bottom || v>=top ||
          obstructed(u,v) || crossesSea(session,x,y,u,v) || toll([x,y],[u,v]) ||
          !clearDeparture([x,y],[u,v],near)) continue;
      const steps=Math.ceil(cost*2);
      let safe=true;
      for (let i=1;i<steps && safe;i++) safe=!steep(x+(u-x)*i/steps,y+(v-y)*i/steps);
      if (!safe) continue;
      departures.add(id);
      prev.set(id,start);
      costs.set(id,cost);
      queue.push(id,cost+Math.abs(u-grid(tx))+Math.abs(v-grid(ty)));
    }
  }
  while (queue.size) {
    const p = queue.pop();
    if (p === finish) break;
    if (closed.has(p)) continue;
    if (narrow && closed.size>=12288) return null;
    if (grade && closed.size>=512) {
      if (intermediate && alternative!=null) break;
      return null;
    }
    closed.add(p);
    if (intermediate) {
      // Prefer staying close to the intended bearing, with a small
      // travel penalty. A short dead end is no substitute for progress.
      const [u,v] = xy(p), miss = Math.hypot(u - tx,v - ty);
      const score = miss + costs.get(p) / 4;
      if (miss <= 24 && miss < Math.hypot(x - tx,y - ty) / 2 && score < best) {
        best = score;
        alternative = p;
      }
      if (costs.get(p) > 144) continue;
    }
    for (const q of [p + 1, p - 1, p + stride, p - stride]) {
      if (closed.has(q)) continue;
      const j = q % stride, k = Math.floor(q / stride);
      if (j <= left || j >= right || k <= bottom || k >= top) continue;
      const cost = costs.get(p) + step + (gates.size ? toll(xy(p),xy(q)) : 0);
      if (cost >= (costs.get(q) ?? Infinity)) continue;
      if (obstructed(j, k)) continue;
      if (grade && (cost>160 || !grade(...xy(p),...xy(q)))) continue;
      prev.set(q, p);
      costs.set(q,cost);
      queue.push(q, cost + step * (Math.abs(j - gx) + Math.abs(k - gy)));
    }
  }
  const stop = prev.has(finish) ? finish : alternative;
  if (stop == null) return null;
  const path = [backward ? [x,y] : stop === end ? [tx,ty] : xy(stop)];
  for (let p = prev.get(stop); p !== origin; p = prev.get(p)) path.push(xy(p));
  path.push(backward ? [tx,ty] : [x,y]);
  if (backward) path.reverse();
  const legs = [];
  for (let i = path.length - 1; i > 0;) {
    let j = Math.max(0, i - 64);
    // Keep a paid crossing as an explicit grid step. A smoothed
    // shortcut must never silently add a new closed door.
    while (j < i && (!clear(path[i], path[j]) || (j+1 < i && toll(path[i], path[j])))) j++;
    if (j === i) return null;
    // Simplify before splitting long walks. Truncating a grid path
    // first can turn even a clear diagonal into a pair of right angles.
    const [a, b] = path[i], dx = path[j][0] - a, dy = path[j][1] - b;
    const n = Math.ceil(Math.hypot(dx, dy) / 40);
    for (let k = 1; k <= n; k++) {
      if (!j && k === n) break; // caller owns the final doorway leg
      const wx = a + k * dx / n, wy = b + k * dy / n;
      const z = terrain?.(wx, wy);
      legs.push({ ...worldToOutdoorCell(wx, wy, Number.isFinite(z) ? z : pose.z),
        arriveM: narrow ? .24 : fine ? .55 : STREET_ARRIVAL_M,
        ...(narrow && {streetCorner:true,localStep:true}) });
    }
    i = j;
  }
  if (intermediate) {
    const [a,b] = path[0], z = terrain?.(a,b);
    legs.push(stop === end ? target :
      { ...worldToOutdoorCell(a,b,Number.isFinite(z) ? z : pose.z), arriveM: target.arriveM });
  }
  return legs;
}

// Check the actual grade between grid points, including the first
// and last fractions of a cell. An unloaded strip cannot approve a turn.
function terrainGrade(height,steep,margin=0) {
  return (u,v,a,b)=>{
    const dx=a-u, dy=b-v;
    const d=Math.hypot(dx,dy);
    const sideX=d?dy*margin/d:0, sideY=d?-dx*margin/d:0;
    // Grid rounding can miss a cliff edge or an unloaded strip.
    const n=Math.ceil(d);
    let z=height(u,v);
    for (let i=1;i<=n;i++) {
      const p=u+dx*i/n,q=v+dy*i/n,h=height(p,q);
      if (steep(p,q) || !(Math.abs(h-z)<=1.13*d/n)) return false;
      if (margin && (steep(p+sideX,q+sideY) || steep(p-sideX,q-sideY))) return false;
      z=h;
    }
    return true;
  };
}

// Each 24 m cell has two possible diagonals. Divide it into four
// sectors from the centre to the edges. A sector lies on one floor
// plane in either split. Its neighbours are the two sides and the
// matching sector across its edge. No corner contacts are needed.
function ridgePath(x,y,session,steep,unseen,avoid,skirt,barriers) {
  const i=Math.floor(x/192),j=Math.floor(y/192),targets=[];
  if (!skirt) for(let a=i-1;a<=i+1;a++) for(let b=j-1;b<=j+1;b++) {
    if (a>=0 && a<255 && b>=0 && b<255 && unseen(a*256+b) &&
        !openSea(session,a*192+96,b*192+96)) targets.push([a*192+96,b*192+96]);
  }
  if (!skirt && (!targets.length || unseen(i*256+j))) return;
  // A* to unseen ground or a clearer approach. At most 9 * 8 * 8 * 4
  // sectors. Both distance estimates are lower bounds.
  const dx=[1,0,-1,0],dy=[0,1,0,-1],costs=new Map(),queue=new MinHeap();
  function add(u,v,k,prev) {
    const a=Math.floor(u/192),b=Math.floor(v/192);
    if (a<0 || b<0 || a>=255 || b>=255 || Math.abs(i-a)>1 || Math.abs(j-b)>1) return;
    const tx=u+8*dx[k],ty=v+8*dy[k],key=(49152*u+v)*4+k;
    const cost=prev ? prev.cost+Math.hypot(tx-prev.x,ty-prev.y) : Math.hypot(tx-x,ty-y);
    if (cost>(skirt?240:768) || cost>=(costs.get(key) ?? Infinity)) return;
    if (skirt) {
      const fromX=prev?.x ?? x, fromY=prev?.y ?? y;
      if (skirt.blocked(fromX,fromY,tx,ty) ||
          crossesWall(fromX,fromY,tx-fromX,ty-fromY,barriers)) return;
    }
    if (openSea(session,tx,ty) || steep(tx,ty) ||
        avoid.some(([p,q])=>(tx-p)**2+(ty-q)**2<48**2)) {costs.set(key,-1);return;}
    let gap=skirt ? skirt.remaining(tx,ty) : Infinity;
    for (const [p,q] of targets)
      gap=Math.min(gap,Math.max(0,Math.abs(tx-p)-96,Math.abs(ty-q)-96));
    costs.set(key,cost);
    queue.push({x:tx,y:ty,key,u,v,k,cost,prev},cost+gap);
  }
  const a=24*Math.floor(x/24)+12,b=24*Math.floor(y/24)+12;
  if (skirt) {
    // The centroid on our own side of a cell can lie inside a
    // warning radius. Compare short, reachable starts on either side.
    for (let u=a-24;u<=a+24;u+=24) for (let v=b-24;v<=b+24;v+=24)
      for (let k=0;k<4;k++) if (Math.hypot(u+8*dx[k]-x,v+8*dy[k]-y)<=18) add(u,v,k);
  } else add(a,b,Math.abs(x-a)>Math.abs(y-b) ? (x>a?0:2) : (y>b?1:3));
  const route=(p,block)=>{
    const path=[];
    for (let r=p;r;r=r.prev) path.push([r.x,r.y]);
    return {path:path.reverse(),block};
  };
  let alternate;
  while (queue.size) {
    const p=queue.pop();
    if (costs.get(p.key)!==p.cost) continue;
    const {u,v,k}=p,block=Math.floor(u/192)*256+Math.floor(v/192);
    if (!skirt && unseen(block)) return route(p,block);
    if (skirt && skirt.past(p.x,p.y)) {
      const gap=skirt.remaining(p.x,p.y);
      if (!gap) return route(p,block);
      // Keep one clear landing within a short stride of the goal.
      // Do not enlarge the search or spend another turn looking.
      if (!alternate || gap<alternate.gap) alternate={p,block,gap};
    }
    add(u,v,(k+1)%4,p);
    add(u,v,(k+3)%4,p);
    add(u+24*dx[k],v+24*dy[k],(k+2)%4,p);
  }
  if (alternate) return route(alternate.p,alternate.block);
}

// A local route only proposes one scout step at a time. Each proposal
// needs fresh terrain, current wall clearance and the caller's checks.
export function ridgeSurvey() {
  let trial,next=0;
  return (pose,now,since,session,walls,unseen,avoid,stuck,skirt)=>{
    if (pose?.cellResolved!==true || !pose.objCellId || isEnvCellId(pose.objCellId) ||
        typeof session?.terrainHeightAt!=="function" || !(since>=0 && since<=now)) return;
    const x=worldX(pose.objCellId,pose.x),y=worldY(pose.objCellId,pose.y);
    if (!(x>=0 && y>=0 && x<255*192 && y<255*192)) return;
    if (trial && (!trial.path.length || trial.start<since || trial.at>now || now-trial.at>15000 ||
        now-trial.start>=(skirt?45000:120000) || trial.skirt?.key!==skirt?.key ||
        !skirt && !unseen(trial.block))) trial=undefined;
    if (!trial && (now<next || !stuck || avoid.length>16)) return;
    const height=(u,v)=>{
      const z=session.terrainHeightAt(u,v);
      return Number.isFinite(z)?z:NaN;
    };
    const steep=steepTerrain(height,true);
    if (!(Math.abs(height(x,y)-pose.z)<=1) || steep(x,y)) return;
    if (!trial) {
      // A route through a wall can monopolize the whole stall window.
      // Include nearby faces in the search and bound the work in dense
      // scenes. Every proposed stride still checks the entire live slice.
      next=now+(skirt?15000:60000);
      const barriers=[];
      if (skirt) for (const wall of walls) {
        const [[a,b],[c,d]]=wall;
        if (Math.max(a,c)<x-96 || Math.min(a,c)>x+96 ||
            Math.max(b,d)<y-96 || Math.min(b,d)>y+96) continue;
        barriers.push(wall);
        if (barriers.length>=256) break;
      }
      const route=ridgePath(x,y,session,steep,unseen,avoid,skirt,barriers);
      if (!route) return;
      trial={...route,start:now,at:now,skirt};
    }
    const {path,block}=trial;
    const grade=terrainGrade(height,steep,.75);
    const gap=([u,v])=>Math.hypot(u-x,v-y);
    // A fresh motion sample has to reach the last turn. Reset on a
    // diversion, a stalled walk or a missing strip of terrain.
    if (trial.aim && gap(trial.aim)>4) {trial=undefined;return;}
    for(let i=Math.min(10,path.length-1);i>=0;i--) {
      const [u,v]=path[i],d=gap(path[i]);
      if (!(d>=6 && d<=48) || skirt?.blocked(x,y,u,v) || crossesSea(session,x,y,u,v) ||
          !grade(x,y,u,v) || crossesWall(x,y,u-x,v-y,walls)) continue;
      const {lb:objCellId,...point}=worldToOutdoorCell(u,v,height(u,v));
      trial.at=now;
      trial.aim=path[i];
      path.splice(0,i+1);
      return {point:{...point,objCellId,bearing:Math.atan2(v-y,u-x)},block,left:path.length};
    }
    trial=undefined;
  };
}

// After circling on a distant approach, use a short, local search to
// see around a slope. Only its first turn is a candidate. Never send
// the remaining route to the walker or infer anything at the far end.
export function ridgeStep(pose,lead,session,walls=[]) {
  if (typeof session?.terrainHeightAt!=="function" || !pose?.objCellId ||
      pose.cellResolved===false || isEnvCellId(pose.objCellId)) return;
  const x=worldX(pose.objCellId,pose.x),y=worldY(pose.objCellId,pose.y);
  const dx=lead.x-x,dy=lead.y-y,d=Math.hypot(dx,dy);
  if (!(d>144 && Number.isFinite(d))) return;
  const height=(u,v)=>session.terrainHeightAt(u,v);
  if (!(Math.abs(height(x,y)-pose.z)<1.5)) return;
  const steep=steepTerrain(height);
  let ridge=false;
  for(let m=2;m<=54;m+=2) {
    if(steep(x+dx*m/d,y+dy*m/d)){ridge=true;break;}
  }
  if(!ridge)return;
  const tx=x+72*dx/d,ty=y+72*dy/d;
  if(Math.min(tx,ty)<0 || Math.max(tx,ty)>=255*192)return;
  const target=worldToOutdoorCell(tx,ty,height(tx,ty));
  const grade=terrainGrade(height,steep);
  const via=gridRoute(4,bounds(pose,target),doorWalls(walls),pose,target,height,true,session,grade);
  if (!(via?.length>=2 && via.length<=7)) return;
  let u=x,v=y,walk=0;
  for(const leg of via) {
    const a=worldX(leg.lb,leg.x),b=worldY(leg.lb,leg.y);
    walk+=Math.hypot(a-u,b-v);
    if (!(walk<=132) || crossesWall(u,v,a-u,b-v,walls)) return;
    u=a;v=b;
  }
  if(d-Math.hypot(lead.x-u,lead.y-v)<36)return;
  const head=via[0],a=worldX(head.lb,head.x),b=worldY(head.lb,head.y);
  if (!(Math.hypot(a-x,b-y)>12)) return;
  return {objCellId:head.lb,x:head.x,y:head.y,z:head.z,bearing:Math.atan2(b-y,a-x)};
}

// Reach the outside first. Do not cut through the room to approach
// its own doorway from behind before the indoor route is checked.
function courtBoundary(target,inward) {
  if (!inward?.doorway || !isEnvCellId(inward.lb) ||
      !target?.lb || isEnvCellId(target.lb) || target.portal) return;
  const tx=worldX(target.lb,target.x),ty=worldY(target.lb,target.y);
  const ix=worldX(inward.lb,inward.x),iy=worldY(inward.lb,inward.y);
  const frame=Math.hypot(tx-ix,ty-iy);
  if (!(frame>=1 && frame<=6 && Math.abs(inward.z-target.z)<=1)) return;
  const nx=(ty-iy)/frame,ny=(ix-tx)/frame;
  return [[ix-nx,iy-ny],[ix+nx,iy+ny]];
}

// A street can pass through a second opening before the actual room.
// The usual grid leaves a wide margin for distant walks. Here the
// outside waypoint is fixed and each turn gets its own body check.
export function courtWalk(walls,pose,target,inward,terrain,session) {
  const door=courtBoundary(target,inward);
  if (!door || !terrain || !walls?.length || !pose?.objCellId ||
      isEnvCellId(pose.objCellId) || pose.cellResolved===false) return;
  const area=bounds(pose,target);
  const {x,y,tx,ty}=area;
  const length=Math.hypot(tx-x,ty-y);
  if (!(length>2.5 && length<=96 && Math.abs(terrain(x,y)-pose.z)<=1 &&
      Math.abs(terrain(tx,ty)-target.z)<=1)) return;
  // Use the bounds of this search with room for a clearance check.
  // Include all leaves here. A measured door stays on its ordinary
  // route and cannot be unlocked by finding space at the sides.
  const left=Math.min(x,tx)-16,right=Math.max(x,tx)+16;
  const low=Math.min(y,ty)-16,high=Math.max(y,ty)+16;
  const near=[];
  for(const w of walls) {
    const [[a,b],[c,d]]=w;
    if (Math.max(a,c)<left || Math.min(a,c)>right || Math.max(b,d)<low || Math.min(b,d)>high) continue;
    if (near.length>=1024) return;
    near.push(w);
  }
  if (!crossesWall(x,y,tx-x,ty-y,near)) return;
  near.push(door);
  const via=gridRoute(.5,area,doorWalls(near),pose,target,terrain,false,session);
  if (!(via?.length && via.length<=12)) return;
  const grade=terrainGrade(terrain,steepTerrain(terrain));
  let u=x,v=y,walk=0;
  for (const leg of [...via,target]) {
    const a=worldX(leg.lb,leg.x),b=worldY(leg.lb,leg.y);
    walk+=Math.hypot(a-u,b-v);
    if (walk>Math.min(120,length+60) || !grade(u,v,a,b)) return;
    u=a; v=b;
  }
  return via;
}

// A stalled corner can be just outside the arrival tolerance. Rejoin the
// next measured corner from the feet while preserving the rest of the walk.
// Check each full movement command, including the client's stopping margin.
export function resumeCourtTurn(walls,pose,remaining,inward,terrain,session,allow) {
  const [turn,next]=remaining;
  const door=courtBoundary(remaining.at(-1),inward);
  const corner=l=>l?.streetCorner && l.localStep && !l.stitch && !l.doorway &&
    !l.portal && !l.enterCell && l.lb && !isEnvCellId(l.lb) && l.arriveM===.24;
  if (!door || !corner(turn) || !corner(next) || turn.rejoined || !terrain || !walls?.length ||
      !pose?.objCellId || isEnvCellId(pose.objCellId) || pose.cellResolved!==true) return;
  const x=worldX(pose.objCellId,pose.x),y=worldY(pose.objCellId,pose.y);
  const u=worldX(next.lb,next.x),v=worldY(next.lb,next.y);
  const gap=Math.hypot(worldX(turn.lb,turn.x)-x,worldY(turn.lb,turn.y)-y);
  if (!(gap>turn.arriveM && gap<=.75 && Math.hypot(u-x,v-y)<=4 &&
      Math.abs(pose.z-turn.z)<=.5 && Math.abs(terrain(x,y)-pose.z)<=.5 &&
      Math.abs(terrain(u,v)-next.z)<=.5)) return;
  const near=[];
  for (const w of walls) {
    const [[a,b],[c,d]]=w;
    if (Math.max(a,c)<x-6 || Math.min(a,c)>x+6 || Math.max(b,d)<y-6 || Math.min(b,d)>y+6) continue;
    if (near.length>=256) return;
    near.push(w);
  }
  if (!near.length) return;
  near.push(door);
  const grade=terrainGrade(terrain,steepTerrain(terrain));
  function clear(from,a,b,c,d) {
    const length=Math.hypot(c-a,d-b);
    if (!(length>=.5)) return false;
    const p=c+STREET_AIM_M*(c-a)/length, q=d+STREET_AIM_M*(d-b)/length;
    return p>=0 && p<49152 && q>=0 && q<49152 &&
      !crossesSea(session,a,b,p,q) && clearDeparture([a,b],[p,q],near,.75) &&
      grade(a,b,c,d) && grade(c,d,p,q) && allow(from,worldToOutdoorCell(p,q,terrain(p,q)));
  }
  if (clear(pose,x,y,u,v)) return remaining.slice(1);
  let best, cost=Infinity;
  for (const radius of [1,.75,.6]) for (let i=0;i<24;i++) {
    const a=x+radius*Math.cos(i*Math.PI/12),b=y+radius*Math.sin(i*Math.PI/12);
    const walk=radius+Math.hypot(u-a,v-b);
    if (walk>=cost || !clear(pose,x,y,a,b)) continue;
    const step=worldToOutdoorCell(a,b,terrain(a,b));
    if (!clear({...step,objCellId:step.lb},a,b,u,v)) continue;
    cost=walk;
    best={...turn,...step,rejoined:true};
  }
  if (best) return [best,...remaining.slice(1)];
}

// A portal can be visible beyond a cliff or on the far side of a
// building. A straight walk through the front door would put us in
// the wrong room. Keep the exact trigger and the original deadline.
export function entranceBend(pose,target,session,wallsAt,report) {
  if (!session?.terrainHeightAt || !pose?.objCellId || pose.cellResolved===false ||
      !target?.lb || !target.portal || isEnvCellId(pose.objCellId) || isEnvCellId(target.lb)) return;
  const area=bounds(pose,target), {x,y,tx,ty}=area;
  const length=Math.hypot(tx-x,ty-y);
  if (!(length>12 && length<=96)) return;
  const height=(u,v)=>session.terrainHeightAt(u,v);
  // A bridge or an elevated trigger is not a terrain walk.
  if (!(Math.abs(height(x,y)-pose.z)<1.5 && Math.abs(height(tx,ty)-target.z)<2)) return;
  const steep=steepTerrain(height);
  let ridge=false;
  for (let d=2;d<length;d+=2) {
    if (steep(x+(tx-x)*d/length,y+(ty-y)*d/length)) {ridge=true;break;}
  }
  const walls=wallsAt(pose);
  const wall=crossesWall(x,y,tx-x,ty-y,walls);
  if (!ridge && !wall) return;
  // Use only the coarse bounded search. No door activation, endpoint
  // relocation, fine-grid retry or intermediate contact leg.
  const view=doorWalls(walls),grade=terrainGrade(height,steep);
  const route=check=>gridRoute(4,area,view,pose,target,height,false,session,check);
  function clear(path,early=0) {
    if (!(path?.length && path.length<=6)) return false;
    let u=x,v=y,walk=0;
    for (const leg of [...path,target]) {
      const a=worldX(leg.lb,leg.x),b=worldY(leg.lb,leg.y);
      const d=Math.hypot(a-u,b-v);
      if (!Number.isFinite(d)) return false;
      if (d===0) continue;
      const step=leg===target || !early?d:Math.max(0,d-early*leg.arriveM);
      const dx=(a-u)*(step/d),dy=(b-v)*(step/d);
      walk+=step;
      if (!(walk<=Math.min(120,1.8*length)) || crossesWall(u,v,dx,dy,walls)) return false;
      if (early && (!grade(u,v,u+dx,v+dy) || crossesSea(session,u,v,u+dx,v+dy))) return false;
      u+=dx;v+=dy;
    }
    return true;
  }
  let via=route(grade);
  if (!clear(via)) return;
  // A fresh mover completion can turn at twice the ordinary radius.
  // Only retry a vulnerable bend. Prefer extra clearance if the same
  // coarse search finds it within the original walk and contact limits.
  const toleratesTurn=path=>clear(path,1) && clear(path,2);
  if (ridge && !toleratesTurn(via)) {
    const wide=route(terrainGrade(height,steep,2*STREET_ARRIVAL_M));
    if (clear(wide) && toleratesTurn(wide)) {
      via=wide;
      if (report) report.widerTurn=true;
    }
  }
  if (report) {
    if (ridge) report.slope=true;
    if (wall) report.wall=true;
  }
  return via;
}

// Walking through a portal transfers the character even without a
// click. Treat the approach to an unrelated portal as a small obstacle
// for this search only, leaving the scene's geometry unchanged.
export function portalDetour(pose,leg,portals,walls,terrain,doors,session) {
  if (!pose?.objCellId || !leg?.lb || isEnvCellId(pose.objCellId) || isEnvCellId(leg.lb)) return;
  const x=worldX(pose.objCellId,pose.x), y=worldY(pose.objCellId,pose.y);
  const dx=worldX(leg.lb,leg.x)-x, dy=worldY(leg.lb,leg.y)-y;
  const length=Math.hypot(dx,dy);
  if (!(length > 1)) return;
  let obstacle;
  const lines = [];
  for (const p of portals) {
    if (p.kind !== "portal" || isEnvCellId(p.objCellId)) continue;
    const a=worldX(p.objCellId,p.x), b=worldY(p.objCellId,p.y);
    const range = Math.hypot(a-x,b-y);
    if (!(range <= 48) || Math.abs(p.z-pose.z) > 12) continue;
    const along=((a-x)*dx + (b-y)*dy)/length;
    if (along <= 0 && range <= 5) continue;
    const step = Math.max(0,Math.min(along,length))/length;
    if (Math.hypot(a-x-step*dx,b-y-step*dy) <= 3.5) obstacle = p;
    const square = [[a-4,b-4],[a+4,b-4],[a+4,b+4],[a-4,b+4]];
    for (let i=0;i<4;i++) lines.push([square[i],square[(i+1)%4]]);
  }
  if (!obstacle) return;
  const path = streetPlan([...walls(),...lines],pose,leg,terrain,doors,false,session);
  return { wcid:obstacle.wcid, via:path?.length ? path : null };
}

export function streetRouter() {
  const cache = new Map();
  function request(wasm, block, now) {
    let entry = cache.get(block);
    if (!entry || entry.failed && now >= entry.retry) {
      entry = { until: now + 10000, retry: now + 120000 };
      blockWalls(wasm, block).then(walls => { entry.walls = walls; })
        .catch(() => { entry.failed = true; });
    }
    cache.delete(block);
    cache.set(block, entry);
    while (cache.size > 9) cache.delete(cache.keys().next().value);
    return entry;
  }
  function route(wasm, pose, target, now, terrain, doors, intermediate, session, inward) {
    if (!wasm?.fetchBuildingPlacement || !wasm.fetch_landblock_objects ||
        isEnvCellId(pose.objCellId) || isEnvCellId(target.lb)) return null;
    const { x, y, tx, ty, xs, ys } = bounds(pose, target);
    const d = Math.hypot(x - tx, y - ty);
    if (!(d >= 12 && d <= 192)) return null;
    const blocks = new Set();
    for (const i of xs) for (const j of ys) blocks.add(i * 256 + j);
    const district = [...blocks].map(block => request(wasm, block, now));
    if (district.some(e => e.failed || !e.walls && now >= e.until)) return null;
    if (district.some(e => !e.walls)) return undefined;
    return streetPlan(district.flatMap(e => e.walls), pose, target, terrain, doors, intermediate, session,inward);
  }
  // Read only resident wall segments for scouting. Warm the same cache
  // as a shop approach but never idle waiting for a building to load.
  route.nearby = (wasm, pose, now) => {
    if (!wasm?.fetchBuildingPlacement || !wasm.fetch_landblock_objects ||
        !pose?.objCellId || isEnvCellId(pose.objCellId)) return [];
    const { xs, ys } = bounds(pose, { ...pose, lb: pose.objCellId });
    const walls = [];
    for (const x of new Set(xs)) for (const y of new Set(ys)) {
      const entry = request(wasm, x * 256 + y, now);
      if (entry.walls) for (const wall of entry.walls) walls.push(wall);
    }
    return walls;
  };
  return route;
}
