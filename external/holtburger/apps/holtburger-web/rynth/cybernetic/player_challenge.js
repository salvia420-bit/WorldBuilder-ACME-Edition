// An opponent's displayed level is an initial caution signal. Only
// recent results from the character's current fighting style let it
// attempt a harder fight. No information about unseen opponents.
import { currentEncounter, encounterTotals, levelEncounter, metrics, roomToExplore } from "./player_encounters.js";
import { ambition, fightQuote, REVIEW_MS, sustainable } from "./player_economy.js";
import { projectedLoss } from "./player_costs.js";
import { dangerEstimate, impactTail, posterior, voluntaryRisk } from "./player_risk.js";

const clamp=x=>Math.max(0,Math.min(1,x));
export const trialCeiling=level=>Math.floor(2.5*level);
const safe=r=>r.paid>=3 && r.wins>=.9*r.bouts && !r.retreats && !r.deaths &&
  !r.danger && r.health<=50*r.bouts && r.landed>=3 && r.effectiveContact>=.7;

// A lost lock need not be a defeat. Still charge all its health and
// count it against the fraction of fights that actually paid. Check
// every current peer, including the ones the player now avoids.
function peerStep(m,now,mode,level,base) {
  const db=m.encounters, peer=db.baselines[mode].peer;
  if (!(peer?.at>0 && now>=peer.at && now-peer.at<REVIEW_MS && m.vitae===0 &&
      base.paid>0 && base.xp>0 && base.effectiveContact>=.75 && !base.deaths && base.danger*8<=base.bouts &&
      base.health<=100*base.bouts) || db.setback!=null && now-db.setback<120000 ||
      m.cooldown?.challenge>now || m.cooldown?.peerTrial>now ||
      m.recentDeaths?.some(t=>now-t<REVIEW_MS)) return;
  let bouts=0, paid=0, measured=0, types=0, fresh=false, retreats=0, health=0;
  let landed=0, failed=0, defended=0, taken=0, lower=0, upper=0;
  for (const [key,profile] of Object.entries(db.profiles)) {
    const row=levelEncounter(profile,level);
    if (!(row && row.enemy>=.8*level && row.enemy<=1.2*level &&
        currentEncounter(row,now,level))) continue;
    const [id,style]=key.split("/").map(Number);
    if (mode!==style) continue;
    const known=m.types?.[id];
    if (known?.variable || known?.level && known.level!==row.enemy) continue;
    const r=encounterTotals(row);
    if (r.deaths || r.danger) return;
    bouts+=r.bouts;
    paid+=r.paid;
    if (row.paidMeasured>0 && row.paidMeasured<=r.paid) {
      measured+=row.paidMeasured;
      types++;
      if (id===peer.id && row.at>=peer.at) fresh=true;
      // A recently paid peer on either side supplies a scale for the
      // spacing of levels seen in play. An interrupted lock cannot
      // supply either endpoint, even when the pooled record is good.
      if (r.paid>=3 && r.paid===r.bouts && r.wins===r.bouts && r.health<=150*r.paid &&
          r.effectiveContact>=.7 && Number.isSafeInteger(row.enemy)) {
        if (row.enemy<level) lower=Math.max(lower,row.enemy);
        else upper=Math.max(upper,row.enemy);
      }
    }
    health+=r.health;
    retreats+=r.retreats;
    landed+=r.landed;
    failed+=r.evaded+r.resisted+r.missed+r.terrain+r.fizzles;
    defended+=r.dodged+r.missesAgainst+r.blockedMagic;
    taken+=r.received;
  }
  if (!(fresh && types>=2 && measured>=6 && paid>=12 && 2*paid>=bouts &&
      health<=100*paid && landed>=12 && defended>=8)) return;
  const resolved=posterior(paid,paid+retreats)?.lower;
  const contact=posterior(landed,landed+failed)?.lower;
  const defence=posterior(defended,defended+taken)?.lower;
  if (!(resolved>=.7 && contact>=.75 && defence>=.6)) return;
  const reserve=Math.min(resolved,contact,defence,1-health/(200*paid));
  const extra=Math.max(1,Math.round(.2*level*reserve));
  return {extra,lower,upper};
}

// The ordinary step can fall entirely between personally observed
// levels. Only compare the next measured level, at most one successful
// spacing away. Finding any nearer option closes the gap immediately.
function observedStep(m,now,start,step,base) {
  const {extra,lower,upper}=step;
  if (!lower || !upper || upper+extra<start || base.danger || base.retreats ||
      base.wins<.9*base.bouts || !m.types) return;
  const ceiling=Math.min(upper+(upper-lower),Math.floor(1.6*m.level));
  if (ceiling<=start+extra) return;
  let next=Infinity,count=0;
  for (const key in m.types) {
    const r=m.types[key];
    if (!r || r.variable || !Number.isSafeInteger(r.level) || r.level<=start ||
        r.level>ceiling || !(r.at>0 && r.at<=now && now-r.at<3600000)) continue;
    if (r.level<=start+extra) return;
    if (r.level<next) {next=r.level;count=0;}
    if (r.level===next) count++;
  }
  if (count>=2) return next;
}

export function challengeRange(m,now) {
  const db=m.encounters, level=m.level;
  if (!(level>0) || m.lossAt!=null || m.recentDeaths?.some(t=>now-t<600000) ||
      !currentEncounter(db?.baselines?.[db.mode],now,level)) return;
  const mode=db.mode, base=encounterTotals(db.baselines[mode]);
  const peerTrial=!roomToExplore(db,now,level);
  const peers=peerTrial && peerStep(m,now,mode,level,base);
  if (peerTrial && !peers) return;
  const start=Math.max(level+1,Math.floor(1.2*level));
  const observed=peers && observedStep(m,now,start,peers,base);
  const reserve=clamp(1-base.health/(40*base.bouts));
  const step=Math.max(1,Math.round(level*.2*reserve*base.effectiveContact));
  const run=m.discovery?.smaller;
  const looking=!!(m.discovery?.outing?.lowCost ||
    run?.lower>=10 && run.at<=now && now-run.at<90000);
  // One extra step after repeatedly outgrowing a field. Further growth
  // requires actual victories, contact, low losses and a worthwhile rate.
  let highest=start;
  const proven=new Set(), avoid=new Set(), paid=new Map(), wins=[];
  for (const [key,row] of Object.entries(db.profiles)) {
    const [id,style]=key.split("/").map(Number);
    if (observed && row.enemy===observed && currentEncounter(row,now,level,observed,6*3600000)) {
      const r=encounterTotals(row);
      if (r.deaths || r.danger || r.retreats || r.lost || r.health>150*r.bouts) avoid.add(id);
    }
    if (!currentEncounter(row,now,level) || m.types?.[id]?.variable) continue;
    const r=encounterTotals(row);
    if (r.retreats || r.deaths || r.danger || r.health>150*r.bouts) avoid.add(id);
    if (mode!==style || !(row.enemy>start)) continue;
    if (r.bouts>=2 && (!r.wins || r.lost>=r.bouts/2 || r.effectiveContact!=null && r.effectiveContact<.5))
      avoid.add(id);
    if (r.paid>=3 && r.xpPerSecond<base.xpPerSecond*.8 && r.xp/r.paid<=base.xp/base.paid)
      avoid.add(id);
    if (peerTrial) continue;
    if (row.paidMeasured && row.enemy<=trialCeiling(level) && r.wins===r.bouts && r.health<=50*r.bouts &&
        r.effectiveContact>=.7 && r.xpPerSecond>=base.xpPerSecond*.8) paid.set(id,row.enemy);
    if (row.paidMeasured>=3 && safe(r) && r.xpPerSecond>0 && r.xpPerSecond>=base.xpPerSecond*.8) wins.push([id,row.enemy]);
  }
  for (const [id,enemy] of wins) if (!avoid.has(id)) {
    proven.add(id);
    highest=Math.max(highest,enemy);
  }
  const limit=Math.min(trialCeiling(level),peerTrial ? start+peers.extra :
    Math.max(highest+step,start+step*(looking?2:1)));
  return {mode,start,limit,proven,avoid,paid,cooling:m.cooldown?.challenge>now,peerTrial,
    ...(observed && {observed})};
}

// A win ends a streak against smaller opponents. Its own type remains
// eligible at exactly the measured level. One success cannot raise the
// limit for unrelated foes, and unproven trials are still paced.
export function canAssess(range,id,level) {
  return !!range && !range.avoid.has(id) && (!range.cooling || range.proven.has(id)) &&
    level>range.start && (level<=range.limit || level===range.paid.get(id) || level===range.observed);
}

export function challengeFor(range,p,m) {
  if (!range || !p.wcid || !p.guid || p.avoid || m.types?.[p.wcid]?.variable ||
      !Number.isInteger(p.level) || !canAssess(range,p.wcid,p.level)) return;
  const observed=range.peerTrial && range.observed===p.level;
  if (observed && m.types?.[p.wcid]?.level!==p.level) return;
  return {level:p.level,mode:range.mode,limit:Math.max(p.level,range.limit),proven:range.proven.has(p.wcid),
    ...(range.peerTrial && {peerTrial:true}),...(observed && {observedStep:true})};
}

// A penalty can leave almost no opponents between the recovery limit
// and familiar low returns. Test one previously successful match at or
// below the player's own level. This never raises the general ceiling
// or refreshes an old profile. A new exchange writes its own record.
export function recoveryChallenge(m,p,state) {
  return recoveryQuote(m,p,state,p.level);
}
// Before a direct reading, the only question is whether another
// appraisal would be useful. Never return a target or a quoted level.
export function recoveryInquiry(m,p,state) {
  return !p.level && !!recoveryQuote(m,p,state,p.estimate);
}
function recoveryQuote(m,p,state,enemy) {
  const {now,mode,vitae,health,stamina,stock,walk}=state;
  const db=m.encounters, e=m.economy, level=m.level, id=p.wcid;
  const last=Math.max(e?.productive ?? 0,m.strategy?.lastPaid ?? 0);
  if (!(Number.isSafeInteger(vitae) && m.vitae===vitae && vitae>0 && vitae<15 &&
      health>=.98 && health<=1 && stamina>=.9 && stamina<=1 && stock>=6 &&
      db?.mode===mode && [2,4,8].includes(mode) && id && p.guid && p.kind==="creature" &&
      Number.isSafeInteger(enemy) && Number.isSafeInteger(level) &&
      enemy<=level && enemy>level*(1-vitae/100) && p.distance>0 && p.distance<=60 &&
      m.types?.[id]?.level===enemy && !m.types[id].variable && walk>0 &&
      last>0 && now-last>=300000 && e?.ledger?.paid>0 && e.ledger.ms>=300000) ||
      m.cooldown?.recoveryTrial>now || m.cooldown?.challenge>now || m.lossAt!=null ||
      m.discovery?.outing || m.recentDeaths?.some(t=>now-t<REVIEW_MS) || p.avoid || p.costly) return;
  const row=db.profiles?.[id+"/"+mode], half=6*3600000;
  if (!(row?.at>=0 && row.at<=now && now-row.at<2*half && row.level===level &&
      row.enemy===enemy && row.paidMeasured>0)) return;
  for (const style of [2,4,8]) {
    const other=db.profiles[id+"/"+style];
    if (!other || other===row || now-other.at>=2*half) continue;
    const r=metrics(other);
    if (!r || r.retreats || r.deaths || r.lost || r.danger) return;
  }
  const r=metrics(row), weight=Math.pow(.5,(now-row.at)/half);
  if (!r || !safe(r) || r.paid!==r.wins || r.bouts!==r.wins+r.lost ||
      !Number.isSafeInteger(r.lost) || r.lost<0 ||
      !(r.bouts*weight>=3 && r.xp>0 && r.paidMs>0 && r.ms>=r.paidMs)) return;
  const risk=dangerEstimate(row.risk,r,{health,group:1});
  if (!risk?.known || !voluntaryRisk(risk,{health,vitae,stock,group:1,recent:true}) ||
      !(risk.exposure*weight>=8 && risk.outgoing?.n>0 &&
        posterior(r.landed*weight,risk.outgoing.n*weight)?.lower>=.7)) return;
  let burden=0, spike=0, attempts=0, hits=0;
  for (const [kind,src] of Object.entries(r.incoming)) {
    if (!risk.incoming[kind] || src.samples!==src.hits) return;
    const hit=posterior(src.hits*weight,src.seen*weight);
    if (!hit || !src.hits && hit.upper>.1) return;
    attempts+=src.seen;
    hits+=src.hits;
    if (!src.hits) continue;
    if (!(src.meanPressure>0)) return;
    const cost=row.risk?.[kind]?.cost;
    // Older records contain only the sum. Allow for all of that
    // pressure arriving at once if there is no complete impact tail.
    const peak=cost?.n>=src.hits ? impactTail(cost,1) : src.meanPressure*src.hits;
    if (!(peak>0)) return;
    spike=Math.max(spike,peak);
    burden+=src.seen/r.bouts*hit.upper*src.meanPressure;
  }
  const danger=(Math.max(burden,risk.safety)+spike)/(1-vitae/100);
  if (hits!==r.received || attempts!==r.received+r.dodged+r.missesAgainst+r.blockedMagic ||
      !(attempts*weight>=8 && danger<.3*health)) return;
  // An unconfirmed lock still costs time and lowers the chance of a
  // payment. Price death separately only when the entire matched
  // history, even combined, cost less health than one early stop.
  const loss=projectedLoss(m), chance=posterior(r.paid*weight,r.bouts*weight).lower;
  // Only resolved outcomes support the estimate of survival.
  const casualty=posterior(r.deaths*weight,(r.paid+r.deaths)*weight);
  // Health is in thousandths of a pool. Ten percent of the remaining
  // pool is (100 - vitae) thousandths, before current health scaling.
  const measured=chance>=.7 && casualty?.upper<.1 && danger<.1*health &&
    r.health>=0 && r.health<health*(100-vitae) && stock>=12 &&
    Number.isSafeInteger(row.paidMeasured) && row.paidMeasured<=r.paid && row.paidMeasured*weight>=3;
  if ((r.lost && !measured) || (p.distance>48 && (!measured || p.distance*walk>12000))) return;
  const quote=fightQuote(p,r,undefined,e.ledger,walk,loss,e.delay);
  if (!quote || !(loss>0 && chance>0)) return;
  const expected=quote.expected;
  // The quote already discounts XP for unpaid bouts. Replace that
  // fraction by its lower estimate once, keeping all observed costs.
  const rate=sustainable({...expected,xp:expected.xp*chance*r.bouts/r.paid,
    death:(measured?casualty.mean:1-chance)*loss});
  const alternative=Math.max(ambition(m,e).rate,m.strategy?.plan?.value || 0);
  if (!(alternative>0 && rate>1.2*alternative)) return;
  return {level:enemy,mode,limit:enemy,proven:false,recovery:vitae,rate:Math.round(rate),
    ...(measured && {paid:r.paid,lost:r.lost})};
}

// Test the particular target that was assessed, never a lookalike.
// A new opponent, serious loss or repeated failures end the trial early.
export function sameChallenge(g,p) {
  return !!(g?.challenge && p && g.guid===p.guid && g.wcid===p.wcid &&
    p.level===g.challenge.level && p.level<=g.challenge.limit && !p.avoid);
}

export function stopChallenge(g,p,hp,stamina,elapsed,exchange,company,cost) {
  if (!sameChallenge(g,p)) return "identity";
  if (company) return "company";
  if (g.challenge.recovery && (hp<.9 || g.startHp-hp>=.1 || stamina<.65)) return "reserves";
  if (hp<.8 || g.startHp-hp>=.18 || stamina<.5) return "reserves";
  if (exchange) {
    if (exchange.mode && exchange.mode!==g.challenge.mode) return "mode";
    const missed=exchange.failed+exchange.terrain+exchange.fizzles;
    if (missed>=3 && missed>2*exchange.landed) return "contact";
  }
  const bar=p.targetHp>0 && p.targetHp<=1;
  if (bar) {
    if (!(g.targetHp>0 && g.targetHp<=1)) g.targetHp=p.targetHp;
    if (p.targetHp<(g.low ?? g.targetHp)) {
      g.low=p.targetHp;
      g.lastFall=elapsed;
    }
  }
  const drop=bar ? g.targetHp-p.targetHp : 0;
  if (elapsed<=20000) {
    if (elapsed>=8000 && drop<.1 && !exchange?.landed) return "duration";
    return;
  }
  // Do not turn away solely because the trial clock elapsed while
  // the same isolated fight is making inexpensive, measured progress.
  if (g.challenge.recovery || !(cost>=0 && cost<=.1 && hp>=.9 && stamina>=.65 &&
      exchange?.mode===g.challenge.mode && exchange.measured && exchange.damage>0 &&
      exchange.landed>=4 && exchange.landed>=2*(exchange.failed+exchange.terrain+exchange.fizzles) &&
      exchange.defended>=2 && elapsed<35000)) return "duration";
  const noBar=p.targetHp===-1 && g.targetHp===-1;
  if (noBar) {
    if (exchange.landed<6 || exchange.damage<4*exchange.taken || elapsed>=26000) return "duration";
  } else if (!bar || !(drop>=.35 && p.targetHp<=.55 && p.targetHp===g.low &&
      elapsed-g.lastFall<5000)) return "duration";
  if (!g.trialUntil) {
    const remaining=noBar?0:elapsed*p.targetHp/drop;
    if (elapsed+remaining>35000 || cost*(1+remaining/elapsed)>=.18) return "duration";
    g.trialUntil=noBar?26000:Math.min(35000,elapsed+Math.max(3000,Math.ceil(remaining*1.25)));
  }
  if (elapsed>=g.trialUntil) return "duration";
}
