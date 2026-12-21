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
