// An indoor door use can ask the host to move the character. Let the
// preceding walk stop first. Only a fresh sighting can authorize the use.
import { isEnvCellId } from "../nav_frame.js";
import { distance } from "./trail.js";
import { doorGraph, doorOnPath, frameDoor, senseDoors } from "./doors.js";

// A thin frame can have two faces closer together than the mover's
// stopping distance. Keep moving straight until the far room is entered.
// The intermediate frame itself may never appear in a position sample.
export function requireDoorCrossings(legs) {
  for (let i=1;i<legs.length;i++) {
    const leg=legs[i], guid=leg.passage?.guid;
    if (guid && leg.doorway && legs[i-1].passage?.guid===guid && legs[i-1].lb!==leg.lb &&
        legs[i+1]?.passage?.guid!==guid && isEnvCellId(leg.lb)) leg.enterCell=true;
  }
}

export function playerPassage(c) {
  const {bot:{host:h,router,combat},memory:m}=c;
  let contact,stopped;
  const failures=new Map();
  const reset=()=>{ contact=stopped=undefined; };

  // A miss belongs to the leaf, not every room behind it. After one
  // closer retry temporarily route around that leaf, even if it streams
  // out. The saved position is an obstruction only, never a use target.
  function result(p,ok) {
    const retry=!ok && !p.interrupted && !p.refused && !p.locked && !(failures.get(p.guid)?.until>c.now);
    const until=c.now+(ok || retry ? 6000 : 120000);
    m.cooldown[p.key]=until;
    if (ok) failures.delete(p.guid);
    else {
      if (failures.size>=64) failures.delete(failures.keys().next().value);
      failures.set(p.guid,{until:c.now+120000,avoid:!retry,door:p.door});
    }
  }
  function observe(live) {
    const doors=senseDoors(h,live,m);
    for (const [guid,miss] of failures) {
      const door=doors.find(d=>d.guid===guid);
      if (miss.until<=c.now || door?.mode==="open" || door?.open && !door.locked ||
          door && miss.door && (door.wcid!==miss.door.wcid || distance(door,miss.door)>.75)) {
        failures.delete(guid);
        if (door) delete m.cooldown["door:"+guid];
      } else if (door && miss.avoid) {
        door.mode="blocked";
        door.cost=Infinity;
      }
    }
    return doors;
  }
  function view(graph,doors) {
    const avoid=[];
    for (const [guid,miss] of failures) if (miss.avoid && miss.until>c.now && miss.door &&
        !doors.some(d=>d.guid===guid))
      avoid.push({...miss.door,guid,mode:"blocked",cost:Infinity});
    return doorGraph(graph,avoid.length?doors.concat(avoid):doors);
  }
  function handle(graph,pose,doors,stop,issue) {
    const waiting=stopped;
    if (!waiting && router.state!=="WALK") return false;
    const legs=waiting?.legs ?? router.route.slice(router.leg,router.leg+4);
    const match=doorOnPath(h,pose,legs,doors) || frameDoor(graph,pose,legs,doors);
    const d=match?.door, range=d && distance(pose,d);
    if (waiting) {
      if (c.now-waiting.at<750) return true;
      reset();
      if (c.now-waiting.at>3000 || waiting.goal!==c.goal || router.state!=="IDLE" ||
          d?.guid!==waiting.guid || d.wcid!==waiting.wcid || d.mode!=="use" ||
          range>waiting.range+.25 || distance(pose,waiting.pose)>.65 ||
          combat.underAttack() || h.GetCurrentCombatMode()!==1 ||
          !(h.TryGetObjectDescFlags(d.guid)&0x1000) || h.TryGetObjectWcid(d.guid)!==d.wcid ||
          h.CanUseObject?.(d.guid)===false) return false;
      const {guid,wcid,wx,wy,x,y,z,objCellId}=d;
      issue({kind:"door",key:"door:"+guid,guid,wcid,door:{wcid,wx,wy,x,y,z,objCellId},
        range,across:match.across,source:match.source,retry:failures.has(guid)},()=>h.UseObject(guid));
      return true;
    }
    if (!d || !d.wcid || d.open || d.mode==="open" || range>2.4) {
      contact=undefined;
      return false;
    }
    if (d.mode==="blocked") {
      // Allow one replan for a lock learned on the move. Some indoor
      // assets and outdoor routes have no matching graph edge to remove.
      if (c.goal.blockedDoor===d.guid) c.finish("blocked");
      else { c.goal.blockedDoor=d.guid; stop(); }
      return true;
    }
    // Keep approaching on the centreline during the short retry delay.
    // A lateral detour here places the player against a jamb.
    if (d.mode==="wait") return failures.has(d.guid);
    if (contact?.guid!==d.guid || range<contact.gap-.1)
      contact={guid:d.guid,at:c.now,gap:range};
    const close=isEnvCellId(pose.objCellId) || failures.has(d.guid) || (d.state&0x10000);
    // The reported origin can sit in front of the actual panel. Allow
    // the approach to settle against it before issuing a stop.
    if (close && range<=.45 && c.now-contact.at<500) return true;
    if (close && range>.45 && (range>1.65 || c.now-contact.at<1250 || range>contact.gap+.15))
      return range<=1.65 && c.now-contact.at<1250;
    if (combat.underAttack() || h.GetCurrentCombatMode()!==1 || h.CanUseObject?.(d.guid)===false) return false;
    stop();
    stopped={goal:c.goal,guid:d.guid,wcid:d.wcid,at:c.now,pose:{...pose},legs,range};
    return true;
  }
  return {reset,result,observe,view,handle};
}
