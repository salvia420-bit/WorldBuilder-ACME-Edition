// The low-memory client has no renderer. Retain just the stance word
// the regular HUD would show for a recent motion. Forget departures,
// replacement spawns, stale stances and the entire cache on reconnect.
const sessions=new WeakMap();
export function motion(session,update,now=performance.now()) {
  const kind=update.kind;
  if (kind!==1 && kind!==2 && kind!==5) return;
  const guid=update.guid>>>0;
  if (!guid) return;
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
