// Read-only diagnostics. The running player never imports this module.
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { advantage, metrics, PROFILE_LIMIT, currentEncounter, searchOutcomes, searchFields, recheckInterval } from "./player_encounters.js";
import { needsQuest } from "./player_portals.js";

const fraction=(n,d)=>d>0 ? n/d : null;
const amount=x=>Number.isFinite(x) && x>=0 ? x : 0;
const modes={2:"melee",4:"missile",8:"magic"};
const fields=["hit","evade","miss","resist","terrain","fizzle","critical","damage","peak"];

function stream(row,incoming) {
  const r=Object.fromEntries(fields.map(key=>[key,amount(row[key])]));
  const resolved=r.hit+r.evade+r.miss+r.resist;
  const measured=resolved+r.terrain+r.fizzle;
  if (incoming) return {...r,resolved,avoidance:fraction(resolved-r.hit,resolved),
    damagePerAttack:fraction(r.damage,resolved),
    healthSamples:amount(row.samples),meanHealthFraction:fraction(amount(row.pressure),1000*row.samples),
    peakHealthFraction:row.samples>0 ? amount(row.worst)/1000 : null,
    meanMaxHealthFraction:fraction(amount(row.ofMax),1000*row.maxSamples)};
  return {...r,resolved,measured,contact:fraction(r.hit,resolved),
    effectiveContact:fraction(r.hit,measured),damagePerOutcome:fraction(r.damage,measured)};
}

function recent(row,base) {
  const r=metrics(row);
  return {bouts:r.bouts,wins:r.wins,retreats:r.retreats,deaths:r.deaths,lost:r.lost,
    paid:r.paid,xp:r.xp,paidSeconds:r.paidMs/1000,xpPerPaidSecond:r.xpPerSecond,
    xpPerFightSecond:fraction(r.xp*1000,r.ms),winRate:fraction(r.wins,r.bouts),
    contact:r.contact,effectiveContact:r.effectiveContact,avoidance:r.avoidance,
    healthCostPerBout:fraction(r.health,r.bouts*1000),staminaCostPerBout:fraction(r.stamina,r.bouts*1000),
    manaCostPerBout:fraction(r.mana,r.bouts*1000),meanHealthFraction:r.meanPressure,
    incoming:r.incoming,...(base && {preference:advantage(row,base)})};
}

export function outcomeReport(state,level,now) {
  if (!state) return {available:false};
  if (state.version!==1) throw Error("Unknown encounter version");
  const totals={},pools={},baselines={},opponents=[];
  for (const [key,row] of Object.entries(state.streams)) {
    if (/^(in|out)\.(melee|missile|magic|physical|unknown)$/.test(key)) totals[key]=stream(row,key.startsWith("in."));
  }
  for (const [id,name] of [[1,"health"],[3,"stamina"],[5,"mana"]]) {
    const row=state.pools[id];
    if (row) pools[name]=Object.fromEntries(["spent","restored","drops","gains","peak"].map(k=>[k,amount(row[k])]));
  }
  for (const [id,mode] of Object.entries(modes)) {
    const base=state.baselines[id];
    if (currentEncounter(base,now,level)) baselines[mode]=recent(base);
  }
  for (const [code,row] of Object.entries(state.profiles)) {
    const match=/^([1-9]\d{0,9})\/([248])$/.exec(code);
    if (!match || !currentEncounter(row,now,level)) continue;
    const [,type,id]=match;
    opponents.push({type:Number(type),mode:modes[id],observedLevel:row.enemy || null,
      ageSeconds:(now-row.at)/1000,...recent(row,baselines[modes[id]] && state.baselines[id])});
    if (opponents.length===PROFILE_LIMIT) break;
  }
  opponents.sort((a,b)=>a.ageSeconds-b.ageSeconds);
  const searchTimes={};
  for (const outcome of searchOutcomes) {
    const row=state.searchTimes?.[outcome];
    if (row) searchTimes[outcome]=Object.fromEntries(searchFields.map(k=>[k,amount(row[k])]));
  }
  const assessments={};
  for (const group of ["near","far","combat"]) {
    const row=state.assessments?.[group];
    if (!row) continue;
    const result=Object.fromEntries(["identified","limited","noLevel","unanswered","interrupted"].map(k=>[k,amount(row[k])]));
    const replies=result.identified+result.limited+result.noLevel;
    assessments[group]={...result,replies,levelPerReply:fraction(result.identified,replies),
      meanReplyMs:fraction(amount(row.replyMs),replies)};
  }
  const q=state.rechecks;
  const rechecks=q && Object.fromEntries(["sent","identified","limited","noLevel","unanswered","interrupted"]
    .map(k=>[k,amount(q[k])]));
  if (rechecks) {
    const n=rechecks.identified+rechecks.limited+rechecks.noLevel;
    rechecks.levelPerReply=fraction(rechecks.identified,n);
    rechecks.intervalSeconds=recheckInterval(q)/1000;
  }
  const levelPace=[];
  for (const r of state.levelPace?.recent?.slice(-2) || []) {
    const {from,to,ms,xp}=r;
    if (![from,to,ms,xp].every(n=>Number.isSafeInteger(n) && n>0) || to!==from+1) continue;
    levelPace.push({from,to,playedSeconds:ms/1000,xp,xpPerHour:Math.round(3600000*xp/ms),
      kills:amount(r.kills),deaths:amount(r.deaths),paid:amount(r.paid),linkedXp:amount(r.linkedXp)});
  }
  return {available:true,level,bouts:state.bouts,paid:state.paid,xp:state.xp,unmatched:state.unmatched,
    totals,pools,baselines,opponents,searchTimes,levelPace,...(Object.keys(assessments).length && {assessments}),
    ...(rechecks && {rechecks})};
}

// Deliberately omit the key, position, raw text, object handles and route.
// Numeric tags can distinguish displayed hints. Only a real crossing has a landing.
export function portalReport(facts,travel,level,now,openings,denials) {
  const portals=[], seen=new Set();
  function append(key,row) {
    const d=denials?.[key],trip=travel?.[key];
    if (needsQuest(d?.reason) && Number.isFinite(d.at) && d.at>=0 && d.at<=now &&
        !(trip?.cell && trip.wcid===row.wcid && trip.at>=d.at && trip.at<=now)) {
      row.refusal=d.reason;
      row.refusalAgeSeconds=Math.floor((now-d.at)/1000);
    }
    if (row.ageSeconds==null) {
      if (!row.refusal) return;
      row.ageSeconds=row.refusalAgeSeconds;
    }
    seen.add(key);
    portals.push(row);
  }
  for (const [key,r] of Object.entries(facts || {})) {
    if (!(Number.isSafeInteger(r?.wcid) && r.wcid>0 && r.wcid<=0xffffffff &&
        key.startsWith("portal:"+r.wcid+":") && Number.isFinite(r.at) && now>=r.at)) continue;
    const trip=travel?.[key];
    const crossed=!!(trip?.wcid===r.wcid && trip.cell && trip.at<=now);
    const row={wcid:r.wcid,ageSeconds:Math.floor((now-r.at)/1000),crossed};
    for (const field of ["min","max","use","flags","advertised","questTag","restrictionTag"]) {
      const n=r[field];
      if (Number.isSafeInteger(n) && n>=0 && n<=0xffffffff) row[field]=n;
    }
    if (r.quest===true) row.quest=true;
    if (r.requiresQuest===true) row.requiresQuest=true;
    if (row.flags&0x20) row.noRecallOrTie=true;
    if (crossed && trip.visit) {
      const v=trip.visit;
      row.paid=amount(v.paid);
      row.xp=amount(v.xp);
      row.risk=!!v.risk;
      if (["returned","recovery","death","interrupted"].includes(v.reason)) row.result=v.reason;
      if (Number.isSafeInteger(v.duration) && v.duration>0 &&
          Number.isSafeInteger(v.inside) && v.inside>=0 && v.inside<=v.duration) {
        row.tripSeconds=Math.round(v.duration/1000);
        row.insideSeconds=Math.round(v.inside/1000);
        row.combatXpPerMinute=Math.round(row.xp*60000/v.duration);
        if (Number.isSafeInteger(v.baseline) && v.baseline>0) row.outdoorXpPerMinute=v.baseline;
      }
    }
    append(key,row);
  }
  // Earlier builds saved the WCID in the entrance key and collapsed
  // absent limits to zero. Report only their positive observations.
  for (const [key,r] of Object.entries(openings || {})) {
    const id=/^portal:([1-9]\d{0,9}):/.exec(key);
    if (!id || +id[1]>0xffffffff || facts?.[key] || !Number.isFinite(r?.at) || now<r.at) continue;
    const row={wcid:+id[1],ageSeconds:Math.floor((now-r.at)/1000),earlierLevelCheck:true};
    for (const field of ["min","max"])
      if (Number.isSafeInteger(r[field]) && r[field]>0) row[field]=r[field];
    append(key,row);
  }
  // An entrance can refuse contact without a successful identification.
  for (const key of Object.keys(denials || {})) {
    const id=/^portal:([1-9]\d{0,9}):/.exec(key);
    if (id && +id[1]<=0xffffffff && !seen.has(key)) append(key,{wcid:+id[1]});
  }
  portals.sort((a,b)=>a.ageSeconds-b.ageSeconds);
  return portals.length?{available:true,level,portals:portals.slice(0,128)}:{available:false};
}

// Expose the economics, without providing a second way to reconstruct
// the opponents, locations or contact times behind a comparison.
function rankReport(state,name,age) {
  const prices=[], defences=[];
  const rate=r=>({samples:amount(r.n),baseGain:amount(r.gain),
    xpPerPoint:r.gain>0?Math.round(amount(r.xp)/r.gain):null});
  for (const [key,r] of Object.entries(state?.returns || {}).slice(0,128)) {
    if (!/^(skills|attributes|vitals):[1-9][0-9]{0,9}$/.test(key) || !(r?.n>0)) continue;
    const [group,id]=key.split(":");
    const entry={group,...(group==="skills"?name(+id):{id:+id}),...rate(r)};
    if (group==="attributes") {
      entry.skills=[];
      for (const [k,link] of Object.entries(r.links || {}).slice(0,128))
        if (Number.isSafeInteger(+k) && +k>0 && link?.gain>0 && link.n>=link.gain)
          entry.skills.push({...name(+k),...rate(link),established:link.n>=4 && link.gain>=2});
    }
    prices.push(entry);
  }
  for (const mode of ["melee","missile","magic"]) {
    const span=state?.samples?.[mode], prior=state?.reviews?.[mode], t=state?.defence?.[mode];
    const id=prior?.id ?? t?.id ?? span?.id;
    if (!Number.isSafeInteger(id) || id<=0) continue;
    const data={mode,...name(id)};
    if (span?.id===id) {
      let n=0,saves=0;
      for (const r of Object.values(span.sources || {}).slice(0,8)) {
        n+=amount(r?.[0]); saves+=amount(r?.[1]);
      }
      data.observed={ageSeconds:age(span.at),base:amount(span.base),attempts:n,avoided:saves};
    }
    if (t?.id===id && age(t.at)!=null && age(t.at)<1800)
      data.remainingXp=amount(t.remaining);
    if (prior?.id===id) {
      data.trial={xp:amount(prior.spent),baseGain:amount(prior.gain),verified:!prior.invalid};
      const r=prior.last;
      if (r) data.lastComparison={ageSeconds:age(r.at),matched:amount(r.pairs),
        savedPerThousand:amount(r.saved),nextCost:amount(r.price),budget:amount(r.budget)};
    }
    defences.push(data);
  }
  const taskReturns=[];
  for (const t of Object.values(state?.productivity || {}).slice(0,8)) {
    const a=t?.live,r=t?.last;
    if (!Number.isSafeInteger(a?.id) || a.id<=0 ||
        !["weapon","treatment","casting","conservation"].includes(a.kind)) continue;
    const q={kind:a.kind,...name(a.id),ageSeconds:age(a.at),base:amount(a.base),
      observations:amount(a.n),prior:amount(t.before?.n)};
    if (r) q.comparison={ageSeconds:age(r.at),matched:amount(r.pairs),groups:amount(r.groups),
      spent:amount(r.spent),points:amount(r.points),unit:t.unit==="mana"?"mana":"ms",
      saved:Number.isSafeInteger(r.saved)?r.saved:null,exposure:amount(r.exposure)};
    taskReturns.push(q);
  }
  return {...(prices.length && {rankReturns:prices}),...(defences.length && {defences}),
    ...(taskReturns.length && {taskReturns})};
}

// Only the operator reads display names. Four indexed tail reads and
// the current save keep the report independent of journal length.
function skillReport(db) {
  db.exec("BEGIN");
  const row=db.prepare("SELECT memory->>'elapsed' now,memory->>'$.metrics.trained' trained,"+
    "memory->'pending' pending,memory->'training' training FROM campaign WHERE config->>'variant'='player' LIMIT 1").get();
  if (!row) throw Error("Missing player campaign");
  const recent=db.prepare("SELECT seq,data FROM events WHERE type=? ORDER BY seq DESC LIMIT 1");
  let sheet=JSON.parse(recent.get("capabilities")?.data ?? "null");
  if (!sheet?.skills?.length || !Number.isFinite(sheet.at) || !(row.now>=sheet.at)) return {available:false};
  // A rank or temporary effect can change between training events.
  // Use a newer snapshot only if it belongs to this same character
  // sheet. Older journals may contain only the capability event.
  if (db.prepare("SELECT 1 FROM pragma_table_info('campaign') WHERE name='sample'").get()) {
    const saved=db.prepare("SELECT sample->'skillSheet' AS panel FROM campaign WHERE config->>'variant'='player' LIMIT 1").get();
    const panel=JSON.parse(saved?.panel ?? "null");
    if (panel && Number.isSafeInteger(panel.at) && panel.at>sheet.at && panel.at<=row.now &&
        panel.level===sheet.level && panel.known===sheet.known && panel.credits===sheet.credits &&
        Array.isArray(panel.skills) && panel.skills.length===sheet.skills.length && panel.skills.length<=128 &&
        panel.skills.every((v,i)=>Array.isArray(v) && v.length===5 && v[0]===sheet.skills[i]?.[0] &&
          v[1]===sheet.skills[i]?.[1] && v.every(n=>Number.isSafeInteger(n) && n>=0))) sheet=panel;
  }
  const labels=new Map();
  try {
    const file=new URL("../../data/skill-table.json",import.meta.url);
    for (const r of JSON.parse(readFileSync(file,"utf8")).skills) labels.set(r.skillIdInt,r.name);
  } catch { /* IDs remain useful in a minimal installation. */ }
  const age=at=>Number.isFinite(at) && row.now>=at ? Math.floor((row.now-at)/1000) : null;
  const nonnegative=n=>Number.isSafeInteger(n) && n>=0 ? n : null;
  const name=id=>({id,name:labels.get(id) ?? null});
  const skills=[];
  for (const item of sheet.skills.slice(0,128)) {
    if (!Array.isArray(item)) continue;
    const [id,t,base,current,ranks]=item;
    if (!nonnegative(id) || !Number.isInteger(t) || t<0 || t>3) continue;
    skills.push({...name(id),training:["unusable","untrained","trained","specialized"][t],
      base:nonnegative(base),current:nonnegative(current),ranks:nonnegative(ranks)});
  }
  if (!skills.length) return {available:false};
  const result={available:true,level:nonnegative(sheet.level),sheetAgeSeconds:age(sheet.at),
    lastReportedCredits:nonnegative(sheet.credits),knownSpells:nonnegative(sheet.known),
    confirmedPurchases:amount(row.trained)};
  const pending=JSON.parse(row.pending), state=JSON.parse(row.training);
  const p=pending?.kind==="train" ? pending : state?.awaiting;
  const session=recent.get("session")?.seq ?? 0;
  const proposal=recent.get("training-interest"), wait=recent.get("training-wait");
  const interest=proposal?.seq>session && JSON.parse(proposal.data);
  const warning=wait?.seq>session && JSON.parse(wait.data);
  const last=state?.last?.at ?? -1;
  if (p && nonnegative(p.id)) {
    result.purchase={...name(p.id),cost:nonnegative(p.cost),ageSeconds:age(p.sent),
      status:p===pending ? "pending" : "awaiting confirmation"};
  } else {
    if (interest?.at>last && nonnegative(interest.id)) result.lastQuote={...name(interest.id),
      cost:nonnegative(interest.cost),ageSeconds:age(interest.at),saving:interest.saving===true};
    if (warning?.at>last && wait.seq>(proposal?.seq ?? 0) &&
        ["credits","sheet","panel","price","evidence"].includes(warning.reason))
      result.lastWait={reason:warning.reason,ageSeconds:age(warning.at)};
  }
  return {...result,...rankReport(state,name,age),skills};
}

// Read only the current bounded counters. The character never reads
// this report. Whitelist fields to keep routes, identities and raw
// inventory out of operator summaries.
export function economyReport(e,plan,level) {
  if (!e?.ledger) return {level:amount(level),available:false};
  const fields=["travel","combat","loot","recovery","resupply","death"];
  const modes=["explore","hunt","return","recover"];
  const hourly=(xp,ms)=>ms>0?Math.round(3600000*amount(xp)/ms):null;
  function totals(s) {
    if (!s) return;
    const ms=amount(s.ms), xp=amount(s.xp), linked=amount(s.linked);
    const time=Object.fromEntries(fields.map(k=>[k,amount(s[k])]));
    return {playedMs:ms,xp,xpPerHour:hourly(xp,ms),linkedXp:linked,linkedPerHour:hourly(linked,ms),
      payments:amount(s.paid),deaths:amount(s.deaths),milliseconds:time,
      balanced:fields.every(k=>Number.isSafeInteger(s[k]) && s[k]>=0) &&
        fields.reduce((a,k)=>a+time[k],0)===s.ms};
  }
  function rate(s) {
    return s?.ms>0 ? {samples:amount(s.n),playedMs:amount(s.ms),xp:amount(s.xp),
      xpPerHour:hourly(s.xp,s.ms)} : undefined;
  }
  const p=plan?.plan, l=e.losses?.last;
  const stops=record=>record?.obstacles && Object.fromEntries(
    ["higher","risk","recovery","unknown"].map(k=>[k,amount(record.obstacles[k])]));
  return {available:true,level:amount(level),sinceInstallation:totals(e.ledger),current:totals(e.window),
    ...(e.last && {last:{...totals(e.last),benchmark:amount(e.last.target),
      pressurePercent:amount(e.last.pressure),skipped:amount(e.last.skipped),
      estimatedLevelCost:e.last.estimatedCost>0?amount(e.last.estimatedCost):null,
      projectedDeathMs:amount(e.last.projectedLossMs)}}),
    ...(p && modes.includes(p.mode) && {plan:{mode:p.mode,ended:!!p.ended,
      expected:amount(p.estimate),uncertaintyBonus:amount(p.bonus),riskDeduction:amount(p.risk),
      value:amount(p.value),approachMs:amount(p.approach)}}),
    ...(plan && {ground:{firstVisits:rate(plan.fresh),revisits:rate(plan.familiar),
      ...(plan.last?.obstacles && {lastOutdoorStops:stops(plan.last)}),
      ...(plan.window?.obstacles && {currentStops:stops(plan.window)}),
      strategies:Object.fromEntries(modes.filter(k=>plan.plans?.[k]?.ms>0).map(k=>[k,rate(plan.plans[k])]))}}),
    ...(l && {lastLoss:{complete:!!l.complete,readyMs:amount(l.recovery),returnMs:amount(l.returnMs),
      extraVitaeMs:amount(l.penalized),shortfallMs:amount(l.lost),replacementMs:amount(l.replacement)}})};
}

export function readOutcomes(path,view="encounters") {
  const db=new DatabaseSync(path,{readOnly:true});
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000");
    if (view==="skills") return skillReport(db);
    if (view==="economy") {
      const row=db.prepare("SELECT memory->'economy' economy,memory->'strategy' strategy,"+
        "memory->>'level' level FROM campaign WHERE config->>'variant'='player' LIMIT 1").get();
      if (!row) throw Error("Missing player campaign");
      return economyReport(JSON.parse(row.economy),JSON.parse(row.strategy),row.level);
    }
    if (view==="portals") {
      const row=db.prepare("SELECT memory->'portalFacts' facts,memory->'portals' travel,memory->'$.discovery.openings' openings,"+
        "memory->'portalDenials' denials,memory->>'level' level,memory->>'elapsed' elapsed FROM campaign WHERE config->>'variant'='player' LIMIT 1").get();
      if (!row) throw Error("Missing player campaign");
      return portalReport(JSON.parse(row.facts),JSON.parse(row.travel),row.level,row.elapsed,
        JSON.parse(row.openings),JSON.parse(row.denials));
    }
    if (view!=="encounters") throw Error("Unknown view");
    const row=db.prepare("SELECT memory->'encounters' ledger,memory->>'level' level,"+
      "memory->>'elapsed' elapsed FROM campaign WHERE config->>'variant'='player' LIMIT 1").get();
    if (!row) throw Error("Missing player campaign");
    return outcomeReport(JSON.parse(row.ledger),row.level,row.elapsed);
  } finally {db.close();}
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length<3 || process.argv.length>4) throw Error("One journal path required");
    console.log(JSON.stringify(readOutcomes(process.argv[2],process.argv[3]),null,2));
  } catch {
    console.error("Use player_outcomes.mjs with one readable player campaign.sqlite file and an optional encounters, economy, skills or portals view.");
    process.exitCode=1;
  }
}
