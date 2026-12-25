import { isEnvCellId, landblockOf, worldToOutdoorCell, worldXY } from "../nav_frame.js";
import { MinHeap } from "../indoor_router.js";
import { openSea, crossesSea } from "../../app/terrain_water.js";
import { distance, emptyTrail, outdoorTile, trailOverlap } from "./trail.js";
import { roomToExplore } from "./player_encounters.js";
import { neighbourhood } from "./player_strategy.js";
import { modestPayment, REVIEW_MS, smallShare, walkingCost } from "./player_economy.js";

const unit=x=>Math.max(0,Math.min(1,x));
const position=p=>worldXY(p.objCellId,p.x,p.y);
// Each axis uses an address byte. As in the client's terrain reader,
// the last byte value has no outdoor terrain.
const side=255;
export const outdoorSpan=side*192;

// A previous home is evidence only after the personal use receipt.
// Different stones can share one type. Compare their observed places.
export function newHome(m,stone) {
  return (!m.sanctuary || distance(m.sanctuary,stone)>6) &&
    !m.previousHomes?.some(p=>distance(p,stone)<=6);
}

export function confirmHome(m,{objCellId,x,y,z},wcid,now) {
  const old=m.sanctuary;
  if (old) {
    const {objCellId,x,y,z}=old;
    m.previousHomes=[{objCellId,x,y,z},...(m.previousHomes || []).slice(0,7)];
  }
  m.sanctuary={objCellId,x,y,z,wcid,at:now};
  if (m.discovery?.frontier) delete m.discovery.frontier.block;
  return old && Math.round(distance(m.sanctuary,old));
}

// On leaving a new home, continue the direction of the last move.
// Once clear, favour gaining distance along whichever branch we took.
// A first bind at our feet supplies no invented compass direction.
function awayFromHome(m,x,y) {
  if (!m.sanctuary?.objCellId) return;
  const [a,b]=position(m.sanctuary), d=Math.hypot(x-a,y-b);
  const prior=m.previousHomes?.[0];
  if (prior && d<192) {
    const [u,v]=position(prior), length=Math.hypot(a-u,b-v);
    if (length>6) {
      const t=d/192;
      return {x:(1-t)*(a-u)/length+(x-a)/192,y:(1-t)*(b-v)/length+(y-b)/192};
    }
  }
  if (d>=12) return {x:(x-a)/d,y:(y-b)/d};
}

// Look only at the closest outdoor creatures in the live survey. A
// cluster can have a strong member off centre. Give its companions
// room too, without turning a pair or a line of distant singles into a
// group. Estimates here come from the same player's stable appraisals.
export function peerGroup(nearby,level) {
  if (!(level>0) || nearby.length<3) return [];
  const front=nearby.slice(0,24);
  const peer=p=>(p.level || p.estimate)>=.8*level;
  if (!front.some(peer)) return [];
  const members=new Set();
  for (const p of front) {
    const close=front.filter(q=>Math.abs(p.distance-q.distance)<18 && distance(p,q)<18);
    if (close.length>=3 && close.some(peer)) for (const q of close) members.add(q);
  }
  return [...members];
}

// A long search can earn unrelated XP without finding another fight.
// Look for several distinct, measured rewards in the same neighbourhood.
// Rank a direction only. No site becomes a waypoint or a target.
function paidArea(m,pose,now,siteLevel,passed,since,relief) {
  const sites=[];
  const horizon=relief?6*3600000:3600000;
  const death=m.deathSite && !isEnvCellId(m.deathSite.objCellId) &&
    !(now-m.recentDeaths?.at(-1)>=horizon) && m.deathSite;
  for (const [key,p] of Object.entries(m.sites)) {
    const age=now-p.at,level=siteLevel(p),cell=p.objCellId&65535;
    // A visit on an earlier productive loop does not show that the
    // neighbourhood has already been searched on this empty walk.
    if (!(cell>=1 && cell<=64 && p.kills>0 && p.xp>0 && age>=0 && age<horizon &&
        level>0 && level<=1.2*m.level) || (relief ?
        level>=.7*m.level || level>m.level*(1-m.vitae/100) : weakReward(m,now,level,p.xp/p.kills)) ||
        m.danger[key]>now || passed(p) ||
        m.visits[key]>Math.max(since+1,p.at+60000) || death && distance(death,p)<240) continue;
    const [x,y]=position(p);
    if (key!==outdoorTile(x,y)) continue;
    const kills=Math.min(3,p.kills),weight=kills/(1+age/(horizon/2));
    sites.push({p,x,y,kills,weight,value:weight*p.xp/p.kills});
  }
  let best;
  for (const site of sites) {
    const d=distance(site.p,pose);
    if (!(d>=200 && d<=(relief?16*192:1100))) continue;
    let count=0,kills=0,total=0,weight=0;
    for (const q of sites) {
      const dx=site.x-q.x,dy=site.y-q.y;
      if (dx*dx+dy*dy>120*120 || Math.abs(site.p.z-q.p.z)>36) continue;
      count++;
      kills+=q.kills;
      total+=q.value;
      weight+=q.weight;
    }
    if (count<(relief?2:3) || kills<3) continue;
    const score=total/Math.sqrt(weight)/(1+d/600);
    if (score>0 && (!best || score>best.score)) best={site:site.p,d,count,score};
  }
  return best;
}

export function drySearch(c,track,siteLevel) {
  const {memory:m,emit}=c;
  let since=c.now,contact=c.now,check=0,turn;
  function end(reason) {
    if (reason==="reward" || reason==="travel" || reason==="death") since=c.now;
    if (!turn) return;
    emit("dry-end",{reason,duration:c.now-turn.start,closer:Math.round(turn.d-turn.best)});
    turn=undefined;
  }
  function observe(pose,pressure) {
    if (pressure || isEnvCellId(pose.objCellId)) contact=c.now;
    if (!turn) return;
    if (isEnvCellId(pose.objCellId)) return end("travel");
    if (pressure) return end("pressure");
    const d=distance(turn.site,pose);
    if (d<=turn.best-12) {turn.best=d;turn.advanced=c.now;}
    if (d<=120) end("near");
    else if (c.now-turn.advanced>=30000) end("stalled");
    else if (c.now-turn.start>=(turn.relief?480000:150000)) end("timeout");
  }
  // A distant sighting can reset the empty-scene clock even when no
  // opponent is eligible. Require actual arrivals at three different
  // paid sites with neither a discovery nor a reward before discounting
  // a checked, low-paying patch. A new fight resets the evidence.
  function rechecked() {
    const start=Math.max(since,contact,m.metrics.lastXpMs,c.now-150000);
    if (!(c.now-start>=60000)) return;
    const rows=m.discovery.episodes, targets=new Set();
    for (let i=rows.length-1;i>=0;i--) {
      const e=rows[i];
      if (e.at<start) break;
      const source=m.sites[e.target];
      if (e.kind!=="effect" || e.action!=="revisit" || e.changed!==false ||
          e.result!=="success" || !(e.at<=c.now && e.at-e.duration>=start) ||
          !(source?.at<=start && source.xp>0 && source.kills>0) || isEnvCellId(source.objCellId)) continue;
      targets.add(e.target);
      if (targets.size<3) continue;
      const passed=emptyTrail(track,c.now,start);
      if (!passed) return;
      return p=>{
        if (!passed(p)) return false;
        const site=m.sites[tileOf(p)], level=site && siteLevel(site);
        return !!(site && site.at===p.at && level>0 && level<.7*m.level && site.kills>0 &&
          smallShare(m.encounters,m.level,c.now,site.xp/site.kills));
      };
    }
  }
  function direction(pose,free,relief=false) {
    if (!free || isEnvCellId(pose.objCellId) || turn && turn.relief!==relief ||
        relief && !(m.vitae>=15 && m.vitae===c.lastPenalty)) return end("interrupted");
    if (turn) return turn.site;
    if (m.cooldown.dryReturn>c.now || c.now<check || c.now-since<180000) return;
    // At most 128 paid sites and one comparison per minute of dry play.
    check=c.now+60000;
    let paid=0;
    for (const p of Object.values(m.sites)) if (p.kills>0 && p.xp>0 && p.at>paid) paid=p.at;
    if (!paid || c.now-paid<180000) return;
    const start=Math.max(paid,since);
    const passed=emptyTrail(track,c.now,start);
    const area=passed && paidArea(m,pose,c.now,siteLevel,passed,start,relief);
    if (!area) return;
    m.cooldown.dryReturn=c.now+900000;
    turn={...area,best:area.d,start:c.now,advanced:c.now,relief};
    emit("dry-turn",{unpaid:c.now-paid,sites:area.count,distance:Math.round(area.d),...(relief && {relief:true})});
    return area.site;
  }
  return {end,observe,direction,rechecked};
}

// One bit for each occupied outdoor landblock. Seed once from this
// character's own retained walking history. Never import another journal,
// a proposed destination, a streamed neighbour or an indoor cell.
function mark(map,block) {
  if ((block>>>8)>=side || (block&255)>=side) return;
  const word=block>>>5, bit=1<<(block&31), bits=map.words[word] || 0;
  if (bits&bit) return;
  map.words[word]=(bits|bit)>>>0;
  map.count++;
}
export function occupyLandblock(m,pose,now=m.elapsed) {
  const cell=pose?.objCellId, id=cell&65535;
  if (!(id>=1 && id<=64)) return;
  let map=m.discovery.blocks;
  if (!map) {
    map=m.discovery.blocks={words:{},count:0};
    for (const key in m.visits) {
      const i=key.indexOf(",");
      if (i<=0 || !(m.visits[key]>0)) continue;
      const a=Number(key.slice(0,i)), b=Number(key.slice(i+1));
      if (Number.isInteger(a) && a>=0 && a<side*8 && Number.isInteger(b) && b>=0 && b<side*8)
        mark(map,(a>>>3)*256+(b>>>3));
    }
  }
  const before=map.count;
  mark(map,landblockOf(cell));
  if (map.count>before || map.last==null || now<map.last) map.last=now;
}

// The map contains only occupied blocks. Pick a direction across it, never
// a route through unseen terrain. A local step must survive the movement
// and hazard filters before it can compete. The next survey alone can
// mark a crossing. The goal survives brief fights and missing observations.
const knownBlock=(map,b)=>!!(map.words[b>>>5] & (1<<(b&31)));
const validBlock=b=>Number.isInteger(b) && b>=0 && b<65536 && (b>>>8)<side && (b&255)<side;
function outdoorWarnings(m,now) {
  const points=[];
  for (const key in m.danger) if (m.danger[key]>now && key.includes(",")) {
    const [i,j]=key.split(",").map(Number);
    if (Number.isInteger(i) && Number.isInteger(j))
      points.push([24*i+12,24*j+12,unit((m.danger[key]-now)/300000)]);
  }
  return points;
}

// Relative coordinates keep the same test valid across cell boundaries.
// A point behind us or exactly abeam can never prevent moving away.
export function projectedGap(dx,dy,rx,ry) {
  const length2=dx*dx+dy*dy;
  const along=dx*rx+dy*ry;
  if (!(length2>0 && along>0)) return Infinity;
  if (along>=length2) return Math.sqrt((rx-dx)**2+(ry-dy)**2);
  // Perpendicular distance is area divided by base. Rounding the
  // projected coordinates first can pull an exact tangent inside.
  return Math.abs(dx*ry-dy*rx)/Math.sqrt(length2);
}
export function closesOn(dx,dy,rx,ry,clearance) {
  return projectedGap(dx,dy,rx,ry)<clearance;
}

// A successful way in is evidence about which side of a pocket
// connects to other ground. Adjacent 24 m observations suggest a
// bearing only. They cannot certify an edge, a height or a shortcut.
// Search at most 256 occupied tiles, once per series of failed turns.
function earlierGround(m,now,since,x,y,avoid,session,usable) {
  const map=m.discovery.blocks, visits=m.visits;
  // Waiting inside the pocket should not erase the approach. Bound
  // the older observations relative to the last actual progress.
  const start=Math.max(0,since-REVIEW_MS,now-6*3600000,m.recentDeaths?.at(-1) ?? 0);
  if (!visits || start>=since) return;
  const i=Math.floor(x/24), j=Math.floor(y/24);
  const root={i,j,x,y,depth:0};
  const queue=[root], seen=new Set([i*2048+j]);
  for (let k=0;k<queue.length;k++) {
    const p=queue[k];
    if (p.depth>=18) break;
    for (let u=p.i-1;u<=p.i+1;u++) for (let v=p.j-1;v<=p.j+1;v++) {
      if (u<0 || v<0 || u>=8*side || v>=8*side || seen.has(u*2048+v)) continue;
      const key=u+","+v, at=visits[key];
      if (!(at>start && at<=now+1) || m.danger[key]>now) continue;
      const b=(u>>3)*256+(v>>3), tx=24*u+12, ty=24*v+12;
      if (!knownBlock(map,b) || avoid.some(([a,b])=>Math.hypot(a-tx,b-ty)<48) ||
          crossesSea(session,p.x,p.y,tx,ty)) continue;
      const row=m.strategy?.blocks?.[b];
      if (row && row.level===m.level && row.at>start && row.at<=now &&
          (row.deaths || row.retreats>=2 && row.retreats>row.paid)) continue;
      const next={i:u,j:v,x:tx,y:ty,depth:p.depth+1,prev:p};
      if (at<=since+1 && b!==(i>>3)*256+(j>>3) && Math.hypot(tx-x,ty-y)>=192) {
        const path=[];
        for (let n=next;n!==root;n=n.prev) path.push([n.x,n.y]);
        const candidate={path:path.reverse(),start:now,at:now,best:Infinity};
        // The nearest earlier patch can be behind the very obstacle
        // that stopped this walk. Keep the same bounded search open
        // until a clear, already ranked step advances on its bearing.
        if (usable(candidate)) return candidate;
      }
      if (queue.length>=256) return;
      queue.push(next);
      seen.add(u*2048+v);
    }
  }
}

// Look only a few tiles ahead and release the bearing on a stall,
// a gap, a warning or fresh progress. Normal scouting owns each leg.
function earlierBearing(route,now,since,x,y,avoid) {
  if (route.start<since || route.at>now || now-route.at>=30000 || now-route.start>=120000) return;
  const path=route.path;
  let distance=Infinity,index=-1;
  for (let i=0;i<Math.min(path.length,4);i++) {
    const d=Math.hypot(path[i][0]-x,path[i][1]-y);
    if (d<distance) {distance=d;index=i;}
  }
  if (distance>72) return;
  const reached=index+(distance<=24?1:0);
  if (reached>0) {
    path.splice(0,reached);
    route.best=Infinity;
    route.at=now;
  }
  if (!path.length) return;
  const d=Math.hypot(path[0][0]-x,path[0][1]-y);
  if (d<route.best-8) {route.best=d;route.at=now;}
  const [a,b]=path[Math.min(2,path.length-1)];
  if (avoid.some(([u,v])=>closesOn(a-x,b-y,u-x,v-y,48))) return;
  return {x:a,y:b,left:path.length};
}

// A short turn can take the obstruction just outside the survey radius.
// Keep only the positions that actually interrupted a wide scouting step.
// They can rank another step, never supply an actor or mark a whole area.
export function interruptedApproaches() {
  const recent=new Map();
  const turns=[], stalls=[];
  let heading, route, pocket, retry=0, nextTurn=0;
  function clearAll() {
    recent.clear();
    turns.length=0;
    stalls.length=0;
    heading=undefined;
    route=undefined;
    pocket=undefined;
    retry=nextTurn=0;
  }
  // Charge a return only once we have actually walked out. A single
  // turn, even at a dangerous sighting, cannot start this preference.
  function leftBehind(now,pose,m) {
    if (!pocket) return;
    const [x,y]=position(pose), d=Math.hypot(pocket.x-x,pocket.y-y);
    if (isEnvCellId(pose.objCellId) || pose.cellResolved===false || !(d<=6*192) ||
        now<(pocket.left ?? pocket.at) || now-(pocket.left ?? pocket.at)>=180000 ||
        m.discovery.blocks.last>pocket.at ||
        (m.economy?.productive ?? m.metrics?.lastXpMs)>pocket.at ||
        m.sanctuary?.at>=pocket.at || m.recentDeaths?.at(-1)>=pocket.at) {
      pocket=undefined;
      return;
    }
    if (d>=168) pocket.left ??= now;
    if (pocket.left && d>=24) return pocket;
  }
  function mark(now,pose,step,hard,notice,approach=false) {
    if (isEnvCellId(pose.objCellId) || isEnvCellId(step.objCellId)) return;
    const [x,y]=position(pose), [u,v]=position(step);
    let count=0, nearest, range=Infinity;
    for (const p of hard) {
      if (!p.guid || !p.wcid || p.kind!=="creature" || isEnvCellId(p.objCellId)) continue;
      const [a,b]=position(p);
      if (!closesOn(u-x,v-y,a-x,b-y,48)) continue;
      const d=Math.hypot(a-x,b-y);
      if (d<range) {range=d;nearest=p;}
      recent.delete(p.guid);
      if (recent.size===8) recent.delete(recent.keys().next().value);
      recent.set(p.guid,{x:a,y:b,wcid:p.wcid,at:now,seen:now,
        ...(typeof approach==="string" && {entrance:approach})});
      count++;
    }
    // A disrupted walk to an entrance supplies no evidence that
    // ordinary exploration is trapped here or should trigger recall.
    if (!approach && count && turns.at(-1)?.at!==now) {
      if (nearest) notice?.(nearest);
      const d=Math.hypot(u-x,v-y);
      turns.push({x,y,dx:(u-x)/d,dy:(v-y)/d,at:now,...(notice && {u,v}),
        ...(notice && count===1 && {single:nearest.guid})});
      if (turns.length>12) turns.shift();
      heading=undefined;
    }
    return count;
  }
  function observe(now,pose,live,hard) {
    if (isEnvCellId(pose.objCellId)) return clearAll();
    if (!recent.size) return;
    const [x,y]=position(pose);
    for (const [guid,r] of recent) {
      const d=Math.hypot(r.x-x,r.y-y);
      if (!(now>=r.at && now-r.at<60000 && d<=108)) {recent.delete(guid);continue;}
      const p=live.find(q=>q.guid===guid);
      if (!p) {
        // A fresh look from inside the ordinary sight radius with no
        // such opponent is enough to retire the old warning early.
        if (d<36) recent.delete(guid);
        continue;
      }
      const [a,b]=position(p);
      if (p.wcid!==r.wcid || !hard.includes(p) || isEnvCellId(p.objCellId) ||
          Math.hypot(r.x-a,r.y-b)>12) recent.delete(guid);
      else {
        r.x=a; r.y=b; r.seen=now;
        r.observed=p.at===now && !p.uncertainPosition && !p.approaching && p.pressureAt==null;
      }
    }
  }
  function crosses(now,pose,step) {
    if (!recent.size || isEnvCellId(pose.objCellId) || isEnvCellId(step.objCellId)) return false;
    const [x,y]=position(pose), [u,v]=position(step);
    for (const r of recent.values()) if (now>r.seen && now-r.at<60000 &&
        closesOn(u-x,v-y,r.x-x,r.y-y,48)) return true;
    return false;
  }
  function alternative(now,pose,goal,ranked,m,clear) {
    if (!crosses(now,pose,goal)) return;
    const avoid=outdoorWarnings(m,now), [x,y]=position(pose);
    return ranked.find(step=>{
      if (!clear(step) || crosses(now,pose,step)) return false;
      const [u,v]=position(step);
      return !avoid.some(([a,b])=>closesOn(u-x,v-y,a-x,b-y,48));
    });
  }
  // Two interrupted free steps can discredit a later approach to the
  // same patch from the same side. Leave a prompt correction alone.
  // Use the actual stopped leg, including any detour, for at most 90 s.
  function retryCost(now,pose,m) {
    if (turns.length<2 || !pose?.objCellId || isEnvCellId(pose.objCellId) || pose.cellResolved===false) return;
    const since=Math.max(m.discovery?.blocks?.last ?? now,m.economy?.productive ?? m.metrics?.lastXpMs ?? now,
      m.sanctuary?.at || 0,m.recentDeaths?.at(-1) || 0);
    const [x,y]=position(pose);
    const near=turns.filter(p=>p.u!=null && p.at>=since && now>=p.at && now-p.at<90000 &&
      Math.hypot(p.x-x,p.y-y)<=108);
    if (near.length<2) return;
    return (u,v)=>{
      const dx=u-x,dy=v-y,d=Math.hypot(dx,dy);
      if (!(d>=12 && d<=54.01)) return 0;
      for (let i=near.length-1;i>=0;i--) {
        const p=near[i], alignment=(dx*p.dx+dy*p.dy)/d;
        const gap=Math.hypot(p.u-u,p.v-v);
        if (alignment>.5 && gap<48) return now-p.at<15000 ? 0 : (48-gap)*unit(alignment)/2;
      }
      return 0;
    };
  }
  function shortSteps(now,pose,first,refine,metres=24) {
    nextTurn=now+15000;
    const [x,y]=position(pose), candidates=[];
    for (let i=0;i<12;i++) {
      const bearing=(first.bearing+(i+.5)*Math.PI/6)%(2*Math.PI);
      const a=x+metres*Math.cos(bearing), b=y+metres*Math.sin(bearing);
      if (Math.min(a,b)<0 || Math.max(a,b)>=outdoorSpan) continue;
      const p=worldToOutdoorCell(a,b,pose.z);
      if (p.lb!==pose.objCellId) candidates.push({objCellId:p.lb,x:p.x,y:p.y,z:p.z,bearing});
    }
    return refine(candidates);
  }
  function offsetSteps(now,pose,first,refine) {
    if (now<nextTurn || !refine || !Number.isFinite(first?.bearing) ||
        pose.cellResolved===false || isEnvCellId(pose.objCellId)) return;
    return shortSteps(now,pose,first,refine,36);
  }
  // Keep a short route around an obstruction for this approach only.
  // A previous closest point prevents a route back to the same ridge
  // from counting as progress. Stop within sight, outside contact range.
  function skirt(now,pose,lead,since,avoid=[]) {
    if (!lead?.key || !(lead.skirtSince>=0 && since>=lead.skirtSince && since<=now) ||
        !pose?.objCellId || pose.cellResolved!==true || isEnvCellId(pose.objCellId)) return;
    const {x:u,y:v,key}=lead,[x,y]=position(pose);
    const d=Math.hypot(u-x,v-y);
    if (!(d>48 && Number.isFinite(d))) return;
    const points=avoid.slice();
    let first=now,last=-Infinity;
    for(const r of recent.values()) {
      if (r.entrance!==key || r.at<since || !(now>r.seen && now-r.at<30000) ||
          Math.hypot(x-r.x,y-r.y)>108) continue;
      first=Math.min(first,r.at);
      last=Math.max(last,r.at);
      points.push([r.x,r.y]);
    }
    const blocked=(a,b,i,j)=>points.some(([p,q])=>closesOn(i-a,j-b,p-a,q-b,48));
    const best=Math.min(d,lead.closest ?? d);
    const aim=Math.max(36,best-72);
    const remaining=(a,b)=>Math.max(0,Math.hypot(u-a,v-b)-aim);
    const past=(a,b)=>{
      const gap=Math.hypot(u-a,v-b);
      if (!(gap>=24 && gap<=Math.max(46,best-30))) return false;
      const next=Math.min(54,Math.max(0,gap-36))/gap;
      return !blocked(a,b,a+next*(u-a),b+next*(v-b));
    };
    return {key,blocked,remaining,past,ready:lead.sinceAdvance>=12000 ||
      last-first>=5000 && now-last<=12000 &&
      blocked(x,y,x+72*(u-x)/d,y+72*(v-y)/d)};
  }

  // An interrupted paid return can run out of ordinary forward
  // choices. Offer only shorter forward steps for normal screening.
  // Share the same work limit with a free scout and never renew time.
  function returnSteps(now,pose,first,lead,refine) {
    if (!lead?.key || !lead.repeat || lead.transfer || lead.allowance || lead.continuing ||
        !(lead.d>144 && lead.bestGap>144 && lead.circuitSince>=0 &&
          now-lead.circuitSince>=12000 && now-lead.circuitSince<=70000) ||
        first?.kind!=="scout" || first.frontier || first.relief || !Number.isFinite(first.bearing) ||
        !pose?.objCellId || isEnvCellId(pose.objCellId) || pose.cellResolved===false ||
        now<nextTurn || !refine) return;
    for (const r of recent.values()) {
      if (r.entrance!==lead.key || r.at>now || now-r.at>=60000) continue;
      const [x,y]=position(pose), before=Math.hypot(lead.x-x,lead.y-y);
      // The search records three-dimensional distance. Keep the same
      // tolerances as the planar circuit check, including hillsides.
      if (!(lead.bestGap<=before+18 && before<=lead.bestGap+72)) return;
      return shortSteps(now,pose,first,refine).filter(q=>{
        const [u,v]=position(q);
        return Math.hypot(u-x,v-y)<=24.01 && Math.hypot(lead.x-u,lead.y-v)<before;
      });
    }
  }
  // Distinguish repeated movement around a small pocket from slow
  // progress on a winding route. A failed approach is evidence about
  // direction only. It never becomes a permanent obstacle.
  function departure(now,pose,first,ranked,m,track,session,clear,refine) {
    const map=m.discovery?.blocks;
    const since=Math.max(map?.last ?? now,m.economy?.productive ?? m.metrics?.lastXpMs ?? now);
    if (!map?.words || now-since<90000 || !pose?.objCellId || isEnvCellId(pose.objCellId) ||
        pose.cellResolved===false || first?.kind!=="scout" || first.relief || first.guid ||
        first.objective || first.plan || first.departure || first.frontier?.crossing ||
        first.frontier?.entrance || first.frontier?.fieldReturn || first.frontier?.supplier ||
        m.danger[tileOf(pose)]>now) return;
    const [x,y]=position(pose);
    if (heading && (heading.start<since || heading.start>now || now-heading.start>60000 ||
        Math.hypot(heading.x-x,heading.y-y)>160)) heading=undefined;
    const blocked=turns.filter(p=>p.at>=since && now>=p.at && now-p.at<120000 &&
      Math.hypot(x-p.x,y-p.y)<=160);
    if (!heading && !route && blocked.length<2) return;
    let walked=0,net=0,at=now,u=x,v=y;
    for (let i=track.length-1;i>=0;i--) {
      const p=track[i], [a,b]=p.xy;
      const d=Math.hypot(a-u,b-v);
      if (!(p.at>=since && now-p.at<=120000 && p.at<=at && at-p.at<=9000 && d<=32)) break;
      walked+=d;
      net=Math.hypot(x-a,y-b);
      u=a; v=b; at=p.at;
    }
    const circling=walked>=280 && now-at>=60000 && net<=.35*walked && net<=144;
    const avoid=outdoorWarnings(m,now);
    let guide=route && earlierBearing(route,now,since,x,y,avoid);
    if (!guide) route=undefined;
    if (!guide && !heading && (blocked.length<2 || !circling)) return;
    // Repeated stops discredit an approach. Before turning back on a
    // measured loop, check for a clear step to the side while the same
    // single obstruction is still in view.
    const lastTurn=blocked.at(-1), r=recent.get(lastTurn?.single);
    const bend=!guide && !heading && circling && blocked.length>=2 &&
      !first.frontier?.continuing && !first.frontier?.harvest &&
      r?.observed && r.seen===now && r.at===lastTurn.at && now-r.at<=2500 &&
      Math.hypot(lastTurn.x-x,lastTurn.y-y)<=8 && Math.hypot(r.x-x,r.y-y)>=50;
    let sidestep, sideValue=-Infinity, reversed=false;
    let best,score=-Infinity,aim,back,preference=-Infinity;
    const following=guide && route.at>route.start && now-route.at<=9000;
    let repeating=false, extra=false, short=false, laneOnly=false;
    const starts=circling && now>=retry && now-since>=180000 && stalls.length ? [] : undefined;
    function consider(target,q,a,b,d,overlap,prior) {
      const gain=Math.hypot(target.x-x,target.y-y)-Math.hypot(target.x-a,target.y-b);
      const price=gain-.15*overlap+prior;
      if (gain>=.3*d && price>preference) {preference=price;back=q;}
    }
    function* steps() {
      yield* ranked;
      // A wide scout can close on danger even when a shorter sideways
      // step is clear. Only spend another search on a measured loop
      // without a good full step or a way back along the earlier walk.
      if (!refine || !circling || blocked.length<4 || now<nextTurn || back ||
          !Number.isFinite(first.bearing)) return;
      // A full step sideways can be clear when the next long step on
      // the way out is not. Try a shorter continuation after measured
      // progress. Leave that clear step intact if the test fails.
      if (best && !repeating) {
        if (!following || !knownBlock(map,landblockOf(best.objCellId))) return;
        laneOnly=true;
      }
      extra=true;
      yield* shortSteps(now,pose,first,refine);
    }
    for (const q of steps()) {
      if (q.kind!=="scout" || q.guid || q.objective || q.contact || q.interaction || q.refuge ||
          q.outing || q.departure || q.plan || q.relief || q.streetStep || q.returnPortal ||
          q.avoid || q.hazard || q.narrow || q.exposed || q.crowded || q.closeGroup ||
          !q.objCellId || isEnvCellId(q.objCellId) || m.danger[tileOf(q)]>now ||
          crosses(now,pose,q) || !clear(q)) continue;
      const [a,b]=position(q), d=Math.hypot(a-x,b-y);
      if (!(d>=12 && d<=54.01) || crossesSea(session,x,y,a,b) ||
          avoid.some(([i,j])=>closesOn(a-x,b-y,i-x,j-y,48))) continue;
      const dx=(a-x)/d,dy=(b-y)/d;
      let repeat=0;
      for (const p of blocked) {
        const along=(x-p.x)*p.dx+(y-p.y)*p.dy;
        if (along<=30 && along>=-60 && Math.abs((x-p.x)*p.dy-(y-p.y)*p.dx)<36)
          repeat+=unit((dx*p.dx+dy*p.dy-.5)*2);
      }
      const novel=!knownBlock(map,landblockOf(q.objCellId));
      const overlap=trailOverlap(track,now,[x,y],[a,b]);
      const follow=heading ? (dx*heading.dx+dy*heading.dy)*44 : 0;
      const prior=Math.max(-12,Math.min(12,(q.score || 0)*.25))-Math.min(120,repeat*75);
      const value=(novel?150:0)+follow-2*overlap+prior;
      if (extra && (repeat>=.5 || d>24.01)) continue;
      const along=bend ? dx*lastTurn.dx+dy*lastTurn.dy : 0;
      if (along>=.25 && !extra && !q.frontier && !q.emptySearch && !novel &&
          repeat<.5 && overlap<36 && !closesOn(a-x,b-y,r.x-x,r.y-y,50)) {
        const price=along*d+value;
        if (price>sideValue) {sidestep={q,dx,dy};sideValue=price;}
      }
      if (extra && following && !novel) {
        consider(guide,q,a,b,d,overlap,prior);
        if (laneOnly) continue;
      }
      if (value>score) {
        best=q;score=value;aim={dx,dy};
        reversed=along<=-.5 && !novel && !q.frontier && !q.emptySearch;
        repeating=!novel && (repeat>=.5 || overlap>=42);
        short=extra;
      }
      if (!extra && !novel && repeat<.5) {
        if (guide) consider(guide,q,a,b,d,overlap,prior);
        if (starts && starts.length<32) starts.push({q,a,b,d,overlap,prior});
      }
    }
    // A remembered lane may have closed. If nothing advances on it,
    // release it immediately and take the ordinary detour this turn.
    if (!best) {route=undefined;return;}
    if (guide && (!back || !knownBlock(map,landblockOf(best.objCellId)))) {
      route=undefined;
      back=undefined;
    }
    // A slow but successful detour needs room. Require independent
    // bouts of aimless walking and new stops before considering recall.
    while (stalls.length && (stalls[0].at<since || now-stalls[0].at>420000 ||
        stalls[0].at>now)) stalls.shift();
    const last=stalls.at(-1);
    if (circling && (!last || now-last.at>=60000) &&
        blocked.filter(p=>p.at>(last?.at ?? since)).length>=2) {
      stalls.push({x,y,at:now});
      if (stalls.length>8) stalls.shift();
    }
    const nearby=stalls.filter(p=>Math.hypot(x-p.x,y-p.y)<=240);
    let checked=0;
    if (!route && starts && nearby.length>=2 &&
        knownBlock(map,landblockOf(best.objCellId))) {
      if (starts.length) route=earlierGround(m,now,since,x,y,avoid,session,candidate=>{
        checked++;
        const target=earlierBearing(candidate,now,since,x,y,avoid);
        if (!target) return false;
        for (const {q,a,b,d,overlap,prior} of starts) consider(target,q,a,b,d,overlap,prior);
        if (!back) return false;
        guide=target;
        return true;
      });
      pocket={x,y,at:now,cost:Math.min(576,Math.round(walked-net))};
      retry=now+180000;
    }
    const turn=sidestep && reversed && !back;
    if (turn) {
      best=sidestep.q;
      aim={dx:sidestep.dx,dy:sidestep.dy};
      short=false;
    }
    heading ??= {x,y,...aim,start:now};
    if (back) {best=back;short=!!(extra && following);}
    const exhausted=!route && now-since>=300000 && nearby.length>=4 && now-nearby.at(-1).at<=30000 &&
      !first.frontier?.continuing && knownBlock(map,landblockOf(best.objCellId));
    return {...best,detourHeading:{walked:Math.round(walked),net:Math.round(net),
      ...(turn && {sideStep:true}),
      ...(extra && {refined:true,short}),
      ...(checked && {checked}),
      ...(back && {backtrack:guide.left}),
      ...(exhausted && {stalls:nearby.length,span:now-nearby[0].at}),
      interrupted:blocked.length,changed:first!==best}};
  }
  return {mark,observe,crosses,alternative,departure,returnSteps,skirt,offsetSteps,retryCost,leftBehind,clear:clearAll};
}

// Only a confirmed binding can provide an alternative to an exhausted
// search. The landing must offer room to explore and be clear of known
// danger. The caller checks current footing, enemies and active work.
export function detourRecall(m,pose,step,now) {
  const h=step?.detourHeading, home=m.sanctuary, map=m.discovery?.blocks;
  const last=Math.max(m.economy?.productive ?? m.metrics?.lastXpMs ?? now,m.strategy?.lastPaid ?? 0);
  if (!(h?.stalls>=4 && h.span>=180000 && step.kind==="scout" &&
      map?.words && map.last>=0 && now-map.last>=300000 && last>=0 && now-last>=REVIEW_MS &&
      home?.wcid>0 && home.at>=0 && home.at<now-h.span && now-home.at<6*3600000) ||
      m.lossAt!=null || m.discovery.outing || m.recentDeaths?.some(t=>now-t<REVIEW_MS) ||
      m.cooldown?.recall>now || m.cooldown?.detourRecall>now || step.relief || step.guid ||
      step.objective || step.plan || step.frontier?.crossing) return;
  for (const p of [pose,step,home]) {
    const id=p?.objCellId, cell=id&65535;
    if (!(Number.isSafeInteger(id) && id>0 && id<=0xffffffff && cell>=1 && cell<=64 &&
        p.cellResolved!==false && validBlock(id>>>16) && knownBlock(map,id>>>16) &&
        p.x>=0 && p.x<192 && p.y>=0 && p.y<192 && Number.isFinite(p.z)) ||
        m.danger[tileOf(p)]>now || m.cooldown?.[tileOf(p)]>now) return;
  }
  const [x,y]=position(home), [u,v]=position(pose), dist=Math.hypot(u-x,v-y);
  // A short-lived warning can expire while the binding is still
  // current. Consult the player's own record at this level before
  // choosing the landing as a way out of an unproductive walk.
  const ground=m.strategy?.blocks?.[landblockOf(home.objCellId)];
  if (ground && ground.level===m.level && ground.at>=home.at && ground.at<=now &&
      (ground.deaths>0 || ground.retreats>=2 && ground.retreats>ground.paid)) return;
  if (dist<768 || outdoorWarnings(m,now).some(([a,b])=>Math.hypot(a-x,b-y)<144)) return;
  let fresh=0;
  const i=home.objCellId>>>24, j=home.objCellId>>>16&255;
  for (let a=Math.max(i-2,0);a<=Math.min(i+2,side-1);a++)
    for (let b=Math.max(j-2,0);b<=Math.min(j+2,side-1);b++)
      if (!knownBlock(map,a*256+b)) fresh++;
  if (fresh>=3) return {kind:"recall",key:"recall",reason:"exhausted detours",bound:home.at,
    stalls:h.stalls,span:h.span,range:Math.round(dist),fresh};
}

// Compare directions only when picking the next unoccupied block.
// Each paid tile gets at most one vote. A long fight at one spot or one
// lucky reward cannot turn the search. Neither a label nor a sighting
// provides a payout, and current travel and combat checks still apply.
function frontierMargin(m,x,y,now,siteLevel,avoid) {
  const db=m.encounters, start=db?.levelPace?.start, died=m.recentDeaths?.at(-1);
  if (!siteLevel || m.vitae || m.lossAt!=null || died!=null && now-died<600000 ||
      !(m.level>0 && start?.level===m.level && start.at>=0 && start.at<=now)) return;
  const paid=db.paid-start.paid, xp=db.xp-start.linkedXp;
  if (!(paid>=64 && xp>0 && Number.isFinite(xp))) return;
  const high={n:0,x:0,y:0}, low={n:0,x:0,y:0};
  for (const key in m.sites) {
    const p=m.sites[key], id=p.objCellId&65535, age=now-p.at;
    if (!(id>=1 && id<=64 && p.kills>0 && p.xp>0 && age>=0 && age<1800000) ||
        p.at<start.at || died!=null && p.at<=died || m.danger[key]>now || key!==tileOf(p)) continue;
    const [u,v]=position(p), dx=u-x, dy=v-y, d=Math.hypot(dx,dy);
    if (!(d>0 && d<768)) continue;
    // A tile can span different visits and opponents. Only the newest
    // receipt shares its timestamp and appraisal with this position.
    const level=siteLevel(p), gain=p.kills===1 ? p.xp : p.lastGain;
    if (!(level>0 && level<=1.2*m.level && Number.isFinite(gain))) continue;
    const side=weakReward(m,now,level,gain) ? low : gain>=1.5*xp/paid ? high : undefined;
    if (!side || side===high && avoid.some(([a,b])=>Math.hypot(a-u,b-v)<144)) continue;
    const weight=unit((768-d)/384)*unit((1800000-age)/1200000)/Math.max(d,60);
    side.x+=weight*dx;
    side.y+=weight*dy;
    side.n++;
  }
  // Require spatial agreement. Cap the influence of both sides together
  // at a quarter block, regardless of the number or size of rewards.
  const a=high.n>=2 ? 1/high.n : 0, b=low.n>=3 ? 1/low.n : 0;
  const dx=a*high.x-b*low.x, dy=a*high.y-b*low.y;
  const length=Math.hypot(dx,dy);
  if (length>=.25) return {x:48*dx/Math.max(1,length),y:48*dy/Math.max(1,length)};
}

// A succession of over-level stops can put the search on the wrong
// side of a difficulty gradient. Only the character's own receipts can
// suggest which way to turn. Keep one vote per occupied block and stop
// using distant evidence well before reaching the old hunting ground.
function earningSide(m,x,y,now,siteLevel,avoid) {
  const db=m.encounters, start=db?.levelPace?.start, died=m.recentDeaths?.at(-1);
  const penalty=m.vitae ?? 0;
  if (!siteLevel || !(penalty>=0 && penalty<15) || m.lossAt!=null || died!=null && now-died<600000 ||
      !(m.level>0 && start?.level===m.level && start.at>=0 && start.at<=now)) return;
  const paid=db.paid-start.paid, xp=db.xp-start.linkedXp;
  if (!(Number.isSafeInteger(paid) && paid>=64 && Number.isSafeInteger(xp) && xp>0)) return;
  const votes=new Map(), horizon=6*3600000;
  for (const key in m.sites) {
    const p=m.sites[key], cell=p.objCellId&65535, b=landblockOf(p.objCellId);
    if (!(Number.isSafeInteger(p.objCellId) && p.objCellId>0 && p.objCellId<=0xffffffff &&
        cell>=1 && cell<=64 && p.cellResolved!==false && validBlock(b) && knownBlock(m.discovery.blocks,b) &&
        p.x>=0 && p.x<192 && p.y>=0 && p.y<192 && p.kills>=1 && p.xp>0 &&
        p.at<=now && now-p.at<horizon && p.at>=start.at) ||
        died!=null && p.at<=died || m.danger[key]>now || tileOf(p)!==key) continue;
    const [a,bY]=position(p), dx=a-x, dy=bY-y, d=Math.hypot(dx,dy);
    if (!(d>768) || avoid.some(([u,v])=>Math.hypot(u-a,v-bY)<144)) continue;
    const prior=votes.get(b);
    if (prior && prior.at>=p.at) continue;
    const level=siteLevel(p), gain=p.kills===1 ? p.xp : p.lastGain;
    const eligible=Number.isSafeInteger(level) && level>0 && level<=m.level*(1-penalty/100) &&
      Number.isSafeInteger(gain) && gain>=xp/paid && gain<=p.xp;
    const w=eligible ? (1-(now-p.at)/horizon)/(1+d/3840) : 0;
    votes.set(b,{at:p.at,w,x:dx/d,y:dy/d});
  }
  return agreement(votes.values(),88);
}

function agreement(votes,reach) {
  let east=0,north=0,weight=0,squares=0,n=0;
  for (const vote of votes) if (vote.w>0) {
    east+=vote.w*vote.x;
    north+=vote.w*vote.y;
    weight+=vote.w;
    squares+=vote.w*vote.w;
    n++;
  }
  const length=Math.hypot(east,north);
  if (n>=3 && weight>=.5 && weight*weight>=2.25*squares && length>=.6*weight) {
    const scale=reach/Math.max(weight,1);
    return {x:east*scale,y:north*scale,reach,n};
  }
}

// A death can discredit one side of the search without erasing every
// experience in the opposite direction. Only use this distinction
// after a subsequent payment and two full intervals without another.
function lossBearing(m,x,y,now,intent) {
  const db=m.strategy, e=m.economy, site=m.deathSite, cell=site?.objCellId;
  const at=m.recentDeaths?.at(-1), row=db.blocks?.[cell>>>16];
  if (!(intent.overmatched && !intent.returning && m.vitae>=0 && m.vitae<15 &&
      m.lossAt==null && m.recoveringSince==null && m.recentDeaths?.length===1 &&
      at>0 && at<db.lastPaid && db.lastPaid===e?.productive && now-db.lastPaid>=2*REVIEW_MS &&
      db.last?.paid===0 && db.last.retreats===0 && db.last.deaths===0 && db.last.ms>=.75*REVIEW_MS &&
      db.window?.paid===0 && db.window.retreats===0 && db.window.deaths===0 &&
      e.last?.paid===0 && !e.last.skipped && e.last.deaths===0 &&
      e.last.closed<=now && now-e.last.closed<REVIEW_MS &&
      Number.isSafeInteger(cell) && cell>0 && cell<=0xffffffff && validBlock(cell>>>16) &&
      (cell&65535)>=1 && (cell&65535)<=64 && site.cellResolved!==false &&
      site.x>=0 && site.x<192 && site.y>=0 && site.y<192 &&
      row?.level===m.level && row.deaths>0 && row.lossAt===at)) return;
  const [u,v]=position(site);
  if (Math.hypot(u-x,v-y)>768) return {x:u-x,y:v-y};
}

// Early in a level, short stops can agree on a direction before any
// one of them earns a repeat visit. Compare their latest payments with
// both personally observed levels. A fresh start has no such baseline.
function earlyThreshold(m,now) {
  const db=m.strategy, e=m.encounters, start=e?.levelPace?.start, prev=e?.levelPace?.recent?.at(-1);
  if (!(m.vitae===0 && m.lossAt==null && m.recoveringSince==null &&
      db?.window?.deaths===0 && db.window.retreats===0 && db.lastPaid===m.economy?.productive &&
      now-db.lastPaid>=600000 && start?.level===m.level && start.at>=0 && start.at<=db.lastPaid &&
      Number.isSafeInteger(start.deaths) && m.metrics?.deaths===start.deaths &&
      !(m.recentDeaths?.at(-1)>=start.at) && prev?.from===m.level-1 && prev.to===m.level && prev.ms>0 &&
      Number.isSafeInteger(prev.paid) && prev.paid>=64 && Number.isSafeInteger(prev.linkedXp) &&
      prev.linkedXp>0 && start.paid>=prev.paid && start.linkedXp>=prev.linkedXp)) return;
  const paid=e.paid-start.paid, xp=e.xp-start.linkedXp;
  if (Number.isSafeInteger(paid) && paid>=8 && paid<64 && Number.isSafeInteger(xp) && xp>0)
    return Math.max(xp/paid,prev.linkedXp/prev.paid);
}

function recentReceipt(m,r,siteLevel,threshold) {
  const p=r.p, s=m.sites?.[tileOf(p)];
  if (!(r.last>=m.encounters.levelPace.start.at && s?.at===r.last && s.objCellId===p.objCellId &&
      s.x===p.x && s.y===p.y && s.z===p.z && s.cellResolved!==false &&
      Number.isSafeInteger(s.kills) && s.kills>0 && Number.isSafeInteger(s.xp))) return false;
  const level=siteLevel(s), gain=s.kills===1 ? s.xp : s.lastGain;
  return Number.isSafeInteger(level) && level>0 && level<=m.level &&
    Number.isSafeInteger(gain) && gain>=threshold && gain<=s.xp && gain<=r.xp;
}

// Count whole paid blocks at the present level. The rate includes
// fruitless visits and the cost of walking through the block. A single
// great win cannot outvote the rest or become a destination.
function earningRegion(m,x,y,now,avoid,intent,walk,siteLevel) {
  const db=m.strategy, ref=intent.reference;
  const since=Math.max(m.recentDeaths?.at(-1) ?? 0,m.sanctuary?.at ?? 0);
  const wide=intent.widenMs>0;
  if (!(ref>0 && m.level>0 && db?.lastPaid<=now)) return;
  // The longer search must pay for its extra distance. Ordinary
  // scouting gets only the existing short directional preference.
  let reach=88;
  if (wide) {
    if (!(walk>0)) return;
    // The difference between opposite bearings costs at most half
    // the spare walking time, capped at three blocks.
    reach=Math.min(1.5*192,intent.widenMs/(4*walk));
    if (!(reach>88)) return;
  } else if (!intent.overmatched || m.lossAt!=null ||
      !((m.vitae ?? 0)>=0 && (m.vitae ?? 0)<15)) return;
  const votes=[], older=[], horizon=6*3600000;
  const loss=lossBearing(m,x,y,now,intent);
  const floor=!wide && siteLevel && earlyThreshold(m,now), early=[];
  for (const key in db.blocks) {
    const b=Number(key), r=db.blocks[key], p=r.p;
    const before=r.last<=since;
    if (before && (!loss || !(r.last>(m.sanctuary?.at ?? 0) && r.at<since))) continue;
    if (!(validBlock(b) && String(b)===key && knownBlock(m.discovery.blocks,b) && r.level===m.level &&
        Number.isSafeInteger(r.paid) && r.paid>0 && r.ms>0 && r.xp>0 && r.last<=db.lastPaid &&
        now-r.last<horizon && r.last<=r.at && r.at<=now && !r.deaths && !r.retreats &&
        !(r.deferred>now) && !(r.overAt>now-REVIEW_MS) && r.dry>=0 && r.dry<2 &&
        Number.isSafeInteger(p?.objCellId) && p.objCellId>0 && p.objCellId<=0xffffffff &&
        p.objCellId>>>16===b && (p.objCellId&65535)>=1 && (p.objCellId&65535)<=64 &&
        p.cellResolved!==false && p.x>=0 && p.x<192 && p.y>=0 && p.y<192) ||
        m.danger[tileOf(p)]>now) continue;
    const [a,bY]=position(p), dx=a-x, dy=bY-y, d=Math.hypot(dx,dy);
    const rate=r.xp*3600000/r.ms;
    if (!(d>192 && rate>ref && Number.isFinite(rate)) ||
        avoid.some(([u,v])=>Math.hypot(u-a,v-bY)<144)) continue;
    const fade=(1-(now-r.last)/horizon)/(1+d/3840);
    // Charge a full additional minute of empty searching in every
    // block before considering even one of the less certain votes.
    if (floor && !before && d>384 && Number.isSafeInteger(r.ms) && Number.isSafeInteger(r.xp)) {
      const adjusted=r.xp*3600000/(r.ms+60000);
      if (adjusted>ref && recentReceipt(m,r,siteLevel,floor))
        early.push({w:fade*unit(adjusted/(2*ref))/(1+r.dry),x:dx/d,y:dy/d});
    }
    // A few costly encounters can yield an impressive single payment.
    // Require repeat wins and a full minute in each distant block
    // before the shorter preference can use its measured rate.
    if (before && !(dx*loss.x+dy*loss.y<0)) continue;
    if ((!wide || before) && (r.paid<2 || r.ms<60000 || !(d>768) ||
        !Number.isSafeInteger(r.xp) || !Number.isSafeInteger(r.ms))) continue;
    const support=unit(d/768)*unit(r.ms/60000)*unit(rate/(2*ref))/(1+r.dry);
    const w=support*fade;
    (before?older:votes).push({w,x:dx/d,y:dy/d});
  }
  const current=agreement(votes,reach);
  if (current || votes.length>=3) return current;
  const prior=!votes.length && agreement(older,88);
  if (prior) return {...prior,earlier:true};
  const tentative=early.length>=3 && agreement(early,48);
  if (tentative) return {...tentative,early:true};
}

function setAside(f,now,blocked=false) {
  f.misses.push({block:f.block,at:now,...(blocked && {blocked:true})});
  if (f.misses.length>16) f.misses.shift();
  delete f.retries;
  delete f.block;
}

// A series of confirmed obstructions on the same outward approach is
// stronger evidence than elapsed time alone. Stop aiming at this block
// briefly. Never label it visited, close an entrance or ban a passage.
export function deferFrontier(m,pose,g,now) {
  const f=m.discovery?.frontier,map=m.discovery?.blocks,step=g?.frontier;
  if (!map?.words || !validBlock(f?.block) || !Array.isArray(f.misses) ||
      !pose?.objCellId || isEnvCellId(pose.objCellId) || pose.cellResolved===false ||
      !(f.start<=f.at && f.at<=now && now-f.at<75000 && now-f.start<600000) ||
      knownBlock(map,f.block) || step?.block!==f.block || !(step.gain>0) ||
      g.kind!=="scout" || !g.objCellId || isEnvCellId(g.objCellId) || g.guid || g.relief ||
      g.objective || g.plan || g.departure || g.returnPortal || g.detourHeading ||
      step.entrance || step.supplier || step.fieldReturn || step.continuing || step.harvest ||
      step.crossing && landblockOf(g.objCellId)!==f.block || !(g.obstructions>0)) return;
  const [x,y]=position(pose), d=Math.hypot(f.x-x,f.y-y);
  if (!Number.isFinite(d) || !(d<=f.best+360)) return;
  const progress=Math.max(f.at,map.last ?? 0,m.economy?.productive ?? m.metrics?.lastXpMs ?? 0);
  let r=f.retries;
  if (r && now===r.at) return;
  if (!r || now<r.at || now-r.start>=90000 || progress>r.start || d<=r.best-12)
    r=f.retries={at:now,start:now,best:d,n:0};
  r.at=now;
  r.n++;
  if (r.n<3 || now-r.start<10000) return;
  setAside(f,now,true);
  return {interruptions:r.n,ms:now-r.start};
}

// A second timeout in the same direction can end a long walk near
// its starting point even when every individual step succeeded.
// Price only this next choice, using the observed excess distance.
function repeatedBearing(m,f,x,y,now,track,quietSince) {
  const prior=f.misses.at(-1), start=f.start;
  if (!prior || prior.blocked || !validBlock(prior.block) || prior.block===f.block ||
      prior.at!==start || now-start>150000 || !track?.length ||
      !(Number.isFinite(quietSince) && quietSince>=0 && start>=Math.max(quietSince,
        m.discovery.blocks.last ?? 0,m.metrics?.lastXpMs ?? 0,m.strategy?.lastPaid ?? 0,
        m.economy?.productive ?? 0,m.recentDeaths?.at(-1) ?? 0,m.sanctuary?.at ?? 0))) return;
  const facing=block=>{
    const u=(block>>>8)*192+96-x,v=(block&255)*192+96-y,d=Math.hypot(u,v);
    if (d>0 && d<=4*192) return [u/d,v/d];
  };
  const a=facing(prior.block),b=facing(f.block);
  if (!a || !b || a[0]*b[0]+a[1]*b[1]<.5) return;
  let px=x,py=y,time=now,walk=0;
  for (let i=track.length-1;i>=0;i--) {
    const {at,xy:[u,v]}=track[i];
    if (at<start) break;
    const step=Math.hypot(px-u,py-v);
    if (!(at<=time && time-at<=12000 && step<=20 && Math.hypot(x-u,y-v)<=192)) return;
    walk+=step;
    px=u;py=v;time=at;
  }
  const net=Math.hypot(x-px,y-py);
  if (time-start>4000 || walk<192 || net>96) return;
  const u=a[0]+b[0],v=a[1]+b[1],len=Math.hypot(u,v);
  return {x:u/len,y:v/len,cost:Math.min(384,walk-net)};
}

function frontierPoint(m,x,y,now,siteLevel,avoid,session,intent,pocket,track,quietSince) {
  const db=m.discovery,map=db.blocks,bearing=m.bearing;
  const a=Math.floor(x/192), b=Math.floor(y/192);
  const f=db.frontier ??= {misses:[]};
  f.misses=f.misses.filter(r=>r.at<=now && now-r.at<(r.blocked?180000:900000) && !knownBlock(map,r.block));
  const gap=(u,v)=>Math.hypot(u-x,v-y);
  const mismatched=intent?.mode==="explore" && intent.overmatched && !intent.returning && !!siteLevel;
  const recent=intent?.mode!=="hunt" && !intent?.returning ? pocket : undefined;
  const walk=!recent && intent?.mode==="explore" && !intent.returning && intent.widenMs>0 &&
    track?.length && walkingCost(track,now);
  const review=walk>0 ? m.economy?.last?.closed : undefined;
  let timeout;
  if (f.wideAt===review && f.detourAt===recent?.at && (f.pressureShift==null || mismatched) &&
      (!f.earlyBlocks || mismatched && !intent.widenMs && now-f.start<75000 &&
        m.strategy?.lastPaid<f.start && f.start>=(m.sanctuary?.at ?? 0) &&
        f.start>=(m.strategy?.plan?.start ?? 0) && earlyThreshold(m,now)) &&
      (!f.earlierBlocks || mismatched && m.strategy?.lastPaid<f.start && f.start>=(m.sanctuary?.at ?? 0) &&
        !m.strategy.window?.retreats && !m.strategy.window?.deaths) &&
      (!f.rateBlocks || !intent?.widenMs && f.start>=(m.sanctuary?.at ?? 0) &&
        f.start>=(m.strategy?.plan?.start ?? 0)) &&
      validBlock(f.block) && !knownBlock(map,f.block) && Number.isFinite(f.x) && Number.isFinite(f.y) &&
      !openSea(session,f.x,f.y) && (!!f.wet===crossesSea(session,x,y,f.x,f.y)) &&
      f.at<=now && f.at>=f.start && now-f.start<600000 && gap(f.x,f.y)<=f.best+360) {
    const d=gap(f.x,f.y);
    if (d<=f.best-12) {f.at=now;f.best=d;}
    const trial=f.earningShift!=null;
    // Two completed loops without progress are stronger evidence than
    // reaching every scout waypoint. Try a different bearing briefly.
    const circling=!trial && !recent && intent?.mode==="explore" && !intent.returning &&
      Number.isFinite(quietSince) && quietSince>=0 && now-f.at<75000 &&
      walkedCircuit(track,now,Math.max(quietSince,f.at,map.last ?? 0,
        m.metrics?.lastXpMs ?? 0,m.economy?.productive ?? 0),x,y,2);
    if (circling || now-f.at>=(trial?15000:75000)) {
      if (!trial && !circling && !recent && intent?.mode==="explore" && !intent.returning &&
          f.margin==null && f.pressureShift==null && f.detourAt==null)
        timeout=repeatedBearing(m,f,x,y,now,track,quietSince);
      setAside(f,now,trial || circling);
    }
    else if (!trial || now-f.start<intent?.widenMs) return f;
  }
  delete f.retries;
  delete f.block;
  delete f.margin;
  delete f.yieldShift;
  delete f.pressureShift;
  delete f.rateBlocks;
  delete f.earlyBlocks;
  delete f.earlierBlocks;
  delete f.outward;
  delete f.sea;
  delete f.wet;
  delete f.skirtSea;
  delete f.detourAt;
  delete f.backCost;
  delete f.turnCost;
  delete f.wideAt;
  delete f.earningShift;
  delete f.earningBlocks;
  const margin=frontierMargin(m,x,y,now,siteLevel,avoid);
  // Spend this opportunity on one bearing per review. If progress
  // stalls, the ordinary search can choose another side promptly.
  const wider=!margin && review!=null && f.widenedAt!==review && earningRegion(m,x,y,now,avoid,intent,walk);
  const sidePay=!margin && !wider && mismatched && earningSide(m,x,y,now,siteLevel,avoid);
  const rates=!margin && !sidePay && mismatched && !recent && !intent.widenMs &&
    earningRegion(m,x,y,now,avoid,intent,undefined,siteLevel);
  const regional=wider || sidePay || rates;
  const turn=!regional && !margin && timeout;
  if (turn) f.turnCost=Math.round(turn.cost);
  const back=recent && !regional && !margin && gap(recent.x,recent.y);
  const reach=intent?.mode==="explore" && intent.reference>0 ? 48+48*unit(intent.expansion) : 0;
  const away=!regional && !margin && intent?.mode!=="hunt" && !intent?.returning &&
    (back ? {x:(x-recent.x)/back,y:(y-recent.y)/back} : awayFromHome(m,x,y));
  const pull=away ? Math.min(160,192-reach) : 0;
  // Square rings, nearest first. Stop once even a point on the nearest
  // face of the next ring cannot improve the best available direction.
  const missed=new Set(f.misses.map(row=>row.block));
  let best=Infinity,across=Infinity;
  const test=(i,j)=>{
    if (i<0 || i>=side || j<0 || j>=side) return;
    const block=i*256+j;
    if (knownBlock(map,block) || missed.has(block)) return;
    const u=i*192+96, v=j*192+96, d=gap(u,v);
    // A resident, entirely wet block cannot be entered. It remains
    // unvisited. Do not infer anything from height or an absent mesh.
    if (openSea(session,u,v)) {f.sea=(f.sea || 0)+1;return;}
    // Ordinary directional biases stay below one extra block. A
    // wider search replaces the ordinary course with its own price.
    const bias=margin && d>0 ? (margin.x*(u-x)+margin.y*(v-y))/d : 0;
    const shift=reach ? reach*neighbourhood(m.strategy,block,now,intent.reference,m.level) : 0;
    const course=regional && d>0 ? (regional.x*(u-x)+regional.y*(v-y))/d :
      away && d>0 ? pull*(away.x*(u-x)+away.y*(v-y))/d :
      Number.isFinite(bearing)?32*Math.cos(Math.atan2(v-y,u-x)-bearing):0;
    // Price the component heading back into a stalled approach at
    // the excess distance we actually walked there. A crosswise or
    // outward bearing costs nothing. All destinations remain eligible.
    const costBack=back && d>0 ? recent.cost*unit(((recent.x-x)*(u-x)+(recent.y-y)*(v-y))/(back*d)) : 0;
    const along=turn && d>0 ? turn.cost*unit((turn.x*(u-x)+turn.y*(v-y))/d) : 0;
    const rank=d-bias-shift-course+costBack+along;
    if (rank>=best) return;
    // An unknown block beyond an observed stretch of open sea is
    // a poor straight bearing. Allow the same twelve-block search
    // span used for an untried entrance. Keep a finite fallback
    // on enclosed islands. Only local routing can approve a step.
    const wet=crossesSea(session,x,y,u,v);
    if (wet) across=Math.min(across,rank);
    const cost=rank+(wet?12*192:0);
    if (cost>=best) return;
    best=cost;
    if (wet) f.wet=true;
    else delete f.wet;
    Object.assign(f,{block,x:u,y:v,best:d,start:now,at:now});
    if (margin) f.margin=Math.round(bias);
    if (reach) f.yieldShift=Math.round(shift);
    if (regional?.earlier) f.earlierBlocks=regional.n;
    if (review!=null) f.wideAt=review;
    if (wider) {
      f.widenedAt=review;
      f.earningBlocks=wider.n;
      f.earningShift=Math.round(course);
    } else if (regional) {
      f.pressureShift=Math.round(course);
      if (rates?.early) f.earlyBlocks=rates.n;
      else if (rates) f.rateBlocks=rates.n;
    }
    if (away) f.outward=Math.round(course);
    if (recent) f.detourAt=recent.at;
    if (back) f.backCost=Math.round(costBack);
  };
  const bonus=(regional?regional.reach:margin?80:pull || 32)+reach;
  for (let r=1;r<side && (r-.5)*192-bonus<best;r++) {
    for (let i=-r;i<=r;i++) {test(a+i,b-r);test(a+i,b+r);}
    for (let j=1-r;j<r;j++) {test(a-r,b+j);test(a+r,b+j);}
  }
  if (f.block!=null) {
    if (!f.wet && across<best) f.skirtSea=true;
    return f;
  }
}

// A bearing to an observed entrance can run into open sea. Look for
// a bend within the same walk allowance on personally occupied ground.
// A block says nothing about passability. The local movement and hazard
// checks below still have to approve each individual step.
function dryBend(m,x,y,now,session,lead,avoid,track) {
  if (!lead?.key || lead.repeat || lead.supplier || lead.fieldReturn || lead.continuing ||
      !(lead.allowance>0 && Number.isFinite(lead.allowance) && lead.d>144 && lead.walk>0 && track?.length) ||
      !crossesSea(session,x,y,lead.x,lead.y)) return;
  const pace=walkingCost(track,now);
  if (!(pace>0)) return;
  const range=lead.allowance/(1.3*pace);
  const block=(u,v)=>Math.floor(u/192)*256+Math.floor(v/192);
  const start=block(x,y), end=block(lead.x,lead.y), map=m.discovery.blocks;
  const eligible=b=>{
    if (!validBlock(b) || !knownBlock(map,b)) return false;
    const row=m.strategy?.blocks?.[b];
    return !(row && row.level===m.level && row.at<=now && now-row.at<6*3600000 &&
      (row.deaths || row.retreats>=2 && row.retreats>row.paid));
  };
  if (!(eligible(start) && eligible(end)) ||
      openSea(session,x,y) || openSea(session,lead.x,lead.y)) return;
  const clear=(a,b,u,v)=>!crossesSea(session,a,b,u,v) &&
    !avoid.some(([i,j])=>closesOn(u-a,v-b,i-a,j-b,48));
  // Shorten a leg only across blocks the player has occupied.
  const shortcut=(x,y,u,v)=>{
    if (!clear(x,y,u,v)) return false;
    let i=Math.floor(x/192),j=Math.floor(y/192);
    const dx=u-x,dy=v-y,target=block(u,v);
    for (let n=0;n<=18;n++) {
      if (i*256+j===target) return true;
      const a=i===(target>>>8) ? Infinity : (192*(i+(dx>0?1:0))-x)/dx;
      const b=j===(target&255) ? Infinity : (192*(j+(dy>0?1:0))-y)/dy;
      if (a<=b) i+=Math.sign(dx);
      if (b<=a) j+=Math.sign(dy);
      if (!eligible(i*256+j)) return false;
    }
    return false;
  };
  const root={b:start,x,y,steps:0};
  const queue=[root], seen=new Set([start]);
  for (let k=0;k<queue.length;k++) {
    const p=queue[k];
    if (p.b===end) {
      let dist=0,u=lead.x,v=lead.y;
      for (let q=p;q!==root;q=q.prev) {
        dist+=Math.hypot(q.x-u,q.y-v);
        u=q.x;v=q.y;
        if (q!==p && shortcut(u,v,lead.x,lead.y)) dist=Math.hypot(lead.x-u,lead.y-v);
        if (!shortcut(x,y,u,v)) continue;
        const first=Math.hypot(u-x,v-y), metres=Math.ceil(dist+first);
        if (first>=48 && metres<range) return {x:u,y:v,metres};
        return;
      }
      return;
    }
    if (p.steps>=18) continue;
    for (const b of [p.b-1,p.b+1,p.b-256,p.b+256]) {
      if (seen.has(b) || !eligible(b)) continue;
      const u=b===end?lead.x:(b>>>8)*192+96, v=b===end?lead.y:(b&255)*192+96;
      if (!clear(p.x,p.y,u,v)) continue;
      if (queue.length>=256) return;
      queue.push({b,x:u,y:v,steps:p.steps+1,prev:p});
      seen.add(b);
    }
  }
}

// A direct bearing may repeatedly lead to the wrong side of a ridge.
// Price a short connection to the ground occupied near an active
// entrance. This only influences an already admissible scouting step.
function sightLine(m,x,y,now,lead,avoid,session,track) {
  if (!(lead?.trailMs>0 && lead.d>72 && lead.d<=384 && track?.length) ||
      lead.repeat || lead.continuing || lead.supplier || lead.fieldReturn || lead.allowance) return;
  const p=m.discovery.openings?.[lead.key], foot=p?.foot;
  const from=Math.max(0,now-6*3600000,m.recentDeaths?.at(-1) ?? 0);
  if (!foot || p.at!==p.triggerAt || p.inactiveAt!=null || !(p.at>from && p.at<=now &&
      foot.at>from && now-foot.at>=30000 && Math.abs(foot.z-p.z)<=6 && distance(foot,p)<=60) ||
      isEnvCellId(p.objCellId) || isEnvCellId(foot.objCellId) || m.danger[tileOf(p)]>now || !m.visits) return;
  const [tx,ty]=position(p), [fx,fy]=position(foot), stop=tileOf(foot), tail=distance(foot,p);
  if (!(Math.hypot(tx-lead.x,ty-lead.y)<1 && m.visits[stop]>=foot.at-5000)) return;
  const pace=walkingCost(track,now);
  if (!(pace>0)) return;
  const cap=Math.min(lead.trailMs/(1.3*pace),lead.d*1.75);
  if (cap<lead.d) return;
  const start={x,y,i:Math.floor(x/24),j:Math.floor(y/24),walk:0};
  const open=new MinHeap(), best=new Map([[start.i*2048+start.j,0]]);
  open.push(start,0);
  // Limit both time and memory, including on densely explored maps.
  for (let n=0;n<80 && open.size;n++) {
    const q=open.pop();
    if (q.walk!==best.get(q.i*2048+q.j)) continue;
    if (q.stop) {
      let aim=q;
      while (aim.prev!==start && aim.walk>74) aim=aim.prev;
      const d=Math.hypot(aim.x-x,aim.y-y);
      if (d>=30 && aim.walk>=36 && !crossesSea(session,x,y,aim.x,aim.y))
        return {x:aim.x,y:aim.y,d,metres:Math.round(q.walk+tail)};
      return;
    }
    for (let i=q.i-1;i<=q.i+1;i++) for (let j=q.j-1;j<=q.j+1;j++) {
      if (i<0 || j<0 || i>=8*side || j>=8*side || i===q.i && j===q.j) continue;
      const mark=i*2048+j, key=i+","+j, at=m.visits[key];
      if (!(at>from && at<=now+1) || m.danger[key]>now) continue;
      const last=key===stop, u=last?fx:24*i+12, v=last?fy:24*j+12;
      const walk=q.walk+Math.hypot(u-q.x,v-q.y);
      if (walk>=(best.get(mark) ?? Infinity)) continue;
      const price=walk+Math.hypot(u-fx,v-fy);
      if (price+tail>cap) continue;
      const b=(i>>3)*256+(j>>3), row=m.strategy?.blocks?.[b];
      if (!knownBlock(m.discovery.blocks,b) || crossesSea(session,q.x,q.y,u,v) ||
          avoid.some(([a,b])=>closesOn(u-q.x,v-q.y,a-q.x,b-q.y,48)) ||
          row && row.level===m.level && row.at>from && row.at<=now &&
            (row.deaths || row.retreats>=2 && row.retreats>row.paid)) continue;
      if (best.size>=192 || open.size>=192) return;
      best.set(mark,walk);
      open.push({x:u,y:v,i,j,walk,prev:q,stop:last},price);
    }
  }
}

// A barrier can also send the player round a triangle. Look only at
// continuous movement after the last advance, payment or interruption.
// A long straight leg and a small wobble at the destination do not count.
function walkedCircuit(track,now,since,x,y,laps=1) {
  if (!(track?.length>=5 && since>=0 && now-since>=12000*laps)) return false;
  let px=x,py=y,time=now,end=now,length=0,far=0;
  for (let i=track.length-1;i>=0;i--) {
    const {at,xy:[a,b]}=track[i];
    const step=Math.hypot(a-px,b-py), gap=Math.hypot(x-a,y-b);
    if (!(at>=since && at<=time && time-at<=5000 && now-at<=60000 && step<=20)) break;
    length+=step;
    far=Math.max(far,gap);
    if (end-at>=12000 && length>=72 && far>=32 && gap<=16) {
      if (--laps===0) return true;
      end=at;
      length=far=0;
    }
    px=a;py=b;time=at;
  }
  return false;
}

// Read back the actual path, not the last two destinations. Only an
// uninterrupted out-and-back in the same narrow corridor qualifies.
function retraced(track,now,start,x,y,u,v) {
  const dx=u-x,dy=v-y,len=Math.hypot(dx,dy);
  if (!(len>=28 && len<=54.01)) return false;
  let px=x,py=y,time=now,far=false;
  for (let i=track.length-1;i>=0;i--) {
    const {at,xy:[a,b]}=track[i];
    if (!(at>=start && at<=time && time-at<=5000 && now-at<=45000 &&
        Math.hypot(a-px,b-py)<=20 && Math.abs((a-x)*dy-(b-y)*dx)<=12*len)) break;
    if (far && Math.hypot(x-a,y-b)<=10) return true;
    if (Math.hypot(u-a,v-b)<=10) far=true;
    px=a;py=b;time=at;
  }
  return false;
}

// Only compare the clearance of bearings through a previous stall.
// A step must still pass the present walk's safety and progress tests.
function pastStop(lead,x,y) {
  const p=lead?.repeat ? lead.detour : lead?.approachStop;
  if (!p || !lead.key || lead.transfer || lead.allowance || lead.continuing || lead.inspect || lead.similar ||
      !(lead.d>144 && p.weight>0 && p.weight<=1 && Math.hypot(p.x-x,p.y-y)<=192)) return;
  function clearance(a,b) {
    const dx=lead.x-a, dy=lead.y-b;
    const t=unit(((p.x-a)*dx+(p.y-b)*dy)/(dx*dx+dy*dy));
    return Math.min(96,Math.hypot(p.x-a-t*dx,p.y-b-t*dy));
  }
  if (!closesOn(lead.x-x,lead.y-y,p.x-x,p.y-y,96)) return;
  const initial=clearance(x,y);
  return (u,v)=>Math.min(36,p.weight*Math.max(0,clearance(u,v)-initial));
}

// A creature near the edge of sight can interrupt a return bearing.
// Only keep progress if the entire new step stays clear, including
// the part before the endpoint. Treat the current gap as a minimum
// when already inside the ordinary clearance.
function passingReturn(m,x,y,context) {
  const {course,live}=context;
  if (!course?.fieldReturn || !course.committed || !context.intent?.returning ||
      !context.track?.length || m.vitae!==0 || !live?.length) return;
  const gap=(u,v)=>Math.hypot(u-course.x,v-course.y);
  const before=gap(x,y);
  if (!(before>90)) return;
  const points=[];
  let count=0;
  for (const p of live) {
    if (p.kind!=="creature") continue;
    if (!p.objCellId || isEnvCellId(p.objCellId) || points.length>=24) return;
    const [a,b]=position(p), dx=a-x, dy=b-y, d=Math.hypot(dx,dy);
    if (!(d>=24)) return;
    if (d<48) {
      const prior=m.types?.[p.wcid];
      const level=p.level ?? (!prior?.variable && prior?.level===p.estimate ? p.estimate : undefined);
      if (++count>3 || p.costly || p.avoid || !(level>0 && level<.7*m.level)) return;
    }
    points.push([dx,dy]);
  }
  if (!count) return;
  const gain=(u,v)=>before-gap(u,v);
  const clear=(u,v)=>!points.some(([dx,dy])=>closesOn(u-x,v-y,dx,dy,48));
  return {count,gain,clear};
}

// Price only the extra progress the local floor can substantiate.
// A body on a bridge and an elevated portal can both be far above
// the terrain. In either case retain the ordinary horizontal ranking.
function approachHeight(session,pose,x,y,lead,before) {
  if (!Number.isFinite(lead?.targetZ) || pose.cellResolved===false ||
      typeof session?.terrainHeightAt!=="function" || !(before>0 && before<=144)) return;
  function floor(u,v) {
    try { return session.terrainHeightAt(u,v); }
    catch { return undefined; }
  }
  const start=floor(x,y), finish=floor(lead.x,lead.y);
  if (!(Number.isFinite(start) && Number.isFinite(finish) &&
      Math.abs(start-pose.z)<=1 && Math.abs(finish-lead.targetZ)<=3)) return;
  const difference=Math.abs(finish-start), range=Math.hypot(before,difference);
  return (u,v,gain)=>{
    const step=Math.hypot(x-u,y-v);
    if (!(step>0 && step<=54.01 && gain>=0)) return 0;
    const z=floor(u,v);
    if (!(Number.isFinite(z) && Math.abs(z-start)<=step && Math.abs(finish-z)<difference)) return 0;
    const spatial=range-Math.hypot(before-gain,finish-z);
    return Math.max(0,spatial-gain);
  };
}

// An actual step into unknown ground outranks another circuit of the
// same area. Between crossings choose progress, including lateral moves
// round obstacles. A remembered portal can supply a separate bearing.
export function frontierChoice(first,options,m,pose,now,clear,lead,siteLevel,threats=[],context={}) {
  const {session,track,intent}=context;
  const map=m.discovery?.blocks;
  if (!first || !map?.words || !lead?.supplier && !lead?.fieldReturn && !(map.count>=8 && map.count<side*side) ||
      !pose?.objCellId || isEnvCellId(pose.objCellId) || m.danger[tileOf(pose)]>now ||
      first.guid || first.refuge || first.contact || first.returnPortal || first.interaction ||
      first.objective || first.plan || first.lookForPortal || first.emptySearch?.toward ||
      !["scout","revisit"].includes(first.kind)) return first;
  const [x,y]=position(pose);
  if (!(x>=0 && x<outdoorSpan && y>=0 && y<outdoorSpan)) return first;
  // A remembered entrance supplies a bearing only. It cannot promote
  // a narrow leg through the margin around a live threat or recent loss.
  const avoid=outdoorWarnings(m,now);
  for (const p of threats) if (!isEnvCellId(p.objCellId)) avoid.push(position(p));
  const bend=dryBend(m,x,y,now,session,lead,avoid,track);
  const line=!bend && sightLine(m,x,y,now,lead,avoid,session,track);
  const quiet=pose.cellResolved===true && !threats.length && first.kind==="scout" &&
    !first.relief && !first.streetStep && !first.departure && !first.emptySearch && !context.glance &&
    !context.course && !m.discovery.outing ? context.quietSince : undefined;
  const goal=bend || lead || frontierPoint(m,x,y,now,siteLevel,avoid,session,intent,context.pocket,track,quiet);
  if (!goal) return first;
  const approachTurn=lead?.key && !bend && !line && !lead.repeat && !lead.continuing &&
    !lead.supplier && !lead.fieldReturn && !lead.allowance && lead.d>144 &&
    lead.retraceSince>=0 && now-lead.retraceSince>=12000 && now-lead.retraceSince<=70000;
  const gap=(u,v)=>Math.hypot(goal.x-u,goal.y-v);
  const before=gap(x,y);
  const elevation=!bend && !line && approachHeight(session,pose,x,y,lead,before);
  const bypass=!bend && !line && before>144 && pastStop(lead,x,y);
  const twice=lead?.repeat && lead.loopStart>=0;
  const since=twice ? lead.loopStart : lead?.circuitSince;
  const circuit=lead?.key && !bend && !line && !lead.transfer && !lead.continuing &&
    !lead.supplier && !lead.fieldReturn && !lead.allowance && lead.d>144 &&
    lead.bestGap>144 && lead.bestGap<=before+18 && before<=lead.bestGap+72 &&
    since>=0 && now-since<=70000 &&
    walkedCircuit(track,now,Math.max(since,m.metrics?.lastXpMs || 0),x,y,twice?2:1);
  // A quiet survey can mark every ordinary heading after finding no
  // further activity. A cleared patch with no declined return carries
  // no destination of its own. Keep the original one-turn limit.
  const dryTurn=circuit && approachTurn && !lead.inspect && !m.vitae && !threats.length &&
    first.kind==="scout" && first.freshHeading===true && !first.relief &&
    !first.streetStep && !first.departure && first.emptySearch?.cleared===true &&
    first.emptySearch.passed===0 && !first.emptySearch.rechecked;
  const available=g=>!g.emptySearch || dryTurn && g.freshHeading===true &&
    g.emptySearch.cleared===true && g.emptySearch.passed===0 &&
    !g.emptySearch.rechecked && !g.emptySearch.toward;
  const glance=!lead && context.glance?.at===now && !threats.length && context.glance;
  const retry=!lead && !glance && intent?.mode==="explore" && !intent.returning && context.retry;
  let ordinary, top=-Infinity, price;
  let best=-Infinity,choice,detail,avoided=0;
  let alternate,sideScore=-Infinity;
  function permitted(g) {
    if (g.kind!=="scout" || g.guid || g.refuge || g.contact || g.objective || g.interaction ||
        g.returnPortal || g.crowded || g.closeGroup || g.hazard || g.avoid || g.plan || g.narrow ||
        !g.objCellId || isEnvCellId(g.objCellId) || m.danger[tileOf(g)]>now || !clear(g)) return;
    const point=position(g), [u,v]=point;
    if (!validBlock(landblockOf(g.objCellId)) || !(Math.hypot(x-u,y-v)>0) || crossesSea(session,x,y,u,v)) return;
    // Novelty cannot override an approach to a live threat or a place
    // we just fled. Keep the original choice if no suitable step remains.
    if (avoid.length && avoid.some(([a,b])=>closesOn(u-x,v-y,a-x,b-y,48))) {
      avoided++;
      return;
    }
    return point;
  }
  const onTrail=(u,v)=>track?.some(p=>p.at<=now && now-p.at<90000 && Math.hypot(u-p.xy[0],v-p.xy[1])<20);
  const course=!lead && !glance && !retry && passingReturn(m,x,y,context);
  let forward,advance=0;
  for (const g of options) {
    const point=permitted(g);
    if (!point) continue;
    const [u,v]=point, block=landblockOf(g.objCellId);
    const crossing=!knownBlock(map,block);
    const gain=before-gap(u,v);
    const fresh=crossing && !lead && !goal.misses.some(r=>r.block===block);
    const recent=m.visits[tileOf(g)]>now-90000;
    const harvest=!lead && intent?.mode==="hunt";
    if (course && !recent && !g.emptySearch && !g.relief && !g.streetStep && !g.departure &&
        !g.outing && !g.frontier && Math.hypot(u-x,v-y)<=54.01 && !onTrail(u,v)) {
      const delta=course.gain(u,v);
      if (delta>=12 && delta>advance && course.clear(u,v)) {forward=g;advance=delta;}
    }
    const newGround=harvest ? (!recent && block===intent.block ? 54 : 0) :
      fresh ? 180+36*(intent?.expansion || 0) : 0;
    // A useful turn must still fit an ordinary clear step, pass the
    // original progress test and bring us close to the observed trail.
    const gapToLine=line && Math.hypot(u-line.x,v-line.y);
    const along=line && gapToLine<24 && Math.hypot(u-x,v-y)<=54.01 ?
      Math.min(42,Math.max(0,line.d-gapToLine)) : 0;
    const detour=bypass && gain>0 && !recent && !g.relief && !g.emptySearch &&
      Math.hypot(u-x,v-y)<=54.01 ? bypass(u,v) : 0;
    const heightGain=elevation && !recent && !g.streetStep && !g.departure && !g.relief &&
      !g.emptySearch ? elevation(u,v,gain) : 0;
    const score=newGround+gain+heightGain+along+detour-(recent?28:0)+Math.max(-10,Math.min(10,(g.score || 0)*.3));
    // The usual ten-metre progress allowance can leave the only
    // acceptable step pointing back at the same patch. Keep a clear
    // side step for that case, even if it briefly gives up progress.
    if ((!lead || (approachTurn || circuit) && gain>=-36 && !g.relief && available(g)) &&
        !crossing && track?.length>=5 && !recent && !g.narrow && !g.streetStep && !g.departure &&
        score>sideScore && Math.hypot(x-u,y-v)<=54.01 && !onTrail(u,v)) {
      alternate=g; sideScore=score;
    }
    if (!fresh && gain< -10) continue;
    const sight=glance && !recent && !g.emptySearch && !g.relief && !g.streetStep && !g.departure &&
      Math.hypot(u-x,v-y)<=54.01 && distance(g,glance);
    const closer=sight>=36 && sight<=55 && glance.distance-sight>=10 ?
      Math.min(24,glance.distance-sight) : 0;
    const cost=retry && !crossing && !g.emptySearch && !g.relief ? retry(u,v) : 0;
    if (retry && score+closer>top) {top=score+closer;ordinary=g;price=cost;}
    if (score+closer-cost<=best) continue;
    choice=g;
    detail={...(lead?.supplier?{supplier:true,...(lead.materials && {materials:true})}:lead?.fieldReturn?{fieldReturn:true}:
      lead?{entrance:lead.key}:{block:goal.block}),gain:Math.round(gain),
      ...(goal.margin && {margin:goal.margin}),
      ...(closer && {glance:Math.round(sight)}),
      ...(goal.yieldShift && {yieldShift:goal.yieldShift}),
      ...(goal.pressureShift!=null && {pressureShift:goal.pressureShift}),
      ...(goal.rateBlocks && {rateBlocks:goal.rateBlocks}),
      ...(goal.earlyBlocks && {earlyBlocks:goal.earlyBlocks}),
      ...(goal.earlierBlocks && {earlierBlocks:goal.earlierBlocks}),
      ...(goal.earningShift!=null && {earningShift:goal.earningShift,earningBlocks:goal.earningBlocks}),
      ...(goal.outward!=null && {outward:goal.outward}),
      ...(goal.turnCost && {turnCost:goal.turnCost}),
      ...(harvest && {harvest:true}),
      ...(lead?.continuing && {continuing:true}),
      ...(lead?.inspect && {reinspect:true}),
      ...(bend && {shore:bend.metres}),
      ...(along>0 && {trailMetres:line.metres}),
      ...(heightGain>=.5 && {heightGain:Math.round(heightGain)}),
      ...(detour>=.5 && {pastStop:Math.round(detour)}),
      ...(crossing && {crossing:true}),changed:g!==first};
    best=score+closer-cost;
  }
  // Crossing a block boundary can still be part of a loop. Reaching
  // the observation band or breaking new ground toward the entrance
  // beats a detour, even halfway through a planned series of turns.
  if (context.skirt && !bend && !line && lead?.skirtSince>=0 &&
      first.kind==="scout" && !first.relief && !first.emptySearch?.toward && !first.departure &&
      !first.streetStep && pose.cellResolved===true) {
    const after=choice ? gap(...position(choice)) : Infinity;
    // When every ordinary step failed the terrain screen, its apparent
    // gain cannot veto a path on a measured floor.
    const stalled=context.terrainFallback || !choice || detail.gain<12 ||
      after>=lead.closest-12 && onTrail(...position(choice));
    const advance=!context.terrainFallback && (after<=48 || after<=lead.closest-18);
    const route=!advance && context.skirt(avoid,stalled || lead.sinceAdvance>=24000);
    const step=route?.step;
    const point=step && !step.relief && !step.emptySearch &&
      !step.departure && !step.streetStep && !step.frontier && permitted(step);
    if (point && Math.hypot(point[0]-x,point[1]-y)<=48.01) {
      step.frontier={entrance:lead.key,skirtLeft:route.left,changed:true,
        gain:Math.round(before-gap(...point))};
      return step;
    }
  }

  // A string of missed bearings may reflect one long ridge. Before
  // another ordinary walk, check for a way to a nearby unvisited block
  // on the visible floor. Keep crossings and directed searches first.
  const surveySince=context.quietSince ?? context.recoverySurvey;
  if (context.survey && !lead && !detail?.crossing && !glance && !context.course && !context.pocket &&
      (intent?.mode==="explore" || intent?.mode==="free" && context.recoverySurvey!=null) &&
      !intent.returning && !threats.length && !m.discovery.outing &&
      pose.cellResolved===true && first.kind==="scout" && !first.relief && !first.streetStep &&
      !first.departure && (!first.emptySearch || first.emptySearch.cleared && !first.emptySearch.rechecked) &&
      goal.pressureShift==null && goal.earningShift==null && Number.isFinite(surveySince) &&
      surveySince>=0 && map.last>=0 && now-map.last>=150000) {
    const reset=Math.max(map.last,m.sanctuary?.at ?? 0,m.recentDeaths?.at(-1) ?? 0);
    const since=Math.max(surveySince,reset,m.metrics?.lastXpMs ?? 0,m.economy?.productive ?? 0);
    const missed=goal.misses.filter(r=>r.at>=reset && !r.blocked && validBlock(r.block) &&
      Math.hypot((r.block>>>8)*192+96-x,(r.block&255)*192+96-y)<=4*192);
    if (now-since>=45000 && new Set(missed.map(r=>r.block)).size>=2) {
      const unseen=block=>validBlock(block) && !knownBlock(map,block);
      const route=context.survey(since,unseen,avoid,now-goal.at>=20000);
      const step=route?.step;
      const point=step && unseen(route.block) && !step.relief && !step.streetStep &&
        !step.departure && !step.emptySearch && !step.frontier && permitted(step);
      if (point && Math.hypot(point[0]-x,point[1]-y)<=48.01) {
        step.frontier={block:route.block,ridgeSearch:route.left,changed:true,
          ...(unseen(landblockOf(step.objCellId)) && {crossing:true})};
        return step;
      }
    }
  }
  // Share the existing limit on extra headings and all ordinary safety
  // checks. Far from an entrance, sidestep only on familiar ground.
  // Close to it, a shorter leg must end in the observation band.
  function offsetStep(from,near) {
    const turns=context.offsetSteps?.(from);
    if (!turns) return;
    let selected,value=-Infinity;
    for (const g of turns) {
      if (g.relief || g.emptySearch || g.streetStep || g.departure || g.frontier ||
          !near && !knownBlock(map,landblockOf(g.objCellId)) || m.visits[tileOf(g)]>now-90000) continue;
      const point=permitted(g);
      if (!point) continue;
      const [a,b]=point, d=gap(a,b), gain=before-d;
      if (!(Math.hypot(x-a,y-b)<=36.01) || onTrail(a,b)) continue;
      if (near ? !(d>=24 && d<=48 && gain>=8) : gain< -36) continue;
      const score=near ? gain : gain+Math.max(-10,Math.min(10,(g.score || 0)*.3));
      if (score>value) {selected=g;value=score;}
    }
    return selected;
  }
  // With no forward step, the fallback may walk back into the same
  // obstruction. Also consider a lateral step if even the best direction
  // ends on the recent path without a real advance. Never renew the clock.
  const contour=circuit && !lead.inspect && !twice && first.kind==="scout" && !first.relief &&
    available(first) && !first.departure && !first.streetStep && context.contour;
  if (circuit && (alternate!==choice || !choice && (lead.advanceTurn || twice || contour || dryTurn)) &&
      !detail?.crossing) {
    const [u,v]=choice ? position(choice) : [x,y];
    if (!choice || gap(u,v)>=lead.bestGap-18 &&
        track.some(p=>p.at>=since && p.at<=now && Math.hypot(u-p.xy[0],v-p.xy[1])<20)) {
      // Two ordinary headings can point straight along the old path.
      // Check between them only if the ordinary side steps all failed.
      const from=choice || first;
      // Returning 50 metres along the same track can score as a large
      // gain even though the feet never passed the previous closest point.
      // A clear side step can lead straight back to the same ridge.
      // Prefer a screened first turn with a measured way past it.
      let ridge;
      if (contour) {
        const q=contour(), point=q && !q.relief && !q.emptySearch && !q.departure &&
          !q.streetStep && !q.frontier && permitted(q);
        if (point && Math.hypot(point[0]-x,point[1]-y)<=40.01 && before-gap(...point)>=-36 &&
            !(m.visits[tileOf(q)]>now-90000) && !onTrail(...point)) {
          alternate=q;
          ridge=true;
        }
      }
      const refine=!alternate && !lead.inspect && (approachTurn && detail?.gain<=12 || lead.advanceTurn || twice || dryTurn) &&
        from.kind==="scout" && !from.relief && available(from) && !from.departure && !from.streetStep &&
        offsetStep(from,false);
      if (refine) alternate=refine;
      if (alternate) {
        choice=alternate;
        detail={entrance:lead.key,gain:Math.round(before-gap(...position(choice))),
          changed:choice!==first,retrace:true,circuit:true,...(lead.resumed && {resumed:true}),
          ...(twice && {loopStart:true}),
          ...(dryTurn && {dryTurn:true}),
          ...(ridge && {ridge:true}),
          ...(refine && {offset:true})};
      }
    }
  }
  // A full step can take the walker back out of sight. Check the same
  // shorter headings after a recent long advance or a measured loop.
  const advanceView=lead?.freshAdvance && before<=84 && track?.length>0;
  if ((advanceView || lead?.viewSince>=0 && before<=72) &&
      lead.key && !lead.repeat && !lead.continuing && !lead.transfer &&
      !lead.inspect && !lead.supplier && !lead.fieldReturn && !lead.allowance && !bend && !line &&
      before>48 && !detail?.crossing &&
      (!choice || detail.gain<8 && gap(...position(choice))>48) &&
      first.kind==="scout" && !first.relief && !first.emptySearch && !first.streetStep && !first.departure &&
      context.offsetSteps && (advanceView || walkedCircuit(track,now,Math.max(lead.viewSince,m.metrics?.lastXpMs || 0),x,y))) {
    const closer=offsetStep(first,true);
    if (closer) {
      const d=gap(...position(closer));
      choice=closer;
      detail={entrance:lead.key,gain:Math.round(before-d),changed:true,
        ...(advanceView ? {freshAdvance:true} : {retrace:true,circuit:true}),
        offset:true,viewStep:Math.round(d)};
    }
  }
  if (!choice) return first;
  if (!lead && goal.sea) detail.sea=goal.sea;
  if (!lead && goal.skirtSea) detail.skirtSea=true;
  if (!lead && goal.backCost!=null) detail.backCost=goal.backCost;
  if (!lead && goal.wet) detail.beyondSea=true;
  const start=approachTurn ? lead.retraceSince : goal.start;
  if (alternate && alternate!==choice && !detail.crossing && detail.gain<=12 &&
      retraced(track,now,Math.max(start,m.metrics?.lastXpMs || 0),x,y,...position(choice))) {
    choice=alternate;
    delete detail.glance;
    delete detail.pastStop;
    detail.gain=Math.round(before-gap(...position(alternate)));
    detail.changed=choice!==first;
    detail.retrace=true;
  }
  if (forward && !detail.crossing && !detail.harvest && !detail.retrace &&
      !choice.relief && !choice.emptySearch && course.gain(...position(choice))<=-12) {
    choice=forward;
    detail={fieldReturn:true,passing:course.count,gain:Math.round(advance),changed:choice!==first};
  }
  if (price && ordinary!==choice && !detail.retrace) detail.retryCost=Math.ceil(price);
  if (avoided) detail.avoided=avoided;
  choice.frontier=detail;
  return choice;
}

// Estimate coverage over a neighbourhood rather than the exact cell of a
// proposed endpoint. Standing still refreshes just one timestamp.
function coverage(visits,now,x,y) {
  let sum=0;
  for (let i=-2;i<=2;i++) for (let j=-2;j<=2;j++) {
    if (i*i+j*j>5) continue;
    const at=visits[outdoorTile(x+i*24,y+j*24)];
    if (at && at<=now+1) sum+=unit((at+1800000-now)/1200000);
  }
  return unit(sum/16);
}

// Look farther than a single step when cheap wins keep leading back
// into the same field. Each paid tile contributes at most one vote.
// A more lucrative or uncertain part of the field stays open.
function weakRegion(m,pose,now,siteLevel) {
  const {smaller:run,outing:trip}=m.discovery;
  if (trip && (!trip.lowCost || trip.peer || trip.toward || trip.back || trip.dry || trip.unsafe)) return;
  const mean=trip?.mean ?? (run?.total/run?.kills);
  if (!(mean>0)) return;
  const [x,y]=position(pose);
  let seen=0, weak=0, sx=0, sy=0, weight=0;
  for (const row of Object.values(m.sites)) {
    const age=now-row.at;
    if (!(row.xp>0 && row.kills>0 && age>=0 && age<1800000) || isEnvCellId(row.objCellId)) continue;
    const [u,v]=position(row), dx=x-u, dy=y-v, d=Math.hypot(dx,dy);
    if (d>=960) continue;
    // A nearby, repeatedly more valuable spot warrants following the
    // ordinary local choices, even if it was surrounded by cheap wins.
    const valuable=row.xp/row.kills>=1.2*mean;
    if (valuable && row.kills>=3 && d<=360 && age<600000) return;
    if (d<144) continue;
    seen++;
    const level=siteLevel(row);
    if (!(level>0 && level<.7*m.level)) continue;
    weak++;
    if (valuable) continue;
    const w=(1-age/1800000)*unit((960-d)/360);
    sx+=w*dx/d;
    sy+=w*dy/d;
    weight+=w;
  }
  if (seen<12 || weak<.85*seen || weight<6) return;
  const length=Math.hypot(sx,sy);
  if (length<.3*weight) return {};
  const strength=unit(weight/18)*unit((length/weight-.3)/.5);
  return {away:[strength*sx/length,strength*sy/length]};
}

export function smallerGround(m,pose,now,siteLevel) {
  return weakRegion(m,pose,now,siteLevel)?.away;
}

// Summarise the existing, capped trail once a minute per player. Five
// distinct 24 m tiles fill a block. Standing still or fighting at one
// spot cannot fill it. Forget old tracks gradually between two and six
// played hours. There is no new persistent map or cross-player history.
const histories=new WeakMap();
function visitedBlocks(visits,now) {
  const old=histories.get(visits);
  if (old && now>=old.at && now-old.at<60000) return old.rows;
  const rows=new Map();
  for (const key in visits) {
    const i=key.indexOf(","),age=now-visits[key];
    if (i<=0 || !(visits[key]>0 && age>=-1 && age<21600000)) continue;
    const u=Math.floor(Number(key.slice(0,i))/8),v=Math.floor(Number(key.slice(i+1))/8);
    if (!(u>=0 && u<side && v>=0 && v<side)) continue;
    const block=u*256+v, w=.2*unit((21600000-age)/14400000);
    rows.set(block,unit((rows.get(block) || 0)+w));
  }
  histories.set(visits,{rows,at:now});
  return rows;
}

const directions=Array.from({length:12},(_,i)=>[Math.cos(i*Math.PI/6),Math.sin(i*Math.PI/6)]);
// Only nominate a direction when several adjacent headings have more
// unseen ground. All movement still uses the current local candidates.
export function openHeading(map,pose,bearing,session,m) {
  if (!(map?.count>=8) || isEnvCellId(pose?.objCellId)) return;
  const [x,y]=position(pose);
  const clear=directions.map(([dx,dy])=>{
    let sum=0;
    for (let k=1;k<=8;k++) {
      const a=Math.floor(x/192+k*dx),b=Math.floor(y/192+k*dy);
      if (a<0 || b<0 || a>=side || b>=side ||
          session && crossesSea(session,x,y,x+k*192*dx,y+k*192*dy)) break;
      const block=a*256+b;
      if (!(map.words[block>>>5]&(1<<(block&31)))) sum+=9-k;
    }
    return sum;
  });
  const scores=clear.map((v,i)=>(v*2+clear[(i+1)%12]+clear[(i+11)%12])/4);
  const high=Math.max(...scores);
  const away=m && high>=6 && awayFromHome(m,x,y);
  if (!away && high-Math.min(...scores)<6) return;
  let heading,best=-Infinity;
  for (let i=0;i<scores.length;i++) {
    const [dx,dy]=directions[i], a=i*Math.PI/6;
    // Prefer leaving a previous home when several open bearings agree.
    // A heavily explored direction cannot win on this preference alone.
    const score=scores[i]+(away ? 5*(dx*away.x+dy*away.y) :
      Number.isFinite(bearing)?2*Math.cos(a-bearing):0);
    if (score>best) {best=score;heading=a;}
  }
  return heading;
}

export { smallShare };

// A live opportunity can still qualify on time even below this reference.
export function weakReward(m,now,level,reward) {
  return !(m.vitae>=20) && level>0 && level<.7*m.level && modestPayment(m,now,reward);
}

// A well-paid route is worth returning to. When a routine old site
// wins the short-term ranking, compare it with already eligible steps
// that also make progress. Never create an action or cross a task.
export function onwardChoice(choices,m,pose,now,siteLevel,session) {
  const first=choices[0], {blocks,smaller:run,outing:t}=m.discovery;
  const ordinary=g=>g.objCellId && !isEnvCellId(g.objCellId) && !g.interaction && !g.contact &&
    !g.refuge && !g.returnPortal && !g.objective && !g.plan && !g.challenge && !g.enter &&
    !g.crowded && !g.closeGroup && !g.hazard && !g.avoid && !g.recheck && !g.accessLead;
  if (first?.kind!=="revisit" || first.at==null || !ordinary(first) || first.guid ||
      !pose?.objCellId || isEnvCellId(pose.objCellId) || !(blocks?.count>=8) || m.lossAt!=null ||
      m.recentDeaths?.some(at=>now-at<600000) || m.danger[tileOf(pose)]>now ||
      !(m.metrics.lastXpMs<=now && now-m.metrics.lastXpMs<45000)) return first;
  const site=m.sites[tileOf(first)];
  if (!site || site.at!==first.at || !(site.kills>0 && site.xp>0)) return first;
  const level=siteLevel(site), mean=t?t.mean:run?.total/run?.kills;
  if (!(level>0 && level<.7*m.level && mean>0 && site.xp/site.kills<=1.1*mean)) return first;
  const cheap=!t && smallShare(m.encounters,m.level,now,mean);
  if (t ? !t.lowCost || t.back || t.unsafe || t.dry || t.peer || t.sought ||
      !(now>=t.start && now-t.start<t.outbound) :
      !(run?.lower>=10 && run.lower>=.85*run.kills && run.high<.8*m.level &&
        run.at<=now && now-run.at<45000 && (cheap || now-blocks.last>300000))) return first;
  if (!roomToExplore(m.encounters,now,m.level)) return first;
  const dest=t?.toward, heading=t?.heading ?? (!dest ? openHeading(blocks,pose,m.bearing,session,m) : undefined);
  if (dest ? !(distance(pose,dest)>100) || m.danger[tileOf(dest)]>now : !Number.isFinite(heading)) return first;
  const [x,y]=position(pose);
  function along(g) {
    const [u,v]=position(g), d=Math.hypot(u-x,v-y);
    if (!(d>0)) return 0;
    return dest ? (distance(pose,dest)-distance(g,dest))/d :
      ((u-x)*Math.cos(heading)+(v-y)*Math.sin(heading))/d;
  }
  const prior=along(first);
  if (prior>=.5) return first;
  const budget=t?28:cheap?24:24*unit((now-blocks.last-300000)/600000);
  let best=first, score=first.score, compared=0, bonus=0;
  for (let i=1;i<choices.length;i++) {
    const g=choices[i];
    if (!["hunt","revisit","scout"].includes(g.kind) || !ordinary(g)) break;
    if (m.danger[tileOf(g)]>now || g.kind==="hunt" && (!g.guid || !(g.level>0) || g.level>1.2*m.level)) continue;
    const forward=along(g);
    if (!(forward>=.35 && forward-prior>=.5)) continue;
    compared++;
    const gain=Math.round(budget*unit((forward-prior)/1.5));
    if (g.score+gain>score) {score=g.score+gain;best=g;bonus=gain;}
  }
  if (compared) best.course={compared,bonus,changed:best!==first};
  return best;
}
function tileOf(p) {return outdoorTile(...position(p));}

// Compare directions, never destinations. Average neighbouring headings
// so grazing a grid line cannot make an otherwise familiar path look new.
export function longerTrail(visits,now,x,y,drive) {
  const rows=visitedBlocks(visits,now);
  if (rows.size<6) return;
  const seen=new Set();
  const costs=directions.map(([a,b])=>{
    let total=0;
    for (let d=192;d<=768;d+=96) {
      const u=Math.floor((x+d*a)/192),v=Math.floor((y+d*b)/192);
      if (u<0 || v<0 || u>=side || v>=side) {total++;continue;}
      const block=u*256+v, weight=rows.get(block) || 0;
      if (weight>=.4) seen.add(block);
      total+=weight;
    }
    return total/7;
  });
  if (seen.size<6) return;
  const mean=costs.reduce((a,b)=>a+b)/12;
  const values=costs.map((v,i)=>mean-(2*v+costs[(i+1)%12]+costs[(i+11)%12])/4);
  if (Math.max(...values)-Math.min(...values)<.2) return;
  return g=>{
    const [u,v]=position(g);
    if (u===x && v===y) return 0;
    const angle=(Math.atan2(v-y,u-x)*6/Math.PI+12)%12,i=Math.floor(angle);
    const delta=values[i]+(values[(i+1)%12]-values[i])*(angle-i);
    return Math.round(drive*Math.max(-20,Math.min(20,36*delta)));
  };
}

// Only for free local walks. Both sides can discourage a heading, so a
// clear lateral step can beat a reversal. There is no assumed direction,
// world layout, preferred opponent or requirement to find a harder fight.
export function fieldPressure(m,pose,now,threats,ready,siteLevel,limited=false) {
  if (isEnvCellId(pose.objCellId)) return;
  const [x,y]=position(pose);
  const hard=[],soft=[];
  function avoid([u,v],weight=1) {
    const dx=u-x,dy=v-y,d=Math.hypot(dx,dy);
    if (d>0 && d<144) hard.push([dx/d,dy/d,weight*unit((144-d)/72),unit((64-d)/36)]);
  }
  for (const p of threats) if (!isEnvCellId(p.objCellId) &&
      (p.level ?? p.estimate)>1.2*m.level) avoid(position(p));
  // The existing short-lived warnings also include costly fights with
  // nominally small opponents. Indoor warnings use a different key.
  for (const point of outdoorWarnings(m,now)) avoid(point,point[2]);

  let drive=0,weak=0;
  const gap=now-m.metrics.lastXpMs;
  if (ready && gap>=0 && gap<60000 && m.lossAt==null &&
      !m.recentDeaths?.some(t=>now-t<600000) && roomToExplore(m.encounters,now,m.level)) {
    let nearby=0,small=0;
    for (const p of Object.values(m.sites)) {
      const age=now-p.at;
      if (!(p.xp>0 && p.kills>0 && age>=0 && age<600000) || isEnvCellId(p.objCellId)) continue;
      const [u,v]=position(p),d=Math.hypot(u-x,v-y);
      if (d>=144) continue;
      // One vote per paid tile. Its lifetime kills may belong to other
      // opponents, earlier levels, or a different visit altogether.
      const weight=unit((144-d)/72)*(1-age/600000);
      nearby+=weight;
      const level=siteLevel(p);
      if (!(level>0 && level<.7*m.level)) continue;
      small+=weight;
      soft.push([(u-x)/Math.max(d,18),(v-y)/Math.max(d,18),weight]);
    }
    const run=m.discovery.smaller, trip=m.discovery.outing;
    const repeated=unit(nearby/6)*coverage(m.visits,now,x,y);
    const lower=trip?.lowCost && !trip.peer ? 1 :
      run && run.at<=now && now-run.at<60000 ? unit(((run.lower || 0)-3)/7) : 0;
    weak=lower*unit(small/Math.max(1,nearby*.8));
    drive=unit((60000-gap)/30000)*Math.max(.55*repeated,weak);
  }
  // A depleted traveller can still prefer a less familiar short walk.
  // Keep every safety penalty and stay below the regional search gate.
  if (limited) drive=hard.length ? 0 : drive*.45;
  if (!drive && !hard.length) return;
  const region=drive>=.6 && weak>=.75 && !hard.length && weakRegion(m,pose,now,siteLevel);
  const away=drive>=.75 && region?.away;
  const trail=region ? longerTrail(m.visits,now,x,y,drive) : undefined;
  const area=away && (g=>{
    const [u,v]=position(g), d=Math.hypot(u-x,v-y);
    return d ? Math.round(12*drive*((u-x)*away[0]+(v-y)*away[1])/d) : 0;
  });

  function shift(g) {
    const [u,v]=position(g),d=Math.hypot(u-x,v-y);
    if (!d) return 0;
    const a=(u-x)/d,b=(v-y)/d;
    // Use the strongest warning, not the number of visible copies.
    let closing=0,opening=0;
    for (const [i,j,w,close] of hard) {
      const dot=(a*i+b*j)*w;
      closing=Math.max(closing,dot);
      opening=Math.max(opening,-dot*close);
    }
    let adjustment=8*opening-56*closing;
    if (drive) {
      const familiar=coverage(m.visits,now,u,v);
      // A long trail of wins behind us must not hide a weak patch
      // directly beside us. Keep the strongest approach on this side too.
      let ahead=0;
      for (const [i,j,w] of soft) ahead=Math.max(ahead,(a*i+b*j)*w);
      adjustment+=drive*((g.kind==="scout"?20:-22)-22*familiar-32*weak*ahead);
    }
    return Math.round(adjustment);
  }
  return {drive,shift,area:area || undefined,trail};
}
