// Local empirical model. No imports from the atlas, quest catalog or other journals.
// Retain bounded evidence, never dialogue, live GUIDs or permission to transfer.
import { solve } from "./regression.js";
import { roomToExplore } from "./player_encounters.js";
import { REVIEW_MS } from "./player_economy.js";
import { openHeading, smallShare, weakReward } from "./player_field.js";
import { portalAppraisals, portalView, reportsContact } from "./player_portals.js";
import { tile, distance } from "./planner.js";
import { isEnvCellId } from "../nav_frame.js";

const pos=({objCellId,x,y,z})=>({objCellId,x,y,z});
const clamp=(v,lo,hi)=>Math.min(hi,Math.max(lo,v));
const priceMemory=6*3600000;
function trim(rows,n) {
  const keys=Object.keys(rows);
  if (keys.length>n) {
    keys.sort((a,b)=>rows[a].at-rows[b].at);
    for (const k of keys.slice(0,keys.length-n)) delete rows[k];
  }
}
// Fingerprints are for ranking and detecting repetition only. A collision
// must never be sufficient to issue a pickup, a transfer or an attack.
function fingerprint(s) {
  let n=2166136261;
  for (let i=0;i<s.length;i++) n=Math.imul(n^s.charCodeAt(i),16777619);
  return n>>>0;
}
const tokens=s=>s.split(" ").filter(Boolean).slice(0,160).map(fingerprint);
const clean=s=>typeof s==="string" ? s.slice(0,96).toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim() : "";
// Match a previously seen complete label even if the item is absent.
// Ambiguous labels stay unbound. This supplies a search lead only.
function mentionedSource(lines,sources) {
  const labels=new Map();
  for (const s of Object.values(sources)) if (s.n>=2 && s.label) {
    if (!labels.has(s.label)) labels.set(s.label,s.item);
    else if (labels.get(s.label)!==s.item) labels.set(s.label,null);
  }
  if (!labels.size) return;
  const words=lines.split(" ").slice(0,160), found=new Set();
  for (let i=0;i<words.length;i++) for (let n=1;n<=Math.min(8,words.length-i);n++) {
    const phrase=words.slice(i,i+n).join(" ");
    const id=fingerprint(phrase);
    if (labels.has(id)) found.add(labels.get(id));
  }
  if (found.size===1) return [...found][0];
}
function contexts(words,name) {
  const phrase=tokens(name), keys=[];
  if (!phrase.length || phrase.length>12) return keys;
  for (let i=0;i<=words.length-phrase.length;i++) {
    if (!phrase.every((w,j)=>words[i+j]===w)) continue;
    // Learn local two-word frames around observed entity labels. The
    // language is irrelevant. No vocabulary is supplied to this model.
    if (i>=2) keys.push("l:"+words[i-2]+":"+words[i-1]);
    const j=i+phrase.length;
    if (j+1<words.length) keys.push("r:"+words[j]+":"+words[j+1]);
    if (i && j<words.length) keys.push("b:"+words[i-1]+":"+words[j]);
    if (keys.length>=6) break;
  }
  return keys;
}

export function discovery(c) {
  const m=c.memory;
  const portalBook=c.portalBook=portalAppraisals(c);
  const db=m.discovery ??= {jobs:{},responses:{},patterns:{},sources:{},episodes:[],
    effects:{},skills:{},routes:{},updates:0,plans:0};
  const {jobs,responses}=db;
  const host=c.bot.host;
  const open=j=>j?.status==="open";
  const active=()=>Object.values(jobs).filter(open);
  const has=(items,wcid)=>items.some(i=>i.wcid===wcid);
  const context=()=>isEnvCellId(host.snap.pose.objCellId)?"inside":"outside";
  let lastKill, lastDelivery;
  const recentKills=[];
  const acquisition=new Map();
  const picks=new Map();
  function episode(kind,fields) {
    db.episodes.push({at:c.now,kind,...fields});
    if (db.episodes.length>96) db.episodes.shift();
  }
  function remember(id,j) {
    if (!jobs[id] && Object.keys(jobs).length>=48) {
      // Completed history expires before unresolved work.
      const oldest=Object.values(jobs).sort((a,b)=>Number(open(a))-Number(open(b)) || a.at-b.at)[0];
      delete jobs[oldest.id];
    }
    jobs[id]=j;
  }
  function evidence(id,kind,changed) {
    const key=kind+":"+id;
    const e=db.effects[key] ??= {wins:0,tries:0};
    const probability=(e.wins+1)/(e.tries+2);
    e.at=c.now;
    e.tries++;
    if (changed) e.wins++;
    trim(db.effects,192);
    return {surprise:Math.abs(Number(changed)-probability),tries:e.tries};
  }
  // Credit the option across multiple actions. A successful click is not
  // a reward in itself. Decay eligibility by steps and elapsed play time.
  function credit(j,action,reward,terminal=false) {
    const phase=j.needed?"collect":"deliver";
    const key=phase+":"+action;
    db.skills[key] ??= {value:0,n:0};
    const trace=j.trace ??= [];
    trace.push({key,at:c.now});
    if (trace.length>8) trace.shift();
    const seen=new Set();
    for (let i=trace.length-1;i>=0;i--) {
      const prev=trace[i];
      if (seen.has(prev.key)) continue;
      seen.add(prev.key);
      const skill=db.skills[prev.key];
      const decay=.82**(trace.length-1-i)/(1+Math.max(0,c.now-prev.at)/1800000);
      const delta=reward-skill.value;
      skill.value+=decay*delta/Math.sqrt(1+ ++skill.n);
    }
    if (terminal) j.trace=[];
    db.updates++;
  }
  function reportable(j,items) {
    return open(j) && j.needed>0 && j.found.filter(w=>has(items,w)).length>=j.needed;
  }
  function requestFor(id) { return open(jobs[id])?jobs[id]:undefined; }
  function talk(p,row,lines,items,matched) {
    const id=p.id, signature=fingerprint(lines), prior=responses[id];
    const same=prior?.signature===signature;
    const repeats=same?Math.min(32,prior.repeats+1):0;
    const r=responses[id]={at:c.now,signature,repeats};
    trim(responses,128);
    const before=jobs[id];
    const old=open(before)?before:undefined;
    const done=p.reason==="report" && reportable(old,items) && !same && !p.collect;
    p.response=same?"repeat":prior?"changed":"new";
    if (done) {
      // "reported" means returned with the collection and heard a new
      // response. Do not infer a quest reward or permission to use an item.
      old.status="reported";
      old.at=c.now;
      credit(old,"report",1,true);
    }
    const need=p.collect;
    const fresh=need || p.requested;
    if (fresh && !(before && !open(before) && before.signature===signature) &&
        !(open(before) && before.needed && !need)) {
      const itemType=need?p.collectionType:undefined;
      const keep=open(before) && (need ? before.itemType===itemType : !before.needed);
      const j=keep?before:{id,...pos(row),wcid:row.wcid,found:[],wanted:[],prey:[],start:c.now};
      if (!need && !p.ambiguous) j.lead=mentionedSource(lines,db.sources);
      // Preserve associations on a differently phrased reminder. Only
      // fresh client checks can turn these prior leads into an action.
      if (need) {
        j.needed=Math.max(j.needed || 0,need);
        j.itemType=itemType;
        // Evidence predating the request must still be recent and carried.
        for (const i of items) if (i.itemType===itemType && i.wcid && !j.found.includes(i.wcid) &&
          Object.entries(m.places).some(([k,v])=>k.startsWith("take:"+i.wcid+":") &&
            v.success && c.now-v.at<900000) && j.found.length<12) j.found.push(i.wcid);
      }
      Object.assign(j,{at:c.now,signature,status:"open"});
      remember(id,j);
      for (const i of matched) bind(id,i.wcid);
      credit(j,"talk",same?-.35:.18);
    } else if (old && !done) {
      // A reminder that omits the quantity cannot cancel earlier evidence.
      credit(old,p.reason==="report"?"report":"talk",same?-.4:0);
    }
    if (p.reason==="report" && !done) r.retry=c.now+Math.min(1800000,60000*2**Math.min(repeats,5));
    if (!fresh && lines && !p.ambiguous && p.reason!=="report") {
      // A learned frame can suggest a second look at an observed item.
      // It cannot turn an inferred statement into transfer authorization.
      const words=tokens(lines);
      const possible=items.filter(i=>i.name && i.wcid && predicts(words,i.name));
      if (possible.length===1) r.hint=possible[0].wcid;
    }
    episode("reply",{id,response:p.response,needed:need||0,remaining:!!requestFor(id)});
    return {pending:!!requestFor(id),novel:!same && (!prior || done || !!fresh && !old)};
  }
  function predicts(words,name) {
    return contexts(words,clean(name)).some(k=>{
      const frame=db.patterns[k];
      return frame?.wins>=2 && frame.wins>frame.misses*2;
    });
  }
  function bind(id,wcid,hunt=false) {
    const j=requestFor(id);
    if (!j || j.needed || !wcid) return;
    const ids=hunt?j.prey:j.wanted;
    if (!ids.includes(wcid) && ids.length<8) ids.push(wcid);
  }
  function delivered(p,normalized,lines,ok) {
    const j=requestFor(p.id);
    if (!j || j.needed || !j.wanted.includes(p.itemWcid)) return;
    for (const key of new Set(contexts(tokens(lines),normalized))) {
      const frame=db.patterns[key] ??= {wins:0,misses:0};
      if (ok) frame.wins++; else frame.misses++;
      frame.at=c.now;
    }
    trim(db.patterns,96);
    credit(j,"give",ok?1:-.65,true);
    j.status=ok?"delivered":"uncertain";
    j.at=c.now;
    if (ok) lastDelivery={id:p.id,item:p.itemWcid,at:c.now};
    episode("transfer",{id:p.id,item:p.itemWcid,ok});
  }
  function acquired(wcid,request,kind) {
    if (!wcid) return;
    for (const j of active()) {
      if (j.needed) {
        if (j.id!==request || j.found.includes(wcid) || j.found.length>=12) continue;
        j.found.push(wcid);
      } else if (!j.wanted.includes(wcid)) continue;
      j.at=c.now;
      credit(j,kind,.55);
      episode("acquired",{id:j.id,item:wcid,via:kind});
    }
  }
  // A recently observed kill is a candidate source only when a matching
  // nearby open corpse contains the object AND that exact pickup arrived.
  function kill(row,single,objective=false) {
    while (recentKills.length && c.now-recentKills[0].at>=12000) recentKills.shift();
    lastKill={at:c.now,alone:!recentKills.length};
    if (single && row?.wcid && row.label && c.now-row.at<=8000)
      Object.assign(lastKill,pos(row),{wcid:row.wcid,label:row.label,guid:row.guid,objective});
    recentKills.push(lastKill);
    if (recentKills.length>12) recentKills.shift();
  }
  const freshKill=()=>!!lastKill && c.now-lastKill.at<12000;
  const nearbyFind=corpse=>!!lastKill && !lastKill.objective && c.now-lastKill.at<=4000 &&
    corpseSource(corpse,1.5)===lastKill;
  function corpseSource(corpse,reach) {
    if (!freshKill()) return;
    const victim=host.TryGetObjectInstanceIdProperty?.(corpse,18);
    const name=host.TryGetObjectName(corpse)?.toLowerCase();
    const position=host.TryGetObjectPosition(corpse);
    if (!position?.objCellId || !name || !victim && recentKills.length>=12) return;
    if (reach && !(distance(host.snap.pose,position)<=reach)) return;
    // Multi-kill searches need one unique match. An unknown neighbour or
    // a second possible source keeps the ordinary search eligible.
    let matched;
    for (const k of recentKills) {
      if (c.now-k.at>=12000 || victim && k.guid && victim!==k.guid) continue;
      if (!k.label) return;
      if (!name.endsWith(" "+k.label) || !(distance(k,position)<6)) continue;
      if (matched) return;
      matched=k;
    }
    return matched;
  }
  // A book entry exists only while its corpse is in view. Repeated scans
  // count once. Never remember its GUID, a refusal or an interrupted visit.
  let visits=new WeakMap();
  function search(corpse,entry,skipLimit,onSkip) {
    let visit=visits.get(entry);
    if (visit===null) return true;
    if (!visit) {
      const k=corpseSource(corpse);
      if (!k || k.objective || k.visited) { visits.set(entry,null); return true; }
      k.visited=true;
      const row=db.searches?.[k.wcid];
      const skip=!!(row?.dry>=4 && c.now-row.at<1800000 && row.skips<skipLimit(k.wcid));
      visit={wcid:k.wcid,skip,kill:k};
      visits.set(entry,visit);
      if (skip) {
        row.skips++;
        if (k===lastKill) onSkip();
        c.emit("search-skipped",{wcid:k.wcid,dry:row.dry});
        return false;
      }
    }
    if (visit.skip && !skipLimit(visit.wcid)) visit.skip=false;
    return !visit.skip;
  }
  function searched(entry,taken,attempted,optional) {
    const visit=visits.get(entry);
    if (!visit || visit.skip) return;
    visits.set(entry,null);
    // A failed transfer is not evidence of poor contents. Never shorten
    // settlement after a transfer, or for a newer overlapping kill.
    if (attempted && !taken) return;
    const early=!!optional && attempted===false && !taken && visit.kill===lastKill;
    const rows=db.searches ??= {};
    const old=rows[visit.wcid];
    const dry=taken?0:1+(old && c.now-old.at<1800000 ? old.dry : 0);
    rows[visit.wcid]={at:c.now,dry,skips:0};
    trim(rows,96);
    c.emit("searched",{wcid:visit.wcid,dry,taken,early});
    return early;
  }
  function pickup(guid,corpse,items,ordinary=false) {
    if (!corpse || host.GetGroundContainerId?.()!==corpse ||
        !host.GetContainerContents?.(corpse)?.includes(guid) || items.some(i=>i.guid===guid)) return;
    const wcid=host.TryGetObjectWcid(guid);
    if (!wcid || picks.size>=16) return;
    // The looser search match cannot teach a quest source. For that we
    // still need an isolated kill and an actual inventory receipt.
    const source=lastKill?.alone ? corpseSource(corpse)?.wcid : undefined;
    const nameOnItem=clean(host.TryGetObjectName(guid));
    picks.set(guid,{wcid,at:c.now,source,corpse,ordinary,label:nameOnItem.length>=3?fingerprint(nameOnItem):null});
  }
  function observe(items) {
    for (const [guid,p] of picks) {
      if (c.now-p.at>10000) { picks.delete(guid); continue; }
      const item=items.find(i=>i.guid===guid && i.wcid===p.wcid);
      if (!item) continue;
      picks.delete(guid);
      acquired(p.wcid,null,"loot");
      if (p.ordinary) c.economy?.costs?.acquired(p.wcid,item.stackSize ?? 1,c.now-p.at);
      // Sale provenance only. Record a personally received singleton,
      // even when overlapping kills leave its source uncertain. Neither
      // the offer nor the completed pickup authorizes a future sale.
      if (p.ordinary && !item.equipMask && item.stackSize===1 && item.value>0 &&
          [1,2,4,128].includes(item.itemType) && !item.attuned && !item.bonded) {
        const goods=db.goods ??= {};
        goods[guid]={wcid:p.wcid,type:item.itemType,value:item.value,at:c.now};
        trim(goods,128);
      }
      if (!p.source) continue;
      const key=p.source+":"+p.wcid;
      const e=db.sources[key] ??= {creature:p.source,item:p.wcid,n:0,label:p.label};
      if (e.label!==p.label) e.label=null;
      if (acquisition.get(key)===p.corpse) continue;
      if (acquisition.size>=96) acquisition.delete(acquisition.keys().next().value);
      acquisition.set(key,p.corpse);
      e.n++; e.at=c.now;
      trim(db.sources,96);
      episode("source",{creature:p.source,item:p.wcid,observations:e.n});
    }
  }
  function leads(j,wcid) {
    return j.prey.includes(wcid) || targets(j).some(w=>db.sources[wcid+":"+w]?.n>=2);
  }
  // Receipts come only from isolated kills. Spend a lead once, even
  // when the body disappears or the chosen walk never gets there.
  function kitLead(wcid,level,uncertain,cheapWins) {
    const type=m.types?.[wcid];
    if (!wcid || !(level>0 && level<.7*m.level) || type?.level!==level || type.variable) return;
    const since=c.now-priceMemory;
    for (const item of m.kitTypes) {
      const src=db.sources[wcid+":"+item], vital=m.kitVitals?.[item];
      if (vital!==1 && !(vital==null && uncertain)) continue;
      if (src?.creature!==wcid || src.item!==item || !(src.n>=2 && src.at>since && src.at<=c.now) ||
          src.tried===src.at) continue;
      const last=db.searches?.[wcid];
      if (last?.at>=src.at && last.dry>=3) continue;
      if (cheapWins(wcid,level,since)) return item;
    }
  }
  function targets(j) { return j.wanted.length || !j.lead ? j.wanted : [j.lead]; }
  // Unappraised sightings only survive in the current session and life.
  let glimpses={}, highApproach;
  const streetStops=new Map();
  const recentGlimpse=key=>glimpses[key] && c.now>=glimpses[key].at && c.now-glimpses[key].at<=1200000;
  function reset() {
    glimpses={};
    highApproach=undefined;
    streetStops.clear();
    portalBook.reset();
    picks.clear(); visits=new WeakMap(); recentKills.length=0; lastKill=lastDelivery=undefined;
    endSearch("interrupted");
    delete db.smaller;
    delete db.range;
  }

  // Rank only candidates that passed the client's action and route checks.
  // Future steps are hypotheses. Rebuild the graph on every real decision.
  function plan(options,items) {
    if (!options.length) return;
    const tasks=active();
    if (!tasks.length) return;
    const ordered=options.filter(g=>g.interaction || g.contact || g.kind==="hunt")
      .sort((a,b)=>b.score-a.score);
    if (!ordered.length) return;
    const own=new Set(items.map(i=>i.wcid));
    for (const j of tasks) {
      const ready=reportable(j,items);
      const facts=new Set(), actions=[];
      const add=(g,need,effect,action)=>actions.push({g,need,add:[effect],action,
        cost:g?1+g.distance/24:1});
      if (j.needed) {
        const types=new Set(j.found.filter(w=>own.has(w)));
        for (const g of ordered) {
          if (types.size>=j.needed) break;
          if (g.kind!=="take" || g.request!==j.id || types.has(g.wcid)) continue;
          types.add(g.wcid);
          add(g,[],"held:"+g.wcid,"take");
        }
        for (const w of types) if (own.has(w)) facts.add("held:"+w);
        const report=ordered.find(g=>g.contact===j.id ||
          (g.kind==="talk" && g.reason==="report" && g.wcid+":"+tile(g)===j.id));
        if (types.size>=j.needed) add(report,[...types].map(w=>"held:"+w),"resolved","report");
        // A partial collection is useful before the final object streams in.
        else for (const a of actions) a.add.push("resolved");
      } else {
        const target=ordered.find(g=>g.contact===j.id ||
          (["give","talk"].includes(g.kind) && g.wcid+":"+tile(g)===j.id));
        for (const w of targets(j)) {
          const held="held:"+w;
          if (own.has(w)) facts.add(held);
          const sources=new Set();
          for (const g of ordered.slice(0,64)) {
            if (g.kind==="take" && g.wcid===w || g.kind==="retrieve" && g.itemWcid===w)
              add(g,[],held,g.kind);
            if (g.kind==="hunt" && sources.size<4 && !sources.has(g.wcid) &&
                (j.prey.includes(g.wcid) || db.sources[g.wcid+":"+w]?.n>=2)) {
              sources.add(g.wcid);
              add(g,[],"search:"+g.wcid,"hunt");
              add(null,["search:"+g.wcid],held,"loot");
            }
          }
          add(target,[held],"resolved",target?.kind==="give"?"give":"talk");
        }
        if (!targets(j).length) for (const g of ordered.slice(0,64))
          if (g.kind==="hunt" && j.prey.includes(g.wcid)) add(g,[],"resolved","hunt");
      }
      if (!actions.some(a=>a.g)) continue;
      const result=solve(facts,actions,["resolved"],96);
      const first=result?.steps[0];
      const g=first?.g;
      if (!g || g.plan || (ready && g.kind==="take")) continue;
      const skill=db.skills[(j.needed?"collect":"deliver")+":"+first.action];
      g.plan={id:j.id,steps:result.steps.map(a=>a.action)};
      g.score+=clamp(13+12*(skill?.value || 0)-result.cost,1,22);
    }
  }

  // Low-level movement failures apply to one starting room. They must not
  // overwhelm a successful approach from another side, or become evidence
  // against the predicted effect of actually using an object.
  function adjust(g,from,prior) {
    const path=db.routes[from+":"+g.key];
    const history=db.effects[context()+":"+g.kind+":"+(g.wcid || tile(g))];
    const belief=history?(history.wins+1)/(history.tries+2):.5;
    const visits=history?.tries || 0;
    const novelty=6/Math.sqrt(1+visits);
    const uncertainty=4*belief*(1-belief)/Math.sqrt(1+visits);
    const strategy=db.skills[context()+":"+g.kind];
    const bias=clamp(8*(strategy?.value||0)+novelty+4*uncertainty-5, -10,10);
    // A failed approach can be tried again on a genuine change of origin.
    const routeCost=path && c.now-path.at<300000 ? Math.min(50,path.misses*12) : 0;
    const past=m.places[g.key];
    const failures=!path && past?.outcome==="blocked" && past.cost===0 ? 0 : Math.min(4,prior);
    return bias-Math.max(routeCost,10*failures);
  }
  function exhausted(g,from) {
    const path=db.routes[from+":"+g.key];
    if (!path || path.misses<2 || path.at<m.progress || c.now-path.at>300000) return false;
    // The graph can change with door state. Only suppress another dry
    // attempt when no new room has been discovered in the meantime.
    return path.discoveries===m.metrics.discoveries;
  }
  // Learn the relative return only from unambiguous combat receipts.
  // Share the same baseline across targets. Shrink small samples toward
  // neutral so a single unusually large payment has limited influence.
  function earned(wcid,gain,level) {
    if (!wcid || !(gain>0)) return;
    fieldGain(gain,level);
    const yields=db.yields ??= {};
    const row=yields[wcid] ??= {n:0,mean:0};
    const age=c.now-row.at;
    // Keep a longer comparison only across gaps in the one-hour
    // ranking. An older price can veto a routine pull, never earn a
    // bonus or change the short-term ranking of other opponents.
    if (age>=3600000 || age<0) {
      if (age>=3600000 && age<priceMemory) row.earlier ??= {n:Math.min(row.n,8),mean:row.mean};
      else delete row.earlier;
      row.n=0; row.mean=0;
    }
    row.at=c.now;
    row.latest=gain;
    row.n++;
    row.mean+=(gain-row.mean)/Math.min(row.n,8);
    if (row.n>=8) delete row.earlier;
    else if (row.earlier) {
      const r=row.earlier;
      r.n=Math.min(r.n+1,8);
      r.mean+=(gain-r.mean)/r.n;
    }
    trim(yields,128);
  }
  function payoff(wcid) {
    const row=db.yields?.[wcid];
    if (!row || c.now-row.at>=3600000) return 0;
    let total=0,weight=0;
    for (const p of Object.values(db.yields)) if (c.now-p.at<3600000) {
      const w=Math.min(p.n,8);
      total+=p.mean*w;
      weight+=w;
    }
    return clamp(8*Math.log2(row.mean*weight/total),-14,14)*row.n/(row.n+2);
  }
  // When the player has outgrown the local opponents, occasionally try
  // another direction. Only paid kills contribute to this comparison.
  const deadline=t=>t.duration ?? 150000;
  const atEdge=(trip,d)=>trip.radius===300 ? d>=.75*trip.radius :
    trip.radius>300 && d>=Math.max(260,trip.radius*.55);
  // Recent attackers can keep the player busy for several seconds after
  // the last reward. Measure the pace between receipts, then allow one
  // short window to reassess the same cluster while clear of threats.
  function promisingGround() {
    const t=db.outing, edge=t?.edge, pose=host.snap.pose;
    if (!(edge?.kills>=3) || !edge.center || t.unsafe || t.dry || context()!=="outside" ||
        c.now<t.start || c.now-t.start>=deadline(t) || c.now<edge.last || c.now-edge.last>25000 ||
        !atEdge(t,distance(edge.center,t.home)) || !(distance(pose,edge.center)<=120) ||
        m.danger[tile(t.home)]>c.now || m.danger[tile(edge.center)]>c.now || m.danger[tile(pose)]>c.now) return false;
    // Another equally cheap patch must pay substantially faster to
    // end a search early. A genuine gain per win keeps its chance.
    const mean=edge.total/edge.kills;
    const routine=t.lowCost && !t.peer && mean<=1.1*t.mean &&
      smallShare(m.encounters,m.level,c.now,mean);
    const pace=t.radius===300 || routine ? 1.25 : .8;
    return mean>=.9*t.mean &&
      (edge.total-edge.initial)/Math.max(12000,edge.last-edge.start)>=pace*t.rate;
  }
  function settleGround() {
    if (!promisingGround()) return false;
    endSearch("settled");
    return true;
  }
  // A steady series of wins on the move can leave the last cluster
  // behind. Once per undirected, low-cost outing, make the last paid
  // position the return point. A new stretch must pay for itself too.
  function extendSearch(t,pose,d) {
    const edge=t.lastEdge;
    if (!t.exploring || t.extended || t.peer || t.unsafe || t.dry || t.toward || t.sought ||
        !atEdge(t,d) || !edge || !atEdge(t,distance(edge,t.home)) || distance(edge,pose)>144 ||
        !(c.now>=edge.at && c.now-edge.at<45000 && t.priorPay>=t.start &&
          t.priorPay<=t.lastPay && t.lastPay<=c.now && c.now-t.priorPay<60000) ||
        !(t.kills>=3 && t.total>=.8*t.kills*t.mean && t.total>=.5*t.rate*(c.now-t.start)) ||
        m.danger[tile(edge)]>c.now || m.danger[tile(pose)]>c.now || m.lossAt!=null ||
        !roomToExplore(m.encounters,c.now,m.level)) return false;
    const added=Math.min(t.outbound,105000);
    t.home=pos(edge);
    t.outbound+=added;
    t.duration+=added;
    t.extended=true;
    delete t.edge;
    delete t.lastEdge;
    const heading=openHeading(db.blocks,pose,t.heading,host.s,m);
    if (heading!=null) t.heading=heading;
    c.emit("outing-extend",{distance:Math.round(d),kills:t.kills,gain:t.total,extraMs:added});
    return true;
  }
  function fieldGain(gain,level) {
    if (context()!=="outside") {
      delete db.smaller;
      return endSearch("interior");
    }
    if (db.outing && c.now-db.outing.start>=deadline(db.outing)) endSearch("expired");
    const trip=db.outing;
    if (trip) {
      const d=distance(host.snap.pose,trip.home);
      trip.peak=Math.max(trip.peak,Math.round(d));
      if (level>=.8*m.level) trip.peer=true;
      if (!trip.unsafe && m.danger[tile(host.snap.pose)]>c.now) {
        trip.unsafe=true;
        trip.reason="hazard";
      }
      if (trip.exploring && !trip.extended && !trip.back) {
        trip.priorPay=trip.lastPay;
        trip.lastPay=c.now;
        if (atEdge(trip,d)) trip.lastEdge={...pos(host.snap.pose),at:c.now};
      }
      if (atEdge(trip,d)) {
        if (!trip.edge || c.now-trip.edge.last>45000 ||
            trip.edge.center && distance(host.snap.pose,trip.edge.center)>120)
          trip.edge={start:c.now,initial:gain,kills:0,total:0,center:pos(host.snap.pose)};
        trip.edge.kills++;
        trip.edge.total+=gain;
        trip.edge.last=c.now;
      } else delete trip.edge;
      if (d>85) {
        trip.kills++;
        trip.total+=gain;
        // Keep the actual receipts on the way back. A few large ones
        // cannot cancel a return prompted by a warning or a dry spell.
        if (trip.unsafe || trip.dry) return;
        if (gain>trip.mean*1.2) trip.better++;
        if (trip.better>=2 && trip.total/trip.kills>trip.mean*1.1) endSearch("reward");
      }
      return;
    }
    if (!(level>0 && level<.8*m.level)) {
      delete db.smaller;
      if (level>=.8*m.level) delete db.range;
      return;
    }
    if (!db.smaller || c.now-db.smaller.at>180000)
      db.smaller={start:c.now,kills:0,total:0};
    db.smaller.kills++;
    db.smaller.total+=gain;
    db.smaller.high=Math.max(db.smaller.high || 0,level);
    if (level<.7*m.level) db.smaller.lower=(db.smaller.lower || 0)+1;
    db.smaller.at=c.now;
  }
  function endSearch(reason) {
    const t=db.outing;
    if (!t) return;
    // More distance must be earned by trips with safe, paid encounters
    // away from home. Empty or dangerous trips convey no such evidence.
    // A lone windfall in a long ordinary run is weak evidence that the
    // search paid off. Keep the same mean improvement test as fieldGain.
    const ordinary=!t.better || t.better===1 && t.kills>=10 && t.total<=1.1*t.mean*t.kills;
    if (["home","expired","settled"].includes(reason) && t.peak>=125 && t.kills>0 &&
        ordinary && !t.unsafe && !t.peer && !t.dry && !(m.danger[tile(t.home)]>c.now)) {
      const previous=db.range && c.now-db.range.at<2700000 ? db.range.count : 0;
      db.range={count:Math.min(4,previous+1),at:c.now};
    } else delete db.range;
    c.emit("outing-end",{reason,duration:c.now-t.start,peak:t.peak,kills:t.kills,gain:t.total,
      edgeKills:t.edge?.kills || 0});
    delete db.outing;
  }
  // A confirmed new home ends the obligation to walk back to the
  // launch point. A specific lead can still finish its outward leg.
  function movedHome() {
    const t=db.outing;
    if (!t) return;
    if (t.toward && !t.back) t.movedHome=true;
    else endSearch("bound");
  }
  function caution() {
    delete db.range;
    delete db.smaller;
    if (db.outing) db.outing.unsafe=true;
  }
  const upperPrice=row=>Math.max(row.mean,row.earlier?.mean ?? row.mean,row.latest ?? row.mean);
  // Once a type has actually paid several times, do not make every
  // accidental encounter or a brief pause buy another round of pulls.
  function routineChase(p,level) {
    const prior=db.yields?.[p.wcid];
    const evidence=prior?.earlier ?? prior;
    return !!(p.wcid && !m.types?.[p.wcid]?.variable && evidence?.n>=3 && prior.at<=c.now &&
      c.now-prior.at<priceMemory && weakReward(m,c.now,level,upperPrice(prior)));
  }
  // An optional detour costs more than an encounter along the way.
  // Require a current level and a payment from this very type. The
  // bounded price book may only veto the walk, never recommend a fight.
  function lowDetour(p) {
    const {wcid,level}=p, type=m.types?.[wcid], row=db.yields?.[wcid];
    if (!wcid || !level || type?.level!==level || type.variable || !(row?.n>0) || !(row.at>=0) ||
        !(p.distance>24 && Number.isFinite(p.distance)) || !p.objCellId ||
        isEnvCellId(p.objCellId) || context()!=="outside" ||
        m.lossAt!=null || !weakReward(m,c.now,level,upperPrice(row))) return false;
    const age=c.now-row.at;
    if (age>=priceMemory) return age<86400000 && (row.earlier ?? row).n>=8;
    if (!(age>=0 && age<3600000)) return false;
    // With little evidence from this type, look for consistent low
    // returns from other stable types at exactly this measured level.
    // A higher retained average or latest payment keeps the trial open.
    let peers=0, highest=0;
    for (const id in db.yields) {
      const other=m.types[id], price=db.yields[id];
      if (price===row || other?.level!==level || other.variable || !(price.n>0) ||
          !(price.at>=0 && price.at<=c.now && c.now-price.at<priceMemory)) continue;
      highest=Math.max(highest,upperPrice(price));
      if ((price.earlier ?? price).n>=2) peers++;
    }
    return peers>=4 && weakReward(m,c.now,level,highest);
  }
  // Compare a detour with progress along the current leg. This is only a
  // veto on optional pulls. It never authorizes an attack or identifies
  // a target. Do not pass up a new opponent or an unusually good payout.
  function offCourse(p,level) {
    const t=db.outing;
    if (!t || !(t.radius>300) || context()!=="outside" || isEnvCellId(p.objCellId) ||
        t.unsafe || t.dry || !(p.distance>12 && level>0 && level<.7*m.level) ||
        c.now-t.start>=deadline(t) || c.now-Math.max(m.metrics.lastXpMs || 0,t.start)>45000) return false;
    const prior=db.yields?.[p.wcid];
    if (!prior || prior.n<3 || c.now-prior.at>=3600000 || prior.mean>t.mean*1.1 || promisingGround()) return false;
    if (!t.back && t.toward) {
      const before=distance(host.snap.pose,t.toward);
      return before>100 && before-distance(p,t.toward)<p.distance*.5;
    }
    const delta=distance(p,t.home)-distance(host.snap.pose,t.home);
    return (t.back?-delta:delta)<p.distance*.5;
  }
  function canExplore(ground) {
    const run=db.smaller;
    return !!(!db.outing && context()==="outside" && ground && run?.kills>=16 &&
      c.now-run.start>=300000 && c.now-run.at<=90000 && distance(host.snap.pose,ground)<=75 &&
      m.lossAt==null && !m.recentDeaths?.some(at=>c.now-at<600000) && !(m.cooldown.outing>c.now));
  }
  // A stalled approach above or below an entrance can become a
  // different walk after a descent or climb. Remember only one such
  // observation, on this session and side of the last crossing.
  function noteHeight(g,reason) {
    const pose=host.snap.pose, p=host.TryGetObjectPosition?.(g.guid);
    if (reason || !g.untried || !g.moving || g.enter || g.issued || g.contactReported || g.approached ||
        g.contactAt!=null || g.fieldSurvey || g.errorCode!=null || m.pending || m.places[g.key]?.failures ||
        !p?.objCellId || isEnvCellId(p.objCellId) || !pose?.objCellId || isEnvCellId(pose.objCellId) ||
        pose.cellResolved===false || host.TryGetObjectWcid?.(g.guid)!==g.wcid || !(distance(g,p)<1) ||
        !reportsContact(host.TryGetObjectState?.(g.guid)) || !(Math.abs(pose.z-p.z)>=12)) return;
    highApproach={...pos(p),at:c.now,key:g.key,wcid:g.wcid,guid:g.guid,zGap:Math.abs(pose.z-p.z)};
  }
  function newApproach(p,key) {
    const old=highApproach, pose=host.snap.pose, a=m.portalFacts?.[key];
    return !!(old && p?.at===c.now && old.key===key && old.guid===p.guid && old.wcid===p.wcid &&
      old.at===m.places[key]?.at && c.now-old.at>=60000 && c.now-old.at<=180000 &&
      !c.lastPenalty && m.lossAt==null && !m.recentDeaths?.some(t=>t>=old.at) &&
      a?.wcid===p.wcid && a.at>old.at && a.at<=c.now && portalBook.contactEvidence(p,key,a)===true &&
      pose?.objCellId && !isEnvCellId(pose.objCellId) && pose.cellResolved!==false &&
      !isEnvCellId(p.objCellId) && distance(p,old)<1 && distance(pose,p)<=48 &&
      Math.abs(pose.z-p.z)<=Math.min(6,old.zGap/3));
  }
  // Seeing a portal through a wall does not imply a walkable street
  // entrance. A failed crossing, lost object or refusal says nothing
  // about the shape of the building.
  const roomFacts=["wcid","flags","advertised","min","max","use","quest","requiresQuest","questTag","restrictionTag"];
  const sameRoomFacts=(a,b)=>b && roomFacts.every(f=>a[f]===b[f]);
  function noteRoom(g,walked=false) {
    const a=m.portalFacts?.[g.key];
    if (!g.enter || !g.untried || g.issued || g.inRoom || !!g.moving!==walked || m.pending ||
        !g.wcid || !isEnvCellId(g.objCellId) || !portalView(g) || m.portals[g.key] ||
        a?.wcid!==g.wcid || a.advertised==null || a.flags==null ||
        g.key!=="portal:"+g.wcid+":"+tile(g)) return;
    // A street route can exist and still cost two unsuccessful detours.
    // Keep that observation local and separate from a missing route.
    if (walked) {
      const here=host.snap.pose, p=host.TryGetObjectPosition?.(g.guid);
      if (g.detours!==2 || g.region!=="outside" || g.approached || g.contactAt!=null ||
          g.contactReported || g.errorCode!=null || g.fieldSurvey || m.portalDenials?.[g.key] ||
          a.requiresQuest || a.quest || !(a.advertised>0 && a.at>=0 && a.at<=c.now && c.now-a.at<REVIEW_MS) ||
          !here?.objCellId || isEnvCellId(here.objCellId) || here.cellResolved===false ||
          p?.objCellId!==g.objCellId || host.TryGetObjectWcid?.(g.guid)!==g.wcid ||
          !(distance(g,p)<1 && distance(here,p)<=48)) return;
    }
    streetStops.delete(g.key);
    if (streetStops.size>=8) streetStops.delete(streetStops.keys().next().value);
    streetStops.set(g.key,{...pos(g),guid:g.guid,a,at:c.now,walked});
    if (walked) return;
    // Preserve only a confirmed failure at an observed room. Never
    // save the live handle, path, label or an inferred destination.
    if (!(g.guid>0 && a.at>=0 && a.at<=c.now && c.now-a.at<86400000 &&
        Number.isSafeInteger(a.flags) && a.flags>=0 && Number.isSafeInteger(a.advertised) &&
        a.advertised>0 && !a.requiresQuest && !m.portalDenials?.[g.key])) return;
    const rows=db.streetMiss ??= {};
    const miss=rows[g.key]={at:c.now,cell:g.objCellId};
    for (const f of roomFacts) if (a[f]!=null) miss[f]=a[f];
    trim(rows,8);
  }
  // Only shorten speculative walks. Three distinct rooms in at least
  // two blocks are needed to generalize beyond a single bad approach.
  // A crossing cancels the inference from OTHER rooms. A street
  // failure here plus a later stalled approach to this exact room
  // remain two observations even if scouting evicted the place row.
  function roomConfidence(key,p) {
    if (!db.streetMiss || !p?.viewpoint || p.guid || !isEnvCellId(p.objCellId) ||
        !portalView(p) || m.portals[key]) return 1;
    const a=m.portalFacts?.[key];
    if (!a?.wcid || a.requiresQuest || !a.advertised || a.flags==null ||
        key!=="portal:"+a.wcid+":"+tile(p)) return 1;
    const miss=db.streetMiss[key], delay=p.delay;
    const same=p===db.openings?.[key] && !m.places[key] && !m.portalDenials?.[key] &&
      miss?.cell===p.objCellId && sameRoomFacts(a,miss) &&
      a.at>=0 && c.now-a.at<86400000 && a.at<=miss.at && miss.at<delay?.at &&
      p.roomSeen===p.at && p.at>=0 && p.at<=delay.at && delay.appraised===a.at &&
      delay.at<=c.now && c.now-delay.at<4*REVIEW_MS &&
      Number.isSafeInteger(delay.ms) && delay.ms>=15000 && delay.ms<=90000 &&
      Number.isFinite(delay.near) && delay.near>144;
    // Start with two optimistic observations. Never shorten the
    // range twice when the same walk also meets the wider test.
    const range=same ? .5 : 1;
    let count=0, block, distinct=false;
    for (const k in db.streetMiss) {
      const r=db.streetMiss[k], place=m.places[k], fresh=m.portalFacts[k];
      if (key===k || !(r?.at>=0 && r.at<=c.now && c.now-r.at<4*REVIEW_MS &&
          r.cell>0 && isEnvCellId(r.cell) && k==="portal:"+a.wcid+":"+r.cell &&
          place?.at===r.at && place.outcome==="blocked" && place.failures && !place.success &&
          fresh?.at>=0 && fresh.at<=c.now && c.now-fresh.at<86400000) ||
          m.portals[k] || m.portalDenials?.[k] || !sameRoomFacts(a,r) || !sameRoomFacts(a,fresh)) continue;
      block ??= r.cell>>>16;
      if (block!==(r.cell>>>16)) distinct=true;
      count++;
    }
    if (!distinct || count<3) return range;
    for (const k in m.portals) if (m.portals[k]?.wcid===a.wcid) return range;
    return Math.min(range,2/(2+count));
  }
  function repeatedRoom(key,p) {
    if (streetStops.size<2 || !p?.viewpoint || p.guid || !isEnvCellId(p.objCellId)) return false;
    const a=m.portalFacts?.[key], view=portalView(p), here=host.snap.pose;
    if (!a?.wcid || a.advertised==null || a.flags==null || !view || !here?.objCellId ||
        here.cellResolved===false || isEnvCellId(here.objCellId) || !(distance(here,view)>144)) return false;
    let first,stalled;
    for (const [k,r] of streetStops) {
      if (k===key || c.now<r.at || c.now-r.at>=REVIEW_MS || r.a!==m.portalFacts[k] ||
          m.portals[k] || m.portalDenials?.[k] || !(distance(r,p)<=384) ||
          !sameRoomFacts(a,r.a)) continue;
      if (r.walked) {
        const place=m.places[k];
        if ((r.objCellId>>>16)!==(p.objCellId>>>16) || place?.at!==r.at ||
            place.outcome!=="blocked" || place.success || !place.failures) continue;
        if (stalled && r.guid!==stalled.guid && distance(stalled,r)>=12) return true;
        stalled ??= r;
        continue;
      }
      if (first && r.guid!==first.guid && distance(first,r)>=12) return true;
      first ??= r;
    }
    return false;
  }
  // An observed entrance is a lead for an outdoor walk. A visit still
  // needs the current object, its own successful appraisal and the usual
  // travel checks. Neither a label nor an unknown destination says that
  // the trip would be profitable.
  function eligibleOpening(key,p) {
    if (m.portals[key]) return c.voyages?.repeatable(key,p);
    if (portalBook.inactive(p,key) || repeatedRoom(key,p)) return false;
    const r=m.places[key];
    if (!r?.failures) return true;
    // A blocked or unsafe walk cannot prove an entrance unusable. Allow
    // one later sighting with collision evidence, never a remote lead,
    // a rejected use, a quest denial or another visit after a death.
    return r.failures===1 && (r.outcome==="blocked" || r.outcome==="unsafe") &&
      !r.deaths && (c.now-r.at>=1800000 || r.outcome==="blocked" && newApproach(p,key)) &&
      p?.kind==="portal" && p.guid>0 && !m.portalDenials?.[key] &&
      reportsContact(host.TryGetObjectState?.(p.guid));
  }
  function markInactive(row,wcid) {
    if (row.inactiveAt==null) c.emit("portal-availability",{wcid,active:false});
    row.inactiveAt=c.now;
    delete row.triggerAt;
    delete row.roomSeen;
    delete row.foot;
  }
  // A passive client appraisal may arrive during combat or recovery.
  // Keep the observed location without asking for a detour or a use.
  // An entrance above our level may become usable on a later walk.
  function rememberOpening(p,key,a) {
    if (!a || a!==m.portalFacts?.[key] || a.wcid!==p.wcid || !p.objCellId ||
        !(p.distance>=0 && p.distance<=144) || context()!=="outside" ||
        m.portalDenials?.[key] || a.requiresQuest) return;
    const min=Math.max(a.min ?? 0,a.use ?? 0), max=a.max ?? 0;
    const rows=db.openings ??= {}, old=rows[key];
    const moved=old && distance(old,p)>=1;
    const room=isEnvCellId(p.objCellId), pose=host.snap.pose;
    const survey=!m.portals[key] || m.transfers?.[key];
    const active=!room && !survey ? true : portalBook.contactEvidence(p,key,a);
    // A room may be visible across a wall or a landblock boundary.
    // Save the observed approach separately from the actor's identity.
    if (room && (pose.cellResolved===false || !portalView({...p,viewpoint:pose}) ||
        key!=="portal:"+a.wcid+":"+tile(p) || active!==true)) {
      if (old && !moved && active===false) markInactive(old,p.wcid);
      return;
    }
    const closer=room && (!old?.viewpoint || distance(pose,p)+6<distance(old.viewpoint,p));
    // Record an actual nearby approach at about the same elevation.
    // A trigger seen over a cliff is useful as a bearing, but is poor
    // evidence for returning by the same side. Keep one point per site.
    let foot=!room && !moved && old?.foot;
    if (foot && !(foot.at<=c.now && c.now-foot.at<priceMemory &&
        foot.at>(m.recentDeaths?.at(-1) ?? 0))) foot=undefined;
    const cell=pose?.objCellId&65535;
    if (!room && survey && active===true && cell>=1 && cell<=64 &&
        pose.cellResolved!==false && Math.abs(pose.z-p.z)<=6 && distance(pose,p)<=60 &&
        (!foot || distance(pose,p)+3<distance(foot,p))) foot={...pos(pose),at:c.now};
    if (!old || moved || closer || c.now-old.at>=30000 || min!==old.min || max!==old.max) {
      const viewpoint=room && (moved || closer ? pos(pose) : old.viewpoint);
      rows[key]={...pos(p),min,max,at:c.now,...(room && {viewpoint})};
      if (!moved && old?.inactiveAt!=null) rows[key].inactiveAt=old.inactiveAt;
      portalBook.trim(rows,32,key);
      if (!rows[key]) return;
    }
    if (active===true) {
      if (rows[key].inactiveAt!=null && survey) c.emit("portal-availability",{wcid:p.wcid,active:true});
      delete rows[key].inactiveAt;
      if (foot) rows[key].foot=foot;
      // An appraisal can arrive even for a decorative object. Keep
      // evidence of an actual trigger separate from access and use.
      if (!room && survey) rows[key].triggerAt=rows[key].at;
      if (room && survey) rows[key].roomSeen=rows[key].at;
    }
    if (active===false) markInactive(rows[key],p.wcid);
    delete glimpses[key];
  }
  function opening(p,key,request) {
    if (p.kind!=="portal" || !p.guid || !p.wcid || !p.objCellId || !(p.distance>=0 && p.distance<=144)) return false;
    const a=portalBook.read(p,key,request,!request);
    if (context()!=="outside" || m.cooldown[key]>c.now || m.danger[tile(p)]>c.now) return false;
    // Read the live evidence first so a working click or walk-in
    // trigger can immediately replace a previous inactive sighting.
    if (a) rememberOpening(p,key,a);
    if (!eligibleOpening(key,p)) return false;
    if (isEnvCellId(p.objCellId)) {
      if (!a || host.snap.pose.cellResolved===false || portalBook.contactEvidence(p,key,a)!==true ||
          !portalView({...p,viewpoint:host.snap.pose}) || !portalBook.allows(key)) return false;
      return true;
    }
    if (a===false) {
      delete glimpses[key];
      return false;
    }
    if (!portalBook.allows(key)) {
      delete glimpses[key];
      return false;
    }
    if (!a) {
      // Only a live survey may remember an unexamined object. This short
      // list never certifies access or supplies a GUID for an action.
      if (request && host.TryGetObjectAppraisal) {
        if (!m.portals[key] && !db.openings?.[key] &&
            (!glimpses[key] || c.now-glimpses[key].at>=30000)) {
          glimpses[key]={...pos(p),at:c.now};
          trim(glimpses,8);
        }
      }
      return false;
    }
    return true;
  }
  function entranceLead(ground,radius) {
    if (m.cooldown.untriedPortal>c.now || m.cooldown.portal>c.now) return;
    // A safe round trip earns its own chance to return, even if the
    // original sighting is older than the short list of untried leads.
    for (const source of ["return","observed","glimpse"]) {
      const inspect=source==="glimpse", repeat=source==="return";
      if (inspect && m.cooldown.inspectEntrance>c.now) return;
      let best;
      for (const [key,row] of Object.entries(repeat ? m.portals || {} : inspect ? glimpses : db.openings || {})) {
        const p=repeat ? row.from : row;
        const entry=portalView(p);
        if (!entry || m.danger[tile(entry)]>c.now || !repeat && m.portals[key] ||
            isEnvCellId(p.objCellId) && !(m.portalFacts?.[key]?.wcid>0 &&
              key==="portal:"+m.portalFacts[key].wcid+":"+tile(p)) ||
            repeat && (!(row.wcid>0) || key!=="portal:"+row.wcid+":"+tile(p)) ||
            m.cooldown["seek:"+key]>c.now || m.cooldown[key]>c.now || m.danger[tile(p)]>c.now ||
            p.min>m.level || p.max>0 && p.max<m.level || !portalBook.allows(key)) continue;
        if (inspect && !recentGlimpse(key)) continue;
        if (source==="observed") {
          // An old level check alone has a short lifetime. Keep a full
          // personal appraisal for this life, bounded by the 32 locations.
          const facts=m.portalFacts?.[key];
          if (!(p.at<=c.now) || p.at<m.recentDeaths?.at(-1) || c.now-p.at>3600000 &&
              !(facts?.at<=c.now && key==="portal:"+facts.wcid+":"+tile(p))) continue;
        }
        const d=distance(entry,ground);
        if (d>(inspect ? 72 : 50) && d<=radius-12 && (!best || d<best.distance) && eligibleOpening(key,p))
          best={key,toward:pos(entry),distance:d,inspect,repeat};
      }
      if (best) return best;
    }
  }
  function canTryPortal(p,key,continuing=false) {
    const t=db.outing, run=db.smaller;
    const survey=c.voyages?.surveyReady(key);
    const seen=!t && survey && c.voyages?.sighting?.(p,key);
    const here=!t && c.voyages?.paidSight?.(key,p);
    if (!continuing && m.cooldown.untriedPortal>c.now || m.lossAt!=null ||
        !here && (c.lastPenalty && !survey || m.recentDeaths?.some(at=>c.now-at<600000)) ||
        !(seen || p.distance<=(isEnvCellId(p.objCellId) && c.lastPenalty<=5 ? 96 : 48))) return false;
    // A chance sighting can be useful between longer trips, under the
    // same travel safeguards. Never divert a directed walk or return.
    const ready=t ? t.lowCost && !t.back && !t.unsafe && !t.dry && c.now-t.start<t.outbound &&
      (!t.toward || t.entrance===key) && distance(t.home,p)<=t.radius :
      m.portals[key] ? c.voyages?.repeatable(key,p) :
      survey || roomToExplore(m.encounters,c.now,m.level) &&
        (run?.lower>=10 && run.at<=c.now && c.now-run.at<60000 || weakNeighbourhood());
    return !!ready && opening(p,key) && (!seen ||
      portalBook.contactEvidence(p,key,m.portalFacts?.[key])===true);
  }
  // One occasional return toward an area with substantially more
  // evidence than home. Count only this character's recent paid sites,
  // limit the influence of any one spot and never target the death area.
  function siteLevel(p) {
    if (p.level>0) return p.level;
    const row=p.estimatedType && m.types?.[p.estimatedType];
    if (row?.level>0 && !row.variable) return row.level;
  }
  const weakSite=p=>!!(p?.kills>0 && p.xp>0 && p.at<=c.now &&
    weakReward(m,c.now,siteLevel(p),p.xp/p.kills));
  // An unreadable list never grants an exception to the low-return
  // rule. Keep the last observed restriction until the next good read.
  const beyondRecovery=level=>!!c.lastPenalty && !(level>0 && level<=m.level*(1-c.lastPenalty/100));
  // Passing up repeat pulls also makes it harder to build a long win
  // streak. Distinct personally paid sites can support checking an
  // entrance already in sight. All travel and danger checks still apply.
  function weakNeighbourhood() {
    let all=0,cheap=0;
    for (const p of Object.values(m.sites || {})) {
      if (!p.objCellId || isEnvCellId(p.objCellId) || !(p.at<=c.now && c.now-p.at<600000 &&
          p.kills>0 && p.xp>0 && distance(host.snap.pose,p)<=240)) continue;
      all++;
      if (weakSite(p)) cheap++;
    }
    return cheap>=3 && cheap>=.75*all;
  }
  function previousGround(ground,run,budget=0) {
    if (m.cooldown.priorField>c.now || !(run.high>0 && run.high<.7*m.level)) return;
    const mean=run.total/run.kills;
    // A search that has already earned a wider radius may use a few
    // higher-paying sites for direction only. It cannot enlarge the
    // radius. Look farther back, keeping farther from a recent death.
    const horizon=budget?7200000:3600000;
    const sites=Object.values(m.sites || {}).filter(p=>p.kills>0 && p.xp>0 && p.at<=c.now &&
      c.now-p.at<horizon && !isEnvCellId(p.objCellId) && !(m.danger[tile(p)]>c.now) &&
      (!budget || p.xp/p.kills>mean*1.2) &&
      !(siteLevel(p)>.8*m.level) && (!m.deathSite || isEnvCellId(m.deathSite.objCellId) ||
        distance(p,m.deathSite)>(budget?300:150) || c.now-m.recentDeaths?.at(-1)>=horizon));
    if (sites.length<(budget?2:4)) return;
    const support=center=>{
      let visits=0,kills=0,total=0,assessed=0;
      for (const p of sites) if (distance(p,center)<=100) {
        const n=Math.min(5,p.kills);
        visits++;
        kills+=n;
        total+=n*p.xp/p.kills;
        if (siteLevel(p)>0) assessed++;
      }
      return {visits,kills,total,assessed};
    };
    const local=support(ground);
    if (budget && local.kills>=3) return;
    let best,score=0;
    for (const p of sites) {
      const d=distance(p,ground);
      if (!(d>240 && d<=(budget || 800))) continue;
      const r=support(p);
      if (!r.assessed || r.total<2*local.total) continue;
      if (budget ? r.visits<2 || r.kills<3 : r.visits<4 || r.kills<16 || r.total<.9*mean*r.kills) continue;
      const value=r.total/(1+d/600)/(1+(c.now-p.at)/horizon);
      if (value>score) {score=value;best={toward:pos(p),distance:d,support:r.kills,local:local.kills};}
    }
    return best;
  }
  function outing(ground,ready,unsafe) {
    const pose=host.snap.pose;
    if (context()!=="outside") return endSearch("interior");
    if (!db.outing) {
      const run=db.smaller;
      if (!ready || unsafe || !canExplore(ground)) return;
      const prior=(!db.range || c.now-db.range.at>=2700000) && previousGround(ground,run);
      // A few wins just under the peer band need not outweigh the cost
      // of the entire run. A peer still ends the run outright.
      const smaller=run.high>0 && run.high<.8*m.level &&
        (run.high<.7*m.level || run.lower>=.85*run.kills);
      const proven=smaller && roomToExplore(m.encounters,c.now,m.level);
      const previous=prior ? clamp(Math.ceil((prior.distance-200)/180),1,3) :
        (proven || run.high>0 && run.high<.7*m.level) && db.range && c.now-db.range.at<2700000 ?
        clamp(db.range.count-1,0,3) : 0;
      // Health, paid encounters and actual contacts must all support
      // a wider first leg. Every step and pull keeps its usual gates.
      const depth=Math.max(previous,proven?1:0);
      const radius=300+180*depth, outbound=75000+30000*depth;
      const lead=proven && entranceLead(ground,radius);
      const destination=!(lead && !lead.inspect && (lead.repeat || m.portalFacts?.[lead.key])) &&
        (prior || depth>0 && previousGround(ground,run,radius));
      const entrance=!destination && lead;
      db.outing={home:pos(ground),start:c.now,mean:run.total/run.kills,kills:0,total:0,better:0,peak:0,
        rate:run.total/Math.max(1,c.now-run.start),radius,outbound,duration:outbound+75000+20000*depth,
        ...(proven && {lowCost:true})};
      m.cooldown.outing=c.now+(proven?420000:720000)+120000*depth;
      if (destination) {
        db.outing.toward=destination.toward;
        m.cooldown.priorField=c.now+3600000;
      } else if (entrance) {
        db.outing.toward=entrance.toward;
        db.outing.entrance=entrance.key;
        // Search the same old position at most once per half hour.
        // Encountering the actual object still uses the live checks.
        m.cooldown["seek:"+entrance.key]=c.now+1800000;
        if (entrance.inspect) {
          db.outing.inspect=true;
          m.cooldown.inspectEntrance=c.now+1800000;
        }
      } else if (proven && db.blocks?.count>=8) {
        db.outing.exploring=true;
        const heading=openHeading(db.blocks,pose,m.bearing,host.s,m);
        if (heading!=null) db.outing.heading=heading;
      }
      c.emit("outing-start",{kills:run.kills,mean:db.outing.mean,radius,...(proven && {lowCost:true}),
        ...(db.outing.heading!=null && {basis:"coverage"}),
        ...(entrance && {basis:entrance.inspect?"inspect":entrance.repeat?"return":"entrance",distance:entrance.distance}),
        ...(destination && {basis:prior?"frequency":"yield",distance:destination.distance,
          support:destination.support,local:destination.local})});
      delete db.smaller;
    }
    const t=db.outing, d=distance(pose,t.home);
    t.peak=Math.max(t.peak,Math.round(d));
    if (t.entrance && (m.cooldown.untriedPortal>c.now || m.cooldown[t.entrance]>c.now ||
        !portalBook.allows(t.entrance) || !eligibleOpening(t.entrance,t.toward) ||
        !m.portals[t.entrance] && !db.openings?.[t.entrance] && !(t.inspect && recentGlimpse(t.entrance)) ||
        distance(pose,t.toward)<=(t.inspect ? 72 : 36))) {
      // A remembered entrance cannot keep the player circling its
      // location. Still charge the approach if it crosses on this trip.
      t.sought=t.entrance;
      delete t.toward;
      delete t.entrance;
      delete t.inspect;
    }
    if (!t.unsafe && (unsafe || t.toward && m.danger[tile(t.toward)]>c.now)) {
      t.unsafe=true;
      t.reason=typeof unsafe==="string"?unsafe:"hazard";
    }
    const last=Math.max(m.metrics.lastXpMs || 0,t.start);
    if (c.now-last>=90000) t.dry=true;
    if (c.now-t.start>=deadline(t) || m.danger[tile(t.home)]>c.now) return endSearch("expired");
    if (ready && settleGround()) return;
    if (!t.back && (t.unsafe || t.dry || d>=(t.radius ?? 300) || c.now-t.start>=(t.outbound ?? 75000))) {
      if (t.movedHome) return endSearch("bound");
      if (ready && extendSearch(t,pose,d)) return t;
      t.back=true;
      const reason=t.unsafe ? t.reason || "retreat" : t.dry?"dry":d>=(t.radius ?? 300)?"distance":"time";
      c.emit("outing-return",{unsafe:!!t.unsafe,dry:!!t.dry,distance:d,reason});
    }
    if (t.back && d<=55) return endSearch("home");
    return t;
  }
  // Continue a local search only after a kill paired with a sheet gain.
  // Average reward, repeat success, distance and age compete here. A new
  // area with no history is still eligible for ordinary exploration.
  function huntingGround() {
    // After a death allow a longer look back. A serious, directly
    // observed penalty can persist well beyond the first XP receipt.
    const serious=m.vitae>=20;
    const recovering=serious || m.lossAt!=null && c.now-m.lossAt<600000;
    if (context()!=="outside" && !recovering) return;
    const pose=host.snap.pose;
    let best, value=0;
    for (const site of Object.values(m.sites || {})) {
      const age=c.now-site.at;
      if (!(site.xp>0 && site.kills>0 && age>=0 && (recovering || age<180000)) || isEnvCellId(site.objCellId) ||
          siteLevel(site)>m.level*1.2 || m.danger[tile(site)]>c.now ||
          beyondRecovery(siteLevel(site)) || serious && age>=3600000) continue;
      const d=distance(pose,site);
      if (!(d<240)) continue;
      const score=Math.log1p(site.xp/site.kills)*Math.min(2,Math.sqrt(site.kills))*
        (recovering?1/(1+age/3600000):1-age/180000)/(1+d/120);
      if (score>value) {best=site; value=score;}
    }
    if (best) return {...best,until:serious?c.now+60000:recovering?m.lossAt+600000:best.at+180000};
  }
  // Count costly approaches across rooms. Once outside, keep the budget
  // for local errands, but never carry failed exits across a boundary.
  function streetDelay() {
    const last=Math.max(m.progress,m.metrics.lastXpMs || 0);
    if (c.now-last<180000) return;
    const block=host.snap.pose.objCellId>>>16;
    const local=id=>isEnvCellId(id) && id>>>16===block;
    let continuous=context()==="inside", exits=0, exitTime=0;
    let stops=0, spent=0, first, multiple=false;
    for (let i=db.episodes.length-1;i>=0;i--) {
      const e=db.episodes[i];
      if (e.at<=last || e.at>c.now || c.now-e.at>300000 || e.kind==="acquired" || e.kind==="transfer") break;
      // Opening a door warrants a fresh exit attempt. It doesn't repay
      // the time spent approaching other objects in the same building.
      if (e.kind==="receipt" && e.ok && (e.action==="door" || e.action==="recall")) continuous=false;
      if (e.kind!=="effect") continue;
      if (e.action==="portal" && e.result==="success") break;
      const from=local(e.from), to=local(e.to);
      if (!from || !to || e.action==="leave" && e.result==="success") continuous=false;
      if (!e.approach || e.changed || !(e.duration>=3000) ||
          e.result!=="blocked" && e.result!=="timeout") continue;
      if (continuous && e.action==="leave") {
        exits++;
        exitTime+=Math.min(30000,e.duration);
      } else if ((from || to) && ["talk","read","open","shop"].includes(e.action)) {
        const target=e.action+":"+e.target;
        first ??= target;
        multiple ||= first!==target;
        stops++;
        spent+=Math.min(30000,e.duration);
      }
    }
    if (exits>=3 && exitTime>=30000 && c.now-last>=300000) return "blocked street";
    if (multiple && stops>=3 && spent>=45000) return "stalled";
  }
  // Many visible, individually novel objects can share the same bad
  // approach. Budget optional stops across targets, using played time so
  // that reconnecting doesn't buy another round of attempts.
  function exploreField() {
    // A successful hunt is new evidence for continuing the search nearby.
    // A conversation reward alone does not imply a productive hunting area.
    if (huntingGround() || db.outing && context()==="outside" && c.now-db.outing.start<deadline(db.outing)) return true;
    if (context()!=="outside") return false;
    if (streetDelay()) return true;
    let attempts=0, misses=0, spent=0;
    for (let i=db.episodes.length-1;i>=0;i--) {
      const e=db.episodes[i];
      if (e.at<=m.progress || c.now-e.at>=300000) break;
      if (e.kind!=="effect" || !String(e.from).includes(",") ||
          !["talk","read","open","shop","portal"].includes(e.action)) continue;
      attempts++;
      if (e.approach || e.result==="unconfirmed") misses++;
      spent+=e.duration || 0;
      if (misses>=3 || attempts>=5 || spent>=65000) return true;
    }
    return false;
  }
  // A single bad crossing can block many unrelated destinations. Learn
  // that pattern from movement outcomes even as the current goal changes.
  // Never suppress an untried interaction or infer a blocked quest.
  function loop(from) {
    if (context()!=="inside" || c.now-m.progress<180000) return;
    const rooms=new Set([from]),targets=new Set();
    let count=0;
    for (let i=db.episodes.length-1;i>=0;i--) {
      const e=db.episodes[i];
      if (e.at<=m.progress || c.now-e.at>240000 || e.kind==="acquired" ||
          e.kind==="transfer" || e.kind==="receipt" && e.action==="door" && e.ok) break;
      if (e.kind!=="effect") continue;
      if (!e.approach || e.changed || e.discoveries!==m.metrics.discoveries ||
          e.result==="lost" || !isEnvCellId(Number(e.from)) || !isEnvCellId(Number(e.to))) break;
      rooms.add(e.from);
      rooms.add(e.to);
      if (rooms.size>3) break;
      targets.add(e.action+":"+e.target);
      if (++count>=5 && targets.size>=3 && (e.from===from || e.to===from)) return targets;
    }
  }
  // An outside cell can be an enclosed porch. A route to an outside
  // coordinate and a transition back onto that same porch are no proof
  // that the player has reached open ground.
  function stranded(here) {
    if (context()!=="outside" || c.now-m.progress<=180000) return false;
    const points=new Set(), cells=new Set([here]);
    let attempts=0, spent=0;
    for (let i=db.episodes.length-1;i>=0;i--) {
      const e=db.episodes[i];
      if (e.at<=m.progress || c.now-e.at>240000 || e.kind==="acquired" || e.kind==="transfer") break;
      if (e.kind!=="effect") continue;
      if (e.discoveries!==m.metrics.discoveries || !["scout","leave","revisit"].includes(e.action)) break;
      cells.add(e.from); cells.add(e.to);
      if (cells.size>5) break;
      if (e.action==="leave" && e.result==="success") continue;
      if (!e.approach || e.changed || e.result==="lost") break;
      if (!String(e.from).includes(",")) continue;
      if (here!==e.from || String(e.to).includes(",") && e.to!==here ||
          !(Math.abs(e.startZ-host.snap.pose.z)<1.5)) break;
      attempts++;
      spent+=e.duration || 0;
      points.add(e.target);
      if (attempts>=5 && points.size>=3 && spent>=60000) return true;
    }
    return false;
  }
  function receipt(p,ok) {
    if (p.interrupted) return;
    const kind=p.kind;
    if (p.interaction || kind==="portal" || kind==="shop") return;
    const target=p.wcid || p.itemWcid || 0;
    // A door is acknowledged here only after a state change. Generic
    // actuator receipts use the existing controller's positive checks.
    evidence(target,context()+":"+kind,ok);
    episode("receipt",{action:kind,target,ok});
  }
  function access(item,portal) {
    const observation=db.effects["access:"+item+":"+portal];
    if (!observation) return 0;
    return 12*(2*observation.wins-observation.tries)/(observation.tries+2);
  }
  function selected(g) {
    if (g.outing==="out" && db.outing && Number.isFinite(g.bearing)) db.outing.heading ??= g.bearing;
    g.fromTile=tile(host.snap.pose);
    g.startZ=host.snap.pose.z;
    g.startDiscoveries=m.metrics.discoveries;
    g.region=context();
    if (g.plan) {
      db.plans++;
      c.emit("plan",{id:g.plan.id,steps:g.plan.steps});
    }
  }
  function outcome(g,result,reason) {
    if (!g.region || g.learned || ["contact","interrupted","unsafe"].includes(result)) return;
    if (result==="blocked" && g.kind==="portal" && g.guid) {
      if (reason==="no street route") noteRoom(g);
      else if (!reason && g.enter) noteRoom(g,true);
      else noteHeight(g,reason);
    }
    g.learned=true;
    const routeKey=g.fromTile+":"+g.key;
    const arrived=result==="success";
    const failedApproach=!g.issued && ["blocked","timeout","lost"].includes(result);
    const route=db.routes[routeKey] ??= {misses:0};
    if (route.discoveries!==m.metrics.discoveries) route.misses=0;
    route.discoveries=m.metrics.discoveries;
    route.at=c.now;
    if (failedApproach) route.misses++;
    else if (arrived || g.issued) route.misses=0;
    trim(db.routes,160);
    const changed=g.changed ?? (arrived && (m.lastXp>g.xp || m.metrics.discoveries>g.startDiscoveries ||
      ["give","take","retrieve","unlock","read","portal","leave"].includes(g.kind)));
    const kind=g.region+":"+(failedApproach?"approach":g.kind);
    const target=g.wcid || tile(g);
    const {tries,surprise}=evidence(target,kind,changed);
    // Incorporate both intrinsic progress and prediction error, discounted
    // by evidence count. No amount of repeated success can farm novelty.
    const reward=clamp((changed ? .75 : arrived ? -.15 : -.45)+
      (arrived?(.18+surprise*.25)/Math.sqrt(tries):0)-Math.min(.3,(c.now-g.start)/180000),-1,1);
    const skill=db.skills[kind] ??= {value:0,n:0};
    skill.value+=(reward-skill.value)/Math.sqrt(1+ ++skill.n);
    db.updates++;
    if (g.plan && (!arrived || g.kind==="hunt")) {
      const job=requestFor(g.plan.id);
      if (job && !failedApproach) credit(job,g.kind,reward);
    }
    const fields={target,action:g.kind,from:g.fromTile,to:tile(host.snap.pose),result,duration:c.now-g.start,startZ:g.startZ,
      discoveries:m.metrics.discoveries,approach:failedApproach,changed,score:Math.round(100*reward)};
    episode("effect",fields);
    c.emit("player-learning",fields);
    if (g.kind==="portal" && (arrived || g.errorCode) && g.recheck && lastDelivery && c.now-lastDelivery.at<600000) {
      const id=lastDelivery.item+":"+g.wcid;
      evidence(id,"access",arrived);
      episode("access",{item:lastDelivery.item,portal:g.wcid,arrived});
      lastDelivery=undefined;
    }
  }
  return {active,requestFor,reportable,talk,bind,delivered,acquired,kill,freshKill,nearbyFind,search,searched,pickup,observe,leads,targets,kitLead,
    opening,rememberOpening,canTryPortal,eligibleOpening,roomConfidence,newApproach,weakNeighbourhood,promisingGround,settleGround,lowDetour,
    reset,plan,adjust,exhausted,earned,payoff,exploreField,huntingGround,siteLevel,weakSite,beyondRecovery,canExplore,outing,movedHome,offCourse,routineChase,caution,loop,streetDelay,stranded,selected,outcome,responses,receipt,
    accessBonus:wcid=>lastDelivery ? access(lastDelivery.item,wcid) : 0};
}
