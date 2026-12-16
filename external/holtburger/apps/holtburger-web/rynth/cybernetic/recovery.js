// The local ACE simulation gives lower regeneration while running or in
// combat. Try a break at an already clear endpoint, never walk to a saved
// resting spot. The sheet and nearby scan decide whether to continue.
import { distance } from "./trail.js";
import { isEnvCellId } from "../nav_frame.js";
import { exhausted, staminaFraction } from "./provision.js";
import { postureStudy } from "./posture.js";

const key = "recover::field";
const staminaKey = "recover::stamina";

// At low health a succession of new locks can keep a retreat from ever
// getting a movement tick. Give the first step three seconds, then extend
// that window only for observed displacement on a withdrawal walk.
export function fieldWithdrawal(c) {
  const { bot, memory: m } = c;
  const recent = [];
  let step, wedge, waitForUnlock = false, clearUntil = 0, lastKills = bot.combat.kills;
  function observe(pose, hp, eligible, noKits) {
    const active = !!m.withdrawing;
    const field = eligible && m.recoveringSince == null && hp?.current > 0 && hp.max > 0 &&
      pose?.objCellId && !isEnvCellId(pose.objCellId);
    while (recent.length && (!field || c.now - recent[0].at > 10000)) recent.shift();
    const falling = !!field && (noKits || exhausted(c.stats)) && hp.current <= hp.max * .32 &&
      recent.some(r => r.hp - hp.current >= hp.max * .10);
    if (field) recent.push({ hp: hp.current, at: c.now });
    const retreat = !!field && (active ? hp.current < hp.max * .35 : hp.current <= hp.max * .20 || falling);
    if (active !== retreat) {
      m.withdrawing = retreat;
      // Long retreats can outlast every ordinary destination cooldown.
      // Count the return delay from recovery, even across a reconnect.
      if (retreat) m.withdrawalOrigin = { pose: { ...pose } };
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
        early: (retreat && hp.current > hp.max * .20) || undefined });
    }
    if (!retreat) {
      if (m.withdrawalOrigin?.until <= c.now) delete m.withdrawalOrigin;
      step = wedge = undefined;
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
    // The normal breadcrumb reflex can spend up to a minute trying
    // previous positions. Return control to local movement only after
    // confirmed damage while stationary. Never interrupt a recall.
    if (bot.kernel?.action !== "Unwedge" || bot.unwedge?.state !== "RETREAT" ||
        m.pending || bot.combat.locked) wedge = undefined;
    else if (!wedge || distance(wedge.pose, pose) >= 1.5)
      wedge = { at: c.now, pose: { ...pose }, hp: hp.current };
    else if (c.now - wedge.at >= 6000 && hp.current < wedge.hp &&
             bot.unwedge.cancel("losing health without movement during withdrawal")) {
      c.emit("retreat-stall", { elapsedMs: c.now - wedge.at, lost: wedge.hp - hp.current });
      wedge = undefined;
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
// as well as the absolute reserve. Never interrupt an accepted quest,
// transfer or active lock. This is separate from a low-health retreat.
export function fieldFatigue(c) {
  const m = c.memory;
  const readings = [];
  let unlock, step, clearUntil = 0;
  function finish(reason) {
    const run = m.fatigue;
    if (!run) return;
    const value = c.stats?.vitals?.[3]?.current;
    c.emit("fatigue-end", { reason, elapsedMs: c.now - run.start,
      change: Number.isFinite(value) ? value - run.before : undefined });
    delete m.fatigue;
    unlock = false;
    step = null;
    clearUntil = 0;
    readings.length = 0;
    if (reason === "timeout") m.fatigueAfter = c.now + 60000;
  }
  function observe(pose) {
    const fraction = staminaFraction(c.stats), hp = c.stats?.vitals?.[1];
    if (!c.research || !m.quests.earlyExit || fraction == null || !(hp?.current > 0) ||
        !pose?.objCellId || isEnvCellId(pose.objCellId) || m.recoveringSince != null ||
        m.withdrawing || m.assignment || m.roaming?.departing) {
      finish(m.withdrawing ? "withdrawal" : "interrupted");
      readings.length = 0;
      return false;
    }
    if (m.fatigue) {
      // While the bot actually walks away, avoid acquiring successive
      // groups at arm's length. A stall or a combat lock ends the renewal.
      if (c.goal?.conserve && c.bot?.router?.state === "WALK" && !c.bot.combat.locked &&
          (!step || distance(pose,step) >= 2)) {
        step = { ...pose };
        clearUntil = c.now + 4000;
      }
      if (fraction >= .20) finish("recovered");
      else if (c.now - m.fatigue.start >= 90000) finish("timeout");
      return !!m.fatigue;
    }
    while (readings.length && c.now - readings[0].at > 20000) readings.shift();
    const rapid = readings.some(r => r.fraction - fraction >= .05);
    if (!readings.length || c.now - readings.at(-1).at >= 500)
      readings.push({ at: c.now, fraction });
    if (m.pending || m.fatigueAfter > c.now || fraction > .12 || (fraction > .05 && !rapid) ||
        c.goal?.quest || c.goal?.search || c.goal?.investigation || c.goal?.nest) return false;
    m.fatigue = { start: c.now, before: c.stats.vitals[3].current };
    step = { ...pose };
    unlock = true;
    c.emit("fatigue", { stamina: m.fatigue.before, fraction, rapid, hp: hp.current });
    return true;
  }
  function clearing() {
    if (!m.fatigue || c.bot.combat.locked) return false;
    if (unlock) {
      unlock = false;
      clearUntil = c.now + 4000;
    }
    return c.now < clearUntil;
  }
  return { observe, finish, clearing };
}

export function fieldRest(c) {
  const { host, combat } = c.bot;
  const posture = postureStudy(c);
  let quietSince, lastHp, reason, probe, checkAfter = 0;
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
      !m.roaming?.departing && !m.assignment && !(m.exploreUntil > c.now) &&
      pose?.objCellId && !isEnvCellId(pose.objCellId) && c.bot.kernel?.action !== "Supplies";
    const purpose = withdrawing ? key : tired ? staminaKey : undefined;
    const quiet = purpose && hp > 0 && !(hp < lastHp) && !combat.locked &&
      (host.nearbyRangeM >= 48 || host.nearbyRangeM === 0) && combat.underAttack?.() === false &&
      !live.some(p => p.kind === "creature" && !isEnvCellId(p.objCellId) && distance(pose, p) <= 48);
    posture.observe(goal, quiet && withdrawing && (host.nearbyRangeM >= 60 || host.nearbyRangeM === 0) &&
      !live.some(p => p.kind === "creature" && distance(pose, p) <= 60));
    lastHp = hp;
    if (reason !== purpose) quietSince = undefined;
    reason = purpose;
    if (quiet) quietSince ??= c.now;
    else quietSince = undefined;
    if (probe) {
      if (!quiet || reason !== probe.reason || m.pending || m.assignment || goal ||
          distance(pose,probe.pose) > 2 || c.now - probe.at > 5500) finishProbe(false);
      else if (c.now - quietSince >= 5000) finishProbe(true);
    }
    if (!goal) return;
    // A lock, hit, movement or a new arrival ends a rest as soon as the
    // observer sees it, even while another kernel slot owns the actions.
    if (resting) {
      if (!quiet || reason !== staminaKey || distance(pose, goal) > 2) return c.finish("superseded");
      if (fraction >= (goal.conserve ? .20 : .10) || c.now - goal.start >= 20000)
        c.finish(c.stats.vitals[3].current > goal.initialStamina ? "success" : "dry");
    } else if (!quiet || !withdrawing || distance(pose, goal) > 2) {
      c.finish(!withdrawing && hp > goal.initialHp ? "success" : "superseded");
    } else if (c.now - goal.start >= 30000) {
      c.finish(hp > goal.initialHp ? "success" : "dry");
    }
  }
  function option(pose) {
    if (quietSince == null || c.now - quietSince < 5000 || c.memory.cooldown[reason] > c.now) return;
    if (reason === staminaKey) return { ...pose, key: staminaKey, kind: "recover", score: 60,
      distance: 0, initialStamina: c.stats.vitals[3].current };
    return { ...pose, key, kind: "recover", score: 40, distance: 0, initialHp: lastHp };
  }
  // A 48 m walk takes about seven seconds. A quiet endpoint may be lost
  // before the next decision if we immediately start another walk. Wait
  // only for the remainder of the existing five-second safety check.
  function settle(pose, first) {
    const m = c.memory;
    if (!c.research || !(m.withdrawing || m.fatigue) || quietSince == null ||
        c.now - quietSince >= 5000 || c.now < checkAfter || m.cooldown[reason] > c.now ||
        m.assignment || m.pending || c.goal || first?.kind !== "scout" ||
        first.quest || first.investigation || first.search || first.nest) {
      finishProbe(false);
      return false;
    }
    probe ??= { at: c.now, reason, pose: { ...pose } };
    return true;
  }
  function tick(goal) {
    if (host.snap.combatMode === 1) return posture.begin(goal);
    if (goal.requestedAt == null) {
      goal.requestedAt = c.now;
      host.ChangeCombatMode(1);
    } else if (c.now - goal.requestedAt >= 5000) c.finish("failure");
  }
  function finish(goal, outcome) {
    if (goal.key === staminaKey) {
      quietSince = undefined;
      c.memory.cooldown[staminaKey] = c.now + 120000;
      const change = staminaFraction(c.stats) != null ? c.stats.vitals[3].current - goal.initialStamina : undefined;
      c.emit("stamina-rest", { outcome, elapsedMs: c.now - goal.start, change });
      return;
    }
    if (outcome !== "success") {
      quietSince = undefined;
      c.memory.cooldown[key] = c.now + (outcome === "superseded" ? 15000 : 120000);
    }
    const change = lastHp - goal.initialHp;
    c.emit("rest-result", { outcome, elapsedMs: c.now - goal.start, change,
      ...posture.finish(goal, outcome, change) });
  }
  return { observe, option, settle, tick, finish, interrupt: posture.interrupt };
}
