import { ClientEventKind as K } from "../../scene3d/client_event_kinds.js";
import { combatSignal, observedStance } from "./player_signals.js";

// Counters are per character. No names, chat, GUIDs or raw event list are
// saved. A campaign sample/checkpoint carries the accumulator as usual.
export const PROFILE_LIMIT=64;
const STALE=3600000;
const modeOf=n=>n===2 || n===4 || n===8 ? n : 0;
const limit=(x,n)=>Math.max(-n,Math.min(n,x));
const thousandths=(v,base)=>base>0 ? Math.round(1000*v/base) : 0;
const pools=new Map([[K.VITAL_HEALTH,1],[K.VITAL_STAMINA,3],[K.VITAL_MANA,5]]);

// Fixed schema, including outcomes with different denominators. A fizzle
// is a casting failure, never an attack evaded by the current opponent.
// Fractions are per mille of the corresponding pool, time in ms. Rows
// rotate by halving at 32 completed encounters (bounded effective weight).
const fields=["bouts","wins","retreats","deaths","lost","ms","paid","xp","paidMs",
  "health","stamina","mana","danger","landed","evaded","resisted","missed","damage",
  "received","dodged","blockedMagic","missesAgainst","taken","melee","missile","magic",
  "physical","terrain","fizzles","critical","criticalAgainst","pressure","pressureN"];
const index=Object.fromEntries(fields.map((key,i)=>[key,i]));
const blank=()=>Array(fields.length).fill(0);
const keyOf=(wcid,mode)=>wcid+"/"+mode;
const valid=(row,now,level,opponent)=>row && now>=row.at && now-row.at<STALE &&
  Math.abs(level-row.level)<=Math.max(1,row.level*.2) &&
  (!opponent || !row.enemy || opponent===row.enemy);
function update(table,key,now,level,enemy,values) {
  let row=table[key];
  if (!valid(row,now,level,enemy)) row={level,enemy:enemy || 0,v:blank()};
  else if (!row.enemy && enemy) row.enemy=enemy;
  const v=row.v, aged=v[index.bouts]>=32;
  for (let i=0;i<v.length;i++) v[i]=(aged ? Math.round(v[i]/2) : v[i])+values[i];
  row.at=now;
  return table[key]=row;
}
export function metrics(row) {
  if (!row?.v) return;
  const result=Object.fromEntries(fields.map((k,i)=>[k,row.v[i]]));
  const ratio=(n,d)=>d>0?n/d:null;
  const {landed,evaded,resisted,missed,received,dodged,missesAgainst,blockedMagic,paidMs,xp}=result;
  result.contact=ratio(landed,landed+evaded+resisted+missed);
  result.avoidance=ratio(dodged+missesAgainst+blockedMagic,received+dodged+missesAgainst+blockedMagic);
  result.xpPerSecond=ratio(xp*1000,paidMs);
  result.meanPressure=ratio(result.pressure,result.pressureN*1000);
  return result;
}

// The rate comes from confirmed paid fights only. All exposures including
// losses contribute to the safety cost. A small sample has a small effect.
// Scoring is a tie-breaker among eligible targets, never permission to pull.
export function advantage(row,base) {
  if (!row || !base) return 0;
  const r=row.v, b=base.v, n=r[index.bouts], k=r[index.paid];
  if (n<2) return 0;
  const losses=(r[index.retreats]+2*r[index.deaths]+.5*r[index.lost])/n;
  const price=v=>(v[index.health]*3+v[index.stamina]*.25+v[index.mana]*.25+
    v[index.danger]*1000)/(1000*v[index.bouts]);
  const risk=limit((price(b)-price(r))*10,8);
  const hits=r[index.landed], tries=hits+r[index.evaded]+r[index.resisted]+r[index.missed];
  const defence=r[index.dodged]+r[index.blockedMagic]+r[index.missesAgainst];
  const incoming=defence+r[index.received];
  const contact=tries>=4 ? (hits/tries-.5)*4 : 0;
  const avoid=incoming>=4 ? (defence/incoming-.5)*5 : 0;
  let rate=0;
  if (k>=2 && b[index.paid]>=4 && r[index.paidMs]>0 && b[index.xp]>0) {
    rate=limit(7*Math.log2(r[index.xp]*b[index.paidMs]/(r[index.paidMs]*b[index.xp])),11);
  }
  const score=(rate+contact+avoid+risk-24*losses)*n/(n+4);
  return limit(k>=2?score:Math.min(0,score),16);
}

// One update per ordinary client event, without a DB insert, journal scan
// or per-event registration of new keys. The channel/outcome vocabulary
// comes exclusively from combatSignal.
export function countResult(db,a,hp,max) {
  const key=a.dir+"."+a.mode;
  const t=db.streams[key] ??= {};
  t[a.outcome]=(t[a.outcome] || 0)+1;
  if (a.outcome!=="hit") return;
  t.damage=(t.damage || 0)+a.damage;
  t.peak=Math.max(t.peak || 0,a.damage);
  if (a.critical) t.critical=(t.critical || 0)+1;
  if (a.dir!=="in") return;
  if (hp>0) {
    const fraction=thousandths(a.damage,hp);
    t.samples=(t.samples || 0)+1;
    t.pressure=(t.pressure || 0)+fraction;
    t.worst=Math.max(t.worst || 0,fraction);
  }
  if (max>0) {
    t.ofMax=(t.ofMax || 0)+thousandths(a.damage,max);
    t.maxSamples=(t.maxSamples || 0)+1;
  }
}

export function encounters(c) {
  const {host:h,combat}=c.bot, m=c.memory;
  const db=m.encounters ??= {version:1,streams:{},pools:{},profiles:{},baselines:{},mode:0,
    bouts:0,paid:0,xp:0,unmatched:0};
  let fight, lastWin, hp, max, debit;
  // Transient per-survey index. Two identically named actors are ambiguous,
  // even while one is our target. A name is never part of a saved profile.
  const names=new Map();
  const begin=()=>names.clear();
  function see(actor,label) {
    if (label) names.set(label,names.has(label)?null:actor);
  }
  function reset() {
    names.clear();
    fight=lastWin=hp=max=debit=undefined;
  }
  function vital(e,slot) {
    const prior=e.f32, after=e.u32;
    if (slot===1) {
      hp=after; max=e.u32b;
      debit=prior>after?{at:c.now,prior,damage:prior-after}:null;
    }
    if (!Number.isSafeInteger(prior) || prior<0 || !Number.isSafeInteger(after) || after<0 || prior===after) return;
    const p=db.pools[slot] ??= {spent:0,restored:0,drops:0,gains:0,peak:0};
    if (after>prior) {p.gains++; p.restored+=after-prior; return;}
    const delta=prior-after;
    p.spent+=delta; p.drops++; p.peak=Math.max(p.peak,delta);
    if (fight && e.u32b>0) {
      const i=slot===1?index.health:slot===3?index.stamina:index.mana;
      fight.v[i]+=thousandths(delta,e.u32b);
    }
  }
  function event(e) {
    const slot=pools.get(e.kind);
    if (slot) return vital(e,slot);
    if (e.kind!==K.COMBAT_EVENT && e.kind!==K.CHAT_RECEIVED && e.kind!==K.USE_FAILED) return;
    const mode=modeOf(h.GetCurrentCombatMode?.()) || modeOf(combat.mode);
    const a=combatSignal(e,mode);
    if (!a) return;
    const actor=a.label && names.get(a.label);
    const matched=actor && c.now-actor.at<=1100;
    if (matched && a.dir==="in" && a.mode==="physical") a.mode=observedStance(h,actor.guid);
    // Damage and the health update can arrive in either order. Prefer the
    // explicit preceding health of a matching vital loss within this tick.
    let prior=hp;
    if (a.dir==="in" && a.outcome==="hit") {
      if (debit?.at===c.now && debit.damage===a.damage) prior=debit.prior;
      debit=undefined;
    }
    countResult(db,a,prior,max);
    if (a.label && !matched) db.unmatched++;
    if (!fight) return;
    const v=fight.v;
    if (!a.label && a.dir==="out" && combat.locked===fight.guid && mode===fight.mode) {
      if (a.outcome==="terrain") v[index.terrain]++;
      if (a.outcome==="fizzle" && mode===8) v[index.fizzles]++;
      return;
    }
    if (!matched || actor.guid!==fight.guid || actor.wcid!==fight.wcid) return;
    if (a.dir==="in") {
      v[index[a.mode]]++;
      if (a.outcome==="hit") {
        v[index.received]++; v[index.taken]+=a.damage;
        if (a.critical) v[index.criticalAgainst]++;
        if (prior>0) {
          const share=thousandths(a.damage,prior);
          v[index.pressure]+=share; v[index.pressureN]++;
          if (share>=350) v[index.danger]=1;
        }
      } else if (a.outcome==="evade") v[index.dodged]++;
      else if (a.outcome==="resist") v[index.blockedMagic]++;
      else if (a.outcome==="miss") v[index.missesAgainst]++;
    } else if (a.outcome==="hit") {
      v[index.landed]++; v[index.damage]+=a.damage;
      if (a.critical) v[index.critical]++;
    } else if (a.outcome==="evade") v[index.evaded]++;
    else if (a.outcome==="resist") v[index.resisted]++;
    else if (a.outcome==="miss") v[index.missed]++;
  }
  function finish(result) {
    const f=fight;
    fight=undefined;
    if (!f?.mode || !f.wcid || !(f.level>0)) return;
    const v=f.v;
    v[index.bouts]=1;
    v[index[result]]=1;
    v[index.ms]=Math.max(500,c.now-f.at);
    // A vital loss is a cost incurred during the fight even when the
    // attacker was ambiguous. It is never counted as an attributed hit.
    v[index.health]=Math.max(v[index.health],thousandths(f.hp-hp,f.max),
      thousandths(v[index.taken],f.max));
    if (v[index.health]>=450) v[index.danger]=1;
    const key=keyOf(f.wcid,f.mode);
    if (!db.profiles[key] && Object.keys(db.profiles).length>=PROFILE_LIMIT) {
      let oldest;
      for (const id in db.profiles)
        if (!oldest || db.profiles[id].at<db.profiles[oldest].at) oldest=id;
      delete db.profiles[oldest];
    }
    const row=update(db.profiles,key,c.now,f.level,f.enemy,v);
    const base=update(db.baselines,f.mode,c.now,f.level,0,v);
    db.bouts++;
    if (result==="wins") lastWin={row,base,at:c.now,wcid:f.wcid,ms:v[index.ms]};
  }
  function track(actor) {
    const health=c.stats?.vitals?.[1];
    hp=health?.current; max=health?.max;
    if (fight && (!actor || actor.guid!==fight.guid || actor.wcid!==fight.wcid)) {
      if (!actor && c.now-fight.last<1800) return;
      if (c.now-fight.at>=2000) finish("lost");
      else fight=undefined;
    }
    if (!actor?.wcid || !(hp>0 && max>0)) return;
    const mode=modeOf(h.GetCurrentCombatMode?.()) || modeOf(combat.mode);
    if (!fight) fight={at:c.now,hp,max,wcid:actor.wcid,guid:actor.guid,level:c.stats?.level,
      enemy:actor.level,mode,v:blank()};
    fight.last=c.now;
    if (actor.level) fight.enemy=actor.level;
    if (mode) fight.mode=db.mode=mode;
  }
  function kill(guid,count) {
    lastWin=undefined;
    if (count===1 && fight?.guid===guid) finish("wins");
    else fight=undefined;
  }
  function award(e) {
    const win=lastWin;
    lastWin=undefined;
    if (!win || e.wcid!==win.wcid || c.now-win.at>2500 || !(e.gain>0)) return;
    db.paid++; db.xp+=e.gain;
    for (const {v} of [win.row,win.base]) {
      v[index.paid]++; v[index.xp]+=e.gain; v[index.paidMs]+=win.ms;
    }
  }
  function score(actor) {
    const mode=modeOf(h.GetCurrentCombatMode?.()) || db.mode;
    const row=db.profiles[keyOf(actor.wcid,mode)], base=db.baselines[mode], level=c.stats?.level;
    if (!valid(row,c.now,level,actor.level) || !valid(base,c.now,level)) return 0;
    return advantage(row,base);
  }
  return {begin,see,track,kill,award,finish,reset,event,score};
}
