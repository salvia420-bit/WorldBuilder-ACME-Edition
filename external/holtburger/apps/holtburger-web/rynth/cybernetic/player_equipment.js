// Try one exact armor replacement only after a direct wear rejection.
// The old piece never leaves the player's inventory. No weapon changes,
// multi-piece outfits, sales or transfers to other players are involved.
import { meets } from "./armor.js";

const pin=i=>({guid:i.guid,wcid:i.wcid});
const matches=(i,p)=>i.guid===p.guid && i.wcid===p.wcid;
const locate=(items,p)=>items.find(i=>matches(i,p));
function exclusion(piece,known,stats,mask,original=false) {
  const row=piece && known.get(piece.guid);
  if (!row || !row.wcid || row.wcid!==piece.wcid || row.flags==null) return "unknown";
  if (![2,4].includes(row.itemType)) return "type";
  if (row.validLocations!==mask) return "coverage";
  if (!(row.armor>0)) return "rating";
  if (row.protectedItem && !(original && row.stowable && piece.guid===row.guid && piece.bonded===1)) return "protected";
  if (!meets(row.requirements,stats)) return "requirements";
}
function eligible(piece,known,stats,mask,original=false) {
  return exclusion(piece,known,stats,mask,original) ? null : known.get(piece.guid);
}

export function armorTrial(c,issue) {
  const {memory:m,bot:{host:h},emit}=c;
  // A new session never repeats removal or starts a replacement. If the
  // old piece is in the pack and the slot is empty, restore it from sight.
  function interrupt() {
    if (!m.armorTrial) return;
    if (m.armorTrial.stage==="planned") delete m.armorTrial;
    else m.armorTrial.stage="restore";
  }
  interrupt();
  const busy=()=>!!m.armorTrial && m.armorTrial.stage!=="planned" &&
    c.now-m.armorTrial.at<12000;
  function finish(reason) {
    const t=m.armorTrial;
    emit("armor-end",{mask:t.mask,reason,duration:c.now-t.at});
    delete m.armorTrial;
  }
  function result(order,ok,items,known) {
    if (!order.change) {
      if (ok || order.kind!=="equip" || order.interrupted || !order.refused || m.armorTrial ||
          m.cooldown["change:"+order.mask]>c.now) return;
      const mask=order.mask;
      const worn=items.filter(i=>i.equipMask & mask);
      const candidate=locate(items,order);
      const before=eligible(worn[0],known,c.stats,mask,true);
      const after=eligible(candidate,known,c.stats,mask);
      const possible=!!(before && after && worn.length===1 && before.equipMask===mask &&
        !after.equipMask && after.itemType===before.itemType && after.armor>1.1*before.armor &&
        h.UnwieldItem && (!h.has || h.has("UnwieldToPack")));
      emit("armor-check",{mask,occupied:worn.length,possible,free:h.TryGetPackRoom?.()?.main?.free,
        ...(!before && {worn:exclusion(worn[0],known,c.stats,mask,true)}),
        ...(!after && {candidate:exclusion(candidate,known,c.stats,mask)})});
      if (possible) m.armorTrial={stage:"planned",mask,at:c.now,before:pin(before),after:pin(after)};
      return;
    }
    const t=m.armorTrial;
    if (!t || t.mask!==order.mask) return;
    if (order.kind==="repack") {
      if (!ok || order.interrupted) finish("no-room");
    } else if (order.kind==="unwear") {
      t.stage=ok && !order.interrupted ? "replace" : "restore";
    } else if (ok) {
      finish(order.change==="replace"?"equipped":"restored");
    } else if (order.change==="restore" && !order.interrupted) {
      t.attempts=(t.attempts || 0)+1;
      if (t.attempts>=3) return finish("restore-refused");
      t.retry=c.now+3000*t.attempts;
    } else t.stage="restore";
  }
  function step(items,known,quiet) {
    const t=m.armorTrial;
    if (!t || m.pending) return false;
    const {mask}=t;
    const old=locate(items,t.before), candidate=locate(items,t.after);
    const worn=items.filter(i=>i.equipMask & mask);
    const before=eligible(old,known,c.stats,mask,true);
    const after=eligible(candidate,known,c.stats,mask);
    const pair=before && after && !candidate.equipMask && before.itemType===after.itemType &&
      after.armor>1.1*before.armor;
    if (t.stage==="planned") {
      if (c.now-t.at>120000 || worn.length!==1 || old?.equipMask!==mask ||
          !candidate || candidate.equipMask) return finish("cancelled");
      if (!quiet || !pair) return false;
      const room=h.TryGetPackRoom?.();
      if (!(room?.freeItemSlots>3)) return false;
      if (!(room.main?.free>=1)) {
        // Unwielding needs a free main slot. At most one spare may move,
        // and only to a side pack listed in this player's own inventory.
        if (room.main?.free!==0 || t.moved || !h.MoveItemToContainer) return false;
        const pack=room.packs?.find(p=>p.guid && p.free>0 && items.some(i=>i.guid===p.guid &&
          i.requiresBackpackSlot && i.itemsCapacity>0 && i.containerId===0 && i.equipMask===0));
        const spare=items.find(i=>i.containerId===0 && i.equipMask===0 && !i.requiresBackpackSlot &&
          i.validLocations && eligible(i,known,c.stats,i.validLocations));
        if (!pack || !spare) return false;
        t.moved=true;
        issue({kind:"repack",change:"space",key:"space:"+mask,mask,...pin(spare),pack:pack.guid},
          ()=>h.MoveItemToContainer(spare.guid,pack.guid,0));
        return true;
      }
      t.at=c.now;
      t.stage="restore";
      m.cooldown["change:"+mask]=c.now+1800000;
      issue({kind:"unwear",change:"stow",key:"stow:"+mask,mask,...t.before},()=>h.UnwieldItem(old.guid));
      return true;
    }
    // A late success, a manual change or a failed removal is authoritative.
    // Never displace a different item to enforce the old plan.
    if (worn.length) return finish(candidate?.equipMask===mask?"equipped":old?.equipMask===mask?"restored":"occupied");
    if (!old || old.equipMask || !before) {
      if (c.now-t.at>=120000) return finish("unavailable");
      return busy();
    }
    if (t.retry>c.now) return busy();
    const replace=t.stage==="replace" && quiet && pair && c.now-t.at<8000;
    const target=replace?t.after:t.before;
    t.stage="restore";
    issue({kind:"equip",key:"equip:"+target.guid,mask,...target,change:replace?"replace":"restore"},
      ()=>h.SetWielded(target.guid,mask));
    return true;
  }
  return {step,result,busy,interrupt};
}
