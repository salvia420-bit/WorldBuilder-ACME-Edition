// Read-only route report. The Python monitor owns the denominators.
// Only aggregates and coarse map cells leave the journal projection.
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {readFileSync,writeFileSync} from "node:fs";
import {homedir} from "node:os";
import {join,resolve} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {worldToDeg} from "../nav_frame.js";
import {bands,edgeWeight,rate,reviewMs,tripWeight} from "./route_graph.js";
import {replayRoutes} from "./route_replay.mjs";

const id=value=>createHash("sha256").update(value).digest("hex").slice(0,8);
const sum=(rows,k)=>rows.reduce((n,r)=>n+(r[k] || 0),0);
function group(rows,key) {
  const result=new Map();
  for (const row of rows) {
    const k=key(row);
    if (!result.has(k)) result.set(k,[]);
    result.get(k).push(row);
  }
  return result;
}

export function outcome(t) {
  if (t.partial) return t.reason==="cutoff" ? "In progress":"Interrupted";
  if (t.deaths) return "Death";
  if (t.trophyXp) return "Trophy paid";
  if (t.near) return "Near-level fight";
  if (t.failedEntry) return "Failed entry";
  if (t.matched) return "Other fights";
  if (t.unmatched) return "Unknown fight";
  if (t.safeExit) return "Safe exit";
  if (t.purchases || t.sales || t.auras) return "Prepared";
  return "No fight";
}

function places(db) {
  const names=new Map(db.prepare("SELECT lb,name FROM dungeon").all().map(r=>[r.lb,r.name]));
  const vendors=new Map(db.prepare("SELECT wcid,name FROM entity WHERE kind='vendor'").all().map(r=>[r.wcid,r.name]));
  const describe=key=>{
    if (!key) return "Unlocated";
    const [kind,value]=key.split(":");
    if (kind==="dungeon") return names.get(+value) || "Dungeon "+value;
    if (kind==="inside") {
      const [lb,z]=value.split("@");
      return (names.get(+lb) || "Interior "+lb)+" · "+z+" m";
    }
    if (kind==="field") {
      const [x,y]=value.split(",").map(Number);
      const {ns,ew}=worldToDeg(144*x+72,144*y+72);
      return Math.abs(ns).toFixed(1)+(ns>=0?"N":"S")+" "+Math.abs(ew).toFixed(1)+(ew>=0?"E":"W");
    }
    if (kind==="shop") return (vendors.get(+value) || "Vendor "+value)+" · "+id(key);
    if (kind==="door") return "Door side "+id(key);
    if (kind==="portal") return "Portal "+value+" · "+id(key);
    if (kind==="via") return "Network exit "+value;
    if (kind==="quest") return value==="staff" ? "Banderling Camp · Warden" : "Expedition · "+value;
    return key==="continue" ? "Keep current plan":key;
  };
  return describe;
}

const direction=a=>[a.action,a.origin,a.target,a.placement || "",a.entrance || "",a.spell || "",a.destination || "",bands(a.before).join(".")].join("|");
const tracked=new Set(["door","approach","portal","travel","recall","portal-recall","attune","tie",
  "aura","study","buy","sell","pickup","delivery","reward"]);
function edges(attempts,describe) {
  const groups=group(attempts.filter(a=>tracked.has(a.action)),direction);
  return [...groups].map(([key,rows])=>{
    const a=rows[0], results=group(rows,r=>r.result);
    const to=describe(a.destination || a.target)+(a.entrance ? " via "+a.entrance:"")+
      (a.spell && ["recall","portal-recall","tie"].includes(a.action) ? " · spell "+a.spell:"");
    return {id:id(key),action:a.action,from:describe(a.origin),to,bands:bands(a.before),
      ...edgeWeight(rows),results:Object.fromEntries([...results].map(([k,v])=>[k,v.length]))};
  }).sort((a,b)=>b.elapsed-a.elapsed);
}

function geography(trips,segments,receipts,start,end,describe) {
  const cells=new Map();
  function cell(key="unknown",level) {
    const band=level>0 ? Math.floor((level-1)/5)*5+1 : 0;
    const k=key+"/"+band;
    if (!cells.has(k)) {
      const tile=key.startsWith("field:") ? key.slice(6).split(",").map(Number) : [];
      cells.set(k,{key,band,name:describe(key==="unknown" ? null:key),x:tile[0],y:tile[1],
        ms:0,visits:0,near:0,matched:0,unknown:0,deaths:0,failed:0});
    }
    return cells.get(k);
  }
  let prior,session;
  for (const seg of segments) {
    const row=cell(seg.area,seg.level);
    row.ms+=seg.ms;
    if (row!==prior || session!==seg.session) row.visits++;
    prior=row;
    session=seg.session;
  }
  for (const r of receipts) {
    const row=cell(r.area,r.player);
    if (r.near) row.near++;
    if (r.matched) row.matched++;
    else row.unknown++;
  }
  for (const t of trips) {
    if (!(t.time>start && t.time<=end)) continue;
    if (t.deaths) cell(t.lossArea,t.after?.level).deaths+=t.deaths;
    if (t.failedEntry) cell(t.entrance || t.launch,t.ready?.level).failed++;
  }
  return [...cells.values()];
}

// Every interval of played time has exactly one activity and one trip
// outcome as of the report cutoff, including an unfinished or failed trip.
export function projectWindow(j,start,end,describe=String) {
  const included=r=>r.time>start && r.time<=end;
  const trips=j.open ? [...j.trips,j.open] : j.trips;
  const byTrip=new Map(trips.map(t=>[t.id,t]));
  const segments=j.segments.filter(included), receipts=j.receipts.filter(included);
  const cells=geography(trips,segments,receipts,start,end,describe);
  const flows=new Map();
  for (const s of segments) {
    const t=byTrip.get(s.trip);
    const path=[describe(t.origin),s.kind,outcome(t)],key=JSON.stringify(path);
    const row=flows.get(key) || {path,ms:0};
    row.ms+=s.ms;
    flows.set(key,row);
  }
  const most=[...group(segments,s=>s.level).entries()].sort((a,b)=>sum(b[1],"ms")-sum(a[1],"ms"))[0];
  const markers=j.builds.filter(included);
  const opening=j.builds.findLast(b=>b.time<=start);
  const builds=[...(opening ? [opening] : []),...markers].map(b=>({
    time:b.time,mode:b.mode,epoch:b.epoch,build:b.build?.slice(0,12)}));
  return {cells,flows:[...flows.values()],ms:sum(segments,"ms"),level:most?.[0],
    near:sum(receipts,"near"),matched:sum(receipts,"matched"),unmatched:receipts.filter(r=>!r.matched).length,
    builds,mode:opening && !markers.length ? opening.mode : "mixed"};
}

function tripTable(trips,describe) {
  return [...group(trips.filter(t=>t.route),
    t=>[t.route,t.launch,t.via,t.local,bands(t.ready).join(".")].join("/"))].map(([,rows])=>{
    const t=rows[0],done=rows.filter(t=>!t.partial && t.ms>0);
    return {name:describe(t.route),from:describe(t.launch),local:t.local,via:t.via,bands:bands(t.ready),...tripWeight(rows),
      partial:rows.filter(t=>t.partial).length,partialMs:sum(rows.filter(t=>t.partial),"ms"),
      failed:sum(done,"failedEntry"),exits:sum(done,"safeExit"),trophyXp:sum(done,"trophyXp"),
      combatXp:sum(done,"combatXp"),matched:sum(done,"matched"),unmatched:sum(done,"unmatched")};
  }).sort((a,b)=>b.ms-a.ms);
}

function comparisons(reviews,describe) {
  const exceptions=reviews.filter(r=>r.disagreement || r.applied || r.missing);
  const scopes=[...group(reviews,r=>r.scope)].map(([scope,rows])=>({
    scope,n:rows.length,legacy:rows.filter(r=>r.guard==="historical").length,uncertain:sum(rows,"uncertain"),
    disagreements:sum(rows,"disagreement"),changes:sum(rows,"applied"),missing:sum(rows,"missing"),
    discounted:sum(rows,"discount"),guarded:rows.filter(r=>r.guard && r.guard!=="historical").length}));
  const show=r=>({time:r.time,pilot:r.pilot,scope:r.scope,mode:r.mode,reason:r.reason,guard:r.guard,
    baseline:describe(r.baseline),actual:describe(r.actual),suggested:describe(r.suggested),
    baselineVia:r.baselineVia,actualVia:r.actualVia,suggestedVia:r.suggestedVia,applied:!!r.applied,trial:!!r.trial,
    alternatives:r.options.map(o=>({name:describe(o.key),via:o.via,excluded:o.excluded,rate:o.rate,
      pilots:o.pilots,attempts:o.attempts,resolved:o.resolved,estimatedMs:o.estimatedMs,offers:o.offers,
      safe:o.safe,risky:o.risky,productive:o.productive,supported:o.supported,omitted:o.omitted,
      eligibleTrial:o.eligibleTrial,successes:o.successes,returns:o.loop?.returns,
      observed:o.observed && {...o.observed,trip:undefined}}))});
  return {scopes,exceptions:exceptions.map(show),examples:reviews.filter(r=>!r.disagreement).slice(-12).map(show)};
}

function preparations(j,start,end,describe) {
  const trips=j.open ? [...j.trips,j.open] : j.trips;
  const events=group(j.attempts.filter(a=>a.time<=end && a.ok),a=>a.trip);
  const result=[];
  for (const t of trips) {
    if (t.time<=start) continue;
    const rows=events.get(t.id) || [];
    const sales=rows.filter(a=>a.action==="sell" && a.counter);
    const paid=rows.filter(a=>a.action==="buy" && a.counter);
    const study=rows.filter(a=>a.action==="study");
    if (!t.scroll && !sales.length && !paid.length && !study.length) continue;
    const first=rows.find(a=>a.action==="aura" && a.end>=t.prepareAt);
    const after=first && j.receipts.filter(r=>r.trip===t.id && r.at>first.end);
    const counters=[...group([...sales,...paid].sort((a,b)=>a.start-b.start),a=>a.target)]
      .map(([key,list])=>({shop:describe(key),sold:sum(list.filter(a=>a.action==="sell"),"amount"),
        kits:sum(list.filter(a=>a.action==="buy" && a.wcid===628),"amount"),
        elixirs:sum(list.filter(a=>a.action==="buy" && a.wcid===2470),"amount"),
        potions:sum(list.filter(a=>a.action==="buy" && a.wcid===378),"amount"),
        bought:sum(list.filter(a=>a.action==="buy"),"amount"),coins:sum(list,"coins"),
        before:list[0].before.burden,after:list.at(-1).after.burden}));
    const startTime=t.prepareAt ?? t.start;
    result.push({pilot:j.pilot,time:t.started,ms:t.ms,scroll:!!t.scroll,via:t.shopTown,
      preparation:t.preparing && describe(t.preparing),hunt:t.route && describe(t.route),
      firstAuraMs:first && first.end-startTime,equipmentVerified:first?.equipped,
      afterNear:after && sum(after,"near"),
      afterMatched:after && sum(after,"matched"),afterCombatXp:after && sum(after,"xp"),
      studied:study.length,counters,partial:t.partial,outcome:outcome(t),near:t.near});
  }
  return result;
}

// This is a reporting gate, never an automatic rollout. Compare the
// same character at a similar level. Exclude a partial deployment,
// a reboot and poorly observed sessions from either side.
export function rollout(windows,pilot,count=3) {
  const rows=windows.map(w=>({...w.campaigns[pilot],...w.routes[pilot],end:w.end}));
  const trialMode=mode=>mode && !["legacy","off","mixed","shadow"].includes(mode);
  const live=rows.findLastIndex(r=>trialMode(r.mode) || r.builds.some(b=>trialMode(b.mode)));
  if (live<0) return {state:rows.at(-1)?.builds.at(-1)?.mode || "unseen"};
  const {mode,build,epoch}=rows[live].builds.findLast(b=>trialMode(b.mode));
  const level=rows[live].level;
  const comparable=r=>r.covered && r.builds[0]?.build===build && r.builds[0]?.epoch===epoch &&
    r.playedSec>=1200 && r.burdenObservedSec>=.8*r.playedSec &&
    r.staminaObservedSec>=.8*r.playedSec && r.level>0 && Math.abs(r.level-level)<=Math.max(1,.12*level);
  // A later switch back to shadow supplies control observations too.
  // Use all clean windows of this build and scope, including zero wins.
  const baseline=rows.filter(r=>["off","shadow"].includes(r.mode) && comparable(r));
  const treatment=rows.filter(r=>r.mode===mode && comparable(r));
  function stats(set) {
    const ms=sum(set,"playedSec")*1000;
    const share=(k,d)=>sum(set,d)>0 ? sum(set,k)/sum(set,d) : null;
    return {windows:set.length,ends:set.map(r=>r.end),rate:rate(sum(set,"near"),ms),
      applied:sum(set,"applied"),ms,near:sum(set,"near"),deaths:sum(set,"death"),
      losses:share("death","playedSec"),exhaustion:share("exhaustedSec","staminaObservedSec"),
      overload:share("overCapacitySec","burdenObservedSec")};
  }
  const control=stats(baseline),trial=stats(treatment);
  let state="collecting";
  if (control.windows>=count && trial.windows>=count && trial.applied) {
    state=trial.rate>control.rate && trial.losses<=control.losses &&
      trial.exhaustion<=control.exhaustion && trial.overload<=control.overload ? "review":"hold";
  }
  return {state,mode,build,epoch,count,control,trial};
}

export function report(root,names,end,windows=6,warmup=12) {
  const start=end-windows*reviewMs;
  const flags=["--home",root,"--encounters","--windows",String(windows),"--end",String(end/1000),"--jev-status"];
  const stats=JSON.parse(execFileSync("python3",["-B",fileURLToPath(new URL("./review.py",import.meta.url)),
    ...flags,...names],{encoding:"utf8",maxBuffer:67108864}));
  const db=new DatabaseSync(join(root,"world.sqlite"),{readOnly:true});
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    const describe=places(db);
    const {journals,reviews}=replayRoutes(root,names,db,{start,end,warmup:warmup*3600000});
    const trips=[],attempts=[],cases=[];
    for (const j of journals.values()) {
      trips.push(...j.trips.filter(t=>t.time>start && t.time<=end));
      if (j.open) trips.push(j.open);
      attempts.push(...j.attempts.filter(a=>a.time>start && a.time<=end),
        ...j.pending.map(a=>({...a,ok:null,result:"in progress"})));
      cases.push(...preparations(j,start,end,describe));
    }
    for (const [i,w] of stats.windows.entries()) {
      const from=start+i*reviewMs, until=from+reviewMs;
      w.routes={};
      for (const [name,j] of journals) {
        const r=w.routes[name]=projectWindow(j,from,until,describe);
        const active=reviews.filter(d=>d.pilot===name && d.time>from && d.time<=until);
        r.applied=sum(active,"applied");
        r.suggestions=sum(active,"disagreement");
        const q=w.campaigns[name];
        r.clockDeltaMs=Math.round(r.ms-1000*q.playedSec);
        r.covered=Math.abs(r.clockDeltaMs)<=50 && r.near===q.near && r.matched===q.matched && r.unmatched===q.unmatched;
      }
    }
    return {...stats,start,end,names,warmup,edges:edges(attempts,describe),trips:tripTable(trips,describe),
      comparisons:comparisons(reviews,describe),cases:cases.sort((a,b)=>a.time-b.time),
      rollout:Object.fromEntries(names.map(name=>[name,rollout(stats.windows,name)]))};
  } finally {db.close();}
}

export function render(data) {
  const template=readFileSync(new URL("./route_report.html",import.meta.url),"utf8");
  return template.replace("<!--DATA-->",()=>JSON.stringify(data).replaceAll("<","\\u003c"));
}

function main() {
  const {values:v,positionals}=parseArgs({allowPositionals:true,options:{
    home:{type:"string"},end:{type:"string"},windows:{type:"string",default:"6"},
    warmup:{type:"string",default:"12"},html:{type:"string"},json:{type:"string"}}});
  const root=resolve(v.home || process.env.DERETH_HOME || join(homedir(),".local/share/dereth"));
  const end=v.end===undefined ? Math.floor(Date.now()/1000) : Number(v.end);
  if (!positionals.length || !positionals.every(n=>/^[a-z][a-z0-9-]{0,38}$/.test(n)) ||
      !Number.isSafeInteger(end) || !(end>0 && end*1000<=Date.now()) ||
      !Number.isSafeInteger(+v.windows) || +v.windows<1 || !Number.isSafeInteger(+v.warmup) || +v.warmup<0)
    throw Error("Provide pilot IDs, a completed Unix second, positive window count and nonnegative warmup hours.");
  const data=report(root,[...new Set(positionals)],end*1000,+v.windows,+v.warmup);
  if (v.html) writeFileSync(v.html,render(data));
  if (v.json) writeFileSync(v.json,JSON.stringify(data)+"\n");
  if (!v.html && !v.json) console.log(JSON.stringify(data));
}
if (process.argv[1] && fileURLToPath(import.meta.url)===resolve(process.argv[1])) main();
