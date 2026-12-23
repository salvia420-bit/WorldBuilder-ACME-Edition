import { isEnvCellId, worldX, worldY } from "../nav_frame.js";

// The low-memory client has no renderer. Retain the recent stance the
// HUD would show and a few seconds of moving projectiles. Forget
// departures, replacement spawns and the entire cache on reconnect.
const sessions=new WeakMap();
const flights=new WeakMap();

// Same launch observation as scene3d/entities.js. Copy only coordinates
// and velocity before the session frees the update. No shooter, target,
// spell lookup or inferred hit. A new vector invalidates the old path.
function launch(session,id,u,now) {
  const {vx,vy,vz}=u;
  if (!(vx*vx+vy*vy>1e-4) || typeof session?.entityIsProjectile!=="function") return;
  const {landblockId:lb,x,y,z}=u;
  if (!lb || isEnvCellId(lb) || u.physicsTranslucency>=1 ||
      ![now,x,y,z,vx,vy,vz].every(Number.isFinite)) return;
  try {
    if (!session.entityIsProjectile(id)) return;
    const gravity=!!session.entityProjectileHasGravity?.(id);
    let view=flights.get(session);
    if (!view) flights.set(session,view={rows:new Map(),count:0});
    const {rows}=view;
    view.count++;
    rows.set(id,{x:worldX(lb,x),y:worldY(lb,y),z,vx,vy,vz,gravity,now});
    if (rows.size>8) rows.delete(rows.keys().next().value);
  } catch { /* Optional visual hints must never break the frame pump. */ }
}

// Impacts and expired tracks remove positions. Keep just one count
// through the current scene so a short flight between ticks is visible.
export const launchCount=session=>flights.get(session)?.count ?? 0;
export function recentFlights(session,now=performance.now()) {
  const rows=flights.get(session)?.rows;
  if (!rows?.size) return;
  const shots=[];
  for (const [id,p] of rows) {
    const age=(now-p.now)/1000;
    if (!(age>=0 && age<=2)) rows.delete(id);
    else shots.push({...p,age});
  }
  if (shots.length) return shots;
}
export function forgetFlights(session) {flights.delete(session);}

export function motion(session,update,now=performance.now()) {
  const kind=update.kind;
  if (kind!==1 && kind!==2 && kind!==4 && kind!==5) return;
  const guid=update.guid>>>0;
  if (!guid) return;
  if (kind!==5) {
    flights.get(session)?.rows.delete(guid);
    if (kind===1) launch(session,guid,update,now);
    if (kind===4) return;
  }
  let map=sessions.get(session);
  if (kind!==5) {map?.delete(guid); return;}
  if (!map) sessions.set(session,map=new Map());
  map.delete(guid);
  const stance=update.motionStance&0xffff;
  if (stance) map.set(guid,{stance,now});
  if (map.size>256) map.delete(map.keys().next().value);
}
export function recentStance(session,guid,now=performance.now()) {
  const row=sessions.get(session)?.get(guid);
  return row && now>=row.now && now-row.now<=10000?row.stance:0;
}
