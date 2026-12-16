import { buildStitchedGraphFromWasm, edgeKey } from "../indoor_router.js";
import { approach, approachStep, detour } from "./outdoor.js";
import { streetRouter } from "./streets.js";
import { senseDoors, doorOnPath, doorGraph, doorWalls, crossedDoor } from "./doors.js";
import { isEnvCellId } from "../nav_frame.js";
import { portalSpaceActive } from "../portal_gate.js";
import { distance, distanceToGoal, goals, shortScout, tile, route, sidestep, advancement, sealedFloor, stranded } from "./planner.js";
import { record, progress } from "./memory.js";
import { count, healingKit, makeRoom, marketRoute, needsShop, rememberStock, reserveSlots, roomForKit, shopOrder, surplus, tradeRoom } from "./economy.js";
import { transactions } from "./actions.js";
import { trace } from "./trail.js";
import { provision } from "./provision.js";
import { supplySearch } from "./resupply.js";
import { outfit, loreOrder } from "./outfit.js";
import { expedition, isProof } from "./expedition.js";
import { fieldGoals, supplyKey, trinket } from "./fieldwork.js";
import { nestGoals, noteNest } from "./nest.js";
import { sameObject } from "./necklace.js";
import { development } from "./development.js";
import { laboratory } from "./experiment.js";
import { abandonOnWithdrawal, blockedScout, fieldRange, fieldStranded, observeRoaming, repeatedPull,
  retreatOptions, roamOptions, turnScout } from "./roaming.js";
import { fieldRoutes } from "./terrain.js";
import { fieldStudy } from "./prospect.js";
import { origin, prioritize } from "./learning.js";
import { fieldRest, fieldWithdrawal, fieldFatigue } from "./recovery.js";

function nearby(h) {
  const rows = [];
  for (const guid of h.NearbyGuids()) {
    if (h.ObjectIsPlayer(guid)) continue;
    const p = h.TryGetObjectPosition(guid);
    if (!p) continue;
    const flags = h.TryGetObjectDescFlags(guid);
    const kind = flags & 0x200 ? "vendor" : flags & 0x1000 ? "door" : flags & 0x40000 ? "portal"
      : h.TryGetObjectIntProperty(guid, 1) === 16 && h.ObjectIsAttackable(guid)
        && h.TryGetTargetHealthFraction(guid) !== 0 ? "creature" : "other";
    rows.push({ ...p, guid, kind, name: h.TryGetObjectName(guid), wcid: h.TryGetObjectWcid(guid) });
  }
  return rows;
}

export function drive(c) {
  const { bot, memory: m, emit } = c;
  const { host: h, router, combat, kernel } = bot;
  const adaptive = c.variant === "adaptive";
  const tx = transactions(c);
  const supplies = provision(c);
  const rest = fieldRest(c);
  const withdrawal = fieldWithdrawal(c);
  const clothes = adaptive && c.outfit && c.outfit !== "off" ? outfit(c) : null;
  const lab = c.research && laboratory(c, clothes);
  const growth = lab && clothes && development(c, lab, clothes);
  if (lab) {
    c.researchEvent = lab.event;
    c.confirmRaise = growth?.confirmed;
  }
  const trip = expedition(c, c.expedition);
  const study = lab && !trip ? fieldStudy(c) : null;
  const fatigue = lab && !trip ? fieldFatigue(c) : null;
  let conserving = false;
  const search = adaptive && !trip ? supplySearch(c) : null;
  const streets = streetRouter();
  let doors = [], views = new Map(), passageAttempt;
  function observed(graph) {
    if (!graph || !doors.length) return graph;
    if (!views.has(graph)) views.set(graph,doorGraph(graph,doors));
    return views.get(graph);
  }
  let region;
  const buildings = new Map();
  function geometry(cell) {
    if (!isEnvCellId(cell)) return null;
    const lb = cell >>> 16;
    let entry = buildings.get(lb);
    if (entry && (entry.graph || c.now < entry.retryAt)) return entry;
    entry = { retryAt: c.now + 15000, loadingUntil: c.now + (adaptive ? 8000 : 3000) };
    buildings.set(lb, entry);
    const fetchEnvCells = globalThis.__hbSceneWasm?.fetchEnvCellsInLandblock;
    buildStitchedGraphFromWasm([cell], { fetchEnvCells, expand: false }).then(g => {
      entry.graph = g;
      if (!g) emit("geometry-missing", { lb });
    }).catch(() => emit("geometry-missing", { lb })).finally(() => { entry.loadingUntil = 0; });
    return entry;
  }
  function plan(pose, goal, blocked) {
    const cell = isEnvCellId(pose.objCellId) ? pose.objCellId : goal.objCellId;
    const entry = geometry(cell);
    // A hunt can start immediately while the preferred shop is still
    // loading. A brief wait avoids abandoning the trip on the first tick.
    if (entry?.loadingUntil > c.now && !entry.graph) return undefined;
    return route(observed(entry?.graph), pose, goal, blocked);
  }
  let items = [], live = [], next = 0, nextRaise = 0, lastTaskKill, previousLock;
  c.killed = id => live.find(p => p.guid === id && p.kind === "creature")?.wcid || h.TryGetObjectWcid(id);
  c.pack = () => {
    const room = h.TryGetPackRoomCached?.();
    if (room) return { free: room.freeItemSlots, mainFree: room.main.free,
      burdenPercent: h.TryGetBurden(), pyreals: count(items, 273),
      kits: items.filter(healingKit).length, spares: surplus(items, m).length,
      lootState: bot.loot?.state, refused: bot.loot?.refusedPickups, empty: bot.loot?.emptyCorpses };
  };
  let walk, anchor, anchorAt, waitingDoor;
  m.objective = null; // refresh GUIDs and route from live state on login
  const owns = () => walk && router.route === walk;
  function stopWalk() {
    // A portal collision parks the router before the arrival event. A
    // parked final leg would resume on the far side, carrying the client
    // away from the outdoor entrance and even past its next respawn.
    if (owns() && (router.state === "WALK" || router.state === "PORTAL")) router.cancel();
    walk = null;
  }
  function start(legs) {
    router.follow(legs);
    walk = router.route;
    anchor = h.snap.pose;
    anchorAt = c.now;
  }
  c.finish = outcome => {
    const g = c.goal;
    if (!g) return;
    stopWalk();
    waitingDoor = null;
    if (g.kind === "recover") rest.finish(g, outcome);
    if (adaptive && m.quests.earlyExit && !trip) blockedScout(m, h.snap.pose, g, outcome);
    if (g.kind === "shop") {
      // A wall on the way to the healer says nothing about the shopkeeper
      // on this side. Give a failed destination its own cooldown.
      if (outcome !== "success") {
        const previous = m.places[g.key]?.streak || 0;
        m.cooldown[g.key] = c.now + Math.min(600000, 120000 * (previous + 1));
        if (g.counter) (m.counterAfter ??= {})[g.wcid] = c.now + 900000;
      }
      m.shopAfter = c.now + (outcome === "success" ? 1500 : 3000);
      // At an outdoor merchant, the sale cooldown used to leave only a
      // scout trip eligible. Stay in reach for the next stock check.
      if (adaptive && outcome === "success") next = Math.max(next, m.shopAfter);
      c.vendor = null;
    }
    lab?.finish(outcome, h.snap.pose);
    const duration = c.now - g.start;
    if (g.kind === "revisit" && outcome !== "success") m.cooldown[g.key] = c.now + 180000;
    record(m, g.key, outcome, duration, m.lastXp - g.initialXp);
    if (adaptive && g.kind === "shop") {
      const site = m.places[g.key];
      if (outcome === "success" || outcome === "unavailable") delete site.failedEntrance;
      // A failure on the way to town is not evidence against a doorway.
      else if (g.entrance && ["blocked", "timeout"].includes(outcome) &&
               !isEnvCellId(h.snap.pose.objCellId) && distance(h.snap.pose, g.entrance) < 6)
        site.failedEntrance = { ...g.entrance, at: c.now };
    }
    // A sole exit cannot be replaced with another destination. In the
    // Sanamar shop a later retry opened the door after three failures.
    if (adaptive && g.kind === "leave") {
      if (outcome === "success") m.blockedExit = null;
      else if (outcome === "blocked" || outcome === "timeout") {
        const { objCellId, x, y, z } = g;
        m.blockedExit = { objCellId, x, y, z, at: c.now };
      }
      if (m.places[g.key].streak >= 3) m.cooldown[g.key] = c.now + 30000;
    }
    if (outcome === "success") progress(m, false);
    if (outcome !== "success" || g.kind === "hunt")
      m.cooldown[g.key] = Math.max(m.cooldown[g.key] || 0, c.now + 12000);
    emit("outcome", { key: g.key, outcome, duration, pose: h.snap.pose, turned: g.turned });
    c.goal = null;
    m.objective = null;
  };
  c.leave = reason => {
    rest.interrupt(c.goal);
    stopWalk();
    if (reason === "Unwedge") c.finish("blocked");
  };
  c.died = () => {
    study?.finish("death");
    fatigue?.finish("death");
    conserving = false;
    rest.interrupt(c.goal);
    delete m.roaming;
    lab?.finish("death");
    trip?.died();
    if (c.townTasks && m.polar && !m.quests.polarReward) m.polar.deaths++;
    if (c.townTasks?.nest && m.nest && !m.nest.ended && !m.quests.mukkirReward) m.nest.deaths++;
    waitingDoor = null;
    c.vendor = null;
    if (m.pending) {
      emit("interrupted", { key: m.pending.key, reason: "death" });
      m.pending = null;
      h.releaseItemAction("cybernetic");
    }
    m.recoveringSince = c.now;
    if (bot.loot) bot.loot.deferNewCorpses = true;
    if (h.snap.pose) m.danger = { pose: h.snap.pose, until: c.now + 120000 };
    stopWalk();
    c.goal = null;
    m.objective = null;
  };
  c.escalate = state => {
    if (state === "work") return;
    emit("diagnostic", { state, objective: m.objective, pending: m.pending, pose: h.snap.pose,
      nearby: live.slice(0, 20), equipment: items.filter(i => i.equipMask).map(i => i.wcid) });
    if (trip && ["hub", "outside"].includes(m.trip.phase) && c.now - m.trip.at < 90000) return;
    if (study?.travelling && c.goal?.journey) return;
    // The XP watchdog can fire in the middle of a productive rest,
    // label it a failure and block recovery for another two minutes.
    // Its own observer checks the 30 s bound and threats on this tick.
    if ((state === "replan" || state === "relocate") && c.goal?.kind === "recover" &&
        c.now - c.goal.start <= 31000) {
      emit("continue-rest", { state });
      return;
    }
    if (adaptive && state === "replan" && c.goal?.kind === "shop" && c.now - c.goal.start < 60000) {
      // Sanamar crossed the gate and closed 89 m of a 99 m walk just
      // as the strategic clock expired. Keep the ordinary walk limits.
      const remaining = distance(h.snap.pose, c.goal);
      const closed = c.goal.distance - remaining;
      if ((remaining <= 12 && closed >= 12) || (remaining <= 96 && closed >= 60)) {
        emit("continue-shop", { remaining });
        return;
      }
    }
    if (state === "replan" && c.goal?.committed && c.now - c.goal.start < 60000 &&
        distance(h.snap.pose, c.goal.departure) >= 12) {
      // The best gate can be in the opposite direction. Preserve a
      // moving return, subject to the normal blockage and death checks.
      emit("continue-return", { remaining: distance(h.snap.pose, c.goal) });
      return;
    }
    if (state === "relocate" && c.goal?.kind === "revisit" && c.now - c.goal.start < 60000) {
      const remaining = distance(h.snap.pose, c.goal);
      if (remaining <= 48 && c.goal.distance - remaining >= 12) {
        // The five-minute boundary once sent us back towards the shop
        // after closing 52 m of an 84 m return trip. Keep the normal
        // movement and goal timeouts, and leave combat acquisition on.
        emit("continue-return", { remaining });
        return;
      }
    }
    if (!m.pending) c.finish("timeout");
    if (state === "relocate" || state === "diagnose") m.exploreUntil = c.now + 60000;
    else if (c.now - m.taskProgress < 120000) m.exploreUntil = c.now + 20000;
  };
  // A nearby monster on the far side of a dungeon wall is not a valid
  // straight-line stick target. Let the path planner approach it first.
  // Clear the training room once the token is in the pack. Fighting every
  // replacement golem here previously starved the return trip indefinitely.
  let lootWindow = 0, priorKills = combat.kills, withdrawing = m.withdrawing === true;
  const returning = () => !m.quests.earlyExit && ((!m.quests.central && (m.quests.training || items.some(i => i.wcid === 12709))) ||
    (m.quests.foreman && !m.quests.wasp && items.some(i => i.wcid === 13089)));
  // At the Sanamar doorway the outdoor scan acquired the same target
  // on every step outside, sending the character straight back indoors.
  // Finish the short crossing before scanning. An active lock still wins.
  const crossing = () => c.goal?.kind === "leave" && c.goal.clearUntil > c.now;
  const oldRange = combat.acquireRangeFn;
  combat.acquireRangeFn = range => {
    const normal = oldRange?.(range) ?? range;
    if (combat.kills > priorKills) {
      priorKills = combat.kills;
      lootWindow = c.now + 6000;
    }
    if (m.recoveringSince != null || m.pending?.kind === "recall" || trip?.focus() || returning() || crossing() || m.exploreUntil > c.now ||
        (lootWindow > c.now && !bot.loot?.deferNewCorpses)) return 0;
    if (c.goal?.search || c.goal?.quest === "polarStart" || c.goal?.quest === "polarReward" ||
        (c.goal?.nest && c.goal.kind === "talk")) return Math.min(normal, 4);
    if (trip && m.trip.phase === "outside" && c.now - m.trip.at < 90000) return Math.min(normal, 4);
    if (adaptive && m.quests.earlyExit && !trip) {
      if (withdrawing && withdrawal.clearing()) return 0;
      const acquisition = fieldRange(normal, h.snap?.pose, c.goal, m.roaming, withdrawing);
      if (conserving && fatigue.clearing()) return 0;
      if (conserving || study?.travelling) return Math.min(acquisition, 4);
      // Let the current encounter resolve. Only the next acquisition on
      // this walk has to wait until we are within the transit perimeter.
      return c.goal?.closeApproach && !combat.locked ? Math.min(acquisition, 5) : acquisition;
    }
    return Math.min(normal, isEnvCellId(h.snap?.pose?.objCellId) ? 3.5 : 24);
  };
  // Count time actually spent looting. Slow travel or a long fight should
  // never by itself cause the next corpse to be skipped. Academy quest drops
  // take precedence. The VT loop retains any pending pickup through CONFIRM.
  let lastLook = c.now, lastLoot = m.metrics.loot;
  function checkLoot(pose) {
    if (!bot.loot) return;
    bot.loot.reserveSlots = m.quests.earlyExit || !isEnvCellId(pose.objCellId) ? reserveSlots : 0;
    const dt = c.now - lastLook;
    lastLook = c.now;
    // Back off before the run-speed modifier reaches zero at 200%.
    // A dead band prevents oscillation after a strength increase or sale.
    const burden = h.TryGetBurden?.();
    const training = !m.quests.earlyExit && isEnvCellId(pose.objCellId);
    const hold = adaptive && !training && Number.isFinite(burden) &&
      burden >= (m.burdenHold ? 160 : 175);
    if (hold !== !!m.burdenHold) {
      m.burdenHold = hold;
      emit(hold ? "load-hold" : "load-clear", { burden });
    }
    if (isEnvCellId(pose.objCellId) || lastLoot !== m.metrics.loot || m.recoveringSince != null) {
      m.dryLootMs = 0;
      m.deferLootUntil = 0;
    } else if (kernel.action === "Loot" && !(m.deferLootUntil > c.now)) {
      m.dryLootMs = (m.dryLootMs || 0) + dt;
      if (m.dryLootMs >= 45000) {
        m.dryLootMs = 0;
        m.deferLootUntil = c.now + 45000;
        m.metrics.lootPauses = (m.metrics.lootPauses || 0) + 1;
        emit("loot-pause", { until: m.deferLootUntil, pack: c.pack() });
      }
    }
    lastLoot = m.metrics.loot;
    bot.loot.deferNewCorpses = hold || withdrawing || conserving || !!study?.travelling ||
      !!m.roaming?.departing || m.deferLootUntil > c.now || (m.pending?.kind === "unwear") ||
      !!m.headChange || m.pending?.kind === "removeHead" ||
      m.recoveringSince != null || m.pending?.kind === "recall" || !!trip?.focus();
  }
  c.observe = () => {
    const pose = h.snap.pose;
    m.startCell ??= pose.objCellId;
    if (adaptive && m.recoveringSince == null) {
      // A kill while escaping still earns XP. It must not recreate
      // the destination that withdrawal just retired.
      const earned = m.metrics.lastXpMs === c.now;
      if (earned && m.withdrawing) emit("retreat-xp", {});
      m.trail = trace(m.trail, pose, earned && !m.withdrawing);
      if (m.quests.earlyExit && !isEnvCellId(pose.objCellId)) m.streetPose = { ...pose, at: c.now };
    }
    // Returning to the lifestone resets location, not quest completion.
    if (pose.objCellId === m.startCell && m.quests.central) {
      m.quests.central = false;
      emit("return-to-start", { pose });
    }
    const lb = pose.objCellId >>> 16;
    if (lb !== region) {
      region = lb;
      for (const block of buildings.keys()) {
        if (Math.abs((lb >>> 8) - (block >>> 8)) > 1 || Math.abs((lb & 255) - (block & 255)) > 1)
          buildings.delete(block);
      }
    }
    geometry(pose.objCellId);
    if (c.now >= (m.pruneAfter || 0)) {
      m.pruneAfter = c.now + 60000;
      for (const [id, p] of Object.entries(m.seen)) if (c.now - p.at > 600000) delete m.seen[id];
      for (const [key, until] of Object.entries(m.cooldown)) if (c.now >= until) delete m.cooldown[key];
    }
    if (m.lastTile !== tile(pose)) {
      m.lastTile = tile(pose);
      if (!m.visits[m.lastTile]) {
        m.metrics.discoveries++;
        progress(m, false);
      }
      m.visits[m.lastTile] = (m.visits[m.lastTile] || 0) + 1;
    }
    const previous = items;
    items = h.TryGetPlayerInventory();
    const hp = c.stats?.vitals?.[1];
    withdrawing = withdrawal.observe(pose, hp, adaptive && !trip && m.quests.earlyExit,
      items.length > 0 && !items.some(healingKit));
    conserving = !!fatigue?.observe(pose);
    if (conserving && study.travelling) study.finish("fatigue");
    study?.observe(pose);
    checkLoot(pose);
    search?.(pose, hp, items);
    // Item GUIDs can eventually be reused by the server. Forget a removed
    // item before considering any new copy for resale.
    if (m.loot && items.length) {
      const held = new Set(items.map(i => String(i.guid)));
      for (const id of Object.keys(m.loot)) if (!held.has(id)) delete m.loot[id];
    }
    if (previous.length && items.length) {
      for (const i of items) {
        if (previous.some(old => old.guid === i.guid)) continue;
        emit("inventory", { wcid: i.wcid, name: i.name, amount: i.stackSize });
        if (i.guid === bot.loot?.pendingItem || i.guid === bot.loot?.lastPickup) (m.loot ??= {})[i.guid] = i.wcid;
      }
    }
    supplies(items, previous);
    clothes?.survey(items);
    // Keep the previous observation until we attribute the kill. A corpse
    // swap can already have removed the defeated entity from the live list.
    if (c.goal?.kind === "hunt" && m.metrics.kills > c.goal.initialKills) {
      const g = c.goal;
      const guid = combat.lastKillGuid;
      const wcid = live.find(p => p.guid === guid)?.wcid || h.TryGetObjectWcid(guid);
      const matched = (!!guid && guid === g.guid) || (!!wcid && wcid === g.wcid && distance(pose, g) < 32);
      emit("hunt-result", { key: g.key, guid, wcid, matched });
      g.initialKills = m.metrics.kills;
      if (matched) c.finish("success");
      else if (adaptive && m.quests.earlyExit && !trip && !g.investigation && !g.quest &&
          !g.nest && !isEnvCellId(pose.objCellId) && !m.pending) c.finish("superseded");
    }
    if (trip && combat.lastKillGuid)
      trip.target(live.find(p => p.guid === combat.lastKillGuid)?.wcid || h.TryGetObjectWcid(combat.lastKillGuid));
    const taskKill = combat.lastKillGuid && combat.lastKillGuid !== lastTaskKill ? c.killed(combat.lastKillGuid) : null;
    lastTaskKill = combat.lastKillGuid;
    live = nearby(h);
    doors = senseDoors(h,live,m);
    views.clear();
    if (passageAttempt) {
      const duration = c.now - passageAttempt.at;
      if (duration > 15000 || m.recoveringSince != null) passageAttempt = null;
      else if (crossedDoor(passageAttempt,pose)) {
        emit("door-crossed", { duration, source: passageAttempt.source,
          confirmed: !!(h.TryGetObjectState(passageAttempt.door.guid) & 4) });
        passageAttempt = null;
      }
    }
    if (adaptive && m.quests.earlyExit && combat.locked !== previousLock) {
      previousLock = combat.locked;
      const target = previousLock && live.find(p => p.guid === previousLock);
      if (target && !isEnvCellId(pose.objCellId)) {
        emit("field-lock", {
          metres: distance(pose, target), goal: c.goal?.kind, departing: !!m.roaming?.departing,
          withdrawing: withdrawing || undefined,
        });
        if (!trip && !withdrawing && c.goal?.kind === "hunt") {
          const repeat = repeatedPull(c.goal, pose, target, c.now, hp?.current,
            h.TryGetTargetHealthFraction(target.guid), combat.underAttack?.());
          if (repeat) emit("repeated-pull", repeat);
        }
      }
    }
    if (c.townTasks) {
      const task = c.townTasks;
      noteNest(c, pose, live, taskKill);
      const chest = live.find(p => p.wcid === task.chest && p.name === task.chestName);
      if (chest && !m.chestSeen) {
        m.chestSeen = true;
        emit("task-chest", { wcid: chest.wcid, kind: chest.kind, distance: distance(pose, chest) });
      }
      if (task.quarry && m.polar && !m.polar.ended && !m.quests.polarReward) {
        if (taskKill === task.quarry.wcid) {
          m.polar.kills++;
          m.polar.last = c.now;
          emit("task-kill", { task: "polar", kills: m.polar.kills });
        }
        const sighting = live.find(p => p.wcid === task.quarry.wcid && p.name === task.quarry.name);
        if (sighting && !m.polar.first) {
          m.polar.first = c.now;
          emit("task-sighting", { wcid: sighting.wcid, pose, after: c.now - m.polar.start });
        }
        if (sighting && c.goal?.search && !m.pending) c.finish("superseded");
        if (m.polar.count < 10 && m.polar.kills < 10 && (c.now - m.polar.last > 300000 ||
            c.now - m.polar.start > 900000 || m.polar.deaths >= 2)) {
          m.polar.ended = c.now;
          emit("task-end", { ...m.polar });
        }
      }
    }
    for (const p of live) {
      if (p.wcid) c.requestFact(p.wcid);
      if (!p.wcid || !["creature", "vendor", "portal"].includes(p.kind)) continue;
      const key = p.wcid + ":" + tile(p);
      const known = m.seen[key];
      if (known && known.at + 10000 > c.now) continue;
      const { guid, ...location } = p;
      m.seen[key] = { ...location, at: c.now, observations: (known?.observations || 0) + 1 };
    }
    tx.reconcile(pose, items);
    if (adaptive && m.quests.earlyExit && !trip) {
      rest.observe(pose, live, withdrawing);
      if (conserving && !combat.locked && !m.pending && !c.goal?.conserve &&
          abandonOnWithdrawal(c.goal, pose)) c.finish("superseded");
      if (withdrawing && !combat.locked && !m.pending && abandonOnWithdrawal(c.goal, pose)) {
        if (c.goal.kind === "shop") emit("defer-sale", { metres: distance(pose, c.goal) });
        c.finish("superseded");
      }
      const ready = hp?.current >= hp?.max * .55 && !conserving && !study?.travelling &&
        !(lab && m.assignment) && !(m.danger?.until > c.now) &&
        !c.goal?.quest && !c.goal?.investigation && !c.goal?.search && !c.goal?.nest;
      const departing = m.roaming?.departing;
      observeRoaming(m, pose, ready, emit);
      if (!departing && m.roaming?.departing && !m.pending &&
          ["hunt", "revisit", "retrace", "scout"].includes(c.goal?.kind)) c.finish("superseded");
    }
    trip?.observe(pose, items, live);
    if (m.recoveringSince != null && c.now > m.recoveringSince + 5000 && c.stats.vitals[1]?.current > 0) {
      m.recoveringSince = null;
      m.metrics.respawns = (m.metrics.respawns || 0) + 1;
      m.metrics.recoveries++;
      emit("respawn", { pose });
    }
    lab?.observe(items, live, owns() && router.state === "WALK");
    growth?.observe();
  };

  // A failed trip can end a few seconds before a scout walks straight
  // past the merchant. Direct observation supersedes the *travel* failure,
  // never an unavailable item, rejected transaction, or failed vendor use.
  function reconsiderShop(pose) {
    if (c.goal && c.goal.kind !== "scout" && c.goal.kind !== "hunt") return;
    if (!m.quests.earlyExit || m.exploreUntil > c.now) return;
    for (const p of live) {
      if (p.kind !== "vendor" || !p.wcid || pose.objCellId !== p.objCellId || distance(pose, p) >= 2.7) continue;
      const key = "shop:" + p.wcid + ":" + tile(p);
      if (!(m.cooldown[key] > c.now) ||
          !["blocked", "unreachable", "timeout"].includes(m.places[key]?.outcome)) continue;
      const room = tradeRoom(h, items, m);
      if (!needsShop(items, m, room) || !marketRoute(p, key, distance(pose, p), room, adaptive ? m : undefined, items).priority) continue;
      delete m.cooldown[key];
      emit("shop-in-reach", { key });
      c.finish("superseded");
      return;
    }
  }

  function exclusions() {
    const blocked = new Set();
    for (const [edge, until] of Object.entries(m.edges || {})) {
      // The upstairs Hub landing has a single exit. Give a door with
      // no observed open bit a short pause, then test actual passage.
      // Its use cooldown still applies, so we won't toggle it shut.
      if (trip && m.trip.phase === "hub" && region === c.expedition.hub &&
          until > c.now && until - c.now < 114000) continue;
      if (c.now < until) blocked.add(edge);
      else delete m.edges[edge];
    }
    return blocked;
  }

  function choose(pose) {
    const graph = observed(buildings.get(region)?.graph);
    const experiment = c.experiment;
    const gap = c.now - (m.metrics.lastXpMs || 0);
    const health = c.stats.vitals[1];
    const eligible = experiment && m.quests.earlyExit && !isEnvCellId(pose.objCellId) &&
      health?.current >= health?.max * .4 && !(m.exploreUntil > c.now) &&
      !(h.TryGetBurden?.() >= 185);
    // An empty minute makes a return eligible sooner. A nearby merchant
    // or acute need still has priority and no action interrupts a trade.
    const limitTravel = !!(eligible && experiment.active);
    const seekXp = limitTravel && gap >= 60000;
    const recent = adaptive ? Object.values(m.seen).filter(p =>
      p.objCellId >>> 16 === region && c.now - p.at < 600000) : [];
    const inputs = { pose, graph, live, items, stats: c.stats, memory: m, adaptive, nearbyRangeM: h.nearbyRangeM,
      facts: c.facts, academy: c.academy, exitRefs: c.exitRefs, room: tradeRoom(h, items, m),
      atlas: [...recent, ...(c.atlas ?? []), ...(lab?.grounds(pose) || [])] };
    // Use the same random heading for both lists. Only the actual
    // decision advances the character's saved generator.
    const standard = limitTravel ? goals({ ...inputs, memory: { ...m } })[0] : null;
    const ranked = goals({ ...inputs, seekXp, limitTravel, yields: experiment?.active ? m.yields : null });
    // Try a different frontier during a stall. Keep reachable fallback
    // goals when all remaining scouts belong to another portal component.
    const fallback = m.exploreUntil > c.now &&
        !ranked.some(g => g.kind === "retrace" || g.kind === "revisit" || g.quest === "exitOffer" || g.quest === "earlyExit")
      ? [...ranked.filter(g => g.kind === "scout"), ...ranked.filter(g => g.kind !== "scout")] : ranked;
    const tasks = fieldGoals(c.townTasks, pose, items, live, m, inputs.room, c.stats);
    tasks.push(...nestGoals(c.townTasks?.nest, m, pose, live));
    const candidates = trip?.goals(pose, items, live, c.atlas) ??
      [...tasks, ...(eligible ? prioritize(fallback, m.experience, gap, experiment.active) : fallback)];
    const pause = adaptive && !trip && m.quests.earlyExit && rest.option(pose);
    if (pause) candidates.push(pause);
    const survey = !!lab && !trip && m.quests.earlyExit && !isEnvCellId(pose.objCellId);
    const walls = survey ? doorWalls(streets.nearby(globalThis.__hbSceneWasm, pose, c.now),doors).solid : [];
    const skipped = {};
    const routes = adaptive && m.quests.earlyExit && !trip && (h.s?.terrainHeightAt || walls.length)
      ? fieldRoutes(candidates, pose, (x,y) => h.s?.terrainHeightAt?.(x,y), walls,
        survey ? g => shortScout(pose, g, m) : undefined, skipped) : candidates;
    const rankedOptions = lab ? lab.rank(inputs, routes, study?.active || conserving) : routes;
    const preferred = withdrawing ? retreatOptions(rankedOptions, pose, live, m)
      : conserving ? retreatOptions(rankedOptions.filter(g => g.kind !== "shop" || g.distance <= 5), pose, live, m)
      : adaptive && !trip ? roamOptions(rankedOptions, m, pose) : rankedOptions;
    const directed = study && m.quests.earlyExit && !withdrawing && !conserving ? study.steer(preferred, pose) : preferred;
    const options = adaptive && m.quests.earlyExit && !trip && !withdrawing && !conserving
      ? turnScout(directed, m, pose) : directed;
    if ((withdrawing || conserving) && rest.settle(pose,options[0])) return;
    const blocked = exclusions();
    for (const g of options) {
      const legs = plan(pose, g, blocked);
      if (legs === undefined) return;
      if (!legs) continue;
      if (g.kind !== "scout") m.exploreUntil = 0;
      c.goal = { ...g, start: c.now, initialXp: m.lastXp, initialKills: m.metrics.kills, attempts: 0 };
      if (directed !== options && g === options[0]) c.goal.turned = true;
      if (withdrawing) c.goal.retreat = true;
      if (conserving) c.goal.conserve = true;
      if ((seekXp || g.extended) && g.kind === "revisit") {
        c.goal.committed = true;
        c.goal.departure = { ...pose };
      }
      if (legs.at(-1).counter) c.goal.counter = legs.at(-1);
      else if (g.kind === "shop" && !isEnvCellId(pose.objCellId) && isEnvCellId(g.objCellId))
        c.goal.entrance = { ...legs[0], objCellId: legs[0].lb };
      m.objective = { key: g.key, name: g.name, kind: g.kind, objCellId: g.objCellId };
      lab?.begin(g, options, pose);
      emit("decision", { ...m.objective, score: g.score, distance: g.distance, counter: c.goal.counter?.counter,
        retreat: withdrawing || undefined,
        conserve: conserving || undefined,
        clearance: g.clearance || undefined,
        journey: g.journey,
        turned: c.goal.turned,
        steepSkipped: skipped.steep || undefined,
        wallsSkipped: skipped.walls || undefined,
        shortStep: g.shortStep,
        diverted: g.diverted,
        avoidedPath: c.goal.avoidedPath,
        supplier: g.supplier, buyer: g.buyer,
        extended: g.extended,
        entrance: c.goal.entrance,
        refs: g.refs, source: origin(g), forecast: g.forecast, yieldBonus: g.yieldBonus || undefined,
        experiment: experiment ? { ...experiment, seekXp,
          reordered: (standard || fallback[0])?.key !== options[0]?.key } : undefined,
        prior: g.via ? { via: g.via, level: g.level, family: g.family,
          difficulty: g.difficulty, behavior: g.behavior } : undefined,
        alternatives: options.filter(o => o !== g).slice(0, 3).map(o => [o.key, o.score]) });
      return;
    }
    next = c.now + 2000;
  }

  const streetVia = (pose, leg) => streets(globalThis.__hbSceneWasm, pose, leg, c.now,
    (x, y) => h.s?.terrainHeightAt?.(x, y),doors);
  function follow(pose) {
    const goal = c.goal;
    if (goal.kind === "recover") return rest.tick(goal);
    const d = distanceToGoal(pose, goal);
    if (goal.kind === "revisit") {
      if (isEnvCellId(pose.objCellId)) return c.finish("superseded");
      if (m.metrics.kills > goal.initialKills && m.lastXp > goal.initialXp)
        return c.finish(d <= 48 ? "success" : "superseded");
      if (d < 4) return c.finish("dry");
    }
    if (goal.kind === "retrace") {
      if (m.lastXp > goal.initialXp) return c.finish("success");
      if (!m.trail || goal.trail !== m.trail) return c.finish("superseded");
      if (d < 4) {
        // Reaching an empty site used to reinforce the same destination
        // indefinitely. A new XP receipt will start the next trail.
        m.trail = null;
        emit("retire-trail", { reason: "empty" });
        return c.finish("dry");
      }
    }
    if (goal.kind === "leave") {
      if (adaptive && d <= 5) goal.clearUntil ??= c.now + 8000;
      if (!isEnvCellId(pose.objCellId) && (!crossing() || d <= 1.65 || d > 5)) return c.finish("success");
    }
    if (goal.kind === "hunt" && returning())
      return c.finish("superseded");
    if (goal.kind === "portal" && !goal.destination && goal.contact && distance(pose, goal.origin) > 12) {
      if (goal.quest) m.quests[goal.quest] = true;
      progress(m);
      c.finish("success");
      return;
    }
    if (d < 3.8 && goal.kind === "portal") { goal.contact = true; goal.origin = pose; }
    // Collision will usually trigger a portal on the last walking leg.
    // Some corners leave the player a metre to one side of its centre.
    // Once that approach has had time to land, try a normal click too.
    if (goal.destination && d < 1.8) goal.besideAt ??= c.now;
    const clickRange = c.now - goal.besideAt >= 1500 ? 1.8 : .65;
    const atCounter = goal.counter && !isEnvCellId(pose.objCellId) &&
      distance(pose, { ...goal.counter, objCellId: goal.counter.lb }) < .85;
    // A thin room can be within three metres from the corridor. Visiting
    // the corridor must not count as successful entry to the room.
    const outsideRoom = adaptive && m.quests.earlyExit && goal.kind === "scout" && !goal.quest &&
      !goal.investigation && !goal.search && !goal.nest && isEnvCellId(goal.objCellId) &&
      pose.objCellId !== goal.objCellId;
    if (!outsideRoom && goal.kind !== "leave" && (atCounter || isEnvCellId(goal.objCellId) === isEnvCellId(pose.objCellId)) &&
        d < (goal.kind === "scout" ? 3 : goal.destination ? clickRange : 2.7)) {
      stopWalk();
      if (goal.kind === "scout") return c.finish("success");
      if (goal.kind === "hunt") return c.finish("dry");
      const target = live.find(p => p.wcid === goal.wcid && p.name === goal.name && distance(pose, p) < 3.8);
      if (!target || (goal.item && !items.some(i => i.guid === goal.item) &&
          !(goal.kind === "chest" && m.quests.pathUnlocked))) return c.finish("missing");
      if (goal.kind === "exchange") {
        const recipient = goal.input ? goal : c.townTasks?.greeter;
        if (!sameObject(target, recipient) || !items.some(i => i.wcid === 33613 && i.guid === goal.item &&
            i.name === "Pathwarden Token" && !i.equipMask)) return c.finish("missing");
      }
      if (goal.trade && (m.submitted?.[goal.quest] || !items.some(i => i.guid === goal.item &&
          i.wcid === goal.trade.input.wcid && i.name === goal.trade.input.name && !i.equipMask &&
          !i.attuned && !i.bonded && !i.validLocations && i.stackSize === 1 && m.loot?.[i.guid] === i.wcid)))
        return c.finish("missing");
      if (goal.quest === "necklace" && (m.necklaceGiven || !sameObject(target, c.expedition?.owner) ||
          !items.some(i => i.guid === goal.item && sameObject(i, c.expedition.relic) && !i.equipMask)))
        return c.finish("missing");
      if (goal.kind === "show" && (!m.trip?.verified || m.trip.shown ||
          target.wcid !== c.expedition?.warden || !items.some(i =>
            i.guid === goal.item && !i.equipMask && isProof(c.expedition, i)))) return c.finish("missing");
      if (atCounter && (goal.objCellId !== target.objCellId || distance(target, goal) > .4 ||
          h.CanUseObject?.(target.guid) === false)) return c.finish("unreachable");
      if (h.snap.combatMode !== 1) {
        h.ChangeCombatMode(1);
        next = c.now + 1000;
        return;
      }
      if (goal.kind === "shop" && c.vendor === target.guid) {
        let stock = [];
        const order = shopOrder(h, target.guid, items, m, (rows, quote) => {
          stock = rows;
          if (adaptive) {
            rememberStock(m, target, rows);
            emit("shop-quote", { key: goal.key, ...quote });
          }
        });
        if (!order) {
          emit("shop-skip", { name: target.name, wcid: target.wcid, stock: stock.length,
            kits: stock.filter(healingKit).map(i => i.wcid) });
          return c.finish("unavailable");
        }
        tx.issue({ key: goal.key, ...order });
        return;
      }
      if (goal.kind === "treasure") {
        const plan = c.expedition;
        if (!sameObject(target, plan?.chest) || target.objCellId >>> 16 !== plan.destination ||
            target.guid !== goal.guid || h.TryGetObjectBoolProperty?.(target.guid, 3) === true) return c.finish("missing");
        const base = { key: goal.key, guid: target.guid, quest: "denLoot" };
        if (h.GetGroundContainerId() !== target.guid) return tx.issue({ ...base, kind: "open" });
        const item = h.GetContainerContents(target.guid).find(i => sameObject(
          { wcid: h.TryGetObjectWcid(i), name: h.TryGetObjectName(i) }, plan.relic));
        if (item) return tx.issue({ ...base, kind: "retrieve", item, wcid: plan.relic.wcid });
        goal.openAt ??= c.now;
        if (c.now - goal.openAt > 4000) {
          h.CloseContainer?.(target.guid);
          c.finish("missing");
        }
        return;
      }
      if (goal.kind === "chest") {
        const expected = goal.container || { wcid: c.townTasks?.chest, name: c.townTasks?.chestName };
        if (!sameObject(target, expected))
          return c.finish("missing");
        // The Pathwarden continues speaking after the key arrives. Using
        // it immediately yielded UseDone without consuming the key.
        if (c.now < m.chestAfter) return;
        const base = { key: goal.key, guid: target.guid, quest: goal.quest };
        if (h.GetGroundContainerId() === target.guid) {
          const item = h.GetContainerContents(target.guid).find(i =>
            trinket({ wcid: h.TryGetObjectWcid(i), name: h.TryGetObjectName(i) }));
          if (item) return tx.issue({ ...base, kind: "retrieve", item });
          goal.openAt ??= c.now;
          if (c.now - goal.openAt > 4000) {
            h.CloseContainer?.(target.guid);
            c.finish("missing");
          }
          return;
        }
        if (m.quests.pathUnlocked) return tx.issue({ ...base, kind: "open" });
        if (items.some(i => i.guid === goal.item && supplyKey(i))) return tx.issue({ ...base, kind: "unlock", item: goal.item });
        return c.finish("missing");
      }
      tx.issue({ key: goal.key, kind: goal.kind, guid: target.guid, name: target.name,
        expected: goal.destination, wcid: goal.proof, expectedXp: goal.proof && c.expedition?.listedXp,
        contract: goal.contract, trade: goal.trade, item: goal.item, before: m.lastXp, quest: goal.quest, from: pose });
      return;
    }
    if (waitingDoor) {
      const { guid, edge, legs } = waitingDoor;
      waitingDoor = null;
      // Recheck the same segment after stopping. Another user can open
      // the door or the server can report a lock during this pause.
      const match = doorOnPath(h,pose,legs,senseDoors(h,live,m));
      const door = match?.door;
      if (door?.guid === guid && door.mode === "use" && (h.TryGetObjectDescFlags(guid) & 0x1000)) {
        if (tx.issue({ kind: "door", state: door.state, range: distance(pose, door),
          open: door.open, locked: door.locked, source: match.source, registered: !!door.part,
          mode: h.snap.combatMode, edge, key: "door:" + guid, guid }))
          passageAttempt = { ...match, at: c.now };
        return;
      }
    }
    if (owns() && goal.approachStep && router.state === "DONE") {
      const step = goal.approachStep;
      if (distance(pose, { ...step, objCellId: step.lb, z: pose.z }) > 3) return c.finish("blocked");
      emit("approach-step", { kind: goal.kind, remaining: d });
      walk = null;
    }
    if (!owns()) {
      let legs = plan(pose, goal, exclusions());
      if (legs === undefined) return;
      if (!legs?.length) return c.finish("unreachable");
      if (adaptive && m.quests.earlyExit && !trip && (goal.kind === "shop" || goal.kind === "revisit")) {
        goal.approachStep = approachStep(pose, legs[0], (x, y) => h.s?.terrainHeightAt?.(x, y));
        if (goal.approachStep) legs = [goal.approachStep];
      }
      // Use the same gate search when leaving a known shopping area,
      // including ordinary walks after two minutes of failed progress.
      // A retreat cannot wait for cold building meshes.
      const leavingTown = !withdrawing && !trip && m.quests.earlyExit && d >= 12 &&
        c.now - m.progress >= 120000 && ["scout","hunt"].includes(goal.kind);
      const fromTown = adaptive && (goal.kind === "revisit" || leavingTown) &&
        Object.values(m.seen).some(p => p.kind === "vendor" && distance(pose, p) <= 96);
      goal.retryStreet = null;
      if ((goal.kind === "shop" || goal.quest || goal.search || fromTown) && !isEnvCellId(pose.objCellId)) {
        try {
          const route = adaptive && streetVia(pose, legs[0]);
          if (route === undefined) return;
          if (route === null) goal.retryStreet = legs[0];
          const via = route?.length ? route : approach(h.s, pose, legs[0]);
          emit("approach", { key: goal.key, via, source: route?.length ? "buildings" : "preview" });
          if (via) legs.unshift(...via);
        } catch { emit("preview-missing", { cell: pose.objCellId }); }
      }
      start(legs);
    }
    if (router.state !== "WALK") return c.finish("blocked");
    const remaining = walk.slice(router.leg);
    const match = doorOnPath(h,pose,remaining,doors,adaptive && goal.kind === "shop" && !goal.attempts);
    const door = match?.door;
    if (door?.mode === "blocked") {
      stopWalk();
      if (goal.blockedDoor === door.guid) return c.finish("blocked");
      goal.blockedDoor = door.guid;
      emit("door-avoid", { source: match.source, locked: !!door.locked });
      return;
    }
    if (door?.mode === "use") {
      stopWalk();
      // A stop sent in the same tick can cancel the server's move-to-use.
      if (h.snap.combatMode !== 1) h.ChangeCombatMode(1);
      const leg = isEnvCellId(pose.objCellId) &&
        remaining.find(l => isEnvCellId(l.lb) && l.lb !== pose.objCellId);
      waitingDoor = { guid: door.guid, legs: remaining.slice(0,4),
        edge: leg ? edgeKey(pose.objCellId, leg.lb) : undefined };
      next = c.now + 750;
      return;
    }
    if (distance(pose, anchor) > 1) {
      if (goal.detour && d + 1 < goal.detour) {
        goal.detour = false;
        m.metrics.recoveries++;
      }
      anchor = pose;
      anchorAt = c.now;
    } else if (c.now - anchorAt > 3000 && remaining.length) {
      if (goal.attempts >= 3) return c.finish("blocked");
      const attempt = goal.attempts++;
      let preview;
      if (!isEnvCellId(pose.objCellId)) {
        try {
          if (goal.kind === "shop" || goal.kind === "revisit" || goal.search || goal.quest || goal.retryStreet) {
            // A cold load can finish after a preview has already sent us
            // to a wall. Recheck the original outdoor leg on a measured
            // stall, replacing only the local detours before that leg.
            const index = goal.retryStreet ? remaining.indexOf(goal.retryStreet) : -1;
            if (index >= 0) {
              const via = streetVia(pose, goal.retryStreet);
              if (via?.length) {
                emit("approach", { key: goal.key, via, stalled: true, source: "buildings" });
                goal.retryStreet = null;
                goal.detour = d;
                return start([...via, ...remaining.slice(index)]);
              }
            }
            const via = approach(h.s, pose, remaining[0], { stalled: true });
            if (via?.length) {
              emit("approach", { key: goal.key, via, stalled: true });
              goal.detour = d;
              return start([...via, ...remaining]);
            }
          }
          preview = detour(h.s, pose, remaining[0], attempt);
        }
        catch { emit("preview-missing", { cell: pose.objCellId }); }
      }
      const hop = preview || sidestep(pose, remaining[0], attempt);
      emit("detour", { key: goal.key, pose, hop, preview: !!preview });
      goal.detour = d;
      start([hop, ...remaining]);
    }
  }

  const ready = () => c.stats && h.snap.pose && !m.pending && m.recoveringSince == null &&
    !h.snap.busy && !h.snap.castBusy && !portalSpaceActive(h);
  // Reload the local view once before spending mana or giving up the
  // area. A stale scene can hide the creature blocking the character.
  const pinned = () => adaptive && !trip && ready() && !combat.locked && !withdrawing &&
    !c.goal?.investigation && !c.goal?.quest && !c.goal?.search && !c.goal?.nest &&
    fieldStranded(m, h.snap.pose, live, c.stats.vitals[1]);
  const refreshed = () => m.lastRefresh != null && c.now - m.lastRefresh < 900000;
  c.fieldRefresh = () => kernel.action === "Progression" && !refreshed() && pinned();
  function affordable() {
    if (walk || c.now < nextRaise) return;
    if (c.outfit !== "auto" || !clothes) return advancement(c.stats, m);
    const shield = items.find(i => i.equipMask === 0x200000);
    const known = shield && clothes.known.get(shield.guid);
    return loreOrder(c.stats, m) || growth?.choose(items) || advancement(c.stats, m, {
      shieldAL: known && known.wcid === shield.wcid && known.name === shield.name ? known.armor : null,
      kits: items.some(healingKit),
    });
  }
  function spend(raise, duringCombat) {
    nextRaise = c.now + 3000;
    tx.issue({ kind: "raise", ...raise, duringCombat });
    growth?.sent(raise);
  }
  let recallWait, departure;
  function tick() {
    // Let observe() attribute any intervening kill to this goal before
    // treating arrival as dry, resuming a stale walk or choosing a new one.
    if (next > c.now || !ready() || c.killPending) return;
    next = c.now + 250;
    const pose = h.snap.pose;
    if (trip && !combat.locked && trip.focus() && c.goal) c.finish("superseded");
    if (!combat.locked && !walk && !c.goal) {
      const order = clothes?.order(items);
      if (order) {
        if (h.snap.combatMode !== 1) {
          h.ChangeCombatMode(1);
          next = c.now + 1000;
          return;
        }
        return tx.issue(order);
      }
      if (trip) {
        const journey = trip.order(pose, items, !clothes || clothes.ready());
        if (journey) {
          if (h.snap.combatMode !== 1) {
            h.ChangeCombatMode(1);
            next = c.now + 1000;
            return;
          }
          if (!departure || distance(pose, departure.pose) > .3) {
            departure = { pose: { ...pose }, at: c.now };
            return;
          }
          if (c.now - departure.at < 1500) return;
          departure = null;
          tx.issue(journey);
          if (m.pending) trip.sent(journey);
          return;
        }
        departure = null;
        if (trip.focus()) return;
      }
    }
    reconsiderShop(pose);
    if (!walk && !c.goal) {
      if (adaptive && !combat.locked && h.RecallToLifestone &&
          (stranded(buildings.get(region)?.graph, pose, m) ||
           (!trip && sealedFloor(buildings.get(region)?.graph, pose, m, live)) ||
           (refreshed() && c.now - m.lastRefresh >= 30000 && pinned()))) {
        // ACE interrupts the recall if we move during its animation.
        // First stop issuing trips, then check actual displacement.
        if (!recallWait || distance(pose, recallWait.pose) > .3) {
          recallWait = { pose: { ...pose }, at: c.now };
          return;
        }
        if (c.now - recallWait.at < 1500) return;
        recallWait = null;
        tx.issue({ kind: "recall", key: "recall", from: pose });
        return;
      }
      recallWait = null;
      if (bot.loot?.reserveSlots) {
        const room = h.TryGetPackRoomCached?.();
        const merge = makeRoom(items, m, room);
        if (merge) return tx.issue(merge);
        if (adaptive && h.MoveItemToContainer) {
          const makeQuestRoom = trip?.reserve?.() || ((c.townTasks || lab) && items.some(i => i.wcid === 33613 || supplyKey(i)));
          const move = roomForKit(items, m, room, makeQuestRoom);
          if (move) return tx.issue(move);
        }
      }
      const charm = items.find(trinket);
      if ((c.townTasks || lab) && charm?.validLocations === 0x4000000 && !items.some(i => i.equipMask & 0x4000000) &&
          !(m.cooldown.trinket > c.now))
        return tx.issue({ kind: "equip", key: "trinket", item: charm.guid, wcid: charm.wcid, mask: 0x4000000, upgrade: true });
      for (const mask of [0x100000, 0x200000]) {
        if (items.some(i => i.equipMask === mask)) continue;
        const item = items.find(i => i.validLocations === mask && !i.equipMask);
        const key = "equip:" + mask;
        if (item && !(m.cooldown[key] > c.now)) {
          tx.issue({ kind: "equip", key, mask, item: item.guid });
          return;
        }
      }
    }
    const raise = affordable();
    if (raise) return spend(raise, false);
    if (c.goal && c.now - c.goal.start > 120000) c.finish("timeout");
    if (!c.goal && isEnvCellId(pose.objCellId) && m.shopAfter > c.now) return;
    if (!c.goal) choose(pose);
    if (c.goal) follow(pose);
  }
  const slot = {
    name: "Progression",
    // Yield to an active transaction. Once the quest item is secured, leave
    // the room before scanning another body or acquiring another target.
    rank: () => returning() || crossing() || trip?.focus() || m.exploreUntil > c.now ? "beforeCombat" : "beforeIdle",
    enabled: () => true,
    wants: ctx => !ctx.lootPinned && !ctx.buffPinned && (!!owns() || !bot.movementClaimed()),
    tick: () => {
      try { tick(); }
      catch (e) {
        emit("error", { message: String(e.message).slice(0, 180) });
        c.finish("error");
        next = c.now + 5000;
      }
    },
    onLeave: c.leave,
  };
  // Continuous spawns kept the idle slot from running for over six minutes
  // in Holtburg. A rank request needs neither movement nor an item. Borrow
  // one tick using the VTank convention for preserving an active combat loop.
  const invest = {
    name: "Advancement",
    rank: "beforeCombatPinned",
    keepsCombatLoop: true,
    enabled: () => true,
    wants: ctx => (ctx.combatPinned || ctx.threat) && !ctx.lootPinned && !ctx.buffPinned &&
      !!ready() && !!affordable(),
    tick: () => {
      const raise = ready() && affordable();
      if (raise) spend(raise, true);
    },
  };
  kernel.aux.slots.push(slot, invest);
  c.detach = () => {
    rest.interrupt(c.goal);
    trip?.detach();
    bot.vt?.support?.supplies?.setSessionItems?.([]);
    combat.acquireRangeFn = oldRange;
    if (bot.loot) {
      bot.loot.deferNewCorpses = false;
      bot.loot.reserveSlots = 0;
      bot.loot.reservePickup = null;
    }
    for (const owned of [slot, invest]) {
      const index = kernel.aux.slots.indexOf(owned);
      if (index >= 0) kernel.aux.slots.splice(index, 1);
    }
  };
}
