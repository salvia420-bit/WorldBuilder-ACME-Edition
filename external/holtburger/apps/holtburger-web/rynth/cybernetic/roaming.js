// A productive loop never trips the XP watchdog. Use the path actually
// travelled, including motion between fights, to detect a return to it.
import { isEnvCellId, worldX, worldY } from "../nav_frame.js";
import { distance, outdoorTile, trailOverlap } from "./trail.js";
import { healer } from "./economy.js";
import { crossesWall } from "./terrain.js";
import { avoidLoss, screenedResident, trialContact } from "./prospect.js";
import { awareness, fieldStep } from "./awareness.js";

const point = p => [worldX(p.objCellId, p.x), worldY(p.objCellId, p.y)];
const separation = ([x,y], [a,b]) => Math.hypot(x-a, y-b);
const field = g => ["hunt", "scout", "retrace", "revisit"].includes(g?.kind) &&
  !g.quest && !g.search && !g.nest && !g.investigation;
const scout = g => field(g) && g.kind === "scout" && !isEnvCellId(g.objCellId);
const exposed = g => field(g) || g?.kind === "shop" && g.distance > 12 &&
  !g.quest && !g.nest && !g.investigation && !g.search;

const onApproach = c => {
  const run=c.memory?.prospects?.open;
  return run?.challenge && run.arrived==null && run.target>=.8*c.stats.level && run.remaining>120;
};

// A whole camp can exhaust the traveller even when no single creature
// is over level. Count only distinct, live contacts on the same slope.
// A remembered spawn cannot turn one creature into a group.
function fieldGroups(c,pose,live) {
  const {level,vitals}=c.stats, hp=vitals?.[1], stamina=vitals?.[3];
  const groups=new Map();
  if (!(level>=10 && hp?.max>0 && stamina?.max>0)) return groups;
  const tired=stamina.current<.4*stamina.max || hp.current<.8*hp.max || c.kitUses===0;
  const minimum=tired ? .55*level : .75*level;
  const travelling=onApproach(c);
  const limit=tired ? 3 : 5, swarm=tired ? 5 : 7;
  const levels=c.research.creatureLevels;
  const seen=new Map();
  // Three retaliatory starter creatures previously forced a turn
  // even though the traveller would never choose to engage them.
  // A live attack or an ambiguous identity restores the normal count.
  const passing=travelling && !c.bot.combat.locked && c.bot.combat.underAttack?.()===false;
  for (const p of live) {
    if (p.kind==="creature" && p.guid && p.objCellId && !isEnvCellId(p.objCellId) &&
        levels[p.wcid]>=.25*level && distance(pose,p)<85 &&
        !(passing && levels[p.wcid]<.6*level && awareness(p,levels)===0)) seen.set(p.guid,p);
  }
  if (seen.size<(travelling ? 3 : limit)) return groups;
  // Count a mixed swarm as well as a single difficult camp. At low
  // stamina several groups can converge from different sides. In that
  // case the player, not one of the creatures, is the common centre.
  for (const p of [pose,...seen.values()]) {
    if (p===pose && !tired) continue;
    const close=[], radius=p===pose ? 27 : travelling ? 26 : tired ? 22 : 18;
    let hard=0;
    for (const q of seen.values()) if (Math.abs(q.z-p.z)<=4 && distance(p,q)<=radius) {
      close.push(q);
      if (levels[q.wcid]>=minimum) hard++;
    }
    if (hard>=limit || close.length>=swarm)
      for (const q of close) if (close.length>=swarm || levels[q.wcid]>=minimum) groups.set(q,undefined);
    // Three low creatures can hold a traveller long enough for a
    // second group to arrive. Give a clear heading a chance sooner
    // on the way to a peer site. Stop at the edge of the target area.
    if (travelling && close.length>=3) {
      const weak=close.filter(q=>levels[q.wcid]<.6*level);
      if (weak.length>=3) for (const q of weak) groups.set(q,undefined);
      // A Shadow and a Crimsonback with two lower escorts killed a
      // fully rested traveller on a detour around a level 50. Include
      // the mixed group in the same comparison as the stronger threat.
      const peers=close.filter(q=>levels[q.wcid]>=.8*level);
      if (peers.length>=3 || peers.length>=2 && close.length>=4)
        for (const q of close) groups.set(q,undefined);
    }
  }
  // The same 32 m exclusion for every pack repeatedly sent a healthy
  // traveller backwards around three 10 m sentries. Stay outside the
  // entire group. Only scale the margin on a verified quiet approach.
  if (passing && groups.size>=3 && groups.size<=4 && c.kitUses>=8 &&
      hp.current>=.9*hp.max && stamina.current>=.6*stamina.max &&
      !c.health?.vitae && c.health?.pressure<=.25 && c.health.deficit<=2 &&
      !c.memory.withdrawing && !c.memory.fatigue && !(c.memory.danger?.until>c.now)) {
    const margins=new Map();
    for (const p of groups.keys()) {
      const range=awareness(p,levels);
      const margin=Math.max(18,range+6);
      if (!(range>0 && levels[p.wcid]<.6*level && distance(pose,p)>margin)) return groups;
      if (live.some(q=>q.kind==="creature" && !groups.has(q) && q.objCellId &&
          distance(p,q)<=26 && awareness(q,levels)!==0)) return groups;
      margins.set(p,margin);
    }
    return margins;
  }
  return groups;
}

// A vendor chosen hundreds of metres ago can lead through a group we
// could not see at departure. Stop to compare escape headings once the
// current lock is over. Leave nearby purchases and the escape itself alone.
export function newThreat(c,pose,live) {
  const g=c.goal, levels=c.research?.creatureLevels;
  if (!levels || !exposed(g) ||
      g.dungeon || c.bot.combat.locked || c.memory.pending || !pose?.objCellId ||
      isEnvCellId(pose.objCellId) || distance(pose,g)<=5) return;
  const clearing=g.retreat || g.conserve || g.avoidLevel || g.escape;
  if (clearing && (!scout(g) || !(c.now-g.start>=2500))) return;
  const [x,y]=point(pose), [gx,gy]=point(g), dx=gx-x,dy=gy-y;
  const length=Math.hypot(dx,dy);
  const groups=fieldGroups(c,pose,live);
  for (const p of live) {
    if (p.kind!=="creature" || !p.objCellId || isEnvCellId(p.objCellId) ||
        !(levels[p.wcid]>c.stats.level+3 && !trialContact(c.memory,p) || groups.has(p))) continue;
    const [a,b]=point(p), gap=Math.hypot(a-x,b-y);
    if (gap>60 || !(length>0)) continue;
    const t=Math.max(0,Math.min(length,((a-x)*dx+(b-y)*dy)/length));
    // Preserve a chosen escape unless the rest of that walk would
    // actually enter a new group. Reconsider once per divert cooldown.
    const buffer=clearing ? 12 : groups.get(p) ?? bufferFor(levels[p.wcid],c.stats.level,onApproach(c));
    if (Math.hypot(a-x-dx*t/length,b-y-dy*t/length)<Math.min(gap-(clearing?3:.5),buffer)) return p;
  }
}

function bufferFor(risk,level,travelling) {
  return risk>level+3 ? 48 : risk>=.55*level || travelling ? 32 : 20;
}

// A hunt filter alone cannot keep an ordinary 48 m scout from walking
// through a much stronger group. Check closest approach on the segment,
// including a crossing between landblocks. Stay in the ranked list of
// walkable headings. Compare fresh ground only at full clearance.
export function saferHeading(c,pose,live,options) {
  const first = options[0], level = c.stats.level, levels = c.research?.creatureLevels;
  if (!exposed(first) || !levels || !pose?.objCellId || isEnvCellId(pose.objCellId) ||
      level < 5 || options.length < 2) return options;
  const [x,y] = point(pose), risks = [];
  const groups=fieldGroups(c,pose,live);
  const recent = Object.values(c.memory.seen || {}).filter(p => p.at <= c.now && c.now-p.at < 45000);
  for (const p of [...live,...recent]) {
    if (p.kind !== "creature" || !p.objCellId || isEnvCellId(p.objCellId) ||
        !(levels[p.wcid] > level + 3 && !screenedResident(c.memory,p,live) || groups.has(p))) continue;
    const [u,v] = point(p), here = Math.hypot(u-x,v-y);
    if (here <= 150) risks.push({dx:u-x,dy:v-y,here,level:levels[p.wcid],margin:groups.get(p)});
  }
  if (!risks.length) return options;
  function clearance(g) {
    const [gx,gy] = point(g), dx=gx-x, dy=gy-y, d=Math.hypot(dx,dy);
    if (!(d > 0)) return -Infinity;
    const end=Math.min(d,96)/d;
    let worst=48, exposure=0;
    for (const p of risks) {
      const buffer=p.margin ?? bufferFor(p.level,level,onApproach(c));
      const t=Math.max(0,Math.min(end,(p.dx*dx+p.dy*dy)/(d*d)));
      const closest=Math.hypot(p.dx-t*dx,p.dy-t*dy);
      const away=Math.hypot(p.dx-end*dx,p.dy-end*dy)-p.here;
      // Inside the buffer, don't penalise a way out just because all
      // choices share the same starting position.
      const safe=p.here < buffer && closest >= p.here-.5 ? closest+Math.max(0,away) : closest;
      const margin=48*safe/buffer;
      worst=Math.min(worst,margin);
      exposure+=Math.max(0,1-margin/48);
    }
    // Prefer one passing contact over crossing a whole camp at the
    // same minimum distance. Never reward another close encounter.
    return worst-Math.min(10,3*exposure);
  }
  const before=clearance(first);
  if (before >= 48) return options;
  // A dense group at the field site can contain the closest match on
  // every scan. Before taking another escape heading, check the other
  // *live* matches that have already passed terrain and hunt filters.
  const m=c.memory, run=m.prospects?.open, hp=c.stats.vitals?.[1], st=c.stats.vitals?.[3];
  if (first.kind==="hunt" && first.guid && run?.challenge && Number.isFinite(run.arrived) && run.arrived<=c.now &&
      first.level===levels[first.wcid] && first.level>=Math.max(run.target,.8*level) &&
      first.level<=Math.min(level+2,level*1.2) && first.name && hp?.current>=.9*hp.max &&
      st?.current>=.6*st.max && c.kitUses>=6 && !c.health?.vitae && c.health?.pressure<=.25 &&
      !m.assignment && !m.fatigue && !m.withdrawing && !m.pending && !(m.danger?.until>c.now) &&
      !c.bot.combat.locked && c.bot.combat.underAttack?.()===false) {
    for (const g of options) {
      if (!field(g) || g.kind!=="hunt" || !g.guid || g.guid===first.guid || g.wcid!==first.wcid ||
          g.level!==first.level || g.name!==first.name || !(g.distance<=88) || clearance(g)<48) continue;
      const target=live.find(p=>p.guid===g.guid && p.kind==="creature" && p.wcid===g.wcid &&
        p.name===g.name && p.objCellId===g.objCellId && !isEnvCellId(p.objCellId) &&
        distance(p,g)<1 && distance(pose,p)<=88);
      if (!target || groups.has(target)) continue;
      const neighbours=live.filter(p=>p.kind==="creature" && p.guid!==g.guid && distance(p,target)<26);
      if (neighbours.length>1 || neighbours.some(p=>!(levels[p.wcid]>0 && levels[p.wcid]<.8*level))) continue;
      return [{...g,alternatePeer:true},...options.filter(o=>o!==g)];
    }
  }
  let best=first, score=before;
  for (const g of options) {
    if (!scout(g)) continue;
    const d=clearance(g);
    if (d>score) { best=g; score=d; }
    if (score>=48) break;
  }
  if (best===first || !(score>=48 || score>=before+5)) return options;
  // The top-ranked goal may have been a hunt, so ordinary exploration
  // never compared the fallback headings. Keep the same safety margin.
  // A diversion can replace the leg chosen to leave a loop. Keep
  // full clearance and the same outward progress allowance here too.
  const center=m.roaming?.departing && m.roaming.center;
  const radius=center && separation(center,point(best));
  const fresh=score>=48 && m.roaming?.recent?.length &&
    freshScout([best,...options.filter(g=>g!==best && fieldStep(g) && clearance(g)>=48 &&
      (!center || separation(center,point(g))>=radius-12))],m,pose);
  const next=fresh || best;
  return [{...next,...(fresh && {avoidedPath:true}),avoidLevel:Math.max(...risks.map(p=>p.level))},
    ...options.filter(g=>g!==next)];
}

// On a successful escape heading a five-metre pull can still stop the
// character long enough for the larger pursuer to catch up. Reserve only
// the moving part of this leg. A lock or two seconds stuck ends the hold.
export function clearingDanger(c,pose,live) {
  const g = c.goal;
  if (!scout(g) || !(c.now-g.start <= 12000) || c.bot.combat.locked ||
      !pose?.objCellId || isEnvCellId(pose.objCellId)) return false;
  const levels = c.research?.creatureLevels;
  if (!g.escape && !g.avoidLevel && !live.some(p =>
    p.kind === "creature" && !isEnvCellId(p.objCellId) && levels?.[p.wcid] > c.stats.level + 3 &&
    distance(pose,p) <= 48 && distance(g,p) >= distance(pose,p) + 12)) return false;
  const step = g.escape ??= { at:c.now, pose:{...pose} };
  if (c.now-step.at >= 2000) return false;
  if (distance(pose,step.pose) >= 2 && c.bot.router?.state === "WALK") {
    step.at = c.now;
    step.pose = {...pose};
  }
  return true;
}

// A collision can leave the client turning in place even when preview
// finds a clear path. Require continuous immobility AND independent
// failures. Quiet exploration, successful fights and rest do not qualify.
function still(m, pose, hp, quietMs, stillMs, failures, radius=1) {
  if (!m.quests.earlyExit || !pose?.objCellId || isEnvCellId(pose.objCellId) ||
      m.assignment || m.withdrawing || m.pending || m.recoveringSince != null ||
      m.elapsed - m.progress < quietMs ||
      !(hp?.max > 0 && hp.current >= hp.max * .55)) return false;
  const recent = m.roaming?.recent;
  if (!recent?.length) return false;
  const here = point(pose);
  let time = m.elapsed;
  for (let i = recent.length - 1; i >= 0 && m.elapsed - time < stillMs; --i) {
    const p = recent[i];
    if (time - p.at > 8000 || separation(p.xy, here) > radius) return false;
    time = p.at;
  }
  if (m.elapsed - time < stillMs) return false;
  const failed = Object.entries(m.places).filter(([key, row]) =>
    /^(scout|hunt|revisit):/.test(key) && row.at >= time && ["blocked", "timeout"].includes(row.outcome));
  return failed.length >= failures;
}

// An outdoor cell can also be a tower roof. Do not mark an exit at
// street level successful just because the cell stopped being indoor.
export function elevatedExit(host,pose,goal) {
  if (!pose?.objCellId || isEnvCellId(pose.objCellId) || goal?.kind!=="leave" ||
      !(pose.z-goal.z>2)) return false;
  const floor=host.s?.terrainHeightAt?.(...point(pose));
  return Number.isFinite(floor) && pose.z-floor>2;
}

// A succession of 2-8 m sidesteps across the same roof can defeat
// the one-metre stall detector. Require a clear live scan and measured
// height above terrain as well as three independently failed routes.
export function elevatedStall(c,pose,live) {
  const {memory:m,bot:{host,combat},now}=c,home=m.returnPoint,hp=c.stats?.vitals?.[1];
  if (!home?.objCellId || isEnvCellId(home.objCellId) || !(now>=home.at && now-home.at<=7200000) ||
      m.recallAfter>now || m.cooldown.recall>now || m.fatigue || !pose?.objCellId ||
      !(hp?.current>=.85*hp?.max && distance(pose,home)>96) ||
      (c.goal && !exposed(c.goal)) || !still(m,pose,hp,60000,60000,3,11) ||
      combat.locked || combat.underAttack?.()!==false || !Array.isArray(live) ||
      !(host.nearbyRangeM>=24 || host.nearbyRangeM===0) ||
      live.some(p=>p.kind==="creature" && distance(pose,p)<=24)) return;
  const floor=host.s?.terrainHeightAt?.(...point(pose));
  if (Number.isFinite(floor) && pose.z-floor>=3)
    return {height:pose.z-floor, hp:hp.current, elevated:true};
}

function pinned(m, pose, live, hp, quietMs, stillMs, failures, clearance = 24) {
  return still(m,pose,hp,quietMs,stillMs,failures) &&
    !live.some(p => p.kind === "creature" && distance(pose,p) <= clearance);
}

// A stalled traveller can be pinned by something outside its reduced
// four-metre scan. Allow a brief ordinary idle scan before escalating to
// a scene refresh. The combat loop still decides if it can act.
export function stalledContact(m,pose,goal,live,hp) {
  if (goal && (!field(goal) || goal.journey || goal.dungeon) || m.fatigue?.dungeon ||
      m.danger?.until > m.elapsed || !(hp?.current >= .7 * hp?.max) ||
      !still(m,pose,hp,45000,45000,2)) return;
  let only;
  for (const p of live) {
    if (!["creature","door","portal"].includes(p.kind) || distance(pose,p) > 12) continue;
    if (only || p.kind !== "creature" || isEnvCellId(p.objCellId) ||
        Math.abs(p.z-pose.z) > 2 || distance(pose,p) <= 4) return;
    only = p;
  }
  return only;
}

// After death the common level-eight residents fell below the travel
// filter while the next tier was still unsafe. A long dry walk does
// not restore vitae. Allow one nearby, familiar passive target with
// a clear approach and leave travel, supplies and peer hunts alone.
export function recoveryContact(c,pose,live) {
  const {memory:m,stats,goal,bot,health,now}=c,level=stats.level;
  if (!(health?.vitae?.multiplier>=.9499 && health.vitae.multiplier<1 && level>=10 &&
        now-m.metrics.lastXpMs>=120000 && now>=m.danger?.until &&
        stats.vitals[1].current>=.9*stats.vitals[1].max &&
        stats.vitals[3].current>=.65*stats.vitals[3].max && c.pack()?.kitUses>=3 &&
        bot.combat.underAttack?.()===false && (bot.host.nearbyRangeM>=32 || bot.host.nearbyRangeM===0)) ||
      !m.quests.earlyExit || m.pending || m.assignment || m.recoveringSince!=null ||
      m.withdrawing || m.fatigue || m.dungeons?.open || m.prospects?.open || m.research?.pair ||
      m.roaming?.departing || m.burdenHold || m.exploreUntil>now ||
      goal && (!scout(goal) || goal.avoidLevel || goal.escape || goal.journey || goal.dungeon) ||
      !pose?.objCellId || (pose.objCellId&65535)>64 || pose.cellResolved===false) return;
  const levels=c.research.creatureLevels;
  let only;
  for (const p of live) {
    const d=distance(pose,p);
    if (["door","portal","vendor"].includes(p.kind) && d<=12) return;
    if (p.kind!=="creature" || d>32) continue;
    if (awareness(p,levels)!==0 || levels[p.wcid]>=.6*level) return;
    if (d>12) continue;
    const row=m.yields?.[p.wcid];
    if (only || !(levels[p.wcid]>=.5*level && row?.n>=3 && row.sum>0) ||
        isEnvCellId(p.objCellId) || Math.abs(p.z-pose.z)>2) return;
    only=p;
  }
  return only;
}

export function fieldStranded(m, pose, live, hp, underAttack) {
  // The refresh can confirm that a bystander 23 m down the slope is
  // still there. A healthy, unattacked traveller with a known way home
  // can use the same clearance after five minutes without progress.
  const home=m.returnPoint;
  const safe=underAttack===false && hp?.current>=.9*hp?.max && home?.objCellId &&
    !isEnvCellId(home.objCellId) && m.elapsed>=home.at && m.elapsed-home.at<7200000 &&
    m.elapsed-m.lastRefresh>=30000 && m.elapsed-m.lastRefresh<900000 && pose?.objCellId &&
    distance(pose,home)>96;
  return underAttack!==true && !(m.recallAfter > m.elapsed) &&
    pinned(m,pose,live,hp,300000,180000,4,safe ? 18 : 24);
}

// A recent dungeon return may prevent recall for 15 minutes. It says
// nothing about whether a stationary client can refresh a stale scene.
export function stalledWalk(m, pose, live, hp, underAttack) {
  // Walking into an obstruction can drain the last few stamina points
  // on every attempted step. Do not let fatigue hide an otherwise
  // verified stall. The caller protects an actual rest and combat.
  // A distant bystander just outside normal acquisition range can
  // otherwise prevent every kind of recovery for an entire watch.
  const safe = underAttack === false && hp?.current >= .9 * hp?.max;
  // An actual rest is protected by the caller. Repeated failures to
  // reach a resting spot must not keep an otherwise stale scene alive.
  const walking=!m.fatigue?.dungeon || safe && m.elapsed-m.fatigue.start>=30000 &&
    Object.values(m.places).some(p=>p.at>=m.fatigue.start && p.outcome==="blocked");
  // Repeated planning without any leg produces no walk
  // failures. Require the same stationary history and a quiet scan for
  // a scene refresh. This cannot authorize a recall.
  const miss=m.roaming?.unrouted;
  const empty=safe && !m.fatigue && !m.dungeons?.open && !m.prospects?.open &&
    miss?.count>=15 && miss.at-miss.start>=30000 && miss.at<=m.elapsed &&
    m.elapsed-miss.at<=5000 && miss.pose && pose && distance(miss.pose,pose)<=1;
  return walking && underAttack !== true &&
    pinned(m,pose,live,hp,120000,90000,empty ? 0:3,safe ? 18 : 24);
}

// The same distant Crimini Thrungus survived four ordinary acquisition
// scans while twelve different walks failed. Only a local scene refresh
// may use this exception. The larger recall clearance stays in force.
export function stalledBystander(c,pose,live,scans) {
  const {memory:m,stats,now,bot:{combat,host},goal}=c;
  const hp=stats.vitals[1], st=stats.vitals[3], [a,b]=scans;
  if (!b || !(b.at-a.at>=60000 && b.at-a.at<=180000 && now-b.at>=6000 && now-b.at<=90000) ||
      !a.guid || a.guid!==b.guid || !a.wcid || a.wcid!==b.wcid ||
      combat.locked || combat.underAttack?.()!==false || !(host.nearbyRangeM===0 || host.nearbyRangeM>=48) ||
      m.prospects?.open || m.dungeons?.open || m.fatigue || m.supplyRest || m.burdenHold || m.magicSwap ||
      m.danger?.until>now || m.injury?.at>now-60000 ||
      !field(goal) || goal.retreat || goal.journey || goal.dungeon || goal.conserve ||
      !(hp?.current===hp?.max && st?.max>0 && st.current>=.98*st.max) ||
      !still(m,pose,hp,180000,150000,3)) return false;
  const blocked=stalledContact(m,pose,goal,live,hp);
  if (!blocked || blocked.guid!==b.guid || blocked.wcid!==b.wcid || distance(pose,blocked)<8) return false;
  let count=0;
  for (const p of live) {
    if (p.kind!=="creature" || distance(pose,p)>48) continue;
    const level=c.research?.creatureLevels?.[p.wcid];
    if (++count>3 || !(level>0 && level<=.6*stats.level)) return false;
  }
  return count>0;
}

// Give a pinned outdoor walk one ordinary low jump before a refresh.
// Preserve the current movement owner. Require loaded, nearly level
// terrain ahead, clear of buildings, enemies and portals.
export function tryHop(c,pose,live,leg,walls) {
  const { bot:{host,combat},memory:m,stats,goal } = c;
  const st = stats.vitals[3];
  if (!c.research || !field(goal) || goal.dungeon || goal.journey || !leg?.lb || isEnvCellId(leg.lb) ||
      m.fatigue || m.burdenHold || m.hopAfter > c.now || !(st?.max > 0 && st.current >= Math.max(30,.3*st.max)) ||
      !pinned(m,pose,live,stats.vitals[1],60000,45000,2,18) || combat.locked || combat.underAttack?.() !== false ||
      live.some(p => ["portal","door","vendor"].includes(p.kind) && distance(pose,p) < 12) ||
      host.snap.combatMode !== 1 || host.TryGetPlayerPoseLive?.()?.isOnGround !== true ||
      host.s?.canJumpNow?.() !== true || !host.Jump) return;
  const load = host.TryGetBurden?.();
  if (!Number.isFinite(load) || load >= 150) return;
  const [x,y] = point(pose), [a,b] = point({ ...leg, objCellId:leg.lb });
  const length = Math.hypot(a-x,b-y);
  if (!(length >= 2) || crossesWall(x,y,4*(a-x)/length,4*(b-y)/length,walls())) return;
  for (let d = 0; d <= 4; d++) {
    const z = host.s.terrainHeightAt?.(x+(a-x)*d/length,y+(b-y)*d/length);
    if (!Number.isFinite(z) || Math.abs(z - pose.z) > .65) return;
  }
  m.hopAfter = c.now + 300000;
  const sent = host.Jump(.25);
  c.emit("field-hop", { sent, stamina:st.current });
  return sent;
}

// An indoor walk pinned above the walkable floor is often perched on a
// static object or ledge. The ordinary MoveTo driver cannot step off a drop
// deeper than the player's 1.5 m step-down allowance. Try one bounded
// forward hop toward the next leg only after the same stop has been pinned.
export function indoorHop(c,pose,live,leg,floorZMax) {
  const { bot:{host,combat},memory:m,stats,goal } = c;
  const st = stats?.vitals?.[3];
  if (!c.research || !goal || goal.kind === "recover" || !pose || !leg ||
      !isEnvCellId(pose.objCellId) || !isEnvCellId(leg.lb) ||
      (pose.objCellId >>> 16) !== (leg.lb >>> 16) || leg.portal ||
      m.withdrawing || m.fatigue || m.burdenHold || m.pending || m.recoveringSince != null ||
      (m.hopAfter || 0) > c.now || !(st?.max > 0 && st.current >= Math.max(30,.3*st.max))) return;
  const floor=Number.isFinite(floorZMax) ? floorZMax : leg.z;
  if (!Number.isFinite(floor) || !Number.isFinite(leg.z)) return;
  const drop=pose.z-floor;
  if (!(drop>.75 && drop<=2.5) || pose.z-leg.z<=.75) return;
  if (combat?.locked || combat?.underAttack?.() !== false) return;
  if (host.snap?.combatMode !== 1 || host.CanJumpNow?.() === false || typeof host.Jump !== "function") return;
  if (live?.some(p => p.kind === "portal" && distance(pose,p) < 12)) return;
  const load=host.TryGetBurden?.();
  if (Number.isFinite(load) && load >= 150) return;
  const dx=worldX(leg.lb,leg.x)-worldX(pose.objCellId,pose.x);
  const dy=worldY(leg.lb,leg.y)-worldY(pose.objCellId,pose.y);
  if (Math.hypot(dx,dy) < 1) return;
  m.hopAfter=c.now+120000;
  return { headingDeg:((Math.atan2(dx,dy)*180/Math.PI)%360+360)%360,
    drop, power:.25, delayMs:250, holdShift:true };
}

// The random frontier rotates every decision. A wall can block several
// adjacent destination tiles even when the exact goal is on cooldown.
// Remember a direction only after an actual stall and a failed detour.
function heading([x,y], goal) {
  const [u,v] = point(goal), d = Math.hypot(u-x, v-y);
  if (d >= 6) return [(u-x)/d, (v-y)/d];
}

export function blockedScout(m, pose, goal, outcome) {
  if (!m.roaming || !pose?.objCellId || isEnvCellId(pose.objCellId) || !scout(goal) ||
      !goal.attempts || !["blocked","timeout"].includes(outcome)) return;
  const here = point(pose), unit = heading(here, goal);
  if (!unit) return;
  const recent = (m.roaming.barriers || []).filter(b => m.elapsed < b.until);
  // Sliding along an impassable terrain edge may leave the failed goal
  // almost parallel to it. For a stall right at a 24 m cell boundary,
  // also test a short stretch of that line. Don't generalize inland
  // obstacles or a corner where the blocked side is ambiguous.
  const axes = [0,1].filter(i => Math.abs(here[i] - Math.round(here[i] / 24) * 24) <= .5 &&
    Math.abs(point(goal)[i] - here[i]) > 2);
  const axis = axes.length === 1 ? axes[0] : undefined;
  m.roaming.barriers = [...recent.slice(-3), { here, unit, axis, z:pose.z, at:m.elapsed, until: m.elapsed + 75000 }];
}

// A failed scout can hand movement to a breadcrumb retreat. A nearby
// street or another floor of the same tower is not the same obstruction.
export function blockedScoutHere(m,pose) {
  const b=m.roaming?.barriers?.at(-1);
  return !!b && m.elapsed>=b.at && m.elapsed-b.at<=45000 &&
    Math.abs(pose.z-b.z)<=.75 && separation(point(pose),b.here)<=.75;
}

export function turnScout(options, m, pose) {
  const barriers = m.roaming?.barriers;
  if (!barriers?.length || !scout(options[0]) || !pose?.objCellId || isEnvCellId(pose.objCellId)) return options;
  const here = point(pose);
  const local = barriers.filter(b => m.elapsed < b.until && (b.z==null || Math.abs(b.z-pose.z)<=2) &&
    (separation(here,b.here) <= 14 ||
    (b.axis != null && Math.abs(here[b.axis] - b.here[b.axis]) <= 3 &&
      Math.abs(here[1-b.axis] - b.here[1-b.axis]) <= 36)));
  if (!local.length) return options;
  // Prefer the first equally eligible heading at least 75 degrees
  // from every obstruction. In a corner try the least similar one.
  const limit = Math.cos(75 * Math.PI / 180);
  let best = Infinity, next;
  for (const g of options) {
    if (!scout(g)) continue;
    const dir = heading(here, g);
    if (!dir) continue;
    const p = point(g);
    const similarity = Math.max(...local.map(({unit,axis,here: origin}) => {
      const score = dir[0]*unit[0] + dir[1]*unit[1];
      return axis != null && (p[axis] - origin[axis]) * Math.sign(unit[axis]) > 1 ? 2 + score : score;
    }));
    if (similarity < best) {
      best = similarity;
      next = g;
    }
    if (similarity <= limit) break;
  }
  if (!next || next === options[0]) return options;
  return [next, ...options.filter(g => g !== next)];
}

// At the edge of the wider hunting radius a second creature can draw
// the player away from the selected destination. When that drops the
// lock, navigation runs back into range. Require three actual new locks
// and no useful displacement, damage or target-health progress. Keep
// identities only on the live goal, never in the shared world model.
export function repeatedPull(goal, pose, target, now, hp, health, attacked) {
  if (!field(goal) || goal.kind !== "hunt" || goal.closeApproach) return;
  const metres = distance(pose, target);
  const prior = goal.pull;
  if (!target.guid || !(metres > 5) || attacked) {
    delete goal.pull;
    return;
  }
  if (!prior || prior.guid !== target.guid || now - prior.at > 12000 || distance(pose, prior.pose) > 5 ||
      hp < prior.hp || (health != null && prior.health != null && health < prior.health)) {
    goal.pull = { guid: target.guid, pose: { ...pose }, at: now, count: 1, hp, health };
    return;
  }
  prior.hp = hp;
  if (health != null) prior.health = health;
  if (++prior.count < 3) return;
  goal.closeApproach = true;
  delete goal.pull;
  return { elapsedMs: now - prior.at, metres, displacement: distance(pose, prior.pose),
    selected: goal.guid ? goal.guid === target.guid : undefined };
}

// Shrink only the acquisition perimeter. The VT layer still owns target
// eligibility, lock hysteresis, and the mechanics of an ongoing encounter.
export function fieldRange(normal, pose, goal, roaming, withdrawing = false, depleted = false) {
  if (isEnvCellId(pose?.objCellId)) return Math.min(normal, 3.5);
  if (withdrawing || roaming?.departing || depleted) return Math.min(normal, 4);
  if (!goal) return Math.min(normal, 12);
  if (goal.kind === "hunt" && pose && distance(pose, goal) <= 12) return Math.min(normal, 12);
  return Math.min(normal, 5);
}

// A sale trip chosen before a sudden health loss has no higher priority
// than a new one. Keep the counter in reach or an actual supply lead.
export function abandonOnWithdrawal(goal, pose) {
  if (!goal || goal.retreat) return false;
  if (goal.kind === "shop") {
    const d = distance(pose, goal);
    return d > 5 && !(d <= 180 && (goal.supplier || healer(goal)));
  }
  return ["hunt", "revisit", "retrace", "scout"].includes(goal.kind);
}

// At very low health even a familiar easy hunt can end the outing. Keep
// close interactions and nearby resupply available, then favor a heading
// that clears the current group without running into the next one.
export function retreatOptions(options, pose, live, m) {
  const close = options.filter(g => !field(g) && g.kind !== "hunt" && g.kind !== "recover" && g.distance <= 5);
  const supplies = options.filter(g => g.kind === "shop" && g.distance > 5 && g.distance <= 180 && (g.supplier || healer(g)));
  const threats = live.filter(p => p.kind === "creature" && !isEnvCellId(p.objCellId)).map(point);
  const [x, y] = point(pose);
  const scouts = options.filter(g => field(g) && g.kind === "scout" && !isEnvCellId(g.objCellId));
  const safety = new Map();
  for (const g of scouts) {
    const [a, b] = point(g);
    let clearance = 48;
    for (const p of threats) {
      for (const f of [.25, .5, .75, 1])
        clearance = Math.min(clearance, separation(p, [x + (a-x)*f, y + (b-y)*f]));
    }
    safety.set(g, clearance);
  }
  // A rest can score poorly for earning no XP. Below the emergency
  // threshold keep a verified quiet stop ahead of a speculative walk.
  const rest = options.filter(g => g.kind === "recover" && (g.critical || !g.test?.parked));
  scouts.sort((a,b) => safety.get(b) - safety.get(a));
  const priority = rest.some(g => g.critical) ? [...rest, ...close, ...supplies] : [...close, ...supplies, ...rest];
  if (m && !priority.length && scouts.length > 1) {
    // A failed turn should not redirect the character into a group.
    // Only compare paths with almost the same minimum clearance.
    const best = safety.get(scouts[0]);
    const minimum = best < 12 ? best : Math.max(best * .9, best - 3);
    const safe = scouts.filter(g => safety.get(g) >= minimum);
    // A 48 m leg back into the last cluster can appear entirely clear
    // as soon as that cluster leaves the scan. Break close safety ties
    // using recent sightings and the path actually walked.
    if ((m.withdrawalOrigin || m.fatigue) && safe.length > 1) {
      const recent = Object.values(m.seen || {}).filter(p => p.kind === "creature" &&
        m.elapsed - p.at <= 30000 && !isEnvCellId(p.objCellId)).map(point);
      const past = (m.roaming?.recent || []).filter(p => m.elapsed - p.at <= 60000);
      const merit = new Map();
      for (const g of safe) {
        const to = point(g);
        const gap = Math.min(60,...recent.map(p => separation(to,p)),...threats.map(p => separation(to,p)));
        const novelty = Math.min(48,...past.map(p => separation(to,p.xy)));
        merit.set(g,gap + .25 * novelty);
      }
      safe.sort((a,b) => merit.get(b) - merit.get(a));
    }
    const [next] = turnScout(safe, m, pose);
    if (next && next !== scouts[0]) return [{ ...next, turned: next !== safe[0],
      clearance: safe[0] !== scouts[0] }, ...scouts.filter(g => g !== next)];
  }
  return [...priority, ...scouts];
}

export function observeRoaming(m, pose, ready, emit) {
  // A visit to a counter doesn't make the street outside unexplored.
  // Retain only sampled outdoor points, never a departure, barrier or
  // stuck walk. Death and teleport already clear the trail separately.
  const street=m.streetPose, recentStreet=m.roaming?.recent;
  if (isEnvCellId(pose?.objCellId) && m.recoveringSince==null && recentStreet?.length &&
      street?.objCellId && !isEnvCellId(street.objCellId) && street.at<=m.elapsed &&
      m.elapsed-street.at<600000 && distance(street,pose)<48) {
    if (!m.roaming.inside) m.roaming={inside:true,path:[],
      recent:recentStreet.filter(p=>street.at-p.at>8000)};
    return;
  }
  if (!pose?.objCellId || isEnvCellId(pose.objCellId) || m.recoveringSince != null) {
    delete m.roaming;
    return;
  }
  const s = m.roaming ??= { path: [] }, now = m.elapsed, here = point(pose);
  if (s.inside) delete s.inside;
  // Sampling the same quiet healing stop every five seconds turned a
  // single visit into a departure as soon as the pilot regained HP.
  // Keep earlier headings, but start a fresh walk after this rest.
  const rest = m.supplyRest;
  if (!s.departing && (m.fatigue?.supplier || m.withdrawing && rest?.until > now && rest.settled &&
      distance(rest.settled, pose) <= 2)) {
    s.path = [];
    return;
  }
  // The loop detector resets on separation. Preserve a second, bounded
  // history so that the next departure can see an earlier loop too.
  const recent = s.recent ??= [...s.path];
  if (!recent.length || now - recent.at(-1).at >= 5000) {
    recent.push({ at: now, xy: here });
    while (now - recent[0].at > 600000) recent.shift();
  }
  if (s.departing) {
    const metres = separation(s.center, here);
    if (ready && metres < 144 && now - s.started < 90000) return;
    s.departing = false;
    s.avoidUntil = now + 150000;
    if (metres >= 144) s.cleared = { center: s.center, until: now + 300000 };
    const clearance = olderClearance(s, now, here);
    emit("departure-result", { metres, elapsedMs: now - s.started,
      priorPathM: Number.isFinite(clearance) ? clearance : undefined,
      outcome: metres >= 144 ? "separated" : ready ? "timeout" : "interrupted" });
    s.path = [];
  }
  if (s.path.length && now - s.path.at(-1).at < 5000) return;
  s.path.push({ at: now, xy: here });
  while (s.path.length > 36) s.path.shift();
  if (!ready || s.avoidUntil > now || s.path.length < 30) return;
  const old = s.path.slice(0, -12);
  const returns = old.filter(p => separation(p.xy, here) < 32).length;
  if (returns < 2) return;
  const center = [0,1].map(i => s.path.reduce((n,p) => n + p.xy[i], 0) / s.path.length);
  if (s.path.some(p => separation(center, p.xy) > 112)) return;
  Object.assign(s, { center, started: now, departing: true });
  emit("departure", { returns, seconds: (now - s.path[0].at) / 1000 });
}

function olderClearance(s, now, xy) {
  let nearest = Infinity;
  for (const p of s.recent || []) {
    const age = now - p.at;
    if (age >= 150000 && age <= 600000) nearest = Math.min(nearest, separation(p.xy, xy));
  }
  return nearest;
}

function preferRoute(options, next) {
  if (!next || next === options[0]) return options;
  return [{ ...next, avoidedPath: true }, ...options.filter(g => g !== next)];
}

// Test the line to a destination. An endpoint beyond a recently cleared
// loop can send the character directly back through its middle.
function crosses(from, to, center, radius = 96) {
  const dx = to[0] - from[0], dy = to[1] - from[1];
  const f = ((center[0] - from[0]) * dx + (center[1] - from[1]) * dy) / (dx * dx + dy * dy);
  if (!(f > 0)) return false;
  return separation([from[0] + Math.min(f, 1) * dx, from[1] + Math.min(f, 1) * dy], center) < radius;
}

// A single hunt leg has a 30 s deadline. A speculative spawn across
// more than one landblock can win the ranking when scouting is parked.
// Retain the original choices if there is no viable local heading.
function fieldLegs(options, m, pose, diverting) {
  if (!pose?.objCellId || isEnvCellId(pose.objCellId) || !m.roaming) return options;
  const here = point(pose), cleared = m.roaming.cleared;
  const danger = m.withdrawalOrigin?.until > m.elapsed && point(m.withdrawalOrigin.pose);
  // Before contact, the pilot may have turned 48 m short of the
  // attackers. Don't curve straight back into them on the next scout.
  const threat = danger && m.withdrawalOrigin.threat && !m.assignment && point(m.withdrawalOrigin.threat);
  // A pair of individually successful scout legs can walk the same
  // ground in reverse every seven seconds. Don't wait for the larger
  // loop detector to fire when there is an unvisited heading.
  // A threat can leave the way in as the only safe way out. While
  // diverting, let saferHeading compare the reverse leg too. The
  // terrain, recent loss and withdrawal exclusions still apply.
  const recent = diverting ? [] : (m.roaming.recent || []).filter(p => m.elapsed-p.at >= 6000 &&
    m.elapsed-p.at < 55000 && separation(here,p.xy) > 18);
  const reason = g => {
    if (!field(g) || g.guid || g.distance <= 12 || !g.objCellId || isEnvCellId(g.objCellId)) return;
    if (danger) {
      if (threat && !g.journey && scout(g) && crosses(here,point(g),threat,96)) return "withdrawal";
      // A retrace follows actual corners, not a straight line to the
      // last reward. Spare a safe route passing around a danger zone.
      if (g.kind === "retrace" && g.trail?.length) {
        let from = here;
        for (let i = g.trail.length-2; i >= 0; i--) {
          const to = point(g.trail[i]);
          if (crosses(from,to,danger,48)) return "withdrawal";
          from = to;
        }
      } else if (crosses(here,point(g),danger,48)) return "withdrawal";
    }
    if (g.kind === "hunt" && g.distance > 192) return "long-hunt";
    // A 12 second turn around a camp can end at the same atlas lead.
    // Let a new sighting or a live target reopen it immediately.
    if (g.kind==="hunt" && !m.assignment && !m.prospects?.open) {
      const last=m.places?.[g.key];
      if (last?.divertedAt===last?.at && last?.outcome==="superseded" &&
          !(g.at>last.at) && last.at<=m.elapsed && m.elapsed-last.at<90000) return "diverted-hunt";
    }
    // Journey steering checks the last loss along the approach. A
    // remembered short hunt after arrival can cross the very same
    // group. Keep the live sightings and all walkable escape headings.
    if (g.kind==="hunt" && !m.assignment && !m.prospects?.open &&
        m.prospects?.losses?.some(p=>p.here && avoidLoss(p,m.elapsed) &&
          crosses(here,point(g),p.here))) return "recent-loss";
    if (scout(g) && !g.journey && recent.some(p => separation(p.xy,point(g)) < 24)) return "backtrack";
    if (cleared?.until > m.elapsed && g.kind !== "retrace" && crosses(here, point(g), cleared.center))
      return "recent-loop";
  };
  const passable = options.filter(g => !reason(g));
  if (passable.length === options.length || !passable.some(scout)) return options;
  if (passable[0] !== options[0]) passable[0] = { ...passable[0], diverted: reason(options[0]) };
  return passable;
}

// Prefer a fresh strip of ground before the larger loop detector fires.
// Never remove a way out or displace a live target, supply or test.
function freshScout(options,m,pose) {
  const first=options[0];
  // The lab ranks all exits from a loop as "depart". Compare within
  // that arm, including if all of its headings are parked.
  const arm=m.roaming?.departing ? "depart" : "scout";
  const eligible=g=>fieldStep(g) && !g.stallApproach && !g.comparison && !g.trophy &&
    (!g.test || g.test.name===arm) && g.test?.name===first.test?.name &&
    !!g.test?.parked===!!first.test?.parked;
  if (!eligible(first) || !pose?.objCellId || isEnvCellId(pose.objCellId) ||
      m.assignment || m.dungeons?.open || m.prospects?.open || m.research?.pair ||
      m.withdrawing || m.fatigue || m.danger?.until>m.elapsed || !m.roaming.recent?.length) return;
  const here=point(pose), cost=g=>trailOverlap(m.roaming.recent,m.elapsed,here,point(g));
  const prior=cost(first);
  // A gap in the old visit map can score as new even when the walk
  // to it covers a familiar street. Break close ties on full steps
  // only, and never trade a fresh recent path for an older discovery.
  if (prior<10) {
    if (!m.visits || first.distance<36) return;
    const unexplored=g=>{
      const [x,y]=point(g);
      return !m.visits[outdoorTile(x,y)] &&
        !m.visits[outdoorTile((here[0]+x)/2,(here[1]+y)/2)];
    };
    if (unexplored(first)) return;
    return options.find(g=>g!==first && eligible(g) && g.distance>=36 &&
      g.score>=first.score-12 && unexplored(g) && cost(g)<=prior);
  }
  let best, gain=0;
  for (const g of options.slice(1)) {
    if (!eligible(g) || g.score<first.score-36) continue;
    const saved=prior-cost(g), value=saved+(g.score-first.score);
    if (saved>=10 && value>gain) { best=g; gain=value; }
  }
  return best;
}

export function roamOptions(options, m, pose, diverting=false) {
  options = fieldLegs(options, m, pose, diverting);
  const s = m.roaming;
  if (!options.length || !s) return options;
  if (!s.departing && !diverting) options=preferRoute(options,freshScout(options,m,pose));
  if (!s.departing && !(s.avoidUntil > m.elapsed)) return options;
  // Do not displace urgent work, handoffs or an accepted assignment.
  const priority = g => !field(g) && (g.kind !== "shop" || g.priority >= 100 || g.distance < 5);
  // A nearby live encounter can still be used. Old spawn estimates,
  // past kills and the last-XP trail cannot pull us straight back.
  const away = options.filter(g => !field(g) || separation(s.center, point(g)) >= 112 ||
    (g.guid && g.distance <= 12));
  // The exit path is computed later. In Yaraq a single upstairs
  // scrivener had no usable entrance and hid every walking direction
  // for both the departure and its cooldown. Keep the shops first.
  const leaving=s.departing && !priority(options[0]);
  const shopsOnly=!leaving && away.length && away.every(g=>g.kind==="shop");
  if (shopsOnly || leaving) {
    const outward = options.filter(scout);
    const reserve = choices => shopsOnly ? [...away,...choices] : choices;
    const value = g => {
      const p = point(g);
      const novelty = s.path?.length ? Math.min(...s.path.map(r => separation(r.xy, p))) : 0;
      return separation(s.center, p) + .6 * novelty + .3 * g.score;
    };
    if (outward.length) {
      outward.sort((a,b) => value(b) - value(a));
      const first = outward[0];
      const prior = olderClearance(s, m.elapsed, point(first));
      const radius = separation(s.center, point(first));
      // The older loop check starts at 150 s. The way out can still
      // run right back along the approach from the last two minutes.
      if (prior >= 48) {
        const next=!diverting && freshScout(outward.filter(g=>
          separation(s.center,point(g))>=radius-12 && value(g)>=value(first)-24 &&
          olderClearance(s,m.elapsed,point(g))>=48),m,pose);
        return reserve(preferRoute(outward,next));
      }
      // Prefer a comparably useful outward step. Never trade a full
      // step of separation for a detour away from the older trail.
      const next = outward.find(g => value(g) >= value(first) - 36 &&
        separation(s.center, point(g)) >= radius - 24 &&
        olderClearance(s, m.elapsed, point(g)) >= prior + 24);
      return reserve(preferRoute(outward, next));
    }
  }
  if (!away.length || !pose || !field(away[0]) || away[0].distance <= 12) return away.length ? away : options;
  const first = away[0], prior = olderClearance(s, m.elapsed, point(first));
  if (prior >= 48 || prior + 12 >= olderClearance(s, m.elapsed, point(pose))) return away;
  const next = away.find(g => field(g) && g.distance <= 120 && g.score >= first.score - 16 &&
    olderClearance(s, m.elapsed, point(g)) >= prior + 12);
  return preferRoute(away, next);
}
