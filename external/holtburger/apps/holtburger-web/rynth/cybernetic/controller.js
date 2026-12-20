import { ClientEventKind as K } from "../../scene3d/client_event_kinds.js";
import { drive } from "./drive.js";
import { Execution } from "./execution.js";
import { freshMemory, observe, progress, record, stage } from "./memory.js";
import { visit } from "./grounds.js";
import { assignment, newExperience, observer } from "./learning.js";
import { portalSpaceActive } from "../portal_gate.js";
import { INCAPABLE_NO_MODE } from "../combat_loop.js";
import { learnYield, noticeYield } from "./yields.js";
import { evidence, replayProspects } from "./prospect.js";
import { indoorReceipt } from "./dungeons.js";
import { observeMarket } from "./economy.js";
import { examineDoor } from "./doors.js";

// Standing at a block boundary can legitimately change the next pose's
// landblock. A dungeon in another region, however, cannot be the landing.
export function nearLanding(cell, destination) {
  return !!cell && !!destination && Math.abs((cell >>> 24) - (destination >>> 24)) <= 1 &&
    Math.abs((cell >>> 16 & 255) - (destination >>> 16 & 255)) <= 1;
}

export function installController(bot, options = {}) {
  const { variant = "adaptive", seed = 1, memory = freshMemory(seed) } = options;
  const host = bot.host;
  const execution = variant === "adaptive" && options.execution && Object.values(options.execution).some(Boolean)
    ? new Execution(options.execution, options.monotonic) : null;
  const events = [];
  let routeRevision=0, acceptedRevision=-1;
  const learning = variant === "adaptive" && options.learning && options.learning !== "off" ? options.learning : null;
  let teach;
  const facts = new Map(), missing = new Set();
  // A decision can run on the same tick as a first sighting, before
  // asynchronous fact lookup. Apply the ACC level and risk checks on
  // that first choice too. goals() still checks the live name and kind.
  if (variant === "adaptive") for (const row of options.research?.creatureFacts || [])
    facts.set(row.wcid,{...row,via:"entity"});
  const emit = (type, data = {}) => {
    const e = { at: memory.elapsed, type, ...data };
    if (["arrival","death","door-blocked","door-crossed","door-check","aura-result","trophy-result",
      "trophy-pickup","dungeon-result","journey-result"].includes(type) ||
      type==="confirmed" && ["study","buy","sell"].includes(e.kind)) routeRevision++;
    if (variant === "adaptive") observeMarket(memory, type, e);
    if (variant === "adaptive" && memory.quests.earlyExit &&
        (type === "xp" || type === "death" || type === "combat-yield"))
      evidence(memory.prospects ??= replayProspects([]), type, e);
    if (type==="combat-yield" && memory.dungeons?.open) indoorReceipt(memory.dungeons.open,e);
    events.push(e);
    if (events.length > 1000) events.shift();
    controller.researchEvent?.(type, e);
    if (teach && type !== "feedback") teach(type, e);
  };
  // The live and offline observers consume the same ordered events.
  // Never carry an unfinished reward across a login.
  if (learning) {
    memory.experience = options.experience || newExperience();
    teach = observer(memory.experience, ({ arm, mean, reward, duration, shift }) =>
      emit("feedback", { arm, mean, reward, duration, shift }), memory.metrics.lastXpMs);
  } else delete memory.experience;
  let last, stats, state, nextAt = 0, disposed = false, missingLevel = false, receiptHint;
  let kills = 0, loot = 0, landing, hold;
  let notification;
  const paid=new Map();
  let pendingXp = [];
  const recentXp = () => {
    pendingXp = pendingXp.filter(entry => memory.elapsed - entry.at <= 8000);
    return pendingXp;
  };
  const consumeRecentXp = () => {
    const total = recentXp().reduce((sum, entry) => sum + entry.gain, 0);
    pendingXp = [];
    return total;
  };
  const creatureLevelOf = (wcid, guid) => {
    const known = controller.research?.creatureLevels?.[wcid];
    if (known > 0) return known;
    const live = Number(guid && host.TryGetCreatureLevel?.(guid));
    return live > 0 ? live : undefined;
  };
  let surveyedCell, surveyedLevel;
  // A respawn can leave the client walking and trading normally while
  // every combat mode request fails. Count distinct kernel stand-downs
  // from this login only. A successful stance or kill ends the check.
  let afterDeath;
  function modeStuck(status) {
    if (!afterDeath || memory.recoveringSince != null) return false;
    if (bot.combat.kills !== afterDeath.kills || host.snap?.combatMode > 1) {
      afterDeath = null;
      return false;
    }
    const blocked = status?.incapable === INCAPABLE_NO_MODE;
    if (blocked && !afterDeath.blocked) {
      afterDeath.failures++;
      emit("mode-refused", { attempts: afterDeath.failures });
    }
    afterDeath.blocked = blocked;
    return blocked && afterDeath.failures >= 2 && memory.elapsed - afterDeath.at >= 120000 &&
      !bot.combat.underAttack?.() &&
      (memory.lastRefresh == null || memory.elapsed - memory.lastRefresh >= 900000) &&
      !hold && !bot.combat.locked && bot.kernel.action === "Progression";
  }
  function holdClock(reason) {
    last = null;
    notification=controller.opponent=undefined;
    pendingXp = [];
    if (hold !== reason) emit("clock-hold", { reason });
    hold = reason;
  }
  const controller = {
    execution,
    get suspended() { return !!(hold || landing || disposed || bot.kernel.operatorHeld); },
    research: variant === "adaptive" ? options.research : null,
    routeMode: options.routeMode || "off",
    get routeStale() {return acceptedRevision!==routeRevision;},
    setRoutes({routes,revision}) {
      controller.routes=routes;
      acceptedRevision=revision;
    },
    memory, emit, bot, variant, academy: options.academy ?? "auto", exitRefs: options.exitRefs, outfit: options.outfit,
    expedition: variant === "adaptive" ? options.expedition : null,
    townTasks: variant === "adaptive" ? options.townTasks : null,
    get experiment() { return learning ? assignment(learning, options.learningStart || 0, memory.elapsed) : null; },
    get stats() { return stats; },
    get now() { return memory.elapsed; },
    // The kernel can confirm a kill and yield movement between two sheet
    // samples. Compare counters from this login, never a lifetime total.
    get killPending() { return bot.combat.kills > kills; },
    facts, atlas: options.atlas ?? [],
    requestFact(wcid) {
      if ((variant === "atlas" || variant === "adaptive") && !facts.has(wcid)) missing.add(wcid);
    },
    setAtlas(rows) {
      controller.atlas = rows;
      for (const row of rows) missing.delete(row.wcid);
    },
    setFacts(ids, rows) {
      for (const id of ids) { facts.set(id, null); missing.delete(id); }
      for (const row of rows) facts.set(row.wcid, row);
    },
    // The regional query covers 13 blocks in each direction. Refresh on
    // leaving the adjacent blocks, including a portal out of an interior.
    needsGrounds(pose) {
      const cell = pose?.objCellId;
      return !!(options.refreshGrounds && controller.research && memory.level > 1 &&
        cell && (cell & 65535) <= 64 && (surveyedLevel !== memory.level ||
          (surveyedCell & 65535) > 64 || !nearLanding(cell, surveyedCell)));
    },
    setVitals({ level, cell, guide, grounds, suppliers }) {
      if (!controller.research || level !== memory.level) return;
      if (grounds) {
        controller.research.regional = grounds;
        surveyedCell = cell;
        surveyedLevel = level;
      }
      if (!guide) return emit("ground-query", { level, regional: grounds?.length });
      controller.research.vitals = guide;
      if (suppliers) controller.research.suppliers = suppliers;
      emit("vital-query", { level, threshold: guide.levels[level], costs: guide.costs.length,
        stamina: !!guide.stamina, healing: !!guide.healing, burden: !!guide.burden,
        rest: !!guide.rest, healthRest:!!guide.healthRest, vitae: !!guide.vitae,
        regional:grounds?.length, suppliers:suppliers?.length, refs: guide.levelRefs[level] });
    },
    sample() {
      // Health checks alone cannot see a functioning loop stuck in a room.
      // Allow one clean refresh per 15 minutes of persistent strategic stall.
      const mismatch = landing && !landing.reported && memory.elapsed - landing.at >= 8000;
      const stalled = state === "diagnose" && memory.elapsed - (memory.lastRefresh || 0) >= 900000;
      const combat = bot.combat.status;
      const refused = modeStuck(combat);
      const pinned = !hold && controller.fieldRefresh?.();
      const refresh = variant !== "baseline" && !bot.kernel.operatorHeld && !memory.pending &&
        !!(mismatch || refused || pinned || stalled);
      if (refresh) {
        memory.lastRefresh = memory.elapsed;
        afterDeath = null;
        if (mismatch) {
          landing.reported = true;
          emit("landing-mismatch", { destination: landing.cell, pose: host.snap?.pose, duration: memory.elapsed - landing.at });
        }
      }
      return {
        needsGrounds: controller.needsGrounds(host.snap?.pose),
        query: Array.from(missing).slice(0, 256), refresh, held: !!bot.kernel.operatorHeld,
        refreshReason: refresh ? (mismatch ? "landing mismatch" : refused ? "combat mode after respawn" :
          pinned ? "stationary field walk" : "persistent stagnation") : undefined,
        memory, events: events.splice(0), state, action: bot.kernel.action, hold,
        ...(execution?.metrics && {execution:execution.snapshot()}),
        goal: controller.goal?.key, pose: host.snap?.pose, hp: stats?.vitals[1]?.current,
        fieldContext: controller.fieldContext?.(host.snap?.pose), stock:controller.routeStock?.(),
        routeRevision:options.routeMode && options.routeMode!=="off" ? routeRevision : undefined,
        maxHp: stats?.vitals[1]?.max,
        stamina: stats?.vitals[3]?.current, maxStamina: stats?.vitals[3]?.max,
        mana: stats?.vitals[5]?.current, maxMana: stats?.vitals[5]?.max,
        unspent: stats?.unspentXp, pack: controller.pack?.(), router: bot.router.status, combat,
      };
    },
    dispose() { disposed = true; controller.leave?.("Stopped"); controller.detach?.(); },
  };
  host.onEvent(e => {
    if (disposed) return;
    // Never dispatch from inside an event callback. Keep only the order
    // identity; the next heartbeat will verify the effect independently.
    if (execution?.timing && memory.pending &&
        (e.kind===K.INVENTORY_UPDATED || e.kind===K.ENTITY_ATTACHED || e.kind===K.ENTITY_DETACHED ||
         e.kind===K.VENDOR_OPENED || e.kind===K.DOOR_STATE_CHANGED))
      receiptHint=memory.pending;
    if (e.kind===K.CHAT_RECEIVED && e.u32b===6 && controller.opponent)
      notification=notification==null ? e : false;
    if (e.kind === K.DEATH && e.u32 && e.u32 === host.GetPlayerId()) {
      execution?.reset();
      landing = null;
      memory.trail = null;
      pendingXp = [];
      memory.metrics.deaths++;
      if (variant === "adaptive" && memory.quests.earlyExit)
        afterDeath = { at: memory.elapsed, kills: bot.combat.kills, failures: 0 };
      memory.lossAt = memory.elapsed;
      if (controller.goal) record(memory, controller.goal.key, "death", memory.elapsed - controller.goal.start);
      emit("death", { pose: host.snap?.pose, goal: controller.goal?.key });
      controller.died?.();
    }
    if (e.kind === K.TELEPORT_ARRIVED) {
      execution?.reset();
      controller.dungeonArrival?.(e.u32);
      delete memory.roaming;
      memory.trail = null;
      pendingXp = [];
      memory.streetPose = memory.blockedExit = null;
      if (variant !== "baseline" && bot.loot?.abandonApproach?.()) emit("loot-walk-ended");
      if (memory.recoveringSince != null && e.u32 && landing?.cell !== e.u32)
        landing = { cell: e.u32, at: memory.elapsed };
      const g = controller.goal;
      emit("arrival", { cell: e.u32, goal: g?.key });
      // Portal collision may teleport us before we sample contact. A player
      // death relinquishes the route before the lifestone arrival event.
      if (["recall", "travel","portal-recall"].includes(memory.pending?.kind)) memory.pending.destination = e.u32;
      else if (memory.pending?.kind === "portal" || memory.pending?.quest === "earlyExit")
        memory.pending.arrived = memory.pending.expected ? e.u32 : true;
      else if (g?.kind === "portal") {
        // The dungeon observer waits for a matching live pose. A shortcut
        // may deposit us outside, even in the next landblock.
        if (g.dungeon) return;
        if (g.destination && e.u32 >>> 16 !== g.destination) {
          controller.finish("unexpected");
          return;
        }
        if (g.quest) memory.quests[g.quest] = true;
        progress(memory);
        controller.finish("success");
      }
    }
    if (e.kind === K.DOOR_STATE_CHANGED) emit("door-state", { guid: e.u32, open: !!e.u32b });
    if (e.kind === K.OBJECT_APPRAISED) {
      const order = memory.pending;
      const reply = examineDoor(host,order,e.u32);
      if (reply) {
        if (reply.locked) order.locked = true;
        if (reply.open) order.appraisedOpen = true;
        emit("door-appraisal",reply);
      }
    }
    if (e.kind === K.VENDOR_OPENED && memory.pending?.kind === "shop" && memory.pending.guid === e.u32)
      memory.pending.opened = true;
    // ACE cannot execute a kit during an active recall. A refusal
    // releases the supply hold, without proving a successful return.
    if (e.kind === K.USE_FAILED && ["recall","tie","portal-recall"].includes(memory.pending?.kind))
      memory.pending.refused = true;
    if (e.kind === K.CHAT_RECEIVED || e.kind === K.USE_FAILED) controller.dungeonDenial?.(e.u32);
    if (e.kind === K.USE_FAILED || e.kind === K.USE_DONE || e.kind === K.PORTAL_SPACE_ENTERED)
      emit("answer", { kind: e.kind, code: e.u32, key: memory.pending?.key,
        error: e.kind === K.USE_FAILED ? e.text?.slice(0, 90) : undefined });
    if (e.text) controller.message?.(e.text,e.kind===K.CHAT_RECEIVED ? e.u32 : undefined);
    if (e.kind === K.CHAT_RECEIVED && e.text) controller.supplyMessage?.(e.text);
  });
  host.onTick(() => {
    if (disposed) return;
    // Router → kernel → here. Even a skipped slot or thrown decision must
    // settle its deferred stop before this frame returns to the game.
    if (execution) {
      bot.router.settleArrival?.();
      const pose = host.snap?.pose;
      const active = stats && !controller.suspended && pose && host.IsPlayerReady() && !portalSpaceActive(host);
      execution.heartbeat(active ? controller.phase?.() : null, pose, bot.router.state === "WALK");
    }
    const now = Date.now();
    const hint=receiptHint;
    receiptHint=undefined;
    if (now < nextAt) {
      if (hint && hint===memory.pending && stats && !controller.suspended &&
          !controller.killPending && memory.recoveringSince==null && host.snap?.pose &&
          host.IsPlayerReady() && !portalSpaceActive(host))
        controller.checkReceipt?.(hint);
      return;
    }
    nextAt = now + 500;
    if (bot.kernel.operatorHeld) return holdClock("operator");
    if (!host.snap?.pose || !host.IsPlayerReady()) return holdClock("player");
    if (portalSpaceActive(host)) return holdClock("portal");
    stats = host.TryGetPlayerStats();
    if (!stats?.vitals?.[1]) return holdClock("vitals");
    // The login sheet can report the level-one fallback and zero XP
    // until the first new XP update. Keep only this character's already
    // observed level for route eligibility. Never infer a spendable balance.
    if (!(stats.level > 1) && !stats.totalXp && memory.level > 1 && memory.lastXp > 0) {
      if (!missingLevel) emit("sheet-fallback", { level: memory.level });
      missingLevel = true;
      stats = { ...stats, level: memory.level, totalXp: 0, unspentXp: 0 };
    } else if (!stats.level || stats.totalXp == null) {
      return holdClock("level");
    } else if (missingLevel) {
      emit("sheet-current", { level: stats.level });
      missingLevel = false;
    }
    hold = undefined;
    const dt = last == null ? 0 : Math.max(0, now - last);
    last = now;
    const previousXp = memory.lastXp;
    const target=controller.opponent, notice=notification;
    notification=undefined;
    observe(memory, stats, dt, emit);
    // A death in the Drudge Hideout restored HP while the rendered client
    // continued walking the old dungeon. Wait for a consistent player pose
    // before recording a respawn, learning locations or starting a new trip.
    // A fresh login receives its own pose and carries no stale landing.
    if (landing && !nearLanding(host.snap.pose.objCellId, landing.cell)) return;
    landing = null;
    const status = bot.kernel.status;
    if (variant === "adaptive" && memory.recoveringSince == null && stats.vitals[1]?.current > 0)
      visit(memory.grounds ??= {}, host.snap.pose, memory.elapsed, status.kills - kills);
    if (variant==="adaptive" && memory.lastXp>previousXp && !memory.pending && memory.recoveringSince==null) {
      const gain=memory.lastXp-previousXp;
      const direct=status.kills===kills+1 && bot.combat.lastKillGuid && controller.killed?.(bot.combat.lastKillGuid);
      const wcid=direct || status.kills===kills && notice && target && target.guid!==bot.combat.lastKillGuid &&
        noticeYield(target,notice,host.snap.pose,memory.elapsed,gain,controller.research?.listed?.[target.wcid],
          memory.yields?.[target.wcid],paid.get(target.wcid));
      if (wcid) {
        const total = gain + consumeRecentXp();
        if (direct) paid.set(wcid,total);
        learnYield(memory.yields ??= {}, wcid, total);
        emit("combat-yield", { wcid, gain: total, level: stats.level, ...(!direct && {source:"killer-notification"}),
          creatureLevel: creatureLevelOf(wcid, bot.combat.lastKillGuid), pose: host.snap.pose });
      } else {
        pendingXp.push({ at: memory.elapsed, gain });
        recentXp();
      }
    } else if (variant === "adaptive") {
      recentXp();
    }
    if (target && (memory.lastXp!==previousXp || memory.elapsed-target.at>2000 ||
        memory.pending || status.kills!==kills || notice!=null)) controller.opponent=undefined;
    if (status.kills > kills || status.looted > loot) {
      const confirmed = status.kills > kills ? status.kills - kills : 0;
      const killGuid = confirmed ? bot.combat.lastKillGuid : 0;
      memory.metrics.kills += status.kills - kills;
      memory.metrics.loot += status.looted - loot;
      kills = status.kills;
      loot = status.looted;
      if (variant === "adaptive" && confirmed) {
        const directWcid = killGuid && controller.killed?.(killGuid);
        const goal = controller.goal;
        const wcid = directWcid || (goal?.kind === "hunt" && killGuid === goal.guid && goal.wcid);
        const carried = consumeRecentXp();
        if (wcid && carried > 0 && !memory.pending && memory.recoveringSince == null) {
          paid.set(wcid, carried);
          learnYield(memory.yields ??= {}, wcid, carried);
          emit("combat-yield", { wcid, gain: carried, level: stats.level,
            creatureLevel: creatureLevelOf(wcid, killGuid), pose: host.snap.pose });
        }
      } else if (variant === "adaptive") {
        recentXp();
      }
      progress(memory, false);
      emit("activity", { kills, loot });
    }
    const next = stage(memory);
    if (state !== next) {
      state = next;
      emit("stage", { state, pose: host.snap.pose, status: state === "diagnose" ? status : undefined });
      controller.escalate?.(state);
    }
    controller.observe?.();
  });
  if (variant !== "baseline") drive(controller);
  emit("session", { variant, seed, learning, trained: memory.experience?.count });
  return controller;
}
