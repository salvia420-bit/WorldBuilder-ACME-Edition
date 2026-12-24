import { tile, distance } from "./planner.js";
import { isEnvCellId, worldXY } from "../nav_frame.js";
import { isOutdoorCell } from "../../scene3d/target_cycle.js";
import { ambition, walkingCost, REVIEW_MS } from "./player_economy.js";
import { needSupply } from "./player_policy.js";
import { validTreatment } from "./player_treatment.js";

const outdoor=p=>p?.objCellId && !isEnvCellId(p.objCellId) && [p.x,p.y,p.z].every(Number.isFinite);
export const freshMarket=(row,now)=>row?.at>=0 && now>=row.at && now-row.at<21600000;
const blocked=(m,key,now)=>m.cooldown[key]>now || m.danger[key]>now;

// One observation of *availability* per market session. Zero replies
// leave stock unknown. Only matched appraisal and purchase receipts
// can establish a supply. Persist no object handles or merchant names.
export function marketStudy(v,stats,now,ordinary=false) {
  if (!v || !stats?.stock) return;
  v.checked={at:now,items:stats.singles,asked:stats.requests,
    measured:stats.appraised,offers:stats.supplies};
  if (ordinary && Number.isSafeInteger(stats.components) && stats.components>0 &&
      stats.components<=stats.singles) v.checked.components=stats.components;
  if (stats.appraised>0 && !stats.supplies) v.offers=[];
  v.at=now;
}

// A seller seen from the street can be checked on a later walk.
// Remember where the player stood. Only an opened window can show
// which of the missing ingredients were actually on the shelves.
const validSeller=p=>Number.isSafeInteger(p?.wcid) && p.wcid>0 && p.wcid<=0xffffffff &&
  Number.isSafeInteger(p.objCellId) && p.objCellId>0 && p.objCellId<=0xffffffff &&
  (isOutdoorCell(p.objCellId) || isEnvCellId(p.objCellId)) && [p.x,p.y,p.z].every(Number.isFinite);

export function materialStock(v,need,now) {
  const stock=v?.materials;
  if (!need?.parts?.size || !freshMarket(stock,now) || !Array.isArray(stock.parts) ||
      stock.parts.length>32 || v.deferred>now) return 0;
  const parts=new Set(stock.parts.filter(id=>Number.isSafeInteger(id) && id>0 && need.parts.has(id)));
  const focus=Array.isArray(stock.schools) && stock.schools.length<=4 &&
    stock.schools.some(id=>Number.isSafeInteger(id) && id>0 && need.schools?.has(id));
  return parts.size+(focus?1:0);
}

// An actual shelf can be useful when a new spell changes the list.
// It never counts as a match, a quote or a reason to repeat the same
// unsuccessful comparison.
export function componentShelf(v,need,now) {
  const q=v?.checked, stock=v?.materials;
  if (!need?.parts?.size || !freshMarket(q,now) || v.deferred>now ||
      !Number.isSafeInteger(q.components) || !(q.components>0 && q.components<=q.items)) return false;
  if (!stock) return true;
  if (!freshMarket(stock,now) || stock.at>q.at || !Array.isArray(stock.parts) || stock.parts.length>32 ||
      stock.checked && (!Array.isArray(stock.checked) || stock.checked.length>32)) return false;
  const known=new Set([...stock.parts,...(stock.checked || [])]);
  if (!known.size || known.size>=32) return false;
  for (const id of need.parts)
    if (Number.isSafeInteger(id) && id>0 && !known.has(id)) return true;
  return false;
}

export function merchantSearch(c) {
  const m=c.memory;
  let target,next=0;
  function sight(pose,p) {
    if (!(p?.kind==="shop" && Number.isSafeInteger(p.guid) && p.guid>0 &&
        validSeller(p) && outdoor(pose) && isOutdoorCell(pose.objCellId) &&
        pose.cellResolved!==false && p.cellResolved!==false && distance(pose,p)<=60)) return;
    const sellers=m.discovery.sellers ??= {}, key="shop:"+p.wcid+":"+tile(p);
    const old=sellers[key];
    if (old && c.now>=old.at && c.now-old.at<30000 && distance(pose,p)+6>=old.distance) return;
    const {objCellId,x,y,z}=pose;
    if (!old) {
      const keys=Object.keys(sellers);
      if (keys.length>=32) delete sellers[keys.reduce((a,b)=>sellers[a].at<=sellers[b].at?a:b)];
    }
    sellers[key]={objCellId:p.objCellId,wcid:p.wcid,x:p.x,y:p.y,z:p.z,at:c.now,
      view:{objCellId,x,y,z},distance:Math.ceil(distance(pose,p))};
  }
  function cancel(reason) {
    if (target) c.emit("material-search-end",{reason,ms:c.now-target.start});
    target=undefined;
  }
  function fit(key,q,need,shared=false) {
    const v=m.vendors[key], hits=materialStock(v,need,c.now);
    const shelf=!hits && componentShelf(v,need,c.now);
    if (!validSeller(q) || !freshMarket(q,c.now) || key!=="shop:"+q.wcid+":"+tile(q) ||
        !outdoor(q.view) || !isOutdoorCell(q.view.objCellId) || distance(q,q.view)>60 ||
        blocked(m,key,c.now) || blocked(m,tile(q),c.now) || blocked(m,tile(q.view),c.now) ||
        v && (!hits && !shelf || !(distance(v,q)<2) || v.objCellId!==q.objCellId) ||
        !v && (!shared && c.now-q.at>3600000 || m.places?.[key]?.streak)) return;
    return {hits,shelf};
  }
  // A single old sighting says little. After repeated refusals, a
  // short walk to one observed view of several untested sellers can
  // still be worth trying. No stock or access is inferred from it.
  function sharedView(key,q,need,started) {
    if (!need.refused || !need.repeated) return;
    const untested=(k,p)=>validSeller(p) && !m.vendors[k] && !m.places?.[k] && p.surveyed===started &&
      c.now-p.at>3600000 && fit(k,p,need,true);
    if (!untested(key,q)) return;
    const group=[q], types=new Set([q.wcid]);
    for (const [k,p] of Object.entries(m.discovery.sellers)) {
      if (!untested(k,p) || types.has(p.wcid) || Math.abs(q.at-p.at)>30000 ||
          distance(q.view,p.view)>24 || distance(q.view,p)>60) continue;
      group.push(p);
      types.add(p.wcid);
    }
    if (group.length>=3 && group.some(p=>tile(p)!==tile(q))) return group;
  }
  function validTime() {
    return !!target && c.now>=target.at && c.now-target.at<60000 &&
      c.now>=target.start && c.now-target.start<target.budget &&
      m.cooldown.materialWalk===target.start+REVIEW_MS;
  }
  function matches(need) {
    const q=m.discovery.sellers?.[target.key];
    const shared=target.choices && q && c.now-q.at>3600000 &&
      sharedView(target.key,q,need,target.start);
    const row=fit(target.key,q,need,!!shared);
    return row && (!target.hits || row.hits) && (!target.shelf || row.hits || row.shelf);
  }
  // A short interruption after making progress need not erase the errand.
  // Keep no live object. A paused search cannot affect a decision.
  // Price the entire interruption against the original time limit.
  function observe(pose,pressure,danger,ready,demand,clearPass=false) {
    if (!target) return;
    if (danger || !outdoor(pose) || !isOutdoorCell(pose.objCellId) || pose.cellResolved===false)
      return cancel("pressure");
    const extra=target.resumeGap!=null;
    if (!validTime() || target.pause!=null && (c.now<target.pause ||
        c.now-target.pause>=(target.starting?12000:extra?20000:45000)))
      return cancel("stalled");
    if (target.pause!=null && (extra || target.starting) && !clearPass) return cancel("pressure");
    if (target.starting && c.goal && !c.goal.frontier?.materials) return cancel("diverted");
    const g=c.goal;
    if (target.huntAt!=null && g && g.kind!=="scout" &&
        !(g.kind==="hunt" && g.start===target.huntAt)) return cancel("diverted");
    if (!pressure && ready && !extra && target.pause==null && g?.frontier?.materials &&
        distance(pose,target.view)<=target.initial-54) target.walkAt=c.now;
    if (pressure) {
      if (target.pause!=null) return;
      const d=distance(pose,target.view);
      // A passerby can appear before the first stride finishes. Only
      // retain the intention while that ordinary walk earns progress.
      const starting=!extra && ready && clearPass && target.best===target.initial &&
        c.now-target.start<8000 && d<=target.initial && d>target.initial-12;
      // Once past halfway, two more clear scout lengths can earn one
      // brief wait for a passerby. An ordinary interruption still ends
      // the search. Neither clock nor the best distance is reset here.
      // A nearby target can win the next choice just as a supplier
      // step ends. Preserve only a recent, measured advance. The
      // hunt must finish on its own before the errand can compete.
      const hunt=!extra && ready && g?.kind==="hunt" && !g.objective && !g.forSupplies && !g.enter &&
        !g.challenge && g.level>0 && g.level<=m.level && g.start>=target.walkAt &&
        g.start<=c.now && c.now-target.walkAt<=4000 && d<=target.initial-54;
      if (target.second || !(g?.frontier?.materials || hunt) || !starting && !(d<=target.initial-12 && d<=target.best+12) ||
          extra && !(clearPass && ready && d<=target.initial/2 && d<=target.resumeGap-108))
        return cancel("pressure");
      target.pause=c.now;
      if (hunt) target.huntAt=g.start;
      if (starting) target.starting=true;
      if (extra) target.second=true;
      c.emit("material-search-pause",{distance:Math.round(d),ms:c.now-target.start,
        ...(starting && {starting:true}),...(extra && {passing:true}),...(hunt && {hunt:true})});
      return;
    }
    if (target.pause==null || !ready || target.huntAt!=null && g?.kind==="hunt") return;
    if (target.starting && c.goal?.frontier?.materials) {
      const d=distance(pose,target.view);
      if (d>target.initial) return cancel("cost");
      if (d>target.initial-12) return;
    }
    const need=demand();
    if (!need?.parts?.size) return cancel("resolved");
    if (!matches(need)) return cancel("unavailable");
    const d=distance(pose,target.view), left=target.budget-(c.now-target.start);
    const limit=extra?Math.min(target.best+54,target.resumeGap-54):target.best+12;
    if (!(d<=target.initial-12 && d<=limit && d*target.walk+12000<=left))
      return cancel("cost");
    c.emit("material-search-resume",{distance:Math.round(d),ms:c.now-target.pause,left});
    delete target.pause;
    delete target.starting;
    delete target.huntAt;
    target.resumeGap=d;
  }
  function direction(pose,track,demand) {
    const now=c.now, sellers=m.discovery.sellers;
    if (target?.pause!=null) return;
    if (!sellers || !outdoor(pose) || !isOutdoorCell(pose.objCellId) || pose.cellResolved===false) return;
    if (!target && (now<next || m.cooldown.materialWalk>now)) return;
    next=now+15000;
    const need=demand();
    if (!need?.parts?.size) return cancel("resolved");
    if (!target) {
      const walk=walkingCost(track,now), gap=now-(m.economy?.productive ?? m.metrics.lastXpMs ?? now);
      if (!(walk>0 && gap>=90000)) return;
      let high=0,selected;
      const ask=(key,q,row,group)=>{
        if (!row || !row.hits && !row.shelf && !need.refused && gap<180000) return;
        const d=distance(pose,q.view), cost=d*walk+12000;
        const budget=REVIEW_MS/(row.hits?4:row.shelf?6:need.refused?8:12);
        const score=(row.shelf?1.5:1+Math.min(3,row.hits))*(1-cost/budget);
        if (!(d>60 && cost>0 && score>high)) return;
        high=score;
        target={key,start:now,at:now,best:d,initial:d,walk,view:q.view,hits:row.hits,shelf:row.shelf,
          ...(group && {choices:group.length}),
          budget:Math.min(budget,Math.ceil(1.5*cost)+30000)};
        selected=group;
      };
      const entries=Object.entries(sellers);
      for (const [key,q] of entries) ask(key,q,fit(key,q,need));
      if (!target && need.repeated && need.refused) for (const [key,q] of entries) {
        if (!validSeller(q) || !outdoor(q.view) || distance(pose,q.view)*walk+12000>=REVIEW_MS/8) continue;
        const group=sharedView(key,q,need);
        if (group) ask(key,q,{hits:0},group);
      }
      if (!target) return;
      if (selected) for (const q of selected) q.surveyed=now;
      m.cooldown.materialWalk=now+REVIEW_MS;
      c.emit("material-search",{distance:Math.round(target.best),matches:target.hits,budget:target.budget,
        ...(target.shelf && {shelf:true}),...(target.choices && {choices:target.choices})});
    }
    if (!matches(need)) return cancel("unavailable");
    const d=distance(pose,target.view);
    if (d<=18) return cancel("viewpoint");
    if (!validTime()) return cancel("stalled");
    if (d<=target.best-12) {target.at=now;target.best=d;}
    const p=target.view,[x,y]=worldXY(p.objCellId,p.x,p.y);
    return {x,y,d,supplier:true,materials:true};
  }
  // For an unpriced search only, compare the observed walk per untried
  // counter. Two different live sellers have to justify stopping short.
  // Grant one inspection on the original clock, with no stock credit.
  function nearer(pose,live,demand,eligible) {
    if (!validTime() || target.pause!=null || target.hits || target.shelf ||
        !isOutdoorCell(pose.objCellId) || pose.cellResolved!==true ||
        live.some(p=>p.kind==="attune" || p.kind==="portal" && p.distance<60)) return;
    const remaining=Math.min(target.best,distance(pose,target.view));
    if (!(remaining>60 && remaining<=target.initial-12)) return;
    let first,distinct=false;
    const price=d=>d*target.walk+12000;
    const until=target.start+target.budget;
    for (const p of live) {
      if (p.kind!=="shop" || p.at!==c.now || !p.guid || !validSeller(p) ||
          p.cellResolved===false || p.uncertainPosition || !isOutdoorCell(p.objCellId)) continue;
      const k="shop:"+p.wcid+":"+tile(p), d=distance(pose,p);
      if (k===target.key) return;
      if (m.vendors[k] || m.places?.[k] || blocked(m,tile(p),c.now) || blocked(m,k,c.now) ||
          !(d<=60 && d<=remaining-54 && c.now+price(d)<=until &&
            price(d)*(target.choices || 1)<2*price(remaining)) || !eligible(p,k)) continue;
      if (first && first.wcid!==p.wcid) distinct=true;
      if (!first || d<first.d) first={wcid:p.wcid,d,guid:p.guid};
    }
    if (!distinct) return;
    const need=demand();
    if (need?.repeated && need.refused && need.parts?.size && matches(need))
      return {guid:first.guid,until,clock:m.cooldown.materialWalk,
        saved:(price(remaining)/(target.choices || 1)-price(first.d)/2)/target.walk};
  }

  return {sight,direction,cancel,observe,nearer,searching:()=>!!target,
    active:key=>validTime() && target.pause==null && key===target.key};
}

// Expected time saved over the next review interval, priced at the
// character's measured earning rate. A small uncertainty budget covers
// inspecting an unresolved listing when there is no health treatment.
// The budget never authorizes a purchase or predicts any particular stock.
export function supplierQuote(m,v,key,pose,state) {
  const {now,stock,money,empty,walk,pace,delay=0,canRecall}=state;
  if (!outdoor(v) || !outdoor(pose) || !(walk>0) || !(money>0) ||
      !freshMarket(v,now) || !/^shop:[1-9][0-9]*:/.test(key) ||
      key.split(":").slice(2).join(":")!==tile(v) ||
      blocked(m,key,now) || blocked(m,tile(v),now) || v.deferred>now) return;
  const attempt=m.places[key];
  if (!attempt?.success || attempt.streak || attempt.outcome!=="success") return;
  const offers=v.offers || [];
  const unknown=!offers.length && empty && !v.probed && (!v.checked || v.checked.asked>0 && !v.checked.measured && now-v.checked.at>=REVIEW_MS);
  let best=0;
  for (const q of offers) {
    if (!validTreatment(q) || !freshMarket(q,now) || !needSupply(stock,q) || q.currency!==0 ||
        !Number.isSafeInteger(q.cost) || !(q.cost>0 && q.cost<money) ||
        q.cost>money/5 && !(empty && q.role==="kit" && q.charges>=6) ||
        empty && q.role!=="kit" && q.role!=="health" || !(q.quality>0 && q.quality<=100)) continue;
    const useful=Math.min(1,q.quality/100)*(q.high?1.15:1);
    best=Math.max(best,useful);
  }
  if (!best && !unknown) return;
  const d=distance(pose,v);
  if (!(d>60)) return;
  // Compare the observed walk with a confirmed binding and a second
  // walk. Reserve the full local recall timeout. Never infer a landing
  // from a sighting alone.
  const home=m.sanctuary, direct=d*walk;
  const safeHome=canRecall && home?.wcid>0 && outdoor(home) && home.at>=0 && home.at<=now &&
    !blocked(m,tile(home),now) && !blocked(m,"recall",now);
  const via=safeHome ? 30000+distance(home,v)*walk : Infinity;
  const recall=via+30000<direct;
  const travel=Math.round(recall?via:direct);
  const cost=travel+12000;
  const idle=Math.min(REVIEW_MS*.75,Math.max(0,delay));
  const benefit=unknown ? Math.min(REVIEW_MS/6,idle*.2+REVIEW_MS/16) :
    (idle+REVIEW_MS/12)*Math.min(1.5,.5+best);
  const net=benefit-cost;
  if (!(net>0 && cost<REVIEW_MS/2)) return;
  return {key,recall,travel,unknown,benefit:Math.round(benefit),cost,
    value:Math.round(net*pace/REVIEW_MS),net:Math.round(net)};
}

export function resupplyPlan(c) {
  const m=c.memory;
  let next=0, target, queued;
  function finish(reason) {
    if (!target) return;
    const v=m.vendors[target.key];
    if (v) v.deferred=c.now+REVIEW_MS;
    c.emit("supply-end",{reason,ms:c.now-target.start,unknown:target.unknown});
    target=undefined;
  }
  function landed(p,ok) {
    if (!p.provision) return;
    if (ok && !p.interrupted && !p.refused && queued?.key===p.provision &&
        m.sanctuary?.at===p.bound) {
      target={...queued,start:p.sent,at:c.now,best:Infinity};
    } else c.emit("supply-end",{reason:"unconfirmed",ms:Math.max(0,c.now-p.sent)});
    queued=undefined;
  }
  function examine(pose,track,{stock,empty,money,canRecall}) {
    const now=c.now;
    if (now<next || target || queued || m.cooldown.provision>now || m.cooldown.market>now ||
        !outdoor(pose) || !m.economy?.ledger || !Number.isSafeInteger(money) || money<=0) return;
    next=now+15000;
    const walk=walkingCost(track,now);
    if (!(walk>0)) return;
    const {rate,benchmark}=ambition(m,m.economy);
    const p=m.economy.last || m.economy.ledger;
    const delay=p.recovery*REVIEW_MS/Math.max(REVIEW_MS,p.ms);
    // Protect a productive run from speculative errands.
    if (rate>=benchmark && m.economy.recent?.time>=120000 && delay<30000 &&
        m.metrics.lastXpMs>=now-90000) return;
    let best;
    const state={now,stock,empty,money,walk,pace:rate || benchmark,delay,canRecall};
    for (const key in m.vendors) {
      const candidate=supplierQuote(m,m.vendors[key],key,pose,state);
      if (candidate && (!best || candidate.net>best.net)) best=candidate;
    }
    if (!best) return;
    const v=m.vendors[best.key];
    if (best.unknown) v.probed=true;
    m.cooldown.provision=now+REVIEW_MS;
    const {recall,unknown,travel,benefit,value}=best;
    c.emit("supply-trip",{recall,unknown,travel,benefit,value});
    if (recall) {
      queued=best;
      return {kind:"recall",key:"recall",reason:"resupply",bound:m.sanctuary.at,provision:best.key};
    }
    target={...best,start:now,at:now,best:distance(pose,v)};
  }
  function direction(pose) {
    if (!target) return;
    const v=m.vendors[target.key];
    if (!outdoor(pose) || !outdoor(v) || blocked(m,tile(v),c.now) || blocked(m,target.key,c.now))
      return finish("unavailable");
    const d=distance(pose,v);
    if (d<target.best-12) {target.at=c.now;target.best=d;}
    if (d<=30) return finish("nearby");
    if (c.now-target.at>=90000 || c.now-target.start>=Math.min(REVIEW_MS,2*target.travel+60000))
      return finish("stalled");
    const [x,y]=worldXY(v.objCellId,v.x,v.y);
    return {x,y,d,supplier:true};
  }
  return {examine,landed,direction,finish,seeking:()=>!!target};
}
