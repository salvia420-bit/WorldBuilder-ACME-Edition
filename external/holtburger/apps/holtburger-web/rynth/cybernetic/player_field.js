import { isEnvCellId, landblockOf, worldXY } from "../nav_frame.js";
import { distance, outdoorTile } from "./trail.js";
import { roomToExplore } from "./player_encounters.js";

const unit=x=>Math.max(0,Math.min(1,x));
const position=p=>worldXY(p.objCellId,p.x,p.y);
// Each axis uses an address byte. As in the client's terrain reader,
// the last byte value has no outdoor terrain.
const side=255;
export const outdoorSpan=side*192;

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
export function openHeading(map,pose,bearing) {
  if (!(map?.count>=8) || isEnvCellId(pose?.objCellId)) return;
  const [x,y]=position(pose);
  const clear=directions.map(([dx,dy])=>{
    let sum=0;
    for (let k=1;k<=8;k++) {
      const a=Math.floor(x/192+k*dx),b=Math.floor(y/192+k*dy);
      if (a<0 || b<0 || a>=side || b>=side) break;
      const block=a*256+b;
      if (!(map.words[block>>>5]&(1<<(block&31)))) sum+=9-k;
    }
    return sum;
  });
  const scores=clear.map((v,i)=>(v*2+clear[(i+1)%12]+clear[(i+11)%12])/4);
  if (Math.max(...scores)-Math.min(...scores)<6) return;
  let heading,best=-Infinity;
  for (let i=0;i<scores.length;i++) {
    const a=i*Math.PI/6,score=scores[i]+(Number.isFinite(bearing)?2*Math.cos(a-bearing):0);
    if (score>best) {best=score;heading=a;}
  }
  return heading;
}

// A well-paid route is worth returning to. When a routine old site
// wins the short-term ranking, compare it with already eligible steps
// that also make progress. Never create an action or cross a task.
export function onwardChoice(choices,m,pose,now,siteLevel) {
  const first=choices[0], {blocks,smaller:run,outing:t}=m.discovery;
  const ordinary=g=>g.objCellId && !isEnvCellId(g.objCellId) && !g.interaction && !g.contact &&
    !g.refuge && !g.returnPortal && !g.objective && !g.plan && !g.challenge && !g.enter &&
    !g.crowded && !g.hazard && !g.avoid && !g.recheck && !g.accessLead;
  if (first?.kind!=="revisit" || first.at==null || !ordinary(first) || first.guid ||
      !pose?.objCellId || isEnvCellId(pose.objCellId) || !(blocks?.count>=8) || m.lossAt!=null ||
      m.recentDeaths?.some(at=>now-at<600000) || m.danger[tileOf(pose)]>now ||
      !(m.metrics.lastXpMs<=now && now-m.metrics.lastXpMs<45000)) return first;
  const site=m.sites[tileOf(first)];
  if (!site || site.at!==first.at || !(site.kills>0 && site.xp>0)) return first;
  const level=siteLevel(site), mean=t?t.mean:run?.total/run?.kills;
  if (!(level>0 && level<.7*m.level && mean>0 && site.xp/site.kills<=1.1*mean)) return first;
  if (t ? !t.lowCost || t.back || t.unsafe || t.dry || t.peer || t.sought ||
      !(now>=t.start && now-t.start<t.outbound) :
      !(run?.lower>=10 && run.lower>=.85*run.kills && run.high<.8*m.level &&
        run.at<=now && now-run.at<45000 && now-blocks.last>300000)) return first;
  if (!roomToExplore(m.encounters,now,m.level)) return first;
  const dest=t?.toward, heading=t?.heading ?? (!dest ? openHeading(blocks,pose,m.bearing) : undefined);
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
  const rank=g=>g.score+(g.forecast?.adjustment || 0);
  const budget=t?28:24*unit((now-blocks.last-300000)/600000);
  let best=first, score=rank(first), compared=0, bonus=0;
  for (let i=1;i<choices.length;i++) {
    const g=choices[i];
    if (!["hunt","revisit","scout"].includes(g.kind) || !ordinary(g)) break;
    if (m.danger[tileOf(g)]>now || g.kind==="hunt" && (!g.guid || !(g.level>0) || g.level>1.2*m.level)) continue;
    const forward=along(g);
    if (!(forward>=.35 && forward-prior>=.5)) continue;
    compared++;
    const gain=Math.round(budget*unit((forward-prior)/1.5));
    if (rank(g)+gain>score) {score=rank(g)+gain;best=g;bonus=gain;}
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
export function fieldPressure(m,pose,now,threats,ready,siteLevel) {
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
  for (const key in m.danger) if (m.danger[key]>now && key.includes(",")) {
    const [i,j]=key.split(",").map(Number);
    avoid([24*i+12,24*j+12],unit((m.danger[key]-now)/300000));
  }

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
