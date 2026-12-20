import { isEnvCellId } from "../nav_frame.js";
import { distance, tile } from "./planner.js";

const outdoors=p=>p?.objCellId && !isEnvCellId(p.objCellId);
const sameInterior=(cell,pose)=>isEnvCellId(pose?.objCellId) && cell>>>16===pose.objCellId>>>16;
const pace=(xp,ms)=>ms>0 ? Math.round(60000*xp/ms) : 0;

// Learn only from this character's own crossing. The observation is local
// to a session. A restart, a second interior or a different landing must
// never let one entrance collect another location's rewards.
export function portalVisits(c) {
  const m=c.memory;
  let trip, since, buckets=[];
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
      if (!outdoors(e.pose)) return;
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
    const prior=baseline();
    outside();
    if (trip) {
      if (!trip.seen || trip.exit || !cell || isEnvCellId(cell)) return finish("interrupted");
      trip.exit={at:c.now,cell};
      return;
    }
    // The goal alone is not proof. Require contact with the exact live
    // object on the last portal leg or a matching outstanding explicit use.
    const p=m.pending;
    const used=p?.kind==="portal" && p.guid===g?.guid && p.key===g?.key && !p.interrupted &&
      c.now>=p.sent && c.now-p.sent<=10000;
    if (!g?.wcid || g.kind!=="portal" || !outdoors(g) || !isEnvCellId(cell) ||
        !used && !(c.now>=g.contactAt && c.now-g.contactAt<=2500)) return;
    const t=m.discovery?.outing;
    const start=t?.entrance===g.key ? t.start : g.start;
    if (!(start>=0 && start<=c.now)) return;
    trip={key:g.key,cell,start,entered:c.now,level:m.level,paid:0,xp:0,
      low:1,risk:false,baseline:prior,last:c.now};
    c.emit("interior-start",{travel:c.now-start,baseline:prior});
  }
  function observe(pose,hp,stamina,quiet) {
    if (!trip) {
      if (outdoors(pose)) since ??=c.now;
      else if (since!=null) outside();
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
    if (death) {finish("death");outside();}
  }
  // Returning is optional. Charge the whole approach, hunt, exit and
  // recovery. A few cheap victories on a losing trip cannot justify it.
  function profitable(key,p) {
    const record=m.portals[key], v=record?.visit;
    if (v?.reason!=="returned" || v.risk || !(v.paid>=3 && v.inside>0 && v.duration>=v.inside) ||
        !outdoors(record.from) || !isEnvCellId(record.cell) || !(v.level>0 && m.level>0) ||
        c.now<v.at || c.now-v.at>7200000 || record.life!==m.metrics.deaths ||
        Math.abs(m.level-v.level)>Math.max(1,.2*v.level) || m.danger[record.cell]>c.now ||
        m.danger[tile(record.from)]>c.now || p && !(distance(p,record.from)<3)) return false;
    const comparison=Math.max(v.baseline,baseline());
    return comparison>0 && v.rate>comparison*1.1;
  }
  function leave() {
    if (!trip?.seen || trip.exit) return;
    if (trip.risk) return "costly interior";
    const time=c.now-trip.entered, gap=c.now-trip.last;
    if (gap>=120000) return "dry interior";
    if (time>=240000 && gap>=45000 && pace(trip.xp,time)<.65*trip.baseline) return "slow interior";
  }
  return {paid,arrived,observe,caution,profitable,leave};
}
