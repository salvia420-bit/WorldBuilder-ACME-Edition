import { tile } from "./planner.js";
import { currentEncounter, levelEncounter, metrics } from "./player_encounters.js";
import { dangerEstimate, uncertaintyCost, voluntaryRisk } from "./player_risk.js";
import { lossStudy, projectedLoss } from "./player_costs.js";
import { engagementRange } from "./player_policy.js";

// Rates always use played milliseconds. Keep travel, combat, loot,
// recovery, resupply and death intervals mutually exclusive. Expected
// future costs are quotes, never entries in the observed time ledger.
export const REVIEW_MS=1290000;
const HOUR=3600000;
const clamp=(x,lo=0,hi=1)=>Math.max(lo,Math.min(hi,x));
export const hourly=(xp,ms)=>Number.isFinite(xp) && xp>=0 && Number.isFinite(ms) && ms>0 ? xp*HOUR/ms : 0;
export const sustainable=({xp,travel=0,combat=0,loot=0,recovery=0,resupply=0,death=0})=>
  [travel,combat,loot,recovery,resupply,death].every(t=>t>=0) ?
    hourly(xp,travel+combat+loot+recovery+resupply+death) : 0;

// Count only XP matched to the player's own wins. A partial level is
// a lower bound. A last complete level supplies continuity at level-up.
// No XP table or fixed price for a kill is needed.
export function smallShare(db,level,now,reward) {
  const pace=db?.levelPace, start=pace?.start;
  if (!(level>0 && start?.level===level && start.at>=0 && start.at<=now && reward>0)) return false;
  const slow=(ms,paid,xp)=>ms>=3600000 && paid>=64 && Number.isFinite(xp) && xp>=200*reward;
  if (slow(now-start.at,db.paid-start.paid,db.xp-start.linkedXp)) return true;
  const last=pace.recent?.at(-1);
  return !!(last?.to===level && last.from===level-1 && slow(last.ms,last.paid,last.linkedXp));
}

// Keep above-average payments eligible even late in a long level.
// Use the same comparison for a single opponent and a destination.
export function modestPayment(m,now,reward) {
  const db=m.encounters;
  if (!(Number.isFinite(reward) && reward>0 && smallShare(db,m.level,now,reward))) return false;
  const {start,recent}=db.levelPace;
  const paid=db.paid-start.paid, xp=db.xp-start.linkedXp;
  if (paid>=64 && xp>0) return reward*paid<=xp;
  const last=recent?.at(-1);
  return !!(last?.to===m.level && last.paid>=64 && reward*last.paid<=last.linkedXp);
}

// Online bivariate Welford. The estimate is the ratio of totals. The
// variance of XP minus estimated XP/ms times elapsed includes covariance,
// so a long productive trip is not treated as a huge per-hour outlier.
export function measureRate(s,xp,ms) {
  if (!Number.isFinite(xp) || xp<0 || !Number.isFinite(ms) || ms<=0) return false;
  const n=s.n || 0, x=s.xp || 0, t=s.ms || 0;
  const dx=xp-(n?x/n:0), dt=ms-(n?t/n:0), w=n/(n+1);
  s.n=n+1;
  s.xp=x+xp;
  s.ms=t+ms;
  s.xx=(s.xx || 0)+dx*dx*w;
  s.tt=(s.tt || 0)+dt*dt*w;
  s.xt=(s.xt || 0)+dx*dt*w;
  return true;
}
export function rateEstimate(s) {
  if (!(s?.n>0 && s.ms>0)) return {rate:0,n:0};
  const {xp,ms,n,xx,xt,tt}=s, r=xp/ms;
  const spread=xx+r*r*tt;
  const residual=spread-2*r*xt;
  const variance=residual>8*Number.EPSILON*spread ? residual : 0;
  const se=n>1 ? HOUR*Math.sqrt(n*variance/(n-1))/ms : undefined;
  return {rate:r*HOUR,n,se};
}

// The current client discloses total XP, not the next threshold. When
// unavailable, estimate only from fully witnessed consecutive levels.
// An overdue estimate is evidence of pressure, never a fake level-up.
export function progression(m,rate,nextTotal) {
  const pace=m.encounters?.levelPace, start=pace?.start, last=pace?.recent?.at(-1);
  if (!(m.level>0 && start && start.level===m.level && start.at<=m.elapsed && start.xp<=m.lastXp &&
        last?.to===m.level && last.from===last.to-1 && last.xp>0 && last.ms>0)) return;
  const previous=pace.recent.at(-2);
  const growth=previous?.to===last.from && previous.xp>0 ?
    clamp(last.xp/previous.xp,1,2) : 1;
  const exact=Number.isSafeInteger(nextTotal) && nextTotal>m.lastXp;
  // Round only the reported forecast. Intermediate rounding would
  // change relative pace when the same rewards use different units.
  const cost=exact ? nextTotal-start.xp : last.xp*growth;
  const remaining=Math.max(0,cost-(m.lastXp-start.xp));
  const elapsed=m.elapsed-start.at;
  const projected=rate>0 && remaining>0 ? elapsed+remaining*HOUR/rate : undefined;
  const target=hourly(cost,last.ms);
  const pressure=clamp(Math.max(1-rate/target,(projected ?? elapsed)/last.ms-1));
  return {estimated:!exact,cost,remaining,elapsed,projected,target,pressure};
}

const empty=()=>({travel:0,combat:0,loot:0,recovery:0,resupply:0,death:0,ms:0,xp:0,linked:0,paid:0,deaths:0});
const reviewSlot=wall=>Math.floor((wall-180000)/REVIEW_MS);
const smooth=(old,value,weight)=>old==null ? value : old+(value-old)*weight;

export function activity({dead,combat,loot,supply,rest}) {
  return dead?"death":combat?"combat":loot?"loot":supply?"resupply":rest?"recovery":"travel";
}

// Discount old measurements using elapsed time, not the number of
// packets received. Zero-pay and interrupted walks still cost time.
function discount(s,xp,ms,horizon=REVIEW_MS) {
  const w=Math.exp(-ms/horizon);
  s.time=(s.time || 0)*w+ms;
  s.reward=(s.reward || 0)*w+xp;
}
const pace=s=>hourly(s?.reward,s?.time);
const learningWeight=(s,scale=60000)=>s?.time>0 ? s.time/(s.time+scale) : 0;

export function ambition(m,db) {
  const start=m.encounters?.levelPace?.start, prev=m.encounters?.levelPace?.recent?.at(-1);
  const current=start && start.level===m.level && m.elapsed-start.at>=60000 ?
    hourly(m.lastXp-start.xp,m.elapsed-start.at) : 0;
  const prior=prev && prev.to===m.level ? hourly(prev.xp,prev.ms) : 0;
  const recent=pace(db.recent);
  const rate=smooth(current || prior,recent,learningWeight(db.recent,120000));
  const progress=progression(m,rate);
  const benchmark=Math.max(rate,current,prior,progress?.target || 0,pace(db.trend));
  return {rate,benchmark,progress};
}

// Pressure is dimensionless. It expands the exploration bonus only.
// The separate survival test can always remove an optional opportunity.
export function curiosity({rate,benchmark,progress},state) {
  const {dry=0,familiar=0,trivial=0,threats=0,health=1,stock=0,vitae=0,local=0}=state;
  const slow=benchmark>0 ? clamp(1-rate/benchmark) : 0;
  const settled=benchmark>0 ? clamp(local/benchmark-1) : 0;
  const pressure=.15+.65*slow+.4*clamp(dry/180000)+.4*clamp(familiar)+
    .4*clamp(trivial)+.5*(progress?.pressure || 0);
  return pressure*(1-.85*settled)*clamp((health-.5)*2)*clamp(1-vitae/35)*
    (.35+.65*clamp(stock/6))/(1+Math.max(0,threats));
}

// Every option has its own clock. Keep conditional time and reward
// together, so ten fast failures cannot disappear behind one lucky win.
const walkKind=g=>g.kind==="scout" ? "scout" : g.kind==="revisit" ? "revisit" : "hunt";
const eligible=g=>g && ["hunt","revisit","scout"].includes(g.kind) &&
  g.objCellId && (g.objCellId&65535)<256 && Number.isFinite(g.distance) && g.distance>=0 &&
  !g.refuge && !g.objective && !g.contact && !g.interaction && !g.plan && !g.journey &&
  !g.returnPortal && !g.conserve && !g.enter && !g.relief && !g.challenge &&
  !g.departure && !g.forSupplies && !g.outing && !g.exposed && !g.skirt && !g.hazard && !g.crowded &&
  !g.closeGroup && !g.avoid && !g.narrow;

function exposures(m,g,when=m.elapsed) {
  const db=m.encounters, mode=db?.mode;
  const base=db?.baselines?.[mode], row=db?.profiles?.[g.wcid+"/"+mode];
  return {
    base:currentEncounter(base,when,m.level) ? metrics(base) : undefined,
    risk:row?.risk,
    row:g.wcid && !m.types?.[g.wcid]?.variable && currentEncounter(row,when,m.level,g.level || g.estimate) ?
      metrics(row) : undefined
  };
}

// Retain the approach and the cost of *all* fights in the denominator,
// including retreats and defeats. Payouts require linked receipts. Use
// the matching combat style as a weak prior for sparse observations.
export function fightQuote(g,base,row,ledger,walk,lossMs,delay,kit) {
  if (!(base?.paid>0 && base.bouts>=base.paid && base.xp>0 && base.ms>0)) return;
  const n=row?.bouts || 0, paid=row?.paid || 0;
  const pool=(sum,total)=>((sum || 0)+2*total/base.bouts)/(n+2);
  const combat=pool(row?.ms,base.ms);
  const chance=pool(paid,base.paid);
  const gain=((row?.xp || 0)+base.xp/base.paid)/(paid+1);
  const health=pool(row?.health,base.health)/1000;
  const stamina=pool(row?.stamina,base.stamina)/1000;
  const deaths=pool(row?.deaths,base.deaths);
  const cost=key=>ledger[key]/Math.max(1,ledger.paid);
  const xp=chance*gain;
  let healthMs=health*(delay?.health || 0);
  if (healthMs>0 && kit?.perUse>0 && kit.perPool>0) {
    // Include at least one whole treatment and keep a floor from
    // observed recovery overhead. Stamina may still be slower.
    healthMs=Math.min(healthMs,Math.max(kit.perUse,health*kit.perPool,chance*cost("recovery")));
  }
  const recovery=Math.max(healthMs,stamina*(delay?.stamina || 0),
    !delay?.health && !delay?.stamina ? chance*cost("recovery") : 0);
  const travel=g.distance<=engagementRange ? 0 : (g.distance-engagementRange)*walk;
  const expected={xp,travel,combat,loot:chance*cost("loot"),
    recovery,resupply:chance*cost("resupply"),death:deaths*lossMs};
  return {n,paid,expected,rate:sustainable(expected),deaths};
}

// Reconsider an apparently small payment only for the individual in
// view. A fight begins at the lock, so any remaining movement inside
// engagement range already belongs to the observed combat duration.
// A longer approach must pay for its extra walking. No location, name
// or absolute XP cutoff can qualify a match.
export function competitiveFight(m,g,state) {
  const db=m.economy, combat=m.encounters;
  const {now,walk,health,stamina,stock,group,mode,vitae}=state;
  const level=g.level || g.estimate, type=m.types?.[g.wcid];
  if (!(g.kind==="creature" && g.guid && g.wcid && level>0 && !type?.variable && type?.level===level &&
      g.distance>=0 && Number.isFinite(g.distance) && mode && mode===combat?.mode &&
      health>=.9 && stamina>=.75 && stock>=6 && group===1 && vitae<15 && vitae>=0 &&
      db?.ledger?.ms>=120000 && db.ledger.paid>=3) ||
      g.avoid || g.costly || g.hazard || m.lossAt!=null || m.discovery?.outing ||
      m.recentDeaths?.some(t=>now-t<600000)) return false;
  const approach=g.distance>engagementRange;
  if (approach && !(g.level>0 && walk>0 && Number.isFinite(walk))) return false;
  const record=combat.profiles?.[g.wcid+"/"+mode];
  const local=levelEncounter(record,m.level);
  if (!local || local!==record && local.enemy!==level) return false;
  // A rolling profile keeps its original level. Price only the matched
  // receipts at this level, while retaining every broader risk veto.
  const {base,row:history,risk}=exposures(m,g,now);
  if (!history || history.deaths || history.retreats || history.danger) return false;
  const row=local===record ? history : metrics(local);
  if (!(base?.paid>=3 && row?.paid>=3 && row.ms>0 && row.xp>0 && row.paid<=row.bouts) ||
      row.deaths || row.retreats || row.danger) return false;
  const exposure=dangerEstimate(risk,history,state);
  const conditions={...state,recent:now-record.at<REVIEW_MS};
  if (!voluntaryRisk(exposure,conditions)) return false;
  let cost=uncertaintyCost(exposure);
  if (row!==history) {
    const current=dangerEstimate(undefined,row,state);
    if (!voluntaryRisk(current,conditions)) return false;
    cost=Math.max(cost,uncertaintyCost(current));
  }
  const loss=projectedLoss(m);
  const quote=fightQuote(g,base,row,db.ledger,walk,loss,db.delay);
  if (!(quote?.rate>0)) return false;
  const plan=m.strategy?.plan;
  const alternative=plan?.start<=now && now-plan.start<REVIEW_MS && !plan.ended ? plan.value : 0;
  const target=Math.max(ambition(m,db).benchmark,alternative || 0);
  if (!(target>0)) return false;
  // With no other sampled type there is no independent style comparison.
  // A fast local fight must still clear the player's own progression
  // benchmark, with a larger margin for a short record.
  const usual=base.paid>=row.paid+3 ?
    fightQuote({distance:0},base,undefined,db.ledger,0,loss,db.delay)?.rate : 0;
  const value=quote.rate*(1-cost);
  return value>Math.max(usual,target*(1+1/Math.sqrt(row.paid)));
}

function observeChoice(db,a,at) {
  const ms=at-a.at;
  if (!(ms>0)) return;
  const s=db.options[a.kind] ??= {};
  measureRate(s,a.xp,ms);
  discount(s,a.xp,ms);
  if (a.site) {
    const sites=db.returns;
    if (!sites[a.site] && Object.keys(sites).length>=64) {
      let oldest;
      for (const key in sites) if (!oldest || sites[key].at<sites[oldest].at) oldest=key;
      delete sites[oldest];
    }
    const r=sites[a.site] ??= {};
    discount(r,a.xp,ms,180000);
    r.dry=a.xp>0 ? 0 : Math.min(16,(r.dry || 0)+1);
    r.at=at;
  }
}

// Compare like openings only. Never extrapolate the results of fighting
// a pair to a larger group. A little evidence can reduce an estimate
// sooner than it can raise one. The original safety quote stands.
function groupRecord(m,g,size) {
  if (!(g.level>0 && Number.isInteger(size) && size>=2 && size<=16)) return;
  const db=m.encounters, r=db?.profiles?.[g.wcid+"/"+db.mode]?.groups?.[Math.min(3,size)];
  if (r && r.level===m.level && r.start>=0 && r.start<=r.at && r.at<=m.elapsed &&
      m.elapsed-r.at<REVIEW_MS && m.elapsed-r.start<HOUR && r.size===size && r.peak>=size &&
      r.bouts>=3 && r.bouts<=32 && r.bouts>=r.paid && r.ms>=500*r.bouts &&
      r.paid>=0 && r.xp>=0 && r.health>=0 && r.stamina>=0 && r.deaths>=0) return r;
}

function decisionValue(g,m,db,state,goal,beta) {
  const kind=walkKind(g), s=db.options[kind];
  const typical=goal.rate || goal.benchmark;
  const prior=smooth(typical,pace(s),learningWeight(s));
  const scale=Math.max(goal.benchmark,prior);
  let n=s?.n || 0, estimate=prior, risk=0, novelty=1;
  if (kind==="hunt") {
    const {base,row,risk:history}=exposures(m,g);
    const group=state.groupAt ? state.groupAt(g) : state.group;
    const exposure=dangerEstimate(history,row,state.groupAt ? {...state,group} : state);
    const kit=group===1 && row?.paid>=2 && !row.deaths && !row.retreats && !row.danger &&
      db.delay?.health>0 && state.treatment?.();
    const loss=projectedLoss(m);
    const price=fightQuote(g,base,row,db.ledger,state.walk,loss,db.delay,kit);
    if (!price || !price.n) return;
    n=price.n;
    const weight=n/(n+3);
    let rate=price.rate;
    const same=groupRecord(m,g,group);
    if (same && rate>0) {
      const near=fightQuote(g,base,same,db.ledger,state.walk,loss,db.delay);
      const clean=group<=3 && same.peak===group && same.bouts===same.measured &&
        same.paid===same.bouts && same.health<=100*same.paid && !same.retreats && !same.deaths &&
        !same.lost && !same.danger && !row.danger && !row.deaths && !row.retreats;
      const change=clamp(near.rate/rate-1,-.5,clean ? .25 : 0);
      rate*=1+change*same.bouts/(same.bouts+6);
    }
    estimate=smooth(prior,rate,weight);
    const losses=(row.retreats+row.lost+row.deaths)/n;
    risk=estimate*clamp(losses+(row.danger || 0)/n+uncertaintyCost(exposure));
    novelty=.3;
  } else if (kind==="revisit") {
    const r=db.returns[tile(g)];
    const dry=r && m.elapsed>=r.at && m.elapsed-r.at<HOUR ? r.dry : 0;
    if (r && m.elapsed>=r.at && m.elapsed-r.at<HOUR)
      estimate=smooth(prior,pace(r),learningWeight(r,30000));
    // A recently productive block supplies a local prior for a new
    // free decision. The individual tile can still run dry first.
    if (state.intent?.mode==="hunt" && state.intent.block===(g.objCellId>>>16))
      estimate=smooth(estimate,state.intent.local,.35);
    estimate/=1+dry;
    novelty=.2/(1+dry);
  } else {
    novelty=state.familiar>.5 ? 1 : .75;
    if (state.intent?.mode==="explore") {
      // First visits keep an independent exposure clock. This value
      // includes rewards earned outside a planner-issued hunt.
      estimate=smooth(estimate,state.intent.search,.5);
      novelty*=1+.4*state.intent.expansion;
    } else if (state.intent?.mode==="hunt" && state.intent.block===(g.objCellId>>>16))
      novelty*=.35;
  }
  // Uncertainty about the next area survives many previous scouting
  // decisions elsewhere. A well sampled arm alone is not a surveyed map.
  const empirical=s?.n>=3 ? Math.min(scale,rateEstimate(s).se) : 0;
  const uncertainty=novelty*Math.max(empirical,scale/Math.sqrt(1+Math.min(n,kind==="scout"?3:64)));
  return {kind,n,estimate,bonus:beta*uncertainty,risk,value:estimate+beta*uncertainty-risk};
}

// Only re-order a contiguous group of optional opportunities. A lock,
// retreat, signed-up journey, merchant, doorway or social task is a
// boundary. Ties retain local route scoring, including collision costs.
export function economical(choices,m,db,state) {
  if (!eligible(choices[0]) || !state.free || !(state.walk>0)) return choices;
  const goal=ambition(m,db);
  if (!(goal.benchmark>0)) return choices;
  const beta=curiosity(goal,state), rows=[];
  let kinds=0;
  for (const g of choices) {
    if (!eligible(g)) break;
    if (g.kind==="hunt" && !(g.level>0 || g.estimate>0)) break;
    const q=decisionValue(g,m,db,state,goal,beta);
    if (!q) break;
    if (!rows.length || g.kind!==rows[0].g.kind) kinds++;
    rows.push({g,q});
  }
  if (rows.length<2 || kinds===1 && rows[0].g.kind==="scout") return choices;
  rows.sort((a,b)=>b.q.value-a.q.value);
  const {g,q}=rows[0];
  g.economics={estimate:Math.round(q.estimate),bonus:Math.round(q.bonus),risk:Math.round(q.risk),
    value:Math.round(q.value),n:q.n,alternatives:rows.length-1,
    ...(state.intent && {plan:state.intent.mode}),
    ...(g!==choices[0] && {over:choices[0].kind})};
  return rows.map(r=>r.g).concat(choices.slice(rows.length));
}

export function economy(c) {
  const m=c.memory;
  const db=m.economy ??= {ledger:empty(),recent:{},trend:{},options:{},returns:{},delay:{}};
  const costs=lossStudy(c);
  if (db.productive==null && Number.isFinite(m.metrics?.lastXpMs)) db.productive=m.metrics.lastXpMs;
  let active, at=m.elapsed, last, phase, close, linked=0, payments=0;
  function end() {
    if (active) observeChoice(db,active,c.now);
    active=undefined;
  }
  function selected(g,free) {
    end();
    if (free && eligible(g)) active={kind:walkKind(g),at:c.now,xp:0,
      ...(g.kind==="revisit" && {site:tile(g)})};
  }
  function paid(e) {
    if (!(e?.gain>0 && e.wcid)) return;
    linked+=e.gain; payments++;
    if (active) active.xp+=e.gain;
  }
  function died() {
    costs.died();
    db.ledger.deaths++;
    if (db.window) db.window.deaths++;
    db.lossAt=c.now;
    end();
  }
  function review(wall) {
    if (!Number.isFinite(wall)) return;
    const slot=reviewSlot(wall);
    if (db.slot==null) db.slot=slot;
    if (slot<=db.slot) return;
    const d=db.window;
    if (d?.ms>0) {
      const plan=ambition(m,db);
      db.last={...d,closed:c.now,rate:Math.round(hourly(d.xp,d.ms)),linkedRate:Math.round(hourly(d.linked,d.ms)),
        projectedLossMs:projectedLoss(m),
        target:Math.round(plan.benchmark),pressure:Math.round(100*(plan.progress?.pressure || 0)),
        ...(plan.progress && {estimatedCost:Math.round(plan.progress.cost)}),
        ...(slot-db.slot>1 && {skipped:slot-db.slot-1})};
      c.emit("economy-review",db.last);
    }
    db.slot=slot;
    db.window=empty();
  }
  function tick(input) {
    const {continuous,wall,health,stamina}=input;
    const ms=c.now-at;
    const xp=continuous && last && m.lastXp>=last.xp ? m.lastXp-last.xp : 0;
    // The controller can stop an otherwise free walk to recover after
    // this clock samples its action. The wait is visible on the next
    // observation, and belongs to the interval just spent. Never charge
    // an additional tick on release or displace a higher priority owner.
    const step=phase==="travel" && continuous && input.waited ? "recovery" : phase || activity(input);
    if (payments || xp>0) {
      // A trickle of incidental XP counts as income but should not
      // repeatedly reset an empty search. A typical payment has to
      // be learned before making the distinction.
      const b=m.encounters;
      const reference=b?.paid>=12 && b.xp>0 ? b.xp/b.paid : 0;
      if (payments || xp>=reference || last && m.level>last.level) db.productive=c.now;
    }
    if (ms>0) {
      for (const d of [db.ledger,db.window ??= empty()]) {
        d.ms+=ms; d[step]+=ms; d.xp+=xp; d.linked+=linked; d.paid+=payments;
      }
      discount(db.recent,xp,ms,300000);
      discount(db.trend,xp,ms,3*REVIEW_MS);
      if (continuous && step==="recovery" && !input.combat && !input.treated && last && !last.treated) {
        if (!close) close={at,x:last.health,y:last.stamina};
        if (health<last.health) close.x=undefined;
        if (stamina<last.stamina) close.y=undefined;
        const dt=c.now-close.at;
        if (dt>=30000) {
          for (const [k,before,after] of [["health",close.x,health],["stamina",close.y,stamina]]) {
            // A full bar could have stopped regenerating at any point
            // during the wait. Its last point cannot price the whole bar.
            if (before>=0 && after>before && after<1) db.delay[k]=smooth(db.delay[k],dt/(after-before),.2);
          }
          close=undefined;
        }
      } else close=undefined;
    }
    if (payments && db.lossAt!=null) {
      if (c.now>db.lossAt) db.lossMs=smooth(db.lossMs,c.now-db.lossAt,.25);
      delete db.lossAt;
    }
    if (db.losses.open) costs.tick({ms,continuous,health,stamina,linked});
    at=c.now;
    last={health,stamina,xp:m.lastXp,level:m.level,treated:input.treated};
    phase=activity(input);
    linked=payments=0;
    review(wall);
  }
  function safe(g,state) {
    const db=m.encounters, row=db?.profiles?.[g.wcid+"/"+db.mode];
    // Recovery must not require a previous bout against every type.
    // A rested player can still face one close, freshly assessed weak
    // opponent. Never ignore an adverse or conflicting personal record.
    if (state.vitae>=35 && !row && !m.types?.[g.wcid]?.variable &&
        state.health>=.95 && state.group===1 && g.distance<=24 &&
        g.level>0 && g.level<=m.level*(1-state.vitae/100)) return true;
    if (!row || m.types?.[g.wcid]?.variable || !currentEncounter(row,c.now,m.level,g.level || g.estimate))
      return voluntaryRisk(undefined,state);
    return voluntaryRisk(dangerEstimate(row.risk,metrics(row),state),{...state,
      recent:row.level===m.level && c.now-row.at<REVIEW_MS});
  }
  // A reserve can inform the price of an already available choice.
  // Do not offer it to challenge, safety or low-payment exceptions.
  // Inspect the pack at most once per comparison and only on demand.
  function pricing(state) {
    if (!(c.measuredReserve && state.health>=.9 && state.vitae===0 && state.stock>=6 &&
        m.lossAt==null && !m.recentDeaths?.some(t=>c.now-t<600000))) return state;
    let price;
    return {...state,treatment:()=>{
      if (price==null) {
        const r=c.measuredReserve();
        price=r?.charges<=state.stock && r.recovery || false;
      }
      return price;
    }};
  }
  // The combat loop can choose before the route planner. All live
  // candidates must already be allowed, observed and comparable.
  function prefer(pulls,state) {
    if (!(state.walk>0 && pulls.length>=2)) return;
    state=pricing(state);
    const goal=ambition(m,db);
    let best,top=0,next=0;
    for (const p of pulls) {
      if (!p.guid || !p.wcid || !(p.level>0 || p.estimate>0)) return;
      const q=decisionValue(p,m,db,state,goal,0);
      if (!(q?.n>=2)) return;
      if (q.value>top) {next=top;top=q.value;best=p.guid;}
      else next=Math.max(next,q.value);
    }
    if (best && top>1.05*next) return best;
  }
  return {selected,paid,died,end,tick,safe,prefer,costs,rank:(choices,state)=>economical(choices,m,db,pricing(state))};
}

// Milliseconds per metre of real movement. Discard transfers, time
// spent stationary and unreliable jumps across a session boundary.
export function walkingCost(track,now) {
  let time=0, metres=0;
  for (let i=track.length-1;i>0 && now-track[i].at<=120000;i--) {
    const a=track[i-1], b=track[i], dt=b.at-a.at;
    const d=Math.hypot(b.xy[0]-a.xy[0],b.xy[1]-a.xy[1]);
    if (dt>0 && dt<=15000 && d>0 && d<=60) {time+=dt;metres+=d;}
  }
  if (time>=15000 && metres>0) return time/metres;
}

// A low XP rate belongs in the strategy review. A client refresh is
// useful only after a full interval without real progress. Kernel and
// renderer watchdogs stay independent.
export function stalledReview(m,review,quiet) {
  if (!review || !quiet || m.pending || m.recoveringSince!=null || m.lossAt!=null ||
      m.discovery?.outing || review.skipped || review.xp || review.paid || review.deaths ||
      review.combat>0 || review.resupply>0 || review.loot>0 || review.recovery>0 ||
      !(review.ms>=REVIEW_MS*.95 && m.elapsed>=REVIEW_MS &&
        review.closed<=m.elapsed && m.elapsed-review.closed<=15000)) return false;
  const last=Math.max(m.progress || 0,m.lastRefresh || 0,m.discovery?.blocks?.last || 0);
  return m.elapsed-last>=REVIEW_MS;
}
