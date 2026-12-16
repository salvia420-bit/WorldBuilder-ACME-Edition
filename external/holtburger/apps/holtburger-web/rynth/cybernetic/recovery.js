// The local ACE simulation gives lower regeneration while running or in
// combat. Try standing at an already clear endpoint, never walk to a saved
// resting spot. The sheet and nearby scan decide whether to continue.
import { distance } from "./trail.js";
import { isEnvCellId } from "../nav_frame.js";
import { exhausted } from "./provision.js";

const key = "recover::field";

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

export function fieldRest(c) {
  const { host, combat } = c.bot;
  let quietSince, lastHp;
  function observe(pose, live, withdrawing) {
    const hp = c.stats?.vitals?.[1]?.current;
    const goal = c.goal?.kind === "recover" && c.goal;
    const quiet = withdrawing && hp > 0 && !(hp < lastHp) && !combat.locked &&
      (host.nearbyRangeM >= 48 || host.nearbyRangeM === 0) && combat.underAttack?.() === false &&
      !live.some(p => p.kind === "creature" && !isEnvCellId(p.objCellId) && distance(pose, p) <= 48);
    lastHp = hp;
    if (quiet) quietSince ??= c.now;
    else quietSince = undefined;
    if (!goal) return;
    // A lock, hit, movement or a new arrival ends a rest as soon as the
    // observer sees it, even while another kernel slot owns the actions.
    if (!quiet || distance(pose, goal) > 2) {
      c.finish(!withdrawing && hp > goal.initialHp ? "success" : "superseded");
    } else if (c.now - goal.start >= 30000) {
      c.finish(hp > goal.initialHp ? "success" : "dry");
    }
  }
  function option(pose) {
    if (quietSince == null || c.now - quietSince < 5000 || c.memory.cooldown[key] > c.now) return;
    return { ...pose, key, kind: "recover", score: 40, distance: 0, initialHp: lastHp };
  }
  function tick(goal) {
    if (host.snap.combatMode === 1) return;
    if (goal.requestedAt == null) {
      goal.requestedAt = c.now;
      host.ChangeCombatMode(1);
    } else if (c.now - goal.requestedAt >= 5000) c.finish("failure");
  }
  function finish(goal, outcome) {
    if (outcome !== "success") {
      quietSince = undefined;
      c.memory.cooldown[key] = c.now + (outcome === "superseded" ? 15000 : 120000);
    }
    c.emit("rest-result", { outcome, elapsedMs: c.now - goal.start, change: lastHp - goal.initialHp });
  }
  return { observe, option, tick, finish };
}
