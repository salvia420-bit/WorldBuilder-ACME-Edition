// Only attributed attempts enter these summaries. An unobserved
// channel remains unknown, even after hundreds of other attacks.
const clamp=x=>Math.max(0,Math.min(1,x));
const deliveries=["melee","missile","magic"];

export function posterior(successes,total) {
  if (!(Number.isFinite(total) && total>=0 && successes>=0 && successes<=total)) return;
  // Jeffreys prior. Posterior standard deviation, not a claimed exact
  // credible interval. The upper estimate is for cautious decisions.
  const n=total+1, mean=(successes+.5)/n;
  const sd=Math.sqrt(mean*(1-mean)/(n+1));
  return {n:total,mean,sd,upper:clamp(mean+1.65*sd),lower:clamp(mean-1.65*sd)};
}

// Fractions of max health. Fixed upper bin edges preserve a conservative
// streaming tail even when the observed number of hits is small.
const bounds=[.01,.02,.04,.06,.08,.10,.13,.16,.20,.25,.32,.4,.5,.63,.8,1];
export function impactSample(s,damage,max) {
  if (!(Number.isFinite(damage) && damage>=0 && max>0 && Number.isFinite(max))) return;
  const value=clamp(damage/max), bucket=bounds.findIndex(edge=>value<=edge);
  const bins=s.bins ??= Array(bounds.length).fill(0);
  if (s.n>=128) {
    for (let i=0;i<bins.length;i++) bins[i]*=.5;
    s.n*=.5;s.m2*=.5;
  }
  const delta=value-(s.mean || 0);
  s.n=(s.n || 0)+1;
  s.mean=(s.mean || 0)+delta/s.n;
  s.m2=(s.m2 || 0)+delta*(value-s.mean);
  bins[bucket]++;
}
export function impactTail(s,p=.95) {
  if (!s?.n) return;
  let left=s.n*clamp(p);
  for (let i=0;i<bounds.length;i++) if ((left-=s.bins[i])<=0) return bounds[i];
  return 1;
}


// A bout holds deltas only until its attribution is confirmed. Merge
// into a bounded personal posterior, without a per-hit history.
export function riskSample(fight,a,max) {
  if (!deliveries.includes(a.mode) || a.outcome!=="hit" || !(a.damage>0)) return;
  const channels=fight.impacts ??= {};
  impactSample(channels[a.mode] ??= {},a.damage,max);
}
function combine(s,b) {
  if (!b?.n) return;
  const bins=s.bins ??= Array(bounds.length).fill(0);
  if (s.n>=128) {
    s.n*=.5;s.m2*=.5;
    for (let i=0;i<bins.length;i++) bins[i]*=.5;
  }
  const n=s.n || 0, delta=b.mean-(s.mean || 0), total=n+b.n;
  s.mean=(s.mean || 0)+delta*b.n/total;
  s.m2=(s.m2 || 0)+b.m2+delta*delta*n*b.n/total;
  s.n=total;
  for (let i=0;i<bins.length;i++) bins[i]+=b.bins[i];
}
function count(s,hit,n) {
  if (s.n>=256) {s.n*=.5;s.hit*=.5;}
  s.n=(s.n || 0)+n;
  s.hit=(s.hit || 0)+hit;
}
export function learnRisk(row,fight) {
  const r=row.risk ??= {};
  const n=r.bouts || 0;
  r.bouts=n+1;
  r.group=(r.group || 0)+((fight.group || 1)-(r.group || 0))/Math.min(n+1,32);
  for (const mode of deliveries) {
    const channel=fight.sources?.[mode];
    if (!channel) continue;
    const [hits,evades,resists,misses]=channel;
    const s=r[mode] ??= {};
    count(s,hits,hits+evades+resists+misses);
    const b=fight.impacts?.[mode];
    if (b) combine(s.cost ??= {},b);
  }
}
export function escapeResult(row,clear,chase) {
  if (!row || typeof clear!=="boolean") return;
  const r=row.risk ??= {};
  count(r.escape ??= {},Number(clear),1);
  // A successful escape can still have cost a dangerous hit. One
  // sample per observed retreat, independent of how many blows landed.
  if (chase && !chase.mixed && chase.ms>0 && chase.ms<=30000 && chase.start>0 &&
      chase.start<=chase.max && chase.low>=0 && chase.start-chase.low<=chase.taken)
    count(r.pursuit ??= {},Number(!!chase.burst),1);
}

// Predict a short exchange. Attack counts come from the character's
// observed exposure per encounter. The forecast distinguishes likely
// attrition from the upper tail of a burst at current health.
export function dangerEstimate(risk,summary,{health=1,group=1}={}) {
  if (!summary?.bouts || !(health>0)) return;
  const {landed,evaded,resisted,missed,terrain,fizzles}=summary;
  const outgoing=posterior(landed,landed+evaded+resisted+missed+terrain+fizzles);
  const escape=risk?.escape && posterior(risk.escape.hit,risk.escape.n);
  const pursuit=risk?.pursuit && posterior(risk.pursuit.hit,risk.pursuit.n);
  const incoming={};
  let exposure=0,mean=0,variance=0,peak=0,uncertain=0;
  for (const mode of deliveries) {
    const src=summary.incoming?.[mode], prior=risk?.[mode];
    if (!src?.seen && !prior?.n) continue;
    const p=prior?.n>=src?.seen || !src?.seen ? posterior(prior.hit,prior.n) : posterior(src.hits,src.seen);
    const tries=(src?.seen || 0)/summary.bouts;
    const cost=prior?.cost;
    const avg=cost?.n ? cost.mean : src?.meanPressure;
    const tail=impactTail(cost) ?? avg;
    incoming[mode]={...p,avg,tail,tries};
    exposure+=p.n;
    uncertain=Math.max(uncertain,p.upper-p.mean);
    if (!(avg>0)) continue;
    const shots=tries*Math.max(1,group);
    mean+=shots*p.mean*avg;
    const v=cost?.n>1 ? cost.m2/(cost.n-1) : 0;
    variance+=shots*(p.mean*v+p.mean*(1-p.mean)*avg*avg);
    peak=Math.max(peak,tail);
  }
  const predicted=mean/health;
  const safety=(mean+1.65*Math.sqrt(variance))/health;
  const clean=summary.bouts>summary.retreats+summary.deaths+summary.lost;
  // Repeated clean paid wins are useful even when the client cannot
  // classify the incoming physical delivery. Never invent its channel.
  const proven=summary.paid>=3 && summary.paid===summary.bouts && summary.wins===summary.bouts &&
    !summary.health && !summary.danger && !summary.received;
  const casualty=posterior(summary.deaths,summary.bouts);
  const setbacks=posterior(summary.retreats+summary.deaths,summary.bouts);
  const heavy=posterior(summary.danger,summary.bouts);
  return {outgoing,escape,pursuit,incoming,casualty,setbacks,heavy,group:risk?.group,exposure,predicted,safety,uncertain,
    spike:peak/health,known:!!(exposure && clean || proven)};
}

// Safety is independent of the offered XP. At a severe penalty a clean
// history can still support a familiar, low-cost way to regain strength.
// This is for voluntary pulls only. Never veto an immediate defence.
export function voluntaryRisk(risk,state) {
  const {health=1,vitae=0,stock=0,group=1}=state;
  if (vitae>=35 && (!risk?.known || risk.casualty.n<3 || stock<1 && health<.95 ||
      group>1 || risk.safety>.35 || risk.spike>.4 || risk.uncertain>.22 || risk.casualty.mean>.15)) return false;
  if (!risk || risk.exposure<3) return true;
  // A few paid wins can coexist with frequent withdrawals. While
  // weakened, pause new pulls for one review when both interruption
  // and large losses are established and one more observed hard hit
  // on top of ordinary attrition would reach the retreat threshold.
  const ready=health>=.95 && stock>=6 && vitae<15 && risk.safety<.52 &&
    risk.spike<.5 && risk.casualty?.mean<=.1;
  if (state.recent && !ready && risk.setbacks?.n>=4 &&
      risk.setbacks.lower>=.2 && risk.heavy?.lower>=.1 && risk.spike>0 &&
      risk.predicted>0 && health*(1-risk.predicted-risk.spike)<.52) return false;
  const margin=clamp((40-vitae)/20);
  const limit=(.5+.7*margin)*(stock>0 ? 1 : .84);
  return !(risk.safety>=limit || risk.spike>=1 && risk.predicted>.15 ||
    risk.escape?.n>=3 && risk.escape.upper<.5 && risk.safety>=.6*limit);
}

// Charge only the uncertain downside here. Mean recovery and past
// deaths already have a time price in the economic quote.
export function uncertaintyCost(risk) {
  if (!risk) return 0;
  const escape=risk.escape ? risk.escape.mean : .5;
  const excess=Math.max(0,risk.safety-risk.predicted);
  // Cost only the larger downside. An expensive escape might also
  // fail. Never add those two observations of the same event.
  const chased=risk.pursuit?.n>=3 ? risk.pursuit.lower*(risk.setbacks?.mean || 0) : 0;
  return clamp(.35*excess+.35*Math.max((1-escape)*risk.spike,chased)+.3*risk.casualty.sd+
    .45*(risk.uncertain || 0)+.2*(risk.outgoing?.sd || 0));
}
