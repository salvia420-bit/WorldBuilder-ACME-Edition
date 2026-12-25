import { ClientEventKind as K } from "../../scene3d/client_event_kinds.js";
import { combatSignal, observedStance } from "./player_signals.js";
import { forgetFlights } from "./player_motion.js";
import { learnRisk, riskSample, escapeResult, posterior } from "./player_risk.js";
import { isEnvCellId } from "../nav_frame.js";
import { isOutdoorCell } from "../../scene3d/target_cycle.js";

// Counters are per character. No names, chat, GUIDs or raw event list are
// saved. A campaign sample/checkpoint carries the accumulator as usual.
export const PROFILE_LIMIT=64;
const STALE=3600000;
// Preserve spare capacity if even the optimistic estimate is poor.
// An occasional new observation can reopen the shorter interval.
export function recheckInterval(q) {
  return q?.samples>=10 && posterior(q.readings,q.samples)?.upper<.18 ? 120000 : 15000;
}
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
const quiet=v=>!v[index.health] && !v[index.landed] && !v[index.evaded] && !v[index.resisted] &&
  !v[index.missed] && !v[index.received] && !v[index.dodged] && !v[index.blockedMagic] &&
  !v[index.missesAgainst] && !v[index.terrain] && !v[index.fizzles];
const ratio=(n,d)=>d>0?n/d:null;
// A recently encountered opponent can switch delivery even while our
// mode stays the same. Allocate eight counters only for a channel actually
// reported. Old saves have no split. Never infer one from their totals.
const outcomes={hit:0,evade:1,resist:2,miss:3};
const emptySource=()=>[0,0,0,0,0,0,0,0];
function observeSource(fight,a,hp) {
  const v=(fight.sources ??= {})[a.mode] ??= emptySource();
  v[outcomes[a.outcome]]++;
  if (a.outcome!=="hit") return;
  v[4]+=a.damage;
  if (a.critical) v[5]++;
  if (hp>0) {v[6]+=thousandths(a.damage,hp); v[7]++;}
}
function sourceMetrics([hits,evades,resists,misses,damage,critical,pressure,samples]) {
  const seen=hits+evades+resists+misses;
  return {seen,hits,evades,resists,misses,damage,critical,samples,
    avoidance:ratio(evades+resists+misses,seen),damagePerAttack:ratio(damage,seen),
    meanPressure:ratio(pressure,1000*samples)};
}
// When rounding a decayed count down, reduce its associated sum in
// proportion. Otherwise one old hit can leave damage behind after its
// sample has vanished, inflating the next measurement.
function age(v,pairs,encounter=false) {
  const old=v.slice();
  for (let i=0;i<v.length;i++) v[i]=Math.floor(old[i]/2);
  // A rounded half of the total can exceed the sum of the four
  // rounded outcomes. That discrepancy can survive every later decay,
  // even after an uninterrupted run of wins. Keep only counted bouts.
  if (encounter) v[index.bouts]=v[index.wins]+v[index.retreats]+v[index.deaths]+v[index.lost];
  for (const [sum,n] of pairs) v[sum]=old[n]>0 ? Math.round(old[sum]*v[n]/old[n]) : 0;
  if (encounter) {
    // The fights with an XP receipt have their own clock. Account for
    // the remaining time separately so a subset cannot outlast the total.
    const other=old[index.bouts]-old[index.paid];
    const elapsed=Math.max(0,old[index.ms]-old[index.paidMs]);
    v[index.ms]=v[index.paidMs]+(other>0 ?
      Math.round(elapsed*(v[index.bouts]-v[index.paid])/other) : 0);
  }
}
const sourcePairs=[[4,0],[6,7]];
const rowPairs=[[index.xp,index.paid],[index.paidMs,index.paid],
  [index.health,index.bouts],[index.stamina,index.bouts],[index.mana,index.bouts],
  [index.damage,index.landed],[index.taken,index.received],[index.pressure,index.pressureN]];
const keyOf=(wcid,mode)=>wcid+"/"+mode;
const valid=(row,now,level,opponent,age=STALE)=>row && now>=row.at && now-row.at<age &&
  Math.abs(level-row.level)<=Math.max(1,row.level*.2) &&
  (!opponent || !row.enemy || opponent===row.enemy);
export {valid as currentEncounter};

// The rolling profile can span several nearby levels. Exact-level
// decisions must be able to earn new evidence even when the player
// keeps meeting the same type. Never relabel the earlier bouts.
export function levelEncounter(row,level) {
  if (!(level>0) || !row) return;
  if (row.level===level) return row;
  const r=row.current;
  if (r?.level===level && r.at===row.at && r.enemy===row.enemy && r.v?.length===fields.length) return r;
}

// Time starts with a direct outdoor decision and ends at a matched win.
// Separate walking from fighting. Only the walking model is pooled
// across opponents. Keep constant storage, including the weight decay.
const direct=g=>g?.kind==="hunt" && g.guid && g.wcid && g.level>0 && g.objCellId &&
  !isEnvCellId(g.objCellId) && g.distance>=24 && g.distance<=72 && !g.enter &&
  !g.objective && !g.plan && !g.interaction && !g.quest && !g.detours && !g.challenge &&
  !g.returnPortal && !g.hazard && !g.crowded && !g.avoid;
const fresh=(a,now)=>a && now>=a.at && now-a.at<STALE;
function timing(row,now,limit,values) {
  const t=fresh(row.timing,now)?row.timing:(row.timing={n:0});
  const weight=t.n>=limit ? .5 : 1;
  for (const k in values) t[k]=(t[k] || 0)*weight+values[k];
  t.n=t.n*weight+1;
  t.at=now;
}
function timedWin(win,now) {
  if (!win.walk) return;
  const {distance:d,delay}=win.walk;
  timing(win.base,now,32,{d,dd:d*d,delay,product:d*delay,fight:win.ms});
  timing(win.row,now,16,{fight:win.ms});
}
function estimate(base,row,d,now) {
  const b=base.timing, t=row.timing;
  if (!fresh(b,now) || !fresh(t,now) || b.n<12 || t.n<2) return;
  const mean=b.d/b.n, variance=b.dd/b.n-mean*mean;
  if (!(variance>=9)) return;
  const slope=(b.product/b.n-mean*b.delay/b.n)/variance;
  if (!(slope>0)) return;
  const move=Math.max(0,b.delay/b.n+slope*(d-mean));
  const fight=(t.fight+2*b.fight/b.n)/(t.n+2);
  const ms=move+fight;
  return Number.isFinite(ms) && ms>=500 ? Math.round(ms) : undefined;
}
function update(table,key,now,level,enemy,fight,exact=false) {
  let row=table[key];
  if (!valid(row,now,level,enemy) || exact && row.level!==level) row={level,enemy:enemy || 0,v:blank()};
  else if (!row.enemy && enemy) row.enemy=enemy;
  const v=row.v;
  if (v[index.bouts]>=32) {
    age(v,rowPairs,true);
    if (row.paidMeasured) row.paidMeasured=Math.floor(row.paidMeasured/2);
    for (const mode in row.sources) age(row.sources[mode],sourcePairs);
  }
  for (let i=0;i<v.length;i++) v[i]+=fight.v[i];
  if (!exact) learnRisk(row,fight);
  for (const mode in fight.sources) {
    const a=(row.sources ??= {})[mode] ??= emptySource(), b=fight.sources[mode];
    for (let i=0;i<a.length;i++) a[i]+=b[i];
  }
  row.at=now;
  return table[key]=row;
}
// Record what the player could see at the start, before a long fight
// has had more time to attract company. The whole clock and vital cost
// belong to that situation. A neighbour is never an attributed attacker.
// At most two short summaries per type/style, with no inferred history.
function inCompany(row,f,now) {
  if (f.switched || !(Number.isInteger(f.openingGroup) && f.openingGroup>=2 &&
      f.openingGroup<=16 && f.level>0)) return;
  const key=Math.min(3,f.openingGroup), groups=row.groups ??= {};
  let r=groups[key];
  if (!r || r.level!==f.level || !(r.start<=r.at && r.at<=now && now-r.start<STALE) || r.bouts>=32)
    r=groups[key]={start:now,level:f.level,size:f.openingGroup,bouts:0,measured:0,peak:0,ms:0,paid:0,xp:0,
      health:0,stamina:0,retreats:0,deaths:0,lost:0,danger:0};
  r.at=now;
  if (r.size!==f.openingGroup) r.size=0;
  r.peak=Math.max(r.peak,f.group);
  if (f.enemy>0 && f.enemy===row.enemy) r.measured++;
  for (const field of ["bouts","ms","health","stamina","retreats","deaths","lost","danger"])
    r[field]+=f.v[index[field]];
  return r;
}

// Range checks can visit the whole bounded profile table. Build just
// the totals there, without allocating pairs or per-channel summaries.
export function encounterTotals(row) {
  if (!row?.v) return;
  const result={};
  for (let i=0;i<fields.length;i++) result[fields[i]]=row.v[i];
  const {landed,evaded,resisted,missed,received,dodged,missesAgainst,blockedMagic,paidMs,xp}=result;
  const resolved=landed+evaded+resisted+missed;
  result.contact=ratio(landed,resolved);
  result.effectiveContact=ratio(landed,resolved+result.terrain+result.fizzles);
  result.avoidance=ratio(dodged+missesAgainst+blockedMagic,received+dodged+missesAgainst+blockedMagic);
  result.xpPerSecond=ratio(xp*1000,paidMs);
  result.meanPressure=ratio(result.pressure,result.pressureN*1000);
  return result;
}
export function metrics(row) {
  const result=encounterTotals(row);
  if (!result) return;
  result.incoming={};
  for (const mode in row.sources) {
    const source=sourceMetrics(row.sources[mode]);
    if (source.seen) result.incoming[mode]=source;
  }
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
  const hits=r[index.landed], tries=hits+r[index.evaded]+r[index.resisted]+r[index.missed]+
    r[index.terrain]+r[index.fizzles];
  const defence=r[index.dodged]+r[index.blockedMagic]+r[index.missesAgainst];
  const incoming=defence+r[index.received];
  const contact=tries>=4 ? (hits/tries-.5)*4 : 0;
  let avoid=incoming>=4 ? (defence/incoming-.5)*5 : 0;
  // Frequent harmless attacks can mask a different kind of attack that
  // repeatedly costs a large share of current health. Discount that
  // apparent advantage without giving an unobserved channel any credit.
  if (avoid>0) for (const mode in row.sources) {
    const [hit,evade,resist,miss,,,pressure,samples]=row.sources[mode];
    if (samples<2) continue;
    const share=pressure/(1000*(hit+evade+resist+miss+2));
    avoid=Math.min(avoid,Math.max(0,2.5-15*share));
  }
  let rate=0;
  if (k>=2 && b[index.paid]>=4 && r[index.paidMs]>0 && b[index.xp]>0) {
    rate=limit(7*Math.log2(r[index.xp]*b[index.paidMs]/(r[index.paidMs]*b[index.xp])),11);
  }
  const score=(rate+contact+avoid+risk-24*losses)*n/(n+4);
  return limit(k>=2?score:Math.min(0,score),16);
}

// A long run of low-cost wins can justify more exploration. Lack of
// incoming records does not mean perfect defence. Require real outgoing
// contact and either explicit avoidance or sustained low health costs.
export function roomToExplore(db,now,level) {
  const row=db?.baselines?.[db.mode];
  if (!valid(row,now,level) || now-row.at>90000) return false;
  const r=encounterTotals(row);
  return r.paid>=12 && r.wins>=.9*r.bouts && !r.deaths && !r.retreats && !r.danger &&
    r.health<=40*r.bouts && r.landed>=6 && r.effectiveContact>=.75 &&
    (r.dodged+r.missesAgainst+r.blockedMagic>=5 && r.avoidance>=.7 ||
      r.paid>=20 && r.health<=15*r.bouts);
}

// One update per ordinary client event, without a DB insert, journal scan
// or per-event registration of new keys. The channel/outcome vocabulary
// comes exclusively from combatSignal.
export function countResult(db,a,hp,max,now) {
  const key=a.dir+"."+a.mode;
  const t=db.streams[key] ??= {};
  t[a.outcome]=(t[a.outcome] || 0)+1;
  // Keep ambiguous physical damage in the lifetime totals only. A
  // defence trial needs a known delivery and a measured health cost.
  if (a.dir==="in" && (a.mode==="melee" || a.mode==="missile" || a.mode==="magic") &&
      Number.isSafeInteger(now) && now>=0 &&
      (a.outcome==="hit" || a.outcome==="miss" || a.outcome==="resist" || a.outcome==="evade")) {
    const rows=db.exposure ??= {};
    let r=rows[a.mode];
    if (!r || now<r.at || now-r.start>=1800000 || r.attempts>=32)
      r=rows[a.mode]={start:now,attempts:0,hits:0,loss:0};
    r.at=now;
    r.attempts++;
    if (a.outcome==="hit" && a.damage>0 && max>0) {
      r.hits++;
      r.loss+=Math.min(1000,thousandths(a.damage,max));
      r.lastHit=now;
    }
  }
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

// One row per terminal outcome across all personal searches. This is
// independent of matching a corpse to a specific kill or inferring value.
export const searchOutcomes=["complete","interrupted","walkTimeout","openFailed"];
const stages=["walkMs","openMs","contentsMs","appraiseMs","confirmMs"];
const counters=[...stages,"uses","openTimeouts","appraisalTimeouts","pickupTimeouts"];
export const searchFields=["visits","taken","slow","longestMs",...counters];
function recordSearch(db,visit) {
  if (!searchOutcomes.includes(visit.outcome) ||
      !counters.every(k=>Number.isSafeInteger(visit[k]) && visit[k]>=0)) return;
  const rows=db.searchTimes ??= {};
  const row=rows[visit.outcome] ??= Object.fromEntries(searchFields.map(k=>[k,0]));
  const ms=stages.reduce((sum,k)=>sum+visit[k],0);
  row.visits++;
  if (visit.taken===true) row.taken++;
  if (ms>=8000) row.slow++;
  row.longestMs=Math.max(ms,row.longestMs);
  for (const k of counters) row[k]+=visit[k];
}

export function encounters(c,onAttack) {
  const {host:h,combat}=c.bot, m=c.memory;
  const db=m.encounters ??= {version:1,streams:{},pools:{},profiles:{},baselines:{},mode:0,
    bouts:0,paid:0,xp:0,unmatched:0};
  // Observe the cost of a full level only between two consecutive
  // level-ups. A first login halfway through a level is no starting line.
  // Count all played time and XP, keeping linked combat income separate.
  function levelChange(before,continuous) {
    const {level,lastXp:xp,metrics:r}=m, at=c.now;
    if (!continuous || !(before>0 && level===before+1 && xp>0 &&
        Number.isFinite(r.lastXpMs) && at>=r.lastXpMs && at-r.lastXpMs<=2500)) {
      delete db.levelPace;
      return;
    }
    const start=db.levelPace?.start;
    const next={level,at,xp,kills:r.kills,deaths:r.deaths,paid:db.paid,linkedXp:db.xp};
    let recent=[];
    if (start?.level===before && xp>start.xp && at>start.at &&
        next.kills>=start.kills && next.deaths>=start.deaths && next.paid>=start.paid &&
        next.linkedXp>=start.linkedXp) {
      recent=db.levelPace.recent.slice(-1);
      recent.push({from:before,to:level,ms:at-start.at,xp:xp-start.xp,
        kills:next.kills-start.kills,deaths:next.deaths-start.deaths,
        paid:next.paid-start.paid,linkedXp:next.linkedXp-start.linkedXp});
    }
    db.levelPace={start:next,recent};
  }
  let fight, lastWin, hp, max, debit, impact, flight;
  // Only the last few personal messages survive to a death summary.
  // Never attribute a hit to the lock just because it was active.
  const recent=[];
  let lastDrop;
  function lastExchange() {
    const fresh=p=>p && c.now>=p.at && c.now-p.at<=6000;
    const age=({at,...p})=>({...p,agoMs:c.now-at});
    const incoming=recent.filter(fresh).map(age);
    const chase=pursuit();
    return {...(incoming.length && {incoming}),...(fresh(lastDrop) && {lastDrop:age(lastDrop)}),
      ...(chase && {pursuit:chase})};
  }
  const attempts=new Map();
  // Transient per-survey index. Two identically named actors are ambiguous,
  // even while one is our target. A name is never part of a saved profile.
  const names=new Map();
  // Only a fresh limited response to a sent request can prompt
  // another look. No handle or label survives a reset or a transfer.
  const waiting=new Map(), limited=new Map();
  // Only a reply to this character's request can supply a size. Keep the
  // reading on the same visible spawn for a few surveys, never on a type.
  const sizes=new Map();
  let readings;
  function sizeReport() {
    const result=readings;
    readings=undefined;
    return result;
  }
  function measuredSize(row) {
    const r=sizes.get(row?.guid);
    if (r && row.wcid===r.wcid && row.kind==="creature" && row.level===r.level &&
        row.at===c.now && r.seen===c.now && c.now>=r.at && c.now-r.at<=15000)
      return r.health;
  }
  let lastSurvey;
  function finishCheck(guid,answer,ms=0) {
    const pending=waiting.get(guid);
    if (!pending) return;
    waiting.delete(guid);
    const table=db.assessments ??= {};
    const r=table[pending.group] ??= {identified:0,limited:0,noLevel:0,unanswered:0,interrupted:0,replyMs:0};
    r[answer]++;
    r.replyMs+=ms;
    if (pending.repeat) {
      const q=db.rechecks;
      q[answer]++;
      if (answer==="interrupted" || answer==="unanswered") return;
      if (q.samples>=32) {q.samples/=2;q.readings/=2;}
      q.samples++;
      if (answer==="identified") q.readings++;
    } else if (pending.group!=="combat" && answer==="limited" && ms<=1500 && lastSurvey>=pending.at) {
      if (limited.size>=12) limited.delete(limited.keys().next().value);
      limited.set(guid,{wcid:pending.wcid,requested:pending.at,at:c.now,seen:lastSurvey});
    }
  }
  function checking(row,pressured,repeat=false) {
    if (!row?.guid || !row.wcid || row.kind!=="creature" || row.at!==c.now || row.level>0 ||
        !(row.distance>=0 && Number.isFinite(row.distance))) return;
    limited.delete(row.guid);
    sizes.delete(row.guid);
    if (waiting.has(row.guid)) finishCheck(row.guid,"interrupted");
    if (waiting.size>=12) finishCheck(waiting.keys().next().value,"interrupted");
    waiting.set(row.guid,{at:c.now,seen:c.now,wcid:row.wcid,repeat,group:pressured?"combat":row.distance<=24?"near":"far"});
    if (repeat) {
      const q=db.rechecks ??= {sent:0,identified:0,limited:0,noLevel:0,unanswered:0,interrupted:0,
        samples:0,readings:0};
      q.sent++;
      q.last=c.now;
    }
  }
  function secondLook(row,requested) {
    const p=limited.get(row.guid);
    if (!p || p.wcid!==row.wcid || p.requested!==requested || p.seen!==c.now ||
        c.now-p.at<5000 || c.now-requested>=15000 || row.level>0 || waiting.has(row.guid)) return false;
    const q=db.rechecks;
    return !q || c.now-q.last>=recheckInterval(q);
  }
  function answer(guid) {
    const request=waiting.get(guid);
    if (!request) return;
    const ms=c.now-request.at;
    if (!(ms>=0) || h.TryGetObjectWcid?.(guid)!==request.wcid) return finishCheck(guid,"interrupted");
    if (ms>5000) return finishCheck(guid,"unanswered");
    const reply=h.TryGetObjectAppraisal?.(guid);
    if (reply?.guid!==guid || typeof reply.identifySuccess!=="boolean") return;
    if (!reply.identifySuccess) return finishCheck(guid,"limited",ms);
    const ints=reply.properties?.ints;
    const level=ints?.Level ?? ints?.[25] ?? reply.level;
    if (Number.isSafeInteger(level) && level>0 && (reply.wcid==null || reply.wcid===request.wcid) &&
        request.seen===lastSurvey && c.now>=request.seen && c.now-request.seen<=1500) {
      const counts=readings ??= {identified:0,sized:0,higher:0};
      counts.identified++;
      const p=reply.creatureProfile, health=p?.health_max ?? p?.healthMax;
      if (Number.isSafeInteger(health) && health>0 &&
          (p.health==null || Number.isSafeInteger(p.health) && p.health>0 && p.health<=health) &&
          (p.healthMax==null || p.healthMax===health)) {
        counts.sized++;
        if (m.level>0 && level>1.2*m.level) {
          counts.higher++;
          if (!counts.highest || level>counts.highest.level) counts.highest={level,health};
        }
        if (sizes.size>=16) sizes.delete(sizes.keys().next().value);
        sizes.set(guid,{wcid:request.wcid,level,health,at:c.now,seen:lastSurvey});
      }
    }
    finishCheck(guid,Number.isSafeInteger(level) && level>0?"identified":"noLevel",ms);
  }
  function begin() {
    names.clear();
    for (const [id,p] of sizes) if (p.seen!==lastSurvey || c.now<p.at ||
        c.now-p.at>15000 || c.now-p.seen>1500) sizes.delete(id);
    for (const p of waiting.values()) if (p.seen!==lastSurvey || c.now<p.seen || c.now-p.seen>1500)
      p.seen=-1;
    for (const [id,p] of limited) if (p.seen!==lastSurvey || c.now<p.at || c.now-p.seen>1500 ||
        c.now-p.requested>=15000) limited.delete(id);
    lastSurvey=c.now;
    for (const [guid,p] of waiting) {
      if (c.now<p.at) finishCheck(guid,"interrupted");
      else if (c.now-p.at>5000) finishCheck(guid,"unanswered");
    }
  }
  function see(actor,label) {
    const request=waiting.get(actor.guid);
    if (request && request.seen>=0)
      request.seen=actor.kind==="creature" && request.wcid===actor.wcid ? c.now : -1;
    const r=sizes.get(actor.guid);
    if (r) {
      if (actor.kind!=="creature" || actor.wcid!==r.wcid || actor.level!==r.level) sizes.delete(actor.guid);
      else r.seen=c.now;
    }
    const p=limited.get(actor.guid);
    if (p) {
      if (actor.wcid!==p.wcid || actor.level>0 || actor.kind!=="creature") limited.delete(actor.guid);
      else p.seen=c.now;
    }
    if (label) names.set(label,names.has(label)?null:actor);
  }
  function reset() {
    forgetFlights(h.s);
    recent.length=0;
    lastDrop=undefined;
    for (const guid of waiting.keys()) finishCheck(guid,"interrupted");
    limited.clear();
    sizes.clear();
    readings=undefined;
    lastSurvey=undefined;
    names.clear();
    attempts.clear();
    fight=lastWin=hp=max=debit=impact=flight=undefined;
  }
  function vital(e,slot) {
    const prior=e.f32, after=e.u32;
    if (slot===1) {
      hp=after; max=e.u32b;
      observeHealth();
      debit=prior>after?{at:c.now,prior,damage:prior-after}:null;
    }
    if (!Number.isSafeInteger(prior) || prior<0 || !Number.isSafeInteger(after) || after<0 || prior===after) return;
    const p=db.pools[slot] ??= {spent:0,restored:0,drops:0,gains:0,peak:0};
    if (after>prior) {p.gains++; p.restored+=after-prior; return;}
    const delta=prior-after;
    if (slot===1) lastDrop={at:c.now,before:prior,after};
    p.spent+=delta; p.drops++; p.peak=Math.max(p.peak,delta);
    if (fight && slot===1) {
      fight.hit=true;
      fight.spent=(fight.spent || 0)+delta;
    }
    if (fight && e.u32b>0) {
      const i=slot===1?index.health:slot===3?index.stamina:index.mana;
      fight.v[i]+=thousandths(delta,e.u32b);
    }
  }
  function event(e) {
    if (e.kind===K.OBJECT_APPRAISED) return answer(e.u32);
    const slot=pools.get(e.kind);
    if (slot) return vital(e,slot);
    if (e.kind!==K.COMBAT_EVENT && e.kind!==K.CHAT_RECEIVED && e.kind!==K.USE_FAILED) return;
    const mode=modeOf(h.GetCurrentCombatMode?.()) || modeOf(combat.mode);
    const a=combatSignal(e,mode);
    if (!a) return;
    const actor=a.label && names.get(a.label);
    const matched=actor && actor.at<=c.now && c.now-actor.at<=1100;
    if (matched && a.dir==="in" && a.mode==="physical") a.mode=observedStance(h,actor.guid);
    if (a.dir==="in") {
      if (recent.length===8) recent.shift();
      recent.push({at:c.now,mode:a.mode,outcome:a.outcome,...(a.damage>0 && {damage:a.damage}),
        ...(a.critical && {critical:true}),...(matched && {
          locked:actor.guid===combat.locked})});
    }
    // Damage and the health update can arrive in either order. Prefer the
    // explicit preceding health of a matching vital loss within this tick.
    let prior=hp;
    if (a.dir==="in" && a.outcome==="hit") {
      if (a.damage>0) impact=c.now;
      if (fight) {
        fight.hit=true;
        // Count the whole exchange even when a second attacker cannot
        // be matched. Do not charge its damage to the selected opponent.
        fight.incoming=(fight.incoming || 0)+a.damage;
      }
      if (debit?.at===c.now && debit.damage===a.damage) prior=debit.prior;
      debit=undefined;
    }
    countResult(db,a,prior,max,c.now);
    if (flight && a.dir==="in") follow(a,matched && actor,prior);
    if (matched && a.dir==="in") onAttack?.(a,actor,max);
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
      observeSource(fight,a,prior);
      riskSample(fight,a,max);
      if (a.outcome!=="hit") fight.lastDefence=c.now;
      v[index[a.mode]]++;
      if (a.outcome==="hit") {
        v[index.received]++; v[index.taken]+=a.damage;
        if (a.damage>0 && a.mode!=="physical") (fight.struck ??= {})[a.mode]=c.now;
        if (a.damage>0 && a.damage>=(fight.peak || 0)) {
          fight.peak=a.damage;
          fight.peakAt=c.now;
        }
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
      c.weapons?.hit(fight,a);
      v[index.landed]++; v[index.damage]+=a.damage;
      if (a.damage>0) fight.lastDamage=c.now;
      if (a.critical) v[index.critical]++;
    } else if (a.outcome==="evade") v[index.evaded]++;
    else if (a.outcome==="resist") v[index.resisted]++;
    else if (a.outcome==="miss") v[index.missed]++;
  }
  function finish(result) {
    if (result==="retreats" || result==="deaths") db.setback=c.now;
    if (result==="deaths") escaped(false);
    const f=fight;
    fight=undefined;
    if (!f?.mode || !f.wcid || !(f.level>0)) return;
    // A nearby opponent does not establish who caused a later loss.
    if (f.waiting && result!=="wins") result="lost";
    const v=f.v;
    v[index.bouts]=1;
    v[index[result]]=1;
    v[index.ms]=Math.max(500,c.now-f.at);
    // A vital loss is a cost incurred during the fight even when the
    // attacker was ambiguous. It is never counted as an attributed hit.
    v[index.health]=Math.max(v[index.health],thousandths(f.hp-hp,f.max),
      thousandths(v[index.taken],f.max));
    if (v[index.health]>=450) {
      v[index.danger]=1;
      db.setback=c.now;
    }
    // A winning type can still have one unreachable individual nearby.
    // Remember only this room and vantage point for a short time.
    attempts.delete(f.guid);
    const pose=h.snap?.pose;
    if (result==="lost" && !f.hit && quiet(v) && isEnvCellId(f.cell) && isEnvCellId(pose?.objCellId)) {
      if (attempts.size>=16) attempts.delete(attempts.keys().next().value);
      attempts.set(f.guid,{wcid:f.wcid,cell:f.cell,from:pose.objCellId,x:pose.x,y:pose.y,z:pose.z,at:c.now});
    }
    const key=keyOf(f.wcid,f.mode);
    if (!db.profiles[key] && Object.keys(db.profiles).length>=PROFILE_LIMIT) {
      let oldest;
      for (const id in db.profiles)
        if (!oldest || db.profiles[id].at<db.profiles[oldest].at) oldest=id;
      delete db.profiles[oldest];
    }
    const row=update(db.profiles,key,c.now,f.level,f.enemy,f);
    const base=update(db.baselines,f.mode,c.now,f.level,0,f);
    c.weapons?.finish(f,result,row,base);
    // Keep just one extra vector when the broader record predates
    // this level. It shares neither totals nor risk estimates.
    const local=row.level===f.level ? row : update(row,"current",c.now,f.level,f.enemy,f,true);
    if (local===row && row.current) delete row.current;
    const group=inCompany(row,f,c.now);
    // A quiet loss of the lock, an evade, or a hit in another channel
    // cannot renew a warning about a previous damaging withdrawal.
    if (result==="retreats" && f.struck && !f.switched && local.enemy>0)
      Object.assign(local.withdrewAt ??= {},f.struck);
    // Without a level reading, keep the cost of breaking off separate
    // from measured withdrawals. A known type cannot fill in the level.
    if (row.enemy || result==="wins" || result==="deaths") delete row.unreadHit;
    else if (result==="retreats" && f.struck && !f.switched) {
      const known=m.types?.[f.wcid];
      if (known?.level>0 && !known.variable && known.at>=0 && known.at<=f.at && c.now-known.at<86400000)
        Object.assign(row.unreadHit ??= {},f.struck);
    }
    if (result==="wins" || result==="deaths") {
      delete row.withdrewAt;
      if (local!==row) delete local.withdrewAt;
    }
    if (result==="retreats") flight={at:c.now,row,base,guid:f.guid,wcid:f.wcid,
      mixed:f.group!==1 || !f.guid || !(max>0 && hp>0 && hp<=max && max===f.max),
      peak:f.peak,peakAt:f.peakAt,max,hp,low:hp,previous:hp,spent:0,
      received:0,taken:0,top:0,defended:0};
    db.bouts++;
    const sample=!f.switched && f.group===1 && f.sample?.parts[1]===f.enemy &&
      (v[index.landed] || v[index.evaded] || v[index.resisted] || v[index.missed] || v[index.terrain]) ?
      f.sample : undefined;
    if (sample && result!=="wins") c.investment?.battle(sample,0,v[index.ms]);
    if (result==="wins") lastWin={row,local,base,group,sample,at:c.now,wcid:f.wcid,ms:v[index.ms],walk:f.walk,
      measured:f.enemy>0 && f.enemy===row.enemy};
  }
  // Moving out of reach is not the end of an exchange. Keep the
  // pursuit separate from the attack and from simultaneous pressure.
  function observeHealth() {
    if (!flight) return;
    if (max!==flight.max || !(hp>=0 && hp<=max)) {
      flight.mixed=true;
      flight.unstable=true;
    }
    else {
      if (hp<flight.previous) {
        flight.spent+=flight.previous-hp;
        flight.lossAt=c.now;
      }
      flight.previous=hp;
      flight.low=Math.min(flight.low,hp);
    }
  }
  function follow(a,actor,prior) {
    const f=flight;
    if (!actor || actor.guid!==f.guid || actor.wcid!==f.wcid || fight ||
        c.now<f.at || c.now-f.at>30000) {
      f.mixed=true;
      return;
    }
    if (a.outcome!=="hit") { f.defended++; return; }
    f.received++;
    f.taken+=a.damage;
    f.top=Math.max(f.top,a.damage);
    if (a.damage>0) {
      f.hitAt=c.now;
      if (a.damage>=(f.peak || 0)) { f.peak=a.damage; f.peakAt=c.now; }
      if (a.damage>=.35*prior && prior>0) f.burst=true;
    }
  }
  // Can a blow we just witnessed from the same pursuer put us
  // straight into a critical state? Never forecast from a name alone.
  function repeatThreat(p) {
    const f=flight;
    return !!(f && !f.mixed && p?.at===c.now && p.guid===f.guid && p.wcid===f.wcid &&
      f.hitAt>f.at && f.hitAt<=c.now && c.now-f.hitAt<=1500 &&
      f.lossAt>f.at && f.lossAt<=c.now && c.now-f.lossAt<=1500 &&
      Math.abs(f.lossAt-f.hitAt)<=1000 && f.spent<=f.taken &&
      f.peakAt<=c.now && c.now-f.peakAt<=15000 && c.now-f.at<=30000 &&
      max===f.max && hp>0 && hp-f.peak<.35*max);
  }
  // During a crowded retreat, measure the character's own loss. A
  // matching damage event confirms pressure without identifying a foe.
  // Regeneration, a heal or a change of maximum breaks the comparison.
  function rapidLoss() {
    const f=flight;
    return !!(f && !f.unstable && max>0 && max===f.max && f.hp<=max && hp>0 &&
      f.spent===f.hp-hp && f.spent>=.25*max && c.now-f.at<=5000 &&
      impact>f.at && impact<=c.now && c.now-impact<=1500 &&
      f.lossAt>f.at && f.lossAt<=c.now && c.now-f.lossAt<=1500 &&
      Math.abs(impact-f.lossAt)<=1000);
  }
  function pursuit() {
    const f=flight;
    if (!f || !(c.now>=f.at && c.now-f.at<=30000 && f.hp>0 && f.max>=f.hp)) return;
    return {ms:c.now-f.at,start:f.hp,low:f.low,max:f.max,received:f.received,defended:f.defended,
      taken:f.taken,peak:f.top,...(f.burst && {burst:true}),...(f.mixed || f.spent>f.taken ? {mixed:true} : {})};
  }
  // Charge only this flight. An unexplained reset, transfer or a
  // timeout with no evidence of pursuit is censored.
  function escaped(clear) {
    const chase=pursuit();
    if (flight && c.now>=flight.at && c.now-flight.at<=30000) {
      escapeResult(flight.row,clear,chase);
      escapeResult(flight.base,clear,chase);
    }
    flight=undefined;
    return chase;
  }
  // The selector can briefly clear its lock between swings. Keep one
  // accounting interval only while the same measured opponent remains
  // alone in reach on consecutive surveys. Never request a new lock.
  function sameDefender(f,visible,mode) {
    if (!visible || !f.guid || !f.wcid || !f.mode || f.switched || f.group!==1 || !(f.enemy>0 && f.enemy<=1.2*f.level) ||
        f.level!==c.stats?.level || f.max!==max || !(hp>0) || mode && mode!==f.mode ||
        m.types?.[f.wcid]?.variable || m.pending && m.pending.kind!=="heal" || c.goal ||
        f.joins>=6 || !(c.now>=f.last && c.now-f.last<5000 && c.now-f.at<30000 &&
          c.now>=(f.survey ?? f.last) && c.now-(f.survey ?? f.last)<=1500) || !combat.underAttack() ||
        combat.locked && combat.locked!==f.guid || h.snap.pose?.cellResolved===false ||
        !isOutdoorCell(h.snap.pose?.objCellId) || !isOutdoorCell(f.cell)) return false;
    const p=visible.find(p=>p.guid===f.guid);
    if (!p || p.kind!=="creature" || p.wcid!==f.wcid || p.level!==f.enemy || p.at!==c.now ||
        !isOutdoorCell(p.objCellId) || p.cellResolved===false || !(p.distance>=0 && p.distance<6) ||
        visible.some(q=>q.kind==="creature" && q.guid!==p.guid && q.distance<=12)) return false;
    const label=h.TryGetObjectName?.(p.guid);
    return !!label && names.get(label.toLowerCase())===p && combat.recentAttacker(label);
  }
  function track(actor,group=1,visible) {
    const health=c.stats?.vitals?.[1];
    hp=health?.current; max=health?.max;
    observeHealth();
    if (flight && actor) flight.mixed=true;
    if (fight && hp<fight.hp) {
      fight.hit=true;
      fight.drop=Math.max(fight.drop || 0,fight.hp-hp);
    }
    const mode=actor || fight && visible ? modeOf(h.GetCurrentCombatMode?.()) || modeOf(combat.mode) : 0;
    if (fight && (!actor || fight.waiting || actor.guid!==fight.guid || actor.wcid!==fight.wcid)) {
      const same=!fight.split && sameDefender(fight,visible,mode);
      if (!actor) {
        fight.survey=c.now;
        if (!same) fight.split=true;
        if (c.now-fight.last<1800) return;
        if (same) {fight.waiting=true;return;}
      }
      if (same && fight.waiting && group===1 && actor?.guid===fight.guid && actor.wcid===fight.wcid) {
        fight.joins=(fight.joins || 0)+1;
        db.rejoined=(db.rejoined || 0)+1;
      } else if (c.now-fight.at>=2000) finish("lost");
      else fight=undefined;
    }
    if (!actor?.wcid || !(hp>0 && max>0)) return;
    if (!fight) {
      const s=c.stats?.vitals?.[3];
      fight={at:c.now,hp,max,wcid:actor.wcid,guid:actor.guid,level:c.stats?.level,
        stamina:s?.current,ceiling:s?.max,
        enemy:actor.level,mode,openingGroup:group,v:blank(),sample:c.investment?.weapon(actor,mode)};
      const g=c.goal, here=h.snap?.pose?.objCellId;
      if (direct(g) && g.moving && !g.timed && g.guid===actor.guid && g.wcid===actor.wcid &&
          g.level===actor.level && here && !isEnvCellId(here) && actor.objCellId && !isEnvCellId(actor.objCellId) &&
          c.now>g.start && c.now-g.start<=35000) {
        g.timed=true;
        fight.walk={distance:g.distance,delay:c.now-g.start};
      }
    }
    if (fight.survey!=null) {
      delete fight.waiting;
      delete fight.survey;
      delete fight.split;
    }
    fight.last=c.now;
    fight.group=Math.max(fight.group || 1,Math.min(16,group));
    fight.cell=actor.objCellId;
    if (actor.level) fight.enemy=actor.level;
    if (mode) {
      if (fight.mode && fight.mode!==mode) fight.switched=true;
      if (!fight.weapon && !fight.switched && mode===2) fight.weapon=c.weapons?.start(actor,mode);
      fight.mode=db.mode=mode;
    }
  }
  function kill(guid,count) {
    lastWin=undefined;
    if (fight?.waiting && (count!==1 || fight.guid!==guid || !(c.now>=fight.survey &&
        c.now-fight.survey<=1500 && c.now-fight.last<5000 && c.now-fight.at<30000))) {
      finish("lost");
      return;
    }
    if (count===1 && fight?.guid===guid) finish("wins");
    else fight=undefined;
    return lastWin?.wcid;
  }
  function award(e) {
    const win=lastWin;
    lastWin=undefined;
    if (!win || e.wcid!==win.wcid || c.now-win.at>2500 || !(e.gain>0)) return;
    db.paid++; db.xp+=e.gain;
    if (win.group) { win.group.paid++; win.group.xp+=e.gain; }
    if (win.measured) {
      win.row.paidMeasured=(win.row.paidMeasured || 0)+1;
      const local=win.local;
      if (local!==win.row) local.paidMeasured=(local.paidMeasured || 0)+1;
      if (local.level===c.stats?.level && local.enemy>=.8*local.level &&
          local.enemy<=1.2*local.level && !m.types?.[win.wcid]?.variable)
        win.base.peer={id:win.wcid,at:win.at};
    }
    if (win.measured && win.sample) c.investment?.battle(win.sample,e.gain,win.ms);
    timedWin(win,c.now);
    const rows=win.local===win.row ? [win.row,win.base] : [win.row,win.base,win.local];
    for (const {v} of rows) {
      v[index.paid]++; v[index.xp]+=e.gain; v[index.paidMs]+=win.ms;
    }
  }
  function score(actor) {
    const mode=modeOf(h.GetCurrentCombatMode?.()) || db.mode;
    const row=db.profiles[keyOf(actor.wcid,mode)], base=db.baselines[mode], level=c.stats?.level;
    if (!valid(row,c.now,level,actor.level) || !valid(base,c.now,level)) return 0;
    return advantage(row,base);
  }
  // An occasional supply stop has to pay for itself without spending
  // the very reserve we are looking for. Check all bouts in this style.
  function cheapWins(wcid,level,since) {
    const mode=modeOf(h.GetCurrentCombatMode?.()) || db.mode;
    const row=levelEncounter(db.profiles[keyOf(wcid,mode)],c.stats?.level),v=row?.v;
    return !!(mode && v && row.level===c.stats?.level && level>0 && row.enemy===level &&
      row.at>since && row.at<=c.now && v[index.bouts]>=3 && v[index.bouts]===v[index.wins] &&
      v[index.bouts]===v[index.paid] && !v[index.danger] && !v[index.health] &&
      !v[index.retreats] && !v[index.deaths] && !v[index.lost]);
  }
  // A recovery ceiling governs voluntary fights. A scout already
  // passing well outside combat range can use a separate margin.
  function passingMargin(p) {
    const enemy=p.level ?? p.estimate, level=c.stats?.level, known=m.types?.[p.wcid];
    if (!(level>0 && Number.isSafeInteger(enemy) && enemy>0 && enemy<=1.2*level &&
        known?.level===enemy && !known.variable)) return;
    for (const mode of [2,4,8]) {
      const row=db.profiles[keyOf(p.wcid,mode)];
      if (!row || c.now-row.at>=6*STALE) continue;
      const v=row.v;
      if (!(row.at<=c.now && row.enemy===enemy && v?.length===fields.length) ||
          v[index.retreats] || v[index.deaths] || v[index.lost] || v[index.danger] ||
          v[index.health]>100*v[index.bouts]) return;
    }
    const mode=modeOf(h.GetCurrentCombatMode?.()) || modeOf(combat.mode);
    if (p.level && mode && db.mode===mode && cheapWins(p.wcid,enemy,c.now-STALE)) return 30;
    return p.level && enemy<=level ? 36 : 42;
  }
  // A visible compass marker can give a free walk a direction. Price
  // only a familiar peer using the whole time spent fighting that type.
  // A level from another individual is never a combat appraisal.
  function paidPeer(wcid) {
    const mode=modeOf(h.GetCurrentCombatMode?.()) || modeOf(combat.mode);
    const level=c.stats?.level, seen=m.types?.[wcid];
    if (!(mode && level>0 && seen?.level>=.8*level && seen.level<=1.2*level && !seen.variable)) return false;
    const row=levelEncounter(db.profiles[keyOf(wcid,mode)],level), base=db.baselines[mode];
    if (!valid(row,c.now,level,seen.level) || !valid(base,c.now,level) ||
        row.enemy!==seen.level || row.level!==level || !(row.paidMeasured>=1)) return false;
    const r=encounterTotals(row), b=encounterTotals(base);
    return r.paid>=2 && 2*r.paid>=r.bouts && !r.retreats && !r.deaths && !r.danger &&
      r.health<=100*r.paid && r.effectiveContact>=.7 && b.paid>=4 && b.xp>0 && b.ms>0 && r.ms>0 &&
      r.xp/r.paid>=b.xp/b.paid && r.xp/r.ms>=b.xp/b.ms;
  }
  function withdrawals(actor,interrupted=false,age=STALE) {
    const mode=modeOf(h.GetCurrentCombatMode?.()) || db.mode;
    const row=levelEncounter(db.profiles[keyOf(actor.wcid,mode)],c.stats?.level);
    if (mode && valid(row,c.now,c.stats?.level,actor.level ?? actor.estimate,age) &&
        row.level===c.stats.level && row.v[index.retreats]>0 &&
        row.v[index.retreats]+(interrupted?row.v[index.lost]:0)===row.v[index.bouts] &&
        !row.v[index.wins] && !row.v[index.deaths] && !row.v[index.paid]) return row;
  }
  // A retreat alone says little about an opponent. Require a matched
  // hit of the same kind and no wins or interrupted locks in this record.
  function onlyRetreats(actor,channel) {
    const row=withdrawals(actor);
    return !!(row && c.now-row.at<1800000 && row.sources?.[channel]?.[0]>0);
  }
  // Only the decision to interrupt a walk can use this evidence.
  // A level gain can split several recent retreats across two rows.
  function unreadCost(actor,known,horizon,travelling) {
    const mode=modeOf(h.GetCurrentCombatMode?.()) || db.mode;
    const row=db.profiles[keyOf(actor.wcid,mode)], level=c.stats?.level;
    const pool=c.stats?.vitals?.[1]?.max;
    if (!(mode && pool>0 && row?.unreadHit && row.enemy===0 &&
        (row.level===level || row.level+1===level) && valid(row,c.now,level) &&
        known.at>=0 && c.now-known.at<86400000)) return;
    const v=row.v, retreats=v[index.retreats];
    if (v[index.wins] || v[index.deaths] || v[index.paid] ||
        retreats+v[index.lost]!==v[index.bouts] || !(posterior(0,retreats)?.upper<.4)) return;
    for (const kind in row.sources) {
      const at=row.unreadHit[kind];
      if (!(known.at<=at && at<=row.at && c.now-at<Math.min(2*horizon,STALE))) continue;
      const [hits,evades,resists,misses,damage]=row.sources[kind];
      if (hits>=4 && damage>=.75*pool && damage>=.15*pool*hits &&
          posterior(hits,hits+evades+resists+misses)?.lower>.5 && travelling()) return kind;
    }
  }
  // Rank comparisons reset as equipment and effects change. The time
  // needed to recover from several failed fights is still a cost when
  // the character is depleted. Use only hits matched during the lock.
  function retreatCost(actor,depleted,horizon,travelling) {
    const level=actor.level ?? actor.estimate, known=m.types?.[actor.wcid];
    if (!(level>0) || known?.level!==level || known.variable) return;
    if (travelling && !actor.level) {
      const cost=unreadCost(actor,known,horizon,travelling);
      if (cost) return cost;
    }
    const age=travelling?6*STALE:STALE;
    const row=withdrawals(actor,true,age), pool=c.stats?.vitals?.[1]?.max;
    if (!row || row.v[index.retreats]<2 || !(pool>0)) return;
    const uninterrupted=depleted && !row.v[index.lost] && fresh(row,c.now);
    for (const kind in row.sources) {
      const [hits,evades,resists,misses,damage]=row.sources[kind];
      if (!(hits>=3 && damage>=.15*pool*hits && damage*16>=pool*(hits+evades+resists+misses))) continue;
      if (uninterrupted && damage>=.5*pool) return kind;
      // At full reserves require a whole pool in attributed damage.
      // Interrupted locks cannot erase two costly retreats or stand in
      // for them. Older saves need a new hit during a failed fight.
      const at=row.withdrewAt?.[kind];
      // Four withdrawals with no win and a delivery responsible for
      // at least a pool and a half can outlast one review. Still date
      // the warning from the hit, never from a sighting or broken lock.
      const repeated=row.v[index.retreats]>=4 && hits>=6 && 2*damage>=3*pool;
      const limit=repeated ? Math.min(STALE,2*horizon) : horizon;
      if (!(row.enemy===level && damage>=pool && at>=0 && at<=row.at)) continue;
      if (c.now-at<limit) return kind;
      // Give up a detour only with strong evidence on both sides.
      // Lost locks supply no outcomes. Check the current travel bid
      // last, and never return the old profile to ordinary scoring.
      if (travelling && repeated && c.now-at<age &&
          posterior(0,row.v[index.retreats])?.upper<.25 &&
          posterior(hits,hits+evades+resists+misses)?.lower>.5 && travelling()) return kind;
    }
  }
  // Only compare already eligible, same-level alternatives close in the
  // existing ranking. Do not add a second XP bonus to the overall score.
  function compare(choices) {
    const first=choices[0], here=h.snap?.pose?.objCellId;
    // Legacy contact-ranked scores are not comparable to this timing
    // diagnostic. Never apply the old binary adjustment to a choice.
    if (!direct(first) || first.forecast || !here || isEnvCellId(here) || combat.locked || combat.underAttack?.()) return first;
    const mode=modeOf(h.GetCurrentCombatMode?.()) || db.mode;
    const base=db.baselines[mode], level=c.stats?.level;
    if (!valid(base,c.now,level) || !(base.timing?.n>=12)) return first;
    function duration(g) {
      const row=db.profiles[keyOf(g.wcid,mode)];
      if (!valid(row,c.now,level,g.level) || row.enemy!==g.level || m.types?.[g.wcid]?.variable ||
          m.places?.[g.key]?.streak || row.v[index.deaths] || row.v[index.retreats] || row.v[index.danger]) return;
      return estimate(base,row,g.distance,c.now);
    }
    const initial=duration(first);
    if (!initial) return first;
    let best=first, ratio=1, ms=initial, compared=0;
    for (let i=1;i<choices.length;i++) {
      const g=choices[i];
      if (g.kind!=="hunt" || g.objective || g.plan) break;
      if (!direct(g) || g.forecast || g.level!==first.level || g.guid===first.guid ||
          !(Math.abs(first.score-g.score)<=6) || (g.matchup || 0)<Math.min(0,first.matchup || 0)) continue;
      const other=duration(g);
      if (!other) continue;
      compared++;
      const rate=initial/other*2**(((g.payoff || 0)-(first.payoff || 0))/8);
      if (rate>=1.15 && rate>ratio) {best=g;ms=other;ratio=rate;}
    }
    // Record simultaneous alternatives. A more accurate duration on
    // successful walks alone does not establish higher realized XP.
    if (compared) first.timing={compared,ms,initial,gainPct:Math.round((ratio-1)*100),suggested:best!==first};
    return first;
  }
  // Several locks vanishing before any exchange are a reason to pause
  // optional attempts briefly. No label of danger or immunity follows.
  function silentAttempts(actor) {
    const p=attempts.get(actor.guid), here=h.snap?.pose;
    if (p && p.wcid===actor.wcid && p.cell===actor.objCellId && p.from===here?.objCellId &&
        c.now>=p.at && c.now-p.at<30000 &&
        Math.hypot(here.x-p.x,here.y-p.y,here.z-p.z)<6) return true;
    const mode=modeOf(h.GetCurrentCombatMode?.()) || db.mode;
    const row=db.profiles[keyOf(actor.wcid,mode)];
    if (!valid(row,c.now,c.stats?.level,actor.level) || actor.level && !row.enemy ||
        m.types?.[actor.wcid]?.variable) return false;
    const v=row.v, lost=v[index.lost];
    return lost>=3 && lost===v[index.bouts] && c.now-row.at<Math.min(120000,10000*lost) && quiet(v);
  }
  // Silence alone is weak evidence. A timeout may be local only after
  // several paid wins by this character in this mode without danger.
  function harmlessTimeout(actor) {
    const f=fight;
    if (!f?.mode || f.guid!==actor.guid || f.wcid!==actor.wcid || f.hit || f.v[index.health] ||
        !(hp>=f.hp && max===f.max && actor.level>0 && actor.level<f.level)) return false;
    const row=db.profiles[keyOf(f.wcid,f.mode)];
    if (!valid(row,c.now,f.level,actor.level)) return false;
    const r=metrics(row);
    return r.paid>=3 && !r.deaths && !r.danger && !r.retreats && r.health<=40*r.bouts;
  }
  // An unappraised defender can be making progress even when the
  // opponent's health bar is missing. Use only this uninterrupted lock.
  function exchangeStop(actor,start,finishing,onPace=false) {
    const f=fight;
    if (!f?.mode || f.wcid!==actor.wcid || f.guid!==actor.guid || f.at!==start ||
        f.last!==c.now) return "lock";
    if (f.hit || !(hp>=f.hp && max===f.max)) return "hit or health change";
    const v=f.v, landed=v[index.landed];
    const defended=v[index.dodged]+v[index.missesAgainst]+v[index.blockedMagic];
    if (!(landed>0 && v[index.damage]>0 && defended>0) || finishing && landed<3) return "few contacts";
    if (finishing && !(f.lastDamage<=c.now && c.now-f.lastDamage<5000)) return "strike gap";
    if (finishing!=="sustained") return;
    // A much stronger case is needed during recovery or without a
    // health reading. Require fresh replies on both sides of one lock.
    if (f.switched) return "style";
    if (!(f.lastDefence<=c.now)) return "reply gap";
    const missed=v[index.evaded]+v[index.missed]+v[index.resisted]+v[index.terrain]+v[index.fizzles];
    if (landed<8 || defended<6) return "few contacts";
    if (landed<3*missed) return "accuracy";
    // Keep the stricter opening test. With a corroborating health bar
    // allow roughly two intervals at this fight's measured cadence.
    const age=c.now-start;
    const strike=onPace ? Math.min(5000,Math.max(3500,2*age/landed)) : 3500;
    const reply=onPace ? Math.min(7500,Math.max(5000,2*age/defended)) : 5000;
    if (!(c.now-f.lastDamage<strike)) return "strike gap";
    if (!(c.now-f.lastDefence<reply)) return "reply gap";
  }
  // Estimate the remaining cost twice at the observed pace. Do not
  // price a change of style, actor or stamina pool across one lock.
  function finishReserve(actor,start,remaining) {
    const f=fight,s=c.stats?.vitals?.[3];
    if (!f?.mode || f.switched || f.guid!==actor?.guid || f.wcid!==actor.wcid ||
        f.at!==start || f.last!==c.now || !(s?.max>0 && s.max===f.ceiling &&
        f.stamina>0 && f.stamina<=s.max && s.current>0 && s.current<=s.max &&
        remaining>0 && remaining<=.5)) return;
    const spent=Math.max(f.v[index.stamina]/1000,(f.stamina-s.current)/s.max);
    if (spent>0) return s.current/s.max-2*remaining*spent;
  }
  // Use the greater of total health lost and incoming damage, including
  // unmatched hits. A recovery cannot erase earlier losses, and health
  // updates and combat messages can describe the same blow.
  function lockCost(actor,start) {
    const f=fight;
    if (!f?.mode || f.switched || f.guid!==actor?.guid || f.wcid!==actor.wcid || f.at!==start ||
        f.last!==c.now || !(max>0 && f.max===max)) return;
    return Math.max(f.incoming || 0,f.spent || 0,f.drop || 0,f.hp-hp)/max;
  }
  function trialCost(actor,start) {
    if (fight?.lastDamage>=start && fight.lastDamage<=c.now && c.now-fight.lastDamage<5000)
      return lockCost(actor,start);
  }
  // The incoming message can precede the first lock and its combat
  // mode. It describes our exposure only. Never assign that evade to
  // the new target or enter it in its history a second time.
  function defendedOpening() {
    const last=recent.at(-1);
    return !!(last && last.at<=c.now && c.now-last.at<=1500 && last.outcome==="evade" &&
      !(lastDrop && c.now-lastDrop.at<=6000) &&
      recent.every(p=>c.now-p.at>6000 || (p.mode==="physical" || p.mode==="melee") &&
        !p.damage && (p.outcome==="evade" || p.outcome==="miss")));
  }
  // Limit the reply to a single uninterrupted close exchange. Account
  // for damage and skill use even if a message lacked an actor name.
  function replyStop(actor,start) {
    const f=fight, age=c.now-start;
    if (!f || f.guid!==actor.guid || f.wcid!==actor.wcid || f.at!==start || f.last!==c.now ||
        f.switched || f.group!==1 || age<0 || !(max>0 && f.max===max)) return "lock";
    if (recent.some(p=>p.at>=start && (p.mode==="magic" || p.mode==="missile" || p.critical ||
        p.at>start && p.locked===false))) return "pressure";
    const spent=Math.max(f.incoming || 0,f.spent || 0,f.drop || 0,f.hp-hp)/max;
    if (!(spent<.12)) return "damage";
    const v=f.v, landed=v[index.landed];
    const failed=v[index.evaded]+v[index.missed]+v[index.resisted]+v[index.terrain]+v[index.fizzles];
    if (failed>=3 && failed>landed) return "contact";
    if (age<7000) return;
    if (!f.mode || !landed || !v[index.damage] || !(f.lastDamage>=start && c.now-f.lastDamage<5000))
      return "progress";
    if (age>=35000 || age>=16000 && !(landed>=4 && landed>=2*failed && spent<=.08 &&
        v[index.dodged]+v[index.missesAgainst]>=2)) return "duration";
  }
  function inexpensiveDefence(actor,start) {
    if (!(trialCost(actor,start)<=.05)) return false;
    const v=fight.v;
    return v[index.landed]>=4 && v[index.damage]>0 && v[index.health]<=50 &&
      v[index.dodged]+v[index.blockedMagic]+v[index.missesAgainst]>=2;
  }
  // A new swing elsewhere can make a defender lose its target. Allow
  // continuity only for the first few seconds of an inexpensive exchange.
  // Health updates and combat messages can describe the same damage.
  function steadyDefence(actor,start,others) {
    const f=fight;
    if (!f?.mode || f.switched || f.guid!==actor.guid || f.wcid!==actor.wcid || f.at!==start ||
        f.last!==c.now || !(c.now>=start && c.now-start<8000 && f.lastDamage>=start &&
          c.now>=f.lastDamage && c.now-f.lastDamage<2500 && max===f.max && max>0)) return false;
    const v=f.v;
    if (v[index.received]+v[index.dodged]+v[index.blockedMagic]+v[index.missesAgainst]<1 ||
        v[index.stamina]>200 || v[index.health]>40 ||
        Math.max(f.incoming || 0,f.drop || 0,f.hp-hp)>.04*max) return false;
    // Each other close opponent needs actual recent incoming experience
    // from this fighting style. One dangerous channel overrides the rest.
    for (const p of others) {
      const row=db.profiles[keyOf(p.wcid,f.mode)];
      if (!valid(row,c.now,f.level,p.level ?? p.estimate)) return false;
      const a=row.v;
      if (a[index.retreats] || a[index.deaths] || a[index.danger] ||
          a[index.health]>40*a[index.bouts]) return false;
      let seen=false;
      for (const mode in row.sources) {
        const [hits,evades,resists,misses,,,cost,n]=row.sources[mode];
        if (hits>n || cost>40*n) return false;
        if (hits+evades+resists+misses>0) seen=true;
      }
      if (!seen) return false;
    }
    return true;
  }
  // The character can see several swings go wide without identifying
  // which of several identical attackers swung. Use this only to hold
  // a current lock briefly. No individual earns a hit, miss or reward.
  function cleanDefence(actor,start,others,since) {
    const f=fight, now=c.now;
    if (lockCost(actor,start)!==0 || f.hit || f.v[index.stamina]>120 || hp!==max ||
        !(now>=start && now-start<6000 && since<=start && now-since<12000) ||
        lastDrop?.at>=since || impact>=since) return false;
    let n=0,first,last;
    for (const r of recent) {
      if (r.at<since || now-r.at>5000) continue;
      if (r.at>now || r.mode==="magic" || r.mode==="missile" ||
          r.outcome!=="evade" && r.outcome!=="miss") return false;
      first ??=r.at;last=r.at;n++;
    }
    if (n<3 || last-first<500 || now-last>1500) return false;
    for (const p of [actor,...others]) {
      const r=db.profiles[keyOf(p.wcid,f.mode)];
      if (!r || now-r.at>=STALE) continue;
      if (!valid(r,now,f.level,p.level ?? p.estimate) || !Array.isArray(r.v) ||
          !(r.v[index.bouts]>0) || r.v[index.danger] || r.v[index.deaths] ||
          r.v[index.retreats] || r.v[index.health]>100*r.v[index.bouts] || r.sources?.magic) return false;
    }
    return true;
  }
  // Summarize only the interrupted exchange, before finish folds it into
  // the longer history. No labels, actor identifiers or extra event stream.
  function exchange(actor,timing=false) {
    const f=fight;
    if (!f || !actor?.guid || actor.guid!==f.guid || actor.wcid!==f.wcid) return;
    const v=f.v;
    return {ms:c.now-f.at,mode:f.mode,measured:actor.level>0,
      ...(timing && f.lastDamage>=f.at && f.lastDamage<=c.now && {strikeMs:c.now-f.lastDamage}),
      ...(timing && f.lastDefence>=f.at && f.lastDefence<=c.now && {replyMs:c.now-f.lastDefence}),
      landed:v[index.landed],received:v[index.received],damage:v[index.damage],taken:v[index.taken],
      defended:v[index.dodged]+v[index.missesAgainst]+v[index.blockedMagic],
      failed:v[index.evaded]+v[index.missed]+v[index.resisted],
      terrain:v[index.terrain],fizzles:v[index.fizzles]};
  }
  return {begin,see,track,kill,award,finish,reset,event,score,compare,harmlessTimeout,silentAttempts,exchange,lastExchange,levelChange,escaped,
    checking,secondLook,measuredSize,sizeReport,exchangeStop,steadyDefence,cleanDefence,onlyRetreats,retreatCost,lockCost,trialCost,
    finishReserve,inexpensiveDefence,defendedOpening,replyStop,cheapWins,passingMargin,paidPeer,repeatThreat,rapidLoss,
    hitAfter:(at,age=3000)=>impact>at && c.now>=impact && c.now-impact<age,
    searchTiming:visit=>recordSearch(db,visit)};
}
