// The local ACE simulation gives lower regeneration while running or in
// combat. Try a break at an already clear endpoint, never walk to a saved
// resting spot. The sheet and nearby scan decide whether to continue.
import { distance } from "./trail.js";
import { isEnvCellId, worldXY } from "../nav_frame.js";
import { exhausted, staminaFraction, supplyBusy } from "./provision.js";
import { blockedScoutHere } from "./roaming.js";
import { postureStudy } from "./posture.js";
import { staminaBreak } from "./readiness.js";
import { assignedQuarry, encounterReview, hazardDistance } from "./prospect.js";
import { awareness } from "./awareness.js";

const key = "recover::field";
const staminaKey = "recover::stamina";

// Combat or a kit can interrupt a sidestep and reset the router's
// anchor without any displacement. Keep one observation on the
// actual scout until the first movement or a change of goal.
export function blockedEscape(c,pose) {
  const {goal:g,memory:m,stats,now,bot}=c;
  const step=g?.escapeStep;
  if (!step) return;
  const hp=stats.vitals[1];
  if (!(step.at<=now && now-step.at<=30000 && hp?.current>0 && hp.max===step.max &&
      (pose?.objCellId&65535)>=1 && (pose.objCellId&65535)<=64 && pose.cellResolved!==false &&
      distance(step.pose,pose)<=1.5)) {
    delete g.escapeStep;
    return;
  }
  if (g.kind!=="scout" || !(g.retreat || g.conserve) || !g.attempts || !g.detour ||
      g.dungeon || g.quest || g.search || g.investigation || g.nest || !(distance(pose,g)>6) ||
      !(m.fatigue || m.withdrawing) || m.recoveringSince!=null || m.pending || m.dungeons?.open ||
      bot.combat.locked || bot.host.snap?.busy || supplyBusy(c) || now-step.at<3000 ||
      !(hp.current<=.65*hp.max && step.hp-hp.current>=.05*hp.max &&
        (hp.current<=.35*hp.max || staminaFraction(stats)<=.12))) return;
  return {elapsedMs:now-step.at,lost:step.hp-hp.current};
}

// A refill between hits can hide the cost of standing still. Keep both
// the net drop and the sum of observed losses for one continuous stop.
function trackDamage(hold,pose,hp,now,gapMs=5000) {
  if (!hold || now<hold.last || now-hold.last>gapMs || distance(hold.pose,pose)>.75 || hold.max!==hp.max)
    hold={ at:now, pose:{...pose}, max:hp.max, peak:hp.current, previous:hp.current, hits:0, damage:0 };
  hold.last=now;
  if (hp.current<hold.previous) {
    hold.hits++;
    hold.damage+=hold.previous-hp.current;
    hold.hit=now;
  }
  hold.previous=hp.current;
  hold.peak=Math.max(hold.peak,hp.current);
  return hold;
}

function fieldFoes(host,pose,live,range=15) {
  if (!(host?.nearbyRangeM>=Math.max(18,range) || host?.nearbyRangeM===0) || !Array.isArray(live) ||
      live.some(p=>["door","portal","vendor"].includes(p.kind) && distance(pose,p)<12)) return [];
  return live.filter(p=>p.kind==="creature" && p.guid && (p.objCellId&65535)>0 &&
    (p.objCellId&65535)<=64 && Math.abs(p.z-pose.z)<=3 && distance(pose,p)<=range);
}

function loneCaster(c,foes) {
  const p=foes.length===1 && foes[0];
  if (!p || p.guid!==c.bot.combat.locked || c.bot.combat.underAttack?.()!==true) return;
  const fact=c.facts?.get(p.wcid);
  if (fact?.behavior==="Caster" && fact.name===p.name && fact.level>=.8*c.stats.level &&
      fact.level===c.research?.creatureLevels?.[p.wcid]) return p.guid;
}

// Mixed groups can empty a stamina bar while the lock is on the
// weakest resident. A fresh attack and four distinct close contacts
// are required both at withdrawal and before releasing the lock.
function pressed(c,pose,foes) {
  const levels=c.research?.creatureLevels,combat=c.bot.combat;
  if (!levels || !(c.stats?.level>=10) || !combat.locked || combat.underAttack?.()!==true) return false;
  const close=foes.filter(p=>levels[p.wcid]>0 && distance(pose,p)<=12);
  return new Set(close.map(p=>p.guid)).size>=4 && close.some(p=>p.guid===combat.locked) &&
    close.some(p=>levels[p.wcid]>=.6*c.stats.level);
}

// The landing outside Banderling Camp cost more than half a health
// bar while stamina was still high. Count distinct stronger attackers
// within reach again before giving up a melee lock.
function overrun(c,pose,foes) {
  if (!pressed(c,pose,foes)) return false;
  const high=foes.filter(p=>c.research.creatureLevels[p.wcid]>1.2*c.stats.level && distance(pose,p)<=12);
  return new Set(high.map(p=>p.guid)).size>=4;
}

// A kit can restore the entire HP bar while a group of weak attackers
// drains the stamina needed to use the next one. At the handoff between
// fights there may be no lock. This starts a walk, never a cancellation.
function drainingPack(c,pose,foes) {
  const levels=c.research?.creatureLevels;
  if (!levels || !(c.stats.level>=10) || c.bot.combat.underAttack?.()!==true) return false;
  const close=new Map();
  for (const p of foes) if (distance(pose,p)<=12) close.set(p.guid,levels[p.wcid]);
  if (close.size<4) return false;
  const known=[...close.values()];
  return known.every(level=>level>0) && known.filter(level=>level<.8*c.stats.level).length>known.length/2;
}

// A Goldenback stood just outside the scout scan while the same spot
// blocked three exits. Permit a short defence against the identified
// attacker in reach. An ordinary patrol never gains extra pull range.
export function blockedPeer(c,pose,live) {
  const {memory:m,bot,now,stats,goal}=c;
  if (!pose?.objCellId || !blockedScoutHere(m,pose) || isEnvCellId(pose.objCellId) ||
      !m.quests.earlyExit || m.assignment || m.pending || m.withdrawing || m.danger?.until>now ||
      m.prospects?.open || m.dungeons?.open || m.research?.pair || m.recoveringSince!=null ||
      m.fatigue && !m.fatigue.supplier || goal && (goal.kind!=="scout" || goal.quest ||
        goal.investigation || goal.nest || goal.search) || c.urgentHeal || c.killPending ||
      bot.combat.locked || bot.combat.underAttack?.()!==true || m.armor?.bare!==0) return;
  const hp=stats.vitals[1];
  if (!(stats.level>=10 && hp.current>=.8*hp.max && staminaFraction(stats)>=.25 &&
      c.kitUses>=12 && bot.host.TryGetBurden?.()<=100)) return;
  const foes=fieldFoes(bot.host,pose,live);
  if (foes.length!==1) return;
  const [p]=foes,level=c.research?.creatureLevels?.[p.wcid];
  if (p.name && level>=.8*stats.level && level<=Math.min(1.2*stats.level,stats.level+2) &&
      Math.abs(p.z-pose.z)<=2 && distance(pose,p)<=8 && bot.combat.recentAttacker?.(p.name)===true)
    return p;
}

// A lone ranged attacker can drain stamina while staying just outside
// the four metre recovery scan. Check the live group before and again
// after releasing a motionless retreat, with no general range increase.
export function fatigueAttacker(c,pose,live) {
  const {memory:m,bot,now,stats}=c,run=m.fatigue,hp=stats.vitals[1],st=stats.vitals[3];
  if (!run?.early || run.quota || run.dungeon || run.surface || run.supplier || m.assignment ||
      m.pending || m.withdrawing || m.danger?.until>now || m.prospects?.open || m.dungeons?.open ||
      !pose?.objCellId || isEnvCellId(pose.objCellId) || !blockedScoutHere(m,pose) ||
      !(hp.current>=.8*hp.max && st.current>=.1*st.max && st.current<=.3*st.max &&
        c.kitUses>=6 && bot.combat.underAttack?.()===true)) return;
  const foes=fieldFoes(bot.host,pose,live);
  if (foes.length!==1) return;
  const [p]=foes, level=c.research?.creatureLevels?.[p.wcid];
  if (p.name && level>0 && level<=.6*stats.level && Math.abs(p.z-pose.z)<=2 &&
      distance(pose,p)<=6 && bot.combat.recentAttacker?.(p.name)===true) return p;
}

// A fatigue walk can wait on an old corpse OPEN for twenty seconds.
// A failed scout can wait a minute on a stationary breadcrumb retreat.
// Release only that owner after observed losses, leaving the usual
// planner, combat and recall gates to decide what to do next.
export function fieldRelease(c) {
  const { bot, memory:m } = c, { host, kernel, combat, loot, unwedge } = bot;
  let hold, chase, warning, after=0;
  return (pose,eligible,live,watchJourney=false,kitless=false) => {
    const hp=c.stats?.vitals?.[1], now=c.now, cell=pose?.objCellId & 0xffff;
    // A tired character chased a level-eight scout for 44 seconds as
    // a second group exhausted nine kit charges and all its stamina.
    // Healing can resume the same lock. Retain the damage and time on
    // that target across heals, but only release during actual combat.
    const id=combat.locked, st=c.stats?.vitals?.[3];
    const origin=m.withdrawalOrigin;
    const peer=m.withdrawing && origin?.peerAt<=now && now-origin.peerAt<=(origin.crowd ? 20000:10000) &&
      origin.pose && distance(origin.pose,pose)<=12;
    if (!(eligible || watchJourney) || !id || !m.quests.earlyExit || cell<1 || cell>64 ||
        pose.cellResolved===false || m.assignment || m.recoveringSince!=null ||
        !(hp?.current>0 && st?.current>=0 && st.max>0) || m.withdrawing && !kitless && !peer || now<after) {
      chase=undefined;
    } else {
      if (id!==chase?.id || now<chase.last || now-chase.last>5000 ||
          chase.max!==hp.max || chase.kills!==combat.kills)
        chase={id,at:now,max:hp.max,prev:hp.current,stamina:st.current,kills:combat.kills,
          uses:c.kitUses,damage:0,hits:0};
      chase.last=now;
      if (hp.current<chase.prev) {
        chase.hits++;
        chase.damage+=chase.prev-hp.current;
        chase.hit=now;
      }
      chase.prev=hp.current;
      const elapsedMs=now-chase.at;
      // The warning can end a journey. Retain this lock's observations
      // across that handoff, leaving the active journey in control.
      // A peer in a crowd took 49 HP in 13 s despite an intervening
      // heal. Waiting 18 s for a low-tier target missed that retreat.
      const drained=chase.stamina-st.current;
      const severe=elapsedMs>=10000 && hp.current<=.35*hp.max && drained>=.2*st.max;
      const prolonged=elapsedMs>=18000 && drained>=.3*st.max;
      // With no healing kit, HP can run out well before stamina.
      // Observe the existing withdrawal order and require a sustained
      // loss on this very lock. A quiet recovery isn't a combat alarm.
      const critical=kitless && m.withdrawing && m.withdrawalOrigin?.pose && !m.supplyRest &&
        hp.current<=.32*hp.max && elapsedMs>=10000 && now-chase.hit<=2500;
      // A kit can absorb the first burst and spend the last stamina
      // at the same time. Keep observing that lock across the heal.
      // A kit can finish just as melee switches to the second attacker.
      // Keep the burst for this withdrawal only. The current lock and a
      // second member of that same group must still be in melee range.
      if (peer && origin.pair && warning?.origin!==origin && hp.current<.45*hp.max &&
          chase.hits>=2 && chase.damage>=.5*hp.max && now-chase.hit<=2500 &&
          c.kitUses>0 && combat.underAttack?.()===true) {
        const foes=fieldFoes(host,pose,live);
        if (overmatchedPair(c,pose,foes)) warning={...chase,origin,recorded:now,
          low:hp.current,uses:c.kitUses,ids:new Set(foes.map(p=>p.guid))};
      }
      const afterKit=peer && origin===warning?.origin && now>=warning.recorded && now-warning.recorded<=5000 &&
        combat.kills===warning.kills && c.kitUses>=0 && c.kitUses<warning.uses &&
        hp.max===warning.max && hp.current>warning.low && combat.underAttack?.()===true;
      const burst=afterKit || peer && elapsedMs>=6000 && chase.damage>=.5*hp.max && hp.current<=.8*hp.max;
      const caster=peer && origin.caster===id && elapsedMs>=10000 && chase.hits>=2 &&
        chase.damage>=.35*hp.max && now-chase.hit<=5000 && hp.current<=.8*hp.max &&
        st.current<=.4*st.max && c.kitUses>0 && chase.uses-c.kitUses>=3;
      // A kit refilled health in the middle of a 57 second lock. The
      // crowd and stamina loss persisted through that heal. Check both
      // again before yielding, including the current target's HP below.
      const drainingGroup=peer && origin.crowd && elapsedMs>=10000 && chase.hits>=2 &&
        chase.damage>=.15*hp.max && now-chase.hit<=6000 && st.current<=.3*st.max &&
        drained>=.15*st.max && c.health?.load?.percent>100;
      const surrounded=peer && origin.crowd && elapsedMs>=2500 && chase.hits>=2 &&
        chase.damage>=.2*hp.max && hp.current<=.8*hp.max && now-chase.hit<=2500 &&
        overrun(c,pose,fieldFoes(host,pose,live));
      const early=surrounded || peer && origin.crowd && elapsedMs>=3000 && chase.hits>=2 &&
        chase.damage>=.15*hp.max && hp.current<=.8*hp.max && st.current<=.4*st.max &&
        now-chase.hit<=2500 || drainingGroup;
      const run=critical || burst || early || caster ? origin:m.fatigue;
      const empty=!m.withdrawing && run && !run.dungeon && !run.surface && !run.supplier &&
        (run.early || now-run.start>=15000) && elapsedMs>=6000 &&
        st.current<=.08*st.max && drained>=.08*st.max && hp.current<=.85*hp.max;
      const tired=!m.withdrawing && run?.early && !run.dungeon && !run.surface && !run.supplier &&
        (prolonged || severe) && hp.current<=.8*hp.max && st.current<=.35*st.max;
      const sustained=(critical || tired || empty || burst) && chase.hits>=3 &&
        now-chase.hit<=5000 && chase.damage>=(empty ? .4:.5)*hp.max;
      if (eligible && (sustained || early || caster || afterKit) && !run.released &&
          kernel.action==="Combat" &&
          !m.pending && !c.killPending && !loot?.pendingItem && !loot?.reservePickup &&
          !host.snap?.busy && !host.snap?.castBusy && !supplyBusy(c)) {
        const foes=fieldFoes(host,pose,live);
        const levels=c.research?.creatureLevels, target=foes.find(p=>p.guid===id);
        const extra=foes.some(p=>p.guid!==id && levels?.[p.wcid]>=.75*c.stats.level);
        // Rapid exhaustion can leave the pilot unable to outrun the group.
        // A long lock in a live crowd already cost half a health bar and
        // 30% of stamina. Leave while the stressed pilot can still run.
        const draining=tired && prolonged && run.stressed && !empty;
        const crowd=early ? pressed(c,pose,foes) :
          (critical || severe || empty || burst || draining) && new Set(foes.map(p=>p.guid)).size>=3;
        const pair=burst && origin.pair && overmatchedPair(c,pose,afterKit ?
          foes.filter(p=>warning.ids.has(p.guid)) : foes);
        const weak=target && !early && (prolonged || critical) && levels?.[target.wcid]<.8*c.stats.level && extra;
        const unsafe=peer && origin.caster ? caster && loneCaster(c,foes)===id :
          burst && origin.pair ? pair : crowd || weak;
        if (target && levels?.[target.wcid]>0 && unsafe && combat.yieldForRetreat?.(id)) {
          run.released=true;
          run.releasedAt=now;
          // A pilot yielded at 32/191 stamina but never made a
          // step before the next two locks. Keep the damage across
          // that handoff only for a stalled, draining crowd.
          if (drainingGroup && crowd && chase.damage>=.3*hp.max &&
              st.current<=.2*st.max && hp.current>=.75*hp.max &&
              distance(origin.pose,pose)<=.75)
            run.pinned={damage:chase.damage,stamina:st.current,foes:foes.map(p=>p.guid)};
          const loss=afterKit ? warning : chase;
          c.emit("field-release",{state:"Combat",elapsedMs:now-loss.at,damage:loss.damage,hp:hp.current,
            stamina:st.current,level:levels[target.wcid],hits:loss.hits,crowd:crowd || undefined,afterKit:afterKit || undefined,
            kitless:critical || undefined, exhausted:empty || undefined, peer:burst || undefined,caster:caster || undefined,
            draining:drainingGroup || draining && crowd || undefined,pair:pair || undefined,early:early || undefined});
          after=now+30000;
          chase=undefined;
        }
      }
    }
    const opening=kernel.action==="Loot" && loot?.state==="OPEN" && loot.corpse &&
      m.fatigue && !m.fatigue.dungeon && !m.fatigue.supplier;
    const retreating=kernel.action==="Unwedge" && unwedge?.state==="RETREAT";
    const lone=eligible && retreating && (blockedPeer(c,pose,live) || m.fatigue && fatigueAttacker(c,pose,live));
    const backing=retreating && (!m.fatigue || lone);
    const trip=watchJourney && backing && m.prospects?.open;
    const approaching=trip?.challenge && !trip.short && !trip.trial && trip.arrived==null &&
      trip.remaining>96 && trip.target>=.8*c.stats.level && trip.target<=c.stats.level;
    if (!(eligible || approaching) || now<after || !(opening || backing) || !m.quests.earlyExit ||
        cell<1 || cell>64 || pose.cellResolved===false || m.pending || m.assignment ||
        m.recoveringSince!=null || m.withdrawing || combat.locked || c.goal ||
        loot?.pendingItem || loot?.reservePickup || !(hp?.max>0 && hp.current>0) ||
        (backing && !blockedScoutHere(m,pose))) {
      hold=undefined;
      return;
    }
    const state=opening ? "OPEN" : "RETREAT", corpse=opening ? loot.corpse : undefined;
    if (hold && (state!==hold.state || corpse!==hold.corpse)) hold=undefined;
    // The journal can sample six seconds apart. Require two separate
    // drops even on that cadence. A single large hit is insufficient.
    hold=trackDamage(hold,pose,hp,now,6500);
    hold.state=state;
    hold.corpse=corpse;
    const elapsedMs=now-hold.at;
    // Evading while wedged behind a scout obstacle cost 26 stamina
    // without two HP hits. Only release to normal combat. Never use
    // this evidence alone to select a target or order a recall.
    let pinned;
    if (backing && hp.current>=.75*hp.max && (lone || st?.current>=.35*st?.max) && c.kitUses>=6 &&
        !c.killPending && !(m.danger?.until>now) && combat.underAttack?.()===true) {
      const foes=fieldFoes(host,pose,live);
      const melee=lone ? [lone] : foes.filter(p=>p.name && distance(pose,p)<=2.5 &&
        c.research?.creatureLevels?.[p.wcid]>0 && foes.filter(r=>r.name===p.name).length===1);
      const prev=hold.contact;
      const seen=prev && melee.find(p=>p.guid===prev.guid && p.wcid===prev.wcid && p.name===prev.name);
      if (!seen) {
        const next=melee.find(p=>combat.recentAttacker?.(p.name)===true);
        hold.contact=next && {guid:next.guid,wcid:next.wcid,name:next.name,at:now,stamina:st.current};
      } else if (now-prev.at>=6000 && prev.stamina-st.current>=2 && combat.recentAttacker?.(prev.name)===true)
        pinned={wcid:prev.wcid,contactMs:now-prev.at,staminaLoss:prev.stamina-st.current};
    } else delete hold.contact;
    if (elapsedMs<(opening ? 4500 : 12000) ||
        !(pinned || !lone && eligible && hold.hits>=2 && now-hold.hit<=8000) || supplyBusy(c) ||
        host.snap?.busy || host.snap?.castBusy || !(host.nearbyRangeM>=12 || host.nearbyRangeM===0) ||
        !Array.isArray(live) || live.some(p=>["door","portal","vendor"].includes(p.kind) && distance(pose,p)<12)) return;
    const floor=host.s?.terrainHeightAt?.(...worldXY(pose.objCellId,pose.x,pose.y));
    if (!Number.isFinite(floor) || !(Math.abs(pose.z-floor)<=.65)) return;
    if (opening) {
      if (!loot.yieldForRetreat?.(true)) return;
    } else {
      if (!unwedge.cancel("stationary under fire after a failed scout")) return;
      host.StopCompletely?.();
    }
    c.emit("field-release",{ state, elapsedMs, damage:hold.damage, hp:hp.current, ...pinned });
    after=now+30000;
    hold=undefined;
    if (lone) return {guid:lone.guid,until:now+4000};
  };
}

// A ranged creature can continue damaging an exhausted traveller that
// cannot take even the first step away. Track actual displacement and
// repeated loss. Quiet rest, ordinary fighting and a moving retreat are
// not reasons to spend the field recall or abandon the expedition.
export function trappedTraveller(c) {
  const m = c.memory;
  let hold;
  return (pose, eligible, kitless=false, live) => {
    const hp = c.stats?.vitals?.[1], now = c.now;
    const stamina=staminaFraction(c.stats);
    const urgent=kitless && c.stats?.level>=10 && stamina!=null;
    const fading=c.stats?.level>=10 && stamina!=null && stamina<=.25;
    const cooling=(m.rescueAfter ?? m.recallAfter)>now;
    // A potion can refill stamina through a failed escape. Keep the
    // damage observation while still pinned at the withdrawal origin.
    const origin=m.withdrawalOrigin;
    const supplied=eligible && !kitless && !cooling && c.stats?.level>=10 && stamina!=null && pose?.objCellId;
    const blocked=supplied && blockedScoutHere(m,pose);
    const stuck=supplied && (m.withdrawing || origin?.until>now) && origin?.pose &&
      distance(pose,origin.pose)<=.75;
    const prior=m.returnPoint?.rescuedAt;
    // A second stationary crossfire occurred twelve minutes after
    // a confirmed rescue. Allow just the last five minutes of that
    // particular delay, on a different walk far from the landing.
    const repeat=cooling && fading && Number.isFinite(prior) && prior>=0 && now-prior>=600000 && prior+900000===m.rescueAfter &&
      m.returnPoint.at>=prior && m.returnPoint.at<=prior+20000 && m.recallAfter===m.rescueAfter &&
      pose?.objCellId && !isEnvCellId(m.returnPoint.objCellId) && distance(m.returnPoint,pose)>=720;
    if (!eligible || !m.quests.earlyExit || m.pending || m.assignment || m.recoveringSince != null ||
        (cooling && !repeat) || m.cooldown.recall > now || !m.returnPoint?.objCellId ||
        !pose?.objCellId || isEnvCellId(pose.objCellId) || distance(m.returnPoint,pose) < 96 ||
        !(hp?.max > 0 && hp.current > 0) || (!urgent && !fading && !stuck && !blocked && !(stamina!=null && stamina <= .05)) ||
        c.goal?.quest || c.goal?.investigation || c.goal?.nest || c.goal?.search || c.goal?.kind === "recover") {
      hold = null;
      return;
    }
    hold=trackDamage(hold,pose,hp,now,6500);
    const kills=c.bot?.combat?.kills;
    if (kills>hold.kills) hold.killAt=now;
    hold.kills=kills;
    // A kitless traveller lost 33 HP while pinned in combat. Observe
    // those hits, then use the pause between locks if still stranded.
    // Do not interrupt an attack or trade to issue a recall.
    if (c.bot?.combat?.locked) return;
    // Sanamar lost 40 HP in a 101 s stationary fight. The last kit
    // had just been spent. Watch the body across the handoff from
    // corpse approach to breadcrumb retreat. Both can own movement
    // even when combat is free, and neither has made a step here.
    const {kernel,unwedge,loot,host}=c.bot || {};
    if (repeat) {
      if (kernel?.action==="Progression" && (!c.goal || c.goal.kind==="scout") &&
          now-hold.at>=15000 && hold.hits>=3 && now-hold.hit<=6000 &&
          hold.damage>=.35*hp.max && hp.current>=.4*hp.max &&
          !loot?.pendingItem && !loot?.reservePickup && !c.killPending && !supplyBusy(c) &&
          host?.RecallToLifestone && !host.snap?.busy && !host.snap?.castBusy)
        return {stalledMs:now-hold.at,lost:hold.peak-hp.current,damage:hold.damage,
          hp:hp.current,stamina:c.stats.vitals[3].current,repeatRescue:true};
      return;
    }
    // A wasp at 18 m drained kit charges for minutes while stamina
    // regenerated. Demand multiple failed walks at the same stop and a
    // single distant contact before spending a healthy scout's recall.
    const ranged=blocked && now-hold.at>=60000 && hp.current>=.7*hp.max &&
      m.metrics?.lastXpMs<=now-60000 && !m.fatigue?.supplier && !m.fatigue?.dungeon &&
      m.roaming.barriers.filter(p=>p.at>=hold.at && p.at<=now && p.until>now).length>=3;
    // A level 80 Fire Wisp held a level 26 scout in one spot through
    // six locks and multiple heals. Use the opening between fights,
    // only with a fresh attack from a much stronger group in reach.
    if ((stuck || ranged) && now-hold.at>=20000 && hold.hits>=3 && now-hold.hit<=6000 &&
        hold.damage>=.30*hp.max && hp.current>=.55*hp.max && m.metrics?.lastXpMs<=now-30000 &&
        (!c.goal || c.goal.kind==="scout") && !m.dungeons?.open && !m.prospects?.open &&
        pose.cellResolved!==false && m.returnPoint.at<=now && now-m.returnPoint.at<=7200000 &&
        !isEnvCellId(m.returnPoint.objCellId) && distance(m.returnPoint,pose)>=480 &&
        c.bot.combat.underAttack?.()===true && !loot?.pendingItem && !loot?.reservePickup &&
        !c.killPending && !supplyBusy(c) && host?.RecallToLifestone && !host.snap?.busy && !host.snap?.castBusy) {
      const foe=stuck && fieldFoes(host,pose,live).find(p=>distance(pose,p)<=6 &&
        c.research?.creatureLevels?.[p.wcid]>=1.5*c.stats.level);
      if (foe) return {stalledMs:now-hold.at,damage:hold.damage,hp:hp.current,
        stamina:c.stats.vitals[3].current,pinned:true,wcid:foe.wcid};
      if (ranged) {
        const group=fieldFoes(host,pose,live,24), p=group[0];
        if (group.length===1 && distance(pose,p)>12 && c.research?.creatureLevels?.[p.wcid]>=.8*c.stats.level)
          return {stalledMs:now-hold.at,damage:hold.damage,hp:hp.current,
            stamina:c.stats.vitals[3].current,pinned:true,blocked:true,wcid:p.wcid};
      }
    }
    // Give the first step a chance. If the same four or more
    // attackers still surround us, use the release window before
    // another lock drains the reserve. The recall still needs a
    // stationary wind-up and a fresh scan on every tick.
    const pin=origin?.pinned;
    if (Array.isArray(pin?.foes) && fading && !kitless && m.withdrawing && origin.crowd && origin.released &&
        now-origin.releasedAt>=750 && now-origin.releasedAt<=5500 && origin.peerAt<=origin.releasedAt &&
        now-origin.peerAt>=3000 && now-origin.peerAt<=25000 && origin.pose && distance(pose,origin.pose)<=.75 &&
        pin.damage>=.3*hp.max && hp.current>=.65*hp.max && stamina<=.2 &&
        c.stats.vitals[3].current<=pin.stamina+1 && c.health?.load?.percent>100 && c.kitUses>=6 &&
        (!c.goal || c.goal.kind==="scout" && c.goal.retreat) && pose.cellResolved!==false &&
        m.returnPoint.at<=now && now-m.returnPoint.at<=7200000 &&
        !isEnvCellId(m.returnPoint.objCellId) && distance(m.returnPoint,pose)>=480 &&
        c.bot.combat.underAttack?.()===true && !loot?.pendingItem && !loot?.reservePickup && !c.killPending &&
        !supplyBusy(c) && !host?.snap?.busy && !host?.snap?.castBusy && host?.RecallToLifestone &&
        (host.nearbyRangeM>=48 || host.nearbyRangeM===0)) {
      const levels=c.research?.creatureLevels;
      const close=fieldFoes(host,pose,live).filter(p=>pin.foes.includes(p.guid) &&
        levels?.[p.wcid]>0 && distance(pose,p)<=6);
      if (new Set(close.map(p=>p.guid)).size>=4 && close.some(p=>levels[p.wcid]>=.8*c.stats.level))
        return {stalledMs:now-origin.peerAt,damage:pin.damage,hp:hp.current,
          stamina:c.stats.vitals[3].current,pinned:true,crowd:true,remaining:close.length};
    }
    // A second kill at the same spot left a brief opening before the
    // next lock drained the last stamina. Observe actual loss through
    // healing. Keep checking the live group as we settle for recall.
    const run=m.fatigue, st=c.stats.vitals[3];
    if (fading && !kitless && run?.early && !run.dungeon && !run.surface && !run.supplier &&
        !m.withdrawing && (!c.goal || c.goal.kind==="scout" && c.goal.conserve) &&
        now-hold.killAt<=5500 && now-hold.at>=9000 && hold.hits>=3 && now-hold.hit<=6000 &&
        hold.damage>=.22*hp.max && hp.current>=.55*hp.max && stamina<=.18 &&
        run.before-st.current>=.08*st.max && !loot?.pendingItem && !loot?.reservePickup &&
        !supplyBusy(c) && !host?.snap?.busy && !host?.snap?.castBusy && host?.RecallToLifestone &&
        pose.cellResolved!==false) {
      const foes=new Set(fieldFoes(host,pose,live).map(p=>p.guid));
      foes.delete(c.bot.combat.lastKillGuid);
      if (foes.size>=3) return {stalledMs:now-hold.at,lost:hold.peak-hp.current,damage:hold.damage,
        hp:hp.current,stamina:st.current,pinned:true,remaining:foes.size};
    }
    const backing=kernel?.action==="Unwedge" && unwedge?.state==="RETREAT";
    const opening=kernel?.action==="Loot" && loot?.state==="APPROACH";
    if (urgent && hold.released==null && stamina<=.35 && now-hold.at>=20000 && hold.hits>=3 && now-hold.hit<=6000 &&
        hold.peak-hp.current>=.1*hp.max && hp.current>=.4*hp.max &&
        m.metrics?.lastXpMs<=now-15000 && !m.withdrawing && !m.fatigue && !c.goal &&
        !loot?.pendingItem && !loot?.reservePickup && !supplyBusy(c) &&
        !host?.snap?.busy && !host?.snap?.castBusy && (backing || opening) &&
        (host?.nearbyRangeM>=12 || host?.nearbyRangeM===0) && Array.isArray(live) &&
        !live.some(p=>["door","portal","vendor"].includes(p.kind) && distance(pose,p)<12)) {
      const state=backing ? "RETREAT" : "APPROACH";
      const floor=host?.s?.terrainHeightAt?.(...worldXY(pose.objCellId,pose.x,pose.y));
      if (pose.cellResolved!==false && Number.isFinite(floor) && Math.abs(pose.z-floor)<=.65 &&
          (backing ? unwedge.cancel("no movement or healing charges under fire") : loot.yieldForRetreat?.(true))) {
        if (backing) host.StopCompletely?.();
        if (backing) loot?.yieldForRetreat?.(false);
        hold.released=now;
        c.emit("field-release",{state,elapsedMs:now-hold.at,damage:hold.damage,hp:hp.current,kitless:true});
      }
    }
    if (urgent && now-hold.released<=5500 && !loot?.pendingItem && !loot?.reservePickup)
      return { stalledMs:now-hold.at, lost:hold.peak-hp.current, damage:hold.damage,
        hp:hp.current, stamina:c.stats.vitals[3].current, kitless:true, released:true };
    if (urgent && now-hold.at>=6000 && hold.hits>=2 && now-hold.hit<=5000 &&
        hp.current<=.52*hp.max && hold.peak-hp.current>=.2*hp.max)
      return { stalledMs:now-hold.at,lost:hold.peak-hp.current,hp:hp.current,
        stamina:c.stats.vitals[3].current,kitless:true };
    // In a ranged crossfire a travelling healer can spend a whole
    // kit standing still. Count the losses even if an intervening
    // charge temporarily filled the bar. Keep enough time to recall.
    if (fading && now-hold.at>=15000 && hold.hits>=3 && now-hold.hit<=6000 &&
        hold.damage>=.22*hp.max && hp.current>=.35*hp.max)
      return { stalledMs:now-hold.at, lost:hold.peak-hp.current, damage:hold.damage,
        hp:hp.current, stamina:c.stats.vitals[3].current };
    // Fresh regenerated the damage from a Kilif Zefir between shots
    // yet spent the last 50 stamina without moving. Still require three
    // failed scout headings at this stop and a current attack. Never
    // cancel a combat lock or issue an order during a retreat.
    hold.energy ??= st?.current;
    if (fading && stamina<=.15 && now-hold.at>=60000 && hp.current>=.7*hp.max && blockedScoutHere(m,pose) &&
        kernel?.action==="Progression" && (!c.goal || c.goal.kind==="scout") && !m.withdrawing &&
        !loot?.pendingItem && !loot?.reservePickup && !c.killPending && !supplyBusy(c) &&
        Object.entries(m.places || {}).filter(([key,p])=>key.startsWith("scout:") && p.outcome==="blocked" &&
          p.at>=hold.at && p.at<=now).length>=3) {
      const result={stalledMs:now-hold.at,lost:hold.peak-hp.current,damage:hold.damage,
        hp:hp.current,stamina:st.current,blocked:true};
      if (stamina<=.05 && hold.hits>=3 && now-hold.hit<=6000 && result.lost>=.06*hp.max) return result;
      if (!run?.supplier && !run?.dungeon && !run?.surface && !m.prospects?.open && !m.dungeons?.open &&
          m.returnPoint.at<=now && now-m.returnPoint.at<=7200000 && pose.cellResolved!==false &&
          !isEnvCellId(m.returnPoint.objCellId) && host?.RecallToLifestone && !host.snap?.busy && !host.snap?.castBusy &&
          c.bot.combat.underAttack?.()===true && hold.hits>=3 && now-hold.hit<=15000 &&
          (hold.energy-st.current>=.04*st.max || stamina<=.05) && m.metrics.lastXpMs<=now-45000) {
        const group=fieldFoes(host,pose,live), p=group[0], level=c.research?.creatureLevels?.[p?.wcid];
        if (group.length===1 && level>0 && level<.8*c.stats.level && distance(pose,p)>4)
          return {...result,pinned:true,wcid:p.wcid,staminaLoss:hold.energy-st.current};
      }
    }
    if (staminaFraction(c.stats)<=.05 && now-hold.at >= 20000 && hold.hits >= 2 && now-hold.hit <= 10000 &&
        hp.current <= hp.max*.7 && hold.peak-hp.current >= hp.max*.06)
      return { stalledMs:now-hold.at, lost:hold.peak-hp.current, hp:hp.current, stamina:c.stats.vitals[3].current };
  };
}

// A kit can hide incoming damage on the next reading. Track the cost
// of the whole encounter too. The first Redoubt run lost over half a
// stamina bar in 19 seconds, then lost 43 more seconds before recall.
export function dungeonRecovery(c, releaseEvent="dungeon-release") {
  const { bot, memory: m } = c;
  const readings = [];
  let wedge;
  function clear(pose, leaving) {
    if (m.pending) return;
    if (leaving) {
      const state = bot.loot?.yieldForRetreat?.(bot.kernel?.action === "Loot" && !bot.combat.locked);
      if (state) c.emit(releaseEvent, { state });
    }
    // A fighting character may be pinned *under* an attempted walk
    // back to an old breadcrumb. Release only that walk, never a cast,
    // a recall, a held transfer, or the combat lock itself.
    if (bot.unwedge?.state !== "RETREAT") {
      wedge = undefined;
      return;
    }
    const hp = c.stats.vitals[1].current;
    if (!wedge || distance(pose,wedge.pose) >= 1.5)
      wedge = { at: c.now, pose: { ...pose }, hp };
    if (!leaving && (c.now - wedge.at < 4000 || !(hp < wedge.hp || bot.combat.locked))) return;
    if (bot.unwedge.cancel("recovering in dungeon")) {
      bot.host.StopCompletely?.();
      c.emit(releaseEvent, { state:"RETREAT", elapsedMs:c.now-wedge.at, lost:wedge.hp-hp, leaving });
      wedge = undefined;
    }
  }
  function risk() {
    const hp = c.stats.vitals[1], stamina = staminaFraction(c.stats);
    const fraction = hp.current / hp.max;
    while (readings.length && c.now - readings[0].at > 20000) readings.shift();
    const drain = stamina == null ? 0 : Math.max(0,...readings.map(r => (r.stamina ?? 0) - stamina));
    const drop = Math.max(0,...readings.filter(r => c.now - r.at <= 10000).map(r => r.hp - fraction));
    if (!readings.length || c.now - readings.at(-1).at >= 500)
      readings.push({ at:c.now, hp:fraction, stamina });
    if (fraction < .5 || (fraction < .72 && drop >= .23)) return "withdrawal";
    if (drain >= .35 && stamina <= .5) return "stamina";
  }
  return { clear, risk };
}

// A hunter can enter an indoor nest on foot while following a field
// contract. There is no portal receipt and no dungeon trial in this case.
// Keep a separate, short-lived reserve check. Only arm on a live match
// in the same interior, never on the outdoor pair or map density alone.
export function interiorReserve(c) {
  const {bot,memory:m}=c;
  let visit;
  function check(pose,live) {
    check.ready=false;
    const block=pose?.objCellId>>>16, groups=c.research?.indoorGroups?.[block];
    const pairs=c.research?.indoorPairs?.[pose?.objCellId];
    const hp=c.stats?.vitals?.[1],st=c.stats?.vitals?.[3],level=c.stats?.level;
    if (!(groups?.length || pairs?.length) || !isEnvCellId(pose?.objCellId) || pose.cellResolved===false ||
        !m.quests.earlyExit || m.dungeons?.open || m.recoveringSince!=null ||
        !(level>=10 && hp?.current>0 && hp.max>0 && st?.max>0 && st.current>=0)) {
      visit=undefined;
      return;
    }
    if (visit && (visit.block!==block || visit.room && visit.room!==pose.objCellId ||
        c.now-visit.last>90000)) visit=undefined;
    const witness=live?.find(p=>p.kind==="creature" && p.guid && isEnvCellId(p.objCellId) &&
      p.objCellId>>>16===block && Math.abs(p.z-pose.z)<=4 && distance(pose,p)<=24 &&
      groups?.some(row=>row.level>=.8*level && row.wcid===p.wcid && row.name===p.name) &&
      (p.guid===bot.combat.locked || c.goal?.kind==="hunt" && p.wcid===c.goal.wcid ||
        m.assignment?.target===p.name && assignedQuarry(c,p.wcid)));
    // A chase can cross a building threshold while the pilot is
    // already low on stamina. Require an actual exit attempt, the
    // current attacker and a distinct second resident on this floor.
    const pair=!witness && c.goal?.kind==="leave" && !m.assignment && st.current<=.4*st.max &&
      bot.combat.locked && pairs?.find(row=>{
        if (row.level<.6*level) return false;
        const ids=new Set(live?.filter(p=>p.kind==="creature" && p.guid && p.objCellId===pose.objCellId &&
          p.cellResolved!==false && p.wcid===row.wcid && p.name===row.name &&
          Math.abs(p.z-pose.z)<=1.5 && distance(pose,p)<=18).map(p=>p.guid));
        return ids.has(bot.combat.locked) && ids.size>=2;
      });
    if (witness || pair) {
      if (!visit) {
        const row=pair || groups.find(r=>r.wcid===witness.wcid);
        visit={block,at:c.now,source:row.wcid,uses:c.pack()?.kitUses,stamina:st.current,
          room:pair ? pose.objCellId:undefined,
          recovery:dungeonRecovery(c,"interior-release")};
        c.emit("interior-contact",{lb:block,wcid:row.wcid,residents:row.n,level:row.level,
          room:visit.room,kitUses:visit.uses,hp:hp.current,stamina:st.current});
      }
      visit.last=c.now;
    }
    if (!visit || visit.expired) return;
    const risk=visit.recovery.risk(), uses=c.pack()?.kitUses;
    const spent=visit.uses-uses, drain=visit.stamina-st.current;
    const reason=risk || (st.current<=.5*st.max ? "stamina" :
      hp.current<=.72*hp.max ? "health" : Number.isFinite(uses) && uses<=3 ? "supplies" :
      spent>=2 && drain>=.25*st.max ? "reserve":undefined);
    if (!visit.reason && reason) {
      visit.reason=reason;
      visit.leave=c.now;
      c.emit("interior-reserve",{lb:block,wcid:visit.source,reason,hp:hp.current,stamina:st.current,
        kitUses:uses,elapsedMs:c.now-visit.at,combat:!!bot.combat.locked});
    }
    if (!visit.reason || m.pending || bot.loot?.pendingItem || bot.loot?.reservePickup?.sent ||
        m.cooldown.recall>c.now ||
        (m.rescueAfter ?? m.recallAfter)>c.now || !bot.host.RecallToLifestone ||
        !(m.returnPoint?.objCellId && !isEnvCellId(m.returnPoint.objCellId) &&
          distance(pose,m.returnPoint)>12)) return;
    if (c.now-visit.leave>60000) {
      visit.expired=true;
      return;
    }
    visit.recovery.clear(pose,true);
    // Combat may confirm a kill and select its next target on the
    // same tick. Suppress only that next selection while the return
    // is viable. The caller still requires an unlocked tick to recall.
    check.ready=true;
    if (bot.combat.locked) return;
    return {interior:block,reason:visit.reason,hp:hp.current,stamina:st.current,kitUses:uses};
  }
  return check;
}

function approachCrowd(c,pose,live) {
  const levels=c.research?.creatureLevels;
  if (!levels || !Array.isArray(live)) return false;
  const group=new Set(),peers=new Set();
  for (const p of live) {
    const cell=p.objCellId&65535;
    if (!(cell>=1 && cell<=64 && p.kind==="creature" && p.guid && levels[p.wcid]>0 &&
        Math.abs(p.z-pose.z)<=3 && distance(pose,p)<=15)) continue;
    group.add(p.guid);
    if (levels[p.wcid]>=.8*c.stats.level) peers.add(p.guid);
  }
  return group.size>=3 && peers.size>=2 && peers.has(c.bot.combat.locked);
}

// A hunt comparison can expire seconds before a pair closes in.
// Check both attackers again on the current scan before releasing.
function overmatchedPair(c,pose,live) {
  const levels=c.research?.creatureLevels, level=c.stats?.level;
  if (!levels || !(level>=10) || !Array.isArray(live)) return false;
  const high=new Set();
  for (const p of live) {
    const cell=p.objCellId&65535;
    if (p.kind==="creature" && p.guid && cell>=1 && cell<=64 &&
        levels[p.wcid]>Math.max(level+3,1.2*level) &&
        Math.abs(p.z-pose.z)<=3 && distance(p,pose)<=15) high.add(p.guid);
  }
  return high.size>=2 && high.has(c.bot.combat.locked);
}

// A level-50 wasp caught a level-25 runner at the end of an escape
// leg. A new combat lock stopped the next step at full HP. Preserve
// movement across headings while a much stronger attacker is close.
function pursuit(c,pose,live,escape,moving=false) {
  const {memory:m,bot,stats,goal}=c,levels=c.research?.creatureLevels;
  const continuingLevel=escape?.pursuer;
  const attacked=bot.combat.underAttack?.()===true;
  const hunt=m.prospects?.open;
  // A normal scout can meet the same group after the hunt ends.
  // Check the whole remaining segment. Its endpoint can lie beyond
  // the attackers, farther from them than our current position.
  // A stamina walk can outlast recovery by several seconds. Recheck
  // its remaining path only if this same leg saw recovery complete.
  const recovered=goal?.conserve && !m.fatigue && !(m.fatigueAfter>c.now) &&
    m.lastFatigue>=goal.start && m.lastFatigue<=c.now;
  const detour=!continuingLevel && goal?.kind==="scout" && !goal.dungeon && !goal.stallApproach &&
    !goal.retreat && (!goal.conserve || recovered) && goal.start<=c.now && c.now-goal.start<=12000 &&
    (!hunt && !goal.journey || hunt?.challenge && goal.journey && goal.journey===hunt.key &&
      goal.avoidLevel>=1.5*stats.level) &&
    (bot.host?.nearbyRangeM>=48 || bot.host?.nearbyRangeM===0);
  if (!levels || !(stats?.level>=10) || !Array.isArray(live) ||
      bot.combat.locked && !continuingLevel || !attacked && !detour ||
      !(bot.host?.nearbyRangeM>=24 || bot.host?.nearbyRangeM===0) ||
      m.assignment || m.pending || m.dungeons?.open || m.roaming?.departing ||
      goal && (!["scout","retrace","revisit","hunt"].includes(goal.kind) ||
        goal.quest || goal.search || goal.nest || goal.investigation) ||
      live.some(p=>["door","portal","vendor"].includes(p.kind) && distance(pose,p)<12)) return;
  // At 108 m Ward still had seven stronger attackers inside the
  // scan but none within 12 m. They caught him on the next lock.
  // Widen only an existing running escape with a full live scan.
  const trailing=continuingLevel && moving && attacked &&
    (bot.host.nearbyRangeM>=48 || bot.host.nearbyRangeM===0) && new Set();
  const threats=new Set();
  let high=0,closest=Infinity,threat,closing=false;
  for (const p of live) {
    if (!(p.kind==="creature" && p.guid && (p.objCellId&65535)>=1 && (p.objCellId&65535)<=64 &&
        levels[p.wcid]>Math.max(stats.level+3,1.2*stats.level))) continue;
    const gap=distance(pose,p);
    if (attacked) {
      if (trailing && gap<=48 && Math.abs(p.z-pose.z)<=10) trailing.add(p.guid);
      if (!(Math.abs(p.z-pose.z)<=5 && gap<=24)) continue;
    } else {
      if (!(levels[p.wcid]>=1.5*stats.level && Math.abs(p.z-pose.z)<=10 && gap<=48)) continue;
      const here=worldXY(pose.objCellId,pose.x,pose.y),to=worldXY(goal.objCellId,goal.x,goal.y);
      const near=hazardDistance(here,to,worldXY(p.objCellId,p.x,p.y));
      if (Math.hypot(near,p.z-pose.z)<gap-3) closing=true;
    }
    threats.add(p.guid);
    if (levels[p.wcid]>high || levels[p.wcid]===high && gap<closest) {
      high=levels[p.wcid];
      closest=gap;
      threat={objCellId:p.objCellId,x:p.x,y:p.y,z:p.z};
    }
  }
  // A pair of level 50s made Field turn back at the first 48 m
  // boundary as soon as only one remained in range. Keep clearing
  // that tier while attacked, within the existing time and distance.
  // Fresh earned an extension against three attackers, then lost it
  // 675 ms later when they slipped outside melee range. Keep the same
  // deadline while a full scan still shows the trio and attacks continue.
  if (trailing?.size>=(escape?.extended?3:4))
    return {level:continuingLevel,count:trailing.size,trailing:true};
  if (attacked ? (continuingLevel && high>=continuingLevel) || high>=1.5*stats.level || threats.size>=2
      : closing && threats.size>=3) return {level:high,count:threats.size,threat};
}

// At low health a succession of new locks can keep a retreat from ever
// getting a movement tick. Give the first step three seconds, then extend
// that window only for observed displacement on a withdrawal walk.
export function fieldWithdrawal(c) {
  const { bot, memory: m } = c;
  const recent = [];
  let step, wedge, waitForUnlock = false, clearUntil = 0, lastKills = bot.combat.kills;
  let nursingUntil=0,breakAway,loadedUntil=0,drainedUntil=0,pursuitAfter=0;
  function observe(pose, hp, eligible, noKits,live,refillAfterRest) {
    const active = !!m.withdrawing;
    const field = eligible && m.recoveringSince == null && hp?.current > 0 && hp.max > 0 &&
      pose?.objCellId && !isEnvCellId(pose.objCellId);
    while (recent.length && (!field || c.now - recent[0].at > 10000)) recent.shift();
    const falling = !!field && (noKits || exhausted(c.stats)) && hp.current <= hp.max * .32 &&
      recent.some(r => r.hp - hp.current >= hp.max * .10);
    // A traveller at 160% burden went from 94/126 to 11/126 HP.
    // ACE caps a heal at five points per remaining stamina before
    // ratings. Start clearing the group on the observed burst, while
    // there's still enough stamina to use a kit. One refill during
    // the walk shouldn't put the bot straight back into the group.
    const loaded=field && !noKits && c.stats?.level>=10 && c.health?.load?.percent>=150 &&
      !m.assignment && !m.pending && !m.dungeons?.open && !c.goal?.quest &&
      !c.goal?.search && !c.goal?.investigation && !c.goal?.nest;
    const reserve=staminaFraction(c.stats);
    if (!loaded || !(reserve<.2)) loadedUntil=0;
    else if (!active && reserve<=.12 && hp.current<=.75*hp.max &&
        recent.some(r=>r.hp-hp.current>=.18*hp.max)) loadedUntil=c.now+15000;
    const loadedRetreat=loadedUntil>c.now;
    // A timed-out field break starts a minute of rest cooldown.
    // Three seconds later a heal spent the last stamina, followed
    // by seven fresh locks. Keep the cooldown and the current fight,
    // but use the ordinary withdrawal walk after a measured loss.
    const drained=field && !noKits && c.research && c.stats?.level>=10 &&
      m.lastFatigue<=c.now && m.lastFatigue+60000===m.fatigueAfter && m.fatigueAfter>c.now &&
      !m.assignment && !m.pending && !m.dungeons?.open && !m.prospects?.open &&
      !c.goal?.quest && !c.goal?.search && !c.goal?.investigation && !c.goal?.nest;
    if (!drained || !(reserve>=0 && reserve<.12) || hp.current>=.9*hp.max) drainedUntil=0;
    else if (!active && reserve<=.03 && hp.current<=.8*hp.max &&
        (bot.combat.locked || bot.combat.underAttack?.()===true) &&
        recent.some(r=>r.hp-hp.current>=.10*hp.max)) drainedUntil=Math.min(m.fatigueAfter,c.now+20000);
    const spent=drainedUntil>c.now;
    // A hunt can stop at 45% HP even when a kit is available. A heal
    // restored 77 HP in two seconds, after which the pilot looted and
    // locked three more Shadows in the same group. Keep a short walk
    // available across that heal, without cutting off the current lock.
    const hunt=m.prospects?.open;
    if (field && !active && c.now>=pursuitAfter) {
      const group=pursuit(c,pose,live);
      if (group) {
        breakAway={pose:{...pose},at:c.now,pursuer:group.level,threat:group.threat,
          preContact:bot.combat.underAttack?.()===false};
        pursuitAfter=c.now+30000;
      }
    }
    if (field && !active && !m.assignment && !m.dungeons?.open && !m.pending &&
        !c.goal?.quest && !c.goal?.search && !c.goal?.nest && !c.goal?.investigation &&
        reserve!=null && (reserve<=.4 || hp.current<=.8*hp.max)) {
      const hurt=hp.current<=.8*hp.max && recent.some(r=>r.hp-hp.current>=.10*hp.max);
      const drain=recent.some(r=>r.reserve!=null && r.reserve-reserve>=.12);
      const foes=fieldFoes(bot.host,pose,live);
      if (hurt && overrun(c,pose,foes) && recent.some(r=>r.hp-hp.current>=.2*hp.max))
        breakAway={pose:{...pose},at:c.now,crowd:true};
      else if (reserve<=.4 && drain && drainingPack(c,pose,foes))
        breakAway={pose:{...pose},at:c.now,crowd:true,drain:true};
      else if (reserve<=.4 && hurt && pressed(c,pose,foes)) breakAway={pose:{...pose},at:c.now,crowd:true};
      // A level-20 caster drained seven charges from a level-21 fighter.
      // A heal or elixir alone cannot show that the fight is improving.
      const caster=reserve<=.4 && hurt && !hunt && !noKits && c.kitUses>0 && loneCaster(c,foes);
      if (caster && recent.some(r=>r.id===caster && r.uses-c.kitUses>=2) &&
          recent.some(r=>r.id===caster && r.hp-hp.current>=.25*hp.max))
        breakAway={pose:{...pose},at:c.now,caster};
    }
    if (field && !active && !m.assignment && !m.dungeons?.open &&
        !breakAway && hp.current<.45*hp.max && bot.combat.locked &&
        recent.some(r=>r.hp-hp.current>=.25*hp.max)) {
      // A peer lock can happen on a detour, before the destination
      // clock starts. Require the locked creature and a second peer
      // in the same group. The release still needs a fresh live check.
      const enRoute=hunt?.arrived==null;
      if (hunt?.challenge && hunt.target>=.8*c.stats?.level &&
          (!enRoute || hunt.remaining>120 && approachCrowd(c,pose,live)))
        breakAway={pose:{...pose},at:c.now,enRoute};
      else if (!hunt && !m.pending && !c.goal?.quest && !c.goal?.search && !c.goal?.nest &&
          !c.goal?.investigation && overmatchedPair(c,pose,live))
        breakAway={pose:{...pose},at:c.now,pair:true};
    }
    // Do not relock on the next resident when an overburdened fighter
    // is still under attack at the 20 s cutoff. Allow one extra walking
    // interval only while in the same crowd with a depleted reserve.
    const pinned=active && breakAway?.crowd && reserve<=.15 && c.health?.load?.percent>100 &&
      bot.combat.underAttack?.()===true && distance(pose,breakAway.pose)<24 &&
      new Set(fieldFoes(bot.host,pose,live).map(p=>p.guid)).size>=3;
    // Field's 20 seconds expired in a locked fight, three enemies
    // still within reach. Preserve the movement opportunity after the
    // kill while a stronger group is still attacking. Never cancel
    // the fight or extend on a stale sighting.
    const moving=active && breakAway?.pursuer && (!c.goal || c.goal.retreat) && !bot.combat.locked &&
      distance(pose,breakAway.pose)>=24;
    const chase=field && breakAway?.pursuer && pursuit(c,pose,live,breakAway,moving);
    const chased=chase?.level;
    // A kit restored Field to 161/162 while six stronger enemies still
    // pursued him. Give a moving runner two more 48 m legs while a
    // live pack follows, even with stamina left. Keep one hard deadline.
    const running=moving && chase?.count>=3;
    const pressedRun=active && chased && (reserve<=.4 || running) &&
      (chase.trailing || new Set(fieldFoes(bot.host,pose,live).map(p=>p.guid)).size>=2);
    const limit=pinned || pressedRun ? 35000:20000;
    const reach=running && pressedRun ? 204 : chased ? 108:48;
    if (breakAway && (!field || m.assignment || m.dungeons?.open || c.now-breakAway.at>=limit ||
        distance(pose,breakAway.pose)>=reach)) breakAway=undefined;
    if (pressedRun && breakAway && !breakAway.extended && (c.now-breakAway.at>=20000 ||
        distance(pose,breakAway.pose)>=108)) {
      breakAway.extended=true;
      c.emit("retreat-extended",{pursuer:chased,hp:hp.current,stamina:c.stats.vitals[3].current,
        elapsedMs:c.now-breakAway.at,limit,reach,threats:chase.count,trailing:chase.trailing});
    }
    if (field) recent.push({ hp: hp.current, reserve, at: c.now, id:bot.combat.locked, uses:c.kitUses });
    const landing = !!field && (m.dungeons?.recoverUntil > c.now && hp.current < hp.max * .5 ||
      noKits && m.resupply?.until>c.now && m.returnPoint?.at<=c.now && c.now-m.returnPoint.at<120000 &&
      hp.current<hp.max*.65);
    // Gradual losses can evade the ten-second damage alarm. A depleted
    // traveller with no kit needs room to recover both vitals before
    // the next group. Release this extra margin when stamina recovers.
    const depleted = !!field && c.research && c.stats?.level >= 10 && noKits &&
      staminaFraction(c.stats) <= (active ? .45 : .35) && hp.current < hp.max * (active ? .55 : .50);
    // Leaving a productive stop at 35% health put the next corpse
    // outside the safe search envelope. Continue at this quiet spot
    // only while gaining health. A hit or interruption still ends it.
    if (active && noKits && c.stats?.level>=10 && c.research?.vitals?.healthRest &&
        c.goal?.kind==="recover" && hp.current>c.goal.initialHp && c.now-c.goal.start<32000)
      nursingUntil=c.now+3000;
    if (!active || !noKits || !field) nursingUntil=0;
    // A long run of weak fights can leave a kitless character between
    // 50% and 75% health forever. If a measured recovery would reopen
    // travel to an observed supplier, seek one bounded quiet stop.
    const study=m.healthRestStudy;
    // One stop gained seven HP in 30 seconds. The next began on
    // the same tick and was cancelled after 3.5 s without a gain.
    // Give just that immediate continuation up to eight seconds
    // from the last productive observation. Don't renew on a timer.
    const continuing=active && field && noKits && nursingUntil>0 &&
      c.now-nursingUntil<5000 && c.goal?.key===key && c.goal.start<=nursingUntil &&
      c.goal.start>=nursingUntil-3000 && c.goal.start<=c.now &&
      hp.current===c.goal.initialHp && !recent.some(r=>r.hp>hp.current) &&
      study?.lying?.n>=2 && study.lying.rate>=5 && distance(pose,c.goal)<=2 &&
      !m.pending && !m.assignment && !bot.combat.locked && bot.combat.underAttack?.()===false;
    const pause=m.supplyRest,stop=pause?.settled;
    // Preserve a completed rest long enough for the next supply
    // assessment. A timeout, lost scan or hit is not a recovery.
    const safe=pause && field && noKits && c.now<pause.until && !(m.cooldown[key]>c.now) && (!stop ||
      hp.current>=stop.hp && distance(pose,stop)<=2 && !m.pending && !m.assignment &&
      !bot.combat.locked && bot.combat.underAttack?.()===false &&
      (bot.host?.nearbyRangeM>=48 || bot.host?.nearbyRangeM===0) && Array.isArray(live) &&
      !live.some(p=>p.kind==="creature" && !(distance(pose,p)>48)));
    if (safe && stop && pause.at>=0 && pause.at<=c.now-30000 &&
        pause.hp>0 && pause.hp<.81*hp.max && hp.current>=.81*hp.max && hp.current>=pause.hp+5) {
      m.supplyRecovery={at:c.now,pose:{...pose},hp:hp.current,max:hp.max,gained:hp.current-pause.hp};
      c.emit("supply-recovered",{hp:hp.current,max:hp.max,gained:hp.current-pause.hp,elapsedMs:c.now-pause.at});
    }
    if (pause && (!safe || hp.current>=.81*hp.max))
      delete m.supplyRest;
    else if (stop) stop.hp=hp.current;
    // At the end of withdrawal, avoid walking away from a productive
    // stop only to start searching for another a few seconds later.
    // The same supply criteria and deadline apply at this exact spot.
    const nursing=active && field && noKits && !stop && hp.current>=.55*hp.max &&
      c.goal?.key===key && c.now-c.goal.start>=15000 && c.now-c.goal.start<=31000 &&
      hp.current>=c.goal.initialHp+2 && !recent.some(r=>r.hp>hp.current) && distance(pose,c.goal)<=2 &&
      (bot.host?.nearbyRangeM>=48 || bot.host?.nearbyRangeM===0) &&
      Array.isArray(live) && !live.some(p=>p.kind==="creature" && !(distance(pose,p)>48));
    if (!m.supplyRest && field && (nursing || !active && !c.goal) && noKits && c.research?.vitals?.healthRest &&
        !m.assignment && !m.pending && !m.fatigue && !m.dungeons?.open && !m.prospects?.open &&
        !bot.combat.locked && bot.combat.underAttack?.()===false &&
        !(m.supplyRestAfter>c.now || m.danger?.until>c.now || m.cooldown[key]>c.now) &&
        c.stats.level>=10 && hp.current<.81*hp.max &&
        study?.lying?.n>=2 && study.lying.rate>0 &&
        c.research.dungeons?.network?.towns.some(t=>t.shops?.length) && encounterReview(c)?.low) {
      const target=Math.ceil(.81*hp.max), rate=study.lying.rate;
      const quoted=hp.current>=.45*hp.max && hp.current<.78*hp.max && hp.current+4*rate>=.78*hp.max &&
        Object.values(m.markets || {}).some(v=>v.blocked && v.quote?.kitCost>0 && c.now-v.failedAt<=7200000);
      // A pilot can walk for half an hour at 40–60% HP without
      // reaching a priced counter. At a clear stop, budget only the
      // measured recovery needed to make a proven trip available.
      const intervals=Math.ceil((target-hp.current)/rate);
      const supplier=!quoted && intervals<=9 && Array.isArray(live) &&
        !recent.some(p=>p.hp>hp.current) && refillAfterRest?.();
      if (quoted || supplier) {
        const duration=supplier ? (intervals+1)*30000 : 150000;
        m.supplyRestAfter=c.now+900000;
        m.supplyRest={until:c.now+duration,at:c.now,hp:hp.current};
        if (nursing || supplier) m.supplyRest.settled={objCellId:pose.objCellId,x:pose.x,y:pose.y,z:pose.z,hp:hp.current};
        c.emit("supply-rest",{hp:hp.current,target,rate,duration,supplier:supplier || undefined,
          continuing:nursing || undefined});
      }
    }
    const retreat = !!field && (!!breakAway || !!m.supplyRest || landing || depleted || loadedRetreat || spent ||
      (active ? hp.current < hp.max * (nursingUntil>c.now || continuing ? .55:.35) : hp.current <= hp.max * .20 || falling));
    if (active !== retreat) {
      m.withdrawing = retreat;
      // Long retreats can outlast every ordinary destination cooldown.
      // Count the return delay from recovery, even across a reconnect.
      if (retreat) m.withdrawalOrigin = { pose: { ...pose }, peerAt:breakAway?.at,
        ...(breakAway?.caster && {caster:breakAway.caster}),
        ...(breakAway?.pursuer && {pursuer:breakAway.pursuer,threat:breakAway.threat}),
        ...(breakAway?.crowd && {crowd:true}),
        ...(breakAway?.pair && {pair:true}) };
      else if (!field) delete m.withdrawalOrigin;
      else if (m.withdrawalOrigin) m.withdrawalOrigin.until = c.now + 300000;
      // Do not let the five-minute XP rule send the character back to
      // the very group it just escaped. More distant trails stay useful.
      if (retreat && m.trail?.length && distance(m.trail[0], pose) <= 48) {
        m.trail = null;
        c.emit("retire-trail", { reason: "withdrawal" });
      }
      c.emit(retreat ? "retreat" : "retreat-end", { hp: hp?.current, max: hp?.max,
        stamina: c.stats?.vitals?.[3]?.current,
        hunt:breakAway ? hunt?.target : undefined, enRoute:breakAway?.enRoute || undefined,
        preContact:breakAway?.preContact || undefined,
        pair:breakAway?.pair,crowd:breakAway?.crowd,drain:breakAway?.drain,
        pursuer:breakAway?.pursuer,caster:breakAway?.caster ? true:undefined,
        depleted:depleted || undefined, loaded:loadedRetreat || undefined, afterFatigue:spent || undefined,
        early: (retreat && hp.current > hp.max * .20) || undefined });
    }
    // A stationary breadcrumb retreat also blocks the short defensive
    // scan while saving stamina. Require actual damage and six seconds
    // without movement. Never cancel a recall, transaction or lock.
    if (!(retreat || field && c.research && m.fatigue) || bot.kernel?.action !== "Unwedge" ||
        bot.unwedge?.state !== "RETREAT" || m.pending || bot.combat.locked) wedge = undefined;
    else if (!wedge || distance(wedge.pose, pose) >= 1.5)
      wedge = { at:c.now, pose:{...pose}, hp:hp.current };
    else if (c.now-wedge.at>=6000 && hp.current<wedge.hp &&
        bot.unwedge.cancel("losing health without movement during recovery")) {
      bot.host?.StopCompletely?.();
      c.emit(retreat ? "retreat-stall":"fatigue-stall", {elapsedMs:c.now-wedge.at,lost:wedge.hp-hp.current});
      wedge=undefined;
      if (retreat) clearUntil=c.now+3000;
    }
    if (!retreat) {
      if (m.withdrawalOrigin?.until <= c.now) delete m.withdrawalOrigin;
      step = undefined;
      waitForUnlock = false;
      clearUntil = 0;
      return false;
    }
    const released = bot.loot?.yieldForRetreat?.(bot.kernel?.action === "Loot" && !bot.combat.locked);
    if (released) {
      clearUntil = c.now + 3000;
      c.emit("retreat-loot", { state: released, hp: hp.current });
    }
    if (!step || (c.goal?.retreat && bot.router?.state === "WALK" && distance(step, pose) >= 2)) {
      if (!step) waitForUnlock = !!bot.combat.locked;
      step = { ...pose };
      clearUntil = c.now + 3000;
    }
    return true;
  }
  function clearing() {
    // The combat loop may select again on the very same tick as a kill.
    // Reserve another first step before it can chain a new encounter.
    if (bot.combat.kills !== lastKills) {
      lastKills = bot.combat.kills;
      waitForUnlock = true;
    }
    if (bot.combat.locked) return false;
    if (waitForUnlock) {
      waitForUnlock = false;
      clearUntil = c.now + 3000;
    }
    return c.now < clearUntil;
  }
  return { observe, clearing };
}

// Waiting for a health warning was too late when a full health bar and
// no stamina became a death within 15 seconds. Look for a recent drain
// as well as the absolute reserve. Keep the current contract and never
// interrupt a hand-in, transfer or lock. This is separate from a retreat.
export function fieldFatigue(c) {
  const m = c.memory;
  const readings = [];
  let unlock, step, clearUntil = 0, lastWalk, paused, lastKills;
  function finish(reason) {
    const run = m.fatigue;
    if (!run) return;
    const value = c.stats?.vitals?.[3]?.current;
    c.emit("fatigue-end", { reason, elapsedMs: c.now - run.start, dungeon:run.dungeon, surface:run.surface,target:run.target,
      fieldBreaks:run.fieldBreaks,
      change: Number.isFinite(value) ? value - run.before : undefined });
    if (!run.dungeon && !run.supplier && (reason === "recovered" || reason === "timeout")) m.lastFatigue = c.now;
    delete m.fatigue;
    unlock = false;
    step = null;
    lastWalk = paused = lastKills = undefined;
    clearUntil = 0;
    readings.length = 0;
    if (reason === "timeout" && !run.supplier) m.fatigueAfter = c.now + 60000;
  }
  function observe(pose,live) {
    const fraction = staminaFraction(c.stats), hp = c.stats?.vitals?.[1];
    const task=m.assignment;
    const quota=!!(task?.subject && task.progress>0 && task.progress<task.count && !task.report &&
      task.deaths===m.metrics.deaths && (m.fatigue ? m.fatigue.quota===task.subject :
      c.now>=task.last && c.now-task.last<=60000 && !c.bot?.combat?.locked &&
      fraction<=.18 && hp?.current>=.7*hp?.max && !(m.cooldown["recover::stamina"]>c.now)));
    if (!c.research || !m.quests.earlyExit || fraction == null || !(hp?.current > 0) ||
        !pose?.objCellId || isEnvCellId(pose.objCellId) || m.recoveringSince != null ||
        m.withdrawing || task && !quota || m.fatigue?.quota && !task || m.roaming?.departing) {
      finish(m.withdrawing ? "withdrawal" : "interrupted");
      readings.length = 0;
      return false;
    }
    if (m.fatigue) {
      // A planned break starts outside this observer. Give that first
      // walk the same brief chance to leave the group as acute fatigue.
      // A stalled walk and a resumed old break cannot renew the window.
      if (!step && (m.fatigue.dungeon || m.fatigue.surface || m.fatigue.supplier)) {
        step = { ...pose };
        clearUntil = m.fatigue.start + 4000;
      }
      // While the bot actually walks away, avoid acquiring successive
      // groups at arm's length. A stall or a combat lock ends the renewal.
      if (c.goal?.conserve && c.bot?.router?.state === "WALK" && !c.bot.combat.locked &&
          (!step || distance(pose,step) >= 2)) {
        step = { ...pose };
        lastWalk = c.goal;
        paused = undefined;
        clearUntil = c.now + 4000;
      }
      // A heal immediately after a kill can use the first step's
      // entire window before the walk starts. Give back at most
      // three seconds, even across repeated uses at the same spot.
      if (lastWalk && (lastWalk !== c.goal || c.bot.combat.locked || m.pending)) lastWalk = undefined;
      const initial = !lastWalk && step && c.goal?.conserve && m.fatigue.early && !m.fatigue.quota &&
        fraction <= .25 && distance(pose,step)<2;
      if ((initial || lastWalk && fraction <= .12) && !c.bot?.combat?.locked && !m.pending &&
          c.bot?.kernel?.action === "Supplies" &&
          !m.fatigue.dungeon && !m.fatigue.surface && !m.fatigue.supplier && c.now < clearUntil) {
        paused ??= { until:clearUntil, spent:0 };
        if (paused.at!=null) paused.spent+=Math.max(0,c.now-paused.at);
        paused.at=c.now;
        clearUntil = paused.until + Math.min(3000, paused.spent);
      } else if (paused) delete paused.at;
      const run = m.fatigue, value = c.stats.vitals[3].current;
      const elapsed = c.now - run.start, gained = value - run.before;
      const rest = c.goal?.key === staminaKey && c.goal;
      if (run.supplier) {
        if (hp.current<hp.max*.75 || fraction<.15) finish("interrupted");
        else if (value>=run.target && !c.bot.combat.locked && c.bot.combat.underAttack?.()===false &&
            Array.isArray(live) && !live.some(p=>p.kind==="creature" &&
              (run.elixir ? !(distance(pose,p)>48) : distance(pose,p)<30))) {
          // A retreat leg can cross a short clear patch. End that leg
          // here so the normal stationary recall check sees the gap.
          if (run.elixir && c.goal?.kind==="scout" && c.goal.conserve && !m.pending)
            c.finish("superseded");
          finish("recovered");
        }
        else if (elapsed>=60000) finish("timeout");
        return !!m.fatigue;
      }
      if ((run.dungeon || run.surface) && hp.current < hp.max * .75) finish("interrupted");
      else if (run.target ? value >= run.target : fraction >= (run.early ? .30 : .20))
        finish("recovered");
      else if (elapsed >= 90000) {
        // The walk to safety can cost more stamina than the first rest
        // restores. After two consecutive productive stops, also test
        // the slower of those two measured rates, with five seconds
        // reserved for another clearance check. The whole walk is still
        // charged to the trial and the 135-second limit is unchanged.
        const span = rest && c.now-rest.start;
        const previous = m.lastBreak;
        const consecutive = rest && span >= 12000 && span <= 22000 && previous?.at >= run.start &&
          previous.at <= rest.start && rest.start-previous.at <= 6500 && previous.rate > 0;
        const pace = consecutive ? Math.min(previous.rate/20000,(value-rest.initialStamina)/span) : 0;
        // The cutoff can fall during the five quiet seconds between
        // two stops. Credit one measured break at this same clear spot
        // if it can cover the remaining cost on its own.
        const stop=run.lastStop;
        const resuming=stop && !c.goal && stop.at===previous?.at && stop.at>=run.start &&
          c.now>=stop.at && c.now-stop.at<=6500 && elapsed<=108000 && hp.current>=stop.hp &&
          value>=stop.stamina && previous.rate>=run.target-value && distance(pose,stop.pose)<=2 &&
          !m.pending && !supplyBusy(c) && c.bot.combat.underAttack?.()===false &&
          (c.bot.host.nearbyRangeM>=48 || c.bot.host.nearbyRangeM===0) && Array.isArray(live) &&
          !live.some(p=>p.kind==="creature" && !(distance(pose,p)>48));
        const forecast = resuming ? previous.rate : Math.max((135000-elapsed)*gained/elapsed,(130000-elapsed)*pace);
        if (run.dungeon && !run.extended && (resuming || rest && value > rest.initialStamina) &&
            hp.current >= hp.max * .85 && !c.bot.combat.locked && gained > 0 &&
            run.target-value <= forecast) {
          run.extended = true;
          c.emit("dungeon-rest-extended",{ lb:run.dungeon, elapsedMs:elapsed, gained, stamina:value,
            target:run.target, lastRate:resuming ? previous.rate : pace*20000,
            resuming:resuming || undefined, forecast:Math.floor(forecast) });
        }
        if (run.extended ? elapsed >= 135000 : !rest || c.now - rest.start >= 20000 || elapsed >= 110000)
          finish("timeout");
      }
      return !!m.fatigue;
    }
    while (readings.length && c.now - readings[0].at > 20000) readings.shift();
    const rapid = readings.some(r => r.fraction - fraction >= .05);
    // A twelve-percent warning left only thirteen seconds to clear a
    // group at Sanamar. Use a sustained drop and time to empty, never an
    // isolated low reading. Ordinary slow travel keeps the old threshold.
    // Under sustained attack a 25% warning can arrive during looting,
    // after the only chance to leave between targets. Require evidence
    // of both health pressure and a faster drain to advance the warning.
    const stressed = fraction > .25 && fraction <= .35 && c.stats.level>=10 &&
      hp.current <= .75*hp.max && (c.bot?.combat?.locked || c.bot?.combat?.underAttack?.()===true) &&
      readings.some(r=>{
        const span=c.now-r.at, drop=r.fraction-fraction;
        return span>=6000 && drop>=.18 && fraction*span<=drop*20000;
      });
    const early = !!stressed || fraction > .12 && fraction <= .25 && rapid && readings.some(r => {
      const span = c.now - r.at, drop = r.fraction - fraction;
      return span >= 6000 && drop >= .05 && fraction * span <= drop * 35000;
    });
    if (!readings.length || c.now - readings.at(-1).at >= 500)
      readings.push({ at: c.now, fraction });
    // After a withdrawal, the stamina spent fighting can fall outside
    // the drain window. Leave time for a short break before trying the
    // next kill. Only a recent, incomplete quota justifies the pause.
    if (m.pending || m.fatigueAfter > c.now || !quota && ((fraction > .12 && !early) || (fraction > .05 && !rapid)) ||
        c.goal?.quest || c.goal?.search || c.goal?.investigation || c.goal?.nest) return false;
    const repeated = m.lastFatigue != null && c.now >= m.lastFatigue && c.now-m.lastFatigue <= 300000;
    m.fatigue = { start: c.now, before: c.stats.vitals[3].current, repeated, early:early || quota };
    lastKills = c.bot?.combat?.kills;
    if (quota) m.fatigue.quota=task.subject;
    if (stressed) {
      m.fatigue.stressed=true;
      m.fatigue.target=Math.ceil(.40*c.stats.vitals[3].max);
    }
    step = { ...pose };
    unlock = true;
    c.emit("fatigue", { stamina: m.fatigue.before, fraction, rapid, hp: hp.current, repeated, early:m.fatigue.early,
      remaining:quota ? task.count-task.progress : undefined,
      stressed:stressed || undefined });
    return true;
  }
  function clearing() {
    if (!m.fatigue || c.bot.combat.locked) return false;
    // Combat confirms a kill and can choose the next target in one
    // tick. Give acute fatigue a new first step on a confirmed kill.
    // A lost lock, planned break or failed heal earns no new window.
    const run=m.fatigue;
    if (c.bot.combat.kills>lastKills && !run.dungeon && !run.surface && !run.supplier && !run.quota) {
      lastKills=c.bot.combat.kills;
      if (!unlock) c.emit("fatigue-step",{reason:"kill",elapsedMs:c.now-run.start});
      unlock=true;
      paused=lastWalk=undefined;
    }
    if (m.fatigue.releasedAt<=c.now && c.now-m.fatigue.releasedAt<4000) return true;
    if (unlock) {
      unlock = false;
      clearUntil = c.now + 4000;
    }
    if (paused && !paused.used && c.now>=paused.until && c.now<clearUntil) {
      paused.used=true;
      c.emit("fatigue-step",{reason:"supplies",elapsedMs:c.now-run.start,extraMs:clearUntil-paused.until});
    }
    return c.now < clearUntil;
  }
  return { observe, finish, clearing };
}

// Keep the preparation forecast and its posture request on the same
// evidence from this character's own completed breaks.
export function fasterStaminaRest(study) {
  const fast=study?.lying, normal=study?.standing;
  return fast?.n>=2 && normal?.n>=2 && fast.rate>1.2*normal.rate &&
    Number.isFinite(fast.rate) && Number.isFinite(normal.rate) && normal.rate>0;
}

export function fieldRest(c) {
  const { host, combat } = c.bot;
  const posture = postureStudy(c);
  let lookout,perimeter;
  // A tired traveller can stand beyond 48 m and still miss every
  // chance to compare recovery rates. Require five seconds at the
  // same spot with the same identified, distant, weak neighbours
  // before trying a posture. The inner 48 m remains standing only.
  function postureClear(pose,live,radius,eligible,passiveOnly) {
    const prior=perimeter;
    perimeter=undefined;
    const nearby=live.filter(p=>p.kind==="creature" && !(distance(pose,p)>radius));
    if (!nearby.length) return true;
    if (!eligible || nearby.length>(passiveOnly ? 2 : 3)) return false;
    const levels=c.research.creatureLevels, seen=new Map();
    let stable=prior && c.now>=prior.last && c.now-prior.last<=2000 &&
      distance(pose,prior.pose)<=2 && nearby.length===prior.seen.size;
    for (const p of nearby) {
      const metres=distance(pose,p), level=levels?.[p.wcid], range=awareness(p,levels);
      if (passiveOnly && range!==0) return false;
      const cell=p.objCellId&65535;
      if (!(cell>=1 && cell<=64 && level>0 && level<.6*c.stats.level && range>=0 &&
          metres>Math.max(48,2*range) && Math.abs(p.z-pose.z)<8) || seen.has(p.guid)) return false;
      const old=prior?.seen.get(p.guid);
      if (!old || old.wcid!==p.wcid || metres<old.metres-2) stable=false;
      seen.set(p.guid,{wcid:p.wcid,metres:stable ? Math.max(old.metres,metres) : metres});
    }
    perimeter=stable ? {...prior,seen,last:c.now} : {pose:{...pose},seen,start:c.now,last:c.now};
    return c.now-perimeter.start>=5000;
  }
  // A tired traveller can run through several camps looking for 48 m
  // of empty terrain. After a sustained search, allow a standing stop
  // near a few identified weak creatures, well outside their awareness.
  // A new arrival, closing contact or uncertain identity ends the stop.
  function enoughRoom(pose,live,emergency) {
    const bystanders=new Map();
    for (const p of live) {
      if (p.kind!=="creature" || isEnvCellId(p.objCellId)) continue;
      const metres=distance(pose,p);
      if (metres>48) continue;
      const levels=c.research?.creatureLevels, level=levels?.[p.wcid];
      const range=emergency && awareness(p,levels);
      if (!emergency || !(level>0 && level<.6*c.stats.level && range>=0) ||
          !((p.objCellId&65535)>=1 && (p.objCellId&65535)<=64) ||
          !(metres>Math.max(28,2*range,range+16))) return false;
      const initial=lookout?.get(p.guid);
      if (lookout && (!initial || p.wcid!==initial.wcid || metres<initial.metres-2)) return false;
      bystanders.set(p.guid,initial || {wcid:p.wcid,metres});
      if (bystanders.size>3) return false;
    }
    if (bystanders.size) lookout=bystanders;
    else lookout=undefined;
    return true;
  }
  function busy(m) {
    if (!m.assignment) return false;
    const task=m.assignment;
    return !m.fatigue || !m.fatigue.quota || m.fatigue.quota!==task.subject ||
      task.progress>=task.count || task.report || task.deaths!==m.metrics.deaths;
  }
  let quietSince, lastHp, reason, probe, checkAfter = 0, continuedAt = c.memory.lastBreak?.at;
  function cooling() {
    // Reaching the 20% or extended 40% field mark can trigger a new assessment
    // *after* the successful break already started its cooldown.
    // Preserve the five-second clearance test for the next stop.
    const prep = c.memory.fatigue;
    // At Redspire a 1.45 s interruption closed every remaining rest
    // opportunity for a 90 s preparation. The exception belongs to
    // this one attempt only. All new stops still need five quiet seconds.
    if (reason===staminaKey && prep && prep.retryRestAt>=prep.start && prep.retryRestAt<=c.now &&
        c.now-prep.start<80000 && c.memory.cooldown[reason]===prep.retryRestAt+120000) return false;
    return c.memory.cooldown[reason] > c.now && !(reason === staminaKey && prep?.dungeon &&
      continuedAt != null && prep.start >= continuedAt && prep.start - continuedAt < 30000);
  }
  function finishProbe(ready) {
    if (!probe) return;
    c.emit("rest-probe", { ready, elapsedMs: c.now - probe.at });
    probe = null;
    if (!ready) checkAfter = c.now + 15000;
  }
  function observe(pose, live, withdrawing) {
    const hp = c.stats?.vitals?.[1]?.current, m = c.memory;
    const goal = c.goal?.kind === "recover" && c.goal;
    // Only an autonomous character can propose a stamina break.
    // Wait until the end of the chosen walk and preserve interactions.
    const resting = goal?.key === staminaKey;
    const fraction = staminaFraction(c.stats);
    const tired = c.research && fraction != null && (m.fatigue || resting || fraction <= .05) &&
      hp > 0 && c.stats.vitals[1].max > 0 && hp >= .60 * c.stats.vitals[1].max &&
      !m.pending && m.recoveringSince == null &&
      !m.roaming?.departing && !busy(m) && !(m.exploreUntil > c.now) &&
      pose?.objCellId && !isEnvCellId(pose.objCellId) && c.bot.kernel?.action !== "Supplies";
    const purpose = withdrawing ? key : tired ? staminaKey : undefined;
    const run=m.fatigue;
    const emergency=purpose===staminaKey && run && !run.dungeon && !run.supplier && !run.surface &&
      !m.assignment && c.now-run.start>=15000 && (fraction<=.18 || resting && goal.lookout) &&
      hp>=.75*c.stats.vitals[1].max && c.stats.level>=10 && c.pack?.()?.kitUses>=3 &&
      (host.nearbyRangeM>=60 || host.nearbyRangeM===0);
    const previous=lookout;
    const quiet = purpose && hp > 0 && !(hp < lastHp) && !combat.locked &&
      (host.nearbyRangeM >= 48 || host.nearbyRangeM === 0) && combat.underAttack?.() === false &&
      enoughRoom(pose,live,emergency) && !(lookout && !previous && (resting || probe));
    if (!quiet) lookout=undefined;
    if (lookout && !previous) quietSince=undefined;
    const radius=withdrawing && m.healthRestStudy?.lying?.n>=2 && c.pack?.()?.kitUses===0 ? 48:60;
    const scan=quiet && !lookout && (host.nearbyRangeM >= radius || host.nearbyRangeM === 0);
    if (!scan) perimeter=undefined;
    const stocked=scan && purpose===staminaKey && run && !run.supplier && !m.assignment &&
      !m.pending && c.stats.level>=10 && hp>=.85*c.stats.vitals[1].max && c.pack?.()?.kitUses>=6;
    // A 20 s standing stop restored 12 points where lying inputs
    // averaged 37. Permit that input during the actual preparation
    // only with identified passive neighbours beyond the inner scan.
    const prep=m.dungeons?.preparation;
    const preparing=stocked && run.dungeon && !run.surface && prep?.start===run.start &&
      prep?.until>c.now && run.start<=c.now && run.target>=.65*c.stats.vitals[3].max &&
      fraction>=.15 && hp>=.9*c.stats.vitals[1].max && !c.health?.vitae &&
      c.health?.pressure<=.55 && c.health.deficit<=3 && fasterStaminaRest(m.staminaStudy);
    const field=stocked && !run.dungeon && !run.surface && (fraction<=.18 || resting);
    const permitted=scan && postureClear(pose,live,radius,field || preparing,preparing);
    posture.observe(goal,permitted);
    lastHp = hp;
    if (reason !== purpose) quietSince = undefined;
    reason = purpose;
    if (quiet) quietSince ??= c.now;
    else quietSince = undefined;
    if (probe) {
      if (!quiet || reason !== probe.reason || m.pending || busy(m) || goal ||
          distance(pose,probe.pose) > 2 || c.now - probe.at > 5500) finishProbe(false);
      else if (c.now - quietSince >= 5000) finishProbe(true);
    }
    if (!goal) return;
    // A lock, hit, movement or a new arrival ends a rest as soon as the
    // observer sees it, even while another kernel slot owns the actions.
    if (resting) {
      if (!quiet || reason !== staminaKey || distance(pose, goal) > 2) return c.finish("superseded");
      const ready = goal.reserve ? !m.fatigue || c.stats.vitals[3].current >= goal.reserve :
        fraction >= (m.fatigue?.early ? .30 : goal.conserve ? .20 : .10);
      if (ready || c.now - goal.start >= 20000)
        c.finish(c.stats.vitals[3].current > goal.initialStamina ? "success" : "dry");
    } else if (!quiet || !withdrawing || distance(pose, goal) > 2) {
      c.finish(!withdrawing && hp > goal.initialHp ? "success" : "superseded");
    } else if (c.now - goal.start >= 30000) {
      c.finish(hp > goal.initialHp ? "success" : "dry");
    }
  }
  function option(pose) {
    if (quietSince == null || c.now - quietSince < 5000 || cooling()) return;
    if (reason === staminaKey) {
      const run = c.memory.fatigue, st = c.stats.vitals[3];
      // An early stop at 20% often costs the next leg. On a repeated
      // depletion or an interrupted journey, use an already clear spot
      // for up to two short rests. Never hold a traveller in a crowd
      // waiting for the higher reserve. Only a chosen stop can set it.
      const extended = run && !run.dungeon && (run.early || run.repeated || c.memory.prospects?.open?.restAt != null) &&
        c.now-run.start <= 45000 && !run.fieldBreaks && !run.target &&
        c.stats.vitals[1].current >= c.stats.vitals[1].max * .75;
      return { ...pose, key:staminaKey, kind:"recover", score:60, distance:0,
        lookout:lookout?.size, restHp:lastHp,
        initialStamina:st.current, reserve:extended ? Math.ceil(st.max * .40) : run?.target,
        fieldBreak:!!(extended || run?.fieldBreaks),
        critical:!!run && (!!run.dungeon || !!run.surface || extended || !!run.fieldBreaks || staminaFraction(c.stats) <= .05) };
    }
    return { ...pose, key, kind: "recover", score: 40, distance: 0, initialHp: lastHp,
      critical: c.memory.withdrawing && (!!c.memory.supplyRest || lastHp <= c.stats.vitals[1].max * .20) };
  }
  // A 48 m walk takes about seven seconds. A quiet endpoint may be lost
  // before the next decision if we immediately start another walk. Wait
  // only for the remainder of the existing five-second safety check.
  function settle(pose, first) {
    const m = c.memory;
    if (!c.research || !(m.withdrawing || m.fatigue) || quietSince == null ||
        c.now - quietSince >= 5000 || c.now < checkAfter || cooling() ||
        busy(m) || m.pending || c.goal || first?.kind !== "scout" ||
        first.quest || first.investigation || first.search || first.nest) {
      finishProbe(false);
      return false;
    }
    probe ??= { at: c.now, reason, pose: { ...pose } };
    return true;
  }
  function tick(goal) {
    const run = c.memory.fatigue;
    if (goal.fieldBreak && run && !run.dungeon && !run.target) {
      run.target=goal.reserve;
      run.fieldBreaks=0;
      c.emit("field-rest",{ stamina:goal.initialStamina, target:goal.reserve, repeated:run.repeated });
    }
    if (host.snap.combatMode === 1) {
      if (!goal.lookout) {
        posture.begin(goal);
        if (perimeter && goal.postureTrial && !goal.postureTrial.invalid)
          goal.distant=perimeter.seen.size;
      }
      return;
    }
    if (goal.requestedAt == null) {
      goal.requestedAt = c.now;
      host.ChangeCombatMode(1);
    } else if (c.now - goal.requestedAt >= 5000) c.finish("failure");
  }
  function finish(goal, outcome) {
    if (goal.key === staminaKey) {
      quietSince = undefined;
      // A verified, productive rest may continue at the same safe spot
      // only within the short preparation budget. Never repeat a dry run.
      const run = c.memory.fatigue;
      const extra = goal.fieldBreak && run && !run.dungeon && run.fieldBreaks != null;
      const hp=c.stats.vitals[1],st=c.stats.vitals[3];
      const retry=outcome==="superseded" && (run?.dungeon || run?.surface) &&
        !run.supplier && run.retryRestAt==null && goal.reserve===run.target && goal.start>=run.start &&
        c.now>=goal.start && c.now-goal.start<5000 && c.now-run.start<=60000 &&
        hp.current>=goal.restHp && hp.current>=.85*hp.max && st.current>=goal.initialStamina &&
        st.current<goal.reserve && !combat.locked && combat.underAttack?.()===false &&
        !c.memory.pending && !c.memory.withdrawing && !c.memory.assignment;
      if (retry) run.retryRestAt=c.now;
      if (extra) run.fieldBreaks++;
      const more = goal.reserve && (run?.dungeon || run?.surface || (extra && run.fieldBreaks < 2 && c.now-run.start <= 65000)) &&
        outcome === "success" && c.stats.vitals[3].current < goal.reserve;
      if (extra && !more) delete run.target;
      continuedAt = (!goal.reserve || goal.fieldBreak) && outcome === "success" &&
        c.stats.vitals[3].current>goal.initialStamina ? c.now : undefined;
      c.memory.cooldown[staminaKey] = c.now + (more ? 0 : 120000);
      if (more) quietSince = c.now;
      const change = staminaFraction(c.stats) != null ? c.stats.vitals[3].current - goal.initialStamina : undefined;
      c.memory.lastBreak = staminaBreak({ at:c.now, outcome, change, elapsedMs:c.now-goal.start });
      if (more && run.dungeon && goal.reserve===run.target && goal.objCellId && c.memory.lastBreak)
        run.lastStop={at:c.now,pose:{objCellId:goal.objCellId,x:goal.x,y:goal.y,z:goal.z},
          hp:hp.current,stamina:st.current};
      c.emit("stamina-rest", { outcome, elapsedMs: c.now - goal.start, change, postureHold:goal.postureHold,
        interruptedBy:goal.interruptedBy,
        lookout:goal.lookout, distant:goal.distant,retry:retry || undefined,
        ...posture.finish(goal,outcome,change) });
      return;
    }
    if (outcome !== "success") {
      quietSince = undefined;
      c.memory.cooldown[key] = c.now + (outcome === "superseded" ? 15000 : 120000);
    }
    const change = lastHp - goal.initialHp;
    // Finding a quiet site can use nearly the whole search budget.
    // One productive 30 s stop can earn time to finish at that exact
    // site. Never renew a search or the fifteen-minute retry clock.
    const m=c.memory, visit=m.supplyRest, rate=m.healthRestStudy?.lying;
    const hp=c.stats.vitals[1];
    if (visit && !visit.settled && visit.until>c.now && visit.until-c.now<=45000 &&
        m.withdrawing && goal.key===key && outcome==="success" && c.now-goal.start>=30000 &&
        goal.objCellId && change>=3 && lastHp===hp.current && hp.current<.78*hp.max &&
        c.pack?.()?.kitUses===0 && rate?.n>=2 && hp.current+5*rate.rate>=.78*hp.max &&
        !combat.locked && combat.underAttack?.()===false && !m.pending && !m.assignment) {
      visit.settled={objCellId:goal.objCellId,x:goal.x,y:goal.y,z:goal.z,hp:lastHp};
      const left=visit.until-c.now;
      visit.until=c.now+150000;
      c.emit("supply-rest-settled",{hp:lastHp,change,left,target:Math.ceil(.81*hp.max)});
    }
    c.emit("rest-result", { outcome, elapsedMs: c.now - goal.start, change, postureHold:goal.postureHold,
      interruptedBy:goal.interruptedBy,
      ...posture.finish(goal, outcome, change) });
  }
  return { observe, option, settle, tick, finish, interrupt: posture.interrupt };
}
