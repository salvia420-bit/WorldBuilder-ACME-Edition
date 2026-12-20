// One ordered pass per character. This is a projection of events, never
// a second campaign database. Every tick belongs to at most one trip.
import { actions } from "./route_attempts.mjs";
import { area, bands, nearLevel, readiness } from "./route_graph.js";
import { crowdObserver, signature } from "./knowledge.mjs";

const source="journal";
const incomplete=new Set(["session","disconnect","end","run","cutoff","refresh"]);
const recoveries=new Set(["rest","fatigue","recover","recovery","heal"]);
const preparation=new Set(["dungeon-rest","shop-rest","journey-prepare","field-transit-rest"]);
const safeKey=k=>/^shop:\d+:\d+(,\d+)?$/.test(k);
const keyOf=e=>e.dungeon ? "dungeon:"+e.dungeon : (e.creature || e.survey) && /^\d+,\d+$/.test(e.fieldKey) ?
  "field:"+e.fieldKey : e.creature ? "via:"+e.exit+":"+e.creature :
  [e.supplier,e.focusSeller,e.pawn].find(safeKey) || (e.trophy && "delivery");

function activity(sample,phase,casting,resting) {
  if (sample.action==="Combat") return "Fight";
  if (sample.action==="Loot") return "Loot";
  if (casting) return "Prepare magic";
  if (resting || recoveries.has(sample.state) || sample.action==="Supplies") return "Recover";
  if (phase==="return") return "Return";
  if (safeKey(sample.goal) || phase==="shop") return "Trade";
  if (phase==="inside") return "Explore inside";
  if (["travel","transit","hub","home","approach","prepare","linked"].includes(phase)) return "Travel";
  return "Explore";
}

export function combatReceipt(levels,e) {
  const level=levels==null ? e.creatureLevel : levels[e.wcid];
  const matched=Number.isInteger(e.level) && e.level>0 && Number.isInteger(level) && level>0 &&
    (e.creatureLevel===undefined || e.creatureLevel===level);
  return {matched,near:matched && nearLevel(e.level,level),level:matched ? level : undefined};
}

export function history(pilot,{levels,world,onChoice,detail=true}={}) {
  const trips=[], attempts=[], segments=[], moves=[], choices=[], builds=[], receipts=[];
  const crowds=[], observeCrowd=crowdObserver();
  let valid=false, session, build, mode, epoch, time, seq=0, at, state={}, sample={}, here;
  let trip, phase, casting, resting, level, visit, progress=0, near=0, lastSample, disconnected;
  let active=0, lastReview, recovery, withdrawal, magic, route, shopRest, lastXp;
  let hurt=false, tired=false;
  const pending=[], crossing=new Set(), trophies=new Map();
  const stamp=()=>({pilot,session,seq,build,epoch,mode,source});
  const identity=()=>[pilot,session,seq].join("/");
  function current() {
    if (!trip) trip={...stamp(),id:identity(),origin:here,start:at,started:time,ready:state,
      ms:0,near:0,matched:0,unmatched:0,xp:0,combatXp:0,trophyXp:0,deaths:0,
      exhausted:0,overload:0,sales:0,purchases:0,auras:0,partial:true};
    return trip;
  }
  function finish(reason,extra={}) {
    if (!trip) return;
    const partial=!!trip.missingStart || incomplete.has(reason);
    Object.assign(trip,{reason,partial,end:at,time,after:state,...extra});
    if (trip.ms || trip.route || trip.xp || trip.deaths || trip.near) trips.push(trip);
    trip=phase=route=recovery=withdrawal=shopRest=undefined;
  }
  function advance(next) {
    if (!Number.isFinite(next) || next<0) return;
    at ??= next;
    if (next<=at) return;
    const ms=next-at;
    if (lastSample!=null) {
      const t=current(), kind=activity(sample,phase,casting,resting);
      if (detail) {
        const prev=segments.at(-1);
        if (prev && prev.trip===t.id && prev.kind===kind && prev.area===here && prev.time===time) prev.ms+=ms;
        else segments.push({pilot,session,trip:t.id,area:here,kind,time,at,ms,level:state.level});
      }
      active+=ms;
      t.ms+=ms;
      if (state.hp>0 && next-lastSample<=10000 && !disconnected) {
        if (state.stamina===0 && state.maxStamina>0) t.exhausted+=ms;
        if (state.burden>100) t.overload+=ms;
      }
    }
    at=next;
  }
  function begin(action,target,from) {
    const origin=area(from) || here;
    return {...stamp(),id:identity(),trip:current().id,action,origin,target,
      before:state,start:at,started:time};
  }
  function resolve(a,ok,result,extra) {
    const end=extra?.end ?? at;
    const record={...a,...extra,ok,result,end,time,ms:Math.max(0,end-a.start),after:state};
    if (detail || ["door","approach","portal","quote","sell","buy"].includes(a.action)) {
      attempts.push(record);
      pending.push(record);
    }
    if (a.action==="door" && ok===false) crossing.delete(a.target);
    if (!ok) return;
    const t=current();
    if (a.action==="door" && !crossing.has(a.target)) {
      crossing.add(a.target);
      progress++;
    }
    if (a.action==="study" || a.action==="aura" || a.action==="sell" || a.action==="buy") progress++;
    if (a.action==="sell") t.sales+=record.amount;
    if (a.action==="buy") t.purchases+=record.amount;
    if (a.action==="aura") {
      t.auras++;
      t.firstAura ??= at;
      // The registry is sampled infrequently on older controllers.
      if (magic && !magic.active) magic.active=1;
    }
  }
  const transactions=actions(begin,resolve);
  function move() {
    if (!here || !(state.hp>0)) return;
    const node=here+"/"+bands(state).join(".");
    if (visit?.node===node) return;
    if (visit) moves.push({from:visit.node,to:node,fromArea:visit.area,area:here,
      at,time,route:trip?.local ? here : route || here,near,progress,session,pilot,trip:current().id});
    visit={area:here,node};
  }
  // Roaming has no declared destination. A measured crossing ends a
  // visit even when the next square yields no kills. Declared journeys
  // keep the whole approach, recovery and return on their original trip.
  function crossLocal(place,award) {
    if (!place || !trip) return;
    const resume=award && !trip.route && !trip.preparing && !(trip.prepareUntil>at) &&
      phase!=="shop" && here && (trip.matched || trip.unmatched);
    if (!resume && (!trip.local || trip.route===place)) return;
    // The XP event can precede both its combat receipt and the next
    // sample. Only move its exact same-tick match along with the kill.
    const xp=award && lastXp?.trip===trip && lastXp.at===at && lastXp.gain===award.gain ?
      lastXp.gain : 0;
    trip.xp-=xp;
    const returning=phase==="return";
    // An incidental kill on a shopping or preparation leg belongs to
    // that leg if ordinary roaming resumes without a planned journey.
    finish(resume ? "prepared" : "crossed");
    if (returning) phase="return";
    route=place;
    Object.assign(current(),{local:true,route,origin:place,launch:place,xp});
  }
  function plan(key,e,via) {
    // A network exit can be a leg of a surface or dungeon journey.
    // Consolidate that approach and all preceding preparation once.
    if (trip?.route && (trip.local || trip.route!==key) && !trip.connecting) finish("replanned");
    const t=current();
    if (!t.route) {
      t.launch=here;
      t.depart=at;
      t.ready={...state,level:e.level || state.level};
      t.planSeq=seq;
    }
    t.route=route=key;
    if (e.gate) t.entrance=area(e.gate);
    t.via=via || t.via;
    t.name=e.name || e.destination || t.name;
    t.connecting=false;
    phase="travel";
  }
  function logChoice(type,e) {
    const row={...stamp(),type,time,at,here,ready:state,trip:current().id};
    if (type==="route-choice") Object.assign(row,e);
    else if (type==="dungeon-plan") {
      row.actual="dungeon:"+e.lb;
      row.reason=lastReview?.excluded;
      row.candidates=lastReview?.candidates;
      row.alternatives=e.alternatives;
      row.hurdle=e.hurdle;
      row.protected=!!(e.trophy || e.redirects || e.via);
    } else if (type==="journey") row.actual="field:"+e.key;
    else if (type==="field-transit-plan") row.actual=keyOf(e);
    else {
      row.actual=e.key;
      row.alternatives=e.alternatives?.map(r=>r[0]);
      row.protected=!!(e.dungeon || e.conserve || e.retreat || e.journey || e.errand);
      row.reason={walls:e.wallsSkipped,steep:e.steepSkipped,water:e.waterSkipped};
    }
    if (!row.actual) return;
    onChoice?.(row);
    choices.push(row);
  }
  function read(row) {
    // seq is the campaign's monotone primary key across all sessions.
    // Re-reading any prefix (including a checkpoint) has no effect.
    if (row.seq<=seq) return;
    seq=row.seq;
    time=row.time;
    const type=row.type, e=typeof row.data==="string" ? JSON.parse(row.data) : row.data;
    if (type==="run" || type==="session" || type==="end" || type==="disconnect") {
      observeCrowd(type,e);
      if (valid) {
        transactions.reset(type);
        finish(type);
      }
      if (type==="run") {
        valid=world ? signature(e.sources)===world :
          e.config?.variant==="player" && pilot==="player-"+e.config.profile?.slice(0,32) &&
          signature(e.sources)===e.config.profile;
        build=e.policy;
        mode=e.routes || "legacy";
        epoch=e.routeEpoch;
      }
      session=seq;
      hurt=tired=false;
      visit=phase=casting=resting=magic=lastReview=here=undefined;
      sample=state={};
      pending.length=0;
      disconnected=true;
      if (!valid) at=lastSample=undefined;
      return;
    }
    if (!valid) return;
    const crowd=observeCrowd(type,e);
    if (crowd) crowds.push({...crowd,time});
    if (type==="controller-build" || type==="route-unavailable") {
      if (type==="controller-build") build=e.policy;
      else if (!e.retry) mode="off";
      builds.push({...stamp(),time});
      return;
    }
    advance(e.at);
    if (type==="sample") {
      // A sample follows its transaction events in the same save.
      sample=e;
      here=area(e.pose);
      // A rest often spans dozens of samples. Count each depleted
      // reserve once when it recovers, even without a single large jump.
      if (e.level>level) progress++;
      if (e.hp>0) {
        if (e.hp<.55*e.maxHp) hurt=true;
        if (e.stamina<.35*e.maxStamina) tired=true;
        if (hurt && e.maxHp>0 && e.hp>=.85*e.maxHp) {hurt=false;progress++;}
        if (tired && e.maxStamina>0 && e.stamina>=.65*e.maxStamina) {tired=false;progress++;}
      }
      level=e.level;
      state=readiness(e.stock ? e : {...e,stock:magic});
      crossLocal(here);
      // The campaign clock spans logins. The first few ticks can be
      // journaled before the new session has its first sheet and pose.
      if (trip) {
        if (!trip.ready.level && state.level) trip.ready=state;
        trip.origin ??= here;
      }
      lastSample=e.at;
      disconnected=false;
      for (const a of pending) if (e.at-a.end<=5000) a.after=state;
      pending.length=0;
      transactions.observe(type,e,at);
      if (withdrawal!=null && at-withdrawal>=5000 &&
          state.hp>=.7*state.maxHp && e.fieldContext?.underAttack===false &&
          !e.fieldContext.within12 && !e.fieldContext.withdrawing && e.action!=="Combat")
        finish("withdrawal",{safeExit:true,recoveryMs:at-withdrawal});
      move();
      return;
    }
    if (at==null) return;
    if (type==="item-magic") {
      const {tier,focus,tapers,lead,auras,active}=e;
      magic={tier,focus,tapers,lead,conversion:e.conversion?.training,active:active?.length,
        learned:auras?.filter(a=>a.book?.length).length,withinSkill:auras?.filter(a=>a.spell).length};
      state={...state,...magic};
    }
    if (type==="dungeon-review") lastReview=e;
    // An expedition also emits journey, once per phase. It has a
    // quest id in place of a field key. Count the Hub, hunt, proof
    // and actual return as one trip, even across several landings.
    if (type==="expedition" && e.id) plan("quest:"+e.id,e);
    if (type==="journey" && e.id && !e.key) {
      if (trip?.route!=="quest:"+e.id) {
        plan("quest:"+e.id,e);
        trip.missingStart=true;
      }
      if (e.phase==="hunt") trip.entered ??= at;
      if (e.phase==="done" && e.reason==="withdrawal") {
        withdrawal=at;
        phase="return";
      } else if (e.phase==="done" && e.reason!=="death") {
        const back=e.reason==="back";
        finish(back && trip.trophyXp ? "reward":e.reason,{safeExit:back && state.hp>0,failedEntry:!trip.entered && !trip.trophyXp});
      } else phase=e.phase==="leave" ? "return" : e.phase;
      return;
    }
    if ((detail || onChoice) && ["route-choice","field-transit-plan","journey","dungeon-plan","decision"].includes(type))
      logChoice(type,e);
    // A planned rest commits time before the pilot knows which route
    // will still be feasible. End a local hunt now, keep any shopping
    // on this trip, then bind the actual destination at departure.
    if (preparation.has(type)) {
      if (trip?.local) finish("preparing");
      current().prepareUntil=at+170000;
      if (type==="shop-rest") shopRest={at,scroll:e.scroll};
    }
    if (type==="field-transit-plan") {
      const key=keyOf(e);
      if (e.creature || e.dungeon || e.survey) {
        plan(key,e,e.viaTown);
        trip.connecting=true;
        if (e.slot && e.exit && e.exit===e.wcid) trip.preparingRecall=true;
      } else {
        if (trip?.route) finish("return");
        const t=current();
        t.preparing=key;
        t.shopTown=e.viaTown;
        t.scroll=e.scroll;
        t.prepareAt=e.scroll && e.scroll===shopRest?.scroll && at-shopRest.at<=170000 ? shopRest.at : at;
        t.shopDepart=at;
        phase="travel";
      }
    }
    if (type==="dungeon-plan") plan("dungeon:"+e.lb,e);
    if (type==="journey" && e.key) plan("field:"+e.key,e);
    if (type==="dungeon-phase" || type==="field-transit-phase") {
      phase=e.phase;
      if (phase==="inside") current().entered=at;
    }
    if (type==="journey-arrival") current().entered=at;
    if (type==="decision") {
      if (e.kind==="shop" && !e.dungeon && !e.journey) {
        if (trip?.local) finish("restock");
        phase="shop";
      } else if (phase==="shop" && e.kind!=="leave") phase=undefined;
      if (e.kind==="portal" && trip?.route) trip.gate=e.key;
    }
    if (type==="issue" && e.kind==="portal-recall" && trip) delete trip.preparingRecall;
    if (type==="aura-plan") casting=true;
    if (type==="aura-result" || type==="aura-restore") casting=false;
    if (preparation.has(type) || type==="fatigue" || type==="journey-rest") resting=true;
    if (["fatigue-end","dungeon-recovery","journey-resume","stamina-rest","rest-result"].includes(type))
      resting=false;
    if (type==="arrival") {
      disconnected=true;
      // A result can precede the first sample after recall. Never use
      // the previous dungeon room as the origin of a new surface trip.
      here=undefined;
    }
    if (type==="retreat") phase="return";
    if (type==="retreat-end" && phase==="return") {
      if (withdrawal!=null && e.hp>0) finish("withdrawal",{safeExit:true,recoveryMs:at-withdrawal});
      phase=undefined;
    }
    transactions.observe(type,e,at);
    if (type==="combat-yield") {
      const match=combatReceipt(levels,e);
      const place=area(e.pose) || here;
      crossLocal(place,e);
      const t=current();
      if (!t.route && !t.preparing && !(t.prepareUntil>at) && phase!=="shop" && here) {
        t.route=route=place;
        t.launch=here;
        t.local=true;
      }
      if (match.matched) t.matched++;
      else t.unmatched++;
      if (match.near) {t.near++;near++;}
      t.combatXp+=e.gain || 0;
      receipts.push({pilot,session,seq,trip:t.id,area:place,time,at,
        wcid:e.wcid,player:e.level,xp:e.gain,...match});
    }
    if (type==="xp") {
      lastXp={trip:current(),at,gain:e.gain || 0};
      trip.xp+=lastXp.gain;
    }
    if (type==="trophy-pickup" && e.wcid) {
      const a=begin("pickup","trophy:"+e.wcid);
      trophies.set(e.wcid,{at,recipient:e.recipient,listed:e.listedXp,show:e.show===true});
      resolve(a,true,"picked-up");
      progress++;
    }
    if (type==="trophy-result") {
      const picked=trophies.get(e.wcid);
      if (picked && !picked.paid && e.submitted && e.recipient===picked.recipient) {
        const delivered=picked.show ? e.shown===true && e.confirmed===true : e.consumed===true;
        resolve(begin("delivery","recipient:"+e.recipient),delivered,
          delivered ? picked.show ? "shown":"delivered" : "retained");
        const paid=delivered && e.confirmed===true && e.xp>=picked.listed && picked.listed>0;
        resolve(begin("reward","trophy:"+e.wcid),!!paid,paid ? "rewarded" : "unconfirmed",
          {xp:paid ? e.xp : 0});
        if (paid) {
          current().trophyXp+=e.xp;
          picked.paid=true;
          progress++;
        }
      }
    }
    if (type==="contract-accepted" || type==="contract-count" || type==="contract-completed" || type==="task-count") progress++;
    // A resumed controller can inherit a preparation or approach from
    // an earlier session. Its duration spans both fragments. Preserve
    // the measured time in each, but neither is a complete trip.
    if (trip && e.duration>trip.ms && (type==="field-transit-result" ||
        type==="dungeon-result" && trip.route==="dungeon:"+e.lb ||
        type==="journey-result" && trip.route==="field:"+e.key)) trip.missingStart=true;
    if (type==="dungeon-result" && trip?.route==="dungeon:"+e.lb) {
      const safeExit=!!(e.entered && e.returnMs>0 && e.landingHp>0);
      Object.assign(trip,{entered:e.entered ? trip.entered ?? at-(e.indoorMs || 0)-(e.returnMs || 0) : undefined,
        safeExit,failedEntry:!e.entered && e.reason!=="recall-cancelled",loss:e.recallLoss,crowd:e.crowd,crowdSource:e.crowdSource,
        minHp:e.minHp,arrivalHp:e.landingHp,closeCall:e.closeCall});
      // The controller holds the next departure through critical recovery.
      // Charge this interval once, to the visit that caused it.
      if (e.reason==="death") {
        // The death event itself owns this count, including when the
        // travel result is emitted on the same tick just before it.
        phase="return";
      } else if (!safeExit && e.reason==="withdrawal") {
        // A failed approach releases the travel controller before
        // combat ends. Its result alone cannot establish survival.
        withdrawal=at;
        phase="return";
      } else if (safeExit && e.closeCall && e.landingHp<.35*state.maxHp) {
        recovery=e;
        resting=true;
      } else finish(e.reason);
    }
    if (type==="dungeon-recovery" && recovery && recovery.lb===e.lb && e.reason!=="death") {
      finish(recovery.reason,{recoveryMs:e.elapsedMs});
    }
    if (type==="field-transit-result") {
      // Earlier builds recorded a lost preparation as a failed
      // portal. Issued spells retain their actual outcome.
      if (!e.reached && (e.reason==="recall-cancelled" ||
          e.reason==="link-unconfirmed" && trip?.preparingRecall)) finish("recall-cancelled");
      else if (!e.reached) finish(e.reason,{failedEntry:true});
      else phase=trip?.preparing ? "shop" : "travel";
    }
    if (type==="journey-result" && trip?.route==="field:"+e.key) {
      if (e.reason==="withdrawal") {
        withdrawal=at;
        phase="return";
      } else finish(e.reason);
    }
    if (type==="death") {
      hurt=tired=false;
      current().deaths++;
      trip.lossArea=here;
      finish("death");
      visit=casting=resting=magic=undefined;
      disconnected=true;
    }
  }
  // Bound the long-lived projection without ever trimming the source.
  function expire(start) {
    if (detail) return;
    for (const rows of [trips,attempts,receipts,moves,builds,crowds]) {
      let old=0;
      while (rows[old]?.time<start) old++;
      if (old) rows.splice(0,old);
    }
  }
  return {pilot,trips,attempts,segments,receipts,moves,builds,choices,crowds,read,expire,
    get session(){return session;},get now(){return at;},get active(){return active;},
    get state(){return state;},get cursor(){return seq;},get progress(){return progress;},
    get open(){return trip && {...trip,time,end:at,after:state,reason:"cutoff"};},
    get pending(){return transactions.pending();}};
}
