import { worldXY } from "../nav_frame.js";
import { distance, tile } from "./planner.js";
import { projectedLoss, shortfall } from "./player_costs.js";
import { ambition, curiosity, hourly, measureRate, modestPayment, rateEstimate, REVIEW_MS, walkingCost } from "./player_economy.js";

// A strategy prices the next stretch of play. It can influence the
// ranking of a free choice or the bearing of a clear local step. It has
// no way to issue a command, select an object, or modify a safety limit.
const MINUTE=60000, SPAN=5*MINUTE, horizon=6*60*MINUTE, cap=128;
const unit=x=>Math.min(1,Math.max(0,x));
const outdoor=p=>{
  const id=p?.objCellId, n=id&65535;
  if (Number.isSafeInteger(id) && id>0 && id<=0xffffffff && n>=1 && n<=64 &&
      id>>>24<255 && (id>>>16&255)<255 && p.cellResolved!==false &&
      Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)) return id>>>16;
};
const site=p=>({objCellId:p.objCellId,x:p.x,y:p.y,z:p.z});
const fresh=(map,b)=>!!map?.words && !(map.words[b>>>5] & (1<<(b&31)));
const sum=()=>({ms:0,xp:0,paid:0,low:0,retreats:0,deaths:0});
const windowTotals=()=>({...sum(),newMs:0,visits:0});
const mean=(s,prior,weight)=>s?.ms>0 ? (s.xp*3600000+prior*weight)/(s.ms+weight) : prior;
const blend=(a,b,u)=>a+(b-a)*unit(u);
function confidenceOf(row,now) {
  const recent=row.last!=null && row.last<=now ? unit(1-(now-row.last)/horizon) : 0;
  return unit(row.paid/6)*unit(row.ms/MINUTE)*recent;
}

// Long searches can displace a whole hunting area in much less than
// the comparison horizon. At eviction only, retain a small sample of
// sustained paid ground and adverse outcomes. Compare evidence and
// age independently of the size of a payment. No clocks are renewed.
function forgetGround(entries,level,now) {
  const paid=[], losses=[];
  const recent=at=>Number.isSafeInteger(at) && at>=0 && at<=now && now-at<horizon;
  for (const key in entries) {
    const r=entries[key];
    if (!recent(r.at)) {
      delete entries[key];
      return;
    }
    if (!(level>0 && r.level===level)) continue;
    if (r.deaths>0 || r.retreats>0) {
      if (recent(r.lossAt) && r.lossAt<=r.at) losses.push([key,r.lossAt]);
    } else if (Number.isSafeInteger(r.paid) && r.paid>=2 && Number.isSafeInteger(r.ms) && r.ms>=MINUTE &&
        Number.isSafeInteger(r.xp) && r.xp>0 && recent(r.last) && r.last<=r.at &&
        outdoor(r.p)===Number(key) && r.p.x>=0 && r.p.x<192 && r.p.y>=0 && r.p.y<192)
      paid.push([key,confidenceOf(r,now)]);
  }
  const keep=new Set();
  for (const group of [paid,losses]) {
    group.sort((a,b)=>b[1]-a[1]);
    for (const [key] of group.slice(0,8)) keep.add(key);
  }
  let first;
  for (const key in entries) if (!keep.has(key) && (first==null || entries[key].at<entries[first].at)) first=key;
  delete entries[first];
}

// Once several complete choices of one kind have finished, shrink a
// new quote towards what that strategy actually delivered. The small
// weight preserves real differences among individual destinations.
// Older return records included everything earned after a proposal,
// even when another walk won the first decision. Keep them separate.
// Earlier local hunt totals included later earnings far from that site.
const sampleKey=mode=>mode==="return"?"walk":mode==="hunt"?"stay":mode;
function calibrated(db,mode,quote) {
  const s=db.plans?.[sampleKey(mode)];
  if (!(s?.n>=3 && s.ms>=2*REVIEW_MS)) return quote;
  return blend(quote,Math.min(2*quote,hourly(s.xp,s.ms)),.2*unit(s.n/8));
}

// Reduce the weight of a short burst, a dry revisit, a cost paid
// after the last win and any reward whose supporting observations
// have aged. Only the price of the next journey is still unpaid.
export function groundQuote(row,prior,now,approach=0) {
  if (!row || row.at>now || now-row.at>=horizon || !(row.ms>0 && approach>=0 && approach<REVIEW_MS)) return;
  const confidence=confidenceOf(row,now);
  const gross=mean(row,prior,2*MINUTE);
  const declining=unit((row.dry || 0)/3);
  const danger=unit(((row.retreats || 0)+3*(row.deaths || 0))/(1+row.paid));
  const estimate=blend(prior,gross,Math.max(confidence,unit(row.ms/(4*MINUTE))))*
    (1-.8*declining)*(1-approach/REVIEW_MS);
  const uncertainty=estimate/Math.sqrt(1+row.ms/MINUTE+row.paid);
  return {confidence,estimate,uncertainty,risk:estimate*danger,
    value:estimate*(1-danger),distanceCost:approach};
}

// Compute a directional preference from visited neighbours. No
// unoccupied block gets a predicted inhabitant, route or payout.
export function neighbourhood(db,block,now,reference,level) {
  if (!(reference>0) || !db?.blocks) return 0;
  let total=0,weight=0;
  let crossings=0, ms=0, weightedMs=0, xp=0, paid=0, earning=0, support=0, danger=false;
  const a=block>>>8, b=block&255;
  for (let i=Math.max(0,a-1);i<=Math.min(254,a+1);i++)
    for (let j=Math.max(0,b-1);j<=Math.min(254,b+1);j++) {
      const r=db.blocks[i*256+j];
      if (!r || !(now>=r.at && now-r.at<horizon)) continue;
      const w=unit(1-(now-r.at)/horizon)/(1+Math.abs(i-a)+Math.abs(j-b));
      if (r.ms<MINUTE && !r.retreats && !r.deaths) {
        // Short crossings are usually all the evidence available at a
        // frontier. Count each visited neighbour once. No single quick
        // pass or isolated payout can attract a new expedition.
        if (i===a && j===b || !(r.ms>=5000) || level && r.level!==level ||
            !Number.isSafeInteger(r.paid) || r.paid<0 || !Number.isSafeInteger(r.xp) ||
            r.xp<0 || (r.xp>0)!==(r.paid>0)) continue;
        crossings++;
        ms+=r.ms;
        weightedMs+=w*r.ms;
        xp+=w*r.xp;
        paid+=r.paid;
        if (r.paid) earning++;
        support+=w;
        continue;
      }
      const quote=groundQuote(r,reference,now);
      if (!quote) continue;
      const bad=r.deaths || r.retreats>r.paid;
      if (bad || r.retreats) danger=true;
      const tilt=bad ? -1 : r.paid>=3 ? 2*unit(quote.value/(2*reference))-1 :
        -unit(r.ms/(3*MINUTE))*(r.paid===0?1:.4);
      total+=tilt*w;
      weight+=w;
    }
  // Do not average away a known retreat or death. Fade both the
  // contribution and its confidence as the neighbourhood ages.
  if (!danger && crossings>=3 && ms>=MINUTE && weightedMs>0) {
    const ratio=hourly(xp,weightedMs)/reference;
    const tilt=ratio<1 ? ratio-1 : paid>=3 && earning>=2 ? unit(ratio-1)*unit(paid/6) : 0;
    if (tilt) {
      // Empty passages cannot make a poor direction look better.
      const prior=total/Math.max(.75,weight);
      const pooled=(total+tilt*support*unit(ms/(3*MINUTE)))/Math.max(.75,weight+support);
      return !paid ? Math.min(prior,pooled) : pooled;
    }
  }
  return total/Math.max(.75,weight);
}

// Two adjacent blocks can each be just short of enough evidence.
// Only confidence is shared. Keep the two locations, earnings, clocks,
// costs, injuries and future credit separate throughout the attempt.
function observedRun(m,block,r,now) {
  const p=r?.p;
  return p && outdoor(p)===block && p.x>=0 && p.x<192 && p.y>=0 && p.y<192 &&
    r.level===m.level && Number.isSafeInteger(r.paid) && r.paid>=3 &&
    Number.isSafeInteger(r.ms) && r.ms>=MINUTE && Number.isSafeInteger(r.xp) && r.xp>0 &&
    r.dry===0 && r.retreats===0 && r.deaths===0 && !(r.deferred>now) &&
    Number.isSafeInteger(r.last) && Number.isSafeInteger(r.at) && r.last>0 &&
    r.last<=r.at && r.at<=now && now-r.last<horizon/2 &&
    !(m.danger[tile(p)]>now);
}
function backedRun(m,db,block,r,prior,now,approach) {
  if (r.paid!==3 || !observedRun(m,block,r,now) || r.overAt>now-REVIEW_MS) return;
  const a=block>>>8,b=block&255;
  let support;
  for (const other of [block-256,block+256,block-1,block+1]) {
    if (Math.abs(a-(other>>>8))+Math.abs(b-(other&255))!==1) continue;
    const n=db.blocks[other];
    if (!observedRun(m,other,n,now) || Math.abs(n.last-r.last)>SPAN ||
        n.overAt>now-SPAN || n.overAt>=r.last || distance(r.p,n.p)>192*Math.SQRT2) continue;
    const both={paid:r.paid+n.paid,last:Math.min(r.last,n.last),ms:Math.min(r.ms,n.ms)};
    if (confidenceOf(both,now)<.5) continue;
    const q=groundQuote(n,prior,now,approach);
    if (q?.value>0 && (!support || q.value>support.value)) support={block:other,value:q.value};
  }
  return support;
}

export function opportunity(m,db,pose,walk,state,now) {
  const goal=ambition(m,m.economy), w=db.window;
  const typical=goal.rate || goal.benchmark;
  const freshPay=calibrated(db,"explore",mean(db.fresh.recent || db.fresh,typical,2*SPAN));
  const familiarPay=mean(db.familiar.recent || db.familiar,typical,2*SPAN);
  const here=outdoor(pose);
  const localRow=db.blocks[here], local=groundQuote(localRow,typical,now);
  const typicalSearch=Math.max(typical,(freshPay+familiarPay)/2);
  const familiar=1-w.newMs/Math.max(1,w.ms);
  const dry=Math.max(0,now-(m.economy.productive ?? m.metrics.lastXpMs ?? 0));
  const beta=curiosity(goal,{...state,dry,familiar,trivial:w.low/Math.max(w.paid,1),
    local:local?.confidence>=.5?local.value:0});
  const scale=Math.max(goal.benchmark,typicalSearch);
  const {se}=rateEstimate(db.fresh);
  const uncertainty=Math.max(.25*typicalSearch,Math.min(se ?? .5*scale,scale),
    scale/Math.sqrt(1+(db.fresh.n || 0)));
  const recent=unit((now-(db.lastPaid ?? 0))/SPAN);
  const bonus=beta*uncertainty;
  const cost=db.fresh.recent;
  const risk=cost?.ms>0 ? freshPay*unit((cost.retreats+3*cost.deaths)/(2+cost.paid)) : 0;
  const scout=freshPay+bonus-risk;
  const current=local && local.confidence>=.5 ? calibrated(db,"hunt",local.value)*(1-.8*recent) : 0;
  const out={mode:"explore",start:now,estimate:Math.round(freshPay),bonus:Math.round(bonus),
    risk:Math.round(risk),value:Math.round(scout),reference:Math.round(typicalSearch),beta:Math.round(100*beta),
    known:Math.round(familiarPay),local:Math.round(current)};
  if (state.health<.85 || state.vitae>=20 || state.stock<=0 && state.vitae>=10 ||
      m.lossAt!=null || m.recoveringSince!=null || state.threats>=3 ||
      m.recentDeaths?.some(t=>t<=now && now-t<120000)) {
    out.mode="recover";
    out.bonus=out.value=out.estimate=out.risk=0;
    return out;
  }
  if (current>scout && localRow.last!=null && now-localRow.last<120000 && !localRow.dry) {
    Object.assign(out,{mode:"hunt",estimate:Math.round(current+local.risk*(1-.8*recent)),
      bonus:0,risk:Math.round(local.risk*(1-.8*recent)),value:Math.round(current),block:here});
  }
  if (state.stock<6 || state.vitae>5 || state.health<.95 || state.stamina<.8 ||
      !(walk>0) || here==null || state.threats || m.recentDeaths?.some(t=>now-t<600000)) return out;
  for (const key in db.blocks) {
    const r=db.blocks[key], p=r.p;
    if (!p || outdoor(p)!==Number(key) || r.level!==m.level || r.paid<3 ||
        r.ms<MINUTE || r.dry>=2 || !(r.last<=now && now-r.last<horizon/2) ||
        r.deaths || r.retreats || r.deferred>now || m.danger[tile(p)]>now ||
        m.visits[tile(p)]>now-MINUTE) continue;
    const d=distance(pose,p), approach=d*walk;
    if (!(d>90 && approach<REVIEW_MS/2)) continue;
    const q=groundQuote(r,typical,now,approach);
    if (!q) continue;
    const needsSupport=r.paid<4 || q.confidence<.5;
    const pair=needsSupport && state.vitae===0 && m.vitae===0 &&
      backedRun(m,db,Number(key),r,typical,now,approach);
    if (needsSupport && !pair) continue;
    const more=pair ? 0 : Math.min(q.value*.1,beta*q.uncertainty*.2);
    const raw=pair ? Math.min(pair.value,q.value) : q.value;
    const rate=calibrated(db,"return",raw);
    const quoted=pair ? Math.min(raw,rate) : rate+more;
    const hurdle=Math.max(typicalSearch,scout,current)*1.15;
    if (!(quoted>hurdle)) continue;
    // The trip can take longer than the entire productive visit. When
    // every observed win was small and the average reward is modest,
    // price one repeat of what we saw. Do not assume that the same
    // density of opponents lasts until the next review.
    const short=approach>r.ms && state.vitae===0 && m.vitae===0 &&
      r.low===r.paid && modestPayment(m,now,r.xp/r.paid);
    const score=short ? Math.min(quoted,hourly(r.xp,r.ms+approach)) : quoted;
    if (score<=hurdle) out.shortVisits=(out.shortVisits || 0)+1;
    if (!(score>hurdle &&
        (out.mode!=="return" || score>out.value))) continue;
    delete out.neighbour;
    if (pair) out.neighbour=pair.block;
    const extra=score<quoted ? Math.max(0,score-rate) : more;
    Object.assign(out,{mode:"return",block:Number(key),estimate:Math.round(score-extra+q.risk),
      bonus:Math.round(extra),risk:Math.round(q.risk),value:Math.round(score),approach:Math.round(approach),
      search:{level:m.level,estimate:Math.round(freshPay),bonus:Math.round(bonus),risk:Math.round(risk)}});
  }
  return out;
}

// Independent blocks matter here. Walking past the same obstruction
// repeatedly cannot make one unsuccessful approach look regional.
function overmatchedGround(m,now) {
  const db=m.strategy;
  const last=Math.max(db?.lastPaid ?? 0,m.economy?.productive ?? 0);
  if (!(db?.lastPaid>0 && now-last>=SPAN)) return false;
  const death=m.recentDeaths?.at(-1);
  if (death!=null && now-death<10*MINUTE) return false;
  let blocks=0;
  for (const key in db.blocks) {
    const r=db.blocks[key];
    if (r.level===m.level && r.overAt>last && (death==null || r.overAt>death) &&
        r.overAt<=now && now-r.overAt<REVIEW_MS && ++blocks>=3) return true;
  }
  return false;
}

// A long, unpaid walk can add a second to the open shortfall every
// second. Charging the same empty walk again for a future loss can
// make the search its own permanent veto. Only for an outdoor trial
// after two dry intervals, reserve the larger observed return time,
// the larger extra cost up to the last payment and every replacement.
// Leave the full cost on the books and in all combat decisions.
function surveyLoss(m,now,e,f) {
  const full=e.projectedLossMs;
  if (full<REVIEW_MS/2 || !(m.vitae>5 && m.vitae<15 && e.paid===0 && e.linked===0 &&
      f.paid===0 && m.strategy.window.paid===0 && m.economy.window?.paid===0 &&
      m.lossAt==null && m.recoveringSince==null)) return full;
  const db=m.economy, book=db.losses, d=book?.open, last=db.productive;
  if (!(last>0 && m.strategy.lastPaid===last && now-last>=2*REVIEW_MS &&
      d?.at>=0 && d.at<d.first && d.first<=last && d.saw && d.prior>=0 && d.prior<m.vitae &&
      d.reduced>=2*REVIEW_MS && d.reduced<=now-d.first && d.earned>0 && d.reference>0 &&
      db.lossMs>0 && book.observed>=4 && book.observed>(book.censored ?? 0) &&
      book.last?.complete && book.lower===0 && book.extra>=0 && projectedLoss(m)>=full)) return full;
  const retained=Math.min(d.reduced,last-d.first);
  const replacement=Math.max(0,(d.inventory?.ms || 0)-(d.covered || 0));
  const reserve=Math.max(db.lossMs,d.first-d.at)+replacement+
    Math.max(book.extra,shortfall(retained,d.earned,d.reference));
  return Math.ceil(reserve);
}

// Searching a constrained field has a measured cost of its own.
// Allow one alternative only when a full loss and the approach fit
// inside the recent shortfall, reserving half an interval for recovery.
export function surveyBudget(m,now) {
  const e=m.economy?.last, f=m.strategy?.last, live=m.strategy?.window;
  if (!(e?.ms>=.75*REVIEW_MS && e.closed<=now && now-e.closed<REVIEW_MS && !e.skipped &&
      e.deaths===0 && e.rate>=0 && 2*e.rate<e.target && e.travel>=.75*e.ms &&
      f?.ms>=.75*e.ms && f.retreats===0 && f.deaths===0 && live?.retreats===0 && live.deaths===0 &&
      Number.isFinite(m.strategy.slot) && m.strategy.slot===m.economy.slot &&
      e.projectedLossMs>0 && Number.isFinite(e.projectedLossMs)) ||
      m.recentDeaths?.some(t=>now-t<REVIEW_MS) || !overmatchedGround(m,now)) return;
  const spare=Math.min(REVIEW_MS/2,e.travel*(1-e.rate/e.target))-surveyLoss(m,now,e,f);
  if (spare>=MINUTE) return Math.round(spare);
}

// The last completed review and the current dry spell must both
// support paying for more travel across familiar ground.
export function familiarBudget(m,now) {
  const db=m.strategy, last=db?.last, e=m.economy?.last;
  if (!(last && last.newMs>=0 && 4*last.newMs<last.ms &&
      now-Math.max(db.lastPaid,m.economy?.productive ?? 0)>=REVIEW_MS)) return;
  const spare=surveyBudget(m,now);
  if (!spare || last.paid===0) return spare;
  // A few small wins at the start of the prior review need not buy
  // another whole review of the same terrain. Reconcile the outdoor
  // receipts and price ALL earnings in time at the player's own goal.
  if (!(last.paid>0 && Number.isSafeInteger(last.paid) && last.paid===last.low &&
      last.paid===e.paid && last.xp>0 && last.xp===e.linked && e.xp>=last.xp &&
      Number.isFinite(e.target) && db.lastPaid>=e.closed-e.ms && db.lastPaid<=e.closed &&
      db.window.paid===0 && m.lossAt==null)) return;
  const earned=Math.ceil(3600000*e.xp/e.target);
  if (earned<e.projectedLossMs && spare-earned>=MINUTE) return spare-earned;
}

// Sample whole visits and split long stays at one minute. All the
// recovery, loot and fruitless searching on that ground remain in
// elapsed time. Never count missed ticks or borrow another login's
// position, payout, stock or bearing.
export function strategy(c) {
  const m=c.memory;
  const db=m.strategy ??= {blocks:{},fresh:{},familiar:{},window:windowTotals(),plans:{}};
  let at=c.now, current, segment, payment, target, tactical, walking, staying, clear;
  function touch(block) {
    const entries=db.blocks;
    if (!entries[block] && Object.keys(entries).length>=cap) forgetGround(entries,m.level,c.now);
    const old=entries[block];
    if (old && (old.at>c.now || c.now-old.at>=horizon || old.level && old.level!==m.level))
      delete entries[block];
    const row=entries[block] ??= {...sum(),dry:0,level:m.level};
    row.at=c.now;
    return row;
  }
  function close(leave=false) {
    if (segment?.ms>0) {
      const {xp,ms,unseen,block}=segment;
      const profile=unseen ? db.fresh : db.familiar;
      measureRate(profile,xp,ms);
      const recent=profile.recent ??= sum();
      const fade=Math.exp(-ms/(3*REVIEW_MS));
      for (const k of ["xp","ms","retreats","deaths","paid"]) recent[k]=recent[k]*fade+segment[k];
      const r=db.blocks[block];
      if (r && !xp && ms>=30000) r.dry=Math.min(6,r.dry+1);
    }
    segment=undefined;
    if (leave) current=undefined;
  }
  // A proposal is not an attempt. Start timing only after the first
  // selected step. A restart can close a sample, never resume credit.
  function selected(g) {
    if (target && !db.trial && g?.kind==="scout" && g.frontier?.fieldReturn===true)
      walking=db.trial={block:target.block,ms:0,xp:0};
  }
  function cancel(reason) {
    if (reason!=="nearby" || walking?.block!==current?.block) walking=undefined;
    if (!target) return;
    const row=db.blocks[target.block];
    const attempted=db.trial?.block===target.block;
    if (row && (attempted || reason!=="entrance" && reason!=="supplies"))
      row.deferred=c.now+(reason==="nearby"?SPAN:REVIEW_MS);
    c.emit("field-return-end",{reason,attempted,ms:c.now-target.start});
    target=undefined;
    if (db.plan?.mode==="return") {
      db.plan.ended=true;
      if (!["entrance","supplies","stalled"].includes(reason)) delete db.plan.search;
      tactical=undefined;
    }
  }
  function transfer() {
    cancel("transfer");
    clear=staying=undefined;
    close(true);
    payment=undefined;
    tactical=undefined;
    at=c.now;
  }
  function loss(dead=false) {
    clear=undefined;
    if (current) {
      const field=dead?"deaths":"retreats";
      const row=touch(current.block);
      row[field]++;
      row.lossAt=c.now;
      db.window[field]++;
      if (segment) segment[field]++;
    }
    cancel(dead?"death":"danger");
    if (dead) transfer();
    tactical=undefined;
  }
  function paid(e,level) {
    const b=outdoor(e.pose);
    if (b==null || !e.wcid || !(Number.isSafeInteger(e.gain) && e.gain>0)) return;
    payment={block:b,gain:e.gain,p:site(e.pose),low:!!(level>0 && level<.7*m.level)};
  }
  // One actual stop of a free walk, charged to the ground beneath
  // the character. Do not mark an obstructing creature's block visited.
  function obstruct(pose,p) {
    if (!current || outdoor(pose)!==current.block || outdoor(p)==null ||
        p.kind!=="creature" || !p.guid || !p.wcid || !(m.level>0)) return;
    const prior=m.types?.[p.wcid];
    const level=p.level ?? (!prior?.variable && prior?.level===p.estimate ? p.estimate : undefined);
    const reason=Number.isSafeInteger(level) && level>1.2*m.level ? "higher" :
      p.avoid || p.costly ? "risk" : level>0 ? "recovery" : "unknown";
    const stops=db.window.obstacles ??= {};
    stops[reason]=(stops[reason] || 0)+1;
    if (reason==="higher") touch(current.block).overAt=c.now;
  }
  function overmatched(state) {
    return state.vitae>=0 && state.vitae<15 && state.vitae===(m.vitae ?? 0) &&
      state.health>=.95 && state.stamina>=.8 && state.stock>=6 && overmatchedGround(m,c.now);
  }
  function sample(pose,continuous,newBlock) {
    const ms=c.now-at, b=outdoor(pose);
    at=c.now;
    const receipt=payment;
    payment=undefined;
    if (!continuous || ms<0 || ms>2500 || b==null) {
      clear=staying=walking=undefined;
      if (b==null) cancel("interior");
      close(true);
      return;
    }
    const w=db.window;
    // Only the uninterrupted stay can teach the local hunting price.
    // A later return still pays the normal block and interval ledgers.
    if (staying && staying.home!==b) staying=undefined;
    if (b!==current?.block) {
      close(true);
      current={block:b,unseen:!!newBlock || fresh(m.discovery?.blocks,b)};
      w.visits++;
    }
    if (!(ms>0)) return;
    const row=touch(b);
    segment ??= {...current,...sum()};
    row.ms+=ms; segment.ms+=ms; w.ms+=ms;
    if (current.unseen) w.newMs+=ms;
    // Count the approach even on failure. Once nearby, leaving the
    // observed block ends the link. All other payments keep their own
    // ground and ledger credit without changing the return estimate.
    if (walking && !target && b!==walking.block) walking=undefined;
    const trial=db.plan?.mode==="return"?walking:db.plan?.mode==="hunt"?staying:db.trial;
    if (trial) trial.ms+=ms;
    if (receipt?.block===b) {
      for (const r of [row,w]) {
        r.xp+=receipt.gain;
        r.paid++;
        if (receipt.low) r.low++;
      }
      row.level=m.level;
      row.p=receipt.p;
      row.last=db.lastPaid=c.now;
      row.dry=0;
      segment.xp+=receipt.gain;
      segment.paid++;
      if (trial && (!walking || walking.block===b)) trial.xp+=receipt.gain;
    }
    if (segment.ms>=MINUTE) close();
  }
  function recovered(state) {
    return state.health>=.95 && state.stamina>=.8 && state.stock>=6 &&
      state.vitae>=0 && state.vitae<=5 && state.vitae===m.vitae &&
      m.lossAt==null && m.recoveringSince==null &&
      !m.recentDeaths?.some(t=>c.now-t<120000);
  }
  // Recovery at the boundary can end well before the next review.
  // Wait for a fresh stretch of clear ground. A zero walking budget
  // makes this a comparison of free choices only, never a new trip.
  function reconsider(state) {
    if (!clear || clear.at!==c.now || clear.plan!==db.plan || c.now-clear.since<15000 ||
        db.window.ms<MINUTE || !recovered(state) || target || walking) return;
    if (!clear.price || c.now-clear.price.start>=15000 || clear.block!==current.block) {
      clear.price=opportunity(m,db,clear.pose,0,{...state,threats:0},c.now);
      clear.block=current.block;
    }
    const q=clear.price;
    if (q.mode==="explore" && q.reference>0 && q.value>0) return q;
  }
  function tick(pose,continuous,track,state) {
    sample(pose,continuous,state.newBlock);
    const prior=db.plan;
    if (current && (prior?.mode==="recover" || prior?.mode==="hunt" && prior.block!==current.block) &&
        state.unopposed && state.threats===0 && m.level>0 && recovered(state)) {
      if (!clear || clear.plan!==prior || clear.level!==m.level)
        clear={plan:prior,level:m.level,since:c.now};
      clear.at=c.now;
      clear.pose=pose;
    } else clear=undefined;
    const slot=m.economy.slot;
    if (slot==null) return;
    db.slot ??= slot;
    const boundary=slot>db.slot;
    if (target) {
      const r=db.blocks[target.block];
      const other=target.neighbour;
      if (!r?.p || !current || state.health<.9 || state.stamina<.65 ||
          other!=null && (state.vitae!==0 || m.vitae!==0 || state.health<.95 || state.stamina<.8 ||
            !observedRun(m,target.block,r,c.now) || !observedRun(m,other,db.blocks[other],c.now) ||
            r.overAt>c.now-REVIEW_MS || db.blocks[other].overAt>c.now-SPAN) ||
          state.vitae>5 || state.stock<6 || r.deaths || r.retreats || m.danger[tile(r.p)]>c.now)
        cancel("unavailable");
      else {
        const d=distance(pose,r.p);
        if (d<target.best-12) {target.at=c.now;target.best=d;}
        if (d<=54) cancel("nearby");
        else if (c.now-target.at>=90000 || c.now-target.start>=target.budget) cancel("stalled");
      }
    }
    const w=db.window;
    // Start once after observing enough outdoor time if this character
    // lacks a plan. Subsequent reviews share the economy's clock.
    const due=boundary || (!db.plan && current && w.ms>=SPAN);
    if (due) {
      close();
      const walked=prior?.mode==="return" && Number.isInteger(db.trial?.block) && db.trial.block===prior.block;
      const stayed=prior?.mode==="hunt" && Number.isInteger(db.trial?.home) && db.trial.home===prior.block;
      if (prior && db.trial?.ms>0 && (prior.mode==="return"?walked:prior.mode!=="hunt" || stayed))
        measureRate(db.plans[sampleKey(prior.mode)] ??= {},db.trial.xp,db.trial.ms);
      clear=staying=walking=undefined;
      if (boundary && w.ms>0) {
        const {ms,xp,paid,low,newMs,visits,retreats,deaths}=w;
        db.last={ms,xp,paid,low,newMs,visits,retreats,deaths,rate:Math.round(hourly(xp,ms)),
          ...(w.obstacles && {obstacles:w.obstacles}),
          ...(walked && {returnMs:db.trial.ms,returnXp:db.trial.xp}),
          ...(stayed && {stayMs:db.trial.ms,stayXp:db.trial.xp}),
          ...(prior && {mode:prior.mode,expected:prior.value})};
        c.emit("strategy-review",db.last);
      }
      if (boundary) db.slot=slot;
      const msPerMetre=walkingCost(track,c.now);
      const plan=current && w.ms>=MINUTE && opportunity(m,db,pose,msPerMetre,state,c.now);
      if (target) cancel("review");
      if (plan) {
        db.plan=plan;
        if (plan.mode==="return") {
          const d=distance(pose,db.blocks[plan.block].p);
          target={block:plan.block,neighbour:plan.neighbour,start:c.now,best:d,at:c.now,
            budget:Math.min(REVIEW_MS,Math.ceil(1.5*plan.approach)+MINUTE)};
        }
        c.emit("field-plan",plan);
      } else delete db.plan;
      db.trial=plan && plan.mode!=="return"?{ms:0,xp:0}:undefined;
      if (plan?.mode==="hunt") {
        db.trial.home=plan.block;
        staying=db.trial;
      }
      if (boundary) db.window=windowTotals();
    }
    if (due || tactical && c.now-tactical.at>=15000) tactical=undefined;
  }
  function direction(pose) {
    if (!target) return;
    const row=db.blocks[target.block], p=row?.p;
    if (!p || m.danger[tile(p)]>c.now || !current || outdoor(pose)==null) return;
    const d=distance(pose,p);
    if (d<=54) return;
    const [x,y]=worldXY(p.objCellId,p.x,p.y);
    return {x,y,d,fieldReturn:true,...(walking && walking===db.trial && walking.block===target.block &&
      walking.ms>0 && target.start<=c.now && c.now-target.start<target.budget &&
      row.level===m.level && !row.retreats && !row.deaths && {committed:true})};
  }
  function intent(state) {
    let p=db.plan;
    if (!p || !current || p.start>c.now || c.now-p.start>=REVIEW_MS ||
        state.vitae>=20 || state.health<.9 || state.vitae>=10 && state.stock===0 ||
        state.stamina<.65 || m.lossAt!=null || m.recentDeaths?.some(t=>c.now-t<120000)) return;
    // A diverted return keeps its own ledger. Its original alternative
    // can still rank ordinary free choices until the same review ends.
    // Never reissue a destination or give it the fallback's receipts.
    const s=p.search;
    const diverted=!!(p.mode==="return" && p.ended===true && !target && !walking &&
      s?.level===m.level && m.level>0 && [s.estimate,s.bonus,s.risk].every(n=>Number.isSafeInteger(n) && n>=0) &&
      Number.isSafeInteger(p.reference) && p.reference>0 && state.vitae===0 && m.vitae===0 &&
      state.health>=.95 && state.stamina>=.8 && state.stock>=6 && m.recoveringSince==null &&
      !m.recentDeaths?.some(t=>c.now-t<600000));
    const renewed=reconsider(state);
    const fallback=diverted || !!renewed;
    if (diverted) p={...s,mode:"explore",reference:p.reference};
    else if (renewed) p=renewed;
    const shift=p.mode==="explore" && !target && overmatched(state);
    // A full dry spell on mostly familiar ground can justify a
    // wider search despite a few earlier small wins. Use the same poor
    // returns, repeated level stops and reserve as a survey, even if
    // there is no portal in sight. Only free, well supplied steps bid.
    const wide=p.mode==="explore" && !target && !(m.cooldown?.fieldSurvey>c.now) &&
      state.health>=.95 && state.stamina>=.8 &&
      state.stock>=6 && state.vitae>=0 && state.vitae===(m.vitae ?? 0) ?
      familiarBudget(m,c.now) : undefined;
    if (tactical && tactical.block===current.block && tactical.returning===!!target &&
        !!tactical.fallback===fallback &&
        !!tactical.overmatched===shift && tactical.widenMs===wide) return tactical;
    const row=db.blocks[current.block];
    const local=groundQuote(row,p.reference,c.now);
    const score=local?.confidence>=.5 ? local.value : 0;
    const focused=p.mode==="hunt" && p.block===current.block;
    const harvest=!target && score>(focused?1:1.5)*p.reference &&
      c.now-row.last<120000 && !row.dry && !row.retreats && !row.deaths;
    const explore=p.mode==="explore" && !harvest && p.reference>0;
    const expansion=explore ? unit(p.bonus/p.reference) : 0;
    tactical={at:c.now,block:current.block,reference:p.reference,mode:harvest?"hunt":explore?"explore":"free",
      ...(fallback && {fallback:true}),
      ...(explore && shift && {overmatched:true}),
      ...(explore && wide && {widenMs:wide}),
      local:score,expansion,search:Math.max(0,p.estimate-p.risk),returning:!!target};
    return tactical;
  }
  return {tick,paid,loss,transfer,direction,intent,cancel,obstruct,selected};
}
