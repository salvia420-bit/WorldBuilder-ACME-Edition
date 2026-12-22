import { distance, tile } from "./planner.js";
import { isEnvCellId } from "../nav_frame.js";
import { hourly, measureRate, rateEstimate, REVIEW_MS } from "./player_economy.js";
import { posterior } from "./player_risk.js";
import { projectedLoss } from "./player_costs.js";

// An entrance is identified by the observed type AND its position.
// A conflicting landing invalidates the old association. This book can
// price a sighting. It never supplies an object ID or a walking target.
const limit=48;
const confirmed=r=>r?.wcid>0 && r.from?.objCellId && !isEnvCellId(r.from.objCellId) &&
  isEnvCellId(r.cell) && [r.from.x,r.from.y,r.from.z].every(Number.isFinite);
const same=(s,r)=>s && s.wcid===r.wcid && s.cell===r.cell && distance(s.from,r.from)<3;
const valid=v=>v && ["returned","recovery","death"].includes(v.reason) &&
  v.at>=0 && v.level>0 && v.inside>0 && v.duration>=v.inside &&
  Number.isFinite(v.duration) && Number.isSafeInteger(v.xp) && v.xp>=0 &&
  Number.isSafeInteger(v.paid) && v.paid>=0 && (v.paid>0)===(v.xp>0) &&
  v.lowHp>=0 && v.lowHp<=100;

export function rememberVisit(book,key,record,now) {
  const v=record?.visit;
  if (!confirmed(record) || key!=="portal:"+record.wcid+":"+tile(record.from) ||
      !valid(v) || !(now>=v.at && v.at>=record.at)) return;
  let s=book[key];
  if (!same(s,record)) {
    // A changed landing needs its own later visit. A stale result
    // cannot overwrite the old history or pay for a different room.
    if (s && !(v.at>s.at)) return;
    if (!s && Object.keys(book).length>=limit) {
      let oldest;
      for (const k in book) if (!oldest || book[k].at<book[oldest].at) oldest=k;
      delete book[oldest];
    }
    const {objCellId,x,y,z}=record.from;
    s=book[key]={wcid:record.wcid,cell:record.cell,from:{objCellId,x,y,z},at:-1,
      paid:0,returns:0,withdrawals:0,deaths:0,dry:0,approach:0,expenses:0,inside:0,history:{}};
  }
  const receipt=[v.level,v.paid,v.xp,v.inside,v.duration,v.lowHp,v.reason,!!v.risk,
    v.travel || 0,v.expenses || 0].join("/");
  if (v.at<=s.at) return v.at===s.at && receipt===s.receipt ? s : undefined;
  if (!measureRate(s.history,v.xp,v.duration)) return;
  s.receipt=receipt;
  s.at=v.at;
  s.level=v.level;
  s.paid+=v.paid;
  s.inside+=v.inside;
  s.approach+=Math.max(0,Math.min(v.duration-v.inside,v.travel || 0));
  s.expenses+=Math.max(0,v.expenses || 0);
  const died=v.reason==="death";
  if (died) s.deaths++;
  if (v.reason==="returned") {
    s.returns++;
    if (v.paid>0) {
      s.lastPaid=v.at;
      s.best=Math.max(s.best || 0,hourly(v.xp,v.duration));
      s.paidLevel=v.level;
      s.paidInside=(s.paidInside || 0)+v.inside;
      s.paidReturns=(s.paidReturns || 0)+v.paid;
    }
  }
  const concern=died || v.risk || v.lowHp<80 || v.reason==="recovery";
  if (concern) {
    s.withdrawals++;
    s.alert=v.at;
    s.until=v.at+REVIEW_MS*((died?4:v.lowHp<60?3:2)+Math.min(3,s.streak || 0));
    s.streak=(s.streak || 0)+1;
  } else s.streak=0;
  if (v.paid && !died) s.dry=0;
  else {
    s.dry=Math.min(8,s.dry+1);
    s.until=Math.max(s.until || 0,v.at+REVIEW_MS*s.dry);
  }
  return s;
}

// Compare a repeated journey with outdoor alternatives. Price the
// remaining approach once, replacing any known part of the old walk.
// Earlier visits without a separate travel time keep their full cost.
export function destination(s,now,walk=0,loss=0) {
  if (!s || !(now>=s.at && walk>=0 && loss>=0)) return;
  const {rate,n,se}=rateEstimate(s.history);
  if (!n) return;
  const elapsed=s.history.ms+Math.max(0,walk*n-s.approach)+s.expenses+s.deaths*loss;
  const estimate=hourly(s.history.xp,elapsed);
  // Within one trip we have only payment counts. For repeated trips
  // use the observed scatter of the whole journeys as well.
  const noise=Math.max(estimate/Math.sqrt(1+s.paid),rate>0 && se ? estimate*se/rate : 0);
  const hazard=posterior(s.withdrawals,n);
  const lossRisk=posterior(s.deaths,n);
  const caution=s.alert!=null ? Math.exp(-Math.max(0,now-s.alert)/(3*REVIEW_MS)) : 0;
  const penalty=estimate*((s.withdrawals ? .13*hazard.mean:0)+(s.deaths ? .15*lossRisk.mean:0)+.25*caution);
  const value=Math.max(0,estimate-.08*noise-penalty)/(1+.35*s.dry);
  return {n,estimate,noise,lower:Math.max(0,estimate-1.96*noise),upper:estimate+1.96*noise,
    value,hazard,lossRisk,blocked:now<s.until};
}

export function expeditionBook(c) {
  const m=c.memory;
  const book=m.expeditions ??= {};
  // Bootstrap only the latest retained results from this character's
  // previous version. Never reconstruct a trip from its name, another
  // character or another journal.
  for (const [key,r] of Object.entries(m.portals || {})) rememberVisit(book,key,r,c.now);
  function learn(key,r) {
    const s=rememberVisit(book,key,r,c.now);
    if (!s) return;
    const q=quote(key);
    if (q) c.emit("destination-rate",{visits:q.n,paid:s.paid,withdrawals:s.withdrawals,deaths:s.deaths,
      mean:Math.round(q.estimate),lower:Math.floor(q.lower),upper:Math.ceil(q.upper),
      value:Math.round(q.value),hold:Math.max(0,(s.until || 0)-c.now)});
  }
  function quote(key,walk=0) {
    const r=m.portals?.[key];
    if (!confirmed(r) || !valid(r.visit)) return;
    const s=rememberVisit(book,key,r,c.now);
    if (!s || !same(s,r) || s.at!==r.visit.at) return;
    const q=destination(s,c.now,walk,projectedLoss(m));
    if (!q) return;
    const recent=s.lastPaid<=c.now && c.now-s.lastPaid<=86400000;
    const appraised=m.portalFacts?.[key];
    const fresh=appraised?.wcid===r.wcid && appraised.at>s.lastPaid && c.now>=appraised.at &&
      c.now-appraised.at<=REVIEW_MS;
    const evidence=s.returns>0 && s.paidReturns>=8 && s.paidInside>=120000 && s.paidLevel>0 &&
      Math.abs(m.level-s.paidLevel)<=Math.max(1,s.paidLevel*.2);
    const canRetry=evidence && !q.blocked && (recent || fresh) && q.value>0;
    return {...q,canRetry,concern:s.withdrawals>0 || s.dry>0};
  }
  return {learn,quote};
}
