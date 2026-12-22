// Learn the marginal return on XP from this character's receipts. Temporary
// bonuses never earn credit for a purchase. Only numeric summaries survive.
const integer=n=>Number.isSafeInteger(n) && n>=0;
const positive=n=>integer(n) && n>0;
const trained=r=>r?.training>=2 && integer(r.ranks) && integer(r.base);

function add(row,points,xp) {
  if (row.n>=32) {
    row.n/=2;
    row.gain/=2;
    row.xp/=2;
  }
  row.n++;
  row.gain+=points;
  row.xp+=xp;
}
const counter=()=>({n:0,gain:0,xp:0});

// Treat each attribute purchase as a natural experiment. Count the zero
// returns as well as the gains so infrequent rounding steps are priced in.
export function rankStudy(c) {
  let before;
  // Some affordable attributes may never have been bought. Take one
  // measurement out of surplus earnings without touching the XP
  // reserved for the selected rank. No presumed attribute-skill links.
  function explore(first,blocked) {
    const {training,encounters:db}=c.memory, s=c.stats, last=training?.explore;
    if (!first || first.group!=="skills" || first.basis==="practice" || !trained(s.skills?.[first.id]) ||
        !integer(s.totalXp) || !integer(s.unspentXp) || !positive(first.cost) ||
        !positive(db?.xp) || !positive(db.paid) || db.paid<64 || db.paid<(last?.paid || 0)+12) return;
    const budget=Math.min(first.cost/10,db.xp/db.paid,db.xp/250-(last?.spent || 0),s.unspentXp-first.cost);
    let best;
    for (const [id,r] of Object.entries(s.attributes || {})) {
      const key="attributes:"+id;
      if (!positive(+id) || !positive(r.nextCost) || !(r.nextCost<=budget) || !integer(r.base) ||
          !integer(r.ranks) || r.ranks>=16 || blocked(key) || best && best.cost<=r.nextCost) continue;
      best={group:"attributes",id:+id,key,before:r.ranks,cost:r.nextCost,basis:"measurement"};
    }
    return best;
  }
  function start(p) {
    before=undefined;
    const s=c.stats, row=s[p.group]?.[p.id];
    if (!positive(p.id) || !positive(p.cost) || !positive(s.level) ||
        !integer(s.unspentXp) || !integer(s.totalXp) || !integer(row?.base) ||
        row.ranks!==p.before || row.nextCost!==p.cost || s.unspentXp<p.cost) return;
    const attributes={}, skills={};
    for (const [id,r] of Object.entries(s.attributes || {})) attributes[id]=r.base;
    if (p.group==="attributes") {
      for (const [id,r] of Object.entries(s.skills || {}))
        if (positive(+id) && trained(r)) skills[id]=[r.training,r.ranks,r.base];
    }
    before={at:c.now,key:p.key,level:s.level,xp:s.totalXp,unspent:s.unspentXp,
      base:row.base,training:row.training,attributes,skills};
  }
  function finish(p,ok) {
    const b=before, s=c.stats, r=s[p.group]?.[p.id];
    before=undefined;
    if (p.basis==="measurement" && ok) {
      const t=c.memory.training ??= {};
      t.explore={paid:c.memory.encounters.paid,spent:(t.explore?.spent || 0)+p.cost};
    }
    if (!ok || !b || p.interrupted || p.refused || p.unsent || b.key!==p.key ||
        p.sent!==b.at || c.now<b.at || c.now-b.at>9000 || s.level!==b.level ||
        !integer(s.unspentXp) || !integer(s.totalXp) || s.totalXp<b.xp ||
        b.unspent-s.unspentXp+(s.totalXp-b.xp)!==p.cost ||
        r?.ranks!==p.before+1 || r.training!==b.training || !integer(r.base)) return;
    for (const [id,base] of Object.entries(b.attributes))
      if (!(p.group==="attributes" && +id===p.id) && s.attributes?.[id]?.base!==base) return;
    const gain=r.base-b.base;
    if (!(gain>=0 && gain<=3)) return;
    const rows=(c.memory.training ??= {}).returns ??= {};
    if (!rows[p.key] && Object.keys(rows).length>=128) return;
    if (rows[p.key]?.training!==r.training) delete rows[p.key];
    const record=rows[p.key] ??= {...counter(),training:r.training};
    add(record,gain,p.cost);
    let extra=0, indirect;
    if (p.group==="attributes" && gain===1) {
      const links=record.links ??= {};
      for (const [id,[training,ranks,base]] of Object.entries(b.skills)) {
        const after=s.skills?.[id], delta=after?.base-base;
        if (!trained(after) || after.training!==training || after.ranks!==ranks ||
            !(delta===0 || delta===1) || !links[id] && Object.keys(links).length>=128) continue;
        if (links[id]?.training!==training) delete links[id];
        add(links[id] ??= {...counter(),training},delta,p.cost);
        if (+id===p.via) indirect=delta;
        extra+=delta;
      }
    }
    c.emit("rank-yield",{key:p.key,cost:p.cost,gain,extra,samples:record.n,
      perPoint:record.gain ? Math.round(record.xp/record.gain) : null});
    return p.via ? indirect : gain;
  }
  return {start,finish,explore};
}

// Reprice direct skill increases and indirect routes to the same trained
// skill using the next live quote. No assumed dependency or divisor.
export function priceRanks(choices,stats,rows,blocked) {
  if (!rows) return;
  const skills=[];
  for (const p of choices) {
    if (p.group!=="skills") continue;
    skills.push({p,weight:p.cost/p.score});
    const r=rows[p.key];
    if (r?.training===stats.skills[p.id].training && r.n>=3)
      p.score/=Math.max(.25,Math.min(3,r.gain/r.n));
  }
  for (const [id,r] of Object.entries(stats.attributes || {})) {
    const key="attributes:"+id, links=rows[key]?.links;
    if (!links || !positive(+id) || !positive(r.nextCost) || !integer(r.ranks) || blocked(key)) continue;
    let choice=choices.find(p=>p.key===key);
    for (const {p,weight} of skills) {
      const link=links[p.id];
      if (!(link?.training===stats.skills[p.id].training && link.n>=4 && link.gain>=2)) continue;
      const perPoint=r.nextCost*link.n/link.gain;
      const score=perPoint/weight;
      if (!(score<p.score && (!choice || score<choice.score)) ||
          p.basis==="practice" && r.nextCost>p.cost) continue;
      if (!choice) {
        choice={group:"attributes",id:+id,key,before:r.ranks,cost:r.nextCost};
        choices.push(choice);
      }
      Object.assign(choice,{basis:"indirect",via:p.id,perPoint:Math.round(perPoint),score});
    }
  }
}

// Compare only overlapping types and observed levels. Weight by the
// smaller sample in each pair, so a change of opponent mix cannot look
// like better avoidance. Discount one standard error of sampling noise.
export function avoidedLoss(a,b) {
  if (!a || !b || a.id!==b.id || a.level!==b.level || a.training!==b.training ||
      a.bonus!==b.bonus || !(b.base>a.base && a.at<=b.start && b.at-a.start<=7200000)) return;
  let pairs=0, prevented=0, variance=0, priorLoss=0, laterLoss=0;
  for (const [key,[n,x,loss]] of Object.entries(a.sources)) {
    const next=b.sources[key];
    if (!next || n<3 || next[0]<3) continue;
    const [m,y,damage]=next, w=Math.min(n,m);
    const before=(x+.5)/(n+1), after=(y+.5)/(m+1);
    const severity=n>x ? loss/(n-x) : m>y ? damage/(m-y) : 0;
    pairs+=w;
    prevented+=w*(y/m-x/n)*severity;
    variance+=(w*severity)**2*(before*(1-before)/(n+2)+after*(1-after)/(m+2));
    priorLoss+=w*loss/n;
    laterLoss+=w*damage/m;
  }
  if (pairs<12) return;
  // Health saved per attack in thousandths of max HP. A lower damage
  // roll alone cannot qualify, nor can more evades with worse losses.
  return {pairs,saved:Math.max(0,Math.min(priorLoss-laterLoss,prevented-Math.sqrt(variance))/pairs)};
}

export function defenceStudy(c,identify) {
  const {memory:m}=c;
  function observe(a,actor,max) {
    // A type estimate must come from the character's own prior appraisal.
    const known=m.types?.[actor?.wcid], enemy=actor?.level || known?.level;
    if (a.dir!=="in" || !["melee","missile","magic"].includes(a.mode) ||
        !(a.outcome==="resist" || a.outcome==="evade" || a.outcome==="hit" && positive(a.damage)) ||
        !positive(actor?.wcid) || !positive(enemy) || known?.variable ||
        known?.level && known.level!==enemy ||
        !positive(max) || !positive(c.stats?.level)) return;
    const id=identify(a.mode), s=c.stats.skills?.[id], now=c.now;
    if (!positive(id) || !trained(s) || !integer(s.current)) return;
    const all=(m.training ??= {}).samples ??= {};
    const bonus=s.current-s.base, level=c.stats.level, key=actor.wcid+"/"+enemy;
    let row=all[a.mode];
    if (!row || now<row.at || now-row.start>7200000 || row.id!==id || row.level!==level ||
        row.training!==s.training || row.base!==s.base || row.bonus!==bonus)
      row=all[a.mode]={id,level,training:s.training,base:s.base,bonus,start:now,sources:{}};
    row.at=now;
    const sources=row.sources;
    if (!sources[key] && Object.keys(sources).length>=8) delete sources[Object.keys(sources)[0]];
    const r=sources[key] ??= [0,0,0];
    if (r[0]>=48) for (let i=0;i<3;i++) r[i]/=2;
    r[0]++;
    if (a.outcome==="hit") {
      r[2]+=Math.min(1000,Math.round(1000*a.damage/max));
      r[3]=now;
    } else r[1]++;
  }
  // Include uniquely identified hits received when a heal or retreat
  // had already broken our attack lock. Neither an unrelated hit nor a
  // fresh evade may renew this short warning about a voluntary fight.
  function costly(actor) {
    const known=m.types?.[actor.wcid], samples=m.training?.samples, level=actor.level ?? actor.estimate;
    if (!samples || !positive(actor.wcid) || !positive(level) || known?.variable || known?.level!==level) return;
    const key=actor.wcid+"/"+level;
    for (const mode of ["melee","missile","magic"]) {
      const row=samples[mode], r=row?.sources?.[key];
      if (!r || !(Number.isFinite(r[3]) && r[3]>=row.start && r[3]<=row.at && row.at<=c.now &&
          c.now-r[3]<1800000 && c.now-row.start<=7200000) || row.level!==c.stats?.level) continue;
      const s=c.stats.skills?.[row.id];
      if (!trained(s) || s.training!==row.training || s.base!==row.base ||
          s.current-s.base!==row.bonus) continue;
      const [n,avoided,loss]=r, hits=n-avoided;
      // Substantial cost both per hit and per attempt, including
      // evades and resists. Never mix a cheap channel into a costly one.
      if (!(hits>=3 && avoided>=0 && loss<=1000*hits && 16*loss>=1000*n && loss>=150*hits)) continue;
      if (loss>=1000 && c.now-r[3]<300000) return mode;
      // Repeated damage from a much smaller opponent backed by an
      // actual withdrawal can be a poor trade even after recovery.
      if (loss>=500 && level<.7*row.level && c.encounters?.onlyRetreats?.(actor,mode)) return mode;
    }
  }
  function baseline(mode,id,s) {
    const now=m.training?.samples?.[mode];
    if (!now || now.id!==id || now.base!==s.base || now.bonus!==s.current-s.base ||
        now.training!==s.training || now.level!==c.stats.level || c.now<now.at ||
        c.now-now.at>=600000 || c.now-now.start>7200000) return;
    let count=0;
    for (const [key,[n]] of Object.entries(now.sources)) {
      if (m.types?.[key.split("/")[0]]?.variable) delete now.sources[key];
      else if (n>=3) count+=n;
    }
    if (count>=12) return now;
  }
  function limit(mode,id,s) {
    const db=m.encounters, mean=positive(db?.paid) && db.paid>=12 && positive(db.xp) ? Math.floor(db.xp/db.paid) : 0;
    const now=baseline(mode,id,s);
    if (!mean || !now) return 0;
    const prior=m.training?.reviews?.[mode];
    if (!prior) return mean;
    if (prior.id!==id || prior.invalid) return 0;
    // A later character can afford to reconsider an inconclusive result.
    // Doubling actual earnings and advancing a level are both required.
    // All previous experiments count against the new single-win ceiling.
    if (now.level>prior.before?.level && prior.reference>0 && mean>=2*prior.reference)
      return Math.max(0,mean-prior.total);
    if (!prior.gain || !prior.before || now.base-prior.before.base!==prior.gain) return 0;
    const estimate=avoidedLoss(prior.before,now);
    if (!estimate) return 0;
    // Compare the conservative health savings over twenty comparable
    // attacks to what a paid fight earns. Each improvement gets one
    // follow-up budget, capped even if a few individual blows were huge.
    const value=Math.floor(mean*Math.min(4,estimate.saved/50));
    const budget=Math.max(0,value-prior.spent);
    if (prior.reported==null || estimate.pairs>=prior.reported+8 ||
        (budget>=s.nextCost)!==prior.affordable) {
      prior.reported=estimate.pairs;
      prior.affordable=budget>=s.nextCost;
      prior.last={at:c.now,pairs:estimate.pairs,saved:Math.round(estimate.saved),budget,price:s.nextCost};
      c.emit("defence-review",{mode,id,...prior.last,spent:prior.spent,gain:prior.gain});
    }
    return budget;
  }
  function purchase(p,gain) {
    const id=p.group==="skills" ? p.id : p.via;
    if (!id) return;
    for (const [mode,t] of Object.entries(m.training?.defence || {})) {
      const rank=p.via ? c.stats.skills?.[id]?.ranks : p.before;
      if (id!==t.id || !(rank>=t.from && rank<t.until)) continue;
      const reviews=m.training.reviews ??= {};
      let prior=reviews[mode];
      if (!prior || prior.at!==t.at) {
        const before=m.training.samples?.[mode], db=m.encounters;
        prior=reviews[mode]={id,at:t.at,before,spent:0,gain:0,
          reference:Math.floor(db.xp/db.paid),total:prior?.total ?? prior?.spent ?? 0};
      }
      prior.total+=p.cost;
      prior.spent+=p.cost;
      t.remaining-=p.cost;
      t.bought=(t.bought || 0)+1;
      t.nextRank=c.stats.skills?.[id]?.ranks;
      t.base=c.stats.skills?.[id]?.base;
      if (!integer(gain)) {
        prior.invalid=true;
        t.remaining=0;
      } else prior.gain+=gain;
      if (m.training.samples) delete m.training.samples[mode];
      if (m.encounters.exposure) delete m.encounters.exposure[mode];
    }
  }
  return {observe,limit,purchase,baseline,costly};
}
