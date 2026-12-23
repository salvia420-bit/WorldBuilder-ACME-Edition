import { measureRate, rateEstimate, hourly } from "./player_economy.js";
import { inqSkillForSchool } from "../../scene3d/spell_range.js";

const HOUR=3600000;
const positive=n=>Number.isSafeInteger(n) && n>0;
const whole=n=>Number.isSafeInteger(n) && n>=0;
const fresh=(at,now)=>at>=0 && now>=at && now-at<=2*HOUR;
const skills=["weapon","treatment","casting","conservation"];
const same=(a,b)=>a && b && a.id===b.id && a.level===b.level &&
  a.training===b.training && a.bonus===b.bonus;
const consistent=(a,b)=>same(a,b) && a.base===b.base && a.rank===b.rank;
const rateOf=e=>e?.ledger?.paid>=4 && e.ledger.ms>=120000 ?
  hourly(e.ledger.linked,e.ledger.ms) : 0;

// Compare the same task before and after a verified purchase. Use
// work per time, including zero output. Match the smaller exposure of
// the two samples so a change in task mix cannot earn the upgrade credit.
// Each contribution loses one standard error, in either direction.
export function marginalReturn(before,after) {
  if (!same(before,after) || before.kind!==after.kind || !(after.base>before.base &&
      before.at<=after.start && fresh(before.start,after.at))) return;
  let pairs=0,groups=0,saved=0,exposure=0;
  for (const key in before.tasks) {
    const a=before.tasks[key],b=after.tasks[key];
    if (!(a.n>=3 && b?.n>=3 && a.ms>0 && b.ms>0)) continue;
    const r=rateEstimate(a), s=rateEstimate(b);
    const den=Math.max(r.rate,s.rate);
    if (!(den>0 && Number.isFinite(r.se) && Number.isFinite(s.se))) continue;
    const diff=s.rate-r.rate;
    const effect=Math.sign(diff)*Math.max(0,Math.abs(diff)-Math.hypot(r.se,s.se))/den;
    const n=Math.min(a.n,b.n);
    const time=Math.min(a.ms/a.n,b.ms/b.n)*n;
    saved+=time*effect;
    pairs+=n;
    groups++;
    exposure+=time;
  }
  if (pairs>=8 && Number.isFinite(saved)) return {pairs,groups,saved,exposure};
}

// Credit at most the earning time that the observed usage would free
// over the next hour. This is a ranking adjustment only. The existing
// budgets, purchase eligibility, and exact quote remain authoritative.
export function rankValue({saved,pairs,elapsed,spent,points},income,price) {
  if (!(Number.isFinite(saved) && pairs>=8 && positive(elapsed) &&
      positive(spent) && positive(points) && income>0 && Number.isFinite(income) && positive(price))) return;
  const fraction=Math.max(-1,Math.min(1,saved/Math.max(300000,elapsed)));
  const confidence=pairs/(pairs+12);
  const value=fraction*confidence*income;
  // The next rank must still justify its actual price. An increasing
  // quote cannot inherit the return on several cheap ranks unchanged.
  const ratio=value/Math.max(spent,price*points);
  return {hourly:Math.round(value),weight:1+.25*Math.max(-1,Math.min(1,ratio))};
}

function sheet(c,id) {
  const s=c.stats?.skills?.[id];
  if (!(positive(id) && positive(c.stats?.level) && s?.training>=2 && whole(s.ranks) &&
        whole(s.base) && whole(s.current))) return;
  return {id,level:c.stats.level,training:s.training,rank:s.ranks,base:s.base,bonus:s.current-s.base};
}
function trim(rows,n) {
  const keys=Object.keys(rows);
  if (keys.length>=n) {
    let k=keys[0];
    for (const id of keys) if (rows[id].at<rows[k].at) k=id;
    delete rows[k];
  }
}
function interval(kind,s,now) {
  return {kind,...s,start:now,at:now,n:0,tasks:{}};
}

// Keep proof of regular use across recovery separate from the matched
// performance intervals. Only the same purchased skill can carry a
// streak. Equipment bonuses alone cannot join two intervals.
function recoveryCasts(c,prior,s,work) {
  const {now,memory:m,lastPenalty:penalty}=c, deaths=m.metrics?.deaths;
  if (work!==1 || !whole(deaths) || !whole(penalty) || penalty!==m.vitae ||
      m.lossAt!=null || m.level!==s.level || penalty>=100) return;
  const before=prior?.recovery;
  const last=Array.isArray(before?.casts) && before.casts.length<=8 ? before.casts.at(-1) : undefined;
  if (!penalty && !last) return;
  const sameRank=before && prior.kind==="casting" && prior.id===s.id && prior.level===s.level &&
    prior.base===s.base && prior.training===s.training && prior.rank===s.rank && before.deaths===deaths;
  const follows=sameRank && Array.isArray(last) && last[0]===prior.at && prior.at<now &&
    whole(last[1]) && penalty<=last[1] &&
    (s.bonus===prior.bonus || s.bonus>prior.bonus && penalty<last[1]);
  const casts=follows?before.casts.slice(-7).filter(row=>row?.[0]>now-HOUR):[];
  if (!penalty && !(casts[0]?.[1]>0)) return;
  casts.push([now,penalty]);
  return {deaths,casts};
}

export function investment(c,wielded,healingSkill) {
  const m=c.memory;
  let priorMana;
  function task(kind,id,parts,work,ms,unit="ms") {
    if (!skills.includes(kind) || !positive(id) || !Number.isFinite(work) || work<0 ||
        !(ms>0 && ms<=120000) || !parts.every(Number.isFinite)) return;
    const s=sheet(c,id);
    if (!s) return;
    const all=(m.training ??= {}).productivity ??= {};
    const key=kind+"/"+id, now=c.now;
    let trial=all[key];
    const recovery=kind==="casting" && recoveryCasts(c,trial?.live,s,work);
    if (!consistent(trial?.live,s) || !fresh(trial.live.start,now) || now<trial.live.at) {
      if (!trial) trim(all,8);
      trial=all[key]={live:interval(kind,s,now),unit};
    }
    const a=trial.live, k=parts.join("/");
    if (!a.tasks[k]) trim(a.tasks,8);
    const r=a.tasks[k] ??= {};
    if (r.n>=48) for (const field of ["n","xp","ms","xx","xt","tt"]) r[field]/=2;
    if (!measureRate(r,work,ms)) return;
    a.at=trial.at=r.at=now;
    if (recovery) a.recovery=recovery;
    else if (a.recovery) delete a.recovery;
    a.n++;
    if (!trial.before) return;
    if (!fresh(trial.before.start,now)) {
      delete trial.before;
      delete trial.last;
      return;
    }
    const result=marginalReturn(trial.before,a);
    if (!result) {delete trial.last;return;}
    const {pairs,groups,saved,exposure}=result;
    trial.last={at:now,pairs,groups,saved:Math.round(saved),exposure:Math.round(exposure),
      spent:trial.spent,points:a.base-trial.before.base,elapsed:now-trial.bought};
    if (trial.reported==null || pairs>=trial.reported+8) {
      trial.reported=pairs;
      c.emit("skill-return",{kind,id,unit,...trial.last});
    }
  }

  function bought(p,gain) {
    const id=p.group==="skills" ? p.id : p.group==="attributes"?p.via:undefined;
    const all=m.training?.productivity, s=sheet(c,id);
    if (!s || !all || !positive(p.cost) || !whole(p.sent) || p.sent>c.now ||
        p.refused || p.interrupted || p.unsent) return;
    for (const kind of skills) {
      const key=kind+"/"+id, t=all[key], a=t?.live;
      if (!a) continue;
      if (!same(a,s) || !whole(gain) || a.base+gain!==s.base || a.at>p.sent ||
          !fresh(a.start,c.now) || a.rank+(p.group==="skills"?1:0)!==s.rank) {
        delete all[key];
        continue;
      }
      // A run of adjacent purchases without intervening work is a
      // single intervention, including any rounded zero-point steps.
      if (a.n>=8) {
        t.before=a;
        t.bought=c.now;
        t.spent=0;
      } else if (!t.before || !fresh(t.before.start,c.now)) {
        delete all[key];
        continue;
      }
      t.spent+=p.cost;
      t.at=c.now;
      t.live=interval(kind,s,c.now);
      delete t.reported;
      delete t.last;
    }
  }

  function weapon(actor,mode) {
    const observed=m.types?.[actor.wcid];
    if (!positive(actor.level) || !positive(actor.wcid) || observed?.variable ||
        observed?.level && observed.level!==actor.level ||
        !(actor.distance>=0 && actor.distance<=48) || ![2,4].includes(mode)) return;
    const w=wielded();
    const s=sheet(c,w?.skill);
    if (!s || !positive(w.wcid) || !positive(w.guid)) return;
    return {s,handle:w.guid,parts:[actor.wcid,actor.level,mode,w.wcid,w.damage ?? 0,w.variance ?? 0,
      Math.floor(actor.distance/6)]};
  }
  function battle(sample,xp,ms) {
    if (!sample || !consistent(sample.s,sheet(c,sample.s.id))) return;
    const w=wielded();
    if (!w || w.guid!==sample.handle || w.wcid!==sample.parts[3] || w.skill!==sample.s.id ||
        (w.damage ?? 0)!==sample.parts[4] || (w.variance ?? 0)!==sample.parts[5] ||
        m.types?.[sample.parts[0]]?.variable) return;
    task("weapon",w.skill,sample.parts,xp,ms);
  }
  function treatment(row,vital,urgent,ms,delta,max) {
    if (!row.targetedKit || !positive(row.wcid) || !(row.multiplier>0) || !positive(max)) return;
    if (vital===1 && positive(delta) && positive(ms) && m.economy?.delay) {
      // Actual occupied milliseconds per full pool of clean recovery.
      const d=m.economy.delay.treatment ??= {n:0};
      const w=d.n>=16 ? .5 : 1;
      d.n=d.n*w+1;
      d.pool=(d.pool || 0)*w+delta/max;
      d.ms=(d.ms || 0)*w+ms;
      d.at=c.now;
    }
    task("treatment",healingSkill,[vital,row.wcid,row.multiplier,row.boost ?? 0,+urgent],delta,ms);
  }
  function cast(p,ok) {
    const ms=c.now-p.sent;
    if (p.kind!=="cast" || !p.magic || p.interrupted || p.unsent || p.travel ||
        !positive(p.id) || !positive(p.tool) || !positive(p.listed) ||
        !positive(ms) || ms>12000 || !(ok && !p.refused || !ok && p.refused && p.code===0x0402)) return;
    const skill=inqSkillForSchool(p.school);
    const key=[p.id,p.tool,p.modifier ?? 0,p.form ?? 0,p.listed];
    task("casting",skill,key,ok?1:0,ms);
    // A metered success is the only evidence for resource efficiency.
    // Keep mana in units until a separate replenishment clock exists.
    const conserve=m.training?.practice?.id;
    if (ok && positive(p.debit) && conserve && conserve!==skill)
      task("conservation",conserve,key,1,p.debit,"mana");
  }
  function mana(continuous,resting) {
    const pool=c.stats?.vitals?.[5];
    if (!(continuous && resting && !m.pending && !m.practice && whole(pool?.current) &&
          positive(pool.max) && pool.current<pool.max && m.economy?.delay)) {
      priorMana=undefined;
      return;
    }
    const now=c.now;
    if (!priorMana || priorMana.max!==pool.max || pool.current<priorMana.last ||
        now<=priorMana.at || now-priorMana.at>20000)
      priorMana={at:now,start:pool.current,max:pool.max};
    priorMana.last=pool.current;
    const dt=now-priorMana.at, points=pool.current-priorMana.start;
    if (points>=2 && dt>=5000) {
      const d=m.economy.delay.mana ??= {n:0};
      const w=d.n>=16 ? .5 : 1;
      d.n=d.n*w+1;
      d.points=(d.points || 0)*w+points;
      d.ms=(d.ms || 0)*w+dt;
      d.at=now;
      priorMana=undefined;
    }
  }
  function values() {
    const result={}, income=rateOf(m.economy);
    if (!income) return result;
    for (const t of Object.values(m.training?.productivity || {})) {
      const id=t.live.id,s=sheet(c,id), a=t.last;
      if (!a || !consistent(t.live,s) || !fresh(t.before?.start,c.now) || !fresh(a.at,c.now)) continue;
      let saved=a.saved;
      if (t.unit==="mana") {
        const d=m.economy.delay?.mana;
        if (!(d?.n>=2 && d.points>0 && fresh(d.at,c.now))) continue;
        saved*=d.ms/d.points;
      }
      const q=rankValue({...a,saved},income,c.stats.skills[id]?.nextCost);
      if (q) result["skills:"+id]=q;
    }
    // A defence trial measures avoided fractions of a full health pool.
    // Convert these into time only with our own recovery observations.
    // A ready kit must not be priced like an extended unassisted rest.
    const delay=m.economy.delay, d=delay?.treatment;
    const recovery=c.pack?.()?.kitUses>0 ?
      d?.n>=3 && d.pool>0 && fresh(d.at,c.now) && d.ms/d.pool : delay?.health;
    if (recovery>0) for (const prior of Object.values(m.training?.reviews || {})) {
      const {id,before,last}=prior,s=sheet(c,id);
      if (prior.invalid || !same(before,s) || !fresh(before.start,c.now) ||
          !fresh(last?.at,c.now) || !(prior.gain>0 && s.base===before.base+prior.gain &&
          last.pairs>=12 && last.saved>0 && last.at>prior.at)) continue;
      const q=rankValue({saved:last.pairs*last.saved*recovery/1000,pairs:last.pairs,
        elapsed:last.at-prior.at,spent:prior.spent,points:prior.gain},income,c.stats.skills[id].nextCost);
      if (q) result["skills:"+id]=q;
    }
    return result;
  }
  return {task,bought,weapon,battle,treatment,cast,mana,values};
}
