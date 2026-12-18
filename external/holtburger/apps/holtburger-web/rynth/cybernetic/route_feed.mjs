// Read a fixed prefix even with active writers. The same incremental
// reader feeds an offline replay and the supervisor's live snapshot.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { campaignFolder } from "./store.mjs";
import { journalPages, signature } from "./knowledge.mjs";
import { history } from "./route_history.mjs";
import { comparable, edgeWeight, publicTrip, rate, repeatedRoutes, reviewMs } from "./route_graph.js";

const kinds=`run session end disconnect controller-build route-unavailable sample decision outcome death arrival xp combat-yield
  field-transit-plan field-transit-result field-transit-phase dungeon-plan dungeon-review dungeon-phase
  dungeon-gate dungeon-refusal dungeon-result expedition journey journey-arrival journey-result route-choice item-magic aura-plan aura-result aura-restore
  magic-link magic-recall
  issue confirmed unconfirmed interrupted shop-quote shop-reroute door-state door-appraisal door-blocked door-crossed
  trophy-pickup trophy-result contract-accepted contract-count contract-completed task-count retreat retreat-end fatigue
  fatigue-end rest-result stamina-rest dungeon-rest dungeon-recovery journey-rest journey-resume
  shop-rest journey-prepare field-transit-rest`.split(/\s+/);
const select=`SELECT seq,time,type,data FROM events NOT INDEXED WHERE seq>? AND seq<=?
  AND type IN ('${kinds.join("','")}') ORDER BY seq`;

export function routeWorld(db) {
  return {world:signature(db.prepare("SELECT sha256 FROM source").all()),
    levels:Object.fromEntries(db.prepare(`SELECT wcid,level FROM entity WHERE kind='creature'
      AND typeof(level)='integer' AND level>0 AND NOT EXISTS
      (SELECT 1 FROM conflict c WHERE c.wcid=entity.wcid)`).all().map(r=>[r.wcid,r.level]))};
}

export function campaigns(root) {
  return readdirSync(root,{withFileTypes:true}).filter(dir=>dir.isDirectory() &&
    /^[a-z][a-z0-9-]{0,38}$/.test(dir.name) && existsSync(join(root,dir.name,"campaign.sqlite"))).map(d=>d.name);
}

// Primary SQLite result codes, including extended BUSY and LOCKED.
export const routeBusy=e=>e?.code==="ERR_SQLITE_ERROR" && [5,6].includes(e.errcode & 255);

function* rows(root,name,after,start,end,live) {
  const db=new DatabaseSync(join(campaignFolder(root,name),"campaign.sqlite"),{readOnly:true});
  try {
    db.exec(`PRAGMA busy_timeout=${live ? 1000 : 5000}; PRAGMA trusted_schema=OFF; PRAGMA query_only=ON`);
    const endSeq=db.prepare("SELECT seq FROM events WHERE time<=? ORDER BY seq DESC LIMIT 1").get(end)?.seq;
    if (!endSeq || after>=endSeq) return;
    if (!after && start) {
      // Include the opening session. Never manufacture a departure on
      // the first sample of a window cut through a real trip.
      if (!db.prepare("SELECT 1 FROM events WHERE seq=? AND time>?").get(endSeq,start)) return;
      const run=db.prepare("SELECT seq FROM events WHERE type='run' AND time<=? ORDER BY seq DESC LIMIT 1").get(start);
      if (run) after=run.seq-1;
    }
    yield* journalPages(db.prepare(select),after,endSeq);
  } finally {db.close();}
}

export function routeFeed(root,names,options) {
  const journals=new Map([...new Set(names)].sort().map(p=>[p,history(p,options)]));
  function refresh(start,end=Date.now()) {
    const streams=[];
    try {
      for (const [name,journal] of journals) {
        journal.expire(start);
        const stream=rows(root,name,journal.cursor,start,end,options.detail===false);
        const first=stream.next();
        if (!first.done) streams.push({journal,stream,row:first.value});
      }
      // Stable tie order is for reproducible replay only. Decisions must
      // ignore receipts stamped at the same wall time on another pilot.
      while (streams.length) {
        let i=0;
        for (let n=1;n<streams.length;n++) if (streams[n].row.time<streams[i].row.time) i=n;
        const s=streams[i];
        s.journal.read(s.row);
        const next=s.stream.next();
        if (next.done) streams.splice(i,1);
        else s.row=next.value;
      }
    } finally {for(const s of streams) s.stream.return();}
    return journals;
  }
  return {journals,refresh};
}

const publicActions=new Set(["door","approach","portal","quote","buy","sell"]);
const add=(map,key,row)=>(map[key] ??= []).push(row);

// Use this pilot's own paid combat, including the cost of failed
// approaches. A shop stop already attached to a trip is charged once.
// Never capitalize a listed reward or borrow another pilot's XP.
export function huntReturns(trips,state,from,time) {
  const hunts={};
  for (const t of trips) {
    if (!/^dungeon:\d+$/.test(t.route) || !(t.time>=from && t.time<time) ||
        !comparable(t.ready,state)) continue;
    const key=Number(t.route.slice(8)), row=hunts[key] ??= {attempts:0,ms:0,xp:0,near:0};
    if (t.reason==="recall-cancelled" && !t.partial && t.ms>0 && !t.failedEntry &&
        !t.deaths && !t.exhausted && !t.overload && !t.closeCall) {
      row.ms+=t.ms;
      continue;
    }
    // A blocked approach cost real time. It did not test the dungeon
    // or a spell that bypasses the walk. Keep just that one distinction
    // for the controller to verify against the actual gate and link.
    const missed=row.attempts>=2 && row.near>=8 && t.via && t.via===row.via &&
      t.failedEntry && !t.entered && !t.partial && t.ms>0 &&
      !t.deaths && !t.exhausted && !t.overload && !t.closeCall;
    // A failed shortcut can follow a blocked walk. Neither validates
    // the spell or the hall. Keep the cost of both and allow a single
    // physical approach only after independent evidence of passage.
    if (missed && t.reason==="link-unconfirmed" && (row.safe || row.blockedAt)) row.missedLinkAt=t.end;
    else delete row.missedLinkAt;
    if (missed && row.safe && t.reason==="blocked") row.blockedAt=t.end;
    else delete row.blockedAt;
    row.safe=false;
    if (t.partial || !(t.ms>0)) continue;
    row.attempts++;
    row.ms+=t.ms;
    row.xp+=t.combatXp || 0;
    row.near+=t.near || 0;
    row.via=t.via;
    row.end=t.end;
    row.safe=!!(t.safeExit && t.near>=3 && t.combatXp>0 && !t.deaths && !t.exhausted &&
      !t.overload && !t.closeCall && !t.failedEntry);
  }
  return hunts;
}

// The public graph has no character memory. Portal recall, quest state,
// accepted tasks and personal cooldowns never leave the owner's controller.
export function routeSnapshot(journals,pilot,{time=Date.now(),epoch,here,at,state,localOnly=false,
    horizon=12*3600000,windowMs=reviewMs,returns=3}={}) {
  const self=journals.get(pilot);
  at ??= self.now;
  state ??= self.state;
  const trips=Object.create(null),groups=Object.create(null),edges=Object.create(null);
  const counters=Object.create(null), hall=Object.create(null), blocked=new Map();
  const crowds=[];
  const from=time-horizon;
  let index=0;
  for (const [name,j] of journals) {
    if (localOnly && name!==pilot) continue;
    const available=r=>r.time>=from && r.time<time;
    // New warnings only veto a matching high-level trial. Never add
    // votes here to the startup evidence from the same journals.
    if (name!==pilot) for (const signal of j.crowds || [])
      if (available(signal)) crowds.push(signal);
    for (const t of j.trips) {
      if (!t.route || !available(t) || !t.ready?.level || Math.abs(t.ready.level-state.level)>6) continue;
      add(trips,t.route,publicTrip(t,index));
    }
    if (j.open?.route && j.open.started<time)
      add(trips,j.open.route,publicTrip(j.open,index));
    for (const a of j.attempts) {
      if (!available(a) || !publicActions.has(a.action) || !a.target || !a.origin) continue;
      if (a.action==="approach") {
        const failed=a.ok===false && ["blocked","timeout","unreachable"].includes(a.result);
        if (name===pilot && failed) blocked.set(a.target,a);
        // Share evidence about the physical entrance across levels,
        // never another character's inventory, prices or cooldown.
        if (a.entrance && (a.inside || failed && a.close) && time-a.time<=21600000 &&
            a.epoch===epoch && /^shop:\d+:\d+$/.test(a.target)) {
          const site=counters[a.target] ??= {sales:0,sold:0,purchases:0,stock:{}};
          const sides=site.sides ??= {};
          const row=sides[a.entrance] ??= {resolved:0,successes:0,lastSuccess:0,lastFailure:0};
          row.resolved++;
          if (a.inside) {
            row.successes++;
            row.lastSuccess=Math.max(a.time,row.lastSuccess);
          } else row.lastFailure=Math.max(a.time,row.lastFailure);
        }
      }
      if (a.action==="door" && !a.verifiedSide) continue;
      if (a.action==="portal" && a.ok!==true && !a.placement) continue;
      if (["buy","sell","quote"].includes(a.action)) {
        if (!a.ok || (a.action!=="quote" && !a.counter) || time-a.time>21600000 ||
            !/^shop:\d+:\d+(,\d+)?$/.test(a.target)) continue;
        const site=counters[a.target] ??= {sales:0,sold:0,purchases:0,stock:{}};
        if (a.action==="quote" && !(site.quoted>=a.time)) {
          Object.assign(site,{mask:a.mask,declined:a.declined,quoted:a.time,kitCost:a.kitCost});
        } else if (a.action==="sell") {
          site.sales++;
          site.sold+=a.amount;
          site.lastSale=Math.max(site.lastSale || 0,a.time);
        }
        else if (a.action==="buy") {
          site.purchases++;
          site.stock[a.wcid]=Math.max(site.stock[a.wcid] || 0,a.time);
        }
        continue;
      }
      if (!comparable(state,a.before)) continue;
      const key=[a.action,a.origin,a.target,a.placement || ""].join("|");
      add(groups,key,a);
      // Different hunts may share a hall exit. Require one verified
      // starting floor for this placement, never stitch together all
      // the portals previously used to reach the same hunting area.
      if (a.action==="portal" && a.ok && a.placement && a.target.endsWith(":hub") &&
          a.origin.startsWith("inside:"+(a.placement>>>16)+"@") && !a.origin.endsWith("?")) {
        const gate=a.target+"|"+a.placement;
        hall[gate]=!(gate in hall) || hall[gate]===key ? key : null;
      }
    }
    index++;
  }
  // Compare wall times across campaigns. Only the owner's elapsed
  // timestamp can identify the specific failure being reconsidered.
  for (const [key,failure] of blocked) {
    const shop=counters[key];
    if (shop?.lastSale>failure.time && shop.stock[2470]>failure.time)
      shop.reopenedAfter=failure.end;
  }
  for (const [key,rows] of Object.entries(groups)) {
    const e=edgeWeight(rows);
    // Keep the raw counts. Reduce the cost of older failures separately
    // from current successes after an explicitly marked routing change.
    const failures=rows.filter(r=>r.ok===false);
    const discount=failures.filter(r=>epoch && epoch!==r.epoch).reduce((ms,a)=>ms+.75*a.ms,0);
    const effectiveMs=e.successes ? (e.elapsed-discount)/e.successes : null;
    edges[key]={attempts:e.attempts,resolved:e.resolved,successes:e.successes,pilots:e.pilots,
      lastSuccess:e.lastSuccess,costMs:effectiveMs,rawCostMs:e.costMs,medianMs:e.medianMs,
      failedMs:failures.reduce((ms,a)=>ms+a.ms,0)-discount};
  }
  const window=self.receipts.filter(r=>r.time<time && r.at<=at && at-r.at<windowMs);
  const recent=window.filter(r=>r.near).length, elapsed=Math.min(windowMs,self.active);
  const loops=repeatedRoutes(self.moves.filter(m=>m.time<time && m.session===self.session),
    at,self.progress,{windowMs,returns});
  return {time,epoch,at,here,trips,edges,hall,counters,crowds,loops,hunts:huntReturns(self.trips,state,from,time),
    recent:rate(recent,elapsed),activity:{near:recent,matched:window.filter(r=>r.matched).length,ms:elapsed}};
}
