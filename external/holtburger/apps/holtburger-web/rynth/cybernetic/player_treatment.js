// Appraisals are evidence about one use. Stack height and remaining
// charges affect inventory and price, never the strength of a treatment.
import { vendorPurchasePrice } from "../../plugins/commerce_logic.js";
import { posterior } from "./player_risk.js";

const limit=64, hour=3600000;
const vitalOf=r=>r.role==="stamina"?3:r.role==="health" || r.role==="kit"?1:0;
const category=r=>r.targetedKit && r.role==="stamina"?"staminaTool":r.role;
export {valid as validTreatment};
function valid(r) {
  return !!(r && vitalOf(r) && !r.equipMask && !r.protectedItem && Number.isSafeInteger(r.wcid) && r.wcid>0 &&
    (r.targetedKit ? Number.isSafeInteger(r.charges) && r.charges>0 &&
      Number.isFinite(r.multiplier) && r.multiplier>0 : Number.isSafeInteger(r.stackSize ?? 1) &&
      (r.stackSize ?? 1)>0 && Number.isSafeInteger(r.boost) && r.boost>0));
}
// Include the actual appraisal so variant strength or a different
// disclosed effect cannot inherit another item's measurements.
const key=r=>[r.wcid,category(r),r.multiplier || 0,r.boost || 0].join("/");
const clamp=(x,a,b)=>Math.min(b,Math.max(a,x));
const rounded=x=>Math.round(x*100)/100;
const ageWeight=(now,at)=>at<=now ? Math.pow(.5,(now-at)/(4*hour)) : 0;

export function treatments(c) {
  const m=c.memory;
  let pending,lastPack;
  function remember(row) {
    if (!valid(row)) return;
    const db=m.treatment ??= {profiles:{},units:{}};
    const table=db.profiles, id=key(row);
    let r=table[id];
    if (!r) {
      const keys=Object.keys(table);
      if (keys.length>=limit) delete table[keys.reduce((a,b)=>table[a].at<=table[b].at?a:b)];
      r=table[id]={role:row.role,wcid:row.wcid,boost:row.boost || 0,
        ...(row.targetedKit && {targetedKit:true,multiplier:row.multiplier})};
    }
    r.at=c.now;
    return r;
  }
  // Small, decaying samples; no per-use log to search. Borrow a little
  // evidence from the other condition without treating a quiet drink as
  // a measured success under attack. Zero observations are a prior only.
  function estimate(row,urgent,missing) {
    const slot=vitalOf(row), max=c.stats?.vitals?.[slot]?.max;
    if (!(max>0 && Number.isFinite(max))) return;
    const db=m.treatment, r=db?.profiles[key(row)];
    const kit=row.targetedKit, bonus=kit && Number.isFinite(row.boost)?row.boost:0;
    // The kit's bonus modifies the skill check, not the hit points.
    // Use a bounded preference until actual outcomes outweigh it.
    const prior=kit ? .8+.18*bonus/(10+Math.abs(bonus)) : 1;
    const unit=db?.units[slot];
    const unitWeight=unit?ageWeight(c.now,unit.at):0;
    // A quarter of a pool is the neutral comparison scale for an
    // unknown 1x tool. Actual uncapped gains calibrate it per vital.
    const scale=(.25*2+(unit?.sum || 0)*unitWeight)/(2+(unit?.n || 0)*unitWeight);
    const base=kit?max*scale*row.multiplier:row.boost;
    let n=0,ok=0,time=0,full=0,gain=0;
    for (const lane of ["calm","urgent"]) {
      const v=r?.[lane];
      if (!v) continue;
      const w=ageWeight(c.now,v.at)*((lane==="urgent")===urgent?1:.25);
      n+=v.n*w; ok+=v.ok*w; time+=v.time*w; full+=v.full*w; gain+=v.gain*w;
    }
    const reliability=(2*prior+ok)/(2+n), ms=(2000+time)/(2+ok);
    const power=clamp((2*base+gain)/(2+full),0,max);
    const used=Math.min(missing ?? max*.5,power);
    // Long delays matter most in a retreat. On a safe stop, avoid
    // wasting an expensive dose when both would fill the same deficit.
    const waste=urgent?0:Math.max(0,power-used)*.08;
    const score=(used*reliability-waste)/(1+ms/(urgent?1800:12000));
    return {score:Math.max(0,score),power,reliability,ms,n};
  }
  // How much urgent healing is actually in the pack? Only the same
  // appraised tool and measured, uncapped urgent uses can support
  // a smaller expedition load. Borrow no evidence from calm uses.
  function reserve(known,allowed) {
    const max=c.stats?.vitals?.[1]?.max;
    if (!(Number.isFinite(max) && max>0)) return;
    let charges=0, successes=0, pools=0;
    let proven=0, restored=0, perUse=0, perPool=0;
    for (const [guid,row] of known) {
      if (!guid || row?.guid!==guid || row.role!=="kit" || !row.targetedKit ||
          !valid(row) || !allowed(row)) continue;
      const a=m.treatment?.profiles?.[key(row)]?.urgent;
      if (!(a?.at>=0 && a.at<=c.now && a.full>0 && a.full<=a.ok && a.ok<=a.n &&
          a.time>0 && a.time<=6000*a.ok && a.gain>0 && Number.isFinite(a.gain))) continue;
      const weight=ageWeight(c.now,a.at);
      if (!(a.n*weight>=3 && a.full*weight>=1)) continue;
      const reliability=posterior(a.ok*weight,a.n*weight);
      if (!(reliability?.lower>0)) continue;
      const effective=row.charges*reliability.lower;
      // Price at most a half-pool wound and discount slow treatments
      // using the same emergency response time as item selection.
      const gain=Math.min(.5,a.gain/a.full/max);
      charges+=row.charges;
      successes+=effective;
      pools+=effective*gain*Math.min(1,1800*a.ok/a.time);
      // Quote only well measured, currently usable kits. Allow the full
      // observation deadline for each probable failed charge. Use the
      // slower supported price when mixing different strengths.
      if (c.now-a.at<=2*hour && a.n*weight>=6 && a.full*weight>=2 &&
          reliability.lower>=.65 && gain>0) {
        const ms=a.time/a.ok+11000*(1/reliability.lower-1);
        proven+=effective;
        restored+=effective*gain;
        perUse=Math.max(perUse,ms);
        perPool=Math.max(perPool,ms/gain);
      }
    }
    const r={charges,successes,pools};
    if (proven>=6 && restored>=1.4 && Number.isFinite(perPool)) r.recovery={perUse,perPool};
    return r;
  }
  function choose(known,slot,urgent,allowed) {
    const pool=c.stats.vitals[slot], missing=pool.max-pool.current;
    let best, count=0;
    for (const row of known.values()) {
      if (vitalOf(row)!==slot || !valid(row) || !allowed(row)) continue;
      const q=estimate(row,urgent,missing);
      if (!q) continue;
      count++;
      // When both fully cover a loss, prefer extra headroom in danger.
      if (!best || q.score>best.q.score || q.score===best.q.score &&
          (urgent?q.power>best.q.power:q.power<best.q.power)) best={row,q};
    }
    if (best) return {row:best.row,count,q:best.q};
  }
  // One appraised drink must fill the gap on its own. Among those with
  // a successful personal observation, save the larger one if a smaller
  // one is reliable and fast. Count usable doses and strength separately.
  function travelDose(known,need,ms,reserve,allowed) {
    const pool=c.stats.vitals[3];
    let best, count=0, doses=0, power=0, adequate=0;
    for (const [id,row] of known) {
      if (!id || row?.guid!==id || row.role!=="stamina" || row.targetedKit || !valid(row) ||
          !allowed(row)) continue;
      const q=estimate(row,false,pool.max-pool.current);
      if (!(q?.power>0 && q.reliability>=.8)) continue;
      const amount=Math.min(row.boost,q.power)*q.reliability;
      const n=row.stackSize ?? 1;
      power+=amount*n;
      doses+=n;
      if (amount>=need) adequate+=n;
      if (!(amount>=need && q.ms>0 && ms>10*q.ms && q.n>0)) continue;
      const p=m.treatment?.profiles?.[key(row)];
      if (![p?.calm,p?.urgent].some(v=>v?.at>=0 && v.at<=c.now && v.ok>=1 && v.ok<=v.n &&
          v.full>0 && v.gain>=v.full*need)) continue;
      count++;
      if (!best || q.power<best.q.power || q.power===best.q.power && q.ms<best.q.ms)
        best={row,q,amount};
    }
    if (best && adequate>=2 && doses>reserve && power-best.amount>=.25*pool.max)
      return {row:best.row,q:best.q,count};
  }
  // A charge can disappear with no clear net recovery under attack.
  // Repeating that treatment risks losing the same time again. Price
  // one retry including that wait without calling it a skill failure.
  function spent(row,sent) {
    const pool=c.stats.vitals[1], wait=c.now-sent;
    if (!valid(row) || !row.targetedKit || row.role!=="kit" ||
        !(wait>=3000 && wait<=6000 && pool.current>0 && pool.current<pool.max)) return;
    const q=estimate(row,true,pool.max-pool.current);
    if (!(q?.score>0)) return;
    return {item:key(row),type:row.wcid,at:c.now,wait,sent,hp:pool.current,max:pool.max,
      floor:q.score*(1800+q.ms)/(1800+q.ms+wait)};
  }
  function replacement(prior,known,allowed,early) {
    const pool=c.stats.vitals[1];
    if (!prior || !(c.now>=prior.at && c.now-prior.at<=5000 && pool.max===prior.max &&
        pool.current>0 && pool.current<=prior.hp+1 && pool.current<.52*pool.max)) return;
    const other=choose(known,1,true,r=>allowed(r) && key(r)!==prior.item);
    if (!(other?.q.score>prior.floor)) return;
    if (early) {
      const a=m.treatment?.profiles?.[key(other.row)]?.urgent, q=other.q;
      if (!(a?.ok>=1 && a.at<=c.now && c.now-a.at<=2*hour && q.reliability>=.7 &&
          q.ms<=prior.wait && q.power>=.2*pool.max)) return;
    }
    return other;
  }
  function begin(row,urgent,count=1) {
    const slot=vitalOf(row), pool=c.stats.vitals[slot];
    const q=estimate(row,urgent,pool.max-pool.current);
    if (!q || !valid(row)) return;
    const seen=m.encounters?.pools?.[slot];
    pending={row:{...row},urgent,at:c.now,max:pool.max,spent:seen?.spent || 0,gains:seen?.gains || 0};
    return {type:row.wcid,urgent,choices:count,strength:rounded(q.power),weight:rounded(q.reliability),
      ms:Math.round(q.ms),evidence:rounded(q.n)};
  }
  function finish(p,ok,items,known,hit) {
    const watch=pending; pending=undefined;
    if (!watch || watch.at!==p.sent || p.item!==watch.row.guid || p.interrupted || p.refused ||
        p.errorCode || m.recoveringSince!=null || hit || c.now<=p.sent || c.now-p.sent>11000) return;
    const {row,urgent,max}=watch, slot=vitalOf(row), pool=c.stats.vitals[slot];
    const seen=m.encounters?.pools?.[slot];
    if (slot!==p.vital || pool?.max!==max || !(pool.current>0 && pool.current<=max) ||
        (seen?.spent || 0)!==watch.spent || (seen?.gains || 0)-watch.gains>1) return;
    // Require exactly one spent charge/dose. An unrelated increase,
    // vanished stack or replacement object cannot teach effectiveness.
    const item=items.find(i=>i.guid===p.item), left=known.get(p.item);
    if (!(p.count>0 && p.count===(row.targetedKit?row.charges:row.stackSize))) return;
    if (item ? item.wcid!==row.wcid || (row.targetedKit ? left?.wcid!==row.wcid ||
        left.charges!==p.count-1 : item.stackSize!==p.count-1) : p.count!==1) return;
    const delta=pool.current-p.before, ms=c.now-p.sent;
    // A spent charge with no change at the full deadline is evidence.
    // Neither a regeneration tick nor a missed response is a clean heal.
    if (ok ? delta<=1 || ms>6000 : delta!==0 || ms<=9000) return;
    const r=remember(row);
    if (!r) return;
    const v=r[urgent?"urgent":"calm"] ??= {n:0,ok:0,time:0,full:0,gain:0,at:c.now};
    const decay=ageWeight(c.now,v.at)*Math.min(1,15/Math.max(1,v.n));
    for (const k of ["n","ok","time","full","gain"]) v[k]*=decay;
    v.at=c.now; v.n++;
    if (ok) {
      v.ok++; v.time+=ms;
      if (pool.current<max) {
        v.full++; v.gain+=delta;
        if (row.targetedKit) {
          const u=m.treatment.units[slot] ??= {sum:0,n:0,at:c.now};
          const w=ageWeight(c.now,u.at)*Math.min(1,15/Math.max(1,u.n));
          u.sum=u.sum*w+Math.min(1,delta/max/row.multiplier);
          u.n=u.n*w+1; u.at=c.now;
        }
      }
    }
    p.measured={gain:delta,...(pool.current===max && {capped:true})};
    if (pool.current<max) c.investment?.treatment(row,slot,urgent,ms,delta,max);
  }
  // Compare stock against the same half-pool wound under pressure.
  // Keep a little weight on a deeper deficit to distinguish strong
  // supplies that can both cover the reference loss.
  function rating(row) {
    const q=estimate(row,true);
    if (q) {
      const max=c.stats.vitals[vitalOf(row)].max;
      const deep=q.power*q.reliability/(1+q.ms/1800);
      return clamp((1.6*q.score+.2*deep)/max,0,1);
    }
  }
  function ranges() {
    const out=new Map();
    for (const r of Object.values(m.treatment?.profiles || {})) {
      if (r.at>c.now || c.now-r.at>12*hour) continue;
      const n=rating(r);
      if (n==null) continue;
      const kind=category(r), range=out.get(kind);
      if (!range) out.set(kind,{high:n,low:n});
      else {range.high=Math.max(n,range.high);range.low=Math.min(n,range.low);}
    }
    return out;
  }
  function standsOut(row,ranges) {
    const range=ranges.get(category(row)), n=rating(row);
    // The best of several poor choices can still be poor. Require
    // meaningful coverage too, relative to this character's vital.
    return !!(range && n>=.2 && n>=.9*range.high && n>=1.2*range.low);
  }
  // Include changes only on the normal survey. Do not record a stream
  // of item instances or recompute every comparison on every frame.
  function pack(known) {
    const types=new Set(), groups=new Map();
    for (const row of known.values()) {
      if (!valid(row)) continue;
      const k=key(row);
      if (types.has(k)) continue;
      types.add(k);
      remember(row);
      const kind=category(row), score=rating(row);
      if (score==null) continue;
      const q=groups.get(kind);
      if (!q) groups.set(kind,{n:1,min:score,max:score,best:row});
      else {
        ++q.n;
        q.min=Math.min(q.min,score);
        if (score>q.max) {q.max=score; q.best=row;}
      }
    }
    if (!groups.size && !lastPack) return;
    const result={};
    for (const [kind,{n,min,max,best}] of groups) {
      const q=estimate(best,true);
      result[kind]={types:n,weakest:Math.round(min*100),best:Math.round(max*100),
        strength:rounded(q.power),ms:Math.round(q.ms),evidence:rounded(q.n)};
    }
    const signature=JSON.stringify(result);
    if (signature===lastPack) return;
    lastPack=signature;
    return result;
  }
  // Rank only exact, current appraisals. Retain compact quotes without
  // object handles. The next visit must establish new offers and prices.
  function quotes(vendor,offers) {
    const rows=[];
    for (const row of offers.values()) {
      if (!remember(row)) continue;
      const quality=rating(row);
      if (quality==null) continue;
      row.quality=quality;
      const {role,wcid,value,boost,multiplier,charges}=row;
      const cost=vendorPurchasePrice(row,vendor,1);
      rows.push({role,wcid,value,boost,...(row.targetedKit && {targetedKit:true,multiplier,charges}),
        currency:vendor.alternateCurrencyWcid,cost,quality:Math.round(quality*100),at:c.now});
    }
    if (!rows.length) return rows;
    const range=ranges();
    rows.sort((a,b)=>b.quality-a.quality || a.cost-b.cost);
    const leaders=new Map(), rest=[];
    for (const row of rows) {
      if (standsOut(row,range)) row.high=true;
      const kind=category(row);
      if (leaders.has(kind)) rest.push(row);
      else leaders.set(kind,row);
    }
    return [...leaders.values(),...rest].slice(0,16);
  }
  // A sighting can break a tie between eligible resupply visits. It
  // cannot initiate travel, infer stock, or authorize spending.
  function preference(vendor,needed,money,empty) {
    if (!vendor?.offers?.length || !Number.isSafeInteger(money) || money<=0) return 0;
    let range,best=0;
    for (const r of vendor.offers) {
      const age=c.now-r.at;
      if (!(age>=0 && age<6*hour) || r.currency!==0 || !Number.isSafeInteger(r.cost) ||
          r.cost<=0 || r.cost>=money || !valid(r) || !needed(r) ||
          r.cost>money/5 && !(empty && r.role==="kit" && r.charges>=6)) continue;
      range ??= ranges();
      if (standsOut(r,range)) best=Math.max(best,16*(1-age/(6*hour)));
    }
    return Math.round(best);
  }
  return {remember,estimate,reserve,travelDose,choose,spent,replacement,begin,finish,pack,quotes,preference,
    reset:()=>{pending=undefined;}};
}
