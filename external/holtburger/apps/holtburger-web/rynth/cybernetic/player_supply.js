import { tile, distance } from "./planner.js";
import { isEnvCellId, worldXY } from "../nav_frame.js";
import { ambition, walkingCost, REVIEW_MS } from "./player_economy.js";
import { needSupply } from "./player_policy.js";
import { validTreatment } from "./player_treatment.js";

const outdoor=p=>p?.objCellId && !isEnvCellId(p.objCellId) && [p.x,p.y,p.z].every(Number.isFinite);
export const freshMarket=(row,now)=>row?.at>=0 && now>=row.at && now-row.at<21600000;
const blocked=(m,key,now)=>m.cooldown[key]>now || m.danger[key]>now;

// One observation of *availability* per market session. Zero replies
// leave stock unknown. Only matched appraisal and purchase receipts
// can establish a supply. Persist no object handles or merchant names.
export function marketStudy(v,stats,now) {
  if (!v || !stats?.stock) return;
  v.checked={at:now,items:stats.singles,asked:stats.requests,
    measured:stats.appraised,offers:stats.supplies};
  if (stats.appraised>0 && !stats.supplies) v.offers=[];
  v.at=now;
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
