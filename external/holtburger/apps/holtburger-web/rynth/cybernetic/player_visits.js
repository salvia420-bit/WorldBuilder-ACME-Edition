import { isEnvCellId } from "../nav_frame.js";
import { distance, tile } from "./planner.js";

const outdoors=p=>p?.objCellId && !isEnvCellId(p.objCellId);
const sameInterior=(cell,pose)=>isEnvCellId(pose?.objCellId) && cell>>>16===pose.objCellId>>>16;
const pace=(xp,ms)=>ms>0 ? Math.round(60000*xp/ms) : 0;

// Reverse worldToOutdoorCell for the tile of an observed landing.
// Its centre is for comparison only. It is never a walking target.
export function outdoorLanding(cell) {
  const index=(cell&65535)-1;
  if (index<0 || index>=64) return;
  return {objCellId:cell,x:24*(index>>3)+12,y:24*(index&7)+12};
}

// Learn only from this character's own crossing. The observation is local
// to a session. A restart, a second interior or a different landing must
// never let one entrance collect another location's rewards.
export function portalVisits(c) {
  const m=c.memory;
  let trip, local, since, buckets=[];
  // Only the room where the player actually stood is a walking target.
  // Neither a portal's position nor its advertised name says how to get
  // there, where it leads or whether it can be used.
  const views=new Map();
  function sight(pose,p,key,facts) {
    if (!isEnvCellId(p.objCellId) || !sameInterior(p.objCellId,pose) ||
        !(p.distance>=5 && p.distance<=60) || !facts || facts!==m.portalFacts?.[key] ||
        facts.wcid!==p.wcid || !c.portalBook.allows(key)) return;
    const old=views.get(key);
    if (old?.facts===facts && old.range<=p.distance && c.now-old.at<300000) return;
    views.delete(key);
    if (views.size>=8) views.delete(views.keys().next().value);
    const {objCellId,x,y,z}=pose;
    views.set(key,{point:{objCellId,x,y,z},cell:p.objCellId,at:c.now,range:p.distance,facts});
  }
  function view(key,pose) {
    const v=views.get(key), cell=m.portals[key]?.cell;
    if (!v || !sameInterior(v.cell,pose) || !(c.now>=v.at && c.now-v.at<=1800000) ||
        m.portalFacts?.[key]!==v.facts || !c.portalBook.allows(key) || m.cooldown[key]>c.now ||
        m.danger[v.cell]>c.now || m.danger[v.point.objCellId]>c.now || cell && isEnvCellId(cell)) return;
    return v;
  }
  function outside() {
    since=undefined;
    buckets=[];
  }
  function baseline() {
    const t=m.discovery?.outing;
    if (t?.rate>0) return Math.round(t.rate*60000);
    const start=Math.max(since ?? c.now,c.now-300000);
    if (c.now-start<90000) return 0;
    let xp=0;
    for (const b of buckets) if (b.at>=start) xp+=b.xp;
    return pace(xp,c.now-start);
  }
  function paid(e) {
    if (!(e.gain>0 && e.wcid && e.pose?.objCellId)) return;
    if (!trip) {
      if (!outdoors(e.pose)) {
        if (local && sameInterior(local.cell,e.pose)) {
          local.paid++;
          local.last=c.now;
        }
        return;
      }
      since ??= c.now;
      const last=buckets.at(-1);
      if (last && c.now-last.at<15000) last.xp+=e.gain;
      else {
        buckets.push({at:c.now,xp:e.gain});
        if (buckets.length>21) buckets.shift();
      }
      return;
    }
    if (!trip.exit && trip.seen && sameInterior(trip.cell,e.pose)) {
      trip.paid++;
      trip.xp+=e.gain;
      trip.last=c.now;
    }
  }
  function finish(reason) {
    if (!trip) return;
    const t=trip;
    trip=undefined;
    const duration=c.now-t.start, inside=(t.exit?.at ?? c.now)-t.entered;
    const result={reason,at:c.now,level:t.level,paid:t.paid,xp:t.xp,inside,duration,
      recovery:t.exit?c.now-t.exit.at:0,lowHp:Math.floor(t.low*100),risk:t.risk,
      baseline:t.baseline,rate:pace(t.xp,duration)};
    const record=m.portals[t.key];
    if (record?.at===t.entered && record.cell===t.cell) record.visit=result;
    c.emit("interior-result",result);
  }
  function arrived(g,cell) {
    // A teleport during a walk does not establish what caused it. Require
    // the same evidence for the route, the spell link and the visit. An
    // outstanding use takes precedence over an earlier close approach.
    const p=m.pending;
    const crossed=!!(cell && g?.kind==="portal" && g.guid && g.wcid && g.key &&
      (p ? p.kind==="portal" && p.guid===g.guid && p.key===g.key && !p.interrupted && !p.refused &&
        p.sent>=g.start && c.now>=p.sent && c.now-p.sent<=10000 :
        g.contactAt>=g.start && c.now>=g.contactAt && c.now-g.contactAt<=2500));
    landed(crossed ? g : undefined,cell);
    return crossed;
  }
  function landed(g,cell) {
    views.clear();
    local=undefined;
    const prior=baseline();
    outside();
    if (trip) {
      if (!trip.seen || trip.exit || !cell || isEnvCellId(cell)) return finish("interrupted");
      trip.exit={at:c.now,cell};
      return;
    }
    if (!outdoors(g) || !isEnvCellId(cell)) return;
    const t=m.discovery?.outing;
    const start=t?.entrance===g.key || t?.sought===g.key ? t.start : g.start;
    if (!(start>=0 && start<=c.now)) return;
    trip={key:g.key,cell,start,entered:c.now,level:m.level,paid:0,xp:0,
      low:1,risk:false,baseline:prior,last:c.now};
    c.emit("interior-start",{travel:c.now-start,baseline:prior});
  }
  function observe(pose,hp,stamina,quiet) {
    for (const [key,v] of views) if (!sameInterior(v.cell,pose) || c.now-v.at>1800000) views.delete(key);
    if (!trip) {
      if (outdoors(pose)) {
        since ??=c.now;
        local=undefined;
      } else {
        if (since!=null) outside();
        // Even after a login or an unexplained landing we can observe
        // this stay. It can justify leaving, never credit an entrance.
        if (isEnvCellId(pose?.objCellId)) {
          if (!local || !sameInterior(local.cell,pose))
            local={cell:pose.objCellId,paid:0,last:c.now};
          if (hp<.6) local.risk=true;
        }
      }
      return;
    }
    trip.low=Math.min(trip.low,hp);
    if (hp<.6) trip.risk=true;
    if (!trip.exit) {
      if (sameInterior(trip.cell,pose)) {trip.seen=true;return;}
      if (!trip.seen && c.now-trip.entered<=5000) return;
      if (!trip.seen || !outdoors(pose)) return finish("interrupted");
      trip.exit={at:c.now,cell:pose.objCellId};
    }
    if (!outdoors(pose) || trip.exit.cell>>>16!==pose.objCellId>>>16 && !trip.exit.seen)
      return finish("interrupted");
    trip.exit.seen=true;
    if (c.now-trip.exit.at>=120000) finish("recovery");
    else if (quiet && hp>=.9 && stamina>=.75) finish("returned");
  }
  function caution(death=false) {
    if (trip) trip.risk=true;
    if (local) local.risk=true;
    if (death) {local=undefined;views.clear();finish("death");outside();}
  }
  // Returning is optional. Charge the whole approach, hunt, exit and
  // recovery. A few cheap victories on a losing trip cannot justify it.
  function profitable(key,p) {
    const record=m.portals[key], v=record?.visit, attempt=m.places[key];
    // Failures are lifetime counts. A later successful crossing can
    // resolve a refusal, while a new refusal cancels an old opportunity.
    if (attempt?.failures && (attempt.streak!==0 || attempt.outcome!=="success")) return false;
    if (v?.reason!=="returned" || v.risk || !(v.paid>=3 && v.inside>0 && v.duration>=v.inside) ||
        !outdoors(record.from) || !isEnvCellId(record.cell) || !(v.level>0 && m.level>0) ||
        c.now<v.at || c.now-v.at>7200000 || record.life!==m.metrics.deaths ||
        Math.abs(m.level-v.level)>Math.max(1,.2*v.level) || m.danger[record.cell]>c.now ||
        m.danger[tile(record.from)]>c.now || p && !(distance(p,record.from)<3)) return false;
    const comparison=Math.max(v.baseline,baseline());
    return comparison>0 && v.rate>comparison*1.1;
  }
  function leave() {
    if (!trip && local?.paid) {
      if (local.risk) return "costly interior";
      if (c.now-local.last>=120000) return "dry interior";
    }
    if (!trip?.seen || trip.exit) return;
    if (trip.risk) return "costly interior";
    const time=c.now-trip.entered, gap=c.now-trip.last;
    if (gap>=120000) return "dry interior";
    if (time>=240000 && gap>=45000 && pace(trip.xp,time)<.65*trip.baseline) return "slow interior";
  }
  // A previous life may have seen both ends of a short round trip.
  // Let a healthy visit sample the rooms before prioritizing a trip
  // straight back. Preserve onward travel and the normal exit decision.
  function backtrack(pose,landing) {
    if (!trip?.seen || trip.exit || !sameInterior(trip.cell,pose) || leave() ||
        m.lossAt!=null || c.now-m.recentDeaths?.at(-1)<600000) return false;
    const entry=m.portals[trip.key];
    if (entry?.at!==trip.entered || !outdoors(entry.from) ||
        !(distance(entry.from,{...landing,z:entry.from.z})<=120)) return false;
    const short=!(c.pack().kitUses>=6);
    if (short && c.now-trip.entered>=45000) return false;
    if (!trip.survey) {
      trip.survey=true;
      c.emit("interior-survey",{short});
    }
    return true;
  }
  return {paid,arrived,observe,caution,profitable,leave,sight,view,backtrack,
    sightings:()=>views.keys(),forget:key=>views.delete(key)};
}
