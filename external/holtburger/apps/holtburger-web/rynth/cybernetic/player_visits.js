import { isEnvCellId, worldXY } from "../nav_frame.js";
import { portalView, supportsFollowUp } from "./player_portals.js";
import { transferBook } from "./player_transfers.js";
import { familiarBudget, surveyBudget } from "./player_strategy.js";
import { distance, tile } from "./planner.js";
import { closesOn } from "./player_field.js";
import { expeditionBook, searchCost } from "./player_expeditions.js";
import { hourly, REVIEW_MS, walkingCost } from "./player_economy.js";

const outdoors=p=>p?.objCellId && !isEnvCellId(p.objCellId);
const sameInterior=(cell,pose)=>isEnvCellId(pose?.objCellId) && cell>>>16===pose.objCellId>>>16;
const pace=(xp,ms)=>ms>0 ? Math.round(60000*xp/ms) : 0;
const openingRange=2304;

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
  const expeditions=expeditionBook(c);
  const transfers=transferBook(c,outdoorLanding,slowProgress);
  let trip, local, since, lead, withdrawal, doorway, interrupted, walkHome, buckets=[];
  // A successful crossing can open onto unsafe ground. Keep a single
  // short observation, separate from the price of the room behind us.
  let landing;
  function nearLanding(pose,death=false,fleeing=false) {
    const l=landing;
    if (!l) return;
    const row=m.portals[l.key], elapsed=c.now-l.at;
    if (row?.at!==l.at || row?.life!==l.life || row?.cell!==l.cell ||
        row.wcid!==l.wcid || l.life+Number(death)!==m.metrics.deaths ||
        !(elapsed>=0 && elapsed<=60000 && c.now>=l.last && c.now-l.last<=2000) ||
        !outdoorLanding(pose?.objCellId) || pose.cellResolved!==true ||
        !l.point && (tile(pose)!==l.tile || pose.objCellId!==l.cell)) {
      landing=undefined;
      return;
    }
    // A loss farther out cannot mark the landing itself. Keep only
    // the uninterrupted first walk out of a short unpaid interior.
    const range=l.point ? distance(pose,l.point) : 0;
    if (elapsed>30000 || !(range<=48)) l.left=true;
    if (l.level && (m.level!==l.level || l.step && !(distance(pose,l.step)<=24))) delete l.level;
    if (l.left && !(l.level && range<=192)) {
      landing=undefined;
      return;
    }
    if (death && l.point && !l.left) {
      m.danger[l.tile]=Math.max(m.danger[l.tile] || 0,c.now+REVIEW_MS);
      c.emit("landing-loss",{key:l.key,ms:elapsed});
    }
    if (l.level) {
      if (fleeing && c.now>l.fled && c.now-l.fled<=10000) l.fleeing=c.now;
      if (death && l.left && range>48 && c.now-l.fleeing<=2000 && c.now-l.fled<=10000) {
        row.flightLoss={arrival:l.at,cell:l.cell,level:l.level,at:c.now};
        c.emit("exit-loss",{ms:elapsed,metres:Math.round(range),retreatMs:c.now-l.fled});
      }
      const step=l.step ??= {};
      step.objCellId=pose.objCellId;
      step.x=pose.x;
      step.y=pose.y;
      step.z=pose.z;
    }
    l.point ??={objCellId:pose.objCellId,x:pose.x,y:pose.y,z:pose.z};
    l.last=c.now;
  }
  function exposedLanding(key) {
    const r=m.portals[key], point=outdoorLanding(r?.cell);
    if (!point || !r.from || key!=="portal:"+r.wcid+":"+tile(r.from)) return false;
    const f=r.flightLoss;
    return m.danger[tile(point)]>c.now || !!(f && f.level===m.level && f.cell===r.cell &&
      f.arrival===r.at && f.at>f.arrival && f.at-f.arrival<=60000 &&
      f.at<=c.now && c.now-f.at<REVIEW_MS);
  }
  // A stopped approach can be followed by a long retreat. Charge only
  // consecutive observed time until free, never spawn a second search
  // or change the risk estimate of a room that was not entered.
  function finishWithdrawal(reason) {
    if (!withdrawal) return;
    const ms=withdrawal.last-withdrawal.start;
    if (ms>0) c.emit("entrance-withdrawal",{ms,reason});
    withdrawal=undefined;
  }
  function observeWithdrawal(pose,withdrawing,defender) {
    const w=withdrawal;
    if (!w) return;
    const r=m.portals[w.key], elapsed=c.now-w.last;
    if (!outdoors(pose) || pose.cellResolved===false || r?.cell!==w.cell || r?.wcid!==w.type ||
        r?.visit?.at!==w.visit || m.expeditions[w.key]?.stopped!==w.price ||
        !Number.isSafeInteger(elapsed) || elapsed<0 || elapsed>2000)
      return finishWithdrawal("interrupted");
    // A close defensive lock on the original pursuer is still a
    // consequence of this journey. Never follow it into a new hunt.
    const defending=w.foe && w.actor && defender?.guid===w.foe && defender.wcid===w.actor &&
      defender.at===c.now && defender.kind==="creature" && defender.distance>=0 && defender.distance<5 &&
      outdoors(defender) && !c.goal && !m.pending;
    if (!withdrawing && !defending) return finishWithdrawal("released");
    const end=Math.min(c.now,w.start+REVIEW_MS/2);
    w.price.ms+=end-w.last;
    w.last=end;
    if (end-w.start>=REVIEW_MS/2) finishWithdrawal("limit");
  }
  const checkpoints=[];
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
    walkHome=undefined;
    since=undefined;
    buckets=[];
    checkpoints.length=0;
  }
  // Small incidental gains can keep the XP clock fresh for an entire
  // walk. Compare total progress over two windows with this character's
  // own sustained combat earnings. Never transfer a window across a
  // level, arrival, indoor stay, rollback or session boundary.
  function checkpoint() {
    const xp=m.lastXp, at=c.now, level=m.level, last=checkpoints.at(-1);
    if (!(Number.isSafeInteger(xp) && xp>0 && level>0)) {
      checkpoints.length=0;
      return;
    }
    if (last && (xp<last.xp || level!==last.level || at<last.at || at-last.at>90000))
      checkpoints.length=0;
    if (checkpoints.length && at-last.at<60000) return;
    if (checkpoints.length===4) checkpoints.shift();
    checkpoints.push({xp,at,level});
  }
  function slowProgress() {
    const first=checkpoints[0], db=m.encounters, history=db?.levelPace, start=history?.start;
    if (checkpoints.length<4 || !(start?.level===m.level && start.at>=0 && start.at<=first.at &&
        first.level===m.level && c.now>=checkpoints[3].at && c.now-checkpoints[3].at<60000 &&
        m.lastXp>=checkpoints[3].xp)) return;
    const reliable=(ms,paid,xp)=>ms>=3600000 && paid>=64 && Number.isFinite(xp) && xp>0 ? pace(xp,ms) : 0;
    const prev=history.recent?.at(-1);
    const reference=Math.max(reliable(c.now-start.at,db.paid-start.paid,db.xp-start.linkedXp),
      prev?.from===m.level-1 && prev.to===m.level ? reliable(prev.ms,prev.paid,prev.linkedXp) : 0);
    const rate=p=>pace(m.lastXp-p.xp,c.now-p.at);
    const walk=rate(first), recent=rate(checkpoints[2]);
    if (3*Math.max(walk,recent)<2*reference) return {walk,recent,reference};
  }
  // Keep nearby payments in the same evidence bucket. When only the
  // first part ages out, the rest still counts at its own time. Store
  // at most one short list per occupied bucket, only in this session.
  function inWindow(b,start) {
    if (b.at>=start) return b.xp;
    if (!b.later || b.at+15000<=start) return 0;
    let xp=0;
    for (const p of b.later) if (p.at>=start) xp+=p.xp;
    return xp;
  }
  function baseline() {
    const t=m.discovery?.outing;
    if (t?.rate>0) return Math.round(t.rate*60000);
    const start=Math.max(since ?? c.now,c.now-300000);
    if (c.now-start<90000) return 0;
    let xp=0;
    for (const b of buckets) xp+=inWindow(b,start);
    return pace(xp,c.now-start);
  }
  // A payment made on the approach is real XP but a poor argument
  // for abandoning that same approach. Discount a concentrated burst
  // by the root sum of squares of the 15s payment buckets. One burst
  // has no independent support. Sustained earnings converge toward
  // the full field rate. Preserve the comparison made before leaving.
  function alternative(key) {
    const rate=baseline();
    if (!lead?.repeat || key!==lead.key || !lead.earned || rate<=lead.reference ||
        m.discovery?.outing || lead.start>c.now || c.now-lead.start>=lead.budget) return rate;
    const start=Math.max(since ?? c.now,c.now-300000);
    let xp=0,squares=0;
    for (const b of buckets) {
      const gain=inWindow(b,start);
      xp+=gain;
      squares+=gain*gain;
    }
    const supported=pace(Math.max(0,xp-Math.sqrt(squares)),c.now-start);
    return Math.min(rate,Math.max(lead.reference,supported));
  }
  // A long approach can empty the five-minute payment window. Keep
  // the cost of the outdoor time we displaced. Require matching field
  // and earnings records so an earlier interior cannot price itself.
  function outdoorRate() {
    const field=m.strategy?.last, end=m.economy?.last;
    if (!(field?.ms>=.75*REVIEW_MS && field.ms<=end?.ms && end.ms-field.ms<=2500 &&
        end.closed<=c.now && c.now-end.closed<=REVIEW_MS && !end.skipped &&
        end.deaths===0 && field.deaths===0 && field.paid===end.paid &&
        field.xp===end.linked && Number.isSafeInteger(field.xp) && field.xp>=0 &&
        Number.isSafeInteger(field.paid) && field.paid>=0 && !!field.xp===!!field.paid)) return;
    return field.xp*60000/field.ms;
  }
  function paid(e) {
    if (!(e.gain>0 && e.wcid && e.pose?.objCellId)) return;
    landing=undefined;
    transfers.receipt(e);
    if (lead?.opening && !lead.regained && lead.defending>0 && lead.closest>144 &&
        lead.initial-lead.best>=144 && !lead.checks && !lead.sighted && !lead.retreatPoint &&
        lead.opening===m.discovery.openings?.[lead.key] && lead.opening.inactiveAt==null &&
        !m.portals[lead.key] && m.portalFacts[lead.key]?.at===lead.appraised &&
        lead.at<c.now && !staleLead() && Number.isSafeInteger(e.gain) &&
        outdoors(e.pose) && e.pose.cellResolved===true && c.lastPenalty===0 && m.vitae===0) {
      const point=portalView(lead.opening), range=point && distance(e.pose,point);
      if (range>=lead.best+54 && Number.isFinite(range))
        lead.displaced={at:c.now,level:m.level,range,ms:0,gain:0};
    }
    if (lead?.opening) {
      lead.rewarded=true;
      // A field win does not evaluate the destination. Require another
      // real advance from here before considering any wider turn.
      if (lead.walkPenalty && lead.start<c.now && Number.isSafeInteger(e.gain) &&
          outdoors(e.pose) && e.pose.cellResolved!==false)
        lead.fieldPay={at:c.now,gap:lead.best};
    }
    finishWithdrawal("combat");
    // Resuming an exit comparison after a round trip never transfers
    // a payment from an intervening room to the original entrance.
    if (trip?.loops && !trip.exit) finish("interrupted");
    if (!trip) {
      if (!outdoors(e.pose)) {
        if (local && sameInterior(local.cell,e.pose)) {
          local.paid++;
          local.last=c.now;
        }
        return;
      }
      since ??= c.now;
      if (lead?.repeat && lead.start<c.now && Number.isSafeInteger(e.gain)) {
        lead.earned+=e.gain;
        lead.paid++;
        if (lead.transfer) lead.paidAt=c.now;
      }
      const last=buckets.at(-1);
      if (last && c.now-last.at<15000) {
        last.xp+=e.gain;
        if (c.now>last.at) {
          const later=last.later ??= [];
          const prior=later.at(-1);
          if (prior?.at===c.now) prior.xp+=e.gain;
          else {
            // Overflow stays in the total at the earlier time, so it
            // can never give stale earnings a longer life.
            if (later.length>=16) later.shift();
            later.push({at:c.now,xp:e.gain});
          }
        }
      } else {
        buckets.push({at:c.now,xp:e.gain});
        if (buckets.length>21) buckets.shift();
      }
      return;
    }
    if (!trip.exit && trip.seen && sameInterior(trip.cell,e.pose)) {
      trip.paid++;
      trip.xp+=e.gain;
      trip.largest=Math.max(trip.largest || 0,e.gain);
      trip.last=c.now;
      measureCost();
      // Keep receipts from this visit separate from earlier hunts.
      // No names or targets are needed to justify a later walk.
      const {objCellId,x,y,z}=e.pose;
      if (![x,y,z].every(Number.isFinite)) return;
      const cells=trip.rooms ??= new Map();
      const row=cells.get(objCellId) || {paid:0,xp:0};
      cells.delete(objCellId);
      if (cells.size>=16) cells.delete(cells.keys().next().value);
      // The first payment after a check is evidence for a new visit.
      // Reaching the room, opening a container or seeing a spawn is not.
      if (!row.paid) {
        row.first=c.now;
        const check=row.checked;
        if (check && !check.repaid && c.now>check.at && c.now-check.at<=90000) {
          check.repaid=true;
          trip.repaid=(trip.repaid || 0)+1;
        }
        delete row.checked;
      }
      row.point={objCellId,x,y,z};
      row.paid++;
      row.xp+=e.gain;
      row.at=c.now;
      cells.set(objCellId,row);
    }
  }
  // Price the gaps between the player's own paid wins, including the
  // stamina spent on misses and movement. Healing cannot hide a cost.
  function measureCost() {
    const pool=m.encounters?.pools?.[3], max=c.stats?.vitals?.[3]?.max;
    const health=m.encounters?.pools?.[1]?.spent ?? 0;
    if (!Number.isSafeInteger(pool?.spent) || !Number.isSafeInteger(pool.drops) ||
        !Number.isFinite(health) || !(max>0)) {trip.cost=undefined;return;}
    const a=trip.cost;
    if (!a || max!==a.max || pool.spent<a.last || health<a.health || pool.drops<a.drops ||
        c.now-a.at>300000) {
      trip.cost={at:c.now,max,health,start:pool.spent,last:pool.spent,drops:pool.drops,peak:0,n:0};
      return;
    }
    a.peak=Math.max(a.peak,pool.spent-a.last);
    a.last=pool.spent;
    a.n++;
  }
  function rested() {
    return !!(trip?.seen && !trip.exit && trip.rested===trip.paid && !trip.risk);
  }
  function resumeHunt() {
    const a=trip?.cost, pool=m.encounters?.pools?.[3], health=m.encounters?.pools?.[1]?.spent ?? 0;
    const stamina=c.stats?.vitals?.[3];
    if (!a || a.n<7 || !betweenFights() || leave() || trip.low<.95 ||
        trip.paid-(trip.rested || 0)<6 || c.now-trip.last>=90000 ||
        !(pool?.spent>=a.last && pool.drops-a.drops>=a.n && a.last>a.start &&
          health>=a.health && health-a.health<=.08*c.stats.vitals[1].max && stamina?.max===a.max)) return false;
    // Keep the usual 35% stop floor plus the costliest interval and
    // four average intervals in reserve. Resume no lower than 60%.
    const peak=Math.max(a.peak,pool.spent-a.last), mean=(pool.spent-a.start)/a.n;
    const required=Math.ceil(Math.max(.6*a.max,.35*a.max+peak+4*mean));
    if (!(stamina.current>=required && stamina.current<.75*a.max)) return false;
    trip.rested=trip.paid;
    c.emit("interior-ready",{paid:trip.paid,peak,spent:pool.spent-a.start,intervals:a.n,
      required,stamina:stamina.current,max:a.max,gap:c.now-trip.last});
    return true;
  }
  function browsing(ms) {
    if (trip?.seen && !trip.exit && ms>0 && Number.isFinite(ms))
      trip.browsing=(trip.browsing || 0)+ms;
  }
  const browsed=()=>!!(trip?.seen && !trip.exit && trip.paid>=6 && trip.browsing>=30000);
  function finish(reason) {
    if (!trip) return;
    const t=trip;
    trip=undefined;
    const duration=c.now-t.start, inside=(t.exit?.at ?? c.now)-t.entered;
    const result={reason,at:c.now,level:t.level,paid:t.paid,xp:t.xp,inside,duration,travel:t.entered-t.start,
      recovery:t.exit?c.now-t.exit.at:0,lowHp:Math.floor(t.low*100),risk:t.risk,
      baseline:t.baseline,rate:pace(t.xp,duration),...(t.browsing && {browseMs:t.browsing})};
    if (t.explored) result.roomsSeen=t.explored.size;
    if (t.checks>0) {
      result.roomChecks=t.checks;
      result.roomsRepaid=t.repaid || 0;
      if (t.pairs) result.pairedChecks=t.pairs;
    }
    const record=m.portals[t.key];
    if (record?.at===t.entered && record.cell===t.cell) {
      record.visit=result;
      transfers.finish(t,result,record);
      expeditions.learn(t.key,record);
    }
    c.emit("interior-result",result);
  }
  function priceDoorway(g) {
    // Entering a building clears the outdoor payment buckets before
    // a possible transfer. Preserve their price for this walk only.
    doorway={key:g.key,start:g.start,prior:alternative(g.key)};
  }
  function arrived(g,cell,walk) {
    // A teleport during a walk does not establish what caused it. Require
    // the same evidence for the route, the spell link and the visit. An
    // outstanding use takes precedence over an earlier close approach.
    const p=m.pending;
    const crossed=!!(cell && g?.kind==="portal" && g.guid && g.wcid && g.key &&
      (p ? p.kind==="portal" && p.guid===g.guid && p.key===g.key && !p.interrupted && !p.refused &&
        p.sent>=g.start && c.now>=p.sent && c.now-p.sent<=10000 :
        g.contactAt>=g.start && c.now>=g.contactAt && c.now-g.contactAt<=(g.earlyContact?500:2500)));
    landed(crossed ? g : undefined,cell);
    if (!crossed && walk && p && p===walk.order && p.kind==="recall" && p.destination===cell &&
        !p.refused && !p.interrupted && !p.errorCode && !p.trapped && !p.provision && !p.stalls &&
        walk.home===m.sanctuary && walk.home.at===walk.bound && walk.home.objCellId===cell && outdoorLanding(cell) &&
        walk.until===m.cooldown.recall && walk.until>c.now && c.now>=p.sent && c.now-p.sent<=30000)
      walkHome={...walk,at:c.now};
    return crossed;
  }
  function landed(g,cell) {
    const point=g && Number.isSafeInteger(cell) && cell>0 && cell<=0xffffffff && outdoorLanding(cell);
    landing=point && g.key==="portal:"+g.wcid+":"+tile(g) && g.objCellId!==cell ?
      {tile:tile(point),cell,key:g.key,wcid:g.wcid,at:c.now,last:c.now,life:m.metrics.deaths} : undefined;
    if (landing && trip?.seen && !trip.risk && !trip.paid && !trip.exit && trip.level===m.level &&
        sameInterior(trip.cell,g) && c.now>=trip.entered && c.now-trip.entered<120000)
      landing.level=m.level;
    transfers.crossing(trip,g,cell,local);
    finishWithdrawal("transfer");
    views.clear();
    local=undefined;
    const prior=g?.enter && g.inRoom && doorway?.key===g.key && doorway.start===g.start ?
      doorway.prior : alternative(g?.key), search=lead;
    doorway=undefined;
    lead=undefined;
    interrupted=undefined;
    outside();
    if (trip) {
      if (!trip.seen || trip.exit || !cell || isEnvCellId(cell)) return finish("interrupted");
      trip.exit={at:c.now,cell,...(g && {key:g.key})};
      return;
    }
    if (!portalView(g) || !isEnvCellId(cell) || isEnvCellId(g.objCellId) &&
        (!g.enter || !g.inRoom || g.objCellId>>>16===cell>>>16)) return;
    const t=m.discovery?.outing;
    const start=t?.entrance===g.key || t?.sought===g.key ? t.start :
      search?.key===g.key && search.start<=g.start ? search.start : g.start;
    if (!(start>=0 && start<=c.now)) return;
    const earlier=search?.key===g.key && start===search.start ? search.outside : undefined;
    const field=outdoorRate();
    const comparison=prior>0 || earlier!=null || field!=null ?
      Math.max(prior,earlier || 0,field || 0) : undefined;
    trip={key:g.key,cell,start,entered:c.now,level:m.level,paid:0,xp:0,
      low:1,risk:false,baseline:prior,last:c.now,comparison,
      penalty:m.vitae===c.lastPenalty ? m.vitae : undefined};
    const a=m.portalFacts?.[g.key];
    if (a?.wcid===g.wcid && a.advertised!=null && a.at<=c.now && c.now-a.at<=40000)
      trip.signature=a.advertised;
    c.emit("interior-start",{travel:c.now-start,baseline:prior,
      ...(comparison!=null && {comparison:Math.round(comparison)}),
      ...(search?.key===g.key && start===search.start && search.paid &&
        {approachXp:search.earned,approachPaid:search.paid})});
  }
  function observe(pose,hp,stamina,quiet,withdrawing=false,defender,visible) {
    if (interrupted && (!outdoors(pose) || c.now>=interrupted.deadline)) interrupted=undefined;
    if (landing) nearLanding(pose,false,withdrawing && !quiet);
    transfers.follow(pose,hp);
    if (!trip) {
      trip=transfers.rejoin(pose,hp,quiet && !withdrawing);
      if (trip) local=undefined;
    }
    if (lead && outdoors(pose)) measureSearch(pose,hp,stamina,quiet,defender);
    if (lead?.opening) checkView(pose,visible);
    if (withdrawal) observeWithdrawal(pose,withdrawing,quiet?undefined:defender);
    for (const [key,v] of views) if (!sameInterior(v.cell,pose) || c.now-v.at>1800000) views.delete(key);
    if (!trip) {
      if (outdoors(pose)) {
        since ??=c.now;
        checkpoint();
        local=undefined;
      } else {
        if (since!=null) outside();
        // Even after a login or an unexplained landing we can observe
        // this stay. It can justify leaving, never credit an entrance.
        if (isEnvCellId(pose?.objCellId)) {
          if (!local || !sameInterior(local.cell,pose))
            local={cell:pose.objCellId,paid:0,last:c.now,entered:c.now,seen:c.now,
              level:m.level,life:m.metrics.deaths};
          if (c.now<local.seen || c.now-local.seen>10000 || !(hp>=.9) || !quiet ||
              pose.cellResolved!==true || withdrawing) {
            local.unsure=true;
            local.quietSince=undefined;
          } else local.quietSince ??= c.now;
          local.seen=c.now;
          if (hp<.6) local.risk=true;
        }
      }
      return;
    }
    trip.low=Math.min(trip.low,hp);
    if (hp<.6) trip.risk=true;
    if (!trip.exit) {
      if (sameInterior(trip.cell,pose)) {
        trip.seen=true;
        // Only newly occupied rooms can extend the initial search.
        // Reversals, views through walls and repeated ticks do not.
        if (quiet && !withdrawing && pose.cellResolved===true && hp>=.9 && stamina>=.65 &&
            !trip.risk && !trip.hub && !trip.loops && !m.pending) {
          const explored=trip.explored ??= new Set();
          if (explored.size<64 && !explored.has(pose.objCellId)) {
            explored.add(pose.objCellId);
            trip.newRoom=c.now;
          }
        }
        if (trip.recheck) reconsider(pose,hp,stamina,quiet);
        if (trip.continued && !reserveForHunt()) delete trip.continued;
        return;
      }
      if (!trip.seen && c.now-trip.entered<=5000) return;
      if (!trip.seen || !outdoors(pose)) return finish("interrupted");
      trip.exit={at:c.now,cell:pose.objCellId};
    }
    if (!outdoors(pose) || trip.exit.cell>>>16!==pose.objCellId>>>16 && !trip.exit.seen)
      return finish("interrupted");
    trip.exit.seen=true;
    if (pose.cellResolved!==false && trip.exit.cell>>>16===pose.objCellId>>>16)
      trip.exit.resolved=true;
    if (c.now-trip.exit.at>=120000) finish("recovery");
    else if (quiet && hp>=.9 && stamina>=.75) finish("returned");
  }
  // Leave the danger mark and withdrawal in the expedition record.
  // A cheap timeout or a failed defensive reply can justify one
  // different branch after actually escaping to a safe room.
  function reserveForHunt() {
    return trip.low>=.75 && c.lastPenalty===0 && trip.penalty===0 && m.vitae===0 && m.lossAt==null &&
      !m.recentDeaths?.some(t=>c.now-t<REVIEW_MS) && c.pack?.().kitUses>=12;
  }
  function stillPaying() {
    return c.now>=trip.last && c.now-trip.last<90000 && reserveForHunt() && earning();
  }
  function reconsider(pose,hp,stamina,quiet) {
    const r=trip.recheck;
    if (c.now<r.at || c.now-r.at>=45000 ||
        !(r.reply ? reserveForHunt() && trip.low>=.9 && c.now-trip.last<120000 : stillPaying())) {
      delete trip.recheck;
      return;
    }
    if (!quiet || hp<.95 || stamina<.75 || pose.cellResolved!==true ||
        pose.objCellId===r.room || m.danger[pose.objCellId]>c.now || m.pending || c.goal) {
      delete r.clear;
      return;
    }
    if (!r.clear || r.clear.room!==pose.objCellId || c.now<=r.clear.at || c.now-r.clear.at>2000) {
      r.clear={room:pose.objCellId,at:c.now};
      return;
    }
    if (c.now-r.clear.at<1000) return;
    delete trip.recheck;
    trip.continued=true;
    c.emit("interior-recovered",{ms:c.now-r.at,paid:trip.paid,spent:Math.round(1000*r.cost),
      ...(r.reply && {reply:true}),rate:pace(trip.xp,c.now-trip.start),
      ...(trip.comparison!=null && {comparison:Math.round(trip.comparison)})});
  }
  function caution(death=false,foe,cost,reply=false) {
    if (!death && landing?.level && landing.point && landing.fled==null) landing.fled=c.now;
    if (death && landing) {
      nearLanding(c.bot.host.snap?.pose,true);
      landing=undefined;
    }
    transfers.caution(death);
    interrupted=death ? undefined : interruptedWalk();
    if (lead) endSearch("danger",foe);
    if (interrupted) interrupted.delay=m.cooldown["seek:"+interrupted.key];
    m.cooldown.surveyPortal=c.now+120000;
    if (trip) {
      delete trip.recheck;
      delete trip.continued;
      const pose=c.bot.host.snap?.pose;
      if (reply && !death && !trip.risk && trip.seen && !trip.exit && !trip.hub &&
          cost>=0 && cost<=.08 && trip.low>=.9 && reserveForHunt() &&
          foe?.at===c.now && sameInterior(trip.cell,foe) && sameInterior(trip.cell,pose) &&
          pose.cellResolved===true) trip.recheck={room:pose.objCellId,at:c.now,cost,reply:true};
      if (!death && !trip.risk && trip.seen && !trip.exit && trip.paid>=8 &&
          c.now-trip.entered>=180000 && Number.isFinite(cost) && cost>=0 && cost<=.25 &&
          foe?.kind==="creature" && foe.at===c.now && foe.level>0 && foe.level<=m.level &&
          sameInterior(trip.cell,foe) && sameInterior(trip.cell,pose) && pose.cellResolved!==false &&
          stillPaying()) trip.recheck={room:pose.objCellId,at:c.now,cost};
      trip.risk=true;
    }
    if (local) local.risk=true;
    if (death) {finishWithdrawal("death");local=undefined;views.clear();finish("death");outside();}
  }
  // Returning is optional. Charge the whole approach, hunt, exit and
  // recovery. A few cheap victories on a losing trip cannot justify it.
  function profitable(key,p) {
    const record=m.portals[key], v=record?.visit, attempt=m.places[key];
    // Failures are lifetime counts. A later successful crossing can
    // resolve a refusal, while a new refusal cancels an old opportunity.
    if (attempt?.failures && (attempt.streak!==0 || attempt.outcome!=="success")) return false;
    if (!v || !portalView(record.from) || !isEnvCellId(record.cell) ||
        m.danger[tile(portalView(record.from))]>c.now ||
        m.danger[record.cell]>c.now || m.danger[tile(record.from)]>c.now ||
        p && !(distance(p,record.from)<3)) return false;
    const quote=expeditions.quote(key);
    if (!quote && m.expeditions?.[key]) return false;
    // A one-off withdrawal can end today's visit. A later, inexpensive
    // return still requires a fresh safety window and sufficient stock.
    if (c.lastPenalty>5 || quote?.concern || quote?.n>1)
      return qualified(key,p,0,quote,Math.max(v.baseline,alternative(key)));
    if (v.reason!=="returned" || v.risk || !(v.paid>=3 && v.inside>0 && v.duration>=v.inside) ||
        !(v.level>0 && m.level>0) ||
        c.now<v.at || c.now-v.at>7200000 || record.life!==m.metrics.deaths ||
        Math.abs(m.level-v.level)>Math.max(1,.2*v.level)) return false;
    const comparison=Math.max(v.baseline,alternative(key));
    return comparison>0 && v.rate>comparison*1.1;
  }
  // Only the player's own confirmed change can lower the penalty on
  // a walk already in progress. Keep its original time, price, proof
  // requirements and identity. Never modify a live contact attempt.
  function recovered(from,to) {
    if (!lead?.fieldSurvey || lead.penalty!==from || !(to>=0 && to<from) ||
        c.lastPenalty!==to || staleLead() || m.lossAt!=null ||
        c.goal?.kind==="portal" || m.pending?.kind==="portal") return;
    lead.penalty=to;
    c.emit("entrance-recovery",{from,to,elapsed:c.now-lead.start});
  }
  function fieldTrial(key) {
    return c.lastPenalty>5 || !!(key && lead?.fieldSurvey && lead.key===key);
  }
  // After sustained trouble on foot, one appraised outdoor trial can
  // compete with more walking. A proven interchange can bid for the
  // same trial after a fresh sighting. Never renew a failed route,
  // carry a lead through a fight or enter a building during recovery.
  function surveyAllowance(key,inspect=false) {
    const approach=lead?.fieldSurvey && lead.key===key;
    if (approach && lead.inspect && lead.near!=null && c.now-lead.near>=5000 &&
        !(c.goal?.fieldSurvey && c.goal.key===key)) return;
    if (!(fieldTrial(key) && c.lastPenalty>=0 && c.lastPenalty<20 && m.vitae===c.lastPenalty &&
        m.lossAt==null && m.recoveringSince==null && c.pack?.().kitUses>=12) ||
        c.bot.host.has?.("RecallToLifestone")===false || c.bot.host.snap?.pose?.cellResolved===false ||
        m.cooldown.fieldSurvey>c.now && !approach && !(key && c.goal?.fieldSurvey && c.goal.key===key)) return;
    if (key) {
      const a=m.portalFacts?.[key], p=m.discovery?.openings?.[key];
      if (!a || !outdoors(p) || key!=="portal:"+a.wcid+":"+tile(p) ||
          m.places[key]?.failures || m.places[key]?.deaths || m.cooldown[key]>c.now ||
          m.cooldown["seek:"+key]>c.now || m.danger[tile(p)]>c.now || !c.portalBook.allows(key)) return;
      const r=m.portals[key];
      if (approach && lead.observed && (!(distance(p,lead.observed)<1) ||
          lead.marker!=null && lead.marker!==a.advertised)) return;
      if (inspect) {
        // An old appraisal can justify looking again. It cannot pass
        // surveyReady or supply a contact. Starting a walk does not
        // establish that we got close enough to inspect the portal.
        const age=c.now-p.at;
        const another=p.checked==null || !p.inspectionSpent && p.checked>=p.at &&
          c.now-p.checked>=REVIEW_MS && m.economy.last?.closed>p.checked;
        if (r || p.inactiveAt!=null || !(a.at>=0 && a.at<=c.now && c.now-a.at<6*3600000 &&
            p.at>=0 && age>=0 && age<6*3600000) || !(approach && lead.inspect) &&
            (!another || age<REVIEW_MS)) return;
      } else if (!(a.at<=c.now && c.now-a.at<REVIEW_MS &&
          p.triggerAt<=c.now && c.now-p.triggerAt<REVIEW_MS)) return;
      if (r && !(m.transfers?.[key] && r.visit?.paid===0 && outdoors(r.from) &&
          r.wcid===a.wcid && distance(r.from,p)<1 && r.visit.lowHp-c.lastPenalty>=70)) return;
    }
    const budget=inspect ? familiarBudget(m,c.now) : surveyBudget(m,c.now);
    if (!approach || !budget) return budget;
    const left=Math.min(budget,lead.budget)-(c.now-lead.start);
    if (left>0 && !staleLead() && lead.penalty===c.lastPenalty) return left;
  }
  // A voluntary search needs a way out. A small, currently visible
  // penalty after recovery need not veto a travel decision. It never
  // changes the opponent limits or the clearance required for the walk.
  function travelWindow(allowance,earned=false,delay=600000) {
    return !!(outdoors(c.bot.host.snap?.pose) && m.discovery?.blocks?.count>=8 &&
      typeof c.bot.host.RecallToLifestone==="function" && (earned || !(m.cooldown.recall>c.now)) &&
      !(m.cooldown.surveyPortal>c.now) && !m.discovery.outing && !trip && m.lossAt==null &&
      !m.recentDeaths?.some(at=>c.now-at<delay) && (!c.lastPenalty ||
        m.vitae===c.lastPenalty && m.vitae>0 && (m.vitae<15 || allowance)));
  }
  // Keep the normal travel reserve. A smaller pack can cover a known
  // return only if recent urgent treatments conservatively cover six
  // successes and a full health pool beyond the stressed prior dip.
  function supplied(v) {
    const count=c.pack?.().kitUses;
    if (count>=12) return true;
    if (!(count>=6 && v.lowHp<=100)) return false;
    const reserve=c.measuredReserve?.();
    const dip=(100-v.lowHp+c.lastPenalty)/100;
    return !!(reserve?.charges<=count && reserve.successes>=6 &&
      reserve.successes<=reserve.charges && reserve.pools>=1+dip);
  }
  // Keep a constrained field trial separate from a proven hunting
  // return. For a return, stress the minimum by the full penalty.
  function surveyReady(key,hunting=false) {
    if (!fieldTrial(key)) return travelWindow();
    if (!key) return false;
    if (!m.portals[key]) {
      const budget=surveyAllowance(key);
      return !!budget && travelWindow(budget);
    }
    if (!hunting && m.transfers?.[key] && transfer(key)) return true;
    if (!travelWindow()) return false;
    const v=key && m.portals[key]?.visit, last=m.economy?.last;
    return !!(v?.reason==="returned" && v.level<=m.level && v.paid>=16 &&
      v.inside>=300000 && v.lowHp-c.lastPenalty>=60 && v.at<=c.now && c.now-v.at<=86400000 &&
      last?.ms>=REVIEW_MS*.75 && !last.skipped && last.deaths===0 &&
      last.closed<=c.now && c.now-last.closed<=REVIEW_MS && last.rate>=0 &&
      !m.recentDeaths?.some(at=>c.now-at<REVIEW_MS) && supplied(v));
  }
  function returnValue(q) {
    return c.lastPenalty>5 ? Math.min(q.lower,q.value)*(1-c.lastPenalty/100) : q.value;
  }
  // A death far out in the field need not erase a short, clean
  // visit. Require a later confirmed bind that actually shortens
  // the approach by a landblock, and be closer still on foot.
  function closerHome(key,rec,pose) {
    const v=rec.visit, from=rec.from, home=m.sanctuary, old=m.previousHomes?.[0];
    const loss=m.recentDeaths?.at(-1), site=m.deathSite, a=m.portalFacts?.[key], place=m.places[key];
    if (!(Number.isSafeInteger(rec.life) && rec.life>=0 && rec.life<m.metrics.deaths &&
          v.at===rec.at+v.inside && v.at<loss && loss<home?.at && home.at<=c.now && home.wcid>0 &&
          v.paid>=4 && v.level<=m.level && m.level-v.level<=1 &&
          c.lastPenalty>=0 && c.lastPenalty<=5 && c.lastPenalty===m.vitae &&
          v.lowHp-c.lastPenalty>=90 && pose?.cellResolved===true &&
          place?.at===rec.at && place.outcome==="success" && !place.deaths &&
          a?.at>=rec.at && [pose,from,home,old,site].every(p=>p && outdoorLanding(p.objCellId) &&
            [p.x,p.y,p.z].every(Number.isFinite))) ||
        accessStop(key,rec,from,a,from,lead)) return false;
    const d=distance(home,from);
    if (!(d+192<=distance(old,from) && distance(pose,from)<d &&
          distance(site,from)>=192 && distance(site,pose)>=192)) return false;
    const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
    const [u,vv]=worldXY(from.objCellId,from.x,from.y);
    const [aX,aY]=worldXY(site.objCellId,site.x,site.y);
    return !closesOn(u-x,vv-y,aX-x,aY-y,192);
  }
  // A fresh comparison on a paid return can count the distance already
  // covered. Never use elapsed time alone. Bound the adjustment by the
  // original estimate and quiet walking observed on this search.
  function returnQuote(key,walk) {
    const rec=m.portals[key], pose=c.bot.host.snap?.pose;
    let advanced=0;
    if (lead?.key===key && lead.repeat && !lead.transfer && !lead.fieldSurvey && lead.paid>0 &&
        lead.walkMs>0 && lead.walk>0 && lead.initial>0 && lead.best<lead.initial-18 &&
        lead.cell===rec?.cell && lead.visit===rec?.visit?.at && !staleLead() &&
        c.lastPenalty===0 && m.vitae===0 && !m.discovery?.outing && outdoors(pose) && pose.cellResolved!==false) {
      const view=portalView(rec.from), d=view && distance(pose,view);
      if (Number.isFinite(d) && d>=0 && d<lead.initial-18 && (d<=72 || walk>0))
        advanced=Math.min(lead.walkMs,lead.walk*(1-d/lead.initial));
    }
    const q=expeditions.quote(key,walk,advanced);
    // The first paid return might be too small to support a regular
    // commute. It can justify one follow-up at a steeper discount.
    // Keep the lower estimate for ranking and for every check en route.
    if (!q || q.canRetry || q.blocked || q.concern || q.n!==1 || !supplied(rec.visit)) return q;
    const s=m.expeditions[key],v=rec.visit;
    if (s.deaths || s.returns!==1 || v.reason!=="returned" || v.risk!==false ||
        !(v.inside>=120000 && v.paid>=3 && v.lowHp>=90 && v.baseline>=0 &&
          v.at<=c.now && c.now-v.at<86400000)) return q;
    const recent=!s.stopped && v.baseline>0 && c.now-v.at<=7200000;
    const current=recent && walk>0 && c.lastPenalty===0 && m.vitae===0 &&
      rec.life===m.metrics.deaths && v.level===m.level;
    // A long, dry approach can erase the preceding five-minute rate.
    // Keep the full travel bill and compare a discounted sample with
    // current outdoor opportunities all the way to the live door.
    const follow=supportsFollowUp(s,m.level) && c.lastPenalty===0 && m.vitae===0 &&
      !m.recentDeaths?.some(t=>c.now-t<REVIEW_MS) && (!s.stopped || c.now-s.stopped.at>=3*REVIEW_MS) &&
      v.rate>1.15*v.baseline && (v.baseline>0 || alternative(key)>0 || outdoorRate()>0) &&
      v.at===rec.at+v.inside+v.recovery && !m.portalDenials?.[key] && !m.transfers?.[key];
    if (!current && !(recent && closerHome(key,rec,pose)) && !follow) return q;
    const value=Math.min(q.value,q.estimate-q.noise)*(1-c.lastPenalty/100);
    return value>0 ? {...q,value,sampleReturn:true,...(follow && {outside:outdoorRate()})} : q;
  }
  // A safe, well sampled interior need not lose its value forever
  // because the outdoor run five minutes before it happened to pay well.
  // Compare against a new window, including the cost of getting there.
  function pays(key,p,walk=0,review,earned=false) {
    if (earned && !(walk>0)) return false;
    if (profitable(key,p) && !walk) return true;
    return qualified(key,p,walk,returnQuote(key,walk),alternative(key),review,earned);
  }
  // One intervening fight does not establish a productive area. Only
  // continue the same witnessed journey, with fresh evidence of both
  // progress and recovery. The interchange still pays for the wait.
  function advancingTransfer(key) {
    if (!lead?.transfer || !lead.repeat || lead.fieldSurvey || lead.key!==key ||
        lead.level!==m.level || !(m.level>0 && c.lastPenalty>=0 && c.lastPenalty<=5 &&
          m.vitae===c.lastPenalty && lead.paid===1 && lead.earned>0 &&
          lead.paidAt>lead.start && lead.paidAt===m.economy?.productive &&
          lead.walkMs>=12000 && lead.initial>144 && lead.best<lead.initial-18) ||
        staleLead() || m.pending || !(c.pack?.().kitUses>=6)) return false;
    const r=m.portals[key], sample=lead.reading, pose=c.bot.host.snap?.pose;
    if (r?.cell!==lead.cell || r?.visit?.at!==lead.visit || !sample?.quiet || sample.at!==c.now ||
        !(sample.hp>=.95 && sample.stamina>=.8) || !outdoors(pose) || pose.cellResolved!==true ||
        !portalView(r.from)) return false;
    const d=distance(pose,portalView(r.from));
    return d<lead.initial-18 && d<=lead.best+18;
  }
  function transfer(key,p,walk=0) {
    if (!m.transfers?.[key]) return;
    const budget=fieldTrial(key) ? surveyAllowance(key) : undefined;
    if (fieldTrial(key) && !budget || !travelWindow(budget)) return;
    return transfers.value(key,p,walk,budget,advancingTransfer(key));
  }
  // A first success has an exact action duration. Later place costs
  // are averages. Never subtract an estimate from the time inside.
  function firstCrossing(key,r) {
    const a=m.places[key];
    return a?.outcome==="success" && a.at===r.at && a.success===1 && a.failures===0 &&
      a.deaths===0 && Number.isSafeInteger(a.cost) && a.cost>0 ? a.cost : undefined;
  }
  // A healthy visit spent almost entirely taking the way back has
  // very little evidence about the rooms. Keep the dry result and its
  // full delay. Permit one more sample, without credit for any income.
  function secondLook(key,p) {
    const r=m.portals[key], v=r?.visit;
    if (v?.reason!=="returned" || v.paid!==0 || v.xp!==0 || v.risk!==false || v.recovery!==0 ||
        !(v.level===m.level && v.lowHp===100 && v.inside>0 && v.inside<120000 && v.travel>=0 &&
          v.duration===v.inside+v.travel && v.at===r.at+v.inside && r.at>=0 &&
          c.now-v.at>=REVIEW_MS && c.now-v.at<4*REVIEW_MS) ||
        !Number.isSafeInteger(r.life) || r.life!==m.metrics.deaths || !isEnvCellId(r.cell) ||
        !outdoors(r.from) || p?.objCellId!==r.from.objCellId || !(distance(p,r.from)<1) ||
        !firstCrossing(key,r) || c.lastPenalty!==0 || m.vitae!==0 || !stocked() ||
        m.transfers?.[key] || !travelWindow()) return false;
    const death=m.deathSite, last=m.recentDeaths?.at(-1);
    if (m.danger[r.cell]>c.now || death && (last==null || c.now-last<4*REVIEW_MS) &&
        (isEnvCellId(death.objCellId) ? sameInterior(r.cell,death) : distance(r.from,death)<192)) return false;
    const s=m.expeditions[key], a=m.portalFacts?.[key], q=m.discovery.openings?.[key];
    if (s?.history?.n!==1 || s.dry!==1 || s.returns!==1 || s.paid!==0 || s.deaths!==0 ||
        s.withdrawals!==0 || s.stopped || s.at!==v.at || s.cell!==r.cell || s.wcid!==r.wcid ||
        !(s.until>=v.at+REVIEW_MS && s.until<=c.now && s.from?.objCellId===r.from.objCellId &&
          distance(s.from,r.from)<1 && a?.at>=r.at && q?.at>=r.at && q.at<=c.now &&
          q.objCellId===r.from.objCellId && q.inactiveAt==null && distance(q,r.from)<1) ||
        accessStop(key,r,r.from,a,r.from)) return false;
    let exit;
    for (const k in m.portals) {
      const e=m.portals[k];
      if (e.at!==v.at) continue;
      const landing=outdoorLanding(e.cell), cost=firstCrossing(k,e);
      if (exit || e.life!==r.life || !sameInterior(r.cell,e.from) || !landing || m.danger[e.from.objCellId]>c.now ||
          k!=="portal:"+e.wcid+":"+tile(e.from) || !(e.wcid>0 && cost<=v.inside &&
          v.inside-cost<8000 && distance(r.from,{...landing,z:r.from.z})<=120)) return false;
      exit=true;
    }
    if (!exit || !p.guid) return !!exit;
    if (p.wcid!==r.wcid) return false;
    const live=c.portalBook.read(p,key,undefined,true);
    return !!live && c.portalBook.allows(key) && c.portalBook.contactEvidence(p,key,live)===true;
  }
  // A scout can see the entrance of a clean, productive first trip
  // again long after leaving the area. Price just one live second look.
  // No remembered position can start a search under this rule.
  function paidSight(key,p) {
    const rec=m.portals[key], v=rec?.visit, pose=c.bot.host.snap?.pose;
    if (!v || !p?.guid || p.at!==c.now || p.kind!=="portal" || p.wcid!==rec.wcid ||
        !outdoors(p) || !outdoors(rec.from) || p.objCellId!==rec.from.objCellId ||
        p.cellResolved===false || p.uncertainPosition || pose?.cellResolved!==true ||
        !(distance(rec.from,p)<1 && distance(pose,p)<=48 && p.distance<=48) ||
        !isEnvCellId(rec.cell) || m.transfers?.[key] || m.portalDenials?.[key] ||
        lead && lead.key!==key || m.cooldown.fieldSurvey>c.now ||
        m.danger[rec.cell]>c.now || m.danger[tile(pose)]>c.now ||
        m.places[key]?.failures || m.places[key]?.deaths || m.recoveringSince!=null ||
        !(since!=null && c.now-since>=180000 && c.pack?.().kitUses>=12 &&
          c.lastPenalty>=0 && c.lastPenalty<15 && m.vitae===c.lastPenalty &&
          travelWindow(undefined,false,180000))) return;
    if (v.reason!=="returned" || v.risk!==false || v.recovery!==0 ||
        !(v.paid>=3 && v.inside>=120000 && v.lowHp>=90 && v.baseline>0 &&
          v.at===rec.at+v.inside && c.now-v.at>=REVIEW_MS && c.now-v.at<=86400000 &&
          v.level>0 && m.level>=v.level && m.level-v.level<=Math.max(1,.2*v.level) &&
          rec.life>=0 && rec.life<=m.metrics.deaths)) return;
    const death=m.deathSite, recent=m.recentDeaths?.filter(t=>c.now-t<4*REVIEW_MS) || [];
    if (recent.length>1 || recent.length && !death ||
        death && (isEnvCellId(death.objCellId) ? sameInterior(rec.cell,death) :
          !(distance(rec.from,death)>=192 && distance(pose,death)>=192))) return;
    const facts=m.portalFacts?.[key], last=m.economy?.last;
    if (!(last?.ms>=REVIEW_MS*.75 && last.closed<=c.now && c.now-last.closed<=REVIEW_MS &&
          !last.skipped && last.rate>=0 && last.deaths>=0 && last.deaths<=1 && facts?.advertised>0 &&
          c.portalBook.contactEvidence(p,key,facts)===true) ||
        accessStop(key,rec,p,facts,p)) return;
    const q=expeditions.quote(key), s=m.expeditions[key];
    if (!q || q.n!==1 || q.blocked || q.concern || s.returns!==1 || s.stopped ||
        s.deaths || s.withdrawals || s.dry) return;
    if (c.lastPenalty<=5 && travelWindow() && profitable(key,p)) return;
    // Charge the whole original walk, a payment uncertainty allowance
    // and current vitae. Keep both field comparisons and the last window.
    const field=Math.max(last.rate,60*v.baseline,60*alternative(key));
    const value=Math.min(q.value,q.estimate-q.noise)*(1-c.lastPenalty/100);
    if (value>1.15*field) return facts.advertised;
  }

  function repeatable(key,p,walk=0) {
    return pays(key,p,walk) || !!transfer(key,p,walk) || secondLook(key,p) || !walk && !!paidSight(key,p);
  }
  // A resemblance may rank a trial that already qualified. It cannot
  // grant an allowance or make a remembered object usable.
  function resemblance(key,p,walk=0,allowance) {
    if (!fieldTrial(key)) return transfers.resemblance(key,p,walk);
    const budget=allowance ?? surveyAllowance(key);
    if (budget && travelWindow(budget)) return transfers.resemblance(key,p,walk,budget);
  }
  // A new trip must beat the field by the full departure margin.
  // Once a paid return has actually advanced, charge the part of the
  // margin still at risk to new receipts earned along the route. Keep
  // the original price floor and recompute if the player turns back.
  function requiredReturn(key,from,price) {
    const full=1.15*price,pose=c.bot.host.snap?.pose;
    if (!lead?.repeat || lead.key!==key || !lead.paid || c.lastPenalty>5 ||
        m.discovery?.outing || staleLead() || !(lead.initial>0 && lead.best<lead.initial-18) ||
        !(price>60*lead.reference) || !outdoors(pose) || pose.cellResolved===false) return full;
    const d=distance(pose,portalView(from) || from);
    if (!(d>=0 && d<lead.initial-18)) return full;
    return Math.max(1.15*60*lead.reference,price*(1+.15*d/lead.initial));
  }
  // A dry start or a new session can empty the five-minute comparison.
  // At departure, price the share of the next review spent walking from
  // the last predominantly outdoor review. Match every payment, charge
  // the entire period and stress each death by the measured recovery
  // cost. Discount sparse evidence just as for a destination quote.
  function displacedRate(key,walk) {
    if (!(walk>0) || lead?.key===key || c.lastPenalty>5) return 0;
    const f=m.strategy?.last,e=m.economy?.last;
    if (!e || !f || e.skipped || !(e.closed>=e.ms && e.closed<=c.now && c.now-e.closed<REVIEW_MS &&
        Number.isSafeInteger(e.closed) && Number.isSafeInteger(e.ms) && Number.isSafeInteger(f.ms) &&
        e.ms>=.75*REVIEW_MS && f.ms>=.75*e.ms && f.ms<=e.ms &&
        f.paid===e.paid && Number.isSafeInteger(f.paid) && f.paid>=4 &&
        f.xp===e.linked && Number.isSafeInteger(f.xp) && f.xp>0 && Number.isSafeInteger(e.xp) && f.xp<=e.xp &&
        f.deaths===e.deaths && Number.isSafeInteger(f.deaths) && f.deaths>=0)) return 0;
    if (f.deaths && !(Number.isFinite(e.projectedLossMs) && e.projectedLossMs>0)) return 0;
    const loss=f.deaths ? f.deaths*e.projectedLossMs : 0;
    const outside=hourly(f.xp,e.ms+loss);
    const floor=outside*(1-1/Math.sqrt(f.paid));
    // A return also commits time inside. Use a newer field comparison
    // only after repeated clean trips last visited at a lower level.
    // Even the best round trip must lose to the discounted field rate
    // and the mean excluding all travel must still trail the field.
    // Cap the stay at the approach time so a cheap walk stays cheap.
    const s=m.expeditions?.[key], n=s?.history?.n;
    const stay=Number.isSafeInteger(n) && n>=2 && n===s.returns && s.at<=e.closed-e.ms &&
      s.level>0 && s.level<m.level && s.history.xp>0 &&
      !s.withdrawals && !s.deaths && !s.dry && s.best>0 && s.best<floor &&
      s.inside>0 && s.inside<=s.history.ms &&
      hourly(s.history.xp,s.inside)<outside ? Math.min(walk,s.inside/n) : 0;
    return floor*Math.min(1,(walk+stay)/REVIEW_MS);
  }
  function qualified(key,p,walk,quote,comparison,review,earned=false) {
    const rec=m.portals[key], v=rec?.visit, attempt=m.places[key], death=m.deathSite;
    const lastDeath=m.recentDeaths?.at(-1);
    if (!(earned ? travelWindow(undefined,true) : surveyReady(key,true)) || since==null || c.now-since<180000 ||
        !(quote?.canRetry || quote?.sampleReturn) ||
        !(v?.at<=c.now && walk>=0) || quote.concern && !(c.pack?.().kitUses>=6) ||
        !portalView(rec.from) || m.danger[tile(portalView(rec.from))]>c.now ||
        !isEnvCellId(rec.cell) || p && !(distance(rec.from,p)<3) ||
        attempt?.failures && (attempt.streak!==0 || attempt.outcome!=="success") ||
        m.danger[rec.cell]>c.now || m.danger[tile(rec.from)]>c.now ||
        death && (lastDeath==null || c.now-lastDeath<4*REVIEW_MS) &&
          (isEnvCellId(death.objCellId) ? sameInterior(rec.cell,death) : distance(rec.from,death)<192))
      return false;
    const previous=c.lastPenalty>5 ? m.economy.last.rate : quote.sampleReturn ? 60*v.baseline : 0;
    if (c.lastPenalty>5 && (m.expeditions[key]?.deaths!==0 || m.expeditions[key]?.streak>1)) return false;
    const field=Math.max(previous,60*comparison,60*(quote.outside || 0),displacedRate(key,walk));
    const value=returnValue(quote), required=requiredReturn(key,rec.from,field);
    // Explain the failing comparison before closing this walk adds
    // its cost to the ledger. The report never supplies a new quote.
    if (review && value<=required && [field,value,required,walk].every(Number.isFinite))
      Object.assign(review,{stop:"price",field:Math.round(field),value:Math.round(value),
        required:Math.round(required),walk});
    return value>required;
  }
  // Measure progress at the feet even between route selections. Keep
  // the threshold separate from the closest sample so small advances
  // add up, but circling the same patch never renews the clock.
  function approachDistance(d) {
    if (!Number.isFinite(d)) return;
    if (lead.inspect && d<=72) spendInspection();
    lead.closest=Math.min(lead.closest,d);
    if (d<lead.best-18) {
      lead.best=d;
      lead.at=c.now;
      delete lead.displaced;
      lead.defending=0;
      lead.scoutMs=0;
      delete lead.sidestepped;
      delete lead.stop;
    }
  }
  function measureSearch(pose,hp,stamina,quiet,defender) {
    const previous=lead.reading, dt=previous && c.now-previous.at;
    delete lead.reading;
    if (lead.turnPenalty && (lead.turnPenalty!==c.lastPenalty || m.vitae!==lead.turnPenalty))
      delete lead.turnPenalty;
    if (lead.walkPenalty) {
      if (c.lastPenalty>0 && c.lastPenalty<=lead.walkPenalty && m.vitae===c.lastPenalty)
        lead.walkPenalty=c.lastPenalty;
      else delete lead.walkPenalty;
    }
    if (pose.cellResolved===false || staleLead()) return;
    const p=portalView(m.portals[lead.key]?.from || m.discovery.openings?.[lead.key]);
    if (!p) return;
    const continuous=dt>0 && dt<=2000;
    if (!continuous || !quiet || hp<.95 || stamina<.8 || m.pending) lead.interrupted=c.now;
    const defended=!quiet && defender?.kind==="creature" && defender.at===c.now && defender.distance<=60;
    if (continuous && previous.defended && defended) {
      lead.defending+=dt;
      lead.combatMs+=dt;
    }
    // A stalled heading costs only witnessed quiet scouting time.
    // Loot, combat, abandoned steps and gaps cannot supply a sample.
    const scouting=(!!lead.opening || lead.repeat && !lead.fieldSurvey) &&
      quiet && hp>=.95 && stamina>=.8 && !m.pending &&
      c.goal?.kind==="scout" && c.goal.frontier?.entrance===lead.key;
    if (scouting && continuous && previous.scouting) {
      if (lead.opening) lead.scoutMs+=dt;
      else lead.walkMs+=dt;
    }
    if (c.goal?.kind==="scout" && c.goal.frontier?.entrance===lead.key) {
      if (c.goal.frontier.retrace) lead.sidestepped=true;
      if (c.goal.frontier.freshAdvance) lead.usedAdvance=true;
    }
    const range=distance(pose,p),guard=lead.guard;
    if (guard) {
      // A second look needs an actual departure and a fresh return
      // under the same heading. Waiting in place cannot consume it.
      if (lead.interrupted===c.now || guard.level!==m.level || guard.penalty!==c.lastPenalty ||
          !(distance(p,guard)<1) || c.now<guard.at) delete lead.guard;
      else {
        if (range>=guard.range+18) guard.far=Math.max(guard.far || 0,range);
        if (scouting && guard.far>=range+18) guard.returned=true;
      }
    }
    approachDistance(range);
    // A paid fight can push a walk away from its best position. Count
    // only new, measured steps back along that same approach. Neither
    // the fight itself nor the time spent on loot buys another turn.
    const back=lead.displaced;
    if (back && scouting && continuous && previous.scouting && pose.cellResolved===true &&
        previous.at>=back.at && c.now-back.at<=45000 && back.level===m.level &&
        !lead.checks && !lead.sighted && lead.opening===m.discovery.openings?.[lead.key] &&
        lead.opening.inactiveAt==null && !m.portals[lead.key] && !(m.danger[tile(pose)]>c.now) &&
        m.portalFacts[lead.key]?.at===lead.appraised && !(m.cooldown[lead.key]>c.now) &&
        c.lastPenalty===0 && m.vitae===0) {
      const gain=previous.range-range;
      if (gain>0 && gain<=18) {
        back.ms+=dt;
        back.gain+=gain;
        if (back.ms>=6000 && back.gain>=36 && range<=lead.best+36 && back.range-range>=54) {
          const ms=Math.min(18000,back.ms);
          lead.regained={at:lead.at,ms};
          delete lead.displaced;
          c.emit("entrance-recovered",{ms,gain:Math.round(back.range-range)});
        }
      }
    }
    const reading=lead.reading={at:c.now,defended,hp,stamina,scouting,quiet,range};
    // Crossing the stamina threshold need not break a recovery streak
    // while health is still returning. Neither vital may have dropped.
    if (!quiet || !(hp>=.9 && stamina>=.55 && (hp<.95 || stamina<.8))) return;
    reading.restoring=continuous && previous.restoring && hp>=previous.hp && stamina>=previous.stamina ?
      previous.restoring : {since:c.now,stamina,hp};
    if (range<=144 && pose.cellResolved===true && stamina<.8) {
      const old=previous?.still;
      if (old && previous.restoring===reading.restoring && old.objCellId===pose.objCellId &&
          distance(pose,old)<1) {
        reading.still=old;
        if (stamina>previous.stamina) old.gain=c.now;
      } else reading.still={objCellId:pose.objCellId,x:pose.x,y:pose.y,z:pose.z,stamina,since:c.now};
    }
  }
  // Near an old outdoor sighting, a free scout can keep returning from
  // different sides even when the object never reappears. Stop this
  // search only. A later live sighting still gets its ordinary checks.
  function checkView(pose,visible) {
    const p=lead.opening,a=m.portalFacts?.[lead.key],h=c.bot.host;
    if (lead.sighted || lead.checks || !outdoors(p) || p.inactiveAt!=null ||
        p!==m.discovery.openings?.[lead.key] || m.portals[lead.key] || !a?.wcid ||
        a.at!==lead.appraised) return;
    if (!outdoors(pose) || pose.cellResolved!==true || !Array.isArray(visible)) {
      delete lead.view;
      return;
    }
    const range=distance(pose,p);
    let populated=false;
    for (const q of visible) {
      if (q.at!==c.now) continue;
      if (range<=60 && q.kind==="portal" && (!q.wcid || q.wcid===a.wcid)) {
        lead.sighted=true;
        return;
      }
      if (q.guid && q.wcid && q.distance>=0 && q.distance<=60) populated=true;
    }
    const r=lead.reading;
    if (!populated || !(h.nearbyRangeM>=60 || h.nearbyRangeM===0) || !h.IsPlayerReady?.() ||
        r?.at!==c.now || lead.interrupted===c.now || !r.quiet ||
        !(r.hp>=.95 && r.stamina>=.8) ||
        m.pending || c.goal && (c.goal.kind!=="scout" || c.goal.retreat)) {
      delete lead.view;
      return;
    }
    if (!(range<=48 && Math.abs(pose.z-p.z)<=6)) return;
    const v=lead.view;
    if (!v || v.at>c.now || c.now-v.at>30000) {
      lead.view={objCellId:pose.objCellId,x:pose.x,y:pose.y,z:pose.z,at:c.now,last:c.now,n:1};
      return;
    }
    if (c.now-v.last<500) return;
    v.last=c.now;
    v.n++;
    if (v.n<3 || c.now-v.at<8000) return;
    const spread=distance({...v,z:pose.z},pose);
    if (spread>=24)
      endSearch("unconfirmed",undefined,{views:v.n,span:Math.round(spread),ms:c.now-v.at});
  }
  function recoveringDirection() {
    const r=lead?.reading, start=r?.restoring;
    return !!(start && r.at===c.now && c.now-start.since>=6000 &&
      (r.stamina>start.stamina || r.stamina>=.8 && r.hp>start.hp));
  }
  // Estimate the time until the last part of an existing walk can
  // compete again. Price a treatment only after sustained, measured gains.
  // Neither waiting nor using it earns travel credit or extends a timer.
  function approachRecovery(pose,track,eligible,pool,canWait,travelHealth) {
    if (!lead || lead.treated || lead.checks || lead.sighted || lead.inspect ||
        lead.fieldSurvey || staleLead() || !recoveringDirection() ||
        !travelWindow() || m.cooldown.portal>c.now || m.cooldown.untriedPortal>c.now ||
        !(lead.initial-lead.closest>=144 && lead.closest>48 && lead.closest<=144 &&
          c.now-lead.start+8000<lead.budget && c.now-lead.at-lead.defending<82000)) return;
    const r=lead.reading, start=r.restoring, elapsed=c.now-start.since;
    if (!(r.quiet && elapsed>=10000 && pool?.max>0 && pool.current>0)) return;
    const health=travelHealth!=null;
    let rise,need;
    if (health) {
      const p=lead.opening, a=m.portalFacts?.[lead.key];
      // A remembered sighting can price the last part of this walk,
      // never a use. Require a measured delay on the original approach.
      if (!p || lead.repeat || lead.pause || lead.similar || p.inactiveAt!=null || !(p.at>=0) ||
          (isEnvCellId(p.objCellId)?p.roomSeen:p.triggerAt)!==p.at ||
          !Number.isSafeInteger(a?.advertised) || a.advertised<=0 || !Number.isSafeInteger(a.flags) ||
          a.flags<0 || a.quest || a.requiresQuest ||
          !(r.hp>=.9 && r.hp<travelHealth && r.stamina>=.8 && r.hp===pool.current/pool.max)) return;
      rise=Math.round((r.hp-start.hp)*pool.max);
      need=Math.floor(travelHealth*pool.max)+1-pool.current;
    } else {
      if (!(r.hp>=.95 && r.stamina>=.55 && r.stamina<.8 && r.stamina===pool.current/pool.max)) return;
      rise=Math.round((r.stamina-start.stamina)*pool.max);
      need=Math.ceil(.8*pool.max)-pool.current;
    }
    // Allow the next point for free and overestimate regeneration.
    const ms=Math.round(elapsed*(need-1)/(rise+1));
    if (!(rise>0 && need>=1 && Number.isFinite(ms))) return;
    if (!lead.pause && ms<20000) return;
    const key=lead.key;
    if (m.portalDenials?.[key] || lead.opening && (lead.opening!==m.discovery.openings?.[key] ||
        lead.appraised!==m.portalFacts?.[key]?.at)) return;
    const line=bearing(key,pose,track,eligible);
    if (!(line?.d>48 && line.d<=144)) return;
    const walk=lead, spent=()=>{walk.treated=true;};
    if (health) return {ms,spent};
    // If there is no surplus, finish a short recovery at an already
    // stationary spot. Stop waiting on lost continuity, a pause in gains,
    // or the original deadline. Never turn a failure into a second wait.
    const still=r.still;
    const wait=()=>{
      if (!canWait || !still || !(c.now-still.gain<=8000 && c.now-still.since>=10000)) return;
      if (!walk.pause) {
        const points=Math.round((r.stamina-still.stamina)*pool.max);
        const duration=Math.ceil((c.now-still.since)*need/points)+3000;
        const end=Math.min(walk.at+walk.defending+90000,walk.start+walk.budget);
        if (!(points>0 && duration<=45000 && c.now+duration+8000<end)) return;
        walk.pause={still,until:c.now+duration};
        c.emit("approach-rest",{ms:duration,need});
      }
      return walk.pause.still===still && c.now<walk.pause.until;
    };
    return {need,ms,waiting:!!lead.pause,wait,spent};
  }
  // Only witnessed defence pauses the stall timer. A measured recovery
  // can extend it once, never beyond the original trip budget.
  function staleLead() {
    const grace=lead.regained && lead.regained.at===lead.at ? lead.regained.ms : 0;
    return c.now<lead.start || c.now-lead.start>=lead.budget ||
      c.now-lead.at-lead.defending>=90000+grace;
  }
  // A building crossed on a long outdoor approach is not the interior
  // we set out to sample. Keep the same search clock while finding the
  // street. A doorway at the actual destination retains local control.
  function passingBuilding(pose) {
    if (!lead || trip || staleLead() || lead.checks || lead.sighted ||
        lead.closest<=96 || !isEnvCellId(pose.objCellId)) return false;
    const p=portalView(m.portals[lead.key]?.from || m.discovery.openings?.[lead.key]);
    return !!p && distance(pose,p)>96;
  }
  // The object survey can reach a little farther than the ordinary
  // contact check. The same outdoor object must have come back into
  // view after progress on this exact search. No remembered use.
  function approached(p,key) {
    const pose=c.bot.host.snap?.pose, old=lead?.opening;
    return !!(old && lead.key===key && !staleLead() && !lead.repeat && !lead.inspect &&
      !lead.fieldSurvey && lead.initial-lead.closest>=144 && !m.portals[key] &&
      !m.portalDenials?.[key] && !c.lastPenalty && !m.vitae &&
      outdoors(old) && outdoors(p) && outdoors(pose) && pose.cellResolved===true &&
      p.at===c.now && !p.uncertainPosition && p.guid>0 && p.wcid>0 && p.distance>0 &&
      p.distance<=60 && distance(pose,p)<=60 && distance(old,p)<1 &&
      !(m.danger[tile(pose)]>c.now));
  }
  function sighting(p,key) {
    return p?.distance>48 && approached(p,key);
  }
  // Keep one observation for the search receipt. Readiness is decided
  // before a trial, so it must not count as checking or trying a door.
  function holdOpening(p,key,reason) {
    if (!lead || lead.key!==key || p?.at!==c.now || p.kind!=="portal" ||
        !p.guid || !p.wcid || !outdoors(p) || p.uncertainPosition ||
        !(p.distance>=0 && p.distance<=48) || staleLead() ||
        p.wcid!==m.portalFacts?.[key]?.wcid || key!=="portal:"+p.wcid+":"+tile(p)) return;
    const range=Math.round(p.distance);
    if (!lead.hold || range<lead.hold.distance) lead.hold={reason,distance:range};
  }
  // Measure only decisions about the live object we set out to find.
  // A room's outdoor viewpoint can be much nearer than its portal.
  // The counters are private to this walk and never change a bid.
  function checkOpening(p,key,reason="clear",traffic) {
    if (!lead || lead.key!==key || lead.checkedAt===c.now || staleLead() ||
        p?.at!==c.now || p.kind!=="portal" || !p.guid || !p.objCellId ||
        !(p.distance>=0 && p.distance<=(isEnvCellId(p.objCellId)?96:48) || sighting(p,key)) ||
        !["clear","identity","readiness","busy","supplies","eligibility","evidence","company","crossing"].includes(reason))
      return;
    lead.checkedAt=c.now;
    const checks=lead.checks ??= {nearest:Math.round(p.distance)};
    checks.nearest=Math.min(checks.nearest,Math.round(p.distance));
    checks[reason]=(checks[reason] || 0)+1;
    if (reason==="company" && traffic) lead.traffic=traffic;
    if (!lead.opening || lead.repeat || lead.fieldSurvey || m.portals[key] || !outdoors(p) ||
        reason!=="company" || !(traffic?.there>0) || traffic.here || !lead.reading?.quiet ||
        lead.reading.at!==c.now || lead.interrupted===c.now ||
        !p.wcid || p.wcid!==m.portalFacts?.[key]?.wcid || key!=="portal:"+p.wcid+":"+tile(p)) {
      delete lead.guard;
      return;
    }
    // A nearby creature at the far end can make the walker repeatedly
    // leave sight and turn straight back. Stop steering to the memory
    // after a second blocked pass without a substantially closer view.
    // This is not a refusal. A clear live entrance remains usable.
    const guard=lead.guard;
    if (!guard || guard.guid!==p.guid || !(distance(p,guard)<1) ||
        guard.marker!==m.portalFacts[key].advertised || p.distance<guard.range-6) {
      lead.guard={objCellId:p.objCellId,x:p.x,y:p.y,z:p.z,guid:p.guid,at:c.now,
        range:p.distance,marker:m.portalFacts[key].advertised,level:m.level,penalty:c.lastPenalty};
    } else if (guard.returned && c.now>guard.at)
      endSearch("occupied");
  }
  // Keep one cost on the exact, still untried entrance. A refreshed
  // viewpoint replaces the opening. It does not inherit the delay.
  function stalledWalk() {
    const p=lead.opening, a=m.portalFacts?.[lead.key];
    if (!p || p!==m.discovery.openings?.[lead.key] || !a || a.at!==lead.appraised ||
        m.portals[lead.key] || lead.checks || !(lead.closest>144 && lead.scoutMs>0 &&
          c.now-lead.at-lead.defending>=90000 && c.now>=lead.start)) return;
    const ms=Math.min(90000,lead.scoutMs);
    p.delay={at:c.now,ms,near:lead.closest,appraised:a.at};
    if (!lead.rewarded && m.metrics.lastXpMs<=lead.start && Number.isSafeInteger(a.advertised) &&
        a.advertised>0 && Number.isSafeInteger(a.flags))
      p.delay.approach={marker:a.advertised,flags:a.flags};
    return ms;
  }
  function remainingDelay(delay,facts,range) {
    if (!delay || !facts || !Number.isSafeInteger(delay.ms) || !Number.isSafeInteger(delay.at) ||
        !Number.isFinite(delay.near) || delay.appraised!==facts.at || !(delay.at>=delay.appraised &&
        delay.at<=c.now && c.now-delay.at<4*REVIEW_MS && delay.near>144 &&
        range>=delay.near-18 && delay.ms>0 && delay.ms<=90000)) return 0;
    return (1-(c.now-delay.at)/(4*REVIEW_MS))*delay.ms;
  }
  // Separate openings can have nearly the same distant approach. A
  // fruitless walk can discount exploration of that same ground, never
  // the entrance itself. Keep only the largest overlap and charge once.
  function nearbyDelay(r,pose,delays) {
    const a=m.portalFacts[r.key], p=m.discovery.openings[r.key], view=portalView(p);
    if (!view || r.similar || !(a.advertised>0 && a.at<=c.now && p.at<=c.now)) return 0;
    let ms=0;
    for (const [key,q] of delays) {
      const b=m.portalFacts[key], d=q.delay, match=d.approach;
      if (key===r.key || !b || m.portals[key] || a.wcid!==b.wcid ||
          key!=="portal:"+b.wcid+":"+tile(q) || match.marker!==a.advertised ||
          b.advertised!==match.marker || match.flags!==a.flags || b.flags!==match.flags ||
          !(a.at<=d.at && p.at<=d.at && q.at<=d.at)) continue;
      const other=portalView(q), spread=other && distance(view,other);
      if (!(spread>=0 && spread<Math.min(144,r.d/4))) continue;
      const remaining=remainingDelay(d,b,distance(pose,other));
      ms=Math.max(ms,.5*remaining*(1-spread/144));
    }
    return ms;
  }
  function sameOpening() {
    const p=lead.opening;
    return !!p && p===m.discovery.openings?.[lead.key] && !m.portals[lead.key] &&
      outdoors(p) && p.at===p.triggerAt && p.inactiveAt==null && p.at<=c.now &&
      m.portalFacts?.[lead.key]?.at===lead.appraised && !lead.similar && !lead.retreatPoint &&
      !lead.sighted && !lead.checks && !lead.defending && !m.pending &&
      c.lastPenalty===0 && m.vitae===0;
  }
  // Keep just the player's own position when a walk repeatedly stops
  // for danger. It is evidence of lost time, never a map of foes.
  function obstruct(pose,key) {
    const sample=lead?.reading;
    if (!(lead && !lead.transfer && !lead.fieldSurvey && lead.key===key &&
        c.goal?.frontier?.entrance===key && sample?.at===c.now && sample.scouting &&
        (lead.repeat ? lead.closest>144 && !lead.checks && !lead.paid && !lead.combatMs :
          lead.closest>96 && sameOpening()) &&
        outdoors(pose) && pose.cellResolved!==false && !staleLead())) return;
    const [x,y]=worldXY(pose.objCellId,pose.x,pose.y), old=lead.stop;
    if (!old || Math.hypot(old.x-x,old.y-y)>96)
      lead.stop={x,y,at:c.now,walk:lead.repeat ? lead.walkMs : lead.scoutMs};
    else if (c.now-old.at>=5000) old.repeated=true;
  }
  // A fight much earlier on the walk does not explain a later stall.
  // Require a fruitless stretch after this particular interruption.
  function stalledOpening() {
    const s=lead.stop, ms=s && lead.scoutMs-s.walk;
    if (!(s?.repeated && ms>=15000 && ms<=90000 && lead.closest>96 &&
        c.now-lead.at>=90000 && m.metrics.lastXpMs<=s.at && sameOpening())) return;
    lead.opening.stopped={x:s.x,y:s.y,ms,at:c.now,appraised:lead.appraised,seen:lead.opening.at};
    return ms;
  }
  function stalledReturn() {
    const s=lead.stop, ms=s && lead.walkMs-s.walk;
    if (!(s?.repeated && ms>=15000 && !lead.checks && !lead.paid && !lead.combatMs &&
        lead.closest>144 && c.now-lead.at>=90000)) return;
    m.expeditions[lead.key].stopped.detour={x:s.x,y:s.y,ms,visit:lead.visit,cell:lead.cell};
    return ms;
  }
  function previousStop(pose,lead,rec) {
    const cost=m.expeditions[lead.key]?.stopped, r=cost?.detour;
    if (!(r && r.cell===rec?.cell && r.visit===rec.visit?.at && r.ms>=15000 && r.ms<=cost.ms &&
        r.visit<=cost.at && cost.at<lead.start && c.now-cost.at<12*REVIEW_MS &&
        !(m.recentDeaths?.at(-1)>=cost.at) && !(m.sanctuary?.at>=cost.at))) return;
    return nearbyStop(pose,r,cost.at);
  }
  function nearbyStop(pose,r,at) {
    const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
    if (Number.isFinite(r.x) && Number.isFinite(r.y) && Math.hypot(r.x-x,r.y-y)<=192)
      return {x:r.x,y:r.y,weight:Math.min(1,r.ms/30000)*Math.pow(.5,(c.now-at)/(3*REVIEW_MS))};
  }
  function earlierOpeningStop(pose,sample) {
    const r=lead.opening?.stopped;
    if (r && r.seen===lead.opening.at && r.appraised===lead.appraised &&
        r.seen<=r.at && r.appraised<=r.at && r.at<lead.start && c.now-r.at<4*REVIEW_MS &&
        r.ms>=15000 && r.ms<=90000 && !(m.recentDeaths?.at(-1)>=r.at) &&
        !(m.sanctuary?.at>=r.at) && lead.closest>144 && sameOpening() &&
        sample?.at===c.now && sample.quiet && sample.hp>=.95 && sample.stamina>=.8 &&
        c.now-lead.start+20000<lead.budget)
      return nearbyStop(pose,r,r.at);
  }
  // Stop timing a remembered walk when the same live street approach
  // yields to traffic. A different portal keeps its own bearing.
  function deferStreet(key,reason) {
    if (lead && lead.key===key && !lead.repeat && !lead.fieldSurvey && !lead.inspect &&
        (reason==="company" || reason==="crossing"))
      endSearch("deferred",undefined,{stop:reason});
  }
  function endSearch(reason,foe,review) {
    if (!lead) return;
    if (reason==="danger" || reason==="unconfirmed") spendInspection();
    const key="seek:"+lead.key;
    m.cooldown[key]=Math.max(m.cooldown[key] || 0,c.now+900000);
    const cost=lead.repeat && !lead.transfer && searchCost(m.expeditions[lead.key],m.portals[lead.key],lead,c.now);
    const delay=reason==="stalled" && stalledWalk();
    const detour=reason==="stalled" && (lead.repeat ? cost && stalledReturn() : stalledOpening());
    if (cost && reason==="danger")
      withdrawal={key:lead.key,type:m.portals[lead.key].wcid,cell:lead.cell,visit:lead.visit,start:c.now,last:c.now,
        foe:foe?.guid,actor:foe?.wcid,price:m.expeditions[lead.key].stopped};
    c.emit("entrance-search-end",{reason,duration:c.now-lead.start,closest:Math.round(lead.closest),
      ...(review && {review}),
      ...(lead.hold && {hold:lead.hold}),
      ...(lead.checks && {checks:lead.checks}),
      ...(lead.traffic && {traffic:lead.traffic}),
      ...(lead.combatMs>0 && {combatMs:lead.combatMs}),
      ...(delay && {scoutDelayMs:delay}),
      ...(detour && {detourMs:detour}),
      ...(cost && {approach:cost})});
    lead=undefined;
  }
  // A changed viewpoint or missing fact says nothing about the landing.
  function accessStop(key,rec,p,a,view,continuation) {
    if (!p) return "opening";
    if (!view) return "viewpoint";
    if (m.danger[tile(view)]>c.now || m.danger[tile(p)]>c.now) return "danger";
    if (!a?.wcid) return "appraisal";
    if (key!=="portal:"+a.wcid+":"+tile(p) || rec && rec.wcid!==a.wcid) return "match";
    if (!rec && p.at!=null && !(p.at<=c.now && c.now-p.at<86400000)) return "age";
    if (!(a.at<=c.now && c.now-a.at<=86400000)) return "age";
    const delay=m.cooldown["seek:"+key];
    if (m.cooldown[key]>c.now || delay>c.now &&
        !(continuation?.key===key && continuation.delay===delay)) return "cooldown";
    if (p.min>m.level || p.max>0 && p.max<m.level || !c.portalBook.allows(key)) return "access";
  }
  function bearing(key,pose,track,eligible,review,continuation=lead,earned=false) {
    const rec=m.portals[key], p=rec?.from || m.discovery.openings?.[key], a=m.portalFacts?.[key];
    const view=portalView(p);
    const stop=accessStop(key,rec,p,a,view,continuation);
    if (stop) {
      if (review) review.stop=stop;
      return;
    }
    const d=distance(pose,view);
    if (review) review.stop="range";
    if (!Number.isFinite(d) || !rec && d>openingRange) return;
    // A return can pay for a longer approach. Reserve at least a
    // quarter of this review interval for hunting, exit and recovery.
    const trial=fieldTrial(key);
    const ready=trial && (!rec || m.transfers?.[key]) && surveyAllowance(key);
    const inspect=trial && !rec && !ready &&
      (lead ? lead.inspect && lead.key===key : d>144) && surveyAllowance(key,true);
    const allowance=ready || inspect;
    if (review) review.stop="recovery";
    if (trial && (rec ? !surveyReady(key) : !allowance || !travelWindow(allowance))) return;
    const walk=(rec && d>72 || allowance) ? Math.round(d*walkingCost(track,c.now)) : 0;
    if (review) review.stop="travel";
    if (allowance && !(1.3*walk<allowance)) return;
    if (rec && !(walk<=.75*REVIEW_MS)) return;
    if (review) review.stop="eligibility";
    const paid=rec && !allowance && pays(key,p,walk,review,earned);
    if (earned && !paid) return;
    const route=rec && !paid ? transfer(key,p,walk) : undefined;
    const resample=rec && !route && !paid && d<=openingRange && 1.3*walk<=600000 && secondLook(key,p);
    if (rec ? !route && !paid && !resample : !eligible?.(key,p)) return;
    const [x,y]=worldXY(view.objCellId,view.x,view.y);
    // Recheck the line after each turn. Leave two scouting strides
    // between the old retreat point and the route, including its start.
    if (continuation?.key===key && continuation.retreatPoint) {
      const [px,py]=worldXY(pose.objCellId,pose.x,pose.y);
      const {x:fx,y:fy}=continuation.retreatPoint, clearance=2*54;
      if (review) review.stop="withdrawal";
      if (!(Math.hypot(fx-px,fy-py)>clearance) ||
          closesOn(x-px,y-py,fx-px,fy-py,clearance)) return;
    }
    if (route) return {key,x,y,d,repeat:true,transfer:route,walk,...(allowance && {allowance})};
    if (resample) return {key,x,y,d,repeat:true,secondLook:true,walk};
    if (allowance) {
      const similar=m.transfers && resemblance(key,p,walk,allowance);
      return {key,x,y,d,repeat:false,allowance,walk,...(inspect && {inspect:true}),...(similar && {similar})};
    }
    if (!rec && m.transfers) {
      const cost=d>72 ? Math.round(d*walkingCost(track,c.now)) : 0;
      const similar=resemblance(key,p,cost);
      if (similar) return {key,x,y,d,repeat:false,similar};
    }
    const quote=rec && returnQuote(key,walk);
    return {key,x,y,d,repeat:!!rec,...(quote && {value:Math.round(returnValue(quote)),walk,
      ...(quote.sampleReturn && {sampleReturn:true}),
      ...(quote.advancedMs && {advancedMs:quote.advancedMs}),
      ...(quote.searchMs && {searchMs:quote.searchMs,searchCredit:quote.searchCredit})})};
  }
  // A retreat still ends the walk immediately. Keep one opportunity
  // to approach from a different side within the original time budget.
  // The remembered point is our own last position under pressure.
  function interruptedWalk() {
    const pose=c.bot.host.snap?.pose;
    if (!lead?.opening || lead.delay || lead.similar || lead.checks || lead.turnPenalty ||
        lead.closest<=144 || lead.initial-lead.closest<144 || staleLead() ||
        m.vitae!==0 || c.lastPenalty!==0 || !outdoors(pose) || pose.cellResolved!==true ||
        m.cooldown.examineArea!==lead.start+lead.budget ||
        m.cooldown["seek:"+lead.key]>c.now) return;
    const [x,y]=worldXY(pose.objCellId,pose.x,pose.y);
    return {key:lead.key,opening:lead.opening,appraised:lead.appraised,initial:lead.initial,
      deadline:lead.start+lead.budget,at:c.now,paid:m.encounters?.paid,level:m.level,retreatPoint:{x,y}};
  }
  function differentApproach(pose,track,eligible) {
    const a=interrupted;
    if (!a || c.now<=a.at || c.now>=a.deadline || !a.delay || !eligible || m.pending || m.recoveringSince!=null ||
        pose.cellResolved!==true || m.vitae!==0 || c.lastPenalty!==0 || m.level!==a.level ||
        m.cooldown.examineArea!==a.deadline || m.cooldown["seek:"+a.key]!==a.delay ||
        m.discovery.openings?.[a.key]!==a.opening || m.portalFacts?.[a.key]?.at!==a.appraised ||
        m.portals[a.key] || m.portalDenials?.[a.key] || m.danger[tile(pose)]>c.now ||
        m.encounters?.paid!==a.paid || !(c.pack?.().kitUses>=12) || !c.clearForReturnTurn?.()) return;
    const r=bearing(a.key,pose,track,eligible,undefined,a);
    const left=a.deadline-c.now;
    if (!r || r.similar || r.d<=144 || r.d>a.initial-144 || !(1.3*r.d*walkingCost(track,c.now)<left)) return;
    return {...r,resumed:true,delay:a.delay,retreatPoint:a.retreatPoint,left};
  }
  // A witnessed return earns priority over another optional stop only
  // while the same entrance still pays for the remaining walk. Asking
  // about it never starts a search or renews the progress clock.
  function currentBearing(pose,track,eligible) {
    if (!lead || !outdoors(pose) || pose.cellResolved===false || staleLead() ||
        !surveyReady(lead.key) || m.cooldown.portal>c.now || m.cooldown.untriedPortal>c.now) return;
    const r=bearing(lead.key,pose,track,eligible);
    if (r && r.repeat===lead.repeat && !!r.transfer===!!lead.transfer && !!r.secondLook===!!lead.secondLook) return r;
  }
  function returning(pose,track) {
    return !!(lead?.repeat && currentBearing(pose,track));
  }
  // An existing walk to an appraised entrance already serves the purpose
  // of leaving weak ground. Do not plan a second circuit with a different
  // destination or a return to the place where the player last fought.
  function inTransit(pose,track,eligible) {
    return currentBearing(pose,track,eligible)?.d>48;
  }
  function advancingReturn(rec) {
    return lead.repeat && !lead.transfer && !lead.fieldSurvey && rec?.visit?.paid>0 &&
      lead.cell===rec.cell && lead.visit===rec.visit.at && lead.walkMs>=12000 &&
      lead.best<lead.initial-18;
  }
  // Several entrances can share the same tile. A previous crossing
  // between two outdoor places need not take over at the very end of
  // a different search. This cannot select or renew the search.
  function deferTransfer(key,pose,track,eligible) {
    const trip=m.portals[key],from=trip?.from;
    if (!lead || staleLead() || !outdoors(from) ||
        !surveyReady(lead.key) || m.cooldown.portal>c.now ||
        m.cooldown.untriedPortal>c.now && !(c.goal?.untried || c.goal?.repeatVisit)) return false;
    const p=portalView(m.portals[lead.key]?.from || m.discovery.openings?.[lead.key]);
    if (!p) return false;
    const separation=distance(p,from);
    // A past death alone gives an outdoor hop no evidence of yield.
    // Away from the destination, defer only an unproved hop and only
    // while a paid return is still advancing on its own merits.
    const sample=lead.reading, rec=m.portals[lead.key];
    const walking=lead.paid>0 && advancingReturn(rec) && !lead.checks && !trip.visit && !trip.paid &&
      !trip.xp && !m.transfers?.[key] && !m.expeditions?.[key] && !rec?.visit?.risk &&
      c.lastPenalty===0 && m.vitae===0 && !m.pending && !c.goal?.returnPortal &&
      sample?.at===c.now && sample.quiet && sample.hp>=.95 && sample.stamina>=.8 &&
      c.now-lead.at<=70000 && pose.cellResolved!==false;
    if (!(separation<=48 || walking && Number.isFinite(separation))) return false;
    const r=bearing(lead.key,pose,track,eligible);
    if (!r || r.repeat!==lead.repeat) return false;
    const passing=separation>48 || r.d>144;
    if (passing && !(walking && r.value>0 && !r.transfer && r.d<=lead.best+72 &&
        r.d<lead.initial-18)) return false;
    if (!lead.deferred) {
      lead.deferred=true;
      c.emit("transfer-deferred",{range:Math.round(r.d),separation:Math.round(separation),repeat:r.repeat,
        ...(passing && {passing:true,paid:lead.paid,value:r.value})});
    }
    return true;
  }
  // The shared trial cooldown must not prevent a fresh inspection
  // of the very object we came back to see.
  function inspecting(key) {
    return !!(lead?.inspect && lead.key===key && surveyAllowance(key,true));
  }
  function spendInspection() {
    const p=lead?.inspect && m.discovery.openings?.[lead.key];
    if (p && p.checked===lead.start) p.inspectionSpent=true;
  }
  function canTurn(advanced,sample,penalty=lead.turnPenalty) {
    if (c.lastPenalty===0) return m.vitae===0;
    return advanced && penalty>0 && c.lastPenalty===penalty &&
      m.vitae===penalty && sample.hp>=.98 && m.recoveringSince==null &&
      c.pack?.().kitUses>=12 && c.clearForReturnTurn?.();
  }
  // The same long walk can offer several different things to inspect.
  // Count only independent, already eligible sightings near a point
  // where we actually stood. The hint distinguishes options, never
  // confirms a destination. Keep the full price of the last 60 metres.
  function commonWalk(options,best,score) {
    if (!(options?.length>=3 && best.d>144) || best.repeat || best.similar || best.allowance || best.inspect) return;
    let picked;
    for (const {r,p,a,rank} of options) {
      const types=new Set([a.wcid]), hints=new Set([a.advertised]);
      for (const other of options) {
        const b=other.a;
        if (types.has(b.wcid) || hints.has(b.advertised) ||
            !(distance(p,other.p)<=48 && distance(p.foot,other.p)<=60)) continue;
        types.add(b.wcid);
        hints.add(b.advertised);
      }
      if (types.size<3) continue;
      const saved=(r.d-60)*.25*(1-1/types.size);
      if (rank+saved>score) {
        score=rank+saved;
        picked={r,choices:types.size,sharedMetres:Math.round(saved)};
      }
    }
    if (picked && picked.r!==best) return picked;
  }
  // A failed walk to a different live entrance starts a shared wait.
  // Preserve only the bearing of a distant search already making headway.
  // The player must still wait before trying any actual entrance.
  function blockedDetour(g) {
    if (!lead?.opening || lead.detourUntil || lead.similar || lead.inspect || lead.delay || lead.checks ||
        lead.key===g.key || !g.untried || g.repeatVisit || g.enter || !g.guid || !g.moving ||
        !outdoors(g) || g.detours!==2 || g.approached || g.issued || g.contactAt!=null || g.contactReported ||
        m.pending || c.lastPenalty || m.vitae || staleLead() || lead.start>g.start || g.start>=c.now ||
        g.start+60000!==m.cooldown.untriedPortal || !(lead.initial-lead.closest>=144 && lead.closest>144)) return;
    lead.detourUntil=m.cooldown.untriedPortal;
  }
  function duringWait(pose) {
    const r=lead?.reading, point=portalView(lead?.opening);
    return !!(point && lead.detourUntil===m.cooldown.untriedPortal && !staleLead() &&
      outdoors(pose) && pose.cellResolved===true && !m.pending && !c.lastPenalty && !m.vitae &&
      r?.at===c.now && r.quiet && r.hp>=.95 && r.stamina>=.8 &&
      lead.opening===m.discovery.openings?.[lead.key] && lead.appraised===m.portalFacts?.[lead.key]?.at &&
      !lead.checks && !m.portals[lead.key] && distance(pose,point)>144);
  }
  // A long outward walk can pass close to a recently paid hunt.
  // Reprice it only between quiet steps, while most of the first walk
  // is still ahead. No switch between returns or away from an observed
  // connection. Require twice the pay even after the return discount.
  function passingHunt(pose,track,r) {
    const a=lead.reading;
    if (!lead.opening || lead.repeat || lead.inspect || lead.fieldSurvey || lead.similar || r.similar ||
        lead.turnPenalty || lead.retreatPoint || lead.sighted || lead.checks || c.goal || m.pending ||
        c.lastPenalty!==0 || m.vitae!==0 || pose.cellResolved!==true ||
        !(lead.closest>lead.initial/2 && lead.closest>384 && lead.initial-lead.closest>=192 &&
          c.now-lead.start>=120000 && c.now-lead.at<=30000 && c.now-(lead.interrupted ?? lead.start)>=12000 &&
          c.now-m.metrics.lastXpMs>=120000 && a?.at===c.now && a.quiet &&
          a.hp>=.95 && a.stamina>=.8 && stocked())) return;
    let best;
    for (const key in m.expeditions) {
      const s=m.expeditions[key],rec=m.portals[key],v=rec?.visit;
      if (!v || v.reason!=="returned" || !v.paid || v.risk!==false || rec.life!==m.metrics.deaths ||
          v.level!==m.level || s.stopped || s.deaths || s.withdrawals || s.at!==v.at ||
          !(v.at<=lead.start && c.now-v.at<=REVIEW_MS && v.lowHp>=90 && outdoors(rec.from))) continue;
      const d=distance(pose,rec.from);
      if (!(d>72 && d<=192 && d*4<lead.closest)) continue;
      const offer=bearing(key,pose,track);
      if (!offer?.repeat || offer.transfer || offer.secondLook || !(offer.walk>0 && offer.value>0)) continue;
      const field=Math.max(60*baseline(),60*v.baseline,displacedRate(key,offer.walk));
      if (field>0 && offer.value>2*field && offer.value>(best?.offer.value || 0)) best={offer,field};
    }
    return best;
  }

  // A remembered appraisal supplies a bearing, never a portal action.
  // Reacquire the actual object under a fresh appraisal to attempt use.
  // An ordinary recall need not freeze a new expedition after the
  // player has recovered, travelled and earned two separate payments.
  // This permits a price check only. Keep the wait unless a proven
  // hunting return actually wins, with all its usual costs included.
  function recoveredWalk(pose) {
    const home=m.sanctuary, b=buckets.at(-2), last=buckets.at(-1);
    return !!(walkHome && home && walkHome.home===home && walkHome.bound===home.at &&
      walkHome.until===m.cooldown.recall && !walkHome.order.refused && !walkHome.order.interrupted &&
      !walkHome.order.errorCode && walkHome.order.destination===home.objCellId &&
      c.now-walkHome.at>=300000 && since>=walkHome.at && since<=c.now && !m.pending && m.recoveringSince==null &&
      b?.at>walkHome.at && last.at-b.at>=15000 && last.at<=c.now && c.now-b.at<=300000 &&
      Number.isSafeInteger(b.xp) && b.xp>0 && Number.isSafeInteger(last.xp) && last.xp>0 &&
      c.lastPenalty===m.vitae && c.lastPenalty>=0 && c.lastPenalty<=5 &&
      pose===c.bot.host.snap?.pose && pose?.cellResolved===true && outdoorLanding(pose.objCellId) &&
      distance(home,pose)>=384 && !(m.danger[tile(home)]>c.now || m.danger[tile(pose)]>c.now) &&
      c.pack?.().kitUses>=12 && c.bot.host.has?.("RecallToLifestone")!==false &&
      c.clearForReturnTurn?.() && !c.bot.combat.underAttack());
  }
  function direction(pose,track,eligible,continueOnly=false,committedField=false) {
    // Retire expired searches before the recovery check. Once their
    // allowance runs out they cannot pass it to reach the normal exit.
    if (lead?.fieldSurvey) {
      if (lead.penalty!==c.lastPenalty) return endSearch("changed");
      if (staleLead()) return endSearch("stalled");
      if (lead.inspect && lead.near!=null && c.now-lead.near>=5000) return endSearch("unconfirmed");
      if (!surveyAllowance(lead.key,lead.inspect)) return endSearch("unavailable",undefined,{stop:"recovery"});
    }
    const earned=m.cooldown.recall>c.now;
    if (earned && (lead || continueOnly || committedField || !recoveredWalk(pose))) return;
    if (continueOnly && !lead || !travelWindow(c.lastPenalty>=15 && surveyAllowance(lead?.key,lead?.inspect),earned) ||
        m.cooldown.portal>c.now) return;
    if (m.cooldown.untriedPortal>c.now) {
      if (!duringWait(pose)) return;
      continueOnly=true;
    }
    const db=m.discovery;
    if (lead) {
      // A late reading cannot restore a lapsed price by reporting
      // movement after the observation window has already closed.
      if (lead.repeat && !lead.transfer && staleLead()) return endSearch("stalled");
      const review={};
      const r=bearing(lead.key,pose,track,eligible,review);
      if (!r) return endSearch("unavailable",undefined,review);
      if (!!r.transfer!==!!lead.transfer) return endSearch("unavailable",undefined,{stop:"transfer"});
      if (!!r.secondLook!==!!lead.secondLook) return endSearch("unavailable",undefined,{stop:"visit"});
      if (lead.similar && !r.similar) return endSearch("unavailable",undefined,{stop:"similarity"});
      approachDistance(r.d);
      if (staleLead()) return endSearch("stalled");
      if (lead.inspect) {
        if (!r.inspect) {
          delete lead.inspect;
          c.emit("entrance-refreshed",{distance:Math.round(r.d)});
        } else if (r.d<=72 || lead.near!=null) {
          // Leave more than a full scouting step between the old
          // position and the last directed leg. Wait for the ordinary
          // survey to find a live, appraised, usable object.
          lead.near ??= c.now;
          return;
        }
      }
      if (r.transfer?.reserved && !lead.recounted) {
        lead.recounted=true;
        c.emit("transfer-progress",{remaining:Math.round(r.d),reserved:r.transfer.reserved,net:r.transfer.net});
      }
      if (r.advancedMs && !lead.recounted) {
        lead.recounted=true;
        c.emit("entrance-advance",{remaining:Math.round(r.d),advancedMs:r.advancedMs,walk:r.walk,value:r.value});
      }
      if (lead.repeat && lead.paid && !lead.repriced && r.value>0) {
        const field=60*alternative(lead.key);
        const required=requiredReturn(lead.key,m.portals[lead.key].from,field);
        if (required<r.value && r.value<=1.15*field) {
          lead.repriced=true;
          c.emit("entrance-pace",{remaining:Math.round(r.d),value:r.value,field,required:Math.round(required)});
        }
      }
      // Leave more than a full scouting step outside sighting range.
      // Recovery can preserve a heading, never start the final approach.
      if (continueOnly) return r.d>144 ? {...r,continuing:true} : undefined;
      // Once in sighting range ordinary local choices handle the last
      // few metres. Never turn the old position into a contact leg.
      if (r.d<=48) return;
      const hunt=!committedField && passingHunt(pose,track,r);
      if (hunt) {
        const {offer,field}=hunt;
        endSearch("opportunity",undefined,{distance:Math.round(offer.d),field:Math.round(field),value:offer.value});
        return beginSearch(offer,offer.key);
      }
      // One clear side step can break an observed out-and-back on a
      // distant untried approach. Preserve the original stall clock,
      // inspection, price and budget even if the new leg goes nowhere.
      const sample=lead.reading;
      // Compare a detour with the closest point actually reached, even
      // if the first hill stopped us before we made any progress.
      // A renewed sighting hands control back to live entrance checks.
      const rec=m.portals[lead.key];
      if (!lead.transfer && !lead.inspect && !lead.fieldSurvey && !lead.checks &&
          !lead.sighted && !r.allowance && lead.closest>48 && r.d>48 &&
          (lead.repeat ? rec?.cell===lead.cell && rec?.visit?.at===lead.visit :
            !rec && db.openings?.[r.key]?.inactiveAt==null) &&
          sample?.at===c.now && sample.quiet && sample.hp>=.95 && sample.stamina>=.8 &&
          !m.pending && c.lastPenalty<=5 && c.lastPenalty===m.vitae &&
          c.now-lead.at-lead.defending<=85000 && c.now-lead.start+5000<lead.budget) {
        r.skirtSince=lead.start;
        r.closest=lead.closest;
        r.sinceAdvance=c.now-lead.at-lead.defending;
      }

      const stop=earlierOpeningStop(pose,sample);
      if (stop) r.approachStop=stop;
      const scouting=lead.opening && lead.opening===db.openings?.[r.key] && !m.portals[r.key] && !r.allowance &&
          m.portalFacts[r.key].at===lead.appraised && !lead.sidestepped && !lead.checks &&
          !lead.defending && lead.closest>144 && lead.scoutMs>=12000 && c.now-lead.at<=70000 &&
          c.now-lead.start+20000<lead.budget && sample?.at===c.now && sample.quiet &&
          sample.hp>=.95 && sample.stamina>=.8 && !m.pending;
      if (scouting && c.lastPenalty===0 && m.vitae===0) r.retraceSince=lead.at;
      // At a stable mild penalty require a real advance and the entire
      // measured circuit. A reversal alone cannot change the heading.
      const pay=lead.fieldPay;
      const resumed=scouting && lead.walkPenalty>0 && pay?.at>lead.start &&
        pay.at<=c.now-20000 && lead.at>pay.at && lead.best<=pay.gap-36 &&
        m.metrics.lastXpMs<=pay.at && c.now-lead.interrupted>=12000;
      const advanced=scouting && r.d<=lead.initial-36 && lead.best<=lead.initial-36 &&
        m.cooldown.examineArea===lead.start+600000 &&
        (resumed || lead.turnPenalty>0 && lead.turnPenalty<=5 && !lead.combatMs && m.metrics.lastXpMs<=lead.start);
      // Only a continuing search in good standing can price a circuit.
      // Include an already productive return, with the same trip and
      // receipt, only after real progress. A transfer cannot qualify.
      const returning=advancingReturn(rec) && r.d<lead.initial-18;
      const since=Math.max(lead.at,lead.interrupted ?? lead.at);
      // A short search can keep circling just outside the range at which
      // a live portal can be considered. A recent contact-capable sighting
      // can justify screening one shorter step after a measured loop.
      const vicinity=db.openings?.[lead.key];
      // A remembered outdoor height can help compare the last few
      // ordinary steps. It is never a waypoint or a contact instruction.
      if (lead.opening && lead.opening===vicinity && !rec && !lead.similar && !lead.checks &&
          lead.appraised===m.portalFacts[r.key].at && outdoors(vicinity) &&
          vicinity.triggerAt===vicinity.at && vicinity.inactiveAt==null &&
          vicinity.at>=0 && vicinity.at<=c.now && c.now-vicinity.at<6*3600000 &&
          r.d<=144 && Math.abs(vicinity.z-pose.z)>=12 && pose.cellResolved!==false &&
          sample?.at===c.now && sample.quiet && sample.hp>=.95 && sample.stamina>=.8 &&
          c.lastPenalty<=5 && m.vitae===c.lastPenalty && !m.pending)
        r.targetZ=vicinity.z;
      if (!rec && !lead.repeat && !lead.fieldSurvey && !lead.inspect && !lead.similar &&
          !lead.sidestepped && !lead.usedAdvance && !lead.checks && lead.closest>48 && r.d<=84 &&
          outdoors(vicinity) && vicinity.triggerAt===vicinity.at && vicinity.inactiveAt==null &&
          vicinity.at<=c.now &&
          c.now-lead.at-lead.defending<=70000 && c.now-lead.start+20000<lead.budget &&
          sample?.at===c.now && sample.quiet && sample.hp>=.95 && sample.stamina>=.8 &&
          c.lastPenalty===0 && m.vitae===0 && !m.pending) {
        if (r.d<=72 && c.now-vicinity.at<=60000 && c.now-since>=12000) r.viewSince=since;
        // A long approach can run out of full-length steps just before
        // the entrance comes into view. The evidence here is an actual
        // advance since the last interruption, never a remembered path.
        else if (lead.opening===vicinity && lead.appraised===m.portalFacts[r.key].at &&
            vicinity.at>=0 && c.now-vicinity.at<=6*3600000 && Math.abs(vicinity.z-pose.z)<=6 &&
            lead.initial-lead.best>=144 && r.d<=lead.closest+6 &&
            lead.at>(lead.interrupted ?? lead.start) && lead.at<=c.now && c.now-lead.at<=12000)
          r.freshAdvance=true;
      }
      if ((r.retraceSince!=null || returning || advanced) && !lead.sidestepped && !lead.checks &&
          lead.closest>144 && r.d<=lead.best+72 && c.now-since>=12000 &&
          c.now-lead.at-lead.defending<=70000 && c.now-lead.start+20000<lead.budget &&
          sample?.at===c.now && sample.quiet && sample.hp>=.95 && sample.stamina>=.8 && !m.pending &&
          canTurn(returning || advanced,sample,resumed ? lead.walkPenalty : lead.turnPenalty)) {
        r.circuitSince=since;
        r.bestGap=lead.best;
        // Both quiet progress and progress after a fight may warrant
        // a shorter turn. Keep the field payment a distinct observation.
        if (advanced) {
          r.advanceTurn=true;
          if (resumed) r.resumed=true;
        }
      }
      if (lead.repeat && !lead.transfer && !lead.fieldSurvey && rec?.visit?.paid>0 &&
          lead.cell===rec.cell && lead.visit===rec.visit.at && !lead.checks && lead.closest>144 &&
          !lead.paid && sample?.at===c.now && sample.quiet && sample.hp>=.95 && sample.stamina>=.8 &&
          !m.pending && c.now-lead.start+20000<lead.budget) {
        const prior=previousStop(pose,lead,rec);
        if (prior) r.detour=prior;
        // A failed start has no qualifying advance. Only two complete
        // quiet circuits can substitute for one, and only for steering.
        if (!prior && lead.best===lead.initial && lead.at===lead.start &&
            !lead.sidestepped && !lead.combatMs && lead.walkMs>=24000 &&
            c.now-since>=24000 && c.now-lead.start<=70000 && r.d<=lead.closest+54 &&
            c.lastPenalty<=5 && sample.hp>=.98 && m.recoveringSince==null &&
            !m.recentDeaths?.some(t=>c.now-t<REVIEW_MS) && m.metrics.lastXpMs<=lead.start &&
            (c.lastPenalty===0 ? m.vitae===0 && c.pack?.().kitUses>=12 && c.clearForReturnTurn?.() :
              canTurn(true,sample))) {
          r.loopStart=since;
          r.bestGap=lead.closest;
        }
      }
      if (!lead.repeat && !lead.fieldSurvey && db.openings?.[r.key]?.foot && r.d>72 && r.d<=384)
        r.trailMs=lead.budget-(c.now-lead.start);
      return r;
    }
    let best,score=-Infinity,prior,priorScore=-Infinity,msPerMetre,delays;
    let options;
    const dry=c.now-db.blocks.last>=180000 || c.now-m.metrics.lastXpMs>=120000;
    const slow=!dry && !(m.cooldown.examineArea>c.now) && slowProgress();
    for (const key of new Set([...Object.keys(m.portals),...Object.keys(db.openings || {})])) {
      if (earned && m.portals[key]?.visit?.risk!==false) continue;
      const r=bearing(key,pose,track,eligible,undefined,lead,earned);
      if (!r || r.d<=48 || r.d>144 && !r.repeat && (!(dry || slow) || m.cooldown.examineArea>c.now)) continue;
      if (r.secondLook && (committedField || !(dry || slow) || m.cooldown.examineArea>c.now)) continue;
      // Give an attempted return a chance to finish. A new, distant,
      // untried lead can wait until the next free walk. A search already
      // underway, a nearby opening and evidence of utility keep priority.
      if (committedField && r.d>144 && !r.repeat && !r.allowance && !r.similar) continue;
      // Scope access evidence to the start of an optional walk. The
      // live object, nearby leads, earned returns, recovery surveys
      // and witnessed connection patterns keep their own checks.
      if (r.d>144 && !r.repeat && !r.allowance && !r.similar && db.streetMiss &&
          r.d>openingRange*(c.interactions?.model?.roomConfidence?.(key,db.openings?.[key]) ?? 1)) continue;
      // Value a measured, qualified return after its own approach.
      // Keep the preference for shorter walks between untried leads.
      // Time saved in exploration is separate from XP. Prefer a paid
      // return, then a proven interchange, then an untried entrance.
      // A similar untried entrance can compete with one up to twice
      // as near. It always remains below measured connections.
      const interest=r.similar ? Math.min(1,r.similar.net/120000) : 0;
      let rank=r.transfer ? -1/(1+r.transfer.net) : r.repeat && !r.secondLook ? r.value || 0 : -r.d/(1+interest);
      if (!r.inspect && rank>priorScore) {prior=r.key;priorScore=rank;}
      // Price a recent unproductive stretch in metres at the player's
      // own pace. Never change distance, eligibility, budget or access.
      if (!r.repeat && !r.allowance && r.d>144) {
        delays ??= Object.entries(db.openings || {}).filter(([,p])=>p.delay?.approach);
        const exact=remainingDelay(db.openings[key]?.delay,m.portalFacts[key],r.d);
        const shared=delays.length ? nearbyDelay(r,pose,delays) : 0;
        const ms=Math.max(exact,shared);
        if (ms>0) {
          msPerMetre ??= walkingCost(track,c.now) || 0;
          if (msPerMetre>0) rank-=Math.min(.5*r.d,ms/msPerMetre)/(1+interest);
        }
      }
      // A click or contact observation belongs to this position only.
      const p=db.openings?.[key];
      if (!r.repeat && !r.allowance && !r.inspect && p && p.inactiveAt==null &&
          Number.isSafeInteger(p.at) && p.at>=0 && p.at<=c.now && c.now-p.at<86400000 &&
          (isEnvCellId(p.objCellId)?p.roomSeen:p.triggerAt)===p.at) {
        const a=m.portalFacts[key], f=p.foot;
        if (!r.similar && r.d>144 && outdoors(p) && outdoors(f) && f.cellResolved!==false &&
            Number.isSafeInteger(f.at) && f.at>=0 && f.at<=c.now && c.now-f.at<86400000 &&
            Math.abs(f.z-p.z)<=6 && distance(f,p)<=60 && !(m.danger[tile(f)]>c.now) &&
            Number.isSafeInteger(a.advertised) && a.advertised>0 && Number.isSafeInteger(a.flags) &&
            a.flags>=0 && a.flags<=0xffffffff && !a.requiresQuest && !a.quest)
          (options ??= []).push({r,p,a,rank});
      }
      // A priced return or current appraisal always wins over an
      // older observation, regardless of how close that observation is.
      if (r.inspect && best && !best.inspect) continue;
      if (!r.inspect && best?.inspect || rank>score) {best=r;score=rank;}
    }
    if (!best && !committedField && !earned) best=differentApproach(pose,track,eligible);
    if (!best) return;
    if (earned) {
      if (!best.repeat || !(best.value>0) || best.transfer || best.secondLook) return;
      best.recoveredWalk=m.cooldown.recall-c.now;
      delete m.cooldown.recall;
      walkHome=undefined;
    }
    return beginSearch(best,prior,options,score,slow);
  }
  function beginSearch(best,prior,options,score,slow) {
    const db=m.discovery;
    interrupted=undefined;
    const shared=!best.resumed && commonWalk(options,best,score);
    if (shared) best=shared.r;
    const budget=best.left || best.allowance || Math.min(REVIEW_MS,Math.max(600000,Math.ceil(1.3*(best.walk || 0))));
    const rec=m.portals[best.key];
    lead={key:best.key,repeat:best.repeat,start:c.now,best:best.d,closest:best.d,at:c.now,budget,
      initial:best.d,defending:0,combatMs:0,
      ...(best.resumed && {delay:best.delay,retreatPoint:best.retreatPoint}),
      ...(!best.repeat && !best.allowance && best.d>144 &&
        {opening:db.openings[best.key],appraised:m.portalFacts[best.key].at,scoutMs:0}),
      ...(best.allowance && {fieldSurvey:true,penalty:c.lastPenalty}),
      // Remember the original penalty. Never upgrade a survey or transfer.
      ...(!best.transfer && !best.allowance && c.lastPenalty>0 &&
        (best.repeat || !best.similar && best.d>144 && c.lastPenalty<=5) &&
        m.vitae===c.lastPenalty && {turnPenalty:c.lastPenalty}),
      ...(best.inspect && {inspect:true}),
      outside:outdoorRate(),
      ...(best.transfer && {transfer:true,level:m.level}),
      ...(best.secondLook && {secondLook:true}),
      ...(best.similar && {similar:true}),
      ...(best.repeat && {cell:rec.cell,visit:rec.visit?.at,walk:best.walk,walkMs:0,earned:0,paid:0,
        reference:baseline()})};
    const distant=!best.repeat && best.d>144;
    if (distant && lead.opening && lead.turnPenalty) lead.walkPenalty=lead.turnPenalty;
    if (best.allowance) m.cooldown.fieldSurvey=c.now+REVIEW_MS;
    if (best.inspect) {
      const p=db.openings[best.key];
      // One more walk is possible only after a later poor review and
      // a full interval away. Never renew this allowance on a restart.
      if (p.checked!=null) {
        p.inspectionSpent=true;
        lead.retry=true;
      }
      p.checked=c.now;
      lead.observed={objCellId:p.objCellId,x:p.x,y:p.y,z:p.z};
      lead.marker=m.portalFacts[best.key].advertised;
    }
    if (distant && !best.resumed || best.secondLook) m.cooldown.examineArea=c.now+600000;
    c.emit("entrance-search",{distance:Math.round(best.d),repeat:best.repeat,
      ...(best.recoveredWalk && {recoveredWalk:best.recoveredWalk}),
      ...(best.sampleReturn && {sampleReturn:true}),
      ...(best.secondLook && {secondLook:true}),
      ...(best.resumed && {resumed:true,budget}),
      ...(shared ? {choices:shared.choices,sharedMetres:shared.sharedMetres} :
        !best.inspect && !best.resumed && prior!==best.key && {avoidedDelay:true}),
      ...(best.similar && {similar:best.similar}),
      ...(best.searchMs && {searchMs:best.searchMs,searchCredit:best.searchCredit}),
      ...(c.lastPenalty>5 && {residual:c.lastPenalty}),
      ...(best.allowance && {fieldSurvey:true,approach:best.walk,budget}),
      ...(best.inspect && {inspect:true}),
      ...(lead.retry && {retry:true}),
      ...(best.transfer ? {transfer:best.transfer,approach:best.walk,budget} :
        best.repeat && {expected:best.value,approach:best.walk,budget}),...(distant && slow && {pace:slow})});
    return best;
  }
  // A quiet stay can support trying a visible door even when the
  // arrival did not identify its source. Never price an entrance here.
  function quietRoom(pose) {
    if (!trip && local?.quietSince!=null && !local.paid && !local.risk &&
        local.level===m.level && local.life===m.metrics.deaths && local.seen===c.now &&
        sameInterior(local.cell,pose)) return c.now-local.quietSince;
  }
  // The time of the last outdoor payment can predate this whole
  // visit. Use the witnessed landing to price a short first look.
  function firstLook(pose) {
    if (!trip?.seen || trip.exit || trip.rejoined!=null || trip.paid || trip.risk ||
        trip.level!==m.level || trip.low<.9 || !sameInterior(trip.cell,pose) ||
        pose.cellResolved===false || c.now<trip.entered || leave()) return;
    return {ms:c.now-trip.entered,hub:!!trip.hub};
  }
  function interior(pose) {
    return !!(trip?.seen && !trip.exit && !trip.hub && !trip.loops &&
      sameInterior(trip.cell,pose) && pose.cellResolved===true);
  }
  function sampling(pose) {
    return interior(pose) && !trip.risk && !leave();
  }
  function settling() {
    const clear=trip?.recheck?.clear;
    return !!clear && c.now>=clear.at && c.now-clear.at<1000;
  }
  function leave() {
    if (!trip && local?.paid) {
      if (local.risk) return "costly interior";
      if (c.now-local.last>=120000) return "dry interior";
    }
    if (!trip?.seen || trip.exit) return;
    if (trip.risk && !trip.continued && !settling()) return "costly interior";
    if (transfers.ready(trip)) return "connections";
    const time=c.now-trip.entered, gap=c.now-trip.last;
    // Spend more time only while actually opening up new ground.
    // Keep quiet hubs on their own clock and bound even a long chain
    // of empty rooms. A paid hunt must keep beating the field.
    if (gap>=120000 && trip.explored?.size>=3 && c.now-trip.newRoom<30000 &&
        !trip.risk && !trip.hub && trip.low>=.85 && c.lastPenalty<=5 &&
        c.pack?.().kitUses>=6 && (trip.paid ? gap<180000 && earning() : time<240000)) return;
    if (gap>=120000) return "dry interior";
    if (time>=240000 && gap>=45000 && pace(trip.xp,time)<.65*trip.baseline) return "slow interior";
  }
  // A few payments spread across rooms can justify a short circuit.
  // Drop the largest payment and price a further walk against the
  // field. The full approach still counts for any later expedition.
  function localPace() {
    return trip.paid>=3 && trip.low>=.9 && trip.comparison>=0 && c.lastPenalty===0 &&
      m.vitae===0 && m.lossAt==null && c.pack?.().kitUses>=6 &&
      pace(trip.xp-trip.largest,c.now-trip.entered+15000)>1.15*trip.comparison;
  }
  function betweenFights(goal) {
    return !!(trip?.seen && !trip.exit && !trip.risk && trip.low>=.8 && trip.paid>=3 &&
      c.now-trip.last>=30000 && sameInterior(trip.cell,c.bot.host.snap?.pose) &&
      (goal?.priorRoom || trip.paid>=6 || localPace()));
  }
  function earning() {
    return trip?.comparison>=0 && pace(trip.xp,c.now-trip.start)>1.15*trip.comparison;
  }
  function stocked() {
    const pack=c.pack?.();
    if (pack?.kitUses>=12) return true;
    return !!(trip?.seen && !trip.exit && !trip.risk && trip.paid>=6 && trip.low>=.9 &&
      pack?.staminaDoses>0 && sameInterior(trip.cell,c.bot.host.snap?.pose) && earning() &&
      c.lastPenalty>=0 && m.vitae===c.lastPenalty && c.lastPenalty<15 &&
      supplied({lowHp:Math.floor(trip.low*100)}));
  }
  // A recovering player can check a paid room only while the visit
  // itself shows a stable reserve. No change to pulling or exit rules.
  // The journey is already paid for here. A short additional walk
  // can be worthwhile even while the full return still falls short.
  // Keep the original price for leaving and every later expedition.
  function shortReserve(prior=false) {
    if (!trip || trip.rejoined!=null || trip.risk || trip.low<.9 || trip.level!==m.level ||
        m.lossAt!=null || m.recoveringSince!=null || !(trip.penalty>=0 && trip.penalty<=5 &&
        c.lastPenalty>=0 && c.lastPenalty<=trip.penalty && m.vitae===c.lastPenalty)) return false;
    const deaths=(m.recentDeaths || []).filter(t=>c.now-t<REVIEW_MS);
    if (deaths.length && (deaths.length>1 || c.now-deaths[0]<600000 ||
        c.lastPenalty>=trip.penalty && !(prior && trip.low===1))) return false;
    const pack=c.pack?.();
    return pack?.kitUses>=12 && pack?.staminaDoses>0;
  }
  function shortCheck() {
    const elapsed=c.now-trip.entered, limit=15000;
    return trip.checked==null && trip.paid>=12 && trip.rooms.size>=3 && elapsed>=180000 &&
      trip.entered-trip.start>=90000 && trip.comparison>0 && trip.largest>0 &&
      pace(trip.xp-trip.largest,elapsed+limit)>1.15*trip.comparison &&
      pace(trip.xp,c.now-trip.start+limit)>=.7*trip.comparison && shortReserve();
  }
  // On a repeat visit, previously explored rooms can leave the player
  // idle even after a few quick wins. Only when there is no other walk,
  // consider the last known paying cells of this same entrance.
  function priorRoom(pose,clear,connected) {
    if (!betweenFights({priorRoom:true}) || trip.checked!=null || !trip.rooms || trip.rooms.size<2 ||
        trip.paid>=6 || !(trip.comparison>=0) || c.now-trip.last>=90000 || leave() ||
        !shortReserve(true)) return;
    const before=m.expeditions?.[trip.key], here=m.portals[trip.key];
    if (!before || !here || here.at!==trip.entered || here.cell!==trip.cell || before.cell!==trip.cell ||
        before.wcid!==here.wcid || !before.from || !here.from || !(distance(before.from,here.from)<3) ||
        before.paidLevel!==m.level || before.lastPaid!==before.at || !(before.at<trip.entered &&
        c.now-before.at<7200000) || before.withdrawals || before.deaths || before.dry ||
        !(before.returns>=2 && before.history?.n===before.returns && before.paidReturns>=12 &&
        before.paidInside>0 && before.history.ms>=before.paidInside && before.expenses>=0)) return;
    // Include the walk in the old price. Price the next 15 seconds
    // against the current visit too, dropping the largest payment.
    if (!(pace(before.history.xp,before.history.ms+before.expenses)>trip.comparison &&
        pace(trip.xp-trip.largest,c.now-trip.entered+15000)>1.15*trip.comparison)) return;
    let best, high=0, pairedRoom;
    const nearby=[];
    for (const key in m.sites) {
      const p=m.sites[key], id=p.objCellId;
      if (!sameInterior(trip.cell,p) || String(id)!==key || pose.objCellId===id || trip.rooms.has(id) ||
          !(p.at<=before.at && p.at>=before.at-Math.min(before.paidInside,1200000) &&
            p.kills>=1 && p.xp>0 && m.visits[id]>0 && m.visits[id]<trip.entered) ||
          m.danger[id]>c.now || ![p.x,p.y,p.z].every(Number.isFinite)) continue;
      const d=distance(pose,p);
      if (!(d>5 && d<=45) || !clear(p)) continue;
      if (p.kills<3) {
        if (connected && nearby.length<16) nearby.push(p);
        continue;
      }
      const score=p.xp*Math.min(6,p.kills)/(p.kills*(30+d));
      if (score>high) {high=score;best=p;}
    }
    if (!best) for (const a of nearby) if (a.kills===2) for (const b of nearby) {
      if (a===b || Math.abs(a.at-b.at)>50000 || !adjoining(a,b,connected)) continue;
      const score=(a.xp+b.xp)/(30+distance(pose,a)+distance(a,b));
      if (score>high) {high=score;best=a;pairedRoom=b.objCellId;}
    }
    if (best) return {objCellId:best.objCellId,x:best.x,y:best.y,z:best.z,...(pairedRoom && {pairedRoom})};
  }
  function adjoining(p,q,connected) {
    return Math.abs(p.z-q.z)<=3 && distance(p,q)<=15 && connected(p.objCellId,q.objCellId);
  }
  function roomReady(goal) {
    if (goal?.shortCheck) return trip?.shortStart!=null && trip.shortStart===goal.start &&
      trip.checked===trip.paid && c.now>=goal.start && c.now-goal.start<15000 &&
      !!goal.priorRoom===!!trip.priorRoom && shortReserve(!!goal.priorRoom);
    if (!c.lastPenalty) return true;
    return !!(trip?.paid>=8 && trip.low>=.9 && trip.penalty<15 && c.lastPenalty>0 &&
      c.lastPenalty<=trip.penalty && m.vitae===c.lastPenalty && m.lossAt==null &&
      !m.recentDeaths?.some(t=>c.now-t<REVIEW_MS) && stocked());
  }
  function paidRoom(pose,clear,connected) {
    if (!betweenFights() || leave() || !trip.rooms || c.now-trip.last>=90000) return;
    const circuit=localPace() && (trip.checked==null || trip.repaid>0 && trip.checks===trip.repaid);
    if (trip.paid-(trip.checked || 0)<(circuit?1:3)) return;
    const brief=(!earning() && !circuit) || !roomReady();
    if (brief && !shortCheck()) return;
    let best, high=0;
    const nearby=[];
    for (const [id,r] of trip.rooms) {
      const delay=circuit?45000:90000;
      if (!r.paid || r.paid<3 && !connected || id===pose.objCellId || c.now-r.at<delay ||
          c.now-r.at>600000 || !(m.visits[id]>=trip.entered && c.now-m.visits[id]>=delay) ||
          m.danger[id]>c.now || !clear(r.point)) continue;
      const d=distance(pose,r.point);
      if (!(d>5 && d<=(brief?45:60))) continue;
      const close=circuit && d<=36 && (r.paid>=2 || trip.rooms.size>=3);
      if (r.paid<3 && !close) {
        if (r.first<=r.at && c.now-r.first<=600000) nearby.push(r);
        continue;
      }
      const score=r.xp/(30+d);
      if (score>high) {high=score;best=r.point;}
    }
    if (best) return brief?{...best,shortCheck:true}:best;
    // A single fight can spill through an opening. A pair is only a
    // fallback. Both cells must pass every check in their own right.
    for (const a of nearby) if (a.paid===2) for (const b of nearby) {
      if (a===b || Math.max(a.at,b.at)-Math.min(a.first,b.first)>50000) continue;
      const p=a.point,q=b.point;
      if (!adjoining(p,q,connected)) continue;
      const score=(a.xp+b.xp)/(30+distance(pose,p)+distance(p,q));
      if (score>high) {high=score;best={...p,pairedRoom:q.objCellId};}
    }
    return brief && best?{...best,shortCheck:true}:best;
  }
  // A selected pair spends both sets of receipts and shares one
  // repayment. Independent rooms retain their own claims.
  function checkedRoom(point) {
    if (!trip) return;
    const first=trip.checked==null;
    trip.checked=trip.paid;
    if (point?.priorRoom) {
      const ids=point.pairedRoom?[point.objCellId,point.pairedRoom]:[point.objCellId];
      if (!first || !point.shortCheck || !(trip.rooms?.size<6) || point.pairedRoom===point.objCellId ||
          ids.some(objCellId=>trip.rooms.has(objCellId) || !sameInterior(trip.cell,{objCellId}))) return;
      // A fresh payment at either end can repay this walk once. Leave
      // every past payment out of the current visit.
      const checked={at:c.now};
      for (const id of ids) trip.rooms.set(id,{paid:0,xp:0,checked});
      trip.shortStart=c.now;
      trip.priorRoom=true;
      trip.checks=1;
      if (point.pairedRoom) trip.pairs=1;
      return;
    }
    const room=trip.rooms?.get(point?.objCellId);
    if (!room) {
      // A check without a matching observation must not grant a retry.
      trip.rooms?.clear();
      return;
    }
    const partner=point.pairedRoom && trip.rooms.get(point.pairedRoom);
    if (point.pairedRoom && (!partner || partner===room || room.paid!==2 ||
        !(partner.paid>=1 && partner.paid<3))) {
      trip.rooms.clear();
      return;
    }
    room.paid=room.xp=0;
    room.checked={at:c.now};
    if (point.shortCheck) trip.shortStart=c.now;
    if (partner) {
      partner.paid=partner.xp=0;
      partner.checked=room.checked;
      trip.pairs=(trip.pairs || 0)+1;
    }
    trip.checks=(trip.checks || 0)+1;
  }
  // A previous life may have seen both ends of a short round trip.
  // Let a healthy visit sample the rooms before prioritizing a trip
  // straight back. Preserve onward travel and the normal exit decision.
  function backtrack(pose,landing) {
    if (!trip?.seen || trip.exit || !sameInterior(trip.cell,pose) || leave() ||
        m.lossAt!=null || c.now-m.recentDeaths?.at(-1)<600000) return false;
    const entry=m.portals[trip.key];
    const origin=portalView(entry?.from);
    if (entry?.at!==trip.entered || !origin ||
        !(distance(origin,{...landing,z:origin.z})<=120)) return false;
    const short=!(c.pack().kitUses>=6);
    if (short && c.now-trip.entered>=45000) return false;
    if (!trip.survey) {
      trip.survey=true;
      c.emit("interior-survey",{short});
    }
    return true;
  }
  return {paid,arrived,priceDoorway,observe,caution,profitable,repeatable,paidSight,surveyReady,direction,returning,inTransit,recoveringDirection,deferTransfer,leave,sight,view,backtrack,
    deferStreet,blockedDetour,approachRecovery,approached,sighting,searchKey:()=>lead && !staleLead() ? lead.key : undefined,
    passingBuilding,firstLook,interior,sampling,settling,quietRoom,betweenFights,paidRoom,priorRoom,checkedRoom,
    stocked,roomReady,resumeHunt,rested,browsing,browsed,
    huntingInside:pose=>!!(trip?.seen && !trip.exit && trip.paid && !trip.risk &&
      sameInterior(trip.cell,pose) && !leave()),
    transfer,surveyAllowance,fieldTrial,inspecting,recovered,resemblance,holdOpening,checkOpening,obstruct,shopped:transfers.shopped,
    inspectExits:(pose,live,rooms)=>transfers.survey(trip,pose,live,rooms),
    rejoined:()=>!!trip?.loops,
    comparingExits:pose=>!!trip && sameInterior(trip.cell,pose) && transfers.comparing(trip,true),
    exposedLanding,exitPreference:p=>transfers.rank(trip,p),
    sightings:()=>views.keys(),forget:key=>views.delete(key)};
}
