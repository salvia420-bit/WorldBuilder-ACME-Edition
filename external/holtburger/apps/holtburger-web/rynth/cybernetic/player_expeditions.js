import { distance, tile } from "./planner.js";
import { isEnvCellId } from "../nav_frame.js";
import { hourly, measureRate, rateEstimate, REVIEW_MS } from "./player_economy.js";
import { posterior } from "./player_risk.js";
import { projectedLoss } from "./player_costs.js";
import { portalView, supportsReturn } from "./player_portals.js";

// An entrance is identified by the observed type AND its position.
// A conflicting landing invalidates the old association. This book can
// price a sighting. It never supplies an object ID or a walking target.
const limit=48;
const confirmed=r=>r?.wcid>0 && !!portalView(r.from) &&
  isEnvCellId(r.cell) && [r.from.x,r.from.y,r.from.z].every(Number.isFinite);
const same=(s,r)=>s?.from?.objCellId && r?.from?.objCellId &&
  s.wcid===r.wcid && s.cell===r.cell && distance(s.from,r.from)<3;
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

// Only a search deliberately stopped by the controller can charge an
// approach. A restart, another portal, a revised landing or an older
// visit cannot add a loss. Keep the indoor history independent.
const freshness=(row,now)=>row && row.at<=now && now-row.at<12*REVIEW_MS ?
  Math.pow(.5,(now-row.at)/(3*REVIEW_MS)) : 0;
export function searchCost(s,record,leg,now) {
  if (!leg?.repeat || !confirmed(record) || !same(s,record)) return;
  const ms=now-leg.start;
  if (record.visit?.at!==s.at ||
      s.at!==leg.visit || s.cell!==leg.cell || !Number.isSafeInteger(ms) ||
      !(leg.start>=s.at && ms>=15000 && ms<=2*REVIEW_MS) || !(leg.walk>0) ||
      !Number.isSafeInteger(leg.earned) || leg.earned<0 ||
      s.stopped?.at>=leg.start) return;
  const old=s.stopped;
  // Decay and cap the effective weight even if the same destination
  // is attempted several times in rapid succession.
  const w=old ? Math.min(freshness(old,now),7/Math.max(1,old.n)) : 0;
  s.stopped={at:now,n:1+(old?.n || 0)*w,ms:ms+(old?.ms || 0)*w,xp:leg.earned+(old?.xp || 0)*w};
  return {ms,xp:leg.earned};
}

// Initial comparisons retain the whole historical cost. A return in
// progress can retire only the proven part of the separately timed
// approach. Always keep the current walk and all indoor costs.
export function destination(s,now,walk=0,loss=0,advanced=0) {
  if (!s || !(now>=s.at && walk>=0 && loss>=0)) return;
  const {rate,n,se}=rateEstimate(s.history);
  if (!n) return;
  const cleared=Number.isFinite(advanced) && advanced>0 && s.returns===n &&
    !s.withdrawals && !s.deaths && !s.dry && s.inside>0 && s.approach>0 &&
    s.approach<=s.history.ms-s.inside ? Math.min(advanced*n,Math.max(0,s.approach-walk*n)) : 0;
  const elapsed=s.history.ms+Math.max(0,walk*n-s.approach)-cleared+s.expenses+s.deaths*loss;
  // A productive detour may cover its own time. Its payments cannot
  // make a destination more valuable than the completed trips justify.
  const w=freshness(s.stopped,now);
  const missed=w ? w*s.stopped.ms : 0;
  const credit=missed>0 ? Math.min(s.stopped.xp*w,missed*s.history.xp/elapsed) : 0;
  const estimate=hourly(s.history.xp+credit,elapsed+missed);
  // Within one trip we have only payment counts. For repeated trips
  // use the observed scatter of the whole journeys as well.
  const noise=Math.max(estimate/Math.sqrt(1+s.paid),rate>0 && se ? estimate*se/rate : 0);
  const hazard=posterior(s.withdrawals,n);
  const lossRisk=posterior(s.deaths,n);
  const caution=s.alert!=null ? Math.exp(-Math.max(0,now-s.alert)/(3*REVIEW_MS)) : 0;
  const penalty=estimate*((s.withdrawals ? .13*hazard.mean:0)+(s.deaths ? .15*lossRisk.mean:0)+.25*caution);
  const value=Math.max(0,estimate-.08*noise-penalty)/(1+.35*s.dry);
  return {n,estimate,noise,lower:Math.max(0,estimate-1.96*noise),upper:estimate+1.96*noise,
    value,hazard,lossRisk,blocked:now<s.until,
    ...(cleared>0 && {advancedMs:Math.floor(cleared/n)}),
    ...(missed && {searchMs:Math.round(missed),searchCredit:Math.round(credit)})};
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
  function quote(key,walk=0,advanced=0) {
    const r=m.portals?.[key];
    if (!confirmed(r) || !valid(r.visit)) return;
    const s=rememberVisit(book,key,r,c.now);
    if (!s || !same(s,r) || s.at!==r.visit.at) return;
    const q=destination(s,c.now,walk,projectedLoss(m),advanced);
    if (!q) return;
    const recent=s.lastPaid<=c.now && c.now-s.lastPaid<=86400000;
    const appraised=m.portalFacts?.[key];
    const fresh=appraised?.wcid===r.wcid && appraised.at>s.lastPaid && c.now>=appraised.at &&
      c.now-appraised.at<=REVIEW_MS;
    const canRetry=supportsReturn(s,m.level) && !q.blocked && (recent || fresh) && q.value>0;
    return {...q,canRetry,concern:s.withdrawals>0 || s.dry>0};
  }
  return {learn,quote};
}
