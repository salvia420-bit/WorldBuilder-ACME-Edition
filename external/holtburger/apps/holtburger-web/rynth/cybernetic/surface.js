import { isEnvCellId } from "../nav_frame.js";
import { distance } from "./trail.js";
import { route } from "./planner.js";
import { staminaFraction, supplyBusy } from "./provision.js";

// ACE world PositionType.Destination (2) and PortalBitmask (111).
// The ACC atlas supplies the actual portal cells and the corresponding
// outdoor entrances. Similar names in other dungeons are insufficient.
const destinations=new Map([
  [10850,[643,0x29b6003a,150,50,23]],
  [10852,[644,0x18b30030,137.2,183.1,20]],
  [22664,[22344,0xf9820039,181.6,2.6,12.005]],
  [22689,[22345,0xfa7f0006,3.2,121.8,45.9]],
  [22666,[23366,0xf97f0010,36.2,188.6,22.25]],
  [22668,[23619,0xf8800026,106.105,138.4,12.005]],
  [22655,[23621,0xf67b000c,37.096,94.624,-.095]],
  [22679,[23367,0xf77e0017,53.057,159.426,18.277]],
  [22693,[23370,0xf67c003d,185.949,115.553,17.902]],
  [22662,[23112,0xf07f0039,177.99,20.043,12.005]]
]);

export function surfaceGuide(site,rows) {
  const [entrance]=site.entrances;
  if (site.entrances.length!==1 || entrance.building || isEnvCellId(entrance.objCellId)) return [];
  return rows.flatMap(p=>{
    const [lb,objCellId,x,y,z]=destinations.get(p.wcid) || [];
    const landing={objCellId,x,y,z};
    if (!lb || site.lb!==lb || p.kind!=="portal" || p.via!=="placed" ||
        p.name!==(lb===643 || lb===644 ? "Surface Exit":"Surface") ||
        p.objCellId>>>16!==lb || !isEnvCellId(p.objCellId) || !(distance(landing,entrance)<=36)) return [];
    return [{...p,landing}];
  });
}

export function exitMatch(p,g) {
  return p.kind==="portal" && p.guid && p.wcid===g.wcid && p.name===g.name &&
    p.objCellId===g.objCellId && distance(p,g)<.75;
}

export function exitAllowed(host,p,level) {
  const prop=k=>host.TryGetObjectIntProperty?.(p.guid,k);
  const min=prop(86),max=prop(87);
  return prop(111)===49 && level>=1 && !(min>level || max>0 && max<level);
}

export function exitArrival(pose,cell,landing) {
  return !!landing && !!cell && (cell&65535)>0 && (cell&65535)<=64 &&
    cell>>>16===landing.objCellId>>>16 && pose?.objCellId>>>16===cell>>>16 &&
    (pose.objCellId&65535)>0 && (pose.objCellId&65535)<=64 && distance(landing,pose)<12;
}

// A nominally close exit can be 350 walking metres away. Only try
// a short, open, same-floor walk, with no other portal or new contact
// on it. Normal room routing, server collision and portal admission
// still apply. A blocked walk falls back to the original recall.
export function nearbyExit(c,site,pose,live,graph,excluded,reason) {
  if (!site?.exits?.length || !graph?.has(pose.objCellId) || !Array.isArray(live) ||
      !["crowded","reserve","stamina","withdrawal","trophy"].includes(reason)) return;
  const {bot,stats,memory:m}=c,hp=stats.vitals[1];
  if (bot.combat.locked || m.pending || c.killPending || bot.loot?.pendingItem || bot.loot?.reservePickup ||
      bot.host.snap?.busy || bot.host.snap?.castBusy || supplyBusy(c) || pose.cellResolved===false ||
      !(hp.current>=.60*hp.max && staminaFraction(stats)>=.2)) return;
  const quiet=reason==="trophy" && hp.current>=.85*hp.max && staminaFraction(stats)>=.45 &&
    bot.combat.underAttack?.()===false;
  const limit=quiet ? 45:18;
  for (const g of site.exits) {
    const key="portal:"+g.wcid+":surface";
    if (m.cooldown[key]>c.now || !(distance(pose,g)<=limit) || !graph.has(g.objCellId) ||
        site.grounds?.some(p=>p.level>stats.level+3 && distance(g.landing,p)<96)) continue;
    const matches=live.filter(p=>exitMatch(p,g));
    if (matches.length!==1 || !exitAllowed(bot.host,matches[0],stats.level)) continue;
    const target={...matches[0],key,kind:"portal",dungeon:site.lb,surface:g.landing,
      destination:g.landing.objCellId>>>16,score:0,distance:distance(pose,matches[0])};
    const legs=route(graph,pose,target,excluded);
    if (!legs?.length) continue;
    let from=pose,metres=0;
    const blocked=legs.some(l=>{
      const to={...l,objCellId:l.lb};
      if (Math.abs(to.z-pose.z)>1 || l.passage && l.passage.mode!=="open") return true;
      const step=distance(from,to);
      metres+=step;
      if (!(metres<=limit)) return true;
      for (const p of live) {
        if (p.guid===target.guid || p.objCellId>>>16!==site.lb || Math.abs(p.z-pose.z)>2 ||
            !["portal","creature"].includes(p.kind)) continue;
        const dx=to.x-from.x,dy=to.y-from.y,d2=dx*dx+dy*dy;
        const t=d2 ? Math.max(0,Math.min(1,((p.x-from.x)*dx+(p.y-from.y)*dy)/d2)):0;
        if (Math.hypot(from.x+dx*t-p.x,from.y+dy*t-p.y)<(p.kind==="portal"?2:10)) return true;
      }
      from=to;
      return false;
    });
    if (!blocked) return {...target,routeMetres:metres};
  }
}
