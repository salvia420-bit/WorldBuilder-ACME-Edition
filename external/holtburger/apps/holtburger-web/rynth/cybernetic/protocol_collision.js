// A portal arrival can have a carried cell before the raw pose reports
// one. Use the same fallback as the web host, without changing the pose.
export function collisionCell(session) {
  const pose=session.getLocalPlayerPose();
  if (!pose) return 0;
  let id;
  try { id=pose.landblockId>>>0; }
  finally { pose.free(); }
  if (id) return id;
  try { return session.getCurrentCellId?.()>>>0; } catch { return 0; }
}

// Protocol sessions stream physical terrain and objects without a renderer.
// The renderer normally calls both halves of the eviction protocol. Keep
// the complete current 3x3 and some recent neighbours for boundary turns.
// Terrain heights have separate ownership and survive collision eviction.
export function collisionWindow(enqueue,forget) {
  const recent=new Set();
  if (typeof enqueue!=="function" || typeof forget!=="function") return ()=>{};
  return cell=>{
    if (!cell) return;
    const cx=cell>>>24, cy=(cell>>>16)&255;
    // Same unsigned landblock keys as ensureBuildingAabbsAroundLandblock.
    // Include pending loads. Both hooks invalidate pre-eviction jobs.
    for (let y=Math.max(0,cy-1);y<=Math.min(255,cy+1);y++) {
      for (let x=Math.max(0,cx-1);x<=Math.min(255,cx+1);x++) {
        const block=((x<<24)|(y<<16))>>>0;
        recent.delete(block);
        recent.add(block);
      }
    }
    while (recent.size>25) {
      const old=recent.values().next().value;
      recent.delete(old);
      // A failed queue must leave the population marks in place. A
      // successful queue must let a revisit request fresh collision.
      try { enqueue(old); } catch { continue; }
      forget(old);
    }
  };
}

// The renderer normally warms these caches when it loads a model. Keep
// only numbers from visible spawns, never a borrowed WASM update. A model
// can serve many objects. The movement pump must never await a fetch.
const physicsReports=new WeakMap();

export function physicsReport(session) {
  const counts=physicsReports.get(session);
  if (!counts) return;
  physicsReports.delete(session);
  return counts;
}

export function entityCollision(session,load) {
  const pending=new Map(), models=new Map();
  let busy=false, next=0, loaded=0, failed=0;
  const valid=v=>Number.isInteger(v) && v>0 && v<=0xffffffff;

  function observe(u) {
    if (typeof load!=="function" || (u.kind!==1 && u.kind!==2) || !valid(u.guid)) return;
    pending.delete(u.guid);
    if (u.kind!==1 || !valid(u.landblockId) || !(u.landblockId&0xffff) ||
        !valid(u.modelId) || u.modelId>>>24!==2 || models.get(u.modelId)===Infinity ||
        !(u.physicsTranslucency>=0 && u.physicsTranslucency<1) ||
        ![u.x,u.y,u.z].every(Number.isFinite)) return;
    pending.set(u.guid,u.modelId);
    if (pending.size>128) pending.delete(pending.keys().next().value);
  }

  async function fetchShape(model,now) {
    busy=true;
    let ok=false;
    try { ok=await load(model)===true; }
    catch { /* A missing resource keeps the ordinary collision fallback. */ }
    finally { busy=false; }
    // Allow one retry for a still-visible spawn. A later spawn can retry
    // after the cooldown. Never retire a replacement with a different model.
    if (ok || models.has(model)) {
      for (const [id,key] of pending) if (key===model) pending.delete(id);
    }
    models.delete(model);
    models.set(model,ok?Infinity:now+30000);
    if (models.size>512) models.delete(models.keys().next().value);
    if (ok) loaded++;
    else failed++;
    physicsReports.set(session,{loaded,failed});
  }

  function pump(now=performance.now()) {
    if (busy || !pending.size || !Number.isFinite(now) || now<next) return;
    next=now+120;
    for (const model of pending.values()) {
      if (models.get(model)>now) continue;
      return fetchShape(model,now);
    }
  }
  return {observe,pump};
}
