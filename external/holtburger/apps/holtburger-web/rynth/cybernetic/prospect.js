// Personal evidence for journeys beyond the local planner's horizon.
// A square is a sample of returns, never a target for an interaction.
import { isEnvCellId, worldXY } from "../nav_frame.js";
import { distance, trailOverlap } from "./trail.js";
import { surveyReserve } from "./stamina.js";
import { staminaFraction } from "./provision.js";
import { poorAward } from "./yields.js";
import { contractQuarry, reportLocations } from "./contracts.js";
import { recordHunt } from "./recall_magic.js";
import { selectRoute } from "./route_policy.js";
import { fieldKey, nearLevel } from "./route_graph.js";
import { routeExposure } from "./landscape.js";
import { awareness, exposure, weakContacts } from "./awareness.js";

const xy = p => worldXY(p.objCellId, p.x, p.y);
const gap = (a,b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const outside = p => (p?.objCellId & 65535) >= 1 && (p.objCellId & 65535) <= 64 &&
  Number.isFinite(p.x) && Number.isFinite(p.y);
const windowMs = 720000;
const interruptedWait = 120000;
const retryWait = 300000;
const reviewApproach = 1800000;
const personalWindow = 21600000;
const emptySearchRadius = 100;

// A chase can end two squares away from the selected group. If an
// arrived hunt ends in a fatal retreat, keep the actual loss position
// out of destination selection for the remainder of that same wait.
function matchRetreat(row,losses) {
  if (row.withdrawalAt==null || row.until!==row.withdrawalAt+7200000) return;
  const loss=losses?.find(p=>p.at>=row.withdrawalAt && p.at-row.withdrawalAt<=60000 &&
    p.here && gap(p.here,row.center)<=360);
  if (loss) loss.until=Math.max(loss.until||0,row.until);
}
export const avoidLoss=(p,now)=>p.at<=now && (now-p.at<reviewApproach || p.until>now);

// One chasing creature can appear on many successive tiles. Retain a
// single first sighting for destination selection. Keep object IDs out
// of the journal. Position updates still inform live threat avoidance.
export function observeGrounds(c,live) {
  const rows=c.fieldSightings ??= new Map();
  for (const p of live) {
    if (p.kind!=="creature" || !p.guid || !p.wcid || !outside(p)) continue;
    const old=rows.get(p.guid);
    if (old?.wcid===p.wcid && c.now-old.at<=600000) continue;
    const fact=c.facts?.get(p.wcid);
    if (!(fact?.level>0 && fact.name===p.name && fact.kind==="creature")) continue;
    rows.delete(p.guid);
    rows.set(p.guid,{wcid:p.wcid,objCellId:p.objCellId,x:p.x,y:p.y,z:p.z,at:c.now});
    if (rows.size>1024) rows.delete(rows.keys().next().value);
  }
}

// A habitat can be known for hours without a creature being visible
// when a walk began. Keep one first observation per actor on this
// scout only. Never export actor IDs or count a contact as a win.
export function scoutContacts(c,pose,live) {
  const goal=c.goal;
  if (goal?.kind!=="scout" || !outside(pose)) return;
  const first=new Map();
  function scan(here,rows) {
    if (goal!==c.goal || !outside(here) || !(goal.start<=c.now)) return;
    for (const p of rows) {
      if (!p.guid || !p.wcid || p.kind!=="creature" || !outside(p) ||
          first.get(p.guid)?.wcid===p.wcid || first.size>=256) continue;
      const point=xy(p);
      first.set(p.guid,{wcid:p.wcid,at:c.now,metres:Math.round(gap(xy(here),point)),point,z:p.z});
    }
  }
  function lock(target,rows) {
    const seen=first.get(target.guid);
    if (goal!==c.goal || !seen || seen.wcid!==target.wcid || !outside(target) || !(seen.at<=c.now)) return;
    const nearby=new Set(), levels=c.research?.creatureLevels;
    let peers=0;
    for (const p of rows) {
      if (!p.guid || p.kind!=="creature" || !outside(p) || nearby.has(p.guid) ||
          !(Math.abs(p.z-target.z)<=4 && gap(xy(target),xy(p))<=26)) continue;
      nearby.add(p.guid);
      const level=levels?.[p.wcid];
      if (level>=.8*c.stats.level && level<=1.2*c.stats.level) peers++;
    }
    let atStart;
    if (seen.at===goal.start) {
      atStart=0;
      for (const p of first.values()) if (p.at===goal.start && Math.abs(p.z-seen.z)<=4 &&
          gap(p.point,seen.point)<=26) atStart++;
    }
    return {firstMs:seen.at-goal.start,noticeMs:c.now-seen.at,firstMetres:seen.metres,
      atStart,nearby:nearby.size,peers};
  }
  scan(pose,live);
  return {scan,lock};
}

// Reaching the two-minute XP boundary on the way to a real peer
// shouldn't cancel a walk after a single second. Keep the ordinary
// path, damage and stall checks. Never extend an old atlas sighting.
export function pursuingPeer(c,pose,live) {
  const g=c.goal,m=c.memory,stats=c.stats,hp=stats.vitals[1];
  if (!(g?.kind==="hunt" && g.guid && ordinary(g) && outside(pose) &&
      m.quests.earlyExit && !m.fatigue && !m.withdrawing && !m.pending && !m.assignment &&
      !(m.danger?.until>c.now) && hp?.current>=.75*hp?.max && staminaFraction(stats)>=.25 &&
      c.now>=g.start && c.now-g.start<35000 && g.distance<=88)) return false;
  const level=c.research?.creatureLevels?.[g.wcid];
  if (!(level>=.8*stats.level && level<=Math.min(1.2*stats.level,stats.level+2)) ||
      level>stats.level && !(c.pack()?.kitUses>=2)) return false;
  const p=live?.find(p=>p.guid===g.guid && p.kind==="creature" && p.wcid===g.wcid && outside(p));
  if (!p || c.bot.combat.locked && c.bot.combat.locked!==g.guid) return false;
  const range=gap(xy(p),xy(pose));
  return range<=12 || (range<=88 && g.distance-range>=3);
}

// A single low neighbour just inside the scan radius used to take
// ownership of a walk to a peer. Prefer the exact live subject only
// on a quiet first pull. Never mask a contact or an unmeasured threat.
export function preferredPeer(c,pose,live,perimeter) {
  const {goal:g,memory:m,bot,stats,research}=c;
  if (!(perimeter>2.5 && perimeter<=12 && g?.kind==="hunt" && g.name && g.level>0 &&
      g.level===research.creatureLevels[g.wcid] && !bot.combat.locked &&
      bot.combat.underAttack?.()===false && !m.dungeons?.open && !m.research?.pair &&
      !m.roaming?.departing && !c.health?.vitae && !(c.health?.pressure>.35) &&
      pursuingPeer(c,pose,live) && staminaFraction(stats)>=.4 && c.pack()?.kitUses>=3)) return;
  const here=xy(pose);
  let found=false,other=0;
  for (const p of live) {
    if (p.kind!=="creature") continue;
    const d=Math.hypot(gap(here,xy(p)),p.z-pose.z);
    if (d>perimeter) continue;
    if (!outside(p) || !(d>=0) || Math.abs(p.z-pose.z)>3) return;
    if (p.guid===g.guid) {
      found=p.name===g.name && p.wcid===g.wcid;
      continue;
    }
    const level=research.creatureLevels[p.wcid],fact=c.facts?.get(p.wcid);
    if (d<=2.5 || !(level>0 && level<.8*stats.level) || !p.name ||
        fact?.name!==p.name || fact.level!==level || ++other>2) return;
  }
  if (found && other) return g.guid;
}

// A fight can start between goals. The active combat lock gives
// evidence of contact independently of the planned hunt. Hold only
// the existing observation window, never credit the lock as a kill.
function siteFight(c,run,pose,live) {
  const {memory:m,stats,opponent:last}=c,hp=stats.vitals[1],combat=c.bot?.combat;
  // A brief loot tick between locks on the same attacker marked a
  // paying field empty. Recheck the controller's last live opponent
  // within its two-second lifetime. Never infer an award from a lock.
  const recent=!combat?.locked && last?.at<=c.now && c.now-last.at<=2000 &&
    combat?.underAttack?.()===true && last;
  const id=combat?.locked || recent?.guid;
  if (!id || !outside(pose) || !Array.isArray(live) || run.remaining>144 ||
      m.fatigue || m.withdrawing || m.pending || m.danger?.until>c.now ||
      !(hp?.current>=.75*hp.max && staminaFraction(stats)>=.25)) return;
  const p=live.find(q=>q.guid===id && q.kind==="creature" && outside(q));
  if (!p || recent && (p.wcid!==recent.wcid || p.name!==recent.name || !p.name) ||
      gap(xy(p),xy(pose))>12 || gap(xy(p),run.center)>144 ||
      Math.abs(p.z-pose.z)>3) return;
  const level=c.research.creatureLevels[p.wcid];
  if (level>=.8*stats.level && level<=Math.min(1.2*stats.level,stats.level+2) &&
      (level<=stats.level || c.pack()?.kitUses>=2)) return level;
}

// Completing a quota can interrupt the field trial on its very first
// peer award. This result alone never clears the cooldown.
function paidInterruption(e) {
  return e.reason==="interrupted" && e.challenge && e.matched>0 && e.near>0 &&
    e.remaining<=96 && e.fieldXp>0 && e.level>=10 && e.target>=.8*e.level && e.target<=1.2*e.level;
}

// An approach stopped 803 m before a group with six personal awards.
// Do not treat the failed walk as two hours of evidence against the
// destination. Only a substantial advance towards a proven group earns
// one retry, and later selection still screens health, losses and hazards.
function missedGroup(plan,level,remaining,duration) {
  const mix=plan?.outcomes;
  return !!(Number.isInteger(level) && level>=10 && plan?.challenge && !plan.short && !plan.trial && plan.level===level &&
    plan.target>=.8*level && plan.target<=level && plan.personal>=4 &&
    mix?.peers>=4 && mix.peers<=mix.total && mix.peers*3>=2*mix.total &&
    duration>=90000 && duration<600000 && remaining>240 && plan.metres-remaining>=240);
}

// Earlier journals stored only an expiry and a point. Correct a live
// cooldown only when the recorded result exactly identifies it. A
// client restart en route provided no observation of the proposed site.
export function reconsiderInterrupted(s,now,rows,level,journeys=[]) {
  const attempts=new Map();
  const plans=new Map(Array.from(journeys,row=>JSON.parse(row.data)).map(p=>[p.at,p]));
  for (const e of Array.from(rows,row=>JSON.parse(row.data)).sort((a,b)=>a.at-b.at)) {
    if (e.at<=now && now-e.at<900000) rememberPace(s,e);
    const paid=paidInterruption(e);
    if ((paid || e.reason==="withdrawal" && e.challenge && e.fieldXp!=null) && e.wait===7200000 &&
        e.at<=now && e.at+e.wait>now) {
      const row=s.cooldowns.find(p=>p.until===e.at+e.wait &&
        p.center.map(x=>Math.floor(x/144)).join(",")===e.key);
      if (row && paid) row.paidAt=e.at;
      else if (row) {
        row.withdrawalAt=e.at;
        matchRetreat(row,s.losses);
      }
    }
    const stalled=e.reason==="stalled" && e.challenge && e.remaining<=240 && e.remaining>72 &&
      e.target>=.8*level && e.target<=1.2*level;
    const plan=plans.get(e.at-e.duration);
    const missed=e.reason==="stalled" && e.challenge && plan?.key===e.key && e.level===level &&
      plan?.target===e.target && missedGroup(plan,level,e.remaining,e.duration);
    const tired=e.reason==="fatigue" && e.challenge && e.remaining>240 && e.travelMs>=90000 &&
      e.target>=.8*level && e.target<=1.2*level;
    const previous=(tired || missed) && (e.at-attempts.get(e.key)<reviewApproach || e.retry===false);
    if (tired || missed) attempts.set(e.key,e.at);
    if ((e.reason!=="session" && !tired && !stalled && !missed) || previous || e.wait!==7200000 || !(e.at<=now && e.at+e.wait>now) ||
        e.travelMs!==e.duration || e.fieldXp!=null || e.matched!=null) continue;
    const row=s.cooldowns.find(p=>p.until===e.at+e.wait &&
      p.center.map(x=>Math.floor(x/144)).join(",")===e.key);
    if (row) {
      if (stalled) {
        row.stallAt=e.at;
        continue;
      }
      if (missed && (!Array.isArray(plan.center) || !(gap(plan.center,row.center)<=.01))) continue;
      row.until=e.at+(tired || missed ? retryWait : interruptedWait);
      if ((tired || missed) && now-e.at<reviewApproach)
        (s.approaches ??= []).push({key:e.key,at:e.at});
    }
  }
}

function rememberPace(s,e) {
  // Include fights and recovery in the cost of the approach. Do not
  // infer walking speed from a stopped or portal-assisted journey.
  if (e.at>=0 && e.metres>=900 && e.travelMs>0 && e.fieldXp!=null &&
      !e.viaHub && !e.viaTown && !e.prepMs && !(s.pace?.at>e.at))
    s.pace={at:e.at,msPerMetre:Math.min(500,e.travelMs/e.metres)};
}

// A fresh success can reopen before a two-kilometre walk even
// reaches its first group. Keep nearby options, shopping and buffs
// available during the wait. The dungeon must qualify again live.
function earlierReturn(c,plan) {
  const {memory:m,now,routes}=c,history=m.dungeons;
  if (!(plan?.metres>=900 && !plan.short && !plan.recovering && !plan.trial &&
      !m.assignment && !c.health?.vitae && history?.after>now && history.after-now<=300000 &&
      routes?.hunts && routes.at<=now && now-routes.at<=30000 && !c.routeStale &&
      c.pack()?.kitUses>=8 && c.pack().burdenPercent<=100)) return;
  const pace=m.prospects.pace;
  const ms=pace?.at<=now && now-pace.at<=1800000 ? Math.max(200,pace.msPerMetre) : 200;
  const walkMs=Math.ceil(plan.metres*ms);
  for (const [lb,row] of Object.entries(routes.hunts)) {
    const site=history.sites?.[lb];
    if (!(row.safe && row.end===history.fieldSince && row.attempts>=2 && row.near>=8 &&
        row.ms>0 && row.xp>0 && site && !site.closeCall && !site.deaths && !site.pathMisses &&
        site.encounters?.near>=3 && site.encounters.near>=.8*site.encounters.known &&
        site.until<=history.after && !(history.transferAfter>history.after || history.networkAfter>history.after)))
      continue;
    const waitMs=history.after-now;
    if (walkMs>waitMs+30000) return {lb:+lb,waitMs,walkMs,metres:plan.metres,key:plan.key};
  }
}

export function evidence(s, type, e) {
  if (type === "xp" && e.gain > 0) {
    // A hand-in lifted a 12-minute hunting comparison by 13,000
    // XP/min. Keep the full sheet change but withhold ambiguous
    // receipts on both sides of the comparison and for portal ties.
    if (e.contact===true) {
      const run=s.open;
      if (run && e.at>=run.start) {
        run.contactXp=(run.contactXp || 0)+e.gain;
        if (run.arrived!=null && run.left==null)
          run.siteContactXp=(run.siteContactXp || 0)+e.gain;
      }
      return;
    }
    s.receipts.push({ at: e.at, gain: e.gain });
    while (s.receipts.length > 128 || e.at - s.receipts[0].at > windowMs) s.receipts.shift();
    return;
  }
  if (!outside(e.pose)) return;
  const here = xy(e.pose);
  if (type === "death") {
    s.losses.push({ here, at: e.at });
    for (const row of s.cooldowns) if (row.until>e.at) matchRetreat(row,s.losses);
    if (s.losses.length > 48) s.losses.shift();
    return;
  }
  if (type !== "combat-yield" || !(e.wcid > 0 && e.gain > 0 && Number.isSafeInteger(e.gain))) return;
  // Evict expired coordinates periodically. Selection checks exact
  // ages even when the last cleanup was several fights ago.
  if (s.prunedAt==null || e.at-s.prunedAt>=1800000) {
    s.prunedAt=e.at;
    for (const p of Object.values(s.places)) {
      for (const [id,wins] of Object.entries(p.prey || {})) {
        if (e.at-wins[0][0]<=personalWindow) continue;
        p.prey[id]=wins.filter(([at])=>e.at-at<=personalWindow);
        if (!p.prey[id].length) delete p.prey[id];
      }
    }
  }
  const key = here.map(x => Math.floor(x / 144)).join(",");
  const r = s.places[key] ??= { n: 0, sum: 0, peak: 0, second: 0, center: [0,0] };
  r.at = e.at;
  r.n++;
  r.sum += e.gain;
  const prey = r.prey ??= {};
  // Six receipts saturate every personal count in the comparison.
  // Keep their actual positions. Kills of another type in this square
  // should neither move the group nor renew a single vote for it.
  const wins=prey[e.wcid] ??= [];
  wins.push([e.at,...here]);
  if (wins.length>6) wins.shift();
  r.second = Math.max(r.second, Math.min(e.gain, r.peak));
  r.peak = Math.max(r.peak, e.gain);
  // Weight the centre toward the better encounters without giving a
  // single exceptional receipt sole control over a destination.
  r.center = here.map((x,i) => r.center[i] + (x - r.center[i]) * e.gain / r.sum);
  if (r.n === 1 && Object.keys(s.places).length > 512) {
    const oldest = Object.keys(s.places).sort((a,b) => s.places[a].at - s.places[b].at)[0];
    delete s.places[oldest];
  }
  s.recent.push({ at:e.at, gain:e.gain, wcid:e.wcid, here });
  if (s.recent.length > 96) s.recent.shift();
}

export function replayProspects(rows) {
  const s = { places: {}, timedPrey:true, recent: [], receipts: [], losses: [], cooldowns: [] };
  let last;
  for (const { type, data } of rows) {
    if (type === "session" || type === "arrival") { last = null; continue; }
    const e = JSON.parse(data);
    if (type === "sample") {
      if (last && e.hp > 0 && e.at >= last.at && e.at - last.at <= 6000)
        evidence(s, "combat-yield", { ...last, pose: e.pose });
      last = null;
    } else {
      if (type === "death" || type === "combat-yield") last = null;
      if (type === "combat-yield" && !e.pose) last = e;
      else evidence(s, type, e);
    }
  }
  return s;
}

// Migrate only personal encounter evidence, preserving all previous
// destination scores, costs, losses, cooldowns and active journeys.
export function restorePrey(s,rows) {
  const history=replayProspects(rows);
  for (const [key,r] of Object.entries(s.places))
    r.prey=history.places[key]?.prey ?? {};
  if (s.recent?.length && s.recent.every(r=>!r.wcid) && history.recent.length)
    s.recent=history.recent;
  s.timedPrey=true;
}

export function destination(s, pose, now) {
  const recent = s.recent.filter(r => now - r.at <= windowMs);
  if (!outside(pose) || recent.length < 8 || now < windowMs) return;
  const typical = recent.reduce((n,r) => n + r.gain, 0) / recent.length;
  const rate = s.receipts.filter(r => now - r.at <= windowMs)
    .reduce((n,r) => n + r.gain, 0) * 60000 / windowMs;
  if (!(rate > 0)) return;
  const here = xy(pose);
  let best;
  for (const [key,r] of Object.entries(s.places)) {
    const metres = gap(here, r.center);
    if (metres < 240 || metres > 2400 || r.second < typical * 1.5 || now - r.at < 300000 ||
        s.cooldowns.some(c => c.until > now && gap(c.center, r.center) < 192)) continue;
    const deaths = s.losses.filter(p => gap(p.here, r.center) < 144);
    if (deaths.some(p => avoidLoss(p,now))) continue;
    // Shrink patch averages toward current earnings. Charge estimated
    // walking time and penalize losses even just across a square edge.
    const lift = (r.sum / typical - r.n) / (r.n + 6 + 4 * deaths.length);
    if (lift < .12) continue;
    const score = lift * 15 - metres / 420 - 5 * deaths.length / (r.n + 1);
    if (score > 0 && (!best || score > best.score)) {
      best = { key, center: [...r.center], metres, score, rate, typical, samples: r.n,
        mean: r.sum / r.n, losses: deaths.length };
    }
  }
  return best;
}

// Normalised by the live sheet, so that the same pack of creatures
// stops being an attractive destination as the character advances.
export function encounterReview(c) {
  const levels = c.research?.creatureLevels, s = c.memory.prospects;
  const level = c.stats.level;
  if (!levels || !s || !(level >= 10)) return;
  // A long search or rest shouldn't erase the evidence that motivated
  // the move. If the short sample has dried up, retain a bounded tail.
  const known = s.recent.filter(r => r.at <= c.now && c.now-r.at <= 1800000 && levels[r.wcid] > 0);
  let rows = known.filter(r => c.now-r.at <= windowMs).slice(-16);
  if (rows.length < 6 && known.length >= 6) {
    // A new weak receipt after a long walk should not erase a still
    // relevant previous sample for two minutes. Stop carrying it into
    // a genuinely different band after a peer or a stronger contact.
    const weakTail=rows.length && rows.every(r=>levels[r.wcid]<.6*level);
    if (c.now-known.at(-1).at>=120000 || weakTail) rows=known.slice(-16);
  }
  if (rows.length < 6) {
    const recent=s.recent.filter(r=>r.at<=c.now && c.now-r.at<=windowMs).slice(-16);
    if (recent.length<6) return;
    const weak=recent.filter(r=>poorAward(c.memory.yields,r.wcid,level,id=>levels[id]));
    // A majority of directly measured low awards can justify looking
    // for peers. Keep every unknown out of the level distribution.
    if (weak.length<6 || weak.length*2<=recent.length ||
        recent.some(r=>levels[r.wcid]>=.8*level)) return;
    return {level,samples:rows.length,near:0,low:true,poorAwards:weak.length,
      typical:recent.reduce((sum,r)=>sum+r.gain,0)/recent.length};
  }
  const values = rows.map(r => levels[r.wcid]);
  const near = values.filter(n => n >= level * .8 && n <= level * 1.2).length;
  const mean = values.reduce((a,b)=>a+b,0) / rows.length;
  // An excellent hunt across the map was masking the three low
  // encounters after recall. Keep the overall figures intact and
  // consider a dry, geographically distinct tail independently.
  const recent=rows.slice(-3),last=rows.at(-1);
  const left=last.here && c.now-last.at>=60000 &&
    recent.every(p=>p.here && levels[p.wcid]<.6*level && gap(last.here,p.here)<=360) &&
    rows.slice(0,-3).filter(p=>p.here && levels[p.wcid]>=.8*level &&
      levels[p.wcid]<=1.2*level && gap(last.here,p.here)>600).length>=3;
  return {level,mean,near,samples:rows.length,low:!!left || near < rows.length/2 && mean < level * .85,
    ...(left && {leftPeers:true}),
    typical:rows.reduce((sum,r)=>sum+r.gain,0) / rows.length};
}

// Most of the low-tier encounters on a long walk started *between*
// decisions. A hunt filter cannot change the idle scan. Narrow only a
// voluntary pull in a demonstrably outgrown field. Keep contact, the
// current lock, incoming attacks and any unmeasured sighting intact.
export function passingThrough(c,pose) {
  const {memory:m,bot,goal:g}=c;
  return outside(pose) && m.quests.earlyExit && (!m.assignment || sharedQuarry(c)) &&
    !m.pending && !m.withdrawing &&
    !m.fatigue && !m.dungeons?.open && !m.research?.pair && !g?.quest && !g?.search && !g?.nest &&
    !g?.investigation && !bot.combat.locked && bot.combat.underAttack?.()===false &&
    !!encounterReview(c)?.low;
}

export function travelRange(c,pose,live,range) {
  if (!(range>2.5) || !passingThrough(c,pose)) return range;
  const here=xy(pose);
  let low=false,passive=true;
  for (const p of live) {
    if (p.kind!=="creature" || !outside(p) || gap(here,xy(p))>range) continue;
    const fallback=c.research.passiveLevels?.[p.wcid];
    const level=c.research.creatureLevels[p.wcid] ??
      (fallback && awareness(p,c.research.passiveLevels)===0 ? fallback : undefined);
    if (!(level>0 && level<.6*c.stats.level) &&
        !poorAward(c.memory.yields,p.wcid,c.stats.level,id=>c.research.creatureLevels[id])) return range;
    low=true;
    if (awareness(p,{[p.wcid]:level})!==0) passive=false;
  }
  return low ? passive ? 0 : 2.5 : range;
}

// A mixed group keeps the ordinary scan radius for actual peers. Filter
// just the individual low-tier pull, even between two scouting legs.
// Preserve immediate contact, unknown levels, selected hunts and defence.
export function passLowerTarget(c,pose,guid,metres,target,wcid) {
  const {memory:m,goal:g,bot,stats}=c;
  const level=stats?.level,run=m.prospects?.open;
  if (!(level>=10 && target>0 && target<.8*level && metres>2.5 && m.quests.earlyExit &&
      outside(pose) && !bot.combat.locked && bot.combat.underAttack?.()===false) ||
      g?.guid===guid || g?.quest || g?.investigation || g?.search || g?.nest ||
      m.research?.pair || m.withdrawing || m.fatigue || m.pending || run?.trial ||
      m.dungeons?.open || m.recoveringSince!=null) return false;
  // A level 8 Reedshark Pup 10 m beyond a shop kept pulling a level
  // 28 Mukkir hunter through the doorway until the assignment expired.
  if (m.assignment) return !!(wcid && c.research.creatureLevels?.[wcid]===target &&
    (contractQuarry(c)?.includes(wcid)===false || reportLocations(c)?.length));
  return !!(run?.challenge && run.target>=.8*level || encounterReview(c)?.low);
}

// A successful five-minute trial is not a reason to leave. Retain
// the local group while it is yielding peers. A dry spell, a level
// change, a dangerous pursuer or dwindling supplies can end the hold.
export function productiveGroup(c,pose,live=[]) {
  const hp=c.stats.vitals?.[1];
  if (!hp || !(hp.current>=.8*hp.max) || c.health?.pressure>.35) return;
  const group=recentPeerGroup(c,pose,live);
  if (!group || !c.health?.vitae) return group;
  // A small residual penalty should not send a well equipped melee
  // character out of a group that is already paying it off. This is
  // local only. No network trip or harder encounter is authorized.
  const stock=c.routeStock?.(),pack=c.pack();
  if (group.paid>=5 && group.above===0 && c.health.vitae.multiplier>=.9699 &&
      hp.current>=.95*hp.max && hp.max>=.965*c.health.expected &&
      staminaFraction(c.stats)>=.5 && c.health.pressure<=.3 && c.health.deficit<=2 &&
      stock?.active>=4 && stock.elixirs>=2 && pack.kitUses>=8 && pack.burdenPercent<=98)
    return group;
}

// Evidence of a paying neighbourhood can also inform a choice to
// leave it. Only productiveGroup authorizes steering back towards it.
export function recentPeerGroup(c,pose,live=[]) {
  const {stats,memory:m,research,now}=c,level=stats.level;
  if (!outside(pose) || !(level>=10 && m.prospects?.recent?.length>=3) || m.withdrawing ||
      m.danger?.until>now || !(c.pack()?.kitUses>=3)) return;
  const levels=research.creatureLevels,here=xy(pose);
  if (!levels || live.some(p=>p.kind==="creature" && outside(p) && levels[p.wcid]>level+3 &&
      gap(here,xy(p))<=96)) return;
  const recent=m.prospects.recent.filter(p=>p.here && p.gain>0 && p.at<=now && now-p.at<=600000 &&
    gap(here,p.here)<=300);
  const peers=recent.filter(p=>levels[p.wcid]>=.8*level && levels[p.wcid]<=1.2*level);
  if (peers.length<3 || 2*peers.length<recent.length || now-peers.at(-1).at>180000) return;
  const center=[0,1].map(i=>peers.reduce((sum,p)=>sum+p.here[i],0)/peers.length);
  // A quiet second pass already checked this group. A subsequent
  // peer receipt can reopen local pursuit during the travel cooldown.
  if (m.prospects.cooldowns?.some(p=>p.until>now && p.depletedAt>=peers.at(-1).at &&
      gap(center,p.center)<192)) return;
  if (m.prospects.losses?.some(r=>r.here && now-r.at<900000 && gap(center,r.here)<144) ||
      peers.filter(p=>gap(center,p.here)<=144).length<3) return;
  const paid=peers.filter(p=>now-p.at<=300000 && gap(center,p.here)<=144).length;
  const above=peers.filter(p=>levels[p.wcid]>level).length;
  return {center,near:peers.length,total:recent.length,metres:gap(here,center),at:peers.at(-1).at,paid,above};
}

// Compare the neighbourhood, not just its best creature. Coarse sightings
// measure variety and are capped at one vote per type per 96 m square.
// Personal awards are stronger evidence of what this character will
// actually encounter. Neither count is a prediction of spawn density.
function neighbourhood(c,here,region) {
  const levels=c.research.creatureLevels;
  const votes=new Map();
  const sight=p=>{
    const level=levels[p.wcid];
    if (!(level>0 && outside(p))) return;
    const point=xy(p);
    if (gap(here,point)>2600) return;
    const key=p.wcid+"/"+point.map(x=>Math.floor(x/96)).join(",");
    if (!votes.has(key)) votes.set(key,{point,level,weight:1});
  };
  for (const p of c.research.grounds || []) sight(p);
  for (const p of region) if (p.via==="placed") sight(p);
  for (const p of c.fieldSightings?.values() || []) if (p.at<=c.now && c.now-p.at<=600000) sight(p);
  const rows=[...votes.values()];
  for (const p of c.memory.prospects.recent) {
    const level=levels[p.wcid];
    if (level>0 && p.here && p.at<=c.now && c.now-p.at<=1800000)
      rows.push({point:p.here,level,weight:3});
  }
  return (center,level,target)=>{
    const minimum=Math.min(.8*level,target);
    let matches=0,total=0;
    for (const p of rows) if (gap(p.point,center)<=144) {
      total+=p.weight;
      if (p.level>=minimum && p.level<=1.2*level) matches+=p.weight;
    }
    // Unknown territory starts neutral. An isolated sighting among
    // many very low encounters should lose to a better-supported group.
    return {matches,total,adjustment:3*(matches-.5*total)/(total+8)};
  };
}

// The local journals record where a creature actually paid XP. A sighting
// says little about whether a pilot can reach it. Keep the two samples
// separate, cap repeat votes and compare levels against this character.
// Repeated awards can suggest a destination, never a safe interaction.
function fieldResults(c,here) {
  const {memory:m,research:r,stats:{level}}=c;
  const rows=[],groups=new Map(),personal=[],winsHere=[];
  for (const p of r.fieldResults || []) {
    const target=r.creatureLevels[p.wcid];
    if (!outside(p) || !(target>0 && Number.isInteger(p.samples) && p.samples>0)) continue;
    const center=xy(p);
    if (gap(center,here)>2600) continue;
    const votes=Math.min(3,p.samples);
    rows.push({center,target,wcid:+p.wcid,votes});
    if (target<.8*level || target>level) continue;
    const key=center.map(x=>Math.floor(x/144)).join(",")+"/"+p.wcid;
    let area=groups.get(key);
    if (!area) {
      area={wcid:p.wcid,center:[0,0],votes:0};
      groups.set(key,area);
    }
    area.votes+=votes;
    area.center=area.center.map((x,i)=>x+(center[i]-x)*votes/area.votes);
  }
  // Older personal receipts in this local square are still useful when
  // the short observation window has rolled off during another trip.
  for (const p of Object.values(m.prospects.places)) {
    // A repeat hunt can be 3 km away. Its receipts may lie anywhere
    // within the 144 m square, including opposite the old XP centre.
    if (!p.center || c.now-p.at>personalWindow || gap(here,p.center)>3000+144*Math.SQRT2) continue;
    for (const [id,wins] of Object.entries(p.prey || {})) {
      const target=r.creatureLevels[id];
      if (!(target>0)) continue;
      const center=[0,0];
      let n=0;
      for (const [at,x,y] of wins) {
        if (!(at<=c.now && c.now-at<=personalWindow && Number.isFinite(x) && Number.isFinite(y))) continue;
        winsHere.push({center:[x,y],target});
        n++;
        center[0]+=(x-center[0])/n;
        center[1]+=(y-center[1])/n;
      }
      if (!n) continue;
      personal.push({wcid:id,center,n});
      if (n>=2 && gap(here,center)<=2600) rows.push({center,target,votes:Math.min(4,n)});
    }
  }
  function compare(point) {
    let peers=0,total=0;
    for (const p of rows) {
      if (gap(p.center,point)>144) continue;
      if (p.target>=.8*level && p.target<=1.2*level) peers+=p.votes;
      total+=p.votes;
    }
    if (total<2) return;
    return {peers,total,adjustment:3*(peers-.5*total)/(total+4)};
  }
  // A regional level mix is useful even when every receipt came from
  // a different species. Keep the evidence for this lead separate.
  function paid(p) {
    const match=q=>+q.wcid===p.wcid && gap(q.center,p.center)<=144;
    return rows.some(match) || personal.some(match);
  }
  // The arrival radius is half the regional comparison radius. Count
  // individual personal receipts in that circle, including other
  // species and the other side of a tile boundary. Shared sightings,
  // votes and the average location of a chase cannot fill the circle.
  function localWins(point) {
    let peers=0,total=0;
    for (const p of winsHere) {
      if (gap(p.center,point)>72) continue;
      total++;
      if (p.target>=.8*level && p.target<=1.2*level) peers++;
    }
    if (peers>=3 && peers*2>=total) return {peers,total};
  }
  return {groups,compare,personal,paid,localWins};
}

// Check the whole approach, including hazards sharing a generator
// with a lower-level creature. A short walk can still cross a camp.
export function approachHazards(c,region,live=[],landing) {
  const {memory:m,research:r,stats,now}=c;
  const sightings=Object.values(m.seen || {}).filter(p=>p.kind==="creature" && outside(p) &&
    now-p.at<=600000 && p.at<=now);
  const local=Array.from(c.fieldSightings?.values() || []).filter(p=>p.at<=now && now-p.at<=600000);
  // A confirmed sighting on another expedition also matters on the
  // route from a distant landing, even if this ACC generator is sparse.
  const reported=(r.grounds || []).filter(p=>outside(p) && p.samples>=2 &&
    r.creatureLevels[p.wcid]>Math.max(stats.level+6,1.5*stats.level));
  // A seasonal generator beside a town landing can otherwise veto a
  // whole town all year. Limit this to the arrival scan radius. Any
  // confirmed sighting, current or historical, restores the warning.
  if (landing && r.seasonal) {
    const month=new Date().getUTCMonth()+1;
    region=region.filter(p=>{
      const rule=r.seasonal[p.wcid];
      if (p.via!=="generator" || !rule?.refs?.length || !(rule.month>=1 && rule.month<=12) ||
          rule.month===month || gap(xy(p),xy(landing))>96) return true;
      return m.yields?.[p.wcid]?.n>0 ||
        [r.grounds||[],sightings,local,live].some(group=>group.some(q=>q.wcid===p.wcid));
    });
  }
  // Yaraq's Holiday Presents use a level-999 creature template. ACE
  // 73226 has NeverAttack, AiImmobile and NoAttack tolerance. Correct
  // only the generated placement. Independent sightings still count.
  const mapped=region.filter(p=>!(p.wcid===73226 && p.name==="Holiday Presents" &&
    p.via==="generator" && p.objCellId===2103705651 && p.level===999 && r.creatureLevels?.[73226]===999));
  return [...mapped,...sightings,...local,...reported,...live.filter(p=>p.kind==="creature" && outside(p))]
    .filter(p=>Math.max(r.creatureLevels?.[p.wcid]||0,p.level||0)>stats.level+3).map(xy);
}

export function hazardDistance(here,there,[x,y]) {
  const dx=there[0]-here[0],dy=there[1]-here[1];
  const length2=dx*dx+dy*dy;
  const t=length2 ? Math.max(0,Math.min(1,((x-here[0])*dx+(y-here[1])*dy)/length2)) : 0;
  return Math.hypot(x-here[0]-dx*t,y-here[1]-dy*t);
}

export function crossesHazard(here,there,hazards) {
  return hazards.some(p=>hazardDistance(here,there,p)<96);
}

// A small residual Vitae penalty can take many fights to clear. Check
// the actual reduced capacities against both unpenalised ACC estimates
// before spending any of that time on a surface transfer.
export function recoveryCapacity(c) {
  const {health,stats}=c,hp=stats.vitals[1],st=stats.vitals[3],pack=c.pack();
  return health?.vitae?.multiplier>=.9699 && health.expected>0 && health.enduranceReview?.expected>0 &&
    hp.max>=.965*health.expected && st.max>=.965*health.enduranceReview.expected &&
    hp.current>=.95*hp.max && st.current>=.8*st.max && health.pressure<=.3 && health.deficit<=2 &&
    pack?.kits>0 && pack.kitUses>=8 && pack.burdenPercent<140;
}

// The 20 to 30 gap can leave a level 26 pilot without a peer. An
// unfamiliar pair four levels up needs the actual weapon auras and
// stamina supplies on both sides of the transfer, even after a rest.
function equippedForPair(c) {
  const stock=c.routeStock?.();
  return stock?.active>=4 && stock.elixirs>=6 && c.pack()?.burdenPercent<=98;
}

// A jump of several levels needs stronger evidence than a normal
// journey. Never use a projected stamina bar to authorise the trip.
function trialReady(c,travelling=false) {
  const {health,stats,memory:m,now}=c, hp=stats.vitals[1],st=stats.vitals[3],pack=c.pack();
  return c.bot?.host?.RecallToLifestone && !health?.vitae && health?.pressure<=.2 && health.deficit<=1 &&
    health.expected>0 && hp.max>=.98*health.expected && hp.current>=(travelling ? .9:.98)*hp.max &&
    health.enduranceReview?.expected>0 && st.max>=.98*health.enduranceReview.expected &&
    st.current>=(travelling ? .65:.8)*st.max &&
    pack?.kits>0 && pack.kitUses>=8 && pack.burdenPercent<140 &&
    !m.prospects.losses.some(p=>now-p.at<1800000);
}

// Look for an actual placement with one nearby corroborating resident,
// and a familiar lower tier from the same family. A generator can
// corroborate a placement but cannot establish one on its own.
export function townTrial(c,landing,review,grounds) {
  if (!review?.low || !grounds?.length || !c.facts || !trialReady(c)) return;
  const {level,mean,typical}=review,{memory:m,now}=c,s=m.prospects,here=xy(landing);
  if (level!==c.stats.level || s.trialAfter>now) return;
  const lowMelee=(p,family)=>{
    const f=c.facts.get(p.wcid);
    return f?.family===family && f.name===p.name && f.level===p.level &&
      f.behavior==="Melee" && f.difficulty==="Low" && c.research.creatureLevels[p.wcid]===p.level;
  };
  const wins=Object.entries(m.yields||{}).flatMap(([wcid,y])=>{
    const f=c.facts.get(+wcid);
    return y.n>0 && y.sum>0 && f?.difficulty==="Low" && f.behavior==="Melee" &&
      c.research.creatureLevels[wcid]===f.level ? [{wcid:+wcid,level:f.level,n:y.n}] : [];
  });
  let best;
  for (const p of grounds) {
    if (p.via!=="placed" || !(p.level>level+2 && p.level<=Math.min(level+4,level*1.16))) continue;
    const family=c.facts.get(p.wcid)?.family;
    if (!family || !lowMelee(p,family)) continue;
    const center=xy(p), metres=gap(here,center);
    const inside=c.research.indoorGroups?.[p.objCellId>>>16]?.find(row=>
      row.wcid===p.wcid && row.name===p.name && row.level===p.level);
    // Prefer an equally accessible open field over a pair at a crowded
    // interior. Require extra charges for that approach. These placements
    // are separate from the actual pair on the surface.
    const exposure=routeExposure(c.research.landscape,here,center,level);
    const allowance=inside ? 12:8, score=3.5-metres/1200-(inside ? .3:0)-(exposure?.penalty ?? 0);
    if (c.pack().kitUses<allowance || !(metres>=90 && metres<=1200) || best && best.score>=score ||
        s.cooldowns.some(q=>q.until>now && gap(q.center,center)<(q.radius ?? 192))) continue;
    const nearby=grounds.filter(q=>gap(xy(q),center)<=64);
    const pair=nearby.filter(q=>gap(xy(q),center)<=32);
    if (pair.length!==2 || !pair.every(q=>q.level===p.level && lowMelee(q,family) &&
        Math.abs(q.z-p.z)<3) ||
        nearby.filter(q=>q.level>=.75*level && gap(xy(q),center)<48).length>4) continue;
    const base=pair.every(q=>gap(xy(q),center)<=16) &&
      nearby.find(q=>q.level>=.75*level && q.level<=level && lowMelee(q,family) &&
      m.yields?.[q.wcid]?.n>=6 && m.yields[q.wcid].sum>0);
    // Personal wins at the exact tier can support a shorter, isolated
    // test of another low-difficulty melee family. Both residents must
    // be placed, with no generator or third occupant near either one.
    // A different family at +4 also needs two personal wins at that
    // level and two journals reporting the same quarry in one nearby
    // outdoor cell. Interior encounters in this block cannot qualify.
    const wider=!base && p.level>level+3;
    const witnesses=wider && !exposure?.penalty && equippedForPair(c) &&
      c.research.fieldResults?.find(q=>q.wcid===p.wcid && q.samples>=2 &&
        outside(q) && gap(xy(q),center)<=48)?.samples;
    const sameTier=!base && metres<=800 && (!wider || witnesses) && c.pack().kitUses>=10 &&
      pair.every(q=>q.wcid===p.wcid && q.via==="placed") &&
      gap(xy(pair[0]),xy(pair[1]))>=20 &&
      !grounds.some(q=>!pair.includes(q) && pair.some(u=>gap(xy(u),xy(q))<=96)) &&
      wins.some(y=>y.level>=.7*level && y.level<=level && y.n>=6) &&
      wins.find(y=>y.level===p.level && (!wider || y.n>=2));
    if (!base && !sameTier) continue;
    const hazards=approachHazards(c,grounds.filter(q=>!pair.includes(q)),[],landing);
    if (crossesHazard(here,center,hazards)) continue;
    const rate=s.receipts.filter(r=>now-r.at<=windowMs).reduce((sum,r)=>sum+r.gain,0)*60000/windowMs;
    best={key:center.map(x=>Math.floor(x/144)).join(","),center,metres,wcid:p.wcid,target:p.level,
      source:"atlas",samples:pair.filter(q=>q.via==="placed").length,typical,rate,mean:0,
      challenge:true,level,fromLevel:mean,score,exposure,reserveUses:Math.max(allowance,sameTier?10:8),
      trial:{family,base:(base||sameTier).wcid,receipts:base?m.yields[base.wcid].n:sameTier.n,
        sameTier:!!sameTier,fieldWitnesses:witnesses || undefined,indoorResidents:inside?.n,
        residents:pair.map(q=>({wcid:q.wcid,name:q.name,via:q.via}))}};
  }
  return best;
}

function resident(run,p) {
  return p.kind==="creature" && outside(p) && gap(xy(p),run.center)<=32 &&
    run.trial.residents.some(q=>q.wcid===p.wcid && q.name===p.name);
}

// The local collector can offer work on the way to the very group
// being tested. Accepting that work says nothing about arrival or
// safety. Preserve the original route, clock and threat checks only
// when the ACC relation identifies the exact same quarry.
export function assignedQuarry(c,wcid) {
  return !!contractQuarry(c)?.includes(wcid);
}

export function sharedQuarry(c,run=c.memory.prospects?.open) {
  return !!(run?.challenge && run.target>=.8*c.stats.level && run.target<=1.2*c.stats.level &&
    assignedQuarry(c,run.wcid) && c.research.creatureLevels[run.wcid]===run.target);
}

// Only this live scan can make a resident eligible. A stale sighting
// or another copy of the same creature elsewhere keeps the normal cap.
export function trialContact(memory,p) {
  const run=memory.prospects?.open;
  return !!(run?.trial && Number.isFinite(run.clearAt) && run.clearAt===memory.elapsed &&
    run.cleared?.includes(p.guid) && resident(run,p));
}

// One live resident can also occur in both the placement and recent
// sighting lists without a GUID. Collapse those copies only for threat
// counting. Target selection must still pass trialContact itself.
export function screenedResident(memory,p,live) {
  if (p.guid) return trialContact(memory,p);
  const run=memory.prospects?.open;
  return !!(run?.trial && run.clearAt===memory.elapsed && resident(run,p) && live.some(q=>
    q.wcid===p.wcid && q.name===p.name && q.objCellId===p.objCellId &&
    Math.hypot(q.x-p.x,q.y-p.y,q.z-p.z)<=2.5 && trialContact(memory,q)));
}

function checkTrial(c,run,pose,live) {
  delete run.clearAt;
  delete run.cleared;
  const travelling=gap(xy(pose),run.center)>144;
  if (!trialReady(c,travelling) || run.trial.fieldWitnesses && !equippedForPair(c) ||
      run.level!==c.stats.level || !Array.isArray(live) ||
      c.pack().kitUses<(run.reserveUses??8)) return false;
  if (travelling) return true;
  const seen=new Set();
  for (const p of live) {
    if (p.kind!=="creature" || !outside(p)) continue;
    const d=gap(xy(p),run.center);
    if (p.guid && resident(run,p) && c.research.creatureLevels[p.wcid]===run.target) seen.add(p.guid);
    else if (d<=96) {
      const level=c.research.creatureLevels[p.wcid];
      // Passing a level-8 Shreth on the last walk to a level-30 pair
      // does not put it in their group. Only ignore a verified starter
      // in the outer ring when neither it nor another foe has engaged.
      if (run.trial.fieldWitnesses) {
        const f=c.facts?.get(p.wcid);
        if (d>48 && level>0 && level<=.4*run.level && f?.level===level && f.name===p.name &&
            f.difficulty==="Starter" && gap(xy(pose),xy(p))>12 &&
            !c.bot.combat?.locked && c.bot.combat?.underAttack?.()===false) continue;
      } else if (d>32 && !(level>run.level+3)) continue;
      run.escort={wcid:p.wcid,level,metres:Math.round(d)};
      return false;
    }
  }
  if (seen.size>2) return false;
  if (seen.size) {
    run.clearAt=c.now;
    run.cleared=[...seen];
  }
  return true;
}

// A good last group can leave the level mix looking healthy long after
// the last kill. Spell XP and a stationary rest are not hunting evidence.
function emptySearch(c,review) {
  const {memory:m,now,stats}=c, path=m.roaming?.recent, last=m.prospects.recent.at(-1);
  // A successful hunt before death can mask a long string of starter
  // encounters after respawning. Use the new life for this decision.
  // The destination still needs personal kills and a clear, short walk.
  if (c.health?.vitae) {
    const loss=m.prospects.losses.at(-1),hp=stats.vitals[1],stock=c.routeStock?.(),pack=c.pack();
    if (!(loss?.at<=now-120000 && stats.level>=10 && c.health.vitae.multiplier>=Math.fround(.95) &&
        hp.current>=.95*hp.max && hp.max>=.94*c.health.expected && staminaFraction(stats)>=.8 &&
        pack?.kitUses>=12 && pack.burdenPercent<=100 && stock?.active>=3 && stock.elixirs>=3 &&
        stock.quest==="free" && !(m.injury?.at>now-60000) && c.bot?.combat?.underAttack?.()===false) ||
        m.prospects.recent.some(p=>p.at>loss.at && p.at>now-120000 &&
          !(c.research.creatureLevels?.[p.wcid]<.6*stats.level))) return;
    return {level:stats.level,typical:last?.gain || 1,...review,quiet:true,recovery:true,searchMs:now-loss.at};
  }
  if (!(stats.level>=10 && last?.gain>0 && now-last.at>=240000 &&
      path?.length>=24 && now-path.at(-1).at<=10000 &&
      c.health?.pressure<=.3 && c.health.deficit<=2 && c.pack()?.burdenPercent<=100)) return;
  let moving=0;
  for (let i=path.length-1;i>0 && path[i-1].at>=now-240000;i--) {
    const dt=path[i].at-path[i-1].at;
    if (dt>=5000 && dt<=10000 && gap(path[i].xy,path[i-1].xy)>=6) moving+=dt;
  }
  if (moving<120000) return;
  return {level:stats.level,typical:last.gain,...review,quiet:true,searchMs:now-last.at};
}

// Some productive outdoor regions have almost no fixed placements.
// Treat weighted generator draws as a reason to scout, never as a
// sighting, an attack target, or evidence that a kill paid XP.
export function scoutGrounds(c,town,review) {
  const {research:r,stats,health,memory:m,now}=c,map=r.landscape,s=m.prospects;
  const weak=review?.low && review.samples>=6 && review.near*4<=review.samples;
  if (!map || !r.stones?.length || !(weak || review?.sparse?.empty || review?.sparse?.outgrown) ||
      health?.vitae || !(health?.pressure<=.35 && health.deficit<=3) || !s) return;
  const hp=stats.vitals[1], level=stats.level, pack=c.pack(), stock=c.routeStock?.();
  if (!(hp.current>=.95*hp.max && staminaFraction(stats)>=.75 && pack.kitUses>=20 &&
      pack.burdenPercent<=100 && surveyReserve(stock) && stock.active>=3)) return;
  const from=xy(town.landing);
  const stones=r.stones.filter(p=>gap(xy(p),from)<=240);
  if (stones.length!==1) return;
  const origin=xy(stones[0]);
  if (!r.dungeons.network.gates.some(p=>gap(xy(p),origin)<=180)) return;
  const area=routeExposure(map,origin,origin,level,850);
  if (!(area?.peer>=12 && area.peer>=area.rolls/5 && area.high*4<=area.peer)) return;
  const hazards=approachHazards(c,town.grounds,[],town.landing);
  let best;
  // Sample 16 directions, one landblock apart. The normal terrain
  // planner still chooses every individual leg and sees live threats.
  for (let i=0;i<16;i++) for (const radius of [336,528,720]) {
    const center=[origin[0]+radius*Math.cos(i*Math.PI/8),origin[1]+radius*Math.sin(i*Math.PI/8)];
    const site=routeExposure(map,center,center,level,144);
    if (!(site?.peer>=4 && site.peer*3>=site.rolls && site.high<=.75 && site.unknown*2<=site.rolls) ||
        s.cooldowns.some(p=>p.until>now && gap(p.center,center)<Math.max(240,p.radius || 0)) ||
        s.losses.some(p=>avoidLoss(p,now) && gap(p.here,center)<360) ||
        crossesHazard(from,center,hazards)) continue;
    const exposure=routeExposure(map,from,center,level),metres=gap(from,center);
    if (!(exposure?.high<=.5)) continue;
    const score=3+site.peer*site.peer/site.rolls-site.high-metres/500;
    if (!best || score>best.score) best={key:fieldKey(center),center,metres,score,exposure,
      source:"generator",survey:site,level,target:Math.ceil(.8*level),challenge:true,
      typical:review.typical,fromLevel:review.mean,reserveUses:20,
      rate:s.receipts.filter(p=>now-p.at<=windowMs).reduce((a,b)=>a+b.gain,0)*60000/windowMs};
  }
  return best;
}

export function challengePlan(c,pose,review,remote,town,alternatives) {
  if (!(review?.low || review?.mixed || review?.quiet && !remote) || !outside(pose)) return;
  const {level,mean,typical} = review, {memory:m,research:r,stats,now} = c;
  const s = m.prospects, here = xy(pose), hp = stats.vitals[1];
  const pack = c.pack(), uses = pack?.kitUses;
  // At the loot reserve with no kit, we can neither buy a kit nor
  // acquire one by scouting empty hills forever. Prefer a nearby group
  // this character has handled. Keep stocked expeditions distinct.
  const empty = uses === 0 && pack.kits === 0 && pack.free >= 2 && pack.mainFree > 0 &&
    pack.burdenPercent < 150 && hp.current >= .9 * hp.max &&
    c.health?.deficit <= 3 && c.health?.pressure <= .35;
  const dry=now - (m.metrics?.lastXpMs || 0) >= 90000;
  // At level 18 a .75 ceiling excludes every level-15 group, including
  // ten personal wins. When shops are blocked, distinguish familiar
  // lower peers from an untested step up. Compare actual capacities
  // with the unpenalised ACC sheet before committing without supplies.
  const familiar = empty && hp.current>=.98*hp.max && staminaFraction(stats)>=.8 &&
    c.health.pressure<=.15 && c.health.deficit<=1 && c.health.expected>0 &&
    hp.max>=.98*c.health.expected && c.health.enduranceReview?.expected>0 &&
    stats.vitals[3].max>=.98*c.health.enduranceReview.expected &&
    (!c.health.vitae || c.health.vitae.multiplier>=.98) &&
    !s.losses.some(p=>now-p.at<900000) &&
    Object.values(m.markets || {}).some(v=>v.blocked>=2 && v.failedAt<=now && now-v.failedAt<1800000);
  const short = empty && (familiar || !c.health.vitae && dry);
  if (!((uses > 0 || short) && hp.current >= hp.max * .8 && staminaFraction(stats) >= .25)) return;
  const strong = uses >= 3 && hp.current >= hp.max * .9 && staminaFraction(stats) >= .35 &&
    !c.health?.vitae && c.health?.pressure <= .35 && c.health?.deficit <= 3;
  const ceiling = short ? level * (familiar ? .9 : .75) : uses < 2 ? level * .8 : strong ? Math.min(level+2,level*1.2) : level;
  const minimum = review.quiet ? .75*level :
    Number.isFinite(mean) ? Math.min(.8*level,Math.max(.6*level,mean+2)) : .8*level;
  const candidates = new Map();
  const delayed=new Set((s.approaches || []).filter(p=>now>=p.at && now-p.at<reviewApproach).map(p=>p.key));
  const region = remote ?? r.regional ?? [];
  const outcomes=fieldResults(c,here);
  const hazards = approachHazards(c,region,[],town ? pose : undefined);
  // An approach stalled 187 m short. Three later receipts in the same
  // area showed that the field was reachable. Only reconsider the actual
  // encounter site, after a break, with supplies and no intervening loss.
  // Neither the original trip nor its other neighbours gain any credit.
  function holds(row,wcid,center,target) {
    if (!(row.until>now && gap(row.center,center)<(row.radius ?? 192))) return false;
    const at=row.stallAt ?? row.paidAt;
    if (!strong || uses<4 || staminaFraction(stats)<.6 || target<.8*level ||
        !(at<=now-retryWait) ||
        s.losses.some(p=>p.at>=at && gap(p.here,row.center)<=240)) return true;
    // An interrupted hunt reached its destination. Require two later
    // awards there, not merely in the surrounding approach corridor.
    const radius=row.paidAt!=null ? 96 : 240;
    return s.recent.filter(r=>r.wcid===+wcid && r.here && r.gain>0 &&
      r.at>at && r.at<=now && now-r.at<=reviewApproach &&
      gap(r.here,row.center)<=radius && gap(r.here,center)<=96).length<2;
  }
  // A new town may have no exact copy of the last creature. Permit
  // one level up only with personal evidence at that tier, a healthy
  // reserve and a sparse group of the same ACC difficulty and behaviour.
  const lowMelee = (id,tier) => {
    const fact=c.facts?.get(+id);
    return fact?.level===tier && fact.difficulty==="Low" && fact.behavior==="Melee";
  };
  const tier=town && strong && uses>=8 && hp.current>=.95*hp.max && staminaFraction(stats)>=.75 &&
    c.health.pressure<=.25 && Object.entries(m.yields || {}).some(([id,y])=>
      y.n>=3 && y.sum>0 && lowMelee(id,level+1));
  function offer(wcid,center,count,source) {
    const target = r.creatureLevels[wcid];
    if (!(target >= minimum && target <= ceiling)) return;
    if (target < .8*level && s.intermediateAfter > now) return;
    const metres = gap(here,center);
    if (remote) {
      // A new town can bridge a discrete level gap. Only spend the trip
      // on a lower tier if the local sample is much worse. A higher
      // tier must already have personal receipts for this creature.
      const bridge=town && mean<.6*level && target>=.75*level && target>=mean+5;
      const proven=town && strong && m.yields?.[wcid]?.n>=3 && m.yields[wcid].sum>0 ||
        tier && target===level+1 && lowMelee(wcid,target) &&
          region.filter(q=>q.via==="placed" && q.level>=.75*level && gap(xy(q),center)<=18).length<=2;
      if (metres>1200 || (target<.8*level && !bridge) || (target>level && !proven)) return;
    }
    if (short) {
      const y=m.yields?.[wcid];
      const known=familiar && target>=.8*level && y?.n>=6 && y.sum>0 && metres<=1800;
      if (!known && !(!c.health.vitae && dry && y?.n>0 && target<=.75*level && metres<=800)) return;
    }
    const repeat=source==="personal" && !remote && strong && uses>=6 && staminaFraction(stats)>=.75 &&
      target>=.8*level && count>=4 && s.recent.filter(p=>p.here && p.wcid===+wcid &&
        p.at<=now && now-p.at<=1800000 && gap(center,p.here)<144).length>=4;
    if (!(metres >= 90 && metres <= (repeat ? 3000 : 2400)) || hazards.some(p => gap(p,center) <= 96) ||
        s.cooldowns.some(row => holds(row,wcid,center,target)) ||
        s.losses.some(row => avoidLoss(row,now) && gap(row.here,center) < 144)) return;
    const key = fieldKey(center);
    if (delayed.has(key) && !(strong && staminaFraction(stats)>=.6)) return;
    const id = key + "/" + wcid;
    let row = candidates.get(id);
    if (!row) {
      row = {key,center,metres,wcid:+wcid,target,source,samples:0};
      candidates.set(id,row);
    }
    if (source === "atlas" && row.source !== "atlas" &&
        !(row.known && target>=.8*level && outcomes.localWins(row.center) && !outcomes.localWins(center))) {
      row.source = source;
      row.center = center;
      row.metres = metres;
    }
    row.samples += count;
    if (source === "personal") {
      row.known = true;
      row.personal = (row.personal || 0) + count;
    }
    if (source === "local") row.local = (row.local || 0) + count;
  }
  if (!remote) {
    for (const p of outcomes.personal) offer(p.wcid,p.center,p.n,"personal");
    for (const p of r.grounds || []) offer(p.wcid,xy(p),Math.min(3,p.samples || 1),"sighting");
    for (const p of c.fieldSightings?.values() || []) {
      if (p.at<=now && now-p.at<=600000) offer(p.wcid,xy(p),1,"local");
    }
    if (strong && !short) for (const p of outcomes.groups.values()) {
      if (p.votes<3) continue;
      const record=outcomes.compare(p.center);
      if (record?.peers>=3 && record.peers*3>=record.total)
        offer(p.wcid,p.center,Math.min(p.votes,4),"awards");
    }
  }
  for (const p of region) if (!remote || p.via === "placed") offer(p.wcid,xy(p),1,"atlas");
  if (!candidates.size) return;
  const composition=neighbourhood(c,here,region);
  const recentPeer=p=>s.recent.some(q=>q.here && now>=q.at && now-q.at<=1800000 &&
    gap(q.here,p.center)<=144 && r.creatureLevels[q.wcid]>=level*.8 && r.creatureLevels[q.wcid]<=level*1.2);
  const rate = s.receipts.filter(p=>now-p.at<=windowMs).reduce((a,b)=>a+b.gain,0)*60000/windowMs;
  let best;
  for (const p of candidates.values()) {
    const y = m.yields?.[p.wcid];
    const gain = y?.n ? y.sum/y.n : 0;
    // A lone old kill can be at the end of a chase. Prefer an actual
    // cluster, or a corroborated spawn, to circling the kill location.
    if (p.samples < 2 && (remote || short || !gain || p.source === "personal")) continue;
    if (remote || p.metres>2400 || short && p.target>=.8*level) {
      // For a distant trip also screen the walk from the actual landing.
      if (crossesHazard(here,p.center,hazards)) continue;
    }
    const mix=composition(p.center,level,p.target);
    const placed=region.filter(q=>q.via==="placed" && q.level>=.8*level && q.level<=ceiling &&
      gap(xy(q),p.center)<=96);
    const outcomesHere=outcomes.compare(p.center);
    // A level gap can leave only a familiar lower resident on the
    // approach. Require actual peer receipts in that same neighborhood.
    if (review.quiet && !review.recovery && p.target<.8*level && !(strong && y?.n>=3 && y.sum>0 &&
        outcomesHere?.peers>=3 && outcomesHere.peers*2>=outcomesHere.total)) continue;
    // A second spawn and peer awards in the same area are stronger
    // evidence than more reports of one creature. The added credit
    // offsets 600 m of walking and excludes a crowded approach.
    const sites=new Set(placed.map(q=>xy(q).join(","))).size;
    // Clean walked another 2 km for a marker 107 m from an empty
    // search. Check the whole 144 m neighbourhood for costly returns.
    // Keep short visits, fresh evidence and distinct spawn locations.
    if (!remote && !short && p.metres>=600 && !p.local && sites<2 &&
        s.cooldowns.some(q=>q.radius===emptySearchRadius && q.until>now && gap(q.center,p.center)<144) &&
        !recentPeer(p)) continue;
    // Across 29 kilometre walks aimed below the band, even the approach
    // paid no peers. A second low marker does not improve the level mix.
    // Keep proven mixed fields and the separate recovery and town plans.
    if (!remote && !short && !review.recovery &&
        p.target<.8*level && p.metres>=1000 && !recentPeer(p) && !outcomes.localWins(p.center)) continue;
    const cluster=sites>=2 && placed.filter(q=>gap(xy(q),p.center)<16).length<=3
      ? Math.min(4,sites)*.22 : 0;
    const corroborated=cluster>0 && p.target>=.8*level && outcomesHere?.peers>=2 &&
      outcomesHere.peers*3>=outcomesHere.total;
    const lone=p.source==="sighting" && p.samples===1 && p.metres>600 && !(outcomesHere?.peers>=2);
    // An old personal kill and three sightings were counted as four
    // samples despite 77 lower-tier award votes in that neighbourhood.
    // Keep the lead as a fallback. A fresh contact or local peer award
    // is enough to keep the ordinary comparison.
    const outlier=!remote && !p.local && !(p.personal>=2) && sites<2 &&
      mix.total>=8 && mix.matches*5<mix.total && outcomesHere?.total>=8 && outcomesHere.peers===0 &&
      !recentPeer(p);
    // A single far sighting amidst many observed lower-tier wins
    // repeatedly took five minutes to check. Wait for a second report,
    // a closer approach, or direct evidence that this tier is there.
    if (lone && mix.total>=6 && mix.matches*3<mix.total && outcomesHere?.total>=6 &&
        outcomesHere.peers===0) continue;
    const exposure=routeExposure(r.landscape,here,p.center,level);
    const peer=p.target>=.8*level;
    // In 213 trips, a personal group within walking distance of the
    // landing produced 44 peer awards in 129 known encounters. Scattered
    // nearby receipts produced 38 in 266. This preference is worth
    // 720 m of travel and never admits a rejected or higher tier.
    const localWins=peer && !remote && outcomes.localWins(p.center) || undefined;
    const sparse=peer && !remote && !localWins && outcomesHere?.total>=5 &&
      outcomesHere.peers*4<outcomesHere.total;
    const support=localWins ? .6 : sparse ? -.45 : 0;
    // With vitae, a short approach to a familiar slightly lower
    // group is worth more than old receipts across the map.
    const radius=review.recovery && p.source==="atlas" && placed.some(q=>q.wcid===p.wcid) ? 1200 : 900;
    const recovery=!remote && c.health?.vitae && !short && p.target>=.75*level &&
      p.target<level && p.metres<=radius && y?.n>=3 && gain>0 &&
      (p.samples>=2 || p.local) && !exposure?.penalty && !crossesHazard(here,p.center,hazards);
    if (review.recovery && !(recovery && y.n>=6 && !outlier && !exposure?.high &&
        !s.losses.some(loss=>avoidLoss(loss,now) && hazardDistance(here,p.center,loss.here)<144))) continue;
    const score = (recovery ? 2-p.metres/900 : 0) +
      mix.adjustment + (outcomesHere?.adjustment ?? 0) - (lone || outlier ? .65 : 0) -
      (exposure?.penalty ?? 0) + support +
      cluster + (corroborated ? .5 : 0) + 3*(p.target>=.8*level) + 2*p.target/level + Math.min(p.samples,6)*.15 +
      (p.known ? .4 : 0) + Math.min(1,gain/typical/3) - p.metres/1200;
    if (review.quiet && !peer && (!(score>0) || p.metres>1200)) continue;
    const better=!best || (peer===(best.target>=.8*level) ? score>best.score : peer);
    if (!better && !alternatives) continue;
    const option = {...p,score,mix,exposure,outcomes:outcomesHere,localWins,sparse:sparse || undefined,
        outlier:outlier || undefined,
        residents:remote && cluster ? placed.filter(q=>q.wcid===p.wcid).length : undefined,
        placed:placed.length || undefined,corroborated:corroborated || undefined,
        typical,rate,mean:gain,challenge:true,fromLevel:mean,level,short:short || undefined};
    if (better) best=option;
    if (alternatives && peer) alternatives.push(option);
  }
  if (best && (remote || best.source==="sighting")) best.awardNearby=outcomes.paid(best);
  if (best?.source==="sighting") best.recentPeer=recentPeer(best);
  return best;
}

const ordinary = g => !g.quest && !g.search && !g.nest && !g.investigation &&
  (["scout","hunt","retrace","revisit"].includes(g.kind) ||
    (g.kind === "shop" && g.distance > 5 && !(g.priority >= 100)));

export function fieldStudy(c) {
  const { memory: m, emit } = c;
  const s = m.prospects ??= replayProspects([]);
  let run, checkAfter = 0, reviewAfter = 0, returning;
  function start(plan,at=c.now,xp=m.lastXp) {
    s.open = run = { ...plan, start:at, xp, best: plan.metres, remaining: plan.metres, moved: c.now };
    if (plan.challenge && !plan.short && c.health?.vitae && plan.target<c.stats.level)
      run.recovering=true;
    emit("journey", run.recovering ? {...plan,recovering:true} : plan);
  }
  function landed(plan,pose,at,xp) {
    const hp=c.stats.vitals[1];
    if (run || s.open || !outside(pose) || m.withdrawing || m.assignment ||
        !(hp.current>=hp.max*.8 && staminaFraction(c.stats)>=.4 && c.pack()?.kitUses>=3)) return false;
    const metres=gap(xy(pose),plan.center);
    const trial=plan.viaTown && plan.trial && trialReady(c) && plan.level===c.stats.level &&
      (!plan.trial.fieldWitnesses || equippedForPair(c)) &&
      plan.target<=Math.min(c.stats.level+4,c.stats.level*1.16);
    if (plan.trial && !trial || !(metres<=1350 && plan.target>=(plan.viaTown ? .75 : .8)*c.stats.level &&
        (trial || plan.target<=c.stats.level+(plan.viaTown ? 2 : 0)))) return false;
    if (plan.viaTown && !(plan.level===c.stats.level && c.pack().kitUses>=(plan.reserveUses ?? 6) &&
        hp.current>=hp.max*.9 && staminaFraction(c.stats)>=.5)) return false;
    if (plan.recovering && c.health?.vitae && !recoveryCapacity(c)) return false;
    if (trial) s.trialAfter=c.now+3600000;
    start({...plan,metres,viaHub:plan.viaTown ? undefined : true,transferMs:c.now-at},at,xp);
    return true;
  }
  function countMatches() {
    if (!run?.challenge || run.arrived == null) return;
    // Count XP at the site. A retreat or a late kill on the way back
    // cannot make an empty destination look productive.
    const arrivals = s.recent.filter(p => p.at >= run.arrived && p.at <= (run.left ?? c.now) &&
      (!p.here || gap(p.here,run.center) <= 240)).map(p=>c.research.creatureLevels[p.wcid]);
    run.matched = arrivals.filter(n=>n >= run.target && n <= run.level*1.2).length;
    run.near = arrivals.filter(n=>n >= run.level*.8 && n <= run.level*1.2).length;
    run.known = arrivals.filter(n=>n>0).length;
  }
  // One early peer used to buy five minutes of circling. End the
  // sample only on a second pass after a full dry search interval.
  // A new receipt, even across the edge of the site, resets the clock.
  function searched(pose,live) {
    if (!run.near || run.left!=null || run.recovering || run.short || run.contract || run.trial ||
        run.target<.8*run.level || c.now-run.arrived<90000 || c.goal?.kind!=="scout" ||
        m.pending || m.assignment || m.danger?.until>c.now || c.bot?.combat?.locked ||
        !Array.isArray(live)) return false;
    const scan=c.fieldContext?.(pose);
    if (!(scan?.underAttack===false && scan.within12===0 && scan.peers===0 &&
        scan.above120===0 && scan.unknown===0)) return false;
    const here=xy(pose), peer=p=>nearLevel(run.level,c.research.creatureLevels[p.wcid]);
    return m.roaming?.recent?.some(p=>p.at>=run.arrived && c.now-p.at>=30000 &&
      gap(p.xy,here)<=24) && !live.some(p=>p.kind==="creature" && outside(p) &&
      peer(p) && gap(xy(p),here)<=96) &&
      !s.recent.some(p=>p.at<=c.now && c.now-p.at<90000 && peer(p));
  }
  // A single intermediate receipt can otherwise strand a recovered
  // character here for the entire five-minute comparison. Once there
  // has been time to sample a group, allow a newly viable peer area.
  function canUpgrade() {
    return !!run?.challenge && !run.short && run.target < .8*c.stats.level && run.left == null && !run.near &&
      (run.arrived==null ? c.now-run.start>=45000 : run.matched>=3 || c.now-run.arrived>=60000);
  }
  function upgrade(pose) {
    // A long trip to an intermediate group can cross several regions
    // and two or more ACC refreshes. Check the new observations while
    // walking too, without cancelling a real fight or a needed break.
    if (!canUpgrade() || c.now<reviewAfter || c.needsGrounds?.(pose) || m.pending || c.bot?.combat?.locked || m.burdenHold ||
        m.danger?.until>c.now || c.stats.vitals[1].current<.8*c.stats.vitals[1].max ||
        !(staminaFraction(c.stats)>=.35)) return false;
    reviewAfter=c.now+30000;
    const plan=challengePlan(c,pose,encounterReview(c));
    if (!(plan?.target>=.8*c.stats.level && gap(plan.center,run.center)>=192)) return false;
    emit("journey-upgrade",{from:run.target,target:plan.target,metres:plan.metres,source:plan.source,
      enRoute:run.arrived==null,remaining:run.remaining});
    checkAfter=0;
    finish("upgrade");
    return true;
  }
  function finish(reason,pose) {
    if (!run) return;
    countMatches();
    const duration = c.now - run.start, xp = m.lastXp - run.xp;
    const rate = duration ? xp * 60000 / duration : 0;
    const comparisonRate = duration ? Math.max(0,xp-(run.contactXp || 0))*60000/duration : 0;
    const fieldXp=run.arrived==null ? undefined :
      Math.max(0,(run.departureXp ?? m.lastXp)-run.landingXp-(run.siteContactXp || 0));
    const better = (reason === "measured" || reason === "depleted") && comparisonRate > run.rate;
    // A productive field can exhaust stamina. Review it after a break
    // instead of imposing the same two-hour delay as an empty search.
    const promising = run.near >= 2 && ["fatigue","measured","depleted","left"].includes(reason) &&
      !m.withdrawing && c.stats.vitals[1].current >= .55 * c.stats.vitals[1].max;
    recordHunt(c,run.passage,{near:run.near,known:run.known,level:run.level,
      gain:fieldXp ?? 0,duration,baseline:run.rate,safe:promising});
    const recovered=reason==="recovered";
    const interrupted = (reason === "session" || reason === "upgrade") && run.arrived == null;
    // Exhaustion on the way says little about the destination. Keep
    // the failed approach separate from deaths and landing receipts.
    // Retry at most once per half hour and only after replenishing.
    const exhausted=reason==="fatigue" && run.challenge && run.arrived==null && outside(pose) &&
      (run.remaining>240 || run.remaining>72 && run.best<=run.metres-240 &&
        !run.short && !run.trial && c.pack()?.kitUses>=6 && !m.withdrawing &&
        c.stats.vitals[1].current>=.7*c.stats.vitals[1].max) &&
      duration>=90000 && run.target>=.8*run.level && run.target<=1.2*run.level;
    let retry;
    const diverted=reason==="stalled" && run.arrived==null && outside(pose) &&
      missedGroup(run,c.stats.level,run.remaining,duration);
    if (exhausted || diverted) {
      s.approaches=(s.approaches || []).filter(p=>c.now-p.at<reviewApproach);
      retry=!s.approaches.some(p=>p.key===run.key);
      s.approaches.push({key:run.key,here:xy(pose),at:c.now});
    }
    const wait = interrupted || recovered ? interruptedWait : retry ? retryWait :
      promising ? 900000 : better ? 1800000 : 7200000;
    const result={ key: run.key, reason, duration, xp, rate, previousRate: run.rate, better,
      near:run.near,known:run.arrived!=null && Number.isInteger(run.known) ? run.known : undefined,
      wait, retry, stopped:exhausted || diverted ? xy(pose) : undefined, prepMs:run.prepMs,
      diverted:diverted || undefined,
      viaHub:run.viaHub, viaTown:run.viaTown, transferMs:run.transferMs, restMs:run.restMs,
      target:run.target,matched:run.matched,challenge:run.challenge,fromLevel:run.fromLevel,escort:run.escort,
      recovering:run.recovering,
      metres:run.metres, travelMs: (run.arrived ?? c.now) - run.start, remaining: run.remaining,
      combatMs:run.combatMs,
      awayMs: run.left == null ? undefined : c.now - run.left,
      fieldXp,comparisonRate,contactXp:run.contactXp,level:run.level };
    rememberPace(s,{...result,at:c.now});
    emit("journey-result",result);
    s.after = c.now + (interrupted ? interruptedWait : better ? 1200000 : 600000);
    if (run.challenge) {
      // Ten level-15 kills can be useful for recovery at level 25.
      // They should never delay a newly viable level-20 destination.
      const intermediate=run.target < .8*c.stats.level && !run.near;
      if (intermediate) s.intermediateAfter=c.now+(run.matched ? 240000 : 90000);
      // A depleted group has already gone at least 90 seconds without
      // a peer. Keep its own cooldown and let other hunts compete now.
      s.challengeAfter = intermediate || recovered || reason==="depleted" ? c.now :
        c.now + (promising ? 240000 : run.matched ? 60000 : 90000);
    }
    s.cooldowns.push({ center: run.center, until: c.now + wait,
      depletedAt:reason==="depleted" ? c.now : undefined,
      paidAt:paidInterruption(result) ? c.now : undefined,
      withdrawalAt:reason==="withdrawal" && run.challenge && fieldXp!=null ? c.now : undefined,
      stallAt: reason==="stalled" && run.challenge && run.arrived==null && run.remaining<=240 &&
        run.target>=.8*run.level && run.target<=1.2*run.level ? c.now : undefined,
      radius:reason === "no-match" ? emptySearchRadius : undefined });
    delete s.open;
    run = null;
  }
  function observe(pose,live) {
    if (!run && s.open) {
      // The new client cannot vouch for continuity during an outage.
      run = s.open;
      return finish("session");
    }
    if (!run) return;
    // Crossing a shop threshold on the way to a hunt is not a failed
    // approach. Keep a brief stop on both travel clocks. Require a
    // continuous return to the street we entered from.
    const street=run.shop || (c.goal?.kind==="shop" && m.streetPose);
    const nearby=outside(street) && pose && street.at<=c.now && c.now-street.at<=45000 && distance(street,pose)<48;
    if (run.shop && !nearby) return finish("interrupted");
    if (nearby && isEnvCellId(pose.objCellId) && c.now-run.moved<60000 && c.now-run.start<600000 &&
        run.arrived==null && run.challenge && !run.trial && !run.short && !run.recovering &&
        !m.assignment && !m.withdrawing && !m.fatigue && m.recoveringSince==null &&
        !c.bot?.combat?.locked && c.bot?.combat?.underAttack?.()===false) {
      run.shop=street;
      return;
    }
    delete run.shop;
    if (!outside(pose) || m.assignment && !sharedQuarry(c,run) || m.recoveringSince != null)
      return finish("interrupted");
    if (m.assignment && !run.contract) {
      run.contract=true;
      emit("journey-contract",{target:run.target,remaining:run.remaining,quota:m.assignment.count});
    }
    const hp = c.stats.vitals[1];
    const exposed=run.short && run.challenge && run.target>=.8*run.level;
    if (m.withdrawing || hp.current < hp.max * (exposed ? .8 : run.short ? .75 : .45)) return finish("withdrawal");
    // A missing enchantment snapshot is not proof of recovery. End
    // the detour on a clean live sheet and let productiveGroup keep
    // a paying field. Do not interrupt a fight, contract or break.
    if (run.recovering && !c.health?.vitae && !m.assignment && !m.pending && !m.fatigue &&
        !c.bot?.combat?.locked && c.bot?.combat?.underAttack?.()===false &&
        c.bot.host?.TryGetPortalTraveller?.()?.vitae===false) {
      checkAfter=0;
      return finish("recovered");
    }
    if (run.viaTown && Array.isArray(live) && live.some(p=>p.kind==="creature" && outside(p) &&
        c.research.seasonal?.[p.wcid] && c.research.creatureLevels?.[p.wcid]>c.stats.level+3 &&
        gap(xy(p),xy(pose))<=96)) return finish("reassess");
    if (run.trial) {
      countMatches();
      if (run.matched) return finish("sampled");
      if (!checkTrial(c,run,pose,live)) return finish("reassess");
    }
    if (exposed && !(staminaFraction(c.stats)>=.35)) return finish("fatigue");
    run.remaining = gap(xy(pose), run.center);
    // Fighting along the way cost us two promising routes. Only a
    // witnessed, continuous combat lock on a trip with actual forward
    // progress can pause the no-motion clock. The trip deadline,
    // measured travel time and XP rate include the full interruption.
    if (run.arrived==null && run.challenge && !run.short && !m.fatigue && run.restAt==null &&
        run.target>=.8*c.stats.level && run.target<=1.2*c.stats.level &&
        run.best<=run.metres-12 && c.bot?.combat?.locked && c.pack()?.kitUses>=3 &&
        hp.current>=.7*hp.max) {
      const dt=c.now-run.fightingAt;
      if (dt>0 && dt<=2000)
        run.combatMs=Math.min(45000,(run.combatMs || 0)+dt);
      run.fightingAt=c.now;
    } else delete run.fightingAt;
    // Running out of stamina halfway to a promising field says little
    // about its population. Allow one ordinary fatigue break en route.
    // Recovery keeps movement control. Count every second against both
    // the ten minute limit and XP/min, and never extend a stationary walk.
    if (m.fatigue || run.restAt != null) {
      // After 1.2 km a kit-supported traveller was two HP short of the
      // resume threshold. Keep the plan while recovery owns the walk.
      // Starting forward again still requires the full health check.
      const waiting=m.fatigue && !run.trial && run.best<=run.metres-240 &&
        run.remaining<=360 && c.pack()?.kitUses>=6 && hp.current>=.7*hp.max;
      if (run.arrived != null || !run.challenge || run.short || run.restMs != null ||
          !(run.target >= .8*c.stats.level && run.target <= c.stats.level*1.2 &&
            run.best <= run.metres-12 && (waiting || hp.current >= .8*hp.max) && c.pack()?.kitUses >= 3) ||
          m.danger?.until > c.now || m.fatigue?.dungeon || c.now-run.start >= 600000)
        return finish("fatigue",pose);
      if (run.restAt == null) {
        run.restAt = c.now;
        emit("journey-rest",{ key:run.key, remaining:run.remaining, waiting:waiting && hp.current<.8*hp.max || undefined });
      }
      if (c.now-run.restAt > 110000) return finish("fatigue",pose);
      if (m.fatigue) return;
      if (!(staminaFraction(c.stats) >= .2)) return finish("fatigue",pose);
      run.restMs = c.now-run.restAt;
      run.moved += run.restMs;
      delete run.restAt;
      emit("journey-resume",{ key:run.key, remaining:run.remaining, restMs:run.restMs });
    }
    if (run.arrived != null) {
      if (run.challenge) {
        countMatches();
        // Matching a level-20 waypoint does not make it a productive
        // level-30 hunt. Stop measuring once the same area has paid six
        // times without a peer, unless there is already one in sight.
        if (run.target<.8*run.level && !run.near && run.known>=6 && c.now-run.arrived>=90000 &&
            !c.bot?.combat?.locked && !m.assignment && !m.pending && Array.isArray(live) &&
            !live.some(p=>p.kind==="creature" && outside(p) &&
              c.research.creatureLevels[p.wcid]>=.8*run.level &&
              c.research.creatureLevels[p.wcid]<=1.2*run.level && gap(xy(p),xy(pose))<=72))
          return finish("below-level");
        if (!run.matched && !run.near && c.now-run.arrived >= 90000) {
          if (c.now-run.arrived<125000) {
            const level=siteFight(c,run,pose,live);
            if (level) {
              if (!run.contactAt) {
                run.contactAt=c.now;
                emit("journey-contact",{level,target:run.target,remaining:run.remaining,elapsedMs:c.now-run.arrived});
              }
              return;
            }
            if (pursuingPeer(c,pose,live)) return;
          }
          return finish("no-match");
        }
        if (searched(pose,live)) return finish("depleted");
        // Keep the useful group while no better option is available.
        // Once equipped and recovered, recheck the local ACC sample
        // even if earnings at the current site are excellent.
        if (upgrade(pose)) return;
      }
      // A late departure counts against the full five-minute comparison.
      // Stop steering and freeze the site's own receipts at the boundary.
      if (run.remaining > 240 && run.left == null) {
        if (c.now - run.arrived < 240000) return finish("left");
        run.left = c.now;
        run.departureXp = m.lastXp;
      }
      if (c.now - run.arrived >= 300000) finish("measured");
      return;
    }
    if (run.remaining <= 72) {
      run.arrived = c.now;
      run.landingXp = m.lastXp;
      emit("journey-arrival", { key: run.key, duration: c.now - run.start, remaining: run.remaining });
    } else if (upgrade(pose)) return;
    else if (c.now - run.start >= 600000 ||
        c.now - run.moved >= 60000+(run.combatMs || 0)-(run.combatAtMove || 0)) finish("stalled",pose);
    else if (run.remaining <= run.best - 12) {
      run.best = run.remaining;
      run.moved = c.now;
      run.combatAtMove=run.combatMs;
    }
  }
  function steer(options, pose,live=[]) {
    if (!options.length || run?.left != null || m.roaming?.departing ||
        m.withdrawing || m.pending || !outside(pose)) return options;
    if (m.assignment && !sharedQuarry(c,run)) {
      // The last kill ended the outbound leg. While the recall site
      // is occupied, prefer a normal safe scout towards the collector.
      // Keep nearby conversations, active defence and recovery first.
      const places=reportLocations(c);
      if (!places?.length || !ordinary(options[0]) || c.bot?.combat?.locked ||
          c.bot?.combat?.underAttack?.()!==false || m.fatigue || m.burdenHold ||
          !(staminaFraction(c.stats)>=.25 && c.stats.vitals[1].current>=.8*c.stats.vitals[1].max)) return options;
      const here=xy(pose);
      const center=places.map(xy).sort((a,b)=>gap(here,a)-gap(here,b))[0];
      const metres=gap(here,center);
      if (!(metres>240 && metres<=2400)) return options;
      const hazards=approachHazards(c,c.research.regional || [],live);
      const step=options.find(g=>g.kind==="scout" && ordinary(g) && outside(g) &&
        gap(xy(g),center)<=metres-24 && !crossesHazard(here,xy(g),hazards));
      return step ? [step,...options.filter(g=>g!==step)] : options;
    }
    // A vendor detour can mark a productive area unreachable. A price
    // quote is still useful after a failed approach, but it cannot
    // establish that we can reach the counter on this journey.
    const first = options[0];
    if (!ordinary(first)) {
      if (!run || run.arrived != null || first.kind !== "shop" || first.quest ||
          !(first.distance > 24) || first.supplier || first.restock || m.burdenHold)
        return options;
      const pack = c.pack?.();
      if (!(pack?.free >= 1 && pack.kitUses >= 3 && pack.burdenPercent < 160)) return options;
      if (first.buyer==="quote") {
        const site=m.markets?.[first.key];
        if (!(site?.blocked && site.quote?.at<=site.failedAt && site.failedAt<=c.now && c.now-site.failedAt<900000 &&
            pack.free>=6 && pack.mainFree>=2 && pack.kitUses>=8 && pack.burdenPercent<=95) ||
            m.saleVisit?.key===first.key && m.saleVisit.until>c.now) return options;
      }
    }
    const supply = options.find(g => g.kind === "shop" && g.restock);
    if (supply) return [supply,...options.filter(g => g !== supply)];
    if (!run && !(m.exploreUntil>c.now) && !m.burdenHold && !m.research?.pair &&
        !c.bot?.combat?.locked && staminaFraction(c.stats)>=.25) {
      const group=productiveGroup(c,pose,live);
      if (group) {
        const match=options.find(g=>ordinary(g) && g.kind==="hunt" && g.guid && g.distance<=88 &&
          g.level>=.8*c.stats.level && g.level<=1.2*c.stats.level);
        if (match) return [match,...options.filter(g=>g!==match)];
        // A single 48 m step every 30 s was losing ground to several
        // ordinary scout legs in between. Finish one short return to a
        // proven group. Stop on a stalled leg or a dry arrival. Only a
        // new paid peer can renew the attempt.
        const repeat=returning?.at===group.at;
        const close=group.paid>=5 && staminaFraction(c.stats)>=.4 &&
          c.bot?.combat?.underAttack?.()===false;
        const advance=repeat && close && c.now<returning.until && group.metres>60 &&
          group.metres<=returning.from-12;
        if (advance || !repeat && group.metres>=110 && !(s.returnAfter>c.now)) {
          const steps=options.filter(g=>ordinary(g) && g.kind==="scout" && outside(g) &&
            gap(xy(g),group.center)<=group.metres-24);
          const threats=close && steps.length ? approachHazards(c,c.research.regional || [],live) : [];
          const step=steps.find(g=>!crossesHazard(xy(pose),xy(g),threats));
          if (step) {
            if (close) returning={at:group.at,from:group.metres,until:advance ? returning.until:c.now+60000};
            s.returnAfter=c.now+30000;
            emit("field-return",{...group,continuing:advance || undefined});
            return [step,...options.filter(g=>g!==step)];
          }
        }
        return options;
      }
    }
    if (run) {
      // Consider only live, eligible sightings. An encounter in transit
      // must save forward walking and add no more than half a scout leg.
      // The 4 m lock limit remains in force between and during these legs.
      const hp = c.stats.vitals[1];
      const match = run.challenge && hp.current >= hp.max * .75 && options.find(g =>
        ordinary(g) && g.kind === "hunt" && g.guid && g.distance <= 88 &&
        g.level >= run.target && g.level <= (run.short ? run.target : Math.max(run.target,run.level)) &&
        (run.arrived != null || gap(xy(g),run.center) < run.remaining));
      if (match) return [match,...options.filter(g=>g!==match)];
      const lead = !run.challenge && hp.current >= hp.max * .65 && !(m.exploreUntil > c.now) && options.find(g => {
        const r = m.yields?.[g.wcid];
        if (!ordinary(g) || g.kind !== "hunt" || !g.guid || g.distance > 72 ||
            !(g.score >= options[0].score - 40 && r?.n >= 2 && r.sum / r.n >= run.typical * 1.5)) return false;
        if (run.arrived != null) return true;
        const ahead = gap(xy(pose),run.center) - gap(xy(g),run.center);
        return g.distance <= 48 && ahead > 0 && g.distance - ahead <= 24;
      });
      if (lead) return lead === options[0] ? options : [lead, ...options.filter(g => g !== lead)];
      if (run.arrived != null && !run.challenge) return options;
    }
    const scouts = options.filter(g => ordinary(g) && g.kind === "scout" && outside(g));
    if (!scouts.length) return options;
    if (!run) {
      const hp = c.stats.vitals[1];
      // A fresh shop failure starts a three-second delay. Let the next
      // supply review run before a distant hunt can take over. A first
      // scroll may also need the final seconds of the return cooldown.
      // All ordinary local choices and defensive actions stay available.
      if (c.research?.trade && m.shopAfter>0 && m.shopAfter<=c.now+3000 &&
          (m.shopAfter>c.now || c.now-m.shopAfter<=30000 && m.dungeons?.after>c.now &&
            m.dungeons.after<=c.now+30000 && m.auraAt==null && c.magic?.focus &&
            c.magic.auras?.length && !c.magic.auras.some(a=>a.spell))) return options;
      // Let the next few decision points reassess the reserve first.
      // Ordinary hunts remain available. Don't commit to a multi-minute
      // journey the instant a preparation attempt reaches its deadline.
      const prep=m.dungeons?.preparation?.until>c.now ? m.dungeons.preparation : undefined;
      if (prep && (!prep.surface || m.fatigue)) return options;
      if (checkAfter > c.now || c.needsGrounds?.(pose) || m.danger?.until > c.now || m.exploreUntil > c.now ||
          m.burdenHold || hp.current < hp.max * .75 || !(staminaFraction(c.stats) >= .15) ||
          m.research?.pair || c.bot?.combat?.locked) return options;
      checkAfter = c.now + 30000;
      s.cooldowns = s.cooldowns.filter(row => row.until > c.now);
      let review = encounterReview(c);
      if (!review?.low && first.kind==="scout" && !live.some(p=>p.kind==="creature" &&
          c.research.creatureLevels?.[p.wcid]>=.8*c.stats.level &&
          c.research.creatureLevels[p.wcid]<=1.2*c.stats.level))
        review=emptySearch(c,review) || review;
      const peers=c.routes ? [] : undefined;
      const ordinaryPlan=!review?.low && !review?.quiet && !(s.after>c.now) && destination(s,pose,c.now);
      // Weak and very strong opponents can average to the right level.
      // With no existing expedition or nearby peer, compare continuing
      // locally to reachable peers under the usual departure checks.
      const mixed=c.routes?.activity && !ordinaryPlan && !review?.low && !review?.quiet && review?.samples>=6 &&
        review.near*3<=review.samples && first.kind!=="hunt" && !live.some(p=>p.kind==="creature");
      let challenge=!(s.challengeAfter>c.now) && challengePlan(c,pose,mixed ? {...review,mixed:true} : review,
        undefined,undefined,peers);
      const reachable=p=>scouts.some(g=>gap(xy(g),p.center)<p.metres-12);
      if (challenge && peers?.length && reachable(challenge) && !challenge.short) {
        const hazards=approachHazards(c,c.research.regional || [],live);
        const seen=new Set([challenge.key]);
        const choices=[challenge,...peers.sort((a,b)=>b.score-a.score).filter(p=>{
          if (seen.has(p.key)) return false;
          seen.add(p.key);
          return true;
        })].map(p=>({key:"field:"+p.key,plan:p,walkMs:200*p.metres,
          trial:p.metres<=Math.min(1200,challenge.metres+300) && p.samples>=2 && p.target<=c.stats.level,
          excluded:p===challenge && !mixed ? undefined : !reachable(p) ? "no-leg" :
            p.outlier || p.score<challenge.score-1 ? "weak-lead" :
            (p.exposure?.penalty || 0)>(challenge.exposure?.penalty || 0) ||
            crossesHazard(xy(pose),p.center,hazards) ? "threat" : undefined}));
        if (mixed) choices.unshift({key:"continue",plan:"continue",continue:true});
        challenge=selectRoute(c,"field",pose,choices);
        if (challenge==="continue") challenge=undefined;
      } else if (mixed) challenge=undefined;
      if (review) emit("encounter-review",{ ...review, target:challenge?.target, metres:challenge?.metres });
      const plan = challenge || ordinaryPlan;
      if (!plan || !reachable(plan)) return options;
      const pending=!prep && earlierReturn(c,plan);
      if (pending) {
        emit("journey-deferred",pending);
        return options;
      }
      if (prep?.surface) {
        delete m.dungeons.preparation;
        start({...plan,prepMs:c.now-prep.start,rate:prep.baseline},prep.start,prep.xp);
      } else start(plan);
    }
    // A ridge can make the direction of travel temporarily point away
    // from the destination. Avoid a short cycle of individually successful
    // walks without discarding the sole passable way out of a dead end.
    const path = run.path ??= [];
    const here = xy(pose);
    // A screened destination can still send the next walk straight
    // through the last fatal encounter. Price the next leg against the
    // same personal losses used to exclude destinations, including a
    // short look ahead so a diagonal detour can win before contact.
    const losses = [...s.losses,...(s.approaches || [])].filter(r =>
      r.here && avoidLoss(r,c.now) && gap(here,r.here)<240);
    // A 4 m acquisition range still starts a fight if the quickest
    // route goes straight through a low group. Prefer a small change
    // of bearing before contact. Only compare already passable legs
    // and keep the full defensive response if something follows.
    const low=run.challenge ? weakContacts(c,pose,live,run.arrived==null) : [];
    if (!path.length || gap(path.at(-1),here) >= 18) path.push(here);
    if (path.length > 10) path.shift();
    // When a detour has taken us back beyond the best approach, a
    // direct return can repeat the same turn. Spend at most 24 m of
    // progress on fresh ground until the next successful advance.
    const setback=run.challenge && !run.recovering && run.target>=.8*run.level &&
      run.remaining>=run.best+12 && c.now-run.moved>=15000;
    function cost(g) {
      const point = xy(g);
      const clearance = Math.min(36, ...path.map(start => gap(point,start)));
      let danger=0;
      const dx=point[0]-here[0],dy=point[1]-here[1],length=Math.hypot(dx,dy);
      for (const loss of losses) {
        if (!length) continue;
        const u=loss.here[0]-here[0],v=loss.here[1]-here[1];
        const ahead=Math.max(0,Math.min(length+64,(u*dx+v*dy)/length));
        const closest=Math.hypot(u-dx*ahead/length,v-dy*ahead/length);
        danger=Math.max(danger,2.5*(96-closest),2*(110-gap(point,loss.here)));
      }
      // Break near ties on approach. Once inside the search area,
      // spread out instead of circling the same empty centre.
      const overlap=run.contract || run.trial ? 0 : trailOverlap(m.roaming?.recent,c.now,here,point);
      const base=gap(point,run.center) + 2.5 * (36 - clearance) + danger +
        (run.arrived!=null ? overlap*.85 : setback ? Math.min(24,overlap*.4) : overlap*.16);
      return {g,base,extra:exposure(here,point,low)};
    }
    const ranked=scouts.map(cost).sort((a,b)=>a.base-b.base);
    const direct=ranked[0];
    ranked.sort((a,b)=>a.base+a.extra-b.base-b.extra);
    if (ranked[0]!==direct) emit("journey-detour",{key:run.key,seen:low.length,
      remaining:run.remaining,added:ranked[0].base-direct.base});
    if (!ordinary(first) && run.deferred !== first.key) {
      run.deferred = first.key;
      emit("journey-defer-shop",{ key:run.key, shop:first.key, distance:first.distance, buyer:first.buyer });
    }
    return [...ranked.map(({g}) => ({ ...g, journey: run.key })), ...options.filter(g => !scouts.includes(g))];
  }
  return { steer, observe, finish, landed, get active() { return !!run; },
    get canUpgrade() { return canUpgrade(); },
    get travelling() { return !!run && run.arrived == null; } };
}
