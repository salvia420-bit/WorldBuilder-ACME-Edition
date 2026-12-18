// Pure route evidence, shared by the journal replay and the running planner.
// The planner supplies the *eligible* choices. Nothing here opens a door,
// requests a spell, chooses a victim, or authorizes a transaction.
import { isEnvCellId, landblockOf, worldXY } from "../nav_frame.js";

export const reviewMs = 25 * 60000;
export const rate = (near, ms) => ms>0 ? near*60000/ms : null;
export const fieldKey = center => center.map(x=>Math.floor(x/144)).join(",");
export const nearLevel = (level, creature) => level>0 && 5*creature>=4*level && 5*creature<=6*level;

// Use the same 144 m squares as prospect.js. Indoor cells are exact
// locations. Group them by elevation for display and comparisons only.
export function area(pose) {
  const cell=pose?.objCellId;
  if (isEnvCellId(cell))
    return "inside:"+landblockOf(cell)+"@"+(Number.isFinite(pose.z) ? 3*Math.round(pose.z/3) : "?");
  if ((cell&65535)>=1 && (cell&65535)<=64 && [pose.x,pose.y].every(Number.isFinite))
    return "field:"+fieldKey(worldXY(cell,pose.x,pose.y));
}

export function doorSide({guid,pose,bearing,edge}) {
  const from=pose?.objCellId;
  if (!guid || !from) return;
  // edgeKey is unordered. Recover the orientation from the actor, or
  // the measured normal when the threshold lies within a single cell.
  const pair=edge?.split(":").map(Number);
  const to=pair?.includes(from) && pair.find(cell=>cell!==from);
  const {nx,ny}=bearing || {};
  const side=to || (Math.hypot(nx,ny)>.5 ? "h"+(Math.round(4*Math.atan2(ny,nx)/Math.PI)+8)%8 : "?");
  return "door:"+guid+":"+from+">"+side;
}

// Multiple street entrances can open onto the same outdoor cell.
// This is a comparison key only. Legs always come from the live map.
export function shopSide(p) {
  const cell=p?.objCellId ?? p?.lb;
  if (cell && (cell&65535)>=1 && (cell&65535)<=64 && [p.x,p.y,p.z].every(Number.isFinite))
    return cell.toString(16)+"@"+[p.x,p.y,p.z].map(v=>v.toFixed(1)).join(",");
}

export function readiness(s) {
  const {level,hp,maxHp,stamina,maxStamina,mana,maxMana}=s;
  const {kits,kitUses,burdenPercent,free,pyreals}=s.pack || {};
  return {level,hp,maxHp,stamina,maxStamina,mana,maxMana,kits,kitUses,burden:burdenPercent,
    free,pyreals,...s.stock};
}

// Retain the continuous inputs alongside the small number of states used
// for comparisons. A missing observation is different from a depleted one.
const band=(x,cut)=>Number.isFinite(x) ? +(x>=cut) : "?";
export function bands(s) {
  return [Math.floor((s.level-1)/5),band(s.hp/s.maxHp,.7),band(s.stamina/s.maxStamina,.35),
    s.burden>0 ? +(s.burden>100) : "?",band(s.kitUses,1),band(s.elixirs,1),
    s.active>0 ? "active" : s.usable>0 ? "ready" : s.withinSkill>0 ? "learned" :
    s.withinSkill===0 ? "none" : "?",s.quest || "?"];
}

export function comparable(a,b) {
  return !!a && !!b && similar(a.level,b.level) && sameBand(bands(a),bands(b));
}

function median(values) {
  const n=values.length, i=n>>1;
  values.sort((a,b)=>a-b);
  return n ? n%2 ? values[i] : (values[i-1]+values[i])/2 : null;
}

const supplies=["burden","kitUses","kits","elixirs","potions","tapers","lead","iron","copper","pyreals"];
export function edgeWeight(rows) {
  const done=rows.filter(a=>typeof a.ok==="boolean"), successes=done.filter(a=>a.ok);
  const elapsed=done.reduce((ms,a)=>ms+a.ms,0);
  const deltas={};
  for (const key of supplies) {
    const v=done.map(a=>a.after?.[key]-a.before?.[key]).filter(Number.isFinite);
    if (v.length) deltas[key]=median(v);
  }
  // The first visible mana debit survives regeneration between
  // samples. Never infer spell cost from a later arrival snapshot.
  const costs=successes.filter(a=>!a.fallback && a.manaDrop>0).map(a=>-a.manaDrop);
  if (costs.length) deltas.mana=median(costs);
  return {attempts:rows.length, resolved:done.length, successes:successes.length,
    pilots:new Set(done.map(a=>a.pilot)).size, elapsed, medianMs:median(done.map(a=>a.ms)),
    success:done.length ? successes.length/done.length : null,
    costMs:successes.length ? elapsed/successes.length : null, deltas,
    lastSuccess:successes.reduce((last,a)=>Math.max(last,a.time),0) || null};
}

// Tarjan on a bounded slice of observed transitions. Never connect
// consecutive logins, different characters or an intended destination.
export function components(moves) {
  const edges=new Map(), index=new Map(), low=new Map(), stack=[], active=new Set(), result=[];
  for (const {from,to} of moves) {
    if (!edges.has(from)) edges.set(from,new Set());
    edges.get(from).add(to);
  }
  function visit(u) {
    const i=index.size;
    index.set(u,i);
    low.set(u,i);
    stack.push(u);
    active.add(u);
    for (const v of edges.get(u) || []) {
      if (!index.has(v)) {
        visit(v);
        low.set(u,Math.min(low.get(u),low.get(v)));
      } else if (active.has(v)) low.set(u,Math.min(low.get(u),index.get(v)));
    }
    if (low.get(u)!==i) return;
    const part=new Set();
    let v;
    do {
      v=stack.pop();
      active.delete(v);
      part.add(v);
    } while (v!==u);
    result.push(part);
  }
  for (const u of edges.keys()) if (!index.has(u)) visit(u);
  return result;
}

// Keep the departure and the actual return separate. A strongly
// connected set merely permits a circuit. The pilot has to make it.
export function repeatedRoutes(moves,now,progress,{windowMs=reviewMs,returns=3}={}) {
  const recent=moves.filter(m=>m.at>now-2*windowMs && m.at<=now && m.progress===progress);
  const groups=components(recent).filter(g=>g.size>1);
  const membership=new Map(groups.flatMap(group=>[...group].map(node=>[node,group])));
  const away=new Map(), runs=new Map(), flags=new Map();
  for (const m of recent) {
    const group=membership.get(m.from);
    if (!group?.has(m.to) || m.fromArea===m.area) continue;
    const earlier=away.get(m.to);
    if (earlier && earlier.session===m.session && earlier.at<m.at) {
      // A -> B -> C -> A counts once, even with several observations at B.
      const key=m.to+"|"+earlier.route;
      const visits=runs.get(key) || [];
      visits.push({left:earlier.at,returned:m.at,near:m.near-earlier.near});
      while (visits[0]?.left<m.at-windowMs) visits.shift();
      runs.set(key,visits);
      if (visits.length>=returns && m.at+windowMs>now) {
        const ms=visits.reduce((sum,v)=>sum+v.returned-v.left,0);
        const near=visits.reduce((sum,v)=>sum+v.near,0);
        flags.set(key,{origin:m.area,node:m.to,route:earlier.route,returns:visits.length,
          ms,near,rate:rate(near,ms),until:m.at+windowMs,progress});
      }
    }
    away.delete(m.to);
    away.set(m.from,m);
  }
  return [...flags.values()];
}

const day=86400000;
const sameBand=(a,b)=>a.every((v,i)=>!i || v==="?" || b[i]==="?" || v===b[i]);
const similar=(a,b)=>a>0 && b>0 && Math.abs(a-b)<=Math.max(1,.12*Math.min(a,b));

export function tripWeight(rows,{time,epoch}={}) {
  // Raw receipts are the reported rate. Recency and changes to access
  // affect the forecast only. Never add edge costs to a timed trip.
  let ms=0,near=0,minutes=0,hits=0,deaths=0,exhausted=0,overload=0,risky=0,resolved=0,productive=0,latest;
  const pilots=new Set();
  for (const r of rows) {
    if (r.partial || !(r.ms>0)) continue;
    pilots.add(r.pilot);
    resolved++;
    if (r.near>0) productive++;
    latest=Math.max(latest || 0,r.time);
    const stale=epoch && r.epoch!==epoch && (r.failedEntry || !r.near);
    const weight=(stale ? .25 : 1)*(time ? Math.pow(.5,Math.max(0,time-r.time)/day) : 1);
    ms+=r.ms;
    near+=r.near;
    minutes+=weight*r.ms/60000;
    hits+=weight*r.near;
    deaths+=r.deaths || 0;
    exhausted+=r.exhausted || 0;
    overload+=r.overload || 0;
    if (r.deaths || r.closeCall || r.overload || r.exhausted) risky++;
  }
  return {attempts:rows.length,resolved,productive,pilots:pilots.size,latest,ms,near,rate:rate(near,ms),
    forecast:minutes ? hits/minutes : null,deaths,exhausted,overload,risky};
}

// Project only route outcomes into the supervisor feed. In particular,
// never copy a peer's spellbook, NPC credit, position or portal slots.
export function publicTrip(t,pilot) {
  const {route,launch,via,ms,near,time,partial,epoch,deaths,closeCall,exhausted,overload,failedEntry}=t;
  return {route,launch,via,ms,near,time,partial,epoch,deaths,closeCall,exhausted,overload,failedEntry,pilot,
    local:t.local,level:t.ready?.level,bands:bands(t.ready || {})};
}

function estimate(graph,choice,state,scope) {
  const band=bands(state), key=choice.key;
  if (choice.continue) {
    // A rolling reference is not a completed trip. It can justify a
    // short trial after a dry spell, never a claim about an unseen hunt.
    const {near,matched,ms}=graph.activity;
    return {key,near,matched,ms,rate:graph.recent,forecast:graph.recent,continuing:true,
      attempts:0,resolved:0,pilots:1,safe:true,supported:false};
  }
  const past=graph.trips[key] || [];
  // A few seconds spent crossing a square cannot price a whole field
  // expedition to it. Compare scout visits only with other scout visits.
  const sameKind=past.filter(t=>!!t.local===(scope==="scout"));
  const sameWay=sameKind.filter(t=>(t.via || "")===(choice.via || ""));
  const peers=sameWay.filter(t=>similar(t.level,state.level));
  const history=peers.filter(t=>sameBand(t.bands,band));
  // Departures within the same area have the best travel estimate. A
  // site-only prior from elsewhere remains visible with lower confidence.
  const local=history.filter(t=>t.launch===graph.here);
  const exact=local.some(t=>!t.partial);
  const row=tripWeight(exact ? local : history,graph);
  const supported=row.productive>=2 && (exact || row.pilots>=2 || row.resolved>=3);
  const safe=row.risky===0;
  const riskFree=choice.safe!==false && safe;
  const flag=graph.loops.find(l=>l.route===key && l.origin===graph.here &&
    l.until>graph.at && l.node===graph.here+"/"+band.join("."));
  let costMs=0,edges=0;
  const {hub,approach}=choice;
  const gate=hub ? graph.hall?.["portal:"+hub.wcid+":hub|"+hub.objCellId] :
    approach && ["portal",graph.here,"portal:"+approach.wcid+":approach",approach.objCellId].join("|");
  const steps=choice.edges || (gate ? [gate]:[]);
  if (!row.resolved) for (const k of new Set(steps)) {
    const e=graph.edges?.[k];
    if (e?.costMs!=null) {costMs+=e.costMs;edges++;}
  }
  // A portal decision already covers the walk through that gate.
  // Keep the full travel estimate as a floor, add only the onward walk.
  const travel=edges && !choice.edges ? Math.max(choice.walkMs || 0,costMs+(choice.tailMs || 0)) :
    edges ? (choice.walkMs || 0)+costMs : choice.walkMs;
  return {key,via:choice.via,...row,exact,supported,safe:riskFree,loop:flag,eligibleTrial:choice.trial,
    omitted:past.length>row.attempts ? {...(past.length>sameKind.length && {scope:past.length-sameKind.length}),
      direction:sameKind.length-sameWay.length,level:sameWay.length-peers.length,
      readiness:peers.length-history.length,origin:history.length-row.attempts} : undefined,
    edgeCostMs:edges ? costMs : null,estimatedMs:row.resolved ? row.ms/row.resolved : travel};
}

// The first row is always the controller's choice. Rejected candidates
// are retained for diagnosis only, including in shadow mode.
export function compareRoutes(graph,choices,state,{canTrial=true,margin=.15,dryRate=.24,scope}={}) {
  if (!choices.length || choices[0].excluded) return;
  const rows=choices.map(c=>c.excluded ? {key:c.key,via:c.via,excluded:c.excluded} : estimate(graph,c,state,scope));
  const [base,...others]=rows;
  const candidates=others.filter(r=>r.safe && !r.excluded && (r.key!==base.key || r.via!==base.via));
  const supported=candidates.filter(r=>r.supported && !r.loop && r.forecast>0)
    .sort((a,b)=>b.forecast-a.forecast);
  const alternative=supported[0];
  const benchmark=graph.recent || 0;
  const recent=graph.activity;
  const dry=recent?.matched>=8 && recent.near*3<=recent.matched && recent.ms>=8*60000 &&
    graph.recent!=null && graph.recent<dryRate;
  const poor=base.continuing ? dry : base.resolved>=2 && base.forecast<=benchmark*.7;
  // When a dry field already prompted an expedition and neither
  // destination has a comparable visit, test a shorter peer approach.
  // Distance alone cannot displace a measured route or justify travel.
  const shorter=scope==="field" && dry && !base.continuing && !base.attempts && !base.loop;
  const missing=!!base.loop && !alternative;
  const discount=!!base.loop && !!alternative && base.loop.rate<.7*alternative.forecast &&
    base.loop.rate<=Math.max(benchmark,alternative.forecast*.5);
  let best=base, reason="insufficient-evidence",trial=false;
  if (discount || alternative && (base.forecast==null ||
      alternative.forecast>base.forecast*(1+margin))) {
    // One positive observation never wins an exploitation decision.
    best=alternative;
    reason=discount ? "repeated-low-yield" : "supported-rate";
  } else if (base.supported) reason="retain-rate";
  if (best===base && (poor || shorter || missing && base.loop.near===0)) {
    const untested=candidates.filter(r=>!r.attempts && !r.loop && r.eligibleTrial!==false && r.estimatedMs>0 &&
      (!shorter || r.eligibleTrial && r.estimatedMs<=(1-margin)*base.estimatedMs))
      .sort((a,b)=>a.estimatedMs-b.estimatedMs);
    if (untested.length && canTrial) {
      best=untested[0];
      trial=true;
      reason=shorter ? "shorter-trial":"bounded-trial";
    } else if (untested.length) reason="trial-cooldown";
  }
  return {rows,index:rows.indexOf(best),reason,missing,discount,trial,
    uncertain:missing || trial || !base.supported || !alternative ||
      Math.abs(base.forecast-alternative.forecast)<.2*Math.max(base.forecast,alternative.forecast)};
}
