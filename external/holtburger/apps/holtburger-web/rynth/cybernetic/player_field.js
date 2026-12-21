import { isEnvCellId, worldXY } from "../nav_frame.js";
import { outdoorTile } from "./trail.js";
import { roomToExplore } from "./player_encounters.js";

const unit=x=>Math.max(0,Math.min(1,x));
const position=p=>worldXY(p.objCellId,p.x,p.y);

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
export function smallerGround(m,pose,now,siteLevel) {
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
  if (length<.3*weight) return;
  const strength=unit(weight/18)*unit((length/weight-.3)/.5);
  return [strength*sx/length,strength*sy/length];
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
  const away=drive>=.75 && weak>=.75 && !hard.length && smallerGround(m,pose,now,siteLevel);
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
  return {drive,shift,area:area || undefined};
}
