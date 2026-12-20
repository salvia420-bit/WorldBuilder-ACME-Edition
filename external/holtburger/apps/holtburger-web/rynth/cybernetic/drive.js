import { edgeKey } from "../indoor_router.js";
import { buildTune, attemptJumpLeg } from "../goto_compose.js";
import { buildingGraph } from "./stairs.js";
import { approach, approachStep, detour, seaLeg, fixtureBypass, rejoinStreet, resumeApproach, staleShopStep } from "./outdoor.js";
import { streetRouter, portalDetour } from "./streets.js";
import { senseDoors, doorOnPath, doorGraph, doorWalls, crossedDoor, approachDoor, passageBearing, passageEdge,
  retryStep, frameDoor, frameExit, rememberPassage, streetCrossing, atThreshold, vendorFromDoor, portalFromDoor } from "./doors.js";
import { isEnvCellId } from "../nav_frame.js";
import { portalSpaceActive } from "../portal_gate.js";
import { distance, distanceToGoal, goals, prepareScout, shortScout, tile, route, hallBypass, sidestep, indoorSidestep, advancement, sealedFloor, stranded } from "./planner.js";
import { record, progress } from "./memory.js";
import { count, healingKit, makeRoom, marketRoute, needsShop, rememberStock, reserveKit, reserveSlots,
  equipmentRoom, keepLight, meleeBuild, recentTrade, roomForKit, shopOrder, stockRoom, surplus, tradeRoom } from "./economy.js";
import { confirmed, transactions } from "./actions.js";
import { brokerContact, brokerGoal, dueBonus, observeBroker, trackerOrder, trackerUse } from "./broker.js";
import { canDeliver, expectedNote, observeTrophyKill, recordTrophy, trophyGoal, trophyLoot, trophySlots } from "./trophies.js";
import { trace } from "./trail.js";
import { passCamp, watchApproach, newApproach } from "./awareness.js";
import { provision, staminaFraction, supplyBusy } from "./provision.js";
import { supplySearch, supplyReturn, buyerReturn, noteReturn, prepareSupply, movingErrand, shopArrival, protectSupplyRoom, returningStall, stallHeading, townCounters } from "./resupply.js";
import { outfit, loreOrder, gearRank, tuskerWeapon, huntSwap } from "./outfit.js";
import { armorOrder, armorPickup, armorRoom } from "./armor.js";
import { expedition, isProof, staffTrip } from "./expedition.js";
import { fieldGoals, supplyKey, trinket } from "./fieldwork.js";
import { nestGoals, noteNest } from "./nest.js";
import { sameObject } from "./necklace.js";
import { development, healthPriority, travelPriority } from "./development.js";
import { readiness } from "./readiness.js";
import { itemSheet, itemTraining, magicRank } from "./item_magic.js";
import { attuneOrder, stoneGoal } from "./recall_magic.js";
import { reportRecall } from "./contracts.js";
import { lifeSheet, lifeTraining, lifeRank, lifeInventory } from "./life_magic.js";
import { magicInventory, magicNeeds, magicOrder, tryShopStairs } from "./magic_shop.js";
import { noteOrder } from "./trade_notes.js";
import { elixirRoom, lootCeiling, lootFits, staminaNeeds, staminaOrder } from "./stamina.js";
import { rationNeeds, rationOrder, rationTraining, rationRank, rationCraft } from "./rations.js";
import { weaponMagic, weaponReadiness } from "./weapon_magic.js";
import { buyerEntrance, buyerOrder, recordRoute, scoutOrder } from "./route_policy.js";
import { dungeonStudy } from "./dungeons.js";
import { rampDetour } from "./rooms.js";
import { laboratory } from "./experiment.js";
import { abandonOnWithdrawal, blockedScout, clearingDanger, fieldRange, fieldStranded, observeRoaming, repeatedPull,
  retreatOptions, roamOptions, newThreat, saferHeading, turnScout, tryHop, indoorHop, stalledWalk, stalledContact, stalledBystander, recoveryContact,
  elevatedExit, elevatedStall } from "./roaming.js";
import { fieldRoutes } from "./terrain.js";
import { fieldStudy, observeGrounds, scoutContacts, pursuingPeer, preferredPeer, passingThrough, passLowerTarget, travelRange, assignedQuarry, sharedQuarry } from "./prospect.js";
import { origin, prioritize } from "./learning.js";
import { fieldRest, fieldWithdrawal, fieldFatigue, fieldRelease, trappedTraveller, interiorReserve, blockedEscape, fatigueAttacker, blockedPeer } from "./recovery.js";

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
    const level = kind === "creature" ? Number(h.TryGetCreatureLevel?.(guid)) || 0 : 0;
    rows.push({ ...p, guid, kind, name: h.TryGetObjectName(guid), wcid: h.TryGetObjectWcid(guid),
      ...(level > 0 && { level }) });
  }
  return rows;
}

export function drive(c) {
  const { bot, memory: m, emit } = c;
  const { host: h, router, combat, kernel } = bot;
  const flow = c.execution;
  const adaptive = c.variant === "adaptive";
  const tx = transactions(c);
  const supplies = provision(c);
  const rest = fieldRest(c);
  const withdrawal = fieldWithdrawal(c);
  const clothes = adaptive && c.outfit && c.outfit !== "off" ? outfit(c) : null;
  const lab = c.research && laboratory(c, clothes);
  const fitness = lab && readiness(c);
  const growth = lab && clothes && development(c, lab, clothes);
  if (lab) {
    c.researchEvent = lab.event;
    c.confirmRaise = growth?.confirmed;
  }
  let trip = expedition(c, c.expedition);
  const study = lab && !trip ? fieldStudy(c) : null;
  const pickup=bot.loot?.allowPickup;
  if (study && bot.loot) bot.loot.allowPickup=item=>(lootFits(c,item) || armorPickup(c,item)) &&
    (!pickup || pickup.call(bot.loot,item));
  const enchant=study && c.research.itemMagic && weaponMagic(c,tx,clothes?.known);
  // Being hit or evaded is not progress. Use the kernel's engaged-time
  // and damage receipts so a single stalled lock cannot own the campaign.
  // Keep this session-local and preserve any configured positive timeout.
  const timeouts = bot.vt?.options, timer = "TargetNoProgressTimeoutSec";
  const addedTimeout = study && timeouts?.getValue?.(timer) === 0 &&
    timeouts.set?.(timer,35,{source:"campaign"})?.ok;
  const dungeon = lab && !trip ? dungeonStudy(c,study) : null;
  c.dungeonArrival = dungeon?.arrival;
  c.dungeonDenial = dungeon?.denial;
  let transfer = trip || dungeon;
  function startTrip(plan) {
    lab.settle();
    c.expedition=plan;
    trip=transfer=expedition(c,plan);
  }
  if (dungeon && c.research.staff && m.trip?.id==="staff" && m.trip.auto && m.trip.phase!=="done")
    startTrip({...c.research.staff,auto:true,run:m.trip.run,retry:m.trip.retry});
  const fatigue = lab && !trip ? fieldFatigue(c) : null;
  const release = study && fieldRelease(c);
  const trapped = lab && !trip && h.RecallToLifestone && trappedTraveller(c);
  const interior=trapped && interiorReserve(c);
  let rescue, magicState, contacts, nextMagic=0;
  const escaping=()=>rescue?.interior || rescue?.released || rescue?.pinned;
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
    buildingGraph(cell, fetchEnvCells, study && emit).then(g => {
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
    return route(observed(entry?.graph), pose, goal, blocked,
      adaptive && h.s?.terrainHeightAt ? (x,y)=>h.s.terrainHeightAt(x,y) : undefined);
  }
  let items = [], live = [], next = 0, nextRaise = 0, lastTaskKill, previousLock;
  if (study && clothes && c.outfit==="auto")
    c.tuskerWeapon=()=>tuskerWeapon(items,clothes.known,c.stats,h.TryGetPackRoomCached?.());
  if (study) c.routeStock = () => {
    if (!items.length) return;
    const carrying=Object.values(m.trophies || {}).some(t=>!t.paid && items.some(i=>i.guid===t.item));
    return {elixirs:count(items,2470), potions:count(items,378), ...weaponReadiness(c,items),
      ...(c.broker?.active && {brokerSolves:c.broker.solves,brokerPaidThrough:m.broker?.paidThrough,
        brokerDone:c.broker.done}),
      quest:carrying || dueBonus(c) ? "deliver" : m.assignment ? "assigned" :
        m.dungeons?.open?.trophy ? "collect" : "free"};
  };
  let scanAt, scanCell;
  // Sample the last outdoor scan without another host query. A sighting
  // alone says nothing about aggression, a kill, or a successful escape.
  if (study) c.fieldContext = pose => {
    if (!scanCell || scanCell!==pose?.objCellId || isEnvCellId(scanCell) || !c.stats?.level ||
        !(c.now-scanAt>=0 && c.now-scanAt<=2000) || !(h.nearbyRangeM===0 || h.nearbyRangeM>=48)) return;
    const level=c.stats.level;
    const seen={creatures:0,peers:0,above120:0,unknown:0,within12:0,
      underAttack:bot.combat.underAttack?.(),withdrawing:!!m.withdrawing,resting:!!m.fatigue,
      supplierWalk:!!(c.goal?.kind==="shop" && c.goal.restock && c.goal.supplier)};
    for (const p of live) {
      if (p.kind!=="creature" || isEnvCellId(p.objCellId)) continue;
      const d=distance(pose,p);
      if (!(d<=48)) continue;
      const target=c.research.creatureLevels?.[p.wcid];
      seen.creatures++;
      if (d<=12) seen.within12++;
      if (!(target>0)) seen.unknown++;
      else if (target>1.2*level) seen.above120++;
      else if (target>=.8*level) seen.peers++;
    }
    return seen;
  };
  c.killed = id => live.find(p => p.guid === id && p.kind === "creature")?.wcid || h.TryGetObjectWcid(id);
  c.pack = () => {
    const room = h.TryGetPackRoomCached?.();
    if (room) return { free: room.freeItemSlots, mainFree: room.main.free,
      burdenPercent: h.TryGetBurden(), burdenUnits: h.TryGetEncumbrance?.(), pyreals: count(items, 273),
      kits: items.filter(healingKit).length, kitUses:c.kitUses, spares: surplus(items, m).length,
      lootState: bot.loot?.state, refused: bot.loot?.refusedPickups, empty: bot.loot?.emptyCorpses };
  };
  function surveySuppliers(pose) {
    if (study && !isEnvCellId(pose.objCellId) && m.saleVisit?.stall && m.saleVisit.until>c.now &&
        distance(pose,m.saleVisit.stall)<=480 && c.kitUses>=6) return [m.saleVisit.stall];
    if (!study || isEnvCellId(pose.objCellId) || !(c.kitUses<6)) return [];
    if (m.resupply?.stall && distance(pose,m.resupply.stall)<=480 && (m.resupply.until>c.now ||
        m.resupply.until>=c.now-600000 && m.markets?.[m.resupply.key]?.quote?.at>=c.now-600000))
      return [m.resupply.stall];
    return [...(c.research.suppliers || []).filter(p=>distance(pose,p)<=460),
      ...(c.research.outdoorBuyers || []).filter(p=>distance(pose,p)<=240)];
  }
  let walk, anchor, anchorAt, waitingDoor, closing, roomStep, clearedUntil;
  let continuation, preview, modeWait, waitReason, avoidReturn;
  let scannedAt, awaitScan=false;
  const plainScout = g => g?.kind==="scout" && g.objCellId && !isEnvCellId(g.objCellId) &&
    !g.quest && !g.search && !g.investigation && !g.nest && !g.dungeon && !g.retreat &&
    !g.destination && !g.inquiry && !g.enter && !g.fixture &&
    !g.conserve && !g.avoidLevel && !g.supplier && !g.buyer && !g.portalApproach &&
    !g.approachStep && !g.retryStreet && !g.attempts && !g.detour && !g.shortStep;
  const safeField = (pose,walking=false) => pose?.objCellId && !isEnvCellId(pose.objCellId) && m.quests.earlyExit &&
    pose.cellResolved!==false && h.IsPlayerReady() &&
    !awaitScan && !c.suspended && !c.killPending && !trip && !dungeon?.active && !transfer?.focus() &&
    !h.snap.busy && !h.snap.castBusy && m.recoveringSince==null &&
    c.stats?.vitals?.[1]?.current >= .55*c.stats?.vitals?.[1]?.max && staminaFraction(c.stats)>.15 &&
    !lab?.onMission && !waitingDoor && !backout && !passageAttempt && !hopProbe &&
    !conserving && !withdrawing && !m.fatigue && !m.withdrawing && !m.pending &&
    !m.magicSwap && !c.urgentHeal && !rescue && !combat.locked && !combat.underAttack?.() &&
    (walking || !bot.movementClaimed?.()) && !bot.unwedge?.active?.() && !supplyBusy(c) &&
    !(m.danger?.until > c.now) && !live.some(p=>["portal","door","vendor"].includes(p.kind) &&
      distance(pose,p)<8);

  function stageScout(pose) {
    if (!flow?.prepare || !m.quests.earlyExit || !pose?.objCellId || isEnvCellId(pose.objCellId) ||
        c.suspended || c.killPending || trip || dungeon?.active || combat.locked ||
        m.recoveringSince!=null || withdrawing || m.danger?.until>c.now || c.urgentHeal) return;
    // A read-only preview can borrow a wait, but never an actuator. During
    // travel the origin is the predicted endpoint, not the present position.
    const approach = owns() && router.state==="WALK" && plainScout(c.goal) &&
      walk.length===1 && distanceToGoal(pose,c.goal)<=14;
    const stationary = (!c.goal || c.goal.kind==="recover") &&
      (enchant?.busy || c.goal?.kind==="recover" || m.pending && !["travel","portal","recall","portal-recall"].includes(m.pending.kind));
    if (!approach && !stationary) return;
    const origin = approach ? c.goal : pose;
    if (flow.intent && flow.intent.seed===m.seed && c.now-flow.intent.at<=15000 &&
        distanceToGoal(origin,flow.intent.origin)<4) return;
    flow.intent={...prepareScout(origin,m), at:c.now};
    flow.count("prepared");
  }

  function takePreview(pose) {
    const draft=flow?.intent;
    if (!draft) return;
    flow.intent=null;
    if (draft.seed===m.seed && c.now-draft.at<=15000 && safeField(pose) &&
        distanceToGoal(pose,draft.origin)<4) return draft;
    flow.count("discarded");
  }
  let positions = [];
  let backout;
  let hopProbe;
  c.blockedDoor = p => {
    if (adaptive && isEnvCellId(p.pose?.objCellId) && p.edge && p.bearing)
      backout = { p, until: c.now + 3500 };
  };
  m.objective = null; // refresh GUIDs and route from live state on login
  const owns = () => walk && router.route === walk;
  function stopWalk() {
    // A portal collision parks the router before the arrival event. A
    // parked final leg would resume on the far side, carrying the client
    // away from the outdoor entrance and even past its next respawn.
    if (owns() && (router.state === "WALK" || router.state === "PORTAL")) router.cancel();
    walk = null;
    roomStep = null;
    closing = null;
  }
  function start(legs) {
    const continuous=!!(flow?.handoff && plainScout(c.goal) && legs.length===1 &&
      legs[0].lb===c.goal.objCellId && legs[0].x===c.goal.x && legs[0].y===c.goal.y &&
      !legs[0].portal && !legs[0].stitch && !legs[0].stair && !legs[0].edge && safeField(h.snap.pose));
    const previous=continuous && continuation && router.pendingStop===continuation ? continuation : undefined;
    router.follow(legs,{continuous,previous});
    if (flow && router.state==="WALK") {
      flow.command(plainScout(c.goal));
      if (previous) {
        flow.count("handoffs");
        flow.record("handoff",flow.clock()-arrivalAt);
      }
      continuation=null;
    }
    walk = router.route;
    anchor = h.snap.pose;
    positions = [{ ...anchor }];
    anchorAt = c.now;
  }
  c.finish = outcome => {
    const g = c.goal;
    if (!g) return;
    if (flow) {
      flow.wake();
      const ordinary = outcome==="success" && plainScout(g);
      flow.scoutEnd=ordinary ? flow.clock() : null;
      if (!ordinary && !(g.kind==="recover" && outcome==="success")) flow.intent=null;
      if (outcome==="blocked") flow.count("blockedWalks");
      const avoid=flow.visit(ordinary && !g.journey && !m.assignment ? g.key : null,c.now,m.lastXp);
      if (avoid) avoidReturn={key:avoid,until:c.now+12000};
    }
    if (g.broker && g.kind==="talk" && outcome!=="success")
      m.cooldown[g.key]=c.now+300000;
    dungeon?.outcome(g, outcome, h.snap.pose);
    const frame = g.doorFrame;
    if (frame && ["blocked","unreachable"].includes(outcome) &&
        m.places["door:" + frame.guid]?.avoidUntil > c.now)
      c.blockedDoor(frame);
    stopWalk();
    waitingDoor = null;
    if (g.kind === "recover") rest.finish(g, outcome);
    if (adaptive && m.quests.earlyExit && !trip) blockedScout(m, h.snap.pose, g, outcome);
    if (g.kind === "shop") {
      const site=m.markets?.[g.key];
      const finished=study && outcome==="unavailable" && c.vendor && site?.quote?.at===c.now && recentTrade(site,c.now);
      if (g.magicShop && outcome!=="success" && !finished && g.distance>24)
        m.magicShopAfter=c.now+300000;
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
      // Starting a journey during the last three seconds of the
      // stock check hides the healer and component sellers in town.
      if (adaptive && (outcome === "success" || finished)) next = Math.max(next, m.shopAfter);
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
      else if (["blocked", "timeout", "unreachable"].includes(outcome) && !isEnvCellId(h.snap.pose.objCellId)) {
        const failed = g.triedEntrance || (g.entrance && distance(h.snap.pose,g.entrance) < 6 && g.entrance);
        if (failed) site.failedEntrance = { ...failed, at:c.now };
      }
    }
    // A sole exit cannot be replaced with another destination. In the
    // Sanamar shop a later retry opened the door after three failures.
    if (adaptive && g.kind === "leave") {
      if (outcome === "success") m.blockedExit = null;
      else if (outcome === "blocked" || outcome === "timeout") {
        const { objCellId, x, y, z } = g;
        const attempts = m.blockedExit?.at > m.streetPose?.at ? m.blockedExit.attempts || 1 : 0;
        m.blockedExit = { objCellId, x, y, z, at: c.now, attempts:attempts + 1 };
      }
      if (m.places[g.key].streak >= 3) m.cooldown[g.key] = c.now + 30000;
    }
    // The idle scan can run in the same tick that clears the goal.
    // Don't widen an avoidance walk to a 12 m pull between bearings.
    clearedUntil = study && outcome==="success" && g.kind==="scout" &&
      g.avoidLevel>Math.max(c.stats.level+3,1.2*c.stats.level) && c.now-g.start<=12000 &&
      !g.dungeon && !g.quest && !g.search && !g.investigation && !g.nest ? c.now+2000 : 0;
    if (outcome === "success") progress(m, false);
    if (outcome !== "success" || g.kind === "hunt")
      m.cooldown[g.key] = Math.max(m.cooldown[g.key] || 0, c.now + 12000);
    emit("outcome", { key: g.key, outcome, duration, pose: h.snap.pose, turned: g.turned });
    c.goal = null;
    m.objective = null;
  };
  c.leave = reason => {
    router.settleArrival?.();
    if (flow) {
      if (owns() && router.state==="WALK") flow.count("interruptions");
      flow.scoutEnd=null;
      flow.history.length=0;
      flow.intent=null;
      flow.wake();
    }
    if (c.goal?.kind==="recover" && c.goal.postureTrial && !c.goal.postureTrial.invalid)
      c.goal.interruptedBy=reason;
    rest.interrupt(c.goal);
    backout = null;
    stopWalk();
    if (reason === "Unwedge") c.finish("blocked");
  };
  c.died = () => {
    if (growth) m.lossesSinceHealth=[...(m.lossesSinceHealth || []).slice(-1),c.now];
    enchant?.stop();
    backout = null;
    study?.finish("death");
    dungeon?.finish("death");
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
    if (study && state==="replan" && pursuingPeer(c,h.snap.pose,live)) {
      emit("continue-hunt",{wcid:c.goal.wcid,elapsedMs:c.now-c.goal.start});
      return;
    }
    if (dungeon?.active) return; // Per-leg progress, admission and dry-room limits apply.
    if (study && (state==="replan" || state==="relocate") && shopArrival(c,h.snap.pose,live)) return;
    const errand=study && movingErrand(c,h.snap.pose,state);
    if (errand) {
      emit("continue-errand",{kind:c.goal.kind,state,...errand});
      return;
    }
    // The XP watchdog can fire in the middle of a productive rest,
    // label it a failure and block recovery for another two minutes.
    // Its own observer checks the 30 s bound and threats on this tick.
    if ((state === "replan" || state === "relocate") && c.goal?.kind === "recover" &&
        c.now - c.goal.start <= 31000) {
      emit("continue-rest", { state });
      return;
    }
    if (adaptive && state === "replan" && c.goal?.kind === "shop" &&
        (c.now - c.goal.start < 60000 || (c.now - c.goal.reroutedAt < 30000 && c.now - c.goal.start < 100000))) {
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
    // The XP stage can change mid-stride. Apply the exploration bias at
    // the next choice without cancelling a visibly advancing short scout.
    // Retain the stall detector, the diagnosis stage and the leg timeout.
    const moving = flow?.recovery && (state==="replan" || state==="relocate") &&
      owns() && router.state==="WALK" && plainScout(c.goal) && safeField(h.snap.pose,true) &&
      !m.assignment && c.now-c.goal.start<15000 && c.now-anchorAt<1500 &&
      (c.goal.distance-distanceToGoal(h.snap.pose,c.goal)>1 || c.now-c.goal.start<1000);
    if (moving) flow.count("movingReplans");
    else if (!m.pending) c.finish("timeout");
    if (state === "relocate" || state === "diagnose") m.exploreUntil = c.now + 60000;
    else if (c.now - m.taskProgress < 120000) m.exploreUntil = c.now + 20000;
  };
  // A nearby monster on the far side of a dungeon wall is not a valid
  // straight-line stick target. Let the path planner approach it first.
  // Clear the training room once the token is in the pack. Fighting every
  // replacement golem here previously starved the return trip indefinitely.
  let lootWindow = 0, priorKills = combat.kills, withdrawing = m.withdrawing === true;
  let localScan, scanAfter = 0, divertAfter = 0, approachAfter = 0;
  let defence;
  const scans=[];
  const returning = () => !m.quests.earlyExit && ((!m.quests.central && (m.quests.training || items.some(i => i.wcid === 12709))) ||
    (m.quests.foreman && !m.quests.wasp && items.some(i => i.wcid === 13089)));
  // At the Sanamar doorway the outdoor scan acquired the same target
  // on every step outside, sending the character straight back indoors.
  // Finish the short crossing before scanning. An active lock still wins.
  const crossing = () => c.goal?.kind === "leave" && c.goal.clearUntil > c.now;
  const oldRange = combat.acquireRangeFn;
  const oldPreference = combat.preferredTargetFn;
  const oldAvoid = combat.avoidPullFn;
  // A later ordinary scout may finish within pulling range of the
  // creature just avoided. Check this candidate on the combat snapshot,
  // even between goals. Preserve close contacts and actual defence.
  if (study && !oldAvoid) combat.avoidPullFn = (guid,metres,me,pos) => {
    const level=c.stats?.level;
    if (!m.quests.earlyExit || !(level>=10 && metres>2.5) ||
        c.goal?.quest || m.prospects?.open?.trial || !me.objCellId || !pos.objCellId ||
        isEnvCellId(me.objCellId) || isEnvCellId(pos.objCellId)) return false;
    const wcid=h.TryGetObjectWcid(guid),target=c.research.creatureLevels?.[wcid];
    return !m.assignment && target>Math.max(level+3,1.2*level) && combat.underAttack?.()===false ||
      passLowerTarget(c,me,guid,metres,target,wcid);
  };
  if (study && !oldPreference) combat.preferredTargetFn = range => {
    if (c.goal?.kind!=="hunt" || !c.goal.guid || conserving || withdrawing || escaping() ||
        dungeon?.active || crossing() || !(range>2.5)) return;
    // Read the same snapshot as combat. A recent planner frame can
    // already be missing an attacker that has closed to melee range.
    return preferredPeer(c,h.TryGetPlayerPose(),nearby(h),range);
  };
  const oldResync = combat.resyncPeace;
  if (study) combat.resyncPeace = true;
  combat.acquireRangeFn = range => {
    const normal = oldRange?.(range) ?? range;
    if (combat.kills > priorKills) {
      priorKills = combat.kills;
      lootWindow = c.now + 6000;
    }
    if (m.recoveringSince != null || m.pending?.kind === "recall" || (escaping() || interior?.ready) && !combat.locked ||
        transfer?.focus() || returning() || crossing() ||
        (lootWindow > c.now && !bot.loot?.deferNewCorpses)) return 0;
    if (localScan?.until > c.now && !m.pending && !withdrawing && !conserving && !c.urgentHeal)
      return Math.min(normal,12);
    if (study && !trip && !lab?.onMission && !dungeon?.active && !withdrawing && !combat.locked &&
        m.roaming?.barriers?.at(-1)?.until>c.now && combat.underAttack?.()===true &&
        blockedPeer(c,h.snap.pose,nearby(h))) return Math.min(normal,8);
    if (defence?.until>c.now && conserving && !withdrawing && !combat.locked && !c.urgentHeal &&
        fatigueAttacker(c,h.snap.pose,nearby(h))?.guid===defence.guid) return Math.min(normal,6);
    if (m.exploreUntil > c.now) return 0;
    if (c.goal?.search || c.goal?.quest === "polarStart" || c.goal?.quest === "polarReward" ||
        (c.goal?.nest && c.goal.kind === "talk")) return Math.min(normal, 4);
    if (trip && m.trip.phase === "outside" && c.now - m.trip.at < 90000) return Math.min(normal, 4);
    if (adaptive && m.quests.earlyExit && !trip) {
      if (withdrawing && withdrawal.clearing()) return 0;
      // The kernel observes the first snapshot before the campaign has
      // read the sheet. A missing level here used to throw inside the
      // encounter review and silently restore the 40 m default.
      if (study && !c.stats) {
        const initial=fieldRange(normal,h.snap?.pose,c.goal,m.roaming,withdrawing);
        return !combat.locked && combat.underAttack?.()===false ? Math.min(initial,2.5) : initial;
      }
      if (lab && !dungeon?.active && clearingDanger(c,h.snap?.pose,live)) return 0;
      // An expired fatigue timer gives control back to the planner. A
      // fresh 12 m pull during that cooldown can spend the last stamina
      // before we get a single quiet tick to move.
      const depleted = lab && m.fatigueAfter > c.now && staminaFraction(c.stats) <= .12;
      const perimeter = fieldRange(normal, h.snap?.pose, c.goal, m.roaming, withdrawing, depleted);
      const acquisition = study ? travelRange(c,h.snap?.pose,live,perimeter) : perimeter;
      if (conserving && fatigue.clearing()) return 0;
      if (c.urgentHeal && !combat.locked && combat.underAttack?.()===false) return Math.min(acquisition,2.5);
      if (clearedUntil>c.now && !c.goal && !combat.locked && !m.assignment && !m.pending &&
          !dungeon?.active && !m.prospects?.open?.trial && h.snap?.pose?.objCellId &&
          !isEnvCellId(h.snap.pose.objCellId) && combat.underAttack?.()===false)
        return Math.min(acquisition,2.5);
      if (conserving || study?.travelling || dungeon?.travelling) return Math.min(acquisition, 4);
      if (m.dungeons?.open?.trial && !combat.locked) return Math.min(acquisition,4);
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
    if (study && m.magicPack && c.magic?.caster && c.kitUses>=6 && m.quests.earlyExit &&
        (!c.magic.focus || !c.magic.tapers || !c.magic.lead))
      bot.loot.reserveSlots=!c.magic.focus && m.auraAt==null ? 8:5;
    bot.loot.trophy=study && trophyLoot(c,pose,items) || null;
    if (bot.loot.trophy) bot.loot.reserveSlots=2;
    c.trophySlots=study && m.quests.earlyExit && (c.kitUses>=6 || m.trophies) ? trophySlots(c,items) : 0;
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
    // Leave room for travel before reaching the hard load limit. This
    // includes travel to buy the first replacement kit. Sales, training
    // and dungeon departures remain available.
    if (study) c.lootCeiling=lootCeiling(c,items);
    const light = study ? !!(protectSupplyRoom(c,pose,items,burden) || keepLight(m,burden,c.lootCeiling)) :
      !!(c.health?.load && m.quests.earlyExit && items.some(healingKit) &&
        burden >= (m.limitLoot ? 120 : 135));
    if (light !== !!m.limitLoot) {
      m.limitLoot = light;
      emit("loot-limit", { burden, active:light, ceiling:c.lootCeiling });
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
    const limited=light || c.trophySlots>0 && h.TryGetPackRoomCached?.()?.freeItemSlots<=c.trophySlots;
    const bottles=limited && study && m.dungeons?.open?.phase==="inside" && elixirRoom(c,items);
    const proof=trip && c.expedition.camp && m.trip.phase==="hunt";
    bot.loot.deferNewCorpses = hold || c.urgentHeal || limited && !proof && !bot.loot.trophy && !bottles && !(study && armorRoom(c)) ||
      withdrawing || conserving || !!study?.travelling || !!dungeon?.travelling ||
      !!m.roaming?.departing || m.deferLootUntil > c.now || (m.pending?.kind === "unwear") ||
      !!m.headChange || m.pending?.kind === "removeHead" ||
      m.recoveringSince != null || m.pending?.kind === "recall" || !!escaping() || !!trip?.focus();
  }
  c.checkReceipt = order => {
    if (!order.sent || order.quest || order.broker || order.inquiry || order.trade ||
        !["equip","door","shop"].includes(order.kind)) return;
    const pose=h.snap.pose;
    let inventory=items;
    if (order.kind==="equip") {
      inventory=h.TryGetPlayerInventoryCached?.() ?? h.TryGetPlayerInventory();
      // Leave loot, stack changes and inventory discovery to the normal
      // observer. Only accept an isolated equipment change here.
      if (!inventory?.length || inventory.length!==items.length) return;
      const prior = new Map(items.map(i=>[i.guid,i]));
      if (inventory.some(i=>{
        const old=prior.get(i.guid);
        return !old || old.wcid!==i.wcid || old.stackSize!==i.stackSize;
      })) return;
    }
    if (!confirmed(order,{stats:c.stats,items:inventory,pose,host:h})) return;
    tx.reconcile(pose,inventory);
    if (!m.pending) {
      items=inventory;
      flow.count("earlyReceipts");
      flow.wake();
    }
  };
  c.observe = () => {
    const pose = h.snap.pose;
    if (hopProbe && !hopProbe.indoor) {
      const elapsedMs = c.now - hopProbe.at, metres = distance(pose,hopProbe.pose);
      if (elapsedMs >= 8000 || metres >= 2 || m.recoveringSince != null) {
        emit("field-hop-end", { elapsedMs, metres,
          cleared:m.recoveringSince == null && metres >= 2 && metres < 24 && !isEnvCellId(pose.objCellId) });
        hopProbe = null;
      }
    }
    if (owns() && router.state === "WALK" && distance(pose,positions.at(-1)) >= .5) {
      positions.push({ ...pose });
      if (positions.length > 10) positions.shift();
    }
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
    if (study) observeBroker(c);
    if (study && m.quests.earlyExit) m.meleeBuild=meleeBuild(c.stats,items);
    else if (m.meleeBuild) delete m.meleeBuild;
    const hp = c.stats?.vitals?.[1];
    fitness?.observe();
    if (study && c.research.itemMagic) {
      const sheet=c.magic=itemSheet(c,items);
      c.life=lifeSheet(c,items);
      if (sheet) {
        if (m.auraAt!=null) m.practiceXp ??= m.lastXp;
        const state=[sheet.training,sheet.credits,sheet.creditSource,sheet.tier,sheet.caster,sheet.focus,sheet.tapers,sheet.tie,sheet.recall,
          sheet.lastRecall,sheet.primaryTie,sheet.primaryRecall,sheet.secondaryTie,sheet.secondaryRecall,
          c.life?.conversion.training,c.life?.plan].join("/");
        if (state!==magicState || nextMagic<=c.now) {
          const buff=bot.buff?.status;
          const active=h.TryGetSelfEnchantments?.()?.filter(e=>e.remainingS>0 &&
            sheet.auras.some(a=>a.category===e.family)).map(e=>({id:e.spellId,seconds:Math.round(e.remainingS),
              self:!!e.casterGuid && e.casterGuid===h.GetPlayerId?.()}));
          emit("item-magic",{...sheet,conversion:c.life?.conversion,trainingPlan:c.life?.plan,active,
            buffs:buff && {pending:buff.pending,desired:buff.desired,blocked:buff.blocked,enabled:bot.buff.enabled},
            refs:c.research.itemMagic.refs});
          magicState=state;
          nextMagic=c.now+120000;
        }
      }
    }
    const kitless=items.length>0 && !items.some(healingKit);
    // A settled supply rest needs a current scan before the recovery
    // check, even when no journey is active. Reuse it below.
    const nursing=study && kitless && m.withdrawing && c.goal?.key==="recover::field" &&
      hp?.current>=.55*hp.max;
    const prepare=dungeon && kitless && !m.withdrawing && !c.goal && !combat.locked &&
      !(m.supplyRestAfter>c.now) && hp?.current<.81*hp.max;
    const contact=m.supplyRest?.settled || nursing || prepare || trapped && m.fatigue?.early && !combat.locked ||
      study && !combat.locked && !dungeon?.active && (combat.underAttack?.()===true ||
        c.goal?.kind==="scout" && (!c.goal.journey || c.goal.avoidLevel>=1.5*c.stats.level)) ||
      study && m.withdrawing && (m.withdrawalOrigin?.pursuer ||
        m.withdrawalOrigin?.crowd && staminaFraction(c.stats)<=.15) ||
      study && combat.locked && (hp?.current<=.8*hp.max ||
        combat.underAttack?.()===true && staminaFraction(c.stats)<=.4)
      ? nearby(h) : undefined;
    withdrawing = withdrawal.observe(pose, hp, adaptive && (!trip || c.expedition.auto) && m.quests.earlyExit,kitless,contact,
      dungeon && (nursing || prepare) ? ()=>dungeon.refillAfterRest(pose,items,contact) : undefined);
    conserving = !!fatigue?.observe(pose,live);
    const outdoor=study && !trip && !dungeon?.active && !lab.onMission && !transfer?.focus();
    const free=outdoor && !study.active;
    if (trapped) {
      rescue=trapped(pose,free,kitless,contact ?? live) || (free && elevatedStall(c,pose,live));
    }
    study?.observe(pose,live);
    if (study && combat.lastKillGuid && combat.lastKillGuid!==lastTaskKill)
      observeTrophyKill(c,pose,live,items,combat.lastKillGuid);
    checkLoot(pose);
    // Item GUIDs can eventually be reused by the server. Forget a removed
    // item before considering any new copy for resale.
    if (m.loot && items.length) {
      const held = new Set(items.map(i => String(i.guid)));
      for (const id of Object.keys(m.loot)) if (!held.has(id)) delete m.loot[id];
    }
    if (m.supplied && items.length) for (const [id,p] of Object.entries(m.supplied))
      if (!items.some(i=>String(i.guid)===id && i.wcid===p.wcid && i.stackSize<=p.remaining)) delete m.supplied[id];
    if (previous.length && items.length) {
      for (const i of items) {
        if (previous.some(old => old.guid === i.guid)) continue;
        emit("inventory", { wcid: i.wcid, name: i.name, amount: i.stackSize });
        if (i.guid === bot.loot?.pendingItem || i.guid === bot.loot?.lastPickup) {
          (m.loot ??= {})[i.guid] = i.wcid;
          if (study) recordTrophy(c,pose,i);
        }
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
    if (trip && combat.lastKillGuid && combat.lastKillGuid!==lastTaskKill)
      trip.target(live.find(p => p.guid === combat.lastKillGuid)?.wcid || h.TryGetObjectWcid(combat.lastKillGuid));
    const taskKill = combat.lastKillGuid && combat.lastKillGuid !== lastTaskKill ? c.killed(combat.lastKillGuid) : null;
    lastTaskKill = combat.lastKillGuid;
    live = contact ?? nearby(h);
    awaitScan=false;
    scannedAt=flow?.clock();
    scanAt = c.now;
    scanCell = pose.objCellId;
    if (study && combat.locked) {
      const p=live.find(t=>t.guid===combat.locked && t.kind==="creature");
      const f=p && c.facts.get(p.wcid);
      if (f?.kind==="creature" && f.name===p.name && distance(pose,p)<=10)
        c.opponent={guid:p.guid,wcid:p.wcid,name:p.name,objCellId:p.objCellId,at:c.now};
      else if (combat.locked!==c.opponent?.guid) c.opponent=undefined;
    }
    if (interior) {
      const retreat=interior(pose,live);
      if (retreat) {
        rescue=retreat;
        if (bot.loot) bot.loot.deferNewCorpses=true;
      }
    }
    const opening=release?.(pose,free,live,outdoor && !free || !!trip && c.expedition.auto,kitless);
    if (opening) defence=opening;
    if (study && m.quests.earlyExit) observeGrounds(c,live);
    contacts?.scan(pose,live);
    search?.(pose, hp, items, live);
    if (passageAttempt) {
      const duration = c.now - passageAttempt.at;
      if (duration > 15000 || m.recoveringSince != null) passageAttempt = null;
      else if (crossedDoor(passageAttempt,pose)) {
        const crossed={ guid: passageAttempt.door.guid, duration, source: passageAttempt.source, cell:pose.objCellId,
          returnPath: rememberPassage(m,passageAttempt,pose),
          confirmed: !!(h.TryGetObjectState(passageAttempt.door.guid) & 4) };
        streetCrossing(m,passageAttempt.use,{...crossed,at:c.now});
        emit("door-crossed",crossed);
        passageAttempt = null;
      }
    }
    doors = senseDoors(h,live,m);
    views.clear();
    if (adaptive && m.quests.earlyExit && combat.locked !== previousLock) {
      previousLock = combat.locked;
      const target = previousLock && live.find(p => p.guid === previousLock);
      if (target && !isEnvCellId(pose.objCellId)) {
        if (c.goal?.kind==="shop" && c.goal.restock) c.goal.streetLock={at:c.now,pose:{...pose}};
        emit("field-lock", {
          metres: distance(pose, target), goal: c.goal?.kind, departing: !!m.roaming?.departing,
          wcid:target.wcid, level:c.research?.creatureLevels?.[target.wcid], playerLevel:c.stats?.level,
          attacking:combat.underAttack?.(),
          scout:contacts?.lock(target,live),
          journey:m.prospects?.open?.target, selected:c.goal?.guid===target.guid, stamina:c.stats?.vitals[3]?.current,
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
      if (p.kind === "creature" && p.level > 0 && c.research?.creatureLevels &&
          !(c.research.creatureLevels[p.wcid] > 0))
        c.research.creatureLevels[p.wcid] = p.level;
      if (!p.wcid || !["creature", "vendor", "portal"].includes(p.kind)) continue;
      const key = p.wcid + ":" + tile(p);
      const known = m.seen[key];
      if (known && known.at + 10000 > c.now) continue;
      const { guid, ...location } = p;
      m.seen[key] = { ...location, at: c.now, observations: (known?.observations || 0) + 1 };
    }
    const pending=m.pending, busy=enchant?.busy;
    tx.reconcile(pose, items);
    enchant?.observe(pose,live,items);
    if ((pending && !m.pending) || (busy && !enchant?.busy)) flow?.wake();
    dungeon?.observe(pose, items, live, dungeon.visited ? observed(buildings.get(region)?.graph) : undefined,
      dungeon.visited ? exclusions() : undefined);
    if (adaptive && m.quests.earlyExit && !trip) {
      rest.observe(pose, live, withdrawing);
      const stuck=study && blockedEscape(c,pose);
      if (stuck) {
        emit("escape-blocked",{key:c.goal.key,...stuck});
        c.finish("blocked");
      }
      if (conserving && !combat.locked && !m.pending && !c.goal?.conserve &&
          abandonOnWithdrawal(c.goal, pose)) c.finish("superseded");
      if (withdrawing && !combat.locked && !m.pending && abandonOnWithdrawal(c.goal, pose)) {
        if (c.goal.kind === "shop") emit("defer-sale", { metres: distance(pose, c.goal) });
        c.finish("superseded");
      }
      if (lab && !dungeon?.active && (!m.assignment || sharedQuarry(c)) &&
          c.now >= divertAfter && c.stats.level >= 5 && !waitingDoor && owns()) {
        const risk=newThreat(c,pose,live);
        if (risk) {
          const g=c.goal;
          divertAfter=c.now+12000;
          emit("field-divert",{ key:g.key,wcid:risk.wcid,level:c.research.creatureLevels[risk.wcid],
            metres:distance(pose,risk) });
          c.finish("superseded");
          if (g.kind==="hunt" && !g.guid) m.places[g.key].divertedAt=c.now;
        } else if (!withdrawing && !conserving && c.now>=approachAfter && c.goal?.watch) {
          const alert=newApproach(c,pose,live);
          if (alert && passingThrough(c,pose)) {
            approachAfter=c.now+20000;
            emit("field-alert",alert);
            c.finish("superseded");
          }
        }
      }
      const ready = hp?.current >= hp?.max * .55 && !conserving && !study?.travelling && !dungeon?.active &&
        !(lab && m.assignment) && !(m.danger?.until > c.now) &&
        !c.goal?.quest && !c.goal?.investigation && !c.goal?.search && !c.goal?.nest;
      const departing = m.roaming?.departing;
      observeRoaming(m, pose, ready, emit);
      if (lab && (localScan || c.now >= scanAfter)) {
        const available=!combat.locked && !conserving && !withdrawing && !dungeon?.active && !study?.active;
        const recovery=available && !lab.onMission && recoveryContact(c,pose,live);
        const p = recovery || available && stalledContact(m,pose,c.goal,live,hp);
        if (localScan) {
          if (!p || p.guid !== localScan.guid || localScan.until <= c.now) localScan = null;
        } else if (p?.guid) {
          localScan = { guid:p.guid, until:c.now + 6000 };
          if (!recovery) {
            scans.push({guid:p.guid,wcid:p.wcid,at:c.now});
            if (scans.length>2) scans.shift();
          }
          scanAfter = c.now + 60000;
          emit("field-scan",{ wcid:p.wcid, metres:distance(pose,p), stamina:c.stats.vitals[3]?.current,
            recovery:recovery ? true:undefined });
        } else scanAfter = c.now + 1000;
      }
      if (!departing && m.roaming?.departing && !m.pending &&
          ["hunt", "revisit", "retrace", "scout"].includes(c.goal?.kind)) c.finish("superseded");
    }
    trip?.observe(pose, items, live);
    if (trip && c.expedition.camp && !m.pending && m.trip.phase!=="hunt" &&
        (c.goal?.kind==="hunt" || c.goal?.key==="revisit:camp:"+c.expedition.target)) c.finish("superseded");
    if (trip && c.expedition.auto && m.trip.phase==="done") {
      trip.detach();
      transfer=dungeon;
      trip=c.expedition=undefined;
    }
    if (m.recoveringSince != null && c.now > m.recoveringSince + 5000 && c.stats.vitals[1]?.current > 0) {
      m.recoveringSince = null;
      m.metrics.respawns = (m.metrics.respawns || 0) + 1;
      m.returnPoint = { ...pose, at:c.now };
      m.metrics.recoveries++;
      emit("respawn", { pose });
    }
    lab?.observe(items, live, owns() && router.state === "WALK");
    growth?.observe();
    stageScout(pose);
  };

  // A failed trip can end a few seconds before a scout walks straight
  // past the merchant. Direct observation supersedes the *travel* failure,
  // never an unavailable item, rejected transaction, or failed vendor use.
  function reconsiderShop(pose) {
    if (dungeon?.active) return;
    if (c.goal && c.goal.kind !== "scout" && c.goal.kind !== "hunt") return;
    if (!m.quests.earlyExit || m.exploreUntil > c.now) return;
    for (const p of live) {
      if (p.kind !== "vendor" || !p.wcid || pose.objCellId !== p.objCellId || distance(pose, p) >= 2.7) continue;
      const key = "shop:" + p.wcid + ":" + tile(p);
      if (!(m.cooldown[key] > c.now) ||
          !["blocked", "unreachable", "timeout"].includes(m.places[key]?.outcome)) continue;
      const room = tradeRoom(h, items, m,study && c.research.trade);
      if (!needsShop(items,m,room,c.kitUses) ||
          !marketRoute(p,key,distance(pose,p),room,adaptive ? m:undefined,items,c.kitUses).priority) continue;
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

  function choose(pose,counters) {
    preview=takePreview(pose);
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
    const room=tradeRoom(h,items,m,study && c.research.trade);
    const trading=study && !trip && !study.active && !dungeon?.active && !lab.onMission;
    const magic=trading && magicNeeds(c,items,room);
    const bottles=trading && staminaNeeds(c,items,room);
    const food=trading && !bottles && rationNeeds(c,items,room);
    const magicians=magic ? (c.research.magicVendors || []).filter(p=>distance(pose,p)<=540) : [];
    const provisions=bottles || food ? (c.research.provisionVendors || []).filter(p=>distance(pose,p)<=(bottles ? 450:360)) : [];
    const retry=trading &&
      !withdrawing && !conserving && returningStall(c,pose,live,items);
    const leads=counters ? Array.from(counters.values(),s=>s.p):[];
    const atlas=[...leads,...surveySuppliers(pose), ...recent, ...magicians, ...provisions, ...(c.atlas ?? []), ...(lab?.grounds(pose) || [])];
    const inputs = { pose, graph, live, items, stats: c.stats, memory: m, adaptive, autonomous: !!lab && !trip, preview,
      nearbyRangeM: h.nearbyRangeM, kitUses:c.kitUses, burden:h.TryGetBurden?.(),
      outgrown:!!study && passingThrough(c,pose),
      facts: c.facts, academy: c.academy, exitRefs: c.exitRefs, room, magicNeeds:magic, bottles, food,counters,
      atlas: retry ? [...(retry.direct ? [retry.stall]:[]),
        ...atlas.filter(p=>p.wcid!==retry.stall.wcid || tile(p)!==tile(retry.stall))] : atlas };
    // Use the same random heading for both lists. Only the actual
    // decision advances the character's saved generator.
    const standard = limitTravel ? goals({ ...inputs, memory: { ...m } })[0] : null;
    const ranked = goals({ ...inputs, visited: dungeon?.visited, seekXp, limitTravel, yields: experiment?.active ? m.yields : null });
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
        survey ? g => shortScout(pose, g, m) : undefined, skipped, h.s) : candidates;
    const rankedOptions = lab && !trip ? lab.rank(inputs, routes, study?.active || dungeon?.active || conserving) : routes;
    let preferred = withdrawing ? retreatOptions(rankedOptions, pose, live, m)
      : conserving ? retreatOptions(rankedOptions.filter(g => g.kind !== "shop" || g.distance <= 5), pose, live, m)
      : adaptive && !trip ? roamOptions(rankedOptions, m, pose, c.now<divertAfter) : rankedOptions;
    // Break A-B-A-B cycles before (never after) risk and mission steering.
    // Preserve the original walk as fallback when alternatives are blocked.
    if (avoidReturn?.until>c.now && !study?.active && !m.assignment && safeField(pose) &&
        preferred[0]?.key===avoidReturn.key && preferred.some(g=>plainScout(g) && g.key!==avoidReturn.key))
      preferred=[...preferred.slice(1),preferred[0]];
    const blocked = exclusions();
    const handIn=trading && !conserving && !withdrawing &&
      (trophyGoal(c,pose,items) || brokerGoal(c,pose,items) || !counters && stoneGoal(c,pose,live));
    const directed = dungeon?.active ? dungeon.options(pose, live, rankedOptions,graph,blocked)
      : study && !trip && !handIn && m.quests.earlyExit && !withdrawing && !conserving ? study.steer(preferred, pose,live) : preferred;
    // Both walks can still change after geometry, safety and stall
    // checks. Commit a comparison only with the chosen first leg.
    let routeChoice;
    const deferRoute=(_,e)=>{routeChoice=e;};
    const approach=retry ? stallHeading(directed,pose,retry) :
      trading && survey && !withdrawing && !conserving && !live.some(p=>p.kind==="creature") ?
        scoutOrder(c,pose,directed,deferRoute) : directed;
    const passing=survey && inputs.outgrown && !withdrawing && !conserving ?
      passCamp(c,pose,live,approach) : approach;
    const turned = adaptive && m.quests.earlyExit && !trip && !withdrawing && !conserving
      ? turnScout(passing, m, pose) : passing;
    const safe = survey && !dungeon?.active ? saferHeading(c,pose,live,turned) : turned;
    if (safe[0]!==approach[0]) routeChoice=undefined;
    const options=trading && !withdrawing && !conserving && !handIn && !retry && counters ?
      buyerOrder(c,pose,safe,room,deferRoute) : safe;
    if ((withdrawing || conserving) && rest.settle(pose,options[0])) return;
    for (const g of handIn ? [handIn,...options] : options) {
      let legs = plan(pose, g, blocked);
      if (legs === undefined) return;
      if (g.dungeon && graph?.has(pose.objCellId) && (g.kind === "portal" || g.inquiry))
        dungeon?.path(g,pose,!!legs);
      if (!legs) continue;
      if (trading && !withdrawing && !conserving && !retry && !handIn && options===safe &&
          g===safe[0] && g.kind==="shop" && !isEnvCellId(pose.objCellId) && isEnvCellId(g.objCellId))
        legs=buyerEntrance(c,pose,g,legs,alt=>plan(pose,alt,blocked));
      if (g.magicShop && !tryShopStairs(m,g,legs)) continue;
      if (routeChoice && !handIn && g===options[0]) recordRoute(c,flow?.metrics ?
        {...routeChoice,continuation:!!(continuation && plainScout(g))} : routeChoice);
      if (g.kind === "shop" && g.restock && study?.active) study.finish("resupply");
      if (g.stallApproach && g.stallApproach===m.resupply?.key) m.resupply.walkAt ??= c.now;
      if (g.kind !== "scout") m.exploreUntil = 0;
      if (m.roaming) delete m.roaming.unrouted;
      c.goal = { ...g, start: c.now, initialXp: m.lastXp, initialKills: m.metrics.kills, attempts: 0 };
      contacts=survey ? scoutContacts(c,pose,live) : undefined;
      if (passing !== turned && g === turned[0]) c.goal.turned = true;
      if (withdrawing) c.goal.retreat = true;
      if (conserving) c.goal.conserve = true;
      if (survey && inputs.outgrown && !withdrawing && !conserving && c.now>=approachAfter)
        c.goal.watch=watchApproach(c,pose,live,c.goal);
      if ((seekXp || g.extended) && g.kind === "revisit") {
        c.goal.committed = true;
        c.goal.departure = { ...pose };
      }
      if (legs.at(-1).counter) c.goal.counter = legs.at(-1);
      else if (g.kind === "shop" && !isEnvCellId(pose.objCellId) && isEnvCellId(g.objCellId))
        c.goal.entrance = { ...legs[0], objCellId: legs[0].lb };
      m.objective = { key: g.key, name: g.name, kind: g.kind, objCellId: g.objCellId };
      if (g.test && !dungeon?.travelling) lab?.begin(g, options.filter(o => o.test), pose);
      emit("decision", { ...m.objective, score: g.score, distance: g.distance, counter: c.goal.counter?.counter,
        from: g.kind==="portal" || g.kind==="shop" ? {...pose} : undefined,
        reserveKit:g.reserveKit,errand:g.errand,
        stallApproach:g.stallApproach, paidRetry:g.paidRetry,
        retreat: withdrawing || undefined,
        conserve: conserving || undefined,
        clearance: g.clearance || undefined,
        journey: g.journey,
        dungeon: g.dungeon, leadsTo: g.leadsTo, routeMetres: g.routeMetres, doorPenalty: g.doorPenalty,
        crowd:g.crowd,
        turned: c.goal.turned, avoidLevel:g.avoidLevel, alternatePeer:g.alternatePeer,
        steepSkipped: skipped.steep || undefined,
        wallsSkipped: skipped.walls || undefined,
        waterSkipped: skipped.water || undefined,
        shortStep: g.shortStep,
        diverted: g.diverted,
        avoidedPath: c.goal.avoidedPath,
        supplier: g.supplier, buyer: g.buyer, restock:g.restock || undefined,
        trophy:g.trophy || g.trade?.trophy,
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
    // Rejected legs never become walks, so they cannot produce a
    // blocked outcome. Record consecutive empty outdoor decisions
    // separately. A loading building or a completed order stops here
    // earlier and does not count as a failure.
    if (survey && m.roaming && !withdrawing && !conserving && !dungeon?.active && !study.active) {
      let miss=m.roaming.unrouted;
      if (!miss || c.now-miss.at>5000 || c.now<miss.at || distance(pose,miss.pose)>1)
        miss=m.roaming.unrouted={start:c.now,pose:{...pose},count:0};
      miss.at=c.now;
      if (++miss.count===1 || miss.count%15===0)
        emit("no-field-route",{cell:pose.objCellId,count:miss.count,elapsedMs:c.now-miss.start,
          candidates:candidates.length,passable:routes.length,considered:options.length,
          first:options[0]?.key,departing:!!m.roaming.departing,skipped});
    }
    next = c.now + 2000;
    waitReason="noRoute";
  }

  const streetVia = (pose, leg, intermediate, inward) => streets(globalThis.__hbSceneWasm, pose, leg, c.now,
    (x, y) => h.s?.terrainHeightAt?.(x, y),doors,intermediate,h.s,inward);
  function follow(pose) {
    if (hopProbe?.running) return;
    const goal = c.goal;
    if (goal.kind === "recover") return rest.tick(goal);
    if (dungeon?.awaitingLanding(goal)) return;
    const d = distanceToGoal(pose, goal);
    if (goal.reserveKit && !(d<(isEnvCellId(pose.objCellId) ? 2.7:1.65) &&
        live.some(p=>p.guid===goal.guid && p.wcid===goal.wcid && p.name===goal.name &&
          p.objCellId===goal.objCellId && distance(pose,p)<(isEnvCellId(pose.objCellId) ? 2.7:1.65))))
      return c.finish("missing");
    if (goal.kind==="portal" && goal.dungeon && !goal.surface && d<=26 && dungeon.admitted(live) &&
        enchant?.tiePortal(pose,live,items,goal)) {
      stopWalk();
      return;
    }
    if (goal.portalApproach) {
      const step = goal.portalApproach;
      if (!goal.resetAt) {
        emit("portal-reposition",{ guid:goal.guid, wcid:goal.wcid, step });
        goal.resetAt = c.now;
        return start([step]);
      }
      if (owns() && router.state === "WALK" && c.now-goal.resetAt < 4000) return;
      stopWalk();
      if (pose.objCellId !== step.lb || distance(pose,{...step,objCellId:step.lb}) > 1)
        return c.finish("blocked");
      delete goal.portalApproach;
    }
    if (goal.retryDoor) {
      const retry = goal.retryDoor;
      const door = doors.find(p => p.guid === retry.guid);
      const last = m.places["door:" + retry.guid];
      // Keep the retry separate from the forward legs. Looking ahead
      // through the doorway while backing away would cancel this move.
      if (last?.outcome === "unconfirmed" && last.at >= retry.at && !(last.avoidUntil > c.now) &&
          door && !door.open && !door.locked && ["use","wait"].includes(door.mode) &&
          !withdrawing && !conserving && distance(pose,door) <= 6) {
        if (!retry.started && distance(pose,door) < 1.7) {
          retry.started = c.now;
          emit("door-reposition",{ guid: retry.guid, step: retry.step });
          return start([retry.step]);
        }
        if (owns() && router.state === "WALK" && c.now - retry.started < 3000) return;
      }
      if (retry.started) stopWalk();
      delete goal.retryDoor;
    }
    if (goal.dungeon && goal.kind === "portal" && d < 10 &&
        (!goal.enter || pose.objCellId === goal.objCellId || d < 2) && !dungeon.admitted(live)) {
      // Portal collision itself may transport the player. Stop the final
      // leg while waiting for a live match and its level check.
      stopWalk();
      goal.waitForGate ??= c.now;
      if (c.now - goal.waitForGate > 6000) c.finish("missing");
      return;
    }
    if (goal.kind === "revisit") {
      if (isEnvCellId(pose.objCellId)) return c.finish("superseded");
      if (goal.errand==="attune" && d<=5) {
        stopWalk();
        const order=attuneOrder(c,pose,live,goal);
        if (!order) return c.finish("missing");
        if (h.snap.combatMode!==1) {
          requestPeace();
          return;
        }
        return tx.issue(order);
      }
      if (m.metrics.kills > goal.initialKills && m.lastXp > goal.initialXp)
        return c.finish(d <= 48 ? "success" : "superseded");
      if (d < 4) return c.finish(goal.errand==="tie" ? "success":"dry");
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
      if (study && elevatedExit(h,pose,goal)) {
        emit("exit-height",{cell:pose.objCellId,expected:goal.z,actual:pose.z});
        return c.finish("blocked");
      }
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
    if (goal.dungeon && goal.hub && goal.kind === "portal" && !goal.viaDoor && d > 1.8 && d <= 8 &&
        passageAttempt && owns() && !combat.locked && !withdrawing && !conserving &&
        h.snap.combatMode === 1 && c.now - anchorAt >= 1750 && dungeon.admitted(live)) {
      const gate = portalFromDoor(pose,plan(pose,goal,exclusions()),passageAttempt,m,goal,live,doors);
      if (gate && h.CanUseObject?.(gate.guid) === true) {
        stopWalk();
        goal.guid = gate.guid;
        goal.viaDoor = passageAttempt.door.guid;
        tx.issue({ kind:"portal", key:goal.key, guid:gate.guid, name:gate.name, wcid:gate.wcid,
          dungeon:goal.dungeon, expected:goal.destination, entrances:goal.entrances, from:pose,
          viaDoor:goal.viaDoor, range:distance(pose,gate) });
        return;
      }
    }
    if (adaptive && goal.kind === "shop" && !combat.locked && !withdrawing && !conserving &&
        !c.vendor && owns() && h.snap.combatMode === 1 && c.now - anchorAt >= 1750) {
      const vendor = vendorFromDoor(pose,walk,passageAttempt,m,goal,live,doors);
      if (vendor && h.CanUseObject?.(vendor.guid) === true) {
        stopWalk();
        goal.viaDoor = passageAttempt.door.guid;
        tx.issue({ kind:"shop", key:goal.key, guid:vendor.guid, name:vendor.name,
          viaDoor:goal.viaDoor, range:distance(pose,vendor), from:pose });
        return;
      }
    }
    const served = goal.viaDoor && c.vendor && live.some(v => v.guid === c.vendor && v.wcid === goal.wcid &&
      v.name === goal.name && v.objCellId === goal.objCellId && distance(pose,v) < 3.8);
    // An exposed shopkeeper acknowledged a use from 2.49 m without
    // opening a vendor panel. The same merchant traded at 1.37 m.
    const shopRange = lab && goal.kind === "shop" && !isEnvCellId(goal.objCellId) && !goal.counter &&
      !(c.vendor && c.vendor === goal.guid) ? 1.65 : 2.7;
    // A thin room can be within three metres from the corridor. Visiting
    // the corridor must not count as successful entry to the room.
    const outsideRoom = adaptive && m.quests.earlyExit && ((goal.kind === "scout" && !goal.quest &&
      !goal.investigation && !goal.search && !goal.nest) || (goal.dungeon && (goal.enter || goal.inquiry)) ||
      goal.trade?.trophy || goal.broker && goal.kind==="talk") && isEnvCellId(goal.objCellId) &&
      pose.objCellId !== goal.objCellId;
    if (!outsideRoom && goal.kind !== "leave" && (served || atCounter || isEnvCellId(goal.objCellId) === isEnvCellId(pose.objCellId)) &&
        d < (served ? 3.8 : goal.kind === "scout" ? 3 : goal.destination ? clickRange : shopRange)) {
      stopWalk();
      if (goal.kind === "scout") return c.finish("success");
      if (goal.kind === "hunt") return c.finish("dry");
      const target = live.find(p => p.wcid === goal.wcid && p.name === goal.name && distance(pose, p) < 3.8 &&
        (!served || p.guid === c.vendor) &&
        (!goal.dungeon || (goal.inquiry
          ? p.kind === "other" && p.guid === goal.guid && p.objCellId === pose.objCellId
          : p.kind === "portal" && (!goal.guid || p.guid === goal.guid))));
      if (!target || (goal.item && !items.some(i => i.guid === goal.item) &&
          !(goal.kind === "chest" && m.quests.pathUnlocked))) return c.finish("missing");
      if (goal.kind === "exchange") {
        const recipient = goal.input ? goal : c.townTasks?.greeter;
        if (!sameObject(target, recipient) || !items.some(i => i.wcid === 33613 && i.guid === goal.item &&
            i.name === "Pathwarden Token" && !i.equipMask)) return c.finish("missing");
      }
      if (goal.trade?.trophy && !canDeliver(c,pose,items,goal,target)) return c.finish("missing");
      if (goal.broker && !brokerContact(c,pose,items,goal,target)) return c.finish("missing");
      if (goal.trade && !goal.trade.trophy && (m.submitted?.[goal.quest] || !items.some(i => i.guid === goal.item &&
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
        requestPeace();
        return;
      }
      if (goal.kind === "shop" && c.vendor === target.guid) {
        if (goal.broker) {
          const order=trackerOrder(c,target,items,goal.key);
          if (!order) return c.finish("unavailable");
          return tx.issue(order);
        }
        let stock = [];
        let order = shopOrder(h, target.guid, items, m, (rows, quote) => {
          stock = rows;
          if (adaptive) {
            rememberStock(m, target, rows);
            emit("shop-quote", { key: goal.key, ...quote });
          }
        },study ? goal.key : undefined,study ? c.kitUses : undefined,goal.reserveKit && goal.guid===target.guid,
        study && c.research.trade);
        if (study && !goal.reserveKit && stock.length && (!order || order.kind==="buy" && c.kitUses>=6)) {
          const vendor=h.TryGetVendorState(target.guid);
          if (vendor?.vendorGuid===target.guid) {
            const room=h.TryGetPackRoom();
            order=staminaOrder(c,vendor,items,room,goal.key,target) || armorOrder(c,vendor,items,room,goal.key) ||
              magicOrder(c,vendor,items,room,goal.key) ||
              rationOrder(c,vendor,items,room,goal.key) || order;
          }
        }
        if (!order && study && !goal.reserveKit) {
          const vendor=h.TryGetVendorState(target.guid);
          if (vendor?.vendorGuid===target.guid) {
            const room=h.TryGetPackRoom();
            order=noteOrder(c,vendor,items,room,goal.key);
          }
        }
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
      // An atlas destination may have been selected before the live
      // portal appeared. Remember the object actually used on failure.
      if (goal.dungeon && goal.kind === "portal") goal.guid = target.guid;
      tx.issue({ key: goal.key, kind: goal.kind, guid: target.guid, name: target.name, inquiry:goal.inquiry,
        ...(goal.broker && goal.kind==="talk" && {broker:goal.broker,solves:c.broker.solves,
          rewards:c.research.broker.rewards}),
        expectedNote: goal.trade?.trophy ? expectedNote(c,goal,items) : undefined,
        expected: goal.destination, entrances: goal.entrances, dungeon: goal.dungeon, surface:goal.surface,
        wcid: goal.dungeon || goal.trade?.trophy || goal.broker ? target.wcid : goal.proof, expectedXp: goal.proof && c.expedition?.listedXp,
        contract: goal.contract, trade: goal.trade, item: goal.item, before: m.lastXp, quest: goal.quest, from: pose });
      return;
    }
    if (waitingDoor) {
      const { guid, edge, legs, approach, bearing, step, entrance } = waitingDoor;
      waitingDoor = null;
      // Recheck the same segment after stopping. Another user can open
      // the door or the server can report a lock during this pause.
      const current = senseDoors(h,live,m);
      const match = doorOnPath(h,pose,legs,current) ||
        adaptive && frameDoor(buildings.get(region)?.graph,pose,legs,current);
      const door = match?.door;
      if (door?.guid === guid && approachDoor(pose,door,c.now,approach)?.ready &&
          (h.TryGetObjectDescFlags(guid) & 0x1000)) {
        if (tx.issue({ kind: "door", state: door.state, range: distance(pose, door),
          pose, wcid: door.wcid, across: match.across, usable: h.CanUseObject?.(guid), bearing,
          open: door.open, locked: door.locked, source: match.source, registered: !!door.part,
          fromStreet:door.fromStreet,
          entrance:entrance || undefined, frame:match.frame, through:match.through,
          mode: h.snap.combatMode, edge, key: "door:" + guid, guid })) {
          passageAttempt = { ...match, ...bearing, from:pose.objCellId, at: c.now,
            use:door.fromStreet ? {guid,wcid:door.wcid,pose,at:c.now,range:distance(pose,door),
              entrance,source:match.source,fromStreet:true} : undefined };
          if (goal.dungeon && edge) goal.doorFrame = { guid, pose, edge, bearing };
          if (entrance && goal.kind === "shop" && goal.entrance && !isEnvCellId(pose.objCellId) &&
              distance(pose,goal.entrance) < 4)
            goal.triedEntrance = goal.entrance;
          if (step) goal.retryDoor = { guid, step, at: c.now };
        }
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
      let legs;
      if (preview?.leg && preview.key===goal.key && plainScout(goal) && safeField(pose)) {
        // Already selected and terrain-checked at the current pose. Translate
        // the provisional endpoint to the actual, freshly ranked bearing.
        legs=[{...preview.leg,lb:goal.objCellId,x:goal.x,y:goal.y,z:goal.z}];
        flow.count("matched");
      } else legs = plan(pose, goal, exclusions());
      preview=null;
      if (legs === undefined) return;
      if (!legs?.length) return c.finish("unreachable");
      // A door can become unavailable after we choose a shop. Remember
      // the entrance actually approached, before adding street detours.
      if (adaptive && goal.kind === "shop" && !isEnvCellId(pose.objCellId) && isEnvCellId(goal.objCellId)) {
        const entrance = { ...legs[0], objCellId: legs[0].lb };
        if (legs.at(-1).counter) {
          goal.counter = legs.at(-1);
          delete goal.entrance;
        } else {
          if (goal.entrance && distance(goal.entrance,entrance) >= 1) {
            if (goal.triedEntrance && distance(goal.triedEntrance,goal.entrance) < 1) goal.reroutedAt ??= c.now;
            emit("shop-reroute", { key:goal.key, from:goal.entrance, to:entrance });
          }
          goal.entrance = entrance;
          delete goal.counter;
        }
      }
      if (adaptive && (goal.kind === "shop" && !goal.counter || (goal.dungeon || goal.trade?.trophy || goal.broker && goal.kind==="talk") && goal.enter) &&
          !isEnvCellId(pose.objCellId) && isEnvCellId(goal.objCellId) && atThreshold(pose,legs,passageAttempt,m)) {
        emit("door-continue", { guid: passageAttempt.door.guid });
        legs.shift();
      }
      if (adaptive && m.quests.earlyExit && !trip) {
        // A 514 m map lead from the Royal Guard ran straight into a
        // shop. Use the same local street geometry as the return trip
        // from the first leg. Never delay a live combat target.
        if (goal.kind==="hunt") goal.assigned=!goal.guid && !withdrawing &&
          m.assignment?.target===goal.name && assignedQuarry(c,goal.wcid);
        goal.approachStep = approachStep(pose, legs[0], (x, y) => h.s?.terrainHeightAt?.(x, y),goal);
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
      if ((goal.kind === "shop" || goal.quest || goal.search || goal.dungeon || goal.assigned || fromTown) && !isEnvCellId(pose.objCellId)) {
        try {
          const intermediate = goal.approachStep === legs[0];
          const route = adaptive && streetVia(pose, legs[0], intermediate,legs[1]);
          if (route === undefined) return;
          if (route?.length && intermediate) {
            const step = route.pop();
            if (step !== legs[0]) {
              emit("approach-adjust", { key:goal.key, from:legs[0], to:step });
              goal.approachStep = legs[0] = step;
            }
          }
          // A correction into a corner can invalidate a warm route too.
          // Allow a single replan to the original outdoor waypoint,
          // keeping any doorway and indoor legs beyond it unchanged.
          if (route === null || route?.length) goal.retryStreet = legs[0];
          const via = route?.length ? route : approach(h.s, pose, legs[0]);
          emit("approach", { key: goal.key, via, source: route?.length ? "buildings" : "preview" });
          if (via) legs.unshift(...via);
        } catch { emit("preview-missing", { cell: pose.objCellId }); }
      }
      start(legs);
    }
    if (router.state !== "WALK") return c.finish("blocked");
    const remaining = walk.slice(router.leg);
    if (router.leg===1 && walk[0].streetDetour) {
      delete walk[0].streetDetour;
      if (rejoinStreet(h.s,pose,goal,remaining,streetVia)) {
        emit("street-rejoin",{key:goal.key,pose,skipped:remaining[0],next:remaining[1]});
        return start(remaining.slice(1));
      }
    }
    if (goal.dungeon && goal.kind==="portal") dungeon?.streetProgress(goal,pose,remaining);
    if (lab && !trip && !goal.quest && !goal.dungeon && !goal.investigation && !goal.nest &&
        ["hunt","scout","shop","revisit"].includes(goal.kind)) {
      const detour = portalDetour(pose,remaining[0],live,
        () => streets.nearby(globalThis.__hbSceneWasm,pose,c.now),
        (x,y) => h.s?.terrainHeightAt?.(x,y),doors,h.s);
      if (detour) {
        emit("portal-detour",{ key:goal.key, wcid:detour.wcid, legs:detour.via?.length || 0 });
        if (!detour.via || (goal.bypasses || 0) >= 2) return c.finish("blocked");
        goal.bypasses = (goal.bypasses || 0) + 1;
        return start([...detour.via,...remaining]);
      }
    }
    // The stream may have learned the block type since we chose this
    // walk. Don't spend all three detours pushing against an ocean seam.
    if (adaptive && seaLeg(h.s,pose,remaining[0])) {
      emit("sea-boundary",{ key:goal.key });
      return c.finish("blocked");
    }
    const match = doorOnPath(h,pose,remaining,doors,adaptive && goal.kind === "shop" && !goal.attempts) ||
      adaptive && frameDoor(buildings.get(region)?.graph,pose,remaining,doors);
    const door = match?.door;
    if (door?.mode === "blocked") {
      stopWalk();
      if (goal.blockedDoor === door.guid) return c.finish("blocked");
      goal.blockedDoor = door.guid;
      emit("door-avoid", { source: match.source, locked: !!door.locked });
      return;
    }
    closing = approachDoor(pose,door,c.now,closing);
    if (closing?.ready) {
      const approach = closing;
      const leg = isEnvCellId(pose.objCellId) &&
        remaining.find(l => isEnvCellId(l.lb) && l.lb !== pose.objCellId);
      // The original street route can predate the live door by a
      // hundred metres. Recheck that same entrance with the current
      // geometry before treating a correction at the jamb as forward.
      let route = walk, entrance;
      if (adaptive && goal.kind === "shop" && goal.entrance && !isEnvCellId(pose.objCellId) &&
          distance(pose,goal.entrance) < 4) {
        const current = plan(pose,goal,exclusions());
        if (current?.length && distance({ ...current[0],objCellId:current[0].lb },goal.entrance) < .5 &&
            current[1]?.passage?.guid === door.guid) route = current;
        entrance = route.some(l => l.passage?.guid === door.guid);
      }
      const to = match.through ?? leg?.lb;
      const graph=leg ? observed(buildings.get(region)?.graph) : undefined;
      const bearing = passageBearing(match,route,graph,pose.objCellId,to);
      stopWalk();
      // A stop sent in the same tick can cancel the server's move-to-use.
      if (h.snap.combatMode !== 1) h.ChangeCombatMode(1);
      waitingDoor = { guid: door.guid, legs: remaining.slice(0,4), approach, bearing, entrance,
        step: adaptive && retryStep(door,bearing,positions),
        edge: leg ? passageEdge(graph,pose.objCellId,to,door,bearing) : undefined };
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
      if (study && !study.active && !dungeon?.active && tryHop(c,pose,live,remaining[0],
          () => streets.nearby(globalThis.__hbSceneWasm,pose,c.now))) {
        hopProbe = { at:c.now, pose:{ ...pose } };
        anchorAt = c.now;
        return;
      }
      const room = buildings.get(region)?.graph?.get(pose.objCellId);
      const hopPlan = !dungeon?.active ? indoorHop(c,pose,live,remaining[0],room?.floorZMax) : null;
      if (hopPlan) {
        stopWalk();
        const probe = { at:c.now, pose:{ ...pose }, indoor:true, running:true };
        hopProbe = probe;
        emit("indoor-hop", { sent:true, headingDeg:hopPlan.headingDeg, drop:hopPlan.drop, stamina:c.stats.vitals[3]?.current });
        const goal = c.goal;
        const tune = buildTune({ pollMs:100, jumpApproachMinMs:200, jumpApproachMaxMs:400,
          jumpPowerMin:.25, jumpLandingSettlePadMs:300, jumpAirborneTimeoutMs:3000 });
        void attemptJumpLeg({
          host:h,
          isAborted:() => hopProbe !== probe || c.goal !== goal ||
            !!combat?.locked || combat?.underAttack?.() === true
        }, { meta:{ navType:"jmp", headingDeg:hopPlan.headingDeg, holdShift:hopPlan.holdShift, delayMs:hopPlan.delayMs } }, tune)
          .then(r => emit("indoor-hop-end", { ok:!!r?.ok, aborted:!!r?.aborted, error:r?.error }))
          .catch(e => emit("indoor-hop-end", { ok:false, error:String(e?.message || e) }))
          .finally(() => { if (hopProbe === probe) hopProbe = null; });
        anchorAt = c.now;
        return;
      }
      if (goal.attempts >= 3) {
        if (study && !combat.locked && !withdrawing && !conserving && resumeApproach(goal,pose,c.now)) {
          goal.resumed=true;
          goal.attempts=0;
          stopWalk();
          next=c.now+750;
          emit("shop-resume",{key:goal.key,remaining:d,afterContact:c.now-goal.streetLock.at});
          return;
        }
        return c.finish("blocked");
      }
      const attempt = goal.attempts++;
      if (study && !door && !combat.locked && !withdrawing && !conserving && staleShopStep(goal,pose)) {
        emit("shop-replan",{key:goal.key,step:goal.approachStep,pose,remaining:d});
        goal.replannedStep=true;
        delete goal.approachStep;
        stopWalk();
        return;
      }
      if (goal.dungeon && goal.hub && !door && !attempt && isEnvCellId(pose.objCellId)) {
        const bypass=hallBypass(observed(buildings.get(region)?.graph),pose,goal,remaining,exclusions());
        if (bypass) {
          (m.edges ??= {})[bypass.edge]=c.now+60000;
          goal.rerouted=true;
          emit("hall-reroute",{key:goal.key,edge:bypass.edge,legs:bypass.legs.length});
          return start(bypass.legs);
        }
      }
      let preview;
      if (!isEnvCellId(pose.objCellId)) {
        try {
          if (adaptive && !goal.fixture && (goal.kind === "shop" || (goal.dungeon || goal.trade?.trophy || goal.broker) && goal.enter)) {
            const path = fixtureBypass(h.s,pose,remaining,c.atlas,live);
            if (path) {
              emit("fixture-detour",{ key:goal.key, ...path });
              goal.fixture = path.wcid;
              goal.detour = d;
              return start([...path.arc,...remaining.slice(path.skip)]);
            }
          }
          if (goal.kind === "shop" || goal.kind === "revisit" || goal.search || goal.quest || goal.retryStreet) {
            // A cold load can finish after a preview has already sent us
            // to a wall. Recheck the original outdoor leg on a measured
            // stall, replacing only the local detours before that leg.
            const index = goal.retryStreet ? remaining.indexOf(goal.retryStreet) : -1;
            if (index >= 0) {
              const via = streetVia(pose, goal.retryStreet,false,remaining[index+1]);
              if (via !== undefined) goal.retryStreet = null;
              if (via?.length) {
                emit("approach", { key: goal.key, via, stalled: true, source: "buildings" });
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
      const ramp = goal.dungeon && !attempt && !door && isEnvCellId(pose.objCellId) &&
        rampDetour(observed(buildings.get(region)?.graph),pose,remaining[0]);
      roomStep=adaptive && !ramp && !preview && !door && !remaining[0].passage &&
        indoorSidestep(pose,remaining,attempt,roomStep,positions);
      const hop = ramp || preview || roomStep?.hop || sidestep(pose, remaining[0], attempt);
      if (adaptive && seaLeg(h.s,pose,hop)) return c.finish("blocked");
      if (preview && !door && goal.kind==="shop" && goal.approachStep) hop.streetDetour=true;
      const nearbyDoors = doors.filter(p => distance(p,pose) < 3).map(p =>
        [p.guid,p.x,p.y,p.z,p.mode,p.state]);
      emit("detour", { key: goal.key, pose, hop, preview: !!preview, ramp:ramp ? true : undefined,
        replacedStep:roomStep?.count>1 ? roomStep.count-1 : undefined,
        ...(nearbyDoors.length && { nearbyDoors, matched: door?.guid, nextLeg: remaining[0] }) });
      goal.detour = d;
      if (study && goal.kind==="scout" && (goal.retreat || goal.conserve) && !isEnvCellId(pose.objCellId)) {
        const hp=c.stats.vitals[1];
        goal.escapeStep ??= {at:c.now,pose:{...pose},hp:hp.current,max:hp.max};
      }
      start(roomStep?.legs || [hop, ...remaining]);
    }
  }

  const ready = () => c.stats && h.snap.pose && !m.pending && m.recoveringSince == null &&
    !h.snap.busy && !h.snap.castBusy && !portalSpaceActive(h);
  // Reload the local view once before spending mana or giving up the
  // area. A stale scene can hide the creature blocking the character.
  const pinned = (check = fieldStranded) => adaptive && !trip && !dungeon?.active && !study?.active &&
    !hopProbe && ready() && !combat.locked && !withdrawing && c.goal?.kind !== "recover" &&
    !c.goal?.investigation && !c.goal?.quest && !c.goal?.search && !c.goal?.nest &&
    check(m, h.snap.pose, live, c.stats.vitals[1],combat.underAttack?.());
  const refreshed = () => m.lastRefresh != null && c.now - m.lastRefresh < 900000;
  c.fieldRefresh = () => (kernel.action === "Progression" ||
    lab && kernel.action === "Unwedge" && bot.unwedge?.state === "RETREAT") &&
    !refreshed() && (pinned(lab ? stalledWalk : fieldStranded) ||
      !!lab && scans.length===2 && !localScan && scanCell===h.snap.pose?.objCellId &&
      c.now-scanAt<=2000 && pinned(()=>stalledBystander(c,h.snap.pose,live,scans)));
  function affordable() {
    if (c.now < nextRaise || waitingDoor || transfer?.focus() || enchant?.busy || m.magicSwap) return;
    // A rank request does not own movement. Long field walks should
    // not strand a starter's first training budget behind a blocked hunt.
    if (walk && (!growth || !owns() || router.state !== "WALK" || c.goal?.dungeon ||
        !["scout","hunt","revisit"].includes(c.goal?.kind) || c.goal.quest || c.goal.retreat ||
        isEnvCellId(h.snap.pose.objCellId) || doors.some(p => distance(p,h.snap.pose) < 6))) return;
    if (c.outfit !== "auto" || !clothes) return advancement(c.stats, m);
    const urgent = growth && (healthPriority(c.stats,m,c.health) || travelPriority(c.stats,m,c.health));
    if (urgent?.saving) return;
    if (urgent) return growth.choose(items,urgent) || urgent;
    if (study && !dungeon?.active && !combat.locked) {
      // Make tier I usable first. Train Conversion up to the minimum
      // spell power before saving for a higher Item tier.
      const support=lifeRank(c);
      const rank=support?.group==="skills" && support.id===c.research.lifeMagic?.conversion.skill ?
        support : magicRank(c) || support || rationRank(c,items,h.TryGetPackRoomCached?.());
      if (rank?.saving) return;
      if (rank) return rank;
      const lore=clothes.ready() && gearRank(items,clothes.known,c,h.TryGetPackRoomCached?.());
      if (lore) return lore;
    }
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
  function exitFrame(pose) {
    const { p, until, started } = backout;
    if (pose.objCellId === p.pose.objCellId && c.now < until && !c.goal &&
        !combat.locked && !transfer?.focus() && !withdrawing && !conserving) {
      if (started) {
        if (owns() && router.state === "WALK") return true;
      } else {
        const door = doors.find(d => d.guid === p.guid);
        const step = frameExit(buildings.get(region)?.graph,pose,door,p.edge,p.bearing,doors);
        if (step) {
          emit("door-backout", { guid: p.guid, step });
          backout.started = step.lb;
          start([step]);
          return true;
        }
      }
    }
    if (started) {
      stopWalk();
      emit("door-backout-end", { cleared: pose.objCellId === started });
    }
    backout = null;
  }
  let arrivalAt;
  function requestPeace() {
    if (continuation) router.settleArrival();
    h.ChangeCombatMode(1);
    modeWait=true;
    next=c.now+1000;
    flow?.command();
  }

  // Leave non-optional restoration and quest ordering with their owners.
  // A cooling-down optional action needn't block a different ready action.
  const optional = order => flow?.recovery && !tx.eligible(order) ? null : order;

  // Called by the owner after kernel arbitration. The normal no-goal
  // path still decides whether to rest, cast, shop, fight or walk.
  function canContinue(ctx,pose) {
    if (!flow?.handoff || !owns() || router.pendingStop!==walk || !plainScout(c.goal) ||
        ctx?.threat || ctx?.combatPinned || ctx?.buffPinned || ctx?.lootPinned ||
        !safeField(pose) || !(distanceToGoal(pose,c.goal)<3) ||
        !(flow.clock()-scannedAt<=750)) return false;
    // A creature can enter between sheet observations. Check at the
    // boundary only. Give the next observation priority on a new contact.
    const current=nearby(h);
    if (current.some(p=>p.kind==="creature" && (!live.some(q=>q.guid===p.guid && q.kind==="creature") ||
        distance(pose,p)<12) || ["door","portal","vendor"].includes(p.kind) && distance(pose,p)<8)) return false;
    live=current;
    return true;
  }

  c.phase = () => {
    const action=kernel.action;
    if (m.recoveringSince!=null || action==="DeathRecovery") return "recovery";
    if (action==="Combat" || action==="Loot" || action==="Supplies" || action==="Vitals" ||
        action==="Unwedge" || action==="Advancement") return action;
    if (m.pending) {
      switch (m.pending.kind) {
        case "buy": case "sell": case "shop": return "trade";
        case "equip": case "unwear": case "removeHead": return "equipment";
        case "raise": case "train": return "Advancement";
        case "door": return "door";
        case "recall": case "portal": case "portal-recall": case "travel": return "travel";
        default: return "receipt";
      }
    }
    if (enchant?.busy) return enchant.phase;
    if (action==="Buffing" || h.snap.castBusy) return "casting";
    if (router.state==="PORTAL" || c.goal?.waitForGate) return "portal";
    if (owns() && router.state==="WALK") return "moving";
    if (c.goal?.kind==="recover") return "recovery";
    if (waitingDoor) return "door";
    if (awaitScan || modeWait || h.snap.busy || c.killPending || recallWait || departure || hopProbe) return "settling";
    if (next>c.now && (waitReason || flow?.timing)) return waitReason || "cooldown";
    if (action==="Progression" && !c.goal && !(m.shopAfter>c.now) &&
        (flow?.intent || flow?.scoutEnd!=null) && safeField(h.snap.pose))
      return "ready";
    return "unknown";
  };

  function tick(ctx) {
    // Let observe() attribute any intervening kill to this goal before
    // treating arrival as dry, resuming a stale walk or choosing a new one.
    if (awaitScan || !ready() || c.killPending || (flow && c.suspended)) return;
    if (modeWait && flow?.timing && h.snap.combatMode===1) {
      next=0;
      flow.wake();
    }
    if (next>c.now) return;
    const pose = h.snap.pose;
    const arriving = flow?.handoff && !!walk && router.pendingStop===walk;
    if (arriving) arrivalAt=flow.clock();
    if (arriving && !canContinue(ctx,pose)) return;
    if (flow?.timing && !flow.dispatch(arriving)) return;
    modeWait=false;
    waitReason=null;
    next=flow?.timing ? 0 : c.now+250;
    if (arriving) {
      continuation=walk;
      c.finish("success");
    }
    if (backout && exitFrame(pose)) return;
    if (enchant?.busy && enchant.tick(pose,live,items)) return;
    if (rescue && !combat.locked && !transfer?.focus() && !supplyBusy(c)) {
      if (c.goal) c.finish("superseded");
      if (escaping() && h.snap.combatMode!==1) {
        requestPeace();
        return;
      }
      if (!recallWait?.rescue || distance(pose,recallWait.pose) > .3) {
        recallWait = { rescue:true, pose:{...pose}, at:c.now };
        return;
      }
      if (c.now-recallWait.at < 1500) return;
      recallWait = null;
      emit("field-rescue",rescue);
      const order={ kind:"recall", key:"recall", from:pose, rescue:true, interior:rescue.interior,
        repeatRescue:rescue.repeatRescue };
      return enchant?.travel(pose,live,items,order) || tx.issue(order);
    }
    if (recallWait?.rescue) recallWait = null;
    if (transfer?.focus() && !combat.locked && c.goal) c.finish("superseded");
    if (!combat.locked && !walk && !c.goal) {
      // Wear a replacement from either pack before the next optional
      // buff or shopping trip. Let the normal transaction restore it.
      if (m.armor?.bare && !m.headChange && !m.magicSwap && !transfer?.focus() &&
          !combat.underAttack?.() && !supplyBusy(c)) {
        const gear=clothes?.order(items);
        if (gear?.kind==="equip" && (gear.mask&m.armor.bare)) {
          if (h.snap.combatMode===1) return tx.issue(gear);
          requestPeace();
          return;
        }
      }
      const swap = clothes && !supplyBusy(c) && !c.urgentHeal && optional(huntSwap(c,items,clothes.known));
      if (swap) {
        if (h.snap.combatMode===1) return tx.issue(swap);
        requestPeace();
        return;
      }
      if (!m.headChange && dungeon?.active && !lab.onMission && !c.urgentHeal &&
          enchant?.tieHome(pose,live,items)) return;
      if (!m.headChange && study?.active && !dungeon?.active && !lab.onMission && !transfer?.focus() &&
          !enchant?.busy && enchant?.tick(pose,live,items,true)) return;
      const free=!trip && !m.headChange && study && !study.active && !dungeon?.active && !lab.onMission;
      if (free && !transfer?.focus() && enchant?.settle(pose,live,items)) return;
      if (free && !combat.underAttack?.()) {
        // Give the next confirmed kit priority over a new departure.
        // Only the live vendor within reach can continue this purchase.
        if (c.stats.vitals[1].current>=.75*c.stats.vitals[1].max && staminaFraction(c.stats)>=.5) {
          for (const p of live) {
            if (p.kind!=="vendor" || !p.guid || !(isEnvCellId(pose.objCellId) ?
                p.objCellId===pose.objCellId && distance(pose,p)<2.7 :
                !isEnvCellId(p.objCellId) && distance(pose,p)<1.65)) continue;
            const key="shop:"+p.wcid+":"+tile(p);
            const room=h.TryGetPackRoomCached?.(), burden=h.TryGetBurden?.();
            const move=h.MoveItemToContainer && stockRoom(m,items,key,c.kitUses,room,burden);
            if (optional(move)) return tx.issue(move);
            if (reserveKit(m,items,key,c.kitUses,room,burden)) {
              choose(pose);
              if (c.goal) return follow(pose);
              break;
            }
          }
        }
        const room=h.TryGetPackRoomCached?.();
        const space=h.MoveItemToContainer && !supplyBusy(c) && !c.urgentHeal &&
          equipmentRoom(m,items,room);
        if (optional(space)) return tx.issue(space);
        const train=optional(itemTraining(c,c.magic)) || optional(lifeTraining(c)) || optional(rationTraining(c,items,room));
        if (train) return tx.issue(train);
        const operation=optional(magicInventory(c,items,room)) || optional(lifeInventory(c,items)) ||
          optional(rationCraft(c,items,room)) || !supplyBusy(c) && !c.urgentHeal && optional(trackerUse(c,items));
        if (operation) {
          if (h.snap.combatMode!==1) {
            requestPeace();
            return;
          }
          return tx.issue(operation);
        }
        if (enchant?.tick(pose,live,items)) return;
        // Recheck all local offers before the next hunt can claim the
        // route. The usual terrain, door and safety planner still runs.
        if (!transfer?.focus() && !m.roaming?.departing) {
          const counters=townCounters(c,pose,items,live);
          if (counters || brokerGoal(c,pose,items) || stoneGoal(c,pose,live)) {
            choose(pose,counters);
            if (c.goal) return follow(pose);
            return;
          }
        }
      }
      const order = !transfer?.focus() && clothes?.order(items);
      if (order && (m.headChange || order.restore || optional(order))) {
        if (h.snap.combatMode !== 1) {
          requestPeace();
          return;
        }
        return tx.issue(order);
      }
      if (!trip && dungeon && !dungeon.active && !study.active && !lab.onMission &&
          clothes?.ready() && !supplyBusy(c) && !c.urgentHeal && !conserving && !withdrawing) {
        const plan=staffTrip(c,pose,items,live);
        if (plan) startTrip(plan);
      }
      if (!trip && dungeon && !lab.onMission && dungeon.consider(pose,items,live)) {
        lab.settle();
        m.exploreUntil = 0;
        if (m.dungeons?.open?.trial?.hand.previous) return;
        if (m.fatigue) {
          conserving = fatigue.observe(pose);
          return;
        }
      }
      if (transfer) {
        const journey = transfer.order(pose, items, !clothes || clothes.ready(),live);
        if (journey) {
          if (h.snap.combatMode !== 1) {
            requestPeace();
            return;
          }
          if (journey.returnTrip && dungeon) {
            if (!dungeon.returnReady(pose)) return;
          } else if (!departure || distance(pose, departure.pose) > .3) {
            departure = { pose: { ...pose }, at: c.now };
            return;
          } else if (c.now - departure.at < 1500) return;
          departure = null;
          if (enchant?.travel(pose,live,items,journey,p=>transfer.sent(p))) return;
          if (journey.kind==="portal-recall" || journey.spellOnly) return;
          tx.issue(journey);
          if (m.pending) transfer.sent(journey);
          return;
        }
        departure = null;
        if (transfer.focus()) return;
      }
    }
    reconsiderShop(pose);
    if (!walk && !c.goal) {
      const canSupply=lab && !trip && !dungeon?.active && !study?.active && !lab.onMission;
      const supplier = canSupply && supplyReturn(c,pose,items,live);
      const buyer=canSupply && !supplier && buyerReturn(c,pose,items,live);
      const noteSafe=lab && !trip && !dungeon?.active;
      const note=noteSafe && !supplier && !buyer && noteReturn(c,pose,items,live);
      const report=lab && !trip && !dungeon?.active && !study?.active && reportRecall(c,pose,live);
      if (adaptive && !dungeon?.active && !combat.locked && h.RecallToLifestone &&
          (supplier || buyer || note || report || stranded(buildings.get(region)?.graph, pose, m, doors,live,
             (h.nearbyRangeM>=48 || h.nearbyRangeM===0) && combat.underAttack?.()===false) ||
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
        if (supplier) emit("supply-return",{ key:supplier,metres:distance(pose,m.returnPoint) });
        if (buyer) emit("buyer-return",{key:buyer,metres:distance(pose,m.returnPoint)});
        if (note) {
          const abortedStudy=!!study?.active, abortedLab=!!lab.onMission;
          if (abortedStudy) study.finish("interrupted",pose);
          if (abortedLab) lab.settle();
          emit("note-return",{key:note,metres:distance(pose,m.returnPoint),cash:count(items,273),abortedStudy,abortedLab});
        }
        const order={ kind: "recall", key: "recall", from: pose, supplier:supplier || undefined,
          buyer:buyer || undefined, note:note || undefined, report:report || undefined };
        if (!enchant?.travel(pose,live,items,order)) tx.issue(order);
        return;
      }
      recallWait = null;
      if (canSupply && prepareSupply(c,pose,items,live)) {
        conserving=fatigue.observe(pose,live);
        return;
      }
      if (bot.loot?.reserveSlots) {
        const room = h.TryGetPackRoomCached?.();
        const merge = makeRoom(items, m, room);
        if (merge) return tx.issue(merge);
        if (adaptive && h.MoveItemToContainer) {
          const makeQuestRoom = trip?.reserve?.() || ((c.townTasks || lab) && items.some(i => i.wcid === 33613 || supplyKey(i)));
          const move = roomForKit(items, m, room, makeQuestRoom, lab && !trip ? c.kitUses : undefined);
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
    if (c.goal && c.now - c.goal.start > 120000 && !(study && shopArrival(c,pose,live))) c.finish("timeout");
    // A lifestone recall defers shopping for two minutes. The same
    // timer must not hold a portal trip on the indoor landing pad.
    if (!c.goal && !trip && !transfer?.focus() && !dungeon?.active &&
        isEnvCellId(pose.objCellId) && m.shopAfter > c.now) return;
    if (!c.goal) choose(pose);
    if (c.goal) follow(pose);
  }
  // A momentary buff check stands a resting pilot up, even if no spell
  // is cast. Finish the current measured stop before starting a new buff.
  // Threats, loot, supplies, and casts already underway still go first.
  const resting=()=>study && c.goal?.kind==="recover" && !c.goal.lookout &&
    (m.fatigue || m.withdrawing) && c.now>=c.goal.start &&
    c.now-c.goal.start<(c.goal.initialStamina!=null ? 20000 : 30000) &&
    bot.buff && !h.snap.castBusy && !m.pending && !bot.buff.status?.itemPending;
  const slot = {
    name: "Progression",
    // Yield to an active transaction. Once the quest item is secured, leave
    // the room before scanning another body or acquiring another target.
    rank: () => returning() || crossing() || transfer?.focus() || escaping() && !combat.locked ||
      m.magicSwap && !bot.buff?.status?.desired ||
      m.exploreUntil > c.now ? "beforeCombat" : resting() ? "beforeBuffing" : "beforeIdle",
    enabled: () => true,
    wants: ctx => !ctx.lootPinned && !ctx.buffPinned && (!!owns() || !bot.movementClaimed()),
    tick: ctx => {
      const started=flow?.metrics && flow.clock();
      try { tick(ctx); }
      catch (e) {
        emit("error", { message: String(e.message).slice(0, 180) });
        c.finish("error");
        modeWait=false;
        waitReason="error";
        next = c.now + 5000;
      }
      finally {
        if (flow?.metrics) flow.record("dispatch",flow.clock()-started);
        if (flow?.handoff && router.pendingStop) {
          // A rejected handoff (including a busy host) must not be
          // retried from the same stale contact or equipment snapshot.
          flow.intent=null;
          flow.count("guarded");
          awaitScan=true;
          router.settleArrival();
        }
        continuation=preview=null;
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
    enchant?.dispose();
    if (addedTimeout && timeouts.getValue(timer) === 35) timeouts.set(timer,0,{source:"campaign"});
    rest.interrupt(c.goal);
    trip?.detach();
    bot.vt?.support?.supplies?.setSessionItems?.([]);
    combat.acquireRangeFn = oldRange;
    combat.preferredTargetFn = oldPreference;
    combat.avoidPullFn = oldAvoid;
    combat.resyncPeace = oldResync;
    if (bot.loot) {
      if (study) bot.loot.allowPickup = pickup;
      bot.loot.deferNewCorpses = false;
      bot.loot.trophy = null;
      bot.loot.reserveSlots = 0;
      bot.loot.reservePickup = null;
    }
    for (const owned of [slot, invest]) {
      const index = kernel.aux.slots.indexOf(owned);
      if (index >= 0) kernel.aux.slots.splice(index, 1);
    }
  };
}
