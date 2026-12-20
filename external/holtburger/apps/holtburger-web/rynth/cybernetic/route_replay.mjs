// Compare only choices the controller actually listed. Unselected trips
// have no outcomes. Never run today's inventory or safety checks backwards
// on a historic character using their current sheet.
import { compareRoutes } from "./route_graph.js";
import { routeFeed, routeSnapshot, routeWorld } from "./route_feed.mjs";

function dungeons(db) {
  const byName=new Map();
  for (const {lb,name} of db.prepare("SELECT lb,name FROM dungeon").iterate())
    byName.set(name,byName.has(name) ? null : "dungeon:"+lb);
  return byName;
}

function scoutArea(key) {
  const m=/^scout::(\d+),(\d+)$/.exec(key);
  return m && "field:"+Math.floor(+m[1]/6)+","+Math.floor(+m[2]/6);
}

function legacyChoices(e,sites) {
  if (!e.alternatives?.length || e.protected || !e.ready?.level) return;
  if (e.type==="dungeon-plan") {
    return [{key:e.actual},...e.alternatives.map(([name,score])=>{
      const key=sites.get(name);
      return {key:key || "unknown",excluded:!key ? "ambiguous-site" :
        !(score>=e.hurdle) ? "hurdle" : undefined};
    })];
  }
  // Old surface journals only kept the top three ordinary alternatives.
  // A 24 m scout tile can be joined to a 144 m prospect. Never propose
  // trading a combat, shop or quest action for such a walk.
  if (e.type==="decision" && e.actual.startsWith("scout::")) {
    const keys=[e.actual,...e.alternatives].map(scoutArea);
    if (!keys[0]) return;
    const unique=new Set(keys.filter(Boolean));
    if (unique.size>1) return [...unique].map(key=>({key}));
  }
}

// Earlier controllers could ask twice while waiting on a building mesh.
// Only the tick which actually launches the walk can own its outcome.
function buyerOutcome(j,r,selected) {
  if (!selected || r.actual==="continue") return;
  const remote=r.baseline==="continue";
  const departure=j.choices.find(e=>e.session===r.session && e.at===r.at &&
    e.seq>r.seq && e.type===(remote ? "field-transit-plan":"decision") && e.actual===r.actual);
  if (!departure) {
    if (r.applied) {
      r.applied=false;
      r.guard="no-departure";
    }
    return;
  }
  const trip=remote && [...j.trips,j.open].find(t=>t && t.session===r.session &&
    t.shopDepart===r.at && t.preparing===r.actual && t.shopTown===r.actualVia);
  const a=j.attempts.find(a=>a.session===r.session && a.target===r.actual &&
    a.action==="approach" && (remote ? a.trip===trip?.id && a.start>=r.at : a.seq===departure.seq));
  if (!a) {
    if (trip?.failedEntry && !trip.partial) selected.observed={reached:false,ms:trip.end-r.at};
    return;
  }
  if (!remote && r.actualVia && r.actualVia!==a.entrance) return;
  const leave=j.choices.find(e=>e.session===r.session && e.seq>a.seq &&
    e.type==="decision" && e.actual!==a.target);
  const paid=j.attempts.filter(p=>p.session===a.session && p.target===a.target && p.counter &&
    p.ok && p.seq>a.seq && (!leave || p.seq<leave.seq));
  const quantity=(kind,wcid)=>paid.reduce((n,p)=>n+(p.action===kind && (!wcid || p.wcid===wcid) ? p.amount:0),0);
  selected.observed={reached:a.ok,ms:a.end-r.at,sold:quantity("sell"),elixirs:quantity("buy",2470)};
}

export function replayRoutes(root,names,db,{start,end,warmup=12*3600000}={}) {
  const sites=db?dungeons(db):new Map(), reviews=[];
  const feed=routeFeed(root,names,{...(db ? routeWorld(db) : {}),onChoice:e=>{
    if (e.time<=start || e.time>end) return;
    const {pilot,session,seq,time,at,here,trip,ready,mode,build,epoch}=e;
    const stamp={pilot,session,seq,time,at,here,trip,level:ready?.level,mode,build};
    if (e.type==="route-choice") {
      const {scope,actual,baseline,suggested,applied,reason,guard,trial,missing,discount,uncertain,options}=e;
      const {baselineVia,actualVia,suggestedVia}=e;
      reviews.push({...stamp,scope,actual,baseline,suggested,baselineVia,actualVia,suggestedVia,applied,reason,guard,trial,
        missing,discount,uncertain,options});
      return;
    }
    if (mode!=="legacy" && mode!=="off") return;
    const choices=legacyChoices(e,sites);
    if (!choices || choices.length<2) return;
    const snapshot=routeSnapshot(feed.journals,pilot,{time,epoch,here,at,state:ready});
    const scope=e.type==="decision" ? "scout":"dungeon";
    const {index,reason,rows,discount,uncertain,missing}=compareRoutes(snapshot,choices,ready,{canTrial:false,scope});
    const actual=choices[0].key;
    reviews.push({...stamp,scope,baseline:actual,actual,
      suggested:choices[index].key,reason,options:rows,applied:false,discount,uncertain,missing,
      rejected:e.reason,guard:"historical"});
  }});
  const journals=feed.refresh(Math.max(0,start-warmup),end);

  // Labels are attached only AFTER the forward pass. For a scout
  // we know the outcome of that walk but not the yield of an entire hunt.
  for (const r of reviews) {
    r.disagreement=r.suggested!==r.baseline || r.suggestedVia!==r.baselineVia;
    const j=journals.get(r.pilot);
    const t=r.scope==="buyer" || r.scope==="scout" ? undefined :
      j.trips.find(t=>t.session===r.session && t.route===r.actual && t.depart===r.at && t.via===r.actualVia);
    const selected=r.options.find(o=>!o.excluded && o.key===r.actual && o.via===r.actualVia);
    if (t && !t.partial && t.ms>0 && selected)
      selected.observed={trip:t.id,near:t.near,ms:t.ms,deaths:t.deaths,exhausted:t.exhausted,overload:t.overload};
    if (r.scope==="buyer") buyerOutcome(j,r,selected);
    if (r.scope==="scout" && selected) {
      const walk=j.attempts.find(a=>a.session===r.session && a.start===r.at && a.seq>=r.seq &&
        a.action==="walk" && scoutArea(a.target)===r.actual);
      if (typeof walk?.ok==="boolean") selected.observed={walk:walk.result,ms:walk.ms};
    }
  }
  return {journals,reviews};
}
