import { isEnvCellId, worldXY } from "../nav_frame.js";
import { distance, tile } from "./planner.js";
import { expeditionBook, searchCost } from "./player_expeditions.js";
import { REVIEW_MS, walkingCost } from "./player_economy.js";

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
  const expeditions=expeditionBook(c);
  let trip, local, since, lead, withdrawal, buckets=[];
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
    finishWithdrawal("combat");
    if (!trip) {
      if (!outdoors(e.pose)) {
        if (local && sameInterior(local.cell,e.pose)) {
          local.paid++;
          local.last=c.now;
        }
        return;
      }
      since ??= c.now;
      if (lead?.repeat && lead.start<c.now && Number.isSafeInteger(e.gain))
        lead.earned+=e.gain;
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
      measureCost();
      // Only places where this character earned a measured reward on
      // this visit can suggest another look. Keep no names or targets.
      const {objCellId,x,y,z}=e.pose;
      if (![x,y,z].every(Number.isFinite)) return;
      const cells=trip.rooms ??= new Map();
      const row=cells.get(objCellId) || {paid:0,xp:0};
      cells.delete(objCellId);
      if (cells.size>=16) cells.delete(cells.keys().next().value);
      cells.set(objCellId,{point:{objCellId,x,y,z},paid:row.paid+1,xp:row.xp+e.gain,at:c.now});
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
    const record=m.portals[t.key];
    if (record?.at===t.entered && record.cell===t.cell) {
      record.visit=result;
      expeditions.learn(t.key,record);
    }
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
    finishWithdrawal("transfer");
    views.clear();
    local=undefined;
    const prior=baseline(), search=lead;
    lead=undefined;
    outside();
    if (trip) {
      if (!trip.seen || trip.exit || !cell || isEnvCellId(cell)) return finish("interrupted");
      trip.exit={at:c.now,cell};
      return;
    }
    if (!outdoors(g) || !isEnvCellId(cell)) return;
    const t=m.discovery?.outing;
    const start=t?.entrance===g.key || t?.sought===g.key ? t.start :
      search?.key===g.key && search.start<=g.start ? search.start : g.start;
    if (!(start>=0 && start<=c.now)) return;
    trip={key:g.key,cell,start,entered:c.now,level:m.level,paid:0,xp:0,
      low:1,risk:false,baseline:prior,last:c.now};
    c.emit("interior-start",{travel:c.now-start,baseline:prior});
  }
  function observe(pose,hp,stamina,quiet,withdrawing=false,defender) {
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
  function caution(death=false,foe) {
    if (lead) endSearch("danger",foe);
    m.cooldown.surveyPortal=c.now+120000;
    if (trip) trip.risk=true;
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
    if (!v || !outdoors(record.from) || !isEnvCellId(record.cell) ||
        m.danger[record.cell]>c.now || m.danger[tile(record.from)]>c.now ||
        p && !(distance(p,record.from)<3)) return false;
    const quote=expeditions.quote(key);
    if (!quote && m.expeditions?.[key]) return false;
    // A one-off withdrawal can end today's visit. A later, inexpensive
    // return still requires a fresh safety window and sufficient stock.
    if (c.lastPenalty>5 || quote?.concern || quote?.n>1)
      return qualified(key,p,0,quote,Math.max(v.baseline,baseline()));
    if (v.reason!=="returned" || v.risk || !(v.paid>=3 && v.inside>0 && v.duration>=v.inside) ||
        !(v.level>0 && m.level>0) ||
        c.now<v.at || c.now-v.at>7200000 || record.life!==m.metrics.deaths ||
        Math.abs(m.level-v.level)>Math.max(1,.2*v.level)) return false;
    const comparison=Math.max(v.baseline,baseline());
    return comparison>0 && v.rate>comparison*1.1;
  }
  // A voluntary search needs a way out. A small, currently visible
  // penalty after recovery need not veto a travel decision. It never
  // changes the opponent limits or the clearance required for the walk.
  function travelWindow() {
    return !!(outdoors(c.bot.host.snap?.pose) && m.discovery?.blocks?.count>=8 &&
      typeof c.bot.host.RecallToLifestone==="function" && !(m.cooldown.recall>c.now) &&
      !(m.cooldown.surveyPortal>c.now) && !m.discovery.outing && !trip && m.lossAt==null &&
      !m.recentDeaths?.some(at=>c.now-at<600000) && (!c.lastPenalty ||
        m.vitae===c.lastPenalty && m.vitae>0 && m.vitae<15));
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
  // A moderate residual penalty may allow a return to a well sampled
  // interior only. Keep the general survey closed. Stress the previous
  // minimum health by the full current penalty and reserve a clear exit.
  function surveyReady(key) {
    if (!travelWindow()) return false;
    if (!(c.lastPenalty>5)) return true;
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
  // A safe, well sampled interior need not lose its value forever
  // because the outdoor run five minutes before it happened to pay well.
  // Compare against a new window, including the cost of getting there.
  function repeatable(key,p,walk=0) {
    if (profitable(key,p) && !walk) return true;
    return qualified(key,p,walk,expeditions.quote(key,walk),baseline());
  }
  function qualified(key,p,walk,quote,comparison) {
    const rec=m.portals[key], v=rec?.visit, attempt=m.places[key], death=m.deathSite;
    const lastDeath=m.recentDeaths?.at(-1);
    if (!surveyReady(key) || since==null || c.now-since<180000 || !quote?.canRetry ||
        !(v?.at<=c.now && walk>=0) || quote.concern && !(c.pack?.().kitUses>=6) ||
        !outdoors(rec.from) || !isEnvCellId(rec.cell) || p && !(distance(rec.from,p)<3) ||
        attempt?.failures && (attempt.streak!==0 || attempt.outcome!=="success") ||
        m.danger[rec.cell]>c.now || m.danger[tile(rec.from)]>c.now ||
        death && (lastDeath==null || c.now-lastDeath<4*REVIEW_MS) &&
          (isEnvCellId(death.objCellId) ? sameInterior(rec.cell,death) : distance(rec.from,death)<192))
      return false;
    const previous=c.lastPenalty>5 ? m.economy.last.rate : 0;
    if (c.lastPenalty>5 && (m.expeditions[key]?.deaths!==0 || m.expeditions[key]?.streak>1)) return false;
    return returnValue(quote)>1.15*Math.max(previous,60*comparison);
  }
  function endSearch(reason,foe) {
    if (!lead) return;
    const key="seek:"+lead.key;
    m.cooldown[key]=Math.max(m.cooldown[key] || 0,c.now+900000);
    const cost=lead.repeat && searchCost(m.expeditions[lead.key],m.portals[lead.key],lead,c.now);
    if (cost && reason==="danger")
      withdrawal={key:lead.key,type:m.portals[lead.key].wcid,cell:lead.cell,visit:lead.visit,start:c.now,last:c.now,
        foe:foe?.guid,actor:foe?.wcid,price:m.expeditions[lead.key].stopped};
    c.emit("entrance-search-end",{reason,duration:c.now-lead.start,closest:Math.round(lead.best),
      ...(cost && {approach:cost})});
    lead=undefined;
  }
  function bearing(key,pose,track,eligible) {
    const rec=m.portals[key], p=rec?.from || m.discovery.openings?.[key], a=m.portalFacts?.[key];
    if (c.lastPenalty>5 && (!rec || !surveyReady(key))) return;
    if (!outdoors(p) || !a?.wcid || key!=="portal:"+a.wcid+":"+tile(p) ||
        rec && rec.wcid!==a.wcid || !(a.at<=c.now && c.now-a.at<=86400000) ||
        m.cooldown[key]>c.now || m.cooldown["seek:"+key]>c.now || m.danger[tile(p)]>c.now ||
        p.min>m.level || p.max>0 && p.max<m.level || !c.portalBook.allows(key)) return;
    const d=distance(pose,p);
    if (!Number.isFinite(d) || !rec && d>2304) return;
    // A return can pay for a longer approach. Reserve at least a
    // quarter of this review interval for hunting, exit and recovery.
    const walk=rec && d>72 ? Math.round(d*walkingCost(track,c.now)) : 0;
    if (rec ? !(walk<=.75*REVIEW_MS) || !repeatable(key,p,walk) : !eligible?.(key,p)) return;
    const [x,y]=worldXY(p.objCellId,p.x,p.y);
    const quote=rec && expeditions.quote(key,walk);
    return {key,x,y,d,repeat:!!rec,...(quote && {value:Math.round(returnValue(quote)),walk,
      ...(quote.searchMs && {searchMs:quote.searchMs,searchCredit:quote.searchCredit})})};
  }
  // A witnessed return earns priority over another optional stop only
  // while the same entrance still pays for the remaining walk. Asking
  // about it never starts a search or renews the progress clock.
  function returning(pose,track) {
    if (!lead?.repeat || c.now-lead.at>=90000 || c.now-lead.start>=lead.budget ||
        !surveyReady(lead.key) || m.cooldown.portal>c.now || m.cooldown.untriedPortal>c.now) return;
    return !!bearing(lead.key,pose,track);
  }
  // Several entrances can share the same tile. A previous crossing
  // between two outdoor places need not take over at the very end of
  // a different search. This cannot select or renew the search.
  function deferTransfer(from,pose,track,eligible) {
    if (!lead || c.now-lead.at>=90000 || c.now-lead.start>=lead.budget || !outdoors(from) ||
        !surveyReady(lead.key) || m.cooldown.portal>c.now ||
        m.cooldown.untriedPortal>c.now && !(c.goal?.untried || c.goal?.repeatVisit)) return false;
    const p=m.portals[lead.key]?.from || m.discovery.openings?.[lead.key];
    if (!outdoors(p) || !(distance(p,from)<=48)) return false;
    const r=bearing(lead.key,pose,track,eligible);
    if (!r || r.d>144 || r.repeat!==lead.repeat) return false;
    if (!lead.deferred) {
      lead.deferred=true;
      c.emit("transfer-deferred",{range:Math.round(r.d),separation:Math.round(distance(p,from)),repeat:r.repeat});
    }
    return true;
  }
  // A remembered appraisal supplies a bearing, never a portal action.
  // Reacquire the actual object under a fresh appraisal to attempt use.
  function direction(pose,track,eligible,continueOnly=false) {
    if (continueOnly && !lead || !travelWindow() ||
        m.cooldown.portal>c.now || m.cooldown.untriedPortal>c.now) return;
    const db=m.discovery;
    if (lead) {
      const r=bearing(lead.key,pose,track,eligible);
      if (!r) return endSearch("unavailable");
      if (r.d<lead.best-18) {lead.best=r.d;lead.at=c.now;}
      if (c.now-lead.at>=90000 || c.now-lead.start>=lead.budget) return endSearch("stalled");
      // Leave more than a full scouting step outside sighting range.
      // Recovery can preserve a heading, never start the final approach.
      if (continueOnly) return r.d>144 ? {...r,continuing:true} : undefined;
      // Once in sighting range ordinary local choices handle the last
      // few metres. Never turn the old position into a contact leg.
      if (r.d<=48) return;
      return r;
    }
    let best,score=-Infinity;
    const dry=c.now-db.blocks.last>=180000 || c.now-m.metrics.lastXpMs>=120000;
    const slow=!dry && !(m.cooldown.examineArea>c.now) && slowProgress();
    for (const key of new Set([...Object.keys(m.portals),...Object.keys(db.openings || {})])) {
      const r=bearing(key,pose,track,eligible);
      if (!r || r.d<=48 || r.d>144 && !r.repeat && (!(dry || slow) || m.cooldown.examineArea>c.now)) continue;
      // Value a measured, qualified return after its own approach.
      // Keep the preference for shorter walks between untried leads.
      const rank=r.repeat ? r.value || 0 : -r.d;
      if (rank>score) {best=r;score=rank;}
    }
    if (!best) return;
    const budget=Math.min(REVIEW_MS,Math.max(600000,Math.ceil(1.3*(best.walk || 0))));
    const rec=m.portals[best.key];
    lead={key:best.key,repeat:best.repeat,start:c.now,best:best.d,at:c.now,budget,
      ...(best.repeat && {cell:rec.cell,visit:rec.visit?.at,walk:best.walk,earned:0})};
    const distant=!best.repeat && best.d>144;
    if (distant) m.cooldown.examineArea=c.now+600000;
    c.emit("entrance-search",{distance:Math.round(best.d),repeat:best.repeat,
      ...(best.searchMs && {searchMs:best.searchMs,searchCredit:best.searchCredit}),
      ...(c.lastPenalty>5 && {residual:c.lastPenalty}),
      ...(best.repeat && {expected:best.value,approach:best.walk,budget}),...(distant && slow && {pace:slow})});
    return best;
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
  // A short pause after a productive run is an opportunity to check
  // an earlier room. No extension to the ordinary dry departure clock.
  function betweenFights() {
    return !!(trip?.seen && !trip.exit && !trip.risk && trip.low>=.8 && trip.paid>=6 &&
      c.now-trip.last>=30000 && sameInterior(trip.cell,c.bot.host.snap?.pose));
  }
  function paidRoom(pose,clear) {
    if (!betweenFights() || leave() || !trip.rooms || c.now-trip.last>=90000 ||
        trip.paid-(trip.checked || 0)<3 || !(trip.baseline>0) ||
        pace(trip.xp,c.now-trip.start)<=1.15*trip.baseline) return;
    let best, high=0;
    for (const [id,r] of trip.rooms) {
      if (r.paid<3 || id===pose.objCellId || r.at<=(trip.probedAt ?? -1) || c.now-r.at<90000 ||
          c.now-r.at>600000 || !(m.visits[id]>=trip.entered && c.now-m.visits[id]>=90000) ||
          m.danger[id]>c.now || !clear(r.point)) continue;
      const d=distance(pose,r.point);
      if (!(d>5 && d<=60)) continue;
      const score=r.xp/(30+d);
      if (score>high) {high=score;best=r.point;}
    }
    return best;
  }
  function checkedRoom() {
    if (!trip) return;
    trip.checked=trip.paid;
    trip.probedAt=c.now;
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
  return {paid,arrived,observe,caution,profitable,repeatable,surveyReady,direction,returning,deferTransfer,leave,sight,view,backtrack,
    betweenFights,paidRoom,checkedRoom,resumeHunt,rested,browsing,browsed,
    sightings:()=>views.keys(),forget:key=>views.delete(key)};
}
