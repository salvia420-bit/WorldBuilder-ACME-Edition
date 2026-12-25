// The player has a local sheet, client collision geometry and one journal.
// Every actionable GUID is rediscovered in this session.
import { isEnvCellId, worldX, worldY, worldToOutdoorCell } from "../nav_frame.js";
import { treatments } from "./player_treatment.js";
import { edgeKey, isDropEdge, walkableExitDoor } from "../indoor_router.js";
import { playerGraph } from "./player_stairs.js";
import { exposure, lossStudy } from "./player_reserve.js";
import { portalSpaceActive } from "../portal_gate.js";
import { firstBlockingDisk } from "../portal_hazards.js";
import { approach, clearCounter, clearHop, crossesOpening, detour, dodgeTurn, escapeTurn, hopFacing, portalDisk } from "./outdoor.js";
import { launchCount, recentFlights } from "./player_motion.js";
import { physicsReport } from "./protocol_collision.js";
import { courtyardExit, distance, distanceToGoal, serviceWindow, tile, route, sidestep, raisedBarriers } from "./planner.js";
import { emptyTrail, trailOverlap, outdoorTile } from "./trail.js";
import { playerPassage, requireDoorCrossings } from "./player_passage.js";
import { clearDoorway, finishDoorTurn, nearTrigger, optionalWalk, roomCrossings, roomPath } from "./player_path.js";
import { centre as roomCentre, shorterScout } from "./rooms.js";
import { crossesWall, fieldRoutes } from "./terrain.js";
import { courtWalk, entranceBend, platformApproach, resumeCourtTurn, ridgeStep, ridgeSurvey, streetPlan, streetRouter } from "./streets.js";
import { doorCost, doorWalls } from "./doors.js";
import { random, record, progress } from "./memory.js";
import { interactions } from "./player_interactions.js";
import { encounters, levelEncounter } from "./player_encounters.js";
import { weaponStudy } from "./player_weapons.js";
import { challengeRange, challengeFor, canAssess, recoveryChallenge, recoveryInquiry, sameChallenge, stopChallenge, trialCeiling } from "./player_challenge.js";
import { closesOn, confirmHome, deferFrontier, detourRecall, drySearch, fieldPressure, frontierChoice, interruptedApproaches, newHome, occupyLandblock, onwardChoice, openHeading, outdoorSpan, peerGroup, projectedGap } from "./player_field.js";
import { outdoorLanding, portalVisits } from "./player_visits.js";
import { needsQuest, portalView, reportsContact } from "./player_portals.js";
import { componentStudy, delayLesson, learned, lessonDrop, lessonFromPack, lessonInterest, lessonOffer, lessonReserve, lessonRoom, spellbook, studyWaits, waitingLesson } from "./player_book.js";
import { castingDrop, magicPractice } from "./player_magic.js";
import { skillTraining } from "./player_training.js";
import { inqSkillForSchool } from "../../scene3d/spell_range.js";
import { isOutdoorCell, isShowableOnRadar, RADAR_RANGE_OUTDOOR, ODF_LIFESTONE, ODF_PORTAL, ODF_BINDSTONE,
  ODF_PLAYER, ODF_ATTACKABLE, ODF_STUCK, ODF_VENDOR, ODF_CORPSE, ODF_UI_HIDDEN } from "../../scene3d/target_cycle.js";
import { playerLogout } from "./player_logout.js";
import { armorTrial } from "./player_equipment.js";
import { priorities } from "./player_ranking.js";
import { origin } from "./learning.js";
import { competitiveFight, economy, REVIEW_MS, walkingCost } from "./player_economy.js";
import { componentShelf, freshMarket, marketStudy, materialStock, merchantSearch, resupplyPlan } from "./player_supply.js";
import { strategy } from "./player_strategy.js";
import { investment } from "./player_returns.js";
import { advance, balance, countSupply, engage, engagementRange, extraStorage, fraction, healingSkill, hostile, needSupply, ordinaryDrop, packInspector, partialStack, portableReserve, receipt, roomForDrops, spareItems, stackPlan, stockInspector, supplyFlags, supplyStock, supplyTarget, trade, upgrade } from "./player_policy.js";

const coord = ({objCellId,x,y,z})=>({objCellId,x,y,z});
const objectKey=p=>p.kind+":"+p.wcid+":"+tile(p);
const questBackoff=900000;
const recallBackoff=900000;
const point = (p,kind)=>({...coord(p),kind,key:kind+":"+tile(p)});
const cap = (rows,max,retain) => {
  let keys = Object.keys(rows);
  if (keys.length<=max) return;
  const count=keys.length-max;
  if (retain) {
    const disposable=keys.filter(k=>!retain(k));
    if (disposable.length>=count) keys=disposable;
  }
  // Numeric room IDs enumerate before every outdoor tile string,
  // including right after a restart. Compare played time explicitly.
  const at=k=>typeof rows[k]==="number" ? rows[k] : rows[k]?.at ?? -1;
  if (count===1) {
    const oldest=keys.reduce((a,b)=>at(a)<=at(b)?a:b);
    delete rows[oldest];
    return;
  }
  keys.sort((a,b)=>at(a)-at(b));
  for (let i=0;i<count;i++) delete rows[keys[i]];
};

// The client can stream several disconnected interiors at once. Walk the
// current door graph once, retaining dead ends that patrol pruning would omit.
function reachableRooms(graph, start, exclude) {
  const rooms=new Set([start]);
  for (const id of rooms) {
    const room=graph.get(id);
    for (const other of room.neighbors || []) {
      if (!rooms.has(other) && graph.has(other) && !exclude?.has(edgeKey(id,other)) &&
          !isDropEdge(room,graph.get(other))) rooms.add(other);
    }
  }
  return rooms;
}

function nextRoomOpen(rooms,exclude,a,b) {
  const x=rooms?.get(a),y=rooms?.get(b);
  return x?.neighbors?.includes(b) && y?.neighbors?.includes(a) && !exclude?.has(edgeKey(a,b)) &&
    !isDropEdge(x,y) && !isDropEdge(y,x) && doorCost(rooms,a,b)===0 && doorCost(rooms,b,a)===0;
}

// A side wall can have its own cell and bounding box. Do not aim
// a routine scout at the wall if both adjoining floors already open
// directly onto each other. Keep all routes and live goals intact.
function sideWall(rooms,id,exclude) {
  const r=rooms.get(id);
  if (!r?.wallOnly || r.stairs || r.exits?.length || r.neighbors.length!==2 ||
      r.doors?.length!==2 || !r.doors.every(walkableExitDoor)) return false;
  const [a,b]=r.neighbors;
  if (a===b || !r.doors.some(d=>d.other===a) || !r.doors.some(d=>d.other===b) ||
      !nextRoomOpen(rooms,exclude,a,b)) return false;
  const connects=(from,to)=>{
    const n=rooms.get(from);
    return Math.abs(n.floorZMin-r.pos.z)<.12 && Math.abs(n.floorZMax-r.pos.z)<.12 &&
      n.neighbors.includes(id) && n.doors?.some(d=>d.other===to && walkableExitDoor(d));
  };
  if (!connects(a,b) || !connects(b,a)) return false;
  return r.doors.some(({at,normal:n})=>Math.abs(Math.hypot(n.x,n.y)-1)<.05 &&
    Math.abs((at.x-r.pos.x)*n.x+(at.y-r.pos.y)*n.y)<.4);
}

export function drivePlayer(c) {
  const {bot, memory:m, emit} = c;
  const {host:h, combat, router, loot, kernel} = bot;
  const social=c.interactions=interactions(c,request);
  const model=social.model;
  const study=c.encounters=encounters(c,(a,actor,max)=>training.attack(a,actor,max));
  const rates=c.economy=economy(c);
  const provision=resupplyPlan(c);
  const merchants=merchantSearch(c);
  const fieldPlan=strategy(c);
  const visits=c.voyages=portalVisits(c);
  const book=spellbook(h,emit);
  const materials=componentStudy(h,book,m,emit,()=>c.stats);
  const training=skillTraining(c,issue,()=>new Set([...book.entries.values()].filter(s=>
    s.beneficial && s.kind===1 && s.seconds>0 && s.listed!=null && s.listed<=c.stats.vitals[5]?.max
  ).map(s=>inqSkillForSchool(s.school))));
  const inspectCarried=packInspector(h);
  const care=treatments(c);
  let studyAfter=c.now+60000;
  const scrolls=studyWaits(c);
  let inspectStacksUntil=0;
  let nextRidge=0;
  const practice=c.practice=magicPractice(c,book,issue,request,materials);
  const armor=armorTrial(c,issue);
  const passage=playerPassage(c);
  const crossingsSeen=roomCrossings(c);
  const streets=streetRouter();
  const terrain=h.s?.terrainHeightAt && ((x,y)=>h.s.terrainHeightAt(x,y));
  const wallsAt=pose=>streets.nearby(globalThis.__hbSceneWasm,pose,c.now);
  const refuges=new Map();
  const track=[];
  const dry=drySearch(c,track,model.siteLevel);
  const interruptedWalks=interruptedApproaches();
  const surveyRidge=ridgeSurvey(), surveySkirt=ridgeSurvey();
  let quietSince, stableSince, lastHealth, quietRest, hopLanding, incoming;
  const xy=p=>[worldX(p.objCellId,p.x),worldY(p.objCellId,p.y)];
  // A clear destination can still take the player straight through a
  // threat. Only penalize movement that closes on it, never moving away.
  function crossings(from,to,threats,clearance=14,except,observation) {
    if (isEnvCellId(from.objCellId) || isEnvCellId(to.objCellId)) return 0;
    const [x,y]=xy(from), [u,v]=xy(to), dx=u-x, dy=v-y;
    if (!dx && !dy) return 0;
    let count=0;
    for (const p of threats) {
      if (p.kind!=="creature" || isEnvCellId(p.objCellId) || except && p.guid===except) continue;
      const [a,b]=xy(p), rx=a-x, ry=b-y;
      const gap=projectedGap(dx,dy,rx,ry);
      if (!(gap<clearance)) continue;
      count++;
      if (observation && (!observation.nearest || p.distance<observation.nearest.distance)) {
        observation.nearest=p;
        observation.gap=gap;
      }
    }
    return count;
  }
  const exposed=(from,to,threats)=>crossings(from,to,threats)>0;
  let groups=[],hard=[],companyRisk=[],openings=[],closingFoe;
  const outward=()=>m.discovery?.outing && !m.discovery.outing.back;
  const cutsGroup=(pose,p)=>crossings(pose,p,groups,outward()?24:14)>0;
  const plainWalk=g=>!g.refuge && !g.objective && !g.returnPortal && !g.contact && !g.interaction &&
    !g.plan && !g.recheck && !g.lookForPortal && (g.kind==="scout" || g.kind==="revisit");
  const isFreeWalk=g=>!escape && !rest && !m.pending && !combat.locked && !combat.underAttack() && plainWalk(g);
  const freeApproach=g=>companyRisk.length && isFreeWalk(g);
  // A voluntary lock hands the chase to the client. Decline the pull
  // before then if the line could trigger unintended travel.
  const freePull=()=>!escape && !combat.locked && !combat.underAttack();
  const portalInLine=p=>openings.length && freePull() && crossesOpening(h.snap.pose,p,openings);
  const avoidOpenings=g=>openings.length && (g.kind==="attune" || (g.kind==="hunt" ? freePull() : isFreeWalk(g))) ? openings : undefined;
  // The nearest member can be inside the crowd radius while the rest
  // are just beyond it. A short pursuit still closes on the whole group.
  const throughGroup=(p,pull=true)=>p.distance>=5 && !isEnvCellId(h.snap.pose.objCellId) &&
    (groups.some(t=>t.guid===p.guid) || cutsGroup(h.snap.pose,p) ||
      pull && hard.length>0 && freePull() && needsSpace() && crossings(h.snap.pose,p,hard,48,p.guid)>0 ||
      companyRisk.length>0 && !escape && !combat.locked && !combat.underAttack() &&
        crossings(h.snap.pose,p,companyRisk,24)>0);
  const clearSpot=p=>!(m.danger[tile(p)]>c.now) && !live.some(o=>
    o.kind==="creature" && distance(p,o)<=12 || o.kind==="portal" && distance(p,o)<3);
  // A handover can change access. A previously refused nearby portal
  // deserves one fresh look, subject to the usual travel safety gates.
  let deliveryAt=0;
  for (const [key,r] of Object.entries(m.places)) {
    if (key.startsWith("give:") && r.outcome==="success") deliveryAt=Math.max(deliveryAt,r.at);
    if (needsQuest(r.outcome)) c.portalBook.deny(key,r.outcome,r.at);
  }
  const seen = new Map(), requested = new Map(), known = new Map();
  const losses=lossStudy(c);
  let previousSurvey, strongSight;
  // Snapshot only scalars on a normal tick. Construct the anonymous
  // account of the last view on demand, before clearing this life.
  let viewWall, viewHp, viewMax, viewStamina, viewCapacity, viewLock, viewPressed, viewLeaving;
  // At most one request per 600ms, forgotten after 15s or on travel.
  // The journal gets only interval counts, never the pending IDs.
  const distant=new Map();
  let checks=0, answers=0, alternatives=0, alternativeAnswers=0;
  let outerChecks=0, outerReadings=0, nextOuter=0;
  let roomChecks=0, roomReadings=0;
  let compared=0, usableFirst=0, rateFirst=0, revisedAnswers=0;
  let stackAfter=0, stock=supplyStock(), carriedHealth=false, carriedStamina=false;
  let lootHold, stalledFoe, closestPortal, closestStone, closestShop, pinned, restPressure, delayedSearch, careRetry, missedExit, recovery, follower;
  let live=[], returns=[], items=[], safe, fight, escape, graph, loading, shop, rest, next=0, assess=0, nextRaise=0;
  const instrument=()=>items.find(i=>i.equipMask & (0x100000|0x400000|0x2000000));
  const earnings=c.investment=investment(c,()=>known.get(instrument()?.guid),healingSkill);
  const weapons=c.weapons=weaponStudy(c,()=>{
    const main=instrument();
    // The combat text identifies damage, not the hand that dealt it.
    if (!main || items.some(i=>i!==main && i.itemType===1 && i.equipMask)) return;
    const w=known.get(main.guid);
    if (w?.wcid===main.wcid && w.equipMask===main.equipMask) return w;
  });
  let raises=0, checkLootUntil=0, settleLootUntil=0, lastKills=0, lastLock, streak, anchor, lastSurvey=-Infinity, nextMove=0, geometryRetry=0, noRouteSince;
  const blocked = key => m.cooldown[key] > c.now;
  let preparing, otherShop;
  function endPreparation(reason) {
    if (!preparing) return;
    emit("travel-ready",{reason,duration:c.now-preparing.start,before:preparing.before,
      after:c.stats?.vitals?.[3]?.current});
    preparing=undefined;
  }
  // Allow natural recovery before a longer walk. This never changes the
  // required reserves and does not hold priority over combat or supplies.
  function recoverForTravel(canStart) {
    const current=c.stats?.vitals?.[3]?.current;
    if (preparing) {
      if (current>preparing.high) {preparing.high=current;preparing.last=c.now;}
      if (!canStart) endPreparation("interrupted");
      else if (stam()>=.75) endPreparation("ready");
      else if (c.now-preparing.last>=10000) endPreparation("stalled");
      else if (c.now-preparing.start>=30000) endPreparation("timeout");
      return !!preparing;
    }
    if (!canStart || stam()>=.75 || blocked("prepareTrip")) return false;
    preparing={start:c.now,last:c.now,before:current,high:current};
    m.cooldown.prepareTrip=c.now+300000;
    stop();
    return true;
  }
  m.sites ??= {};
  m.types ??= {};
  m.vendors ??= {};
  m.kitTypes ??= [];
  m.danger ??= {};
  m.portals ??= {};
  // Read the character's own effect. Only a current observation can
  // authorize practising on a weak type. Never estimate it from deaths.
  let vitaeAt;
  c.lastPenalty=0;
  delete m.vitae;
  function readPenalty() {
    const value=h.TryGetVitae?.(1);
    if (Number.isFinite(value) && value>0 && value<=1) return Math.round(100*(1-value));
  }
  function condition() {
    if (vitaeAt<=c.now && c.now-vitaeAt<4000) return;
    vitaeAt=c.now;
    const penalty=readPenalty();
    if (penalty==null) {
      delete m.vitae;
      return;
    }
    c.lastPenalty=penalty;
    if (m.vitae!==penalty) {
      visits.recovered(m.vitae,penalty);
      emit("vitae",{penalty});
    }
    m.vitae=penalty;
  }
  // Recheck any outstanding action against the first sheet. Never resend it.
  if (m.pending) m.pending.interrupted=true;
  const stop = () => {
    passage.reset();
    if (router.state==="WALK" || router.state==="PORTAL") router.cancel();
    anchor=undefined;
  };
  c.finish = (outcome,reason,streetFailure) => {
    stop();
    const g=c.goal;
    if (!g) return;
    const duration=c.now-g.start;
    if (supplyChest(g,true)) visits.browsing(duration);
    // Reassess an interrupted interaction from sight, with a short delay.
    const blink=outcome==="lost" && g.kind==="attune" && !g.issued;
    const interrupted=blink || outcome==="interrupted" && (g.kind==="portal" ||
        g.kind==="talk" && reason==="approach risk" && !g.issued) ||
      outcome==="contact" && !m.pending && (g.interaction || g.contact || g.returnPortal || g.kind==="portal");
    // Contact leaves the route untested. Keep the full walking cooldown
    // and emit the event so the observer can check for a reward.
    const fieldContact=outcome==="contact" && g.region==="outside" &&
      (g.kind==="scout" || g.kind==="revisit") && !g.refuge && !g.guid;
    // An optional approach can lose its clearance before the player
    // reaches the object. Preserve any prior results for that entrance.
    const deferred=outcome==="unsafe" && g.deferred && g.kind==="portal";
    if (deferred) {
      const seek="seek:"+g.key;
      m.cooldown[seek]=Math.max(m.cooldown[seek] || 0,c.now+900000);
      if (g.streetPause) visits.deferStreet(g.key,reason);
    } else if (!interrupted && !fieldContact) {
      model.outcome(g,outcome,reason);
      record(m,g.key,outcome,duration,m.lastXp-g.xp);
    }
    // A blocked walk to an already travelled exit is distinct from a
    // rejected use. Reaching the actual room can change the former.
    if (outcome==="blocked" && !reason && !m.pending && !blocked(g.key) && g.moving &&
        leavingPortal(g) && outdoorExit(g,g.key) && !g.contactAt && !g.approached &&
        isEnvCellId(h.snap.pose?.objCellId) && h.snap.pose.objCellId!==g.objCellId &&
        (h.snap.pose.objCellId>>>16)===(g.objCellId>>>16) && !blocked("exitRoom") && visits.leave())
      missedExit={key:g.key,guid:g.guid,wcid:g.wcid,cell:g.objCellId,at:c.now,until:c.now+60000};
    if (outcome!=="success") m.cooldown[g.key]=Math.max(m.cooldown[g.key] || 0,c.now+(blink?1500:interrupted?8000:60000));
    if (g.kind==="shop") {
      const localMiss=g.ingredients && g.localMaterial && outcome==="blocked" &&
        ["height","sill","orientation","polygon","exit"].includes(streetFailure) &&
        !g.issued && !g.moving && !g.streetStep && !m.pending && duration>=0 && duration<=2500 &&
        !blocked("market") && !blocked("secondShop") && m.cooldown.materialWalk===g.start+REVIEW_MS;
      m.cooldown.market=c.now+180000;
      if (g.resupply && outcome==="blocked") allowAlternative(g.key);
      else if (localMiss)
        otherShop={key:g.key,guid:g.guid,until:m.cooldown.market,material:m.cooldown.materialWalk};
    }
    if (g.kind==="scout" && outcome!=="success") delete m.bearing;
    if (g.kind==="portal" && outcome==="blocked" && !reason) visits.blockedDetour(g);
    const afterHop=g.hop && h.snap.pose?.objCellId && !isEnvCellId(h.snap.pose.objCellId) ?
      distance(g.hop,h.snap.pose) : undefined;
    const quiet=pinnedWalk?.quietHop;
    if (quiet && quiet.sent===g.hop?.at && outcome==="blocked" && !reason &&
        g.kind==="scout" && g.stationary && c.now-quiet.sent>=2500 && afterHop<.4 &&
        pinnedWalk.last===c.now && h.snap.pose.cellResolved===true && grounded(h.snap.pose))
      quiet.blocked=c.now;
    emit("outcome",{kind:g.kind,key:g.key,outcome,duration,...(reason && {reason}),
      ...(streetFailure && {streetFailure}),
      ...(g.obstructions && {obstructions:g.obstructions}),
      ...(g.warning && {warning:g.warning}),
      ...(g.walkMargin && {walkMargin:g.walkMargin}),
      ...(g.waitedForLevel && {waitedForLevel:true}),
      ...(g.frontierDelay && {frontierDelay:g.frontierDelay}),
      ...(deferred && {deferred:true}),
      ...(deferred && g.streetPause),
      ...(afterHop<=150 && {afterHop:Math.round(afterHop*10)/10}),
      ...(g.errorCode && {errorCode:g.errorCode})});
    c.goal=undefined;
  };
  c.portalRefusal=(code,reason)=>{
    const g=c.goal,p=m.pending;
    if (g?.kind!=="portal" || !g.guid || c.exiting) return;
    if (p) {
      if (p.interrupted || p.arrived || p.kind!=="portal" || p.key!==g.key ||
          p.guid!==g.guid || c.now-p.sent>9000) return;
    } else {
      // Touch-triggered portals can refuse before the explicit use. Limit
      // attribution to the current contact leg and the live nearby object.
      const target=h.TryGetObjectPosition(g.guid);
      if (!g.moving || !router.route?.[router.leg]?.portal || router.state!=="WALK" ||
          !target?.objCellId || !(h.TryGetObjectDescFlags(g.guid)&0x40000) ||
          h.TryGetObjectWcid(g.guid)!==g.wcid || !(distance(h.snap.pose,target)<=2.5)) return;
    }
    g.errorCode=code;
    if (p) {
      p.refused=true;
      p.errorCode=code;
      p.reason=reason;
      // A definitive rejection resolves the outstanding-use timeout.
      m.cooldown.portal=c.now+10000;
      settle(false);
    } else c.finish(reason);
    if (needsQuest(reason)) {
      // Back off this entrance alone. A later delivery may change access.
      c.portalBook.deny(g.key,reason);
      m.cooldown[g.key]=c.now+questBackoff;
    }
  };
  c.leave=()=>stop();
  c.killed=guid=>seen.get(guid)?.wcid;
  c.measured=guid=>seen.get(guid)?.level;
  const packRoom=()=>h.TryGetPackRoomCached ? h.TryGetPackRoomCached() : h.TryGetPackRoom?.();
  function earnedItems() {
    const goods=m.discovery.goods, picked=new Set();
    if (!goods || !items.length) return picked;
    const wanted=new Set(model.active().flatMap(t=>model.targets(t)));
    const held=new Map(items.map(i=>[i.guid,i]));
    for (const [id,r] of Object.entries(goods)) {
      const guid=Number(id), item=held.get(guid);
      if (!item && c.now-sessionStart<90000) continue;
      if (!item || item.wcid!==r.wcid || item.itemType!==r.type || item.value!==r.value ||
          item.stackSize!==1 || r.at>c.now) {
        delete goods[id];
        continue;
      }
      if (!wanted.has(item.wcid) && !m.kitTypes.includes(item.wcid)) picked.add(guid);
    }
    return picked;
  }
  c.pack=()=>{
    const room=packRoom();
    return {free:room?.freeItemSlots,main:room?.main?.free,kitUses:stock.kitUses,kits:stock.kits,
      staminaDoses:stock.staminaDoses};
  };
  c.measuredReserve=()=>care.reserve(known,row=>!blocked("heal:"+row.guid));
  c.clearForReturnTurn=()=>hp()>=.98 && stam()>=.8 && readPenalty()===c.lastPenalty &&
    !live.some(p=>p.kind==="creature" && p.distance<=48);
  function warn(p,local=false) {
    if (!p) return;
    const site=tile(p);
    m.danger[site]=Math.max(m.danger[site] || 0,c.now+600000);
    // A paid bearing must earn its influence again after a retreat.
    if ((m.discovery.frontier?.margin || m.discovery.frontier?.yieldShift) && !isEnvCellId(p.objCellId))
      delete m.discovery.frontier.block;
    if (local) stalledFoe={guid:p.guid,wcid:p.wcid,until:c.now+30000};
    else if (p.wcid) m.cooldown["risk:"+p.wcid]=c.now+300000;
  }
  c.died=()=>{
    losses.died(items,known,!!shop);
    closeGroup=undefined;
    releasedRecall=lastRescue=walkRecall=undefined;
    rates.died();
    fieldPlan.loss(true);
    provision.finish("death");
    merchants.cancel("death");
    passing=undefined;
    interruptedWalks.clear();
    trap=obstruction=incoming=pinnedWalk=undefined;
    vitaeAt=undefined;
    delete m.vitae;
    c.lastPenalty=0;
    closeShop("death");
    dry.end("death");
    crossingsSeen.entered();
    delayedSearch=undefined;
    visits.caution(true);
    practice.abort("death");
    study.finish("deaths");
    study.reset();
    distant.clear();
    previousSurvey=strongSight=closingFoe=undefined;
    endPreparation("death");
    model.reset();
    if (c.goal) model.outcome(c.goal,"death");
    streak=undefined;
    warn(fight || h.snap.pose);
    stop();
    m.recoveringSince=c.now;
    if (m.pending) settle(false);
    if (spentReserve) {
      if (spentReserve.death!=null || c.now<spentReserve.at || c.now-spentReserve.at>30000)
        spentReserve=undefined;
      else spentReserve.death=c.now;
    }
    armor.interrupt();
    c.goal=shop=escape=pinned=restPressure=safe=fight=careRetry=missedExit=recovery=follower=undefined;
    refuges.clear();
    m.deathSite=coord(h.snap.pose);
    hopLanding=undefined;
    m.recentDeaths=[...(m.recentDeaths||[]).filter(t=>t>c.now-300000),c.now];
    if (m.recentDeaths.length>=3) kernel.holdForOperator();
  };
  c.arrived=cell=>{
    losses.arrived(cell);
    merchants.cancel("transfer");
    if (spentReserve) {
      if (spentReserve.death!=null && spentReserve.death===m.recoveringSince &&
          !spentReserve.landed && cell) spentReserve.landed=cell;
      else spentReserve=undefined;
    }
    const released=releasedRecall;
    releasedRecall=lastRescue=undefined;
    if (released && c.now>=released.released && c.now-released.sent<=30000 &&
        !m.pending?.travel && !m.pending?.interrupted && (!m.pending || m.pending.kind==="heal") &&
        m.lossAt==null && m.recoveringSince==null && cell===released.cell &&
        m.sanctuary?.at===released.bound && cell===m.sanctuary.objCellId) {
      rememberRescue(released,cell);
      emit("recall-arrival",{sent:released.sent,duration:c.now-released.sent,
        released:released.released,trapped:true});
    } else if (m.pending?.kind==="recall" && m.pending.trapped && m.pending.destination===cell)
      rememberRescue(m.pending,cell);
    rates.end();
    fieldPlan.transfer();
    if (!m.pending?.provision) provision.finish("transfer");
    passing=undefined;
    interruptedWalks.clear();
    care.reset();
    trap=obstruction=incoming=pinnedWalk=undefined;
    closeShop("travel");
    dry.end("travel");
    crossingsSeen.entered();
    quietSince=stableSince=quietRest=hopLanding=undefined;
    delayedSearch=undefined;
    const returning=m.pending?.travel==="recall" && cell && m.pending.destination===cell;
    if (!returning) {
      if (m.pending?.travel) m.pending.interrupted=true;
      practice.abort("arrival");
    }
    const crossed=visits.arrived(c.goal,cell,walkRecall);
    walkRecall=undefined;
    if (m.pending?.kind==="portal") {
      m.pending.arrived=crossed;
      if (!crossed) m.pending.interrupted=true;
    }
    practice.travel.arrived(crossed?c.goal.key:undefined);
    closeGroup=undefined;
    study.reset();
    distant.clear();
    previousSurvey=strongSight=closingFoe=undefined;
    endPreparation("arrival");
    streak=undefined;
    if (crossed) {
      if (c.goal.untried || c.goal.repeatVisit) m.cooldown.untriedPortal=c.now+300000;
      delete m.portalDenials?.[c.goal.key];
      const from=coord(c.goal);
      if (isEnvCellId(from.objCellId) && isOutdoorCell(cell)) social.leftInterior(from.objCellId);
      if (c.goal.enter && c.goal.inRoom && isEnvCellId(from.objCellId) && portalView(c.goal))
        from.viewpoint=coord(c.goal.viewpoint);
      m.portals[c.goal.key]={wcid:c.goal.wcid,from,cell,at:c.now,life:m.metrics.deaths};
      // A confirmed hop resolves the long timeout for an explicit use.
      if (m.pending?.kind==="portal" && m.pending.key===c.goal.key) m.cooldown.portal=c.now+10000;
      c.finish("success");
    } else c.finish("interrupted");
    model.reset();
    armor.interrupt();
    shop=escape=pinned=restPressure=safe=fight=careRetry=missedExit=recovery=follower=undefined;
    refuges.clear();
    delete m.bearing;
    graph=undefined; geometryRetry=0; noRouteSince=undefined;
  };
  c.award=(e)=>{
    rates.paid(e);
    passing=undefined;
    interruptedWalks.clear();
    dry.end("reward");
    visits.paid(e);
    study.award(e);
    practice.travel.paid(e);
    const estimate=m.types[e.wcid];
    const inferred=!e.creatureLevel && !estimate?.variable ? estimate?.level : undefined;
    fieldPlan.paid(e,e.creatureLevel || inferred);
    model.earned(e.wcid,e.gain,e.creatureLevel || inferred);
    const key=tile(e.pose);
    const site=m.sites[key] || {kills:0,xp:0};
    m.sites[key]={...coord(e.pose),at:c.now,kills:site.kills+1,xp:site.xp+e.gain,level:e.creatureLevel,
      ...(site.kills && !isEnvCellId(e.pose.objCellId) && {lastGain:e.gain}),
      ...(inferred && {estimatedType:e.wcid})};
    cap(m.sites,128);
  };
  // A WCID is shared by spawns. Without one, keep the cooldown local to this GUID.
  const idKey=p=>p.wcid ? "creature:"+p.wcid : p.guid;
  const levelOf=p=>p.level ?? p.estimate;
  const depleted=()=>m.kitTypes.length>0 && !carriedHealth && c.pack().kitUses===0;
  const needsSpace=()=>c.lastPenalty>0 || depleted();
  const needsRelief=()=>m.vitae>=15 && m.vitae===c.lastPenalty && (m.vitae>=20 || depleted());
  // Refusing a fight is of little use if the next free walk runs into
  // the same creature. Keep an escape route open during recovery.
  const exposedWhileWeak=p=>!isEnvCellId(p.objCellId) &&
    (model.beyondRecovery(levelOf(p)) || !levelOf(p) && depleted());
  const uncertain=p=>!!strongSight && !levelOf(p) && !isEnvCellId(p.objCellId);
  const hazardous=p=>p.kind==="creature" && (p.avoid || !!p.costly || levelOf(p)>1.2*m.level ||
    uncertain(p) && freePull() ||
    !isEnvCellId(h.snap.pose.objCellId) && exposedWhileWeak(p));
  c.visiblePortals=()=>live.filter(p=>p.kind==="portal" && p.wcid && p.distance<=8 && !blocked(objectKey(p)))
    .map(p=>({guid:p.guid,wcid:p.wcid,type:p.type,portal:objectKey(p)}));
  const due=(guid,key=guid,delay=60000)=>!c.exiting && guid && assess<=c.now &&
    c.now-(requested.get(key) ?? -Infinity)>=delay;
  function request(guid,key=guid,delay=60000,repeat=false) {
    if (!due(guid,key,delay)) return;
    requested.set(key,c.now);
    assess=c.now+600;
    if (h.RequestId(guid)===false) return false;
    const p=seen.get(guid);
    if (p && key===idKey(p)) {
      // The throttle is shared by type. Only this live individual was
      // actually submitted for assessment, even if no level comes back.
      if (p.at===c.now && !p.level) p.askedAt=c.now;
      study.checking(p,!!combat.locked || combat.underAttack(),repeat);
    }
    return true;
  }
  function assessDistant(pose) {
    if (c.exiting || c.now<assess) return;
    let prospect, blockedFirst=false, rank=-1, trial=false, revised=false, priced=false;
    const pool=[];
    // A recently checked type can stay closest for a whole walk.
    // Pick among types whose own retry delay has actually elapsed.
    for (const p of live) {
      if (p.distance>80) break;
      if (p.kind!=="creature" || !(p.estimate>0) || p.avoid) continue;
      if (p.estimate>m.level*1.2) {
        if (p.distance<=60 && !isEnvCellId(pose.objCellId) && !isEnvCellId(p.objCellId) &&
            due(p.guid,idKey(p),15000) && canAssess(range(),p.wcid,p.estimate)) {
          prospect=p; blockedFirst=false; trial=true; break;
        }
        continue;
      }
      if (p.distance<=24 || rank===3 && pool.length>=8) continue;
      if (!due(p.guid,idKey(p),15000)) {
        if (!prospect) blockedFirst=true;
        continue;
      }
      // Prefer a clear approach, then a possible peer. Distance breaks
      // ties because the current survey is already ordered by distance.
      // The recovery buffer governs movement. Asking from here needs no approach.
      const score=(throughGroup(p,false)?0:2)+(p.estimate>=.8*m.level?1:0);
      if (score>rank) {prospect=p; rank=score;}
      if (score>=2 && pool.length<8 && !pool.some(q=>q.wcid===p.wcid)) pool.push(p);
    }
    // Spend the same single spare request on a useful question. An
    // earlier spawn can rank an inquiry, never approve a chase. Retain
    // the original fallback when none would help with a field decision.
    const compare=!trial && pool.length>1 && pool.includes(prospect) &&
      !isEnvCellId(pose.objCellId) && !m.pending && !m.discovery.outing && !returns.length &&
      !social.seeking() && !social.lootTask() && !interested() && !practice.busy() && !armor.busy();
    if (compare) {
      const state={health:hp(),stock:stock.kitUses+(carriedHealth?1:0),vitae:c.lastPenalty};
      const usable=pool.filter(p=>!isEnvCellId(p.objCellId) && !p.costly &&
        !model.beyondRecovery(p.estimate) && !lowReturn(p,p.estimate) && !portalInLine(p) &&
        rates.safe(p,{...state,group:groupAt(p)}));
      const pick=usable.length>1 && rates.prefer(usable,{...state,groupAt,walk:walkingCost(track,c.now)});
      const fallback=usable.includes(prospect) ? prospect :
        usable.find(p=>p.estimate>=.8*m.level) || usable[0] || prospect;
      const selected=pick && usable.find(p=>p.guid===pick) || fallback;
      revised=selected!==prospect;
      priced=selected!==fallback;
      prospect=selected;
    }
    if (!prospect || !request(prospect.guid,idKey(prospect),15000)) return;
    checks++;
    if (blockedFirst) alternatives++;
    if (compare) compared++;
    if (revised) {
      if (priced) rateFirst++;
      else usableFirst++;
    }
    distant.set(prospect.guid,{wcid:prospect.wcid,until:c.now+15000,alternative:blockedFirst,revised});
  }
  function recheckField(pose,foes) {
    // Last priority in the ordinary shared appraisal slot. A limited
    // reply may warrant one more look while passing. Never wait for it.
    if (c.now<assess || c.exiting || !foes.length || m.pending || practice.busy() || armor.busy() ||
        busyLoot() || h.snap.castBusy || h.GetBusyState?.() || m.lossAt!=null || m.discovery.outing ||
        pose.cellResolved===false || c.goal && !fieldWalk(c.goal)) return;
    let harder;
    for (const p of foes) {
      if (p.distance>80) break;
      if (p.distance<=24 || p.level || p.avoid || p.costly ||
          !study.secondLook(p,requested.get(idKey(p))) ||
          throughGroup(p) || portalInLine(p)) continue;
      if (p.estimate>1.2*m.level) {
        if (p.distance<=60 && !harder && canAssess(range(),p.wcid,p.estimate)) harder=p;
        continue;
      }
      if (p.estimate && lowReturn(p,p.estimate)) continue;
      if (p.estimate && model.beyondRecovery(p.estimate) &&
          !(freePull() && !rest && !preparing && !loading && !returns.length && !interested() &&
            !provision.seeking() && !social.seeking() && !social.lootTask() &&
            clearTrial(p) && recoveryInquiry(m,p,recoveryState()) && readPenalty()===c.lastPenalty)) continue;
      if (request(p.guid,idKey(p),5000,true)) distant.delete(p.guid);
      return;
    }
    // A limited reply to an otherwise eligible challenge can use the
    // same spare second look. Ordinary inquiries have first claim.
    // Neither the estimate nor this request authorizes an approach.
    if (harder && freePull() && !rest && !preparing && !loading && !returns.length &&
        !interested() && !provision.seeking() && !social.seeking() && !social.lootTask() &&
        c.lastPenalty===0 && m.vitae===0 && hp()>=.95 && stam()>=.8 && c.pack().kitUses>=6 &&
        !m.types?.[harder.wcid]?.variable && clearTrial(harder) && readPenalty()===0 &&
        request(harder.guid,idKey(harder),5000,true)) distant.delete(harder.guid);
  }
  let lastRange, checkedAt;
  // A gap between the levels we can test and the next ones we see
  // is worth measuring from the road. Keep the same appraisal budget.
  // No turn, wait, target, or change to the challenge limit.
  function lookBeyond(pose,foes) {
    if (c.now<assess || c.now<nextOuter || foes.length!==1 || c.exiting || !isOutdoorCell(pose.objCellId) ||
        pose.cellResolved===false || c.lastPenalty!==0 || m.vitae!==0 || m.lossAt!=null || m.pending ||
        !freePull() || c.goal && !fieldWalk(c.goal) || m.discovery.outing || returns.length ||
        rest || shop) return;
    const p=foes[0];
    if (!p.wcid || !isOutdoorCell(p.objCellId) || !(p.estimate>1.2*m.level) || p.level ||
        p.avoid || p.costly || !(p.distance>24 && p.distance<=60) || !due(p.guid,idKey(p),15000) ||
        hp()<.95 || stam()<.8 || !(c.pack().kitUses>=6) || study.hitAfter(c.now-15000,15000) ||
        social.seeking() || social.lootTask() || interested() || provision.seeking() ||
        practice.busy() || armor.busy() || busyLoot() || h.snap.castBusy || h.GetBusyState?.()) return;
    const band=range();
    if (band) {
      if (band.cooling || band.avoid.has(p.wcid) || !(p.estimate>band.limit) ||
          p.estimate>Math.min(2*m.level,band.limit+2*(band.limit-band.start))) return;
    } else {
      // An uneven record can close all harder trials. A recent measured
      // peer payment can still justify looking while walking past.
      const db=m.encounters, mode=fightingStyle(), peer=db?.baselines?.[mode]?.peer;
      const row=peer && levelEncounter(db.profiles[peer.id+"/"+mode],m.level);
      if (!row || mode!==db.mode || !(peer.at>0 && peer.at<=row.at && row.at<=c.now &&
          c.now-peer.at<REVIEW_MS && row.paidMeasured>0 && row.level===m.level &&
          row.enemy>=.8*m.level && row.enemy<=1.2*m.level && !m.types?.[peer.id]?.variable &&
          (!m.types?.[peer.id]?.level || m.types[peer.id].level===row.enemy)) ||
          p.estimate>1.6*m.level || db.setback!=null && c.now-db.setback<120000 ||
          m.recentDeaths?.some(t=>c.now-t<REVIEW_MS) || blocked("challenge") || blocked("peerTrial")) return;
    }
    if (readPenalty()!==0) return;
    nextOuter=c.now+60000;
    if (request(p.guid,idKey(p),15000)) {
      outerChecks++;
      distant.set(p.guid,{wcid:p.wcid,until:c.now+5000,outer:true});
    }
  }
  // An estimated higher level suppresses the normal unknown-actor
  // question. Use an idle request during a witnessed visit.
  // Share the minute allowance with distant field observations.
  function checkOccupant(pose) {
    if (!isEnvCellId(pose.objCellId) || c.now<assess || c.now<nextOuter || c.exiting ||
        !m.level || c.lastPenalty || m.vitae || m.lossAt!=null || m.pending ||
        m.recentDeaths?.some(t=>c.now-t<600000) || hp()<.95 || stam()<.8 || busyLoot() ||
        practice.busy() || armor.busy() || h.snap.castBusy || h.GetBusyState?.() ||
        !live.some(p=>p.kind==="creature" && p.estimate>1.2*m.level) ||
        live.some(p=>p.kind==="creature" && p.distance<=12)) return;
    if (!visits.sampling(pose) || !freePull() || !(c.pack().kitUses>=6) || readPenalty()!==0) return;
    const p=live.find(q=>q.kind==="creature" && q.wcid && !q.avoid && !q.uncertainPosition &&
      isEnvCellId(q.objCellId) && q.objCellId>>>16===pose.objCellId>>>16 && q.distance<=48 &&
      !q.level && q.estimate<=trialCeiling(m.level) && beyondTrials(q,1.2*m.level) &&
      due(q.guid,idKey(q),15000));
    if (!p) return;
    nextOuter=c.now+60000;
    if (request(p.guid,idKey(p),15000)) {
      roomChecks++;
      distant.set(p.guid,{wcid:p.wcid,until:c.now+5000,room:p.objCellId});
    }
  }
  function range() {
    if (c.lastPenalty) return;
    if (checkedAt!==c.now) {
      lastRange=challengeRange(m,c.now);
      checkedAt=c.now;
    }
    const planned=fightingStyle();
    if (!planned || planned===lastRange?.mode) return lastRange;
  }
  function noticePortal(pose,row) {
    if (!isEnvCellId(pose.objCellId) && !isEnvCellId(row.objCellId)) openings.push(portalDisk(row));
    if (closestPortal==null || row.distance<closestPortal) closestPortal=row.distance;
    // The client can identify portals before there is time to stop.
    // Capture its reply even if the current task forbids a detour.
    const key=objectKey(row), facts=c.portalBook.read(row,key);
    if (facts && isEnvCellId(row.objCellId) && isEnvCellId(pose.objCellId)) visits.sight(pose,row,key,facts);
    else if (facts) model.rememberOpening(row,key,facts);
  }

  // Respect physics NoDraw / Hidden and the UiHidden / NoDraw
  // properties even when the object still has its old description.
  function markerVisible(guid,flags,requireState=false) {
    const state=h.TryGetObjectState?.(guid);
    return !(flags&(ODF_UI_HIDDEN|0x40)) && (!requireState || Number.isInteger(state)) &&
      !(state&(0x20|0x4000)) && !h.TryGetObjectBoolProperty?.(guid,24) &&
      !h.TryGetObjectBoolProperty?.(guid,71);
  }
  // The outdoor compass can show markers just beyond the ordinary
  // nearby list. Read only live roots inside that display radius. No
  // increase in creature, loot, conversation or identification range.
  let nextCompass=0, compass={checks:0,portals:0,stones:0}, compassPeer, checkPeer=false;
  function readCompass(pose,nearby) {
    compassPeer=undefined;
    // A free scout may refresh a sighting once before the next sweep.
    // Walking and combat never need to poll for a creature marker.
    const early=c.now<nextCompass;
    const returning=c.goal?.stoneBend?.out!=null && distance(pose,c.goal)<=RADAR_RANGE_OUTDOOR;
    if (early && !returning && (!checkPeer || c.goal || combat.locked || combat.underAttack() || m.pending)) return;
    checkPeer=false;
    if (!isOutdoorCell(pose.objCellId) ||
        !(h.nearbyRangeM>=60 && h.nearbyRangeM<RADAR_RANGE_OUTDOOR) ||
        !h.has?.("NearbyEntityGuids") || !h.has("GetObjectState") ||
        !h.has("GetObjectBoolProperty") || typeof h.call!=="function") return;
    nextCompass=c.now+1500;
    const ids=h.call("NearbyEntityGuids",RADAR_RANGE_OUTDOOR);
    if ((!Array.isArray(ids) && !ArrayBuffer.isView(ids)) ||
        !Number.isInteger(ids.length) || ids.length>512) return;
    compass.checks++;
    if (!ids.length) return;
    const checked=new Set(nearby);
    let blips=0, peer;
    for (let i=0;i<ids.length;i++) {
      const guid=ids[i];
      if (!Number.isInteger(guid) || guid<=0 || guid>0xffffffff || checked.has(guid)) continue;
      checked.add(guid);
      const flags=h.TryGetObjectDescFlags(guid);
      const marker=flags&(ODF_PORTAL|ODF_LIFESTONE);
      if (!(marker || flags&ODF_ATTACKABLE) || h.ObjectIsPlayer(guid) ||
          flags&(ODF_PLAYER|ODF_BINDSTONE|ODF_VENDOR|ODF_CORPSE|0x1000) ||
          (flags&ODF_PORTAL && flags&ODF_LIFESTONE) || !markerVisible(guid,flags,true)) continue;
      const p=h.TryGetObjectPosition(guid);
      if (!isOutdoorCell(p?.objCellId)) continue;
      const d=distance(pose,p), wcid=h.TryGetObjectWcid(guid);
      if (!(d>h.nearbyRangeM && d<=RADAR_RANGE_OUTDOOR)) continue;
      const identified=Number.isSafeInteger(wcid) && wcid>0 && wcid<=0xffffffff;
      const type=h.TryGetObjectIntProperty(guid,1);
      if (!marker) {
        const radar=h.TryGetObjectIntProperty(guid,133);
        if (hostile(flags,type) && Number.isInteger(radar) && isShowableOnRadar(radar)) {
          blips++;
          if (blips===1 && identified && Math.abs(p.z-pose.z)<=.15*d &&
              !blocked("risk:"+wcid) && !(m.danger[tile(p)]>c.now) && study.paidPeer(wcid))
            peer={...coord(p),distance:d,at:c.now};
        }
        continue;
      }
      if (!identified) continue;
      const row={...coord(p),type,guid,wcid,flags,distance:d,at:c.now,compass:true};
      if (flags&ODF_PORTAL) {
        if (!markerClass(flags,type,0x10000)) continue;
        // Only an existing client reply can create a lead. Never put
        // the distant portal into the action or fallback request list.
        noticePortal(pose,{...row,kind:"portal"});
        compass.portals++;
      } else if (stone(flags,type)) {
        closestStone=Math.min(closestStone ?? Infinity,d);
        live.push({...row,kind:"attune"});
        compass.stones++;
        nextCompass=c.now; // recheck each tick while approaching
      }
    }
    if (blips) compass.blips=(compass.blips || 0)+blips;
    if (blips===1 && peer && !live.some(p=>p.kind==="creature")) {
      compass.peers=(compass.peers || 0)+1;
      compassPeer=peer;
      checkPeer=!early && !blocked("glance");
    }
  }
  // Compare both sightings with the same feet so our own movement
  // cannot manufacture an approaching actor. Test actual separation
  // independently for any two-second prediction.
  function readClosing(pose,row,prior,gap,continuous,pressed) {
    // A player walking into a group also loses separation. While
    // under pressure, compare the measured range with the start of
    // this uninterrupted sighting. This never identifies an attacker.
    const first=row.nearStart;
    if (pressed && first && prior.pressureAt===prior.at && gap>=200 &&
        row.distance<=30 && c.now-first.at>=1500 && first.metres-1-row.distance>=12 &&
        prior.distance-row.distance>=.5 && prior.distance-row.distance<=.04*gap &&
        distance(prior,row)<=.02*gap && Math.abs(row.z-pose.z)<=1+.5*row.distance)
      row.lostSpace=levelOf(prior);
    const gain=distance(pose,prior)-row.distance;
    if (!(gap>=200 && gain>=.5 && gain<=.02*gap && row.distance-4000*gain/gap<12)) return;
    const level=levelOf(prior);
    if (pressed) {
      if (prior.pressureAt!==prior.at) return;
      if (row.level>0 && prior.level===row.level) row.closingUnderPressure=true;
      if (row.distance>24) return;
    } else {
      row.approaching=true;
      if (prior.pressureAt!=null || prior.uncertainPosition || !(level>trialCeiling(m.level))) return;
    }
    const closer=prior.distance-row.distance;
    if (!(continuous && closer>0 && closer<=.04*gap && distance(prior,row)<=.02*gap &&
        Math.abs(row.z-pose.z)<=1+.5*row.distance)) return;
    if (pressed && prior.distance<=24 && row.distance<=12 && row.distance-2000*gain/gap<=6)
      row.closingLevel=level;
    const projected=row.distance-2000*Math.min(gain,closer)/gap;
    if (!(projected<=12 && level>trialCeiling(m.level))) return;
    if (pressed) row.pursuit={level,direct:!!prior.level,close:projected<=6};
    else {
      // On a free walk the second segment must confirm the first.
      // Recheck the level after all personal estimates are resolved.
      row.closingLevelSeen=level;
      if (projected<=6 && prior.closingLevelSeen===level)
        row.closingGap=Math.max(0,Math.ceil(projected));
    }
  }
  function survey(pose,continuous) {
    if (!continuous && c.goal?.stoneBend) delete c.goal.stoneBend;
    live=[];
    openings=[];
    study.begin();
    social.begin();
    const nearby=h.NearbyGuids();
    const survey={visible:nearby.length,creatures:0,unknown:0,unsafe:0};
    const pressed=combat.underAttack();
    viewPressed=!!pressed;
    const entrance=!pressed && !combat.locked && !escape && visits.searchKey();
    for (const guid of nearby) {
      const flags=h.TryGetObjectDescFlags(guid);
      if (!guid || flags==null || flags&8 || h.ObjectIsPlayer(guid)) continue;
      const type=h.TryGetObjectIntProperty(guid,1);
      if (flags&(0x4000|0x08000000)) {
        if (!stone(flags,type) || !markerVisible(guid,flags)) continue;
      } else social.identify(guid,flags,type);
      const targetHp=hostile(flags,type) ? h.TryGetTargetHealthFraction(guid) : 0;
      const kind=stone(flags,type)?"attune":flags&0x200?"shop":flags&0x1000?"door":flags&0x40000?"portal":
        targetHp!==0?"creature":null;
      if (!kind) continue;
      if (kind==="creature") survey.creatures++;
      const p=h.TryGetObjectPosition(guid);
      if (!p?.objCellId || kind==="shop" && p.cellResolved===false || !Number.isFinite(distance(pose,p))) continue;
      const wcid=h.TryGetObjectWcid(guid);
      const row={...coord(p),kind,type,guid,wcid,flags,distance:distance(pose,p),at:c.now};
      if (kind==="attune" && wcid && !isEnvCellId(p.objCellId) && !isEnvCellId(pose.objCellId))
        closestStone=Math.min(closestStone ?? Infinity,row.distance);
      if (kind==="shop" && wcid && isOutdoorCell(pose.objCellId) && isOutdoorCell(p.objCellId))
        closestShop=Math.min(closestShop ?? Infinity,row.distance);
      if (kind==="shop") merchants.sight(pose,row);
      if (kind==="portal") noticePortal(pose,row);
      if (kind==="creature") {
        if (!continuous || p.cellResolved===false) row.uncertainPosition=true;
        row.targetHp=targetHp;
        const level=h.TryGetCreatureLevel(guid,false);
        if (Number.isInteger(level) && level>0) {
          row.level=level;
          if (wcid) {
            const prev=m.types[wcid];
            if (!prev?.variable && prev?.level!==level) {
              const variable=prev?.level>0;
              m.types[wcid]={level,at:c.now,variable};
              emit("measured-level",{wcid,level,variable});
            } else if (!prev.variable && prev.level===level && c.now-prev.at>=60000) {
              // An unchanged direct reading is still fresh evidence.
              // Never refresh from an estimate or a different species.
              prev.at=c.now;
            }
          }
        }
        if (!row.level) survey.unknown++;
        if (row.level>m.level*1.2) survey.unsafe++;
        row.avoid=!!(blocked("risk:"+wcid) || m.danger[tile(p)]>c.now ||
          (stalledFoe?.guid===guid && stalledFoe.wcid===wcid && stalledFoe.until>c.now) ||
          (streak?.count>=3 && wcid===streak.wcid));
        // Keep the name in the transient kill cache only.
        const prior=seen.get(guid);
        if (continuous && wcid && prior?.wcid===wcid && prior.at===previousSurvey &&
            !prior.uncertainPosition && c.now-previousSurvey>=200 && c.now-previousSurvey<=1500 &&
            isOutdoorCell(p.objCellId) && isOutdoorCell(prior.objCellId) &&
            (passing?.guid===guid || c.goal?.frontier?.entrance)) {
          row.motion=true;
          row.still=distance(row,prior)<.25;
        }
        const askedAt=!row.level && prior && prior.at===previousSurvey && prior.wcid===wcid &&
          c.now>=previousSurvey && c.now-previousSurvey<=8000 ? prior.askedAt : undefined;
        // An attack indicator can clear between blows. Remember which
        // creatures were actually in view, without attributing the hit.
        // Measure their motion against the same point at our feet.
        if (wcid && row.distance<=48 && isOutdoorCell(pose.objCellId) && isOutdoorCell(row.objCellId) &&
            pose.cellResolved!==false && p.cellResolved!==false) {
          const gap=c.now-previousSurvey;
          row.resolvedNear=true;
          if (pressed) row.pressureAt=c.now;
          if (prior?.resolvedNear && prior.at===previousSurvey && prior.wcid===wcid && gap>0 && gap<=1500) {
            if (!pressed && prior.pressureAt!=null && prior.pressureAt<=prior.at && c.now-prior.pressureAt<10000)
              row.pressureAt=prior.pressureAt;
            // One anonymous starting point for the final view. Reuse it
            // only while the same resolved actor stays within 48 metres.
            if (continuous && !prior.uncertainPosition && beyondTrials(prior,trialCeiling(m.level)))
              row.nearStart=prior.nearStart ?? {at:prior.at,metres:Math.ceil(prior.distance)};
            readClosing(pose,row,prior,gap,continuous,pressed);
          }
        }
        const current={...row,askedAt,label:h.TryGetObjectName?.(guid)?.toLowerCase()};
        // Remember separation only during one uninterrupted sighting on
        // the current walk. Keep this out of the persistent type record.
        if (entrance && wcid && !row.uncertainPosition && isOutdoorCell(p.objCellId) && row.distance<=60) {
          const old=prior?.aside;
          if (old?.key===entrance && prior.wcid===wcid && prior.at===previousSurvey &&
              c.now>prior.at && c.now-prior.at<=1500 && distance(row,old)<.5 && distance(row,prior)<.25) {
            // A deviation during the final walk cannot keep moving
            // its own clearance limit towards the creature.
            if (!c.goal?.quietPath) old.nearest=Math.min(old.nearest,row.distance);
            current.aside=old;
          } else current.aside={...coord(row),key:entrance,since:c.now,nearest:row.distance};
        }
        seen.set(guid,current);
        study.see(row,seen.get(guid).label);
      }
      live.push(row);
    }
    previousSurvey=c.now;
    readCompass(pose,nearby);
    live.sort((a,b)=>a.distance-b.distance);
    for (const [guid,check] of distant) {
      const row=seen.get(guid);
      if (c.now>=check.until || row?.wcid!==check.wcid || (check.outer || check.room) && row.at!==c.now ||
          check.room && (row.uncertainPosition || !isEnvCellId(row.objCellId) ||
            check.room>>>16!==row.objCellId>>>16 || pose.cellResolved===false))
        distant.delete(guid);
      else if (row.at===c.now && row.level>0) {
        distant.delete(guid);
        if (check.outer) {outerReadings++; continue;}
        if (check.room) {roomReadings++; continue;}
        answers++;
        if (check.alternative) alternativeAnswers++;
        if (check.revised) revisedAnswers++;
      }
    }
    // An observation that the player left the entrance overrides the
    // short grace period for a delayed touch-triggered arrival.
    const leg=c.goal;
    if (leg?.kind==="portal" && leg.contactAt!=null &&
        !live.some(p=>p.guid===leg.guid && p.distance<=2.3 && objectKey(p)===leg.key))
      delete leg.contactAt;
    // Test the crowd where a walk would take us. A cluster may be
    // visible from a clear starting point and disappear on the next survey.
    groups=[];
    const outdoorFoes=isEnvCellId(pose.objCellId)?[]:
      live.filter(p=>p.kind==="creature" && p.distance<=96 && !isEnvCellId(p.objCellId));
    if (outdoorFoes.length>=3) for (const p of outdoorFoes) {
      let count=0;
      for (const q of outdoorFoes) {
        if (q.distance>p.distance+13) break;
        if (distance(p,q)<13 && ++count>=3) {groups.push(p);break;}
      }
    }
    // Finish reading the whole scene first. Another spawn may have supplied
    // the answer (or contradicted it) on this very tick. Only level is measured.
    const unknown=[];
    for (const row of live) if (row.kind==="creature" && !row.level) {
      const prior=row.wcid && m.types[row.wcid];
      if (prior?.level>0 && !prior.variable) {
        row.estimate=prior.level;
        seen.get(row.guid).estimate=row.estimate;
      }
      else unknown.push(row);
    }
    // The crowd can drop out of view between surveying a field and
    // reaching an unidentified individual. Remember one recent personal
    // observation, without assigning a level to any other creature.
    const ceiling=Math.max(m.level+1,1.2*m.level);
    if (strongSight && (isEnvCellId(pose.objCellId) || c.now<strongSight.at ||
        c.now-strongSight.at>=60000 || !(strongSight.level>ceiling && distance(pose,strongSight)<=96)))
      strongSight=undefined;
    if (m.level>0 && pose.cellResolved!==false) {
      let highest=ceiling;
      for (const p of outdoorFoes) {
        const level=levelOf(p);
        if (Number.isSafeInteger(level) && level>highest) highest=level;
      }
      if (highest>ceiling) strongSight={...coord(pose),at:c.now,level:highest};
    }
    companyRisk=peerGroup(outdoorFoes,m.level);
    observeRestPressure(pose);
    const attacker=unknown.length && combat.underAttack() &&
      unknown.find(p=>combat.recentAttacker(h.TryGetObjectName(p.guid)));
    const focus=attacker || unknown.find(p=>p.guid===combat.locked);
    if (focus) request(focus.guid,idKey(focus),6000);
    // Recovery permits defence only against a measured individual.
    // A level borrowed from an earlier spawn otherwise prevents both
    // the normal unknown-actor request and a response to this pursuer.
    else if (rest && !escape && !m.pending && !combat.locked && combat.underAttack()) {
      const close=live.filter(p=>p.kind==="creature" && p.distance<13);
      const p=close.find(row=>row.estimate && counterRange(row,close.length) &&
        combat.recentAttacker(h.TryGetObjectName(row.guid)) && due(row.guid,idKey(row),6000));
      if (p) request(p.guid,idKey(p),6000);
    }
    // A long exchange is a reason to question a borrowed level. Leave
    // time for the reply before the ordinary timeout. Only the client
    // can supply a measurement for this individual.
    if (fight && !fight.rechecked && combat.locked===fight.guid && !m.pending &&
        c.now-fight.start>=12000 && c.now-fight.start<35000) {
      const p=live.find(p=>p.guid===fight.guid && p.wcid===fight.wcid && p.estimate && !p.level);
      if (p && due(p.guid,idKey(p),30000)) {
        fight.rechecked=true;
        request(p.guid,idKey(p),30000);
      }
    }
    // An old refusal can veto a detour, but only a current refusal can
    // supply an access hint for a nearby conversation.
    for (const p of live) if (p.kind==="portal" && p.distance<45 && needsQuest(m.places[objectKey(p)]?.outcome))
      social.portalHint(p.guid,objectKey(p));
    for (const row of unknown) request(row.guid,idKey(row));
    // A stale reading cannot support a weapon comparison. Recheck
    // a locked opponent early enough to observe subsequent contacts.
    if (combat.locked && !escape && !shop && !m.pending && c.now>=assess &&
        !practice.busy() && h.GetCurrentCombatMode?.()===2) {
      const p=live.find(q=>q.guid===combat.locked && q.estimate);
      if (p && c.now-m.types[p.wcid].at>=86400000 && due(p.guid,idKey(p),60000) &&
          known.get(instrument()?.guid)?.itemType===1) request(p.guid,idKey(p));
    }
    for (const [id,p] of seen) if (c.now-p.at>8000) seen.delete(id);
    for (const [id,at] of requested) if (c.now-at>=60000) requested.delete(id);
    items=h.TryGetPlayerInventory();
    social.scan(items);
    known.clear();
    stock=supplyStock();
    carriedHealth=carriedStamina=false;
    const combining=h.MergeStacks && h.has?.("MergeStacks")!==false &&
      (packRoom()?.freeItemSlots<=12 || c.now<inspectStacksUntil);
    // A long pack can take over a minute to appraise after login. Let
    // the client's healer flag order requests, never certify a charge.
    let candidate, priority=0;
    for (const i of items) {
      if (![1,2,4,8,32,128,0x100,0x800,0x2000,0x8000,0x80000,0x400000].includes(i.itemType) &&
          !(combining && partialStack(i)) && !(h.TryGetObjectDescFlags(i.guid)&supplyFlags) &&
          !m.kitTypes.includes(i.wcid) && !(shop?.delivery && shop.delivery.wcid===i.wcid)) continue;
      const row=inspectCarried(i);
      if (row) {
        known.set(i.guid,row);
        countSupply(stock,row);
        if (row.role==="health") carriedHealth=true;
        if (row.role==="stamina") carriedStamina=true;
        if (row.targetedKit) {
          // Vendor listings can omit the public flags of a carried tool.
          // Remember an appraisal lead only. Never copy a charge or price.
          if (row.wcid && m.kitTypes.length<16 && !m.kitTypes.includes(row.wcid)) m.kitTypes.push(row.wcid);
          if (row.wcid && m.kitTypes.includes(row.wcid)) {
            const roles=m.kitVitals ??= {}, vital=row.role==="kit"?1:3;
            // A conflicting pair cannot guide a search for either vital.
            roles[row.wcid]=roles[row.wcid]==null || roles[row.wcid]===vital ? vital : 0;
          }
        }
      } else if (priority<3 && due(i.guid)) {
        const rank=h.TryGetObjectDescFlags(i.guid)&0x10000 || m.kitTypes.includes(i.wcid) ? 3 : i.equipMask ? 2 : 1;
        if (rank>priority) {candidate=i.guid; priority=rank;}
      }
    }
    if (priority>=2) request(candidate);
    scrolls.review(items,known);
    // Use the current pack, even when the last charge just disappeared.
    // Neither price applies to an active lock or close defence.
    if (outdoorFoes.length && freePull() && !rest) {
      const vulnerable=needsSpace();
      const journey=!vulnerable && m.vitae===0 && !m.pending && visits.searchKey() &&
        (()=>hp()>=.95 && stam()>=.8 && c.pack().kitUses>=6 &&
          visits.inTransit(pose,track,model.eligibleOpening));
      for (const p of outdoorFoes) {
        if (p.avoid || p.guid===c.goal?.guid) continue;
        const mode=training.costly(p) || study.retreatCost(p,vulnerable,REVIEW_MS,
          p.distance>5 && p.distance<=72 && journey);
        if (mode && !social.seeking(p.wcid) && !social.wantsHunt(p.guid)) {
          p.costly=mode;
          seen.get(p.guid).costly=mode;
        }
      }
    }
    hard=live.filter(hazardous);
    // A very close sighting can warrant turning away without any
    // evidence of an attack. Never assign blame or change a fight.
    const limit=trialCeiling(m.level);
    // The attack indicator can outlast an encounter. While it persists,
    // compare only consecutive direct sightings of a closing creature.
    // This can change the heading of a free walk, never select a target.
    closingFoe=m.level>0 && !combat.locked && !escape && hard.find(p=>p.resolvedNear &&
      (pressed ? p.closingUnderPressure && p.level>limit :
        (p.distance<=12 || p.approaching && (p.distance<=24 ||
          p.closingGap!=null && p.closingLevelSeen===levelOf(p) && !m.types[p.wcid]?.variable)) &&
          beyondTrials(p,limit)));
    if (freePull()) interruptedWalks.observe(c.now,pose,live,hard);
    else interruptedWalks.clear();
    book.scan(c.now,items,known);
    // An entrance can leave sight before a long pack inspection ends.
    // Threats, healing kits and worn equipment retain first choice.
    const quiet=!combat.underAttack() && !combat.locked && !escape && !rest && hp()>=.9 && stam()>=.7;
    materials.observe(c.now,items,quiet && !m.pending && !practice.busy());
    if (merchants.searching()) {
      const near=live.filter(p=>p.kind==="creature" && p.distance<48);
      const clearPass=quiet && hp()>=1 && stam()>=.8 && c.lastPenalty===0 && !hard.length &&
        near.length<=1 && near.every(p=>p.distance>=24 && !p.approaching);
      merchants.observe(pose,!quiet || near.length>0,
        !!escape || hp()<.9 || stam()<.7 || m.lossAt!=null || m.recoveringSince!=null ||
          m.vitae!==c.lastPenalty || c.lastPenalty>5 || m.danger[tile(pose)]>c.now,
        quiet && hp()>=.95 && stam()>=.8 && !m.pending && !shop && !busyLoot() &&
          !m.discovery.outing && !returns.length && !blocked("market") && !blocked("marketMaterials"),
        shoppingList,clearPass);
    }
    if (quiet && !m.pending && !practice.busy()) {
      let lowReturns;
      for (const p of live) if (p.kind==="portal") {
        const key=objectKey(p);
        if (isEnvCellId(pose.objCellId) && isEnvCellId(p.objCellId) && p.distance<=60) {
          c.portalBook.read(p,key,request);
        } else if (m.portalDenials?.[key]) {
          if (p.distance<45) c.portalBook.read(p,key,request);
        } else if (m.discovery.smaller || m.discovery.outing?.lowCost || visits.surveyReady() ||
            (!m.portals[key] || m.transfers?.[key]) && isOutdoorCell(p.objCellId) &&
            (visits.surveyAllowance() || visits.inspecting(key)) ||
            visits.profitable(key,p) ||
            p.distance<=48 && !c.lastPenalty && (lowReturns ??= model.weakNeighbourhood()))
          model.opening(p,key,request);
        else if (c.goal?.kind==="portal" && c.goal.guid===p.guid) c.portalBook.read(p,key,request);
      }
    }
    if (priority===1 && !shop) request(candidate);
    // Another spawn's level can justify an appraisal, never a distant
    // charge. Spend spare assessment capacity on one promising candidate.
    if (quiet && !shop) {
      // A previous measurement can justify asking about this individual.
      // No supply detour until the client confirms its level.
      if (c.now>=assess && m.kitTypes.length && !c.goal?.forSupplies && !blocked("sourceTrial")) {
        const p=outdoorFoes.find(p=>p.distance<=24 && p.estimate && due(p.guid,idKey(p),15000) &&
          supplyLead(p,p.estimate));
        if (p) request(p.guid,idKey(p),15000);
      }
      assessDistant(pose);
      recheckField(pose,outdoorFoes);
      lookBeyond(pose,outdoorFoes);
      checkOccupant(pose);
    }
    // A short fight may end before the long-exchange appraisal.
    // Use only an idle request on the already locked individual.
    // An earlier limited reply still needs a continuous sighting
    // and the same adaptive recheck allowance as a passing enquiry.
    if (fight && combat.locked===fight.guid && !fight.rechecked && !fight.probe &&
        c.now>fight.start && c.now-fight.start<12000 && c.now>=assess && !m.pending &&
        !escape && !rest && !shop && !busyLoot() && !practice.busy() && !armor.busy() &&
        m.lossAt==null && m.recoveringSince==null && !m.recentDeaths?.some(t=>c.now-t<120000) &&
        !c.lastPenalty && m.vitae===0 && hp()>=.8 && stam()>=.55) {
      const p=live.find(q=>q.guid===fight.guid && q.wcid===fight.wcid && q.estimate && !q.level);
      if (p && p.distance<=24 && !p.avoid && !company(p) &&
          p.estimate>=.8*m.level && p.estimate<=1.2*m.level &&
          (!combat.underAttack() || combat.recentAttacker(h.TryGetObjectName(p.guid)))) {
        const key=idKey(p), repeat=study.secondLook(p,requested.get(key));
        const delay=repeat?5000:60000;
        if (due(p.guid,key,delay)) {
          fight.rechecked=true;
          if (request(p.guid,key,delay,repeat)) distant.delete(p.guid);
        }
      }
    }
    const here=tile(pose);
    if (!m.visits[here]) m.metrics.discoveries++;
    m.visits[here]=c.now+1;
    if (isEnvCellId(pose.objCellId) || escape || combat.locked || combat.underAttack() ||
        live.some(p=>p.kind==="creature" && p.distance<=60)) quietSince=undefined;
    else quietSince ??= c.now;
    if (!isEnvCellId(pose.objCellId)) {
      occupyLandblock(m,pose,c.now);
      const prev=track.at(-1), point=xy(pose);
      if (!prev || Math.hypot(point[0]-prev.xy[0],point[1]-prev.xy[1])>=8) {
        track.push({xy:point,z:pose.z,at:c.now});
        if (track.length>160) track.shift();
      }
    }
    visits.observe(pose,hp(),stam(),!combat.locked && !combat.underAttack() && !escape &&
      !live.some(p=>p.kind==="creature" && p.distance<24),
      !combat.locked && !shop && !!(escape || !c.goal && (rest || m.pending?.trapped ||
        m.pending?.kind==="heal" || !m.pending && combat.underAttack())),
      !shop && combat.locked && combat.underAttack() ? seen.get(combat.locked) : undefined,live);
    if (provision.seeking()) {
      if (escape || combat.locked || combat.underAttack() || hp()<.9 || c.lastPenalty>=20)
        provision.finish("danger");
      else if (stock.kitUses>=6 || carriedHealth) provision.finish("stock");
      else provision.direction(pose);
    }
    checkExitRoom(pose);
    returns=returnRoutes(pose);
    if (c.now-lastSurvey>30000) {
      const treatments=care.pack(known);
      cap(m.visits,2048); cap(m.types,512); cap(m.vendors,128); c.portalBook.trim(m.portals);
      // Scouting can fill the shared history before a shop quote expires.
      // Reserve the last approach (including a failure) inside the same
      // limit for at most 128 recently observed markets. Never invent one.
      cap(m.places,1024,k=>freshMarket(m.vendors[k],c.now));
      for (const rows of [m.cooldown,m.danger]) for (const key in rows) if (rows[key]<=c.now) delete rows[key];
      const partial=items.filter(partialStack);
      const burden=h.TryGetBurden?.(), goods=earnedItems();
      const coins=balance(h,items,0);
      const sizes=study.sizeReport();
      const arms=weapons.summary(items,known);
      const risk=losses.policy(), reserve=portableReserve(items,known,risk), target=exposure(items,risk);
      const screening=losses.screening();
      const physics=physicsReport(h.s);
      emit("survey",{...survey,appraised:known.size,carried:items.length,
        ...(physics && {physics}),
        ...(arms && {arms}),
        ...(reserve.size && {valuables:reserve.size}),
        ...(screening && {valuableFinds:screening}),
        ...(target && {itemLoss:{observations:risk.samples || 0,comparisons:risk.comparisons || 0,
          reference:target.highest,marginBps:target.margin,target:target.limit,held:reserve.size}}),
        ...(sizes && {sizes}),
        ...(outerChecks && {outerChecks}),
        ...(outerReadings && {outerReadings}),
        ...(roomChecks && {roomChecks}),
        ...(roomReadings && {roomReadings}),
        ...(treatments && {treatments}),
        ...(Number.isSafeInteger(burden) && burden>=0 && {burdenPercent:burden}),
        ...(Number.isSafeInteger(coins) && coins>=0 && {coins}),
        spares:goods.size?spareItems(items,known,goods,risk).length:0,
        ...((checks || answers) && {distant:{checks,answers,alternatives,alternativeAnswers}}),
        ...((compared || revisedAnswers) && {assessmentOrder:{compared,usableFirst,rateFirst,revisedAnswers}}),
        ...(live.some(p=>p.kind==="shop" && p.distance<30) && {shopNearby:true}),
        partialStacks:partial.length,extraStacks:partial.length-new Set(partial.map(i=>i.wcid)).size,
        portals:live.filter(p=>p.kind==="portal").length,
        ...(m.discovery.blocks && {landblocks:m.discovery.blocks.count}),
        ...(closestPortal!=null && {closestPortal:Math.ceil(closestPortal)}),
        ...(closestStone!=null && {closestStone:Math.ceil(closestStone)}),
        ...(closestShop!=null && {closestShop:Math.ceil(closestShop)}),
        ...(compass.checks && {compass}),
        estimated:live.filter(p=>p.estimate).length,
        inBand:live.filter(p=>levelOf(p)>0 && levelOf(p)<=1.2*m.level && !p.avoid).length});
      closestPortal=closestStone=closestShop=undefined;
      compass={checks:0,portals:0,stones:0};
      checks=answers=alternatives=alternativeAnswers=0;
      outerChecks=outerReadings=0;
      roomChecks=roomReadings=0;
      compared=usableFirst=rateFirst=revisedAnswers=0;
      lastSurvey=c.now;
    }
  }
  c.fieldContext=()=>{
    if (isEnvCellId(h.snap.pose?.objCellId)) return;
    const threats=live.filter(p=>p.kind==="creature" && p.distance<=48);
    const unreadableNearDanger=strongSight && threats.filter(uncertain).length;
    // Keep appraisal opportunities separate from observed levels.
    // This is a sample of the current view, never a targeting input.
    let aboveEstimate;
    for (const p of threats) if (!p.level && p.estimate>1.2*m.level &&
        (aboveEstimate==null || p.estimate<aboveEstimate)) aboveEstimate=p.estimate;
    return {creatures:threats.length,peers:threats.filter(p=>p.level>=m.level*.8 && p.level<=m.level*1.2).length,
      ...(aboveEstimate && {aboveEstimate}),
      ...(closingFoe && {clearance:{metres:Math.ceil(closingFoe.distance),
        approaching:!!(closingFoe.approaching || closingFoe.closingUnderPressure),estimated:!closingFoe.level}}),
      ...(unreadableNearDanger && {unreadableNearDanger}),
      ...(m.vitae>0 && {vitae:m.vitae}),
      ...(companyRisk.length && {peerGroup:companyRisk.length}),
      ...(threats.some(p=>p.costly) && {costly:true}),
      above120:threats.filter(p=>p.level>m.level*1.2).length,within12:threats.filter(p=>p.distance<=12).length,
      underAttack:!!combat.underAttack()};
  };
  const hp=()=>fraction(c.stats?.vitals[1]), stam=()=>fraction(c.stats?.vitals[3]);
  const ready=()=>!c.exiting && !c.suspended && !!c.stats && h.IsPlayerReady() && !portalSpaceActive(h) && m.recoveringSince==null;
  // A touch-triggered crossing can happen between two half-second
  // surveys. Check just the current object at the host's tick rate.
  c.observeContact=()=>{
    const g=c.goal;
    if (g?.kind!=="portal" || !g.moving || !g.guid || !g.wcid || m.pending || !ready()) return;
    const leg=router.route?.[router.leg];
    const edge=!(leg?.portal || router.failedLegPortal);
    // A collision can occur before the router retires the waypoint
    // in the last room. Require physical evidence and an immediate
    // arrival. The ordinary use path still waits for the final leg.
    if (edge) {
      if (g.earlyContact) delete g.contactAt;
      if (router.state!=="WALK" || !leg || leg.lb!==g.objCellId || leg.stair || leg.passage ||
          leg.stitch || leg.localStep || g.enter || g.fieldSurvey || g.recheck || g.issued ||
          !isEnvCellId(g.objCellId) || router.leg!==router.route.length-2 ||
          !router.route.at(-1).portal || router.route.at(-1).lb!==g.objCellId) return;
    }
    const p=h.TryGetObjectPosition(g.guid), wcid=h.TryGetObjectWcid(g.guid);
    const pose=h.snap.pose;
    if (!p?.objCellId || !(h.TryGetObjectDescFlags(g.guid)&0x40000) || wcid!==g.wcid ||
        g.paidSight && (!travelReady() || !isOutdoorCell(pose.objCellId) || !isOutdoorCell(p.objCellId) ||
          !(distance(p,g)<1) || readPenalty()!==g.entryPenalty || c.lastPenalty!==g.entryPenalty ||
          !markerVisible(g.guid,h.TryGetObjectDescFlags(g.guid),true) ||
          c.portalBook.read(g,g.key,undefined,true)?.advertised!==g.paidSight ||
          !c.portalBook.allows(g.key) || c.portalBook.contactEvidence(g,g.key,m.portalFacts[g.key])!==true) ||
        g.fieldSurvey && (!travelReady() || !visits.surveyReady(g.key) || !(distance(p,g)<1) ||
          !isOutdoorCell(pose.objCellId) || !isOutdoorCell(p.objCellId) || m.danger[tile(pose)]>c.now ||
          readPenalty()!==g.entryPenalty || c.lastPenalty!==g.entryPenalty ||
          !markerVisible(g.guid,h.TryGetObjectDescFlags(g.guid)) ||
          !c.portalBook.read(g,g.key,undefined,true) || !c.portalBook.allows(g.key) ||
          c.portalBook.contactEvidence(g,g.key,m.portalFacts[g.key])!==true) ||
        g.enter && (pose.objCellId!==g.objCellId || g.streetStep || pose.cellResolved===false ||
          !(distance(p,g)<1) || !c.portalBook.read(g,g.key,undefined,true) ||
          !c.portalBook.allows(g.key) || c.portalBook.contactEvidence(g,g.key,m.portalFacts[g.key])!==true) ||
        !(distance(pose,p)<=2.3) || objectKey({...p,kind:"portal",wcid})!==g.key ||
        g.quietRoomMs && (pose.cellResolved!==true || !(distance(p,g)<1) ||
          !markerVisible(g.guid,h.TryGetObjectDescFlags(g.guid),true) ||
          c.portalBook.read(g,g.key,undefined,true)?.advertised!==g.advertised ||
          !c.portalBook.allows(g.key) || c.portalBook.contactEvidence(g,g.key,m.portalFacts[g.key])!==true)) {
      delete g.contactAt;
      return;
    }
    const usable=h.CanUseObject?.(g.guid), state=h.TryGetObjectState?.(g.guid) ?? 0;
    const passive=usable===false;
    if (edge && (usable!==true || !reportsContact(state) || !(distance(g,p)<.3) ||
        !markerVisible(g.guid,h.TryGetObjectDescFlags(g.guid),true) || !isEnvCellId(pose.objCellId) ||
        pose.objCellId>>>16!==g.objCellId>>>16 || !live.some(q=>q.guid===g.guid && objectKey(q)===g.key) ||
        live.some(q=>q.kind==="portal" && q.guid!==g.guid && distance(q,pose)<=2.5) ||
        !c.portalBook.read(g,g.key,undefined,true) || !c.portalBook.allows(g.key) ||
        !nearTrigger(h.s,pose,p))) return;
    // CanUseObject gates clicks. Only a matching, appraised contact
    // volume may finish an already authorised walk without a click.
    const walk=passive && reportsContact(state) && p.objCellId===pose.objCellId &&
      Math.abs(p.z-pose.z)<.5 && !live.some(q=>q.kind==="portal" && q.guid!==g.guid &&
        distance(q,pose)<=2.5) && c.portalBook.read(g,g.key,undefined,true) && c.portalBook.allows(g.key);
    if (!g.contactReported) {
      g.contactReported=true;
      emit("portal-contact",{wcid,state,usable:usable ?? null,walk:!!walk,distance:distance(pose,p),
        ...(edge && {early:true})});
    }
    if (passive && !walk) {
      delete g.contactAt;
      return false;
    }
    if (g.enter) g.inRoom=true;
    if (edge) g.earlyContact=true;
    else delete g.earlyContact;
    g.contactAt=c.now;
    return passive?"walk":true;
  };
  const travelHealth=.95;
  function travelStop() {
    if (blocked("portal")) return "cooldown";
    if (!(hp()>travelHealth)) return "health";
    if (!(stam()>.8)) return "stamina";
    if (combat.underAttack()) return "combat";
  }
  const travelReady=()=>!travelStop();
  // Static markers can carry Attackable. When the item type hasn't
  // arrived yet, require Stuck as well for that ambiguous combination.
  function markerClass(flags,type,expected) {
    return type ? type===expected : !(flags&ODF_ATTACKABLE) || !!(flags&ODF_STUCK);
  }
  // The public object flag identifies a lifestone. A bind stone is a
  // separate class. Neither a name nor a remembered object ID suffices.
  function stone(flags,type) {
    return !!(flags&ODF_LIFESTONE) &&
      !(flags&(ODF_PLAYER|ODF_VENDOR|0x1000|ODF_CORPSE|ODF_PORTAL|ODF_BINDSTONE)) &&
      markerClass(flags,type,0x10000000);
  }
  function canAttune(p) {
    const pose=h.snap.pose;
    return p?.kind==="attune" && p.guid && p.wcid && p.at===c.now && h.UseObject &&
      ready() && isOutdoorCell(pose.objCellId) && isOutdoorCell(p.objCellId) && pose.cellResolved!==false &&
      p.distance<=(p.compass?RADAR_RANGE_OUTDOOR:60) && !blocked(objectKey(p)) && newHome(m,p) &&
      !live.some(q=>q.kind==="portal" && (q.distance<3 || distance(q,p)<3)) &&
      (!crossesOpening(pose,p,openings) || p.distance>=4 && !!h.s?.getRenderSet);
  }
  const binding=()=>c.goal?.kind==="attune";
  // A glimpse may last less than one scout leg. Use the live survey
  // before the next pull, even during retreat or on a directed walk.
  // An outstanding transaction still owns its receipt.
  function seekStone(pose) {
    if (binding()) return true;
    if (m.pending || loot?.pendingItem || loot?.reservePickup || !live.some(p=>p.kind==="attune")) return false;
    const stones=live.filter(canAttune);
    if (!stones.length) return false;
    const p=stones.reduce((a,b)=>a.distance<=b.distance?a:b);
    if (practice.busy()) { practice.abort("attune"); return false; }
    if (armor.busy()) { armor.interrupt(); return false; }
    const g={...p,key:objectKey(p),...(c.goal && {passing:true,fromGoal:c.goal.kind}),
      ...(m.sanctuary && {fromHome:Math.round(distance(p,m.sanctuary))}),
      underAttack:combat.underAttack(),health:hp(),stamina:stam(),
      nearby:live.filter(q=>q.kind==="creature" && (q.distance<32 || distance(q,p)<32)).length};
    stop();
    closeShop("attune");
    loot?.yieldForRetreat?.(kernel.action==="Loot");
    if (combat.locked && !combat.yieldForRetreat?.(combat.locked)) combat.disengage();
    fight=lastLock=undefined;
    c.goal={...g,start:c.now,xp:m.lastXp};
    model.selected(c.goal);
    emit("decision",{...g,source:origin(g),retreat:!!escape});
    return true;
  }
  function attuned(p) {
    if (!p.attuned || p.refused || p.interrupted || !(p.sent<=c.now && c.now-p.sent<=9000) ||
        c.goal?.kind!=="attune" || c.goal.key!==p.key || c.goal.guid!==p.guid || !p.stone) return false;
    return live.some(q=>q.kind==="attune" && q.guid===p.guid && q.wcid===p.wcid &&
      objectKey(q)===p.key && distance(q,p.stone)<1 && q.distance<=6);
  }
  const visiblePortal=key=>live.some(p=>p.kind==="portal" && objectKey(p)===key);
  function outdoorExit(p,key) {
    const record=m.portals[key];
    return !!(p?.kind==="portal" && p.guid && p.wcid && isEnvCellId(p.objCellId) &&
      record?.wcid===p.wcid && outdoorLanding(record.cell) && record.from?.objCellId===p.objCellId &&
      distance(p,record.from)<3);
  }
  const leavingPortal=g=>g?.kind==="portal" && g.guid && !g.issued && !g.contactReported &&
    isEnvCellId(g.objCellId) && (g.departure || g.returnPortal===g.key && outdoorExit(g,g.key) && visits.leave());
  const supplyChest=(g,finished=false)=>g?.kind==="open" && g.action==="open" && g.reason==="supplies" &&
    g.interaction && (finished || !g.issued) && g.guid && !g.objective && !g.plan && isEnvCellId(g.objCellId);
  function checkExitRoom(pose) {
    const miss=missedExit;
    if (!miss) return;
    if (c.now<miss.at || c.now>=miss.until || m.cooldown[miss.key]!==miss.until ||
        !visits.leave() || !c.portalBook.allows(miss.key) || m.danger[miss.cell]>c.now) {
      missedExit=undefined;
      return;
    }
    if (pose.objCellId!==miss.cell || pose.cellResolved===false || !travelReady() || m.pending ||
        escape || rest || combat.locked ||
        live.some(t=>t.kind==="portal" && t.guid!==miss.guid && t.distance<3)) return;
    const p=live.find(t=>t.guid===miss.guid && t.wcid===miss.wcid && t.objCellId===miss.cell);
    if (!outdoorExit(p,miss.key) || p.distance>12 || !clearDeparture(p)) return;
    // Restore eligibility only. Normal selection and every travel,
    // identity and contact check still apply before a use or credit.
    delete m.cooldown[miss.key];
    m.cooldown.exitRoom=c.now+120000;
    missedExit=undefined;
    emit("exit-room",{delay:c.now-miss.at});
  }
  const clearDeparture=p=>!live.some(t=>t.kind==="creature" && (t.distance<12 || distance(t,p)<12));
  const safeViewLeg=(pose,leg)=>leg?.lb && !(leg.lb!==pose.objCellId && m.danger[leg.lb]>c.now) &&
    !live.some(p=>p.objCellId===leg.lb && (p.kind==="creature" || p.kind==="portal") &&
      distance({...leg,objCellId:leg.lb},p)<(p.kind==="creature"?12:3));
  // Price the whole segment. A single stationary bystander off the
  // path can be farther from every step than the normal crossing veto.
  // Tighter passes still need a witnessed separation and cheap wins.
  function besideEntrance(p,key,g) {
    const pose=h.snap.pose;
    if (!(visits.searchKey()===key && !m.portals[key] && !m.discovery.outing && !m.portalDenials?.[key] &&
        !m.places[key]?.failures && !m.places[key]?.deaths && !visits.fieldTrial(key) &&
        p.at===c.now && p.distance<=48 && isOutdoorCell(p.objCellId) &&
        pose.cellResolved===true && isOutdoorCell(pose.objCellId) && !(m.danger[tile(pose)]>c.now) &&
        (!g || g.quietPath && g.guid===p.guid && g.wcid===p.wcid && distance(g,p)<1 &&
          !g.detours && c.now>=g.start && c.now-g.start<10000) &&
        !strongSight && !m.vitae && c.lastPenalty===0 && hp()>=.98 && stam()>=.85 && c.pack().kitUses>=12 &&
        c.now-stableSince>=6000 && !study.hitAfter(c.now-10000,10000) && readPenalty()===0 &&
        markerVisible(p.guid,p.flags,true) && c.portalBook.contactEvidence(p,key,m.portalFacts?.[key])===true))
      return false;
    const [x,y]=xy(pose), [u,v]=xy(p);
    let count=0,wide=false;
    for (const q of live) {
      if (q.kind==="portal" && q.guid!==p.guid && isOutdoorCell(q.objCellId) &&
          crossesOpening(pose,p,[portalDisk(q)])) return false;
      if (q.kind!=="creature" || q.distance>=30 && distance(q,p)>=24) continue;
      const s=seen.get(q.guid)?.aside, level=levelOf(q), known=m.types[q.wcid];
      if (++count>3 || !s || s.key!==key || s.since>(g?g.start:c.now)-1500 || q.at!==c.now ||
          q.uncertainPosition || q.approaching || q.avoid || q.costly || q.pressureAt!=null ||
          !(level>0 && known?.level===level && !known.variable &&
            known.at<=c.now && c.now-known.at<3600000)) return false;
      const [a,b]=xy(q);
      const gap=Math.min(Math.hypot(a-x,b-y),projectedGap(u-x,v-y,a-x,b-y));
      if (p.distance<=24 && gap>=12 && gap>=s.nearest-.5 && level<.7*m.level &&
          study.passingMargin(q) && (q.level || study.cheapWins(q.wcid,level,c.now-3600000))) continue;
      if (!(gap>=20 && level<=trialCeiling(m.level)) || study.retreatCost(q,false,REVIEW_MS)) return false;
      wide=true;
    }
    return wide ? count===1 : count>0;
  }
  function entranceDelay(p,key,continuing=false,offer) {
    if (p?.kind!=="portal" || objectKey(p)!==key) return "identity";
    if (!ready() || !travelReady() || escape || rest || combat.locked) return "readiness";
    if (returns.length || social.lootTask() || interested() || practice.busy() || m.pending) return "busy";
    if (!(c.pack().kitUses>=6)) return "supplies";
    const g=continuing && c.goal;
    const revisit=g?.paidSight || offer?.paidSight;
    if (revisit && (!(c.now-quietSince>=5000 && c.now-stableSince>=30000) ||
        readPenalty()!==c.lastPenalty || g && (g.entryPenalty!==c.lastPenalty || !(distance(g,p)<1)) ||
        !markerVisible(p.guid,p.flags,true) || c.portalBook.read(p,key,undefined,true)?.advertised!==revisit ||
        visits.paidSight(key,p)!==revisit)) return "sighting";
    if (g?.fieldSurvey || visits.fieldTrial(key) && (!m.portals[key] || m.transfers?.[key] && !m.portals[key].visit?.paid)) {
      const pose=h.snap.pose;
      if (!visits.surveyReady(key) || readPenalty()!==c.lastPenalty || !isOutdoorCell(pose.objCellId) ||
          !isOutdoorCell(p.objCellId) || pose.cellResolved===false || m.danger[tile(pose)]>c.now ||
          g && (g.entryPenalty!==c.lastPenalty || !(distance(g,p)<1)) ||
          !(c.now-quietSince>=5000 && c.now-stableSince>=30000) ||
          live.some(t=>t.kind==="creature" && distance(t,p)<48)) return "eligibility";
      if (!markerVisible(p.guid,p.flags) || !c.portalBook.read(p,key,undefined,true) ||
          c.portalBook.contactEvidence(p,key,m.portalFacts[key])!==true) return "evidence";
    }
    if (g?.enter && isEnvCellId(h.snap.pose.objCellId)) {
      // The exterior survey authorised this one approach. The episode
      // ends on leaving its building, losing sight or changing access.
      const a=c.portalBook.read(p,key,undefined,true);
      if (!a || !portalView(g) || !g.moving || g.streetStep ||
          !c.portalBook.allows(key) || c.portalBook.contactEvidence(p,key,a)!==true ||
          h.snap.pose.cellResolved===false || h.snap.pose.objCellId>>>16!==g.objCellId>>>16 ||
          m.danger[tile(p)]>c.now || m.danger[tile(h.snap.pose)]>c.now ||
          m.lossAt!=null || blocked(key) || c.lastPenalty!==g.entryPenalty ||
          m.recentDeaths?.some(at=>c.now-at<600000)) return "eligibility";
    } else if (!model.canTryPortal(p,key,continuing)) return "eligibility";
    if (isOutdoorCell(p.objCellId) && m.portals[key] &&
        (!markerVisible(p.guid,p.flags,true) ||
          c.portalBook.contactEvidence(p,key,m.portalFacts[key])!==true)) return "evidence";
    if (live.some(t=>t.kind==="creature" && (t.distance<30 || distance(t,p)<24))) {
      if (!(offer || g?.quietPath) || !besideEntrance(p,key,g)) return "company";
      if (offer) offer.quietPath=true;
    }
    if (exposed(h.snap.pose,p,live)) return "crossing";
  }
  // Report which end of this walk is occupied. No identity or
  // attacker is inferred from proximity to an entrance.
  function entranceTraffic(p) {
    let here=0,there=0,high=0,nearest=Infinity;
    for (const t of live) if (t.kind==="creature") {
      const range=distance(t,p);
      if (t.distance<30) here++;
      if (range<24) {
        there++;
        nearest=Math.min(nearest,range);
        if (levelOf(t)>1.2*m.level) high++;
      }
    }
    return {here,there,high,...(there && {metres:Math.ceil(nearest)})};
  }
  function openForTrial(p,key,offer) {
    const reason=entranceDelay(p,key,false,offer);
    const traffic=reason==="company" && visits.searchKey()===key ? entranceTraffic(p) : undefined;
    visits.checkOpening(p,key,reason,traffic);
    return !reason;
  }
  // The spot can still be occupied while the old exit is absent.
  // A fresh conflicting inspection takes away the historical bearing.
  // Neither type can inherit the other's landing or access.
  function differentExit(from,key) {
    if (!isEnvCellId(from.objCellId)) return false;
    for (const p of live) {
      if (p.kind!=="portal" || !p.guid || !p.wcid || p.at!==c.now ||
          p.objCellId!==from.objCellId || !(distance(p,from)<1) || objectKey(p)===key) continue;
      const here=h.TryGetObjectPosition(p.guid);
      if (here?.objCellId===from.objCellId && here.cellResolved!==false && distance(here,from)<1 &&
          c.portalBook.read(p,objectKey(p))?.wcid===p.wcid) return true;
    }
    return false;
  }
  function returnRoutes(pose) {
    const died=m.recentDeaths?.at(-1);
    if (died==null || !travelReady() || c.lastPenalty && !isEnvCellId(pose.objCellId)) return [];
    const options=[];
    for (const [key,trip] of Object.entries(m.portals)) {
      if (trip.visit?.risk || !c.portalBook.allows(key)) continue;
      // A completed round trip is no longer a broken route after a
      // death. Reconsider this entrance on current returns and access.
      if (trip.visit?.reason==="returned" && portalView(trip.from) &&
          isEnvCellId(trip.cell) && visits.surveyReady()) continue;
      // A saved interior coordinate cannot guide an outdoor recovery
      // walk. Only a fresh survey may authorize the doorway approach.
      if (isOutdoorCell(pose.objCellId) && isEnvCellId(trip.from?.objCellId)) continue;
      // Older journals have a played timestamp but no life number. XP
      // can clear lossAt long before the entrance comes back into sight.
      if (trip.life==null ? !(trip.at<died) : trip.life>=m.metrics.deaths) continue;
      if (!trip.cell || !trip.from?.objCellId || blocked(key) || m.danger[tile(trip.from)]>c.now ||
          m.danger[trip.cell]>c.now || m.visits[trip.cell]>died || pose.objCellId===trip.cell) continue;
      const landing=outdoorLanding(trip.cell);
      if (c.lastPenalty && !landing) continue;
      if (landing && (m.danger[tile(landing)]>c.now || m.visits[tile(landing)]>died && !visits.leave())) continue;
      const portal=live.find(p=>p.kind==="portal" && p.wcid && objectKey(p)===key && distance(p,trip.from)<3);
      if (landing && isOutdoorCell(pose.objCellId) && !c.goal?.returnPortal &&
          (portal || distance(pose,trip.from)<100) && !combat.locked && !escape && !rest &&
          !(m.danger[tile(pose)]>c.now) && c.pack().kitUses>=6 &&
          visits.deferTransfer(key,pose,track,model.eligibleOpening)) continue;
      if (landing && isEnvCellId(pose.objCellId) && (portal || distance(pose,trip.from)<100) &&
          !combat.locked && !escape && !rest && !live.some(p=>hazardous(p) && p.distance<36) &&
          visits.backtrack(pose,landing)) continue;
      if (portal) {
        options.push({...portal,key,returnPortal:key});
        continue;
      }
      // An old location is only a scouting target. Stop short of it and
      // reacquire the actual object before starting a portal leg.
      const from=trip.from, d=distance(pose,from), hint="revisit:"+key;
      if (d>6 && d<100 && !blocked(hint) && isEnvCellId(pose.objCellId)===isEnvCellId(from.objCellId) &&
          (!isEnvCellId(from.objCellId) || pose.objCellId>>>16===from.objCellId>>>16) &&
          !differentExit(from,key))
        options.push({...coord(from),kind:"revisit",key:hint,returnPortal:key,at:trip.at});
    }
    return options;
  }
  // A confirmed request, collection or a specific safe lead still gets
  // service while ordinary enquiries give way to looking for productive ground.
  const safeEnquiry=g=>!escape && !rest && !combat.locked && !combat.underAttack() &&
    hp()>=.9 && stam()>=.7 && !live.some(p=>p.kind==="creature" && (p.distance<24 || distance(p,g)<18));
  // Curiosity can outscore every other option after a long dry walk.
  // Screen an optional outdoor approach both when choosing it and when
  // new actors appear. Preserve conversations already in reach and work
  // owed to a contact. An interrupted walk tells us nothing about an NPC.
  function riskyIntroduction(pose,g) {
    if (g.kind!=="talk" || !g.interaction || g.issued || g.retained || g.accessLead ||
        (g.reason!=="unfamiliar" && g.reason!=="recheck") ||
        !isOutdoorCell(pose.objCellId) || !isOutdoorCell(g.objCellId) ||
        !(hard.length || groups.length || companyRisk.length)) return false;
    const target=g.moving ? h.TryGetObjectPosition(g.guid) : g;
    if (!target?.objCellId || !isOutdoorCell(target.objCellId) || distance(pose,target)<=2.6) return false;
    const unsafe=p=>crossings(pose,p,hard,needsSpace()?48:14) ||
      cutsGroup(pose,p) || crossings(pose,p,companyRisk,24);
    const leg=g.moving && router.state==="WALK" && router.route?.[router.leg];
    return !!(unsafe(target) || leg?.lb && unsafe({...leg,objCellId:leg.lb}));
  }
  const committed=g=>g.kind==="talk" ? g.reason==="report" || g.retained || g.accessLead && safeEnquiry(g) :
    !["read","open"].includes(g.kind);
  const pursuing=()=>visits.returning(h.snap.pose,track) && !escape && !rest && !shop &&
    !combat.locked && !combat.underAttack() && !returns.length && !m.pending && !social.lootTask() &&
    hp()>=.95 && stam()>=.8 && c.pack().kitUses>=6 && !(m.danger[tile(h.snap.pose)]>c.now);
  // Most scans have no nearby enquiry at all. Avoid evaluating field
  // history and walking cost until there is something to interrupt for.
  const interested=()=>social.interested() &&
    (!(model.exploreField() || pursuing()) || social.interested(committed));
  const busyLoot=()=>loot?.enabled && !combat.underAttack() && (c.now<checkLootUntil ||
    loot.state!=="SCAN" || c.now<settleLootUntil && loot.corpseWorkPending?.());
  const passBy=p=>!combat.locked && !combat.underAttack() && !escape && hp()>=.85 && stam()>=.55 &&
    c.goal?.guid!==p.guid && (model.offCourse(p,levelOf(p)) || p.distance>5 && study.silentAttempts(p)) &&
    !social.seeking(p.wcid) && !social.wantsHunt(p.guid);
  // A small share of a level can still be worth the time to earn it.
  // This comparison affects only optional fights currently in view.
  function lowReturn(p,level,detour=false) {
    const reason=model.routineChase(p,level) ? "routine" :
      detour && model.lowDetour(p) ? "detour" : undefined;
    if (!reason || !freePull() || rest || shop || m.pending || returns.length || interested() ||
        social.seeking() || social.lootTask() || provision.seeking() || m.discovery.outing ||
        practice.busy() || armor.busy() || busyLoot()) return reason;
    if (!competitiveFight(m,p,{now:c.now,mode:fightingStyle(),health:hp(),stamina:stam(),
        group:groupAt(p),stock:c.pack().kitUses,vitae:c.lastPenalty,
        walk:p.distance>engagementRange ? walkingCost(track,c.now) : 0}))
      return reason;
  }
  // Do not drop a lock. A nearby attacker or a fresh damaging attack
  // can still require defence, even from a familiar low-return type.
  function skipReason(p,defended) {
    if (combat.locked===p.guid || defended && (p.distance<5 || p.distance<=24 && study.hitAfter(c.now-3000)))
      return;
    if (p.costly && freePull() && c.goal?.guid!==p.guid) return "damage";
    if (freePull() && !defended && c.goal?.guid!==p.guid && !rates.safe(p,{
        health:hp(),stock:stock.kitUses+(carriedHealth?1:0),vitae:c.lastPenalty,
        group:groupAt(p)})) return "damage";
    const level=levelOf(p);
    if (model.beyondRecovery(level) && !retesting(p) || !level && !isEnvCellId(h.snap.pose.objCellId) &&
        !isEnvCellId(p.objCellId) && depleted()) return "recovery";
    const g=c.goal;
    if (g?.forSupplies && g.guid===p.guid) {
      if (g.wcid!==p.wcid || p.level!==g.level || m.types[p.wcid]?.variable ||
          c.now-g.start>=12000 || !supplySafe(p)) return "supplies";
      return;
    }
    const reason=lowReturn(p,level,freePull() && c.goal?.guid!==p.guid);
    // Before the general recovery threshold, consider only a nearby
    // opponent with repeated clean payments in the current style.
    if (reason==="routine" && needsRelief() && p.distance<=24 && freePull() &&
        hp()>=.9 && stam()>=.75 && !rest && !m.pending && !shop && !p.avoid && !p.costly &&
        !isEnvCellId(h.snap.pose.objCellId) && !isEnvCellId(p.objCellId) &&
        !(m.danger[tile(h.snap.pose)]>c.now) && !company(p) && !returns.length &&
        !interested() && !social.seeking() && !social.lootTask() &&
        !m.discovery.outing && study.cheapWins(p.wcid,level,c.now-6*3600000)) return;
    if (reason && !social.seeking(p.wcid) && !social.wantsHunt(p.guid)) return reason;
  }
  // A resident creature can be visible through a wall. Only an actual
  // assessment can motivate looking for a way in. The first leg stops
  // outside, even when the client already has a complete indoor graph.
  function inspectEntrance(p,approaching=false) {
    if (p.kind!=="creature" || !p.wcid || !isEnvCellId(p.objCellId) || !(p.level>0) || p.level>1.2*m.level ||
        p.level<.8*m.level && !social.wantsHunt(p.guid) || p.avoid || p.distance>96 ||
        escape || rest || combat.locked || m.pending || hp()<.92 || stam()<.75 ||
        !(c.pack().kitUses>=6) || m.lossAt!=null || m.recentDeaths?.some(at=>c.now-at<600000) ||
        m.discovery.outing?.back || m.discovery.outing?.toward) return false;
    let companions=0;
    for (const other of live) if (other.kind==="creature" && other.guid!==p.guid) {
      if (!isEnvCellId(other.objCellId) && other.distance<18) return false;
      if (distance(other,p)<18 &&
          (++companions>1 || other.avoid || !levelOf(other) || levelOf(other)>1.2*m.level)) return false;
    }
    if (!combat.underAttack()) return true;
    // A recent kill may leave a short attacker warning. Permit only a
    // street approach while clear. Never cross with that warning active.
    const age=c.now-m.metrics.lastXpMs;
    return age>=0 && age<10000 && (approaching || p.distance>30) &&
      !live.some(t=>t.kind==="creature" && (!isEnvCellId(t.objCellId) && t.distance<48 ||
        combat.recentAttacker(h.TryGetObjectName(t.guid))));
  }
  // Only a selected, freshly measured individual can use the higher
  // limit. All other creatures still count as obstacles on this walk.
  const company=p=>live.some(q=>q.kind==="creature" && q.guid!==p.guid &&
    (q.distance<18 || distance(q,p)<20));
  function groupAt(p) {
    let count=1;
    for (const q of live) if (q.kind==="creature" && q.guid!==p.guid &&
        (q.distance<=12 || distance(q,p)<=12) && ++count>=16) break;
    return count;
  }
  function clearTrial(p) {
    const pose=h.snap.pose;
    if (isEnvCellId(pose.objCellId)) {
      // Keep the measured trial ceiling. An interior needs a short,
      // unobstructed engagement in this room and a recent clear retreat.
      if (!(visits.sampling(pose) && p.kind==="creature" && p.level>0 && !p.avoid && !p.costly &&
          !p.uncertainPosition && p.at===c.now && p.objCellId===pose.objCellId && p.distance<=12 &&
          Math.abs(p.z-pose.z)<=2 && !company(p) && !c.lastPenalty && m.vitae===0 &&
          c.pack().kitUses>=6 && !study.hitAfter(c.now-6000,6000))) return false;
      const disks=roomHazards(pose,true);
      if (firstBlockingDisk(portalDisk(pose),portalDisk(p),disks)) return false;
      const rooms=graph?.has(pose.objCellId) && passage.view(graph,passage.observe(live));
      if (!rooms) return false;
      const exclude=crossingsSeen.excluded();
      for (const r of refuges.values()) {
        if (c.now-r.at>60000 || distance(pose,r)>30 || distance(r,p)<15 || !clearSpot(r) ||
            r.objCellId!==pose.objCellId && !nextRoomOpen(rooms,exclude,pose.objCellId,r.objCellId)) continue;
        const legs=route(rooms,pose,point(r,"revisit"),exclude,terrain);
        if (legs?.length && !crossesRoomHazard(pose,legs,disks)) return true;
      }
      return false;
    }
    return p?.kind==="creature" && p.distance<=60 && !p.avoid && !throughGroup(p) &&
      !isEnvCellId(pose.objCellId) && !isEnvCellId(p.objCellId) &&
      safe && !isEnvCellId(safe.objCellId) && c.now-safe.at<90000 &&
      distance(pose,safe)<65 && distance(safe,p)>18 && tile(safe)!==tile(p) && clearSpot(safe) &&
      !exposed(pose,safe,live) && !company(p) && !crossings(pose,p,live,14,p.guid);
  }
  function fightingStyle() {
    const mode=h.GetCurrentCombatMode?.();
    return mode>1 ? mode : combat.mode;
  }
  function recoveryState() {
    return {now:c.now,mode:fightingStyle(),vitae:c.lastPenalty,health:hp(),stamina:stam(),
      stock:c.pack().kitUses,walk:walkingCost(track,c.now)};
  }
  function peerReady(trial,p) {
    if (trial.observedStep && !(hp()>=.98 && stam()>=.9 && c.pack().kitUses>=12 &&
        !visits.searchKey() && p.at===c.now && !p.uncertainPosition && p.distance<=48 &&
        m.types?.[p.wcid]?.level===p.level && !study.hitAfter(c.now-15000,15000) &&
        !live.some(q=>q.kind==="creature" && q.guid!==p.guid && q.distance<=48))) return false;
    return !trial.peerTrial || trial.mode===fightingStyle() && c.lastPenalty===0 && m.vitae===0 &&
      !p.costly && !m.types?.[p.wcid]?.variable && c.pack().kitUses>=6 && !combat.underAttack() &&
      !m.pending && !returns.length && m.lossAt==null && readPenalty()===0;
  }
  // Recheck the exact individual on every approach and before any
  // voluntary lock. An estimate may never stand in for this reading.
  function retesting(p) {
    const g=c.goal, trial=g?.challenge;
    return !!trial?.recovery && sameChallenge(g,p) && trial.mode===fightingStyle() &&
      trial.recovery===c.lastPenalty && trial.recovery===m.vitae && !p.costly &&
      !m.types?.[p.wcid]?.variable && c.now>=g.start && c.now-g.start<12000 &&
      hp()>=.98 && stam()>=.9 && c.pack().kitUses>=(trial.paid?12:6) && !combat.underAttack() &&
      !m.pending && !m.discovery.outing && !returns.length && m.lossAt==null && clearTrial(p) &&
      trial.recovery===readPenalty();
  }
  // A group can catch up after a successful retreat. Count continuous
  // pressure only while stationary, with steady health and no competing
  // work. The observed group permits an appraisal, never a blind attack.
  function observeRestPressure(pose) {
    const old=restPressure;
    restPressure=undefined;
    if (!rest || escape || pinned || m.pending || combat.locked || !combat.underAttack() ||
        isEnvCellId(pose.objCellId) || hp()<.8 || stam()<.65 || router.state==="WALK") return;
    const close=live.filter(p=>p.kind==="creature" && p.distance<13);
    if (close.length<2 || close.length>4 || close.some(p=>!p.wcid || isEnvCellId(p.objCellId) || p.avoid ||
        !(levelOf(p)>0 && levelOf(p)<.8*m.level)) ||
        !close.some(p=>p.distance<3 && combat.recentAttacker(h.TryGetObjectName(p.guid)))) return;
    const same=old && c.now>=old.last && c.now-old.last<=1500 && distance(old,pose)<=1.5 && hp()>=old.hp &&
      old.members.size===close.length && close.every(p=>old.members.get(p.guid)===p.wcid);
    const run=restPressure=same ? old :
      {...coord(pose),at:c.now,members:new Map(close.map(p=>[p.guid,p.wcid]))};
    run.last=c.now;
    run.hp=hp();
    if (!run.ready && c.now-run.at>=8000) {
      run.ready=true;
      emit("rest-pressure",{ms:c.now-run.at,nearby:close.length});
    }
  }
  // A persistent attacker already in reach may be the obstacle. Compare
  // consecutive failed escapes from the very same spot. This only opens
  // a brief defence against the one live attacker, never a new pursuit.
  function closeBlocker(p) {
    if (!p?.wcid || !trap || trap.last!==c.now || p.guid!==trap.foe || p.wcid!==trap.type ||
        !(trap.stops>=2) || p.at!==c.now || !isOutdoorCell(p.objCellId) || !(p.distance<3) ||
        !combat.underAttack() || !hostile(p.flags,p.type) || portalInLine(p) ||
        escape || m.pending || shop || binding() || practice.busy() || armor.busy() || !ready()) return false;
    const name=h.TryGetObjectName(p.guid);
    return !!name && combat.recentAttacker(name) && !live.some(q=>q.kind==="creature" &&
      q.guid!==p.guid && (q.distance<=12 || h.TryGetObjectName(q.guid)===name));
  }
  function canRepel(p) {
    return trap?.stops>=2 && !trap.countered && c.now>=trap.tried && c.now-trap.tried<=2500 &&
      (trap.heals>=1 || trap.stops>=4) && !(c.goal || blocked("repel") || busyLoot()) &&
      hp()>=.9 && stam()>=.5 && m.level>0 && levelOf(p)>Math.max(m.level+1,1.2*m.level) &&
      !h.GetBusyState() && !h.snap.castBusy && closeBlocker(p) && !trapped(h.snap.pose);
  }
  function holdingBlocker(p) {
    if (!fight?.repel || fight.guid!==p?.guid || !closeBlocker(p) || hp()<.8 || stam()<.4 ||
        fight.startHp-hp()>.12 || fight.level!==p.level) return false;
    const age=c.now-fight.start;
    if (age<0 || age>=20000) return false;
    const loss=study.lockCost(p,fight.start);
    if (loss>.12) return false;
    if (age<6000) return true;
    const v=study.exchange(p);
    return v?.landed>=2 && v.damage>0 && v.failed<=v.landed && !v.terrain && !v.fizzles &&
      p.targetHp>=0 && fight.targetHp<=1 && fight.targetHp-p.targetHp>Math.max(.05,loss) &&
      study.trialCost(p,fight.start)<=.12;
  }
  function counterRange(row,crowd) {
    if (row.distance<5 && crowd===1 && hp()>=.8 && stam()>=.55) return true;
    if (restPressure?.ready && row.at===restPressure.last && c.now-restPressure.last<=600 &&
        restPressure.members.get(row.guid)===row.wcid &&
        distance(h.snap.pose,restPressure)<=1.5 && !isEnvCellId(row.objCellId) &&
        row.distance<3 && levelOf(row)>0 && levelOf(row)<.8*m.level && hp()>=.8 && stam()>=.65)
      return true;
    // A blocked escape can leave several attackers on top of us. Don't
    // require natural recovery to outpace them before defending in place.
    return !!pinned && c.now<pinned.until && distance(h.snap.pose,pinned)<=1.5 &&
      !isEnvCellId(row.objCellId) && row.distance<3 &&
      (pinned.followed ? c.now>=pinned.at+2000 && hp()>=.8 && stam()>=.45 : hp()>=.7 && stam()>=.3);
  }
  // Two short free walks interrupted by the same close group are
  // evidence that dropping the lock is not getting us clear. Keep
  // only transient identities and never use this to select a target.
  let closeGroup;
  function interruptedScouts(locked) {
    const now=c.now, g=c.goal, pose=h.snap.pose;
    const contact=locked && locked.guid!==lastLock && locked.distance<5 &&
      g?.kind==="scout" && plainWalk(g) && !g.retreat && !g.paidRoom && !g.guid &&
      now>=g.start && now-g.start<=3000;
    if (!closeGroup && !contact) return;
    if (!combat.underAttack() || m.pending || escape || rest || shop || m.lossAt!=null ||
        m.recoveringSince!=null || m.vitae!==0 || c.lastPenalty!==0 || hp()!==1 || stam()<.75 ||
        !pose?.objCellId || pose.cellResolved===false || m.recentDeaths?.some(t=>now-t<600000))
      return closeGroup=undefined;
    const near=[];
    for (const p of live) if (p.kind==="creature" && p.distance<18) {
      if (near.length===5 || !p.guid || !p.wcid || p.at!==now || p.avoid || m.types[p.wcid]?.variable ||
          !(p.distance<12 && levelOf(p)>0 && levelOf(p)<=m.level && Math.abs(p.z-pose.z)<3) ||
          (isEnvCellId(pose.objCellId) || isEnvCellId(p.objCellId)) && p.objCellId!==pose.objCellId)
        return closeGroup=undefined;
      near.push(p);
    }
    if (near.length<3) return closeGroup=undefined;
    const a=closeGroup;
    if (a && (now<a.last || now-a.last>1500 || now-a.start>=12000 ||
        near.length!==a.ids.size || near.some(p=>a.ids.get(p.guid)!==p.wcid))) closeGroup=undefined;
    if (!closeGroup && contact)
      closeGroup={start:now,n:0,ids:new Map(near.map(p=>[p.guid,p.wcid]))};
    if (closeGroup) {
      closeGroup.last=now;
      if (contact) closeGroup.n++;
    }
  }
  function continueDefence(row,crowd) {
    if (crowd<=2 || crowd>5 || row.distance>=5 || !combat.underAttack() || escape || rest || m.pending ||
        hp()<.9 || stam()<.6 || m.lossAt!=null || combat.locked!==row.guid ||
        fight?.guid!==row.guid || fight.wcid!==row.wcid || fight.probe || fight.challenge) return false;
    const neighbours=[];
    for (const p of live) {
      if (p.kind!=="creature" || p.distance>=18 && distance(p,row)>=20) continue;
      const level=levelOf(p);
      if (!p.wcid || p.avoid || m.types[p.wcid]?.variable ||
          !(level>0 && level<=m.level) || model.beyondRecovery(level)) return false;
      if (p.guid!==row.guid) neighbours.push(p);
      if (neighbours.length>4) return false;
    }
    if (neighbours.length<2) return false;
    if (study.steadyDefence(row,fight.start,neighbours)) return true;
    const a=closeGroup;
    if (!a || a.last!==c.now || a.n<2 || a.ids.size!==neighbours.length+1 ||
        a.ids.get(row.guid)!==row.wcid || neighbours.some(p=>a.ids.get(p.guid)!==p.wcid) ||
        a.turn && (a.turn!==fight || c.now>=a.until) ||
        !study.cleanDefence(row,fight.start,neighbours,a.start)) return false;
    if (!a.turn) {a.turn=fight;a.until=c.now+3000;}
    return true;
  }
  function allowed(row,checkRoutine=true) {
    if (binding() || practice.busy()) return false;
    const probing=fight?.guid===row.guid && fight.probe;
    const defended=combat.underAttack() && combat.recentAttacker(h.TryGetObjectName(row.guid));
    if (!combat.locked && !(defended && row.distance<5) && isEnvCellId(row.objCellId) &&
        (!isEnvCellId(h.snap.pose.objCellId) || c.goal?.enter && c.goal.kind==="hunt" &&
          row.objCellId!==h.snap.pose.objCellId)) return false;
    if (armor.busy() && !defended && !combat.locked) return false;
    if (!combat.locked && !combat.underAttack() && (c.goal?.kind==="portal" || c.goal?.lookForPortal)) return false;
    if (!combat.locked && !(defended && row.distance<5) &&
        (c.goal?.interaction || c.goal?.contact || c.goal?.recheck || c.goal?.returnPortal ||
         !c.goal && (interested() || returns.length))) return false;
    // Give a fresh corpse time to arrive and let a pickup finish. A
    // nearby attacker can still interrupt looting for self-defence.
    if (!combat.locked && busyLoot()) return false;
    if (portalInLine(row)) return false;
    if (combat.locked!==row.guid && throughGroup(row)) return false;
    // A follower can be just outside the current crowd count when we
    // stop. Use the same separation as a measured trial for an optional
    // first attack without a level. Preserve a lock and close defence.
    if (combat.locked!==row.guid && !levelOf(row) && !(defended && row.distance<5) &&
        (uncertain(row) || !combat.locked && company(row)))
      return false;
    if (passBy(row) || checkRoutine && skipReason(row,defended)) return false;
    const asked=requested.get(idKey(row));
    const crowd=live.filter(p=>p.kind==="creature" && p.distance<13).length;
    // While resting, admit only the measured attacker already in reach.
    // The ordinary rest still applies when the encounter ends.
    const counter=rest && defended && (counterRange(row,crowd) && row.level>0 && row.level<=1.2*c.stats?.level ||
      canRepel(row) || holdingBlocker(row));
    const continuing=!defended && combat.locked===row.guid && continueDefence(row,crowd);
    const permit=engage({...row,level:levelOf(row)},{hp:hp(),stamina:stam(),level:c.stats?.level,
      ready:ready() && !m.pending && (!rest || counter), escaping:!!escape, probing,
      defended,challenge:sameChallenge(c.goal,row) && (combat.locked===row.guid ||
        hp()>=.96 && stam()>=.8 && clearTrial(row) && peerReady(c.goal.challenge,row)) ?
          c.goal.challenge.level : fight?.reply && combat.locked===row.guid &&
            fight.guid===row.guid && fight.wcid===row.wcid && row.distance<5 ? fight.reply : undefined,
      retreat:safe && distance(h.snap.pose,safe)>5 && distance(h.snap.pose,safe)<65,
      waiting:!probing && (blocked("probe") || asked==null || c.now-asked<3000 ||
        seen.get(row.guid)?.askedAt!==asked),
      crowd,continuing});
    if (permit && continuing && !fight.focus) {
      fight.focus=true;
      emit("defence-focus",{ms:c.now-fight.start,crowd,
        ...(closeGroup?.turn===fight && {interruptedScouts:closeGroup.n})});
    }
    return permit;
  }
  combat.allowTarget=(guid,d)=>{
    const row=seen.get(guid);
    // A different room can be above or behind us. Let the walking
    // planner route there before the combat loop starts a direct chase.
    const cell=h.snap.pose?.objCellId;
    if (row && !combat.locked && !combat.underAttack() && d>5 && isEnvCellId(cell) &&
        isEnvCellId(row.objCellId) && cell!==row.objCellId) return false;
    return !!row && c.now-row.at<=600 && hostile(h.TryGetObjectDescFlags(guid),h.TryGetObjectIntProperty(guid,1)) &&
      row.wcid===h.TryGetObjectWcid(guid) && allowed({...row,distance:d});
  };
  // The combat scan can run before the walking planner. Use its bounded
  // first-pull preference, which cannot admit a target or replace a lock.
  const oldPreference=combat.preferredTargetFn;
  if (!oldPreference) combat.preferredTargetFn=range=>{
    if (combat.underAttack() || combat.locked) return;
    if (social.seeking()) return live.find(p=>p.kind==="creature" && p.distance<=range &&
      social.wantsHunt(p.guid) && allowed(p))?.guid;
    // Scores cannot unlock an opponent or take over an existing fight.
    // Pay a distance cost and leave the normal selector alone on ties.
    let best, value=-Infinity, low=Infinity, high=-Infinity;
    const pulls=[];
    for (const p of live) {
      if (p.kind!=="creature" || p.distance>range || !allowed(p)) continue;
      pulls.push(p);
      const edge=study.score(p);
      low=Math.min(low,edge); high=Math.max(high,edge);
      const candidate=edge-.5*p.distance;
      if (candidate>value) {value=candidate; best=p.guid;}
    }
    if (pulls.length>=2 && !escape && !m.pending && !rest && !shop && !c.goal?.challenge &&
        !c.goal?.objective && !m.discovery.outing && !social.lootTask()) {
      const picked=rates.prefer(pulls,{walk:walkingCost(track,c.now),groupAt,
        health:hp(),stock:stock.kitUses+(carriedHealth?1:0),vitae:c.lastPenalty});
      if (picked) return picked;
    }
    if (high-low>=1) return best;
  };
  combat.acquireRangeFn=()=>24;
  combat.resyncPeace=true;
  const classifier=loot?.classify;
  const searchPolicy=loot?.allowSearch, onSearchComplete=loot?.onSearchComplete;
  const onSearchTiming=loot?.onSearchTiming, stopSearchWalk=loot?.stopSearchWalk;
  const stopSearchOpen=loot?.stopSearchOpen;
  let reserveOnly=false, expectedUntil=0, peaceUntil=0;
  if (loot) {
    loot.optFn=k=>k==="CorpseApproachRangeMin"?1.5:false;
    const skipLimit=wcid=>{
      const pack=c.pack();
      if (pack.kitUses<12 || hp()<.8 || stam()<.55 || social.seeking(wcid)) return 0;
      return pack.free<=12 ? 4 : 2;
    };
    const releaseWait=()=>{checkLootUntil=settleLootUntil=0;};
    const passed=new WeakSet();
    let sample;
    loot.allowSearch=(g,e,pos)=>{
      if (searchPolicy && !searchPolicy.call(loot,g,e,pos)) return false;
      // Once in a while inspect an immediate personal kill for a new
      // lesson even near the reserve. Never travel to make a sample.
      if (reserveOnly && c.now>=expectedUntil && !social.lootTask()) {
        if (sample!==e || sample==null) {
          if (blocked("lessonSearch") || !book.entries.size || hp()<.95 || stam()<.7 ||
              !model.nearbyFind(g) || !lessonRoom(h,items,known,c.pack().free,blocked,scrolls)) {
            if (!passed.has(e)) { passed.add(e); emit("search-reserve"); }
            return false;
          }
          if (!model.search(g,e,skipLimit,releaseWait)) return false;
          sample=e;
          m.cooldown.lessonSearch=c.now+90000;
          emit("lesson-search");
        }
        return model.nearbyFind(g);
      }
      // A stalled approach says nothing about an item within reach.
      // Give other walks a turn before repeating the same effort.
      // A new drop, even during a long preemption, keeps its chance.
      if (delayedSearch && c.now<delayedSearch.until && Number.isFinite(e?.seenAt) &&
          e.seenAt<=delayedSearch.before && c.now>=expectedUntil && !social.lootTask() &&
          (!delayedSearch.walk || pos?.objCellId && distance(h.snap.pose,pos)>1.5) &&
          hp()>=.8 && stam()>=.55 && c.pack().kitUses>=12) {
        if (!delayedSearch.reported) {
          delayedSearch.reported=true;
          emit("search-backoff",{reason:delayedSearch.walk?"walk":"open",remaining:delayedSearch.until-c.now});
        }
        return false;
      }
      // A corpse can come back into view after a sampling decision.
      // Leave an older ordinary visit for when the walk passes close by.
      // This supplies no evidence about its contents or the source.
      const exit=!!(c.goal?.moving && leavingPortal(c.goal));
      if (c.goal?.moving && (exit || ["scout","revisit","hunt"].includes(c.goal.kind)) &&
          !model.freshKill() && c.now-sessionStart>90000 && c.now>=expectedUntil &&
          hp()>=.8 && stam()>=.55 && c.pack().kitUses>=12 && !social.lootTask()) {
        const p=pos || h.TryGetObjectPosition?.(g);
        if (p?.objCellId && distance(h.snap.pose,p)>4) {
          if (!passed.has(e)) {passed.add(e); emit("search-deferred",exit?{exit:true}:undefined);}
          return false;
        }
      }
      return model.search(g,e,skipLimit,releaseWait);
    };
    loot.onSearchComplete=(e,taken,attempted)=>{
      const optional=checkLootUntil<settleLootUntil && c.now<settleLootUntil;
      if (model.searched(e,taken,attempted,optional)) releaseWait();
      onSearchComplete?.call(loot,e,taken,attempted);
    };
    loot.stopSearchWalk=ms=>{
      if (stopSearchWalk?.call(loot,ms)===true) return true;
      const done=m.encounters?.searchTimes?.complete;
      if (!(ms>=12000 && done?.visits>=12 && ms>=8*done.walkMs/done.visits) ||
          c.now<expectedUntil || social.lootTask() || hp()<.8 || stam()<.55 ||
          !(c.pack().kitUses>=12)) return false;
      emit("search-stall",{ms,meanMs:Math.round(done.walkMs/done.visits)});
      return true;
    };
    loot.stopSearchOpen=ms=>{
      if (stopSearchOpen?.call(loot,ms)===true) return true;
      const {complete:done,openFailed:failed}=m.encounters?.searchTimes || {};
      // Keep a full trial every fourth failure, even if no completed
      // search has taken as long as this wait for the container alone.
      if (!(Number.isSafeInteger(ms) && ms>=12000 && done?.visits>=48 &&
          done.longestMs>0 && ms>done.longestMs && failed?.openTimeouts>=12 &&
          failed.visits%4<3) || !ready() || c.now<expectedUntil || social.lootTask() ||
          !(hp()>=.8 && stam()>=.55 && c.pack().kitUses>=12)) return false;
      emit("search-retry-skipped",{ms,longestMs:done.longestMs});
      return true;
    };
    loot.onSearchTiming=(visit,startedAt)=>{
      study.searchTiming(visit);
      const silent=visit.outcome==="openFailed" && Number.isSafeInteger(visit.openTimeouts) &&
        visit.openTimeouts>=2 && visit.uses===visit.openTimeouts;
      const walk=visit.outcome==="walkTimeout" && visit.uses===0 && visit.openMs===0;
      const spent=walk?visit.walkMs:visit.openMs;
      if ((silent || walk) && visit.taken===false && Number.isSafeInteger(spent) && spent>=12000) {
        const latest=Date.now()-spent;
        const before=Number.isSafeInteger(startedAt) ? Math.min(startedAt,latest) : latest;
        delayedSearch={before,walk,until:c.now+60000};
      }
      onSearchTiming?.call(loot,visit,startedAt);
    };
    const drop=guid=>{
      const room=packRoom()?.freeItemSlots;
      if (!ready() || escape || m.pending || !(room>3)) return "skip";
      const wanted=social.wantsLoot(guid);
      if (wanted!=null) return wanted?"pickup":"skip";
      const type=h.TryGetObjectIntProperty(guid,1);
      if (type===0x2000)
        return lessonDrop(h,guid,h.TryGetPlayerInventory(),known,c.stats,room,blocked,scrolls);
      if (type===0x1000)
        return materials.drop(c.now,guid,h.TryGetPlayerInventory(),room);
      if (type===0x8000)
        return castingDrop(h,guid,h.TryGetPlayerInventory(),known,c.stats,room,book,m.magic?.tools,c.now);
      return ordinaryDrop(h,guid,items,known,c.stats,room,m.kitTypes,care.remember,losses.policy());
    };
    // Let the loot loop request an appraisal and apply its normal timeout.
    // Its own recovery, reserved actions and existing profile take precedence.
    loot.classify=(guid,ctx)=>{
      const verdict=classifier?.call(loot,guid,ctx);
      if (verdict==="skip" || verdict==="pending") return verdict;
      if (loot._isTrophy?.(guid)) return classifier ? verdict : "pickup";
      if (loot._ownCorpse || loot.reservePickup) return verdict;
      return drop(guid);
    };
    loot.allowPickup=guid=>{
      if (drop(guid)!=="pickup") return false;
      model.pickup(guid,loot.corpse,items,social.wantsLoot(guid)==null);
      return true;
    };
  }
  // Healing can hold the body while an escape route is already active.
  // Discount only its overlap with the present stop. Keep issuing
  // movement and never extend the flight or the item receipt deadline.
  function healingDelay(p) {
    if (!escape || !anchor || p?.kind!=="heal" || !p.retreat || !(p.sent<=c.now)) return 0;
    return Math.max(0,Math.min(c.now,p.sent+3000)-Math.max(anchor.at,p.sent));
  }
  // Under fire a spent charge and net health gain can diverge. Require
  // the very same tool, with exactly one fewer charge and one left.
  // A live count takes precedence over any delayed appraisal.
  function sameKit(row,wcid,count) {
    if (!wcid || row?.wcid!==wcid || row.role!=="kit" || row.equipMask ||
        !(count>0 && row.charges===count)) return false;
    const live=h.TryGetObjectIntProperty(row.guid,92);
    return live==null || live===count;
  }
  function retryUsed(p) {
    if (p.interrupted || p.refused || p.errorCode) return false;
    if (p.count===1 && !items.some(i=>i.guid===p.item)) return true;
    return sameKit(known.get(p.item),p.toolWcid,p.count-1);
  }
  // A spent charge under fire can leave every kit unavailable in
  // the next life. Keep one short-lived observation in this session.
  // A new appraisal can restore eligibility, never credit a recovery.
  let spentReserve;
  function reviewReserve(pose) {
    const r=spentReserve;
    if (!r) return;
    if (c.now<r.at || c.now>=r.until || m.cooldown[r.key]!==r.until ||
        r.death!=null && c.now-r.death>60000) {
      spentReserve=undefined;
      return;
    }
    if (!r.landed || !ready() || m.recoveringSince!=null || c.now-r.death<10000) return;
    const previous=r.seen;
    delete r.seen;
    if (pose.cellResolved===false || pose.objCellId>>>16!==r.landed>>>16 || combat.locked ||
        combat.underAttack() || escape || m.pending || binding() || h.GetBusyState() || h.snap.castBusy ||
        !grounded(pose) || !(hp()>=.75 && stam()>=.4)) return;
    const row=known.get(r.item);
    if (!sameKit(row,r.wcid,r.charges) || !row.targetedKit ||
        h.TryGetObjectIntProperty(r.item,92)!==r.charges ||
        !items.some(i=>i.guid===r.item && i.wcid===r.wcid && !i.equipMask)) {
      spentReserve=undefined;
      return;
    }
    if (care.choose(known,1,true,q=>q.targetedKit && !blocked("heal:"+q.guid))) return;
    r.seen=c.now;
    if (!(previous<=c.now-500 && c.now-previous<=1500 && c.now-r.at>=20000)) return;
    delete m.cooldown[r.key];
    spentReserve=undefined;
    emit("kit-rechecked",{wait:c.now-r.at,charges:r.charges});
  }
  // A spent retreat kit can be followed by another hit before a gain
  // is visible. Two current observations of exactly one spent charge
  // can release a different supply. Never count this as a recovery.
  let spentKit;
  function releaseKit(p) {
    const seen=spentKit;
    spentKit=undefined;
    if (!(p.retreat || p.flightOverlap) || p.vital!==1 || !p.kit || p.retry || p.interrupted || p.refused || p.errorCode ||
        !(p.count>=2 && c.now-p.sent>=1200 && c.now-p.sent<=9000) ||
        !escape || !combat.underAttack() || combat.locked || m.recoveringSince!=null ||
        !ready() || !(hp()>0 && hp()<.52 && c.stats.vitals[1].current<=p.before+1) ||
        h.GetBusyState() || h.snap.castBusy || h.GetCurrentCombatMode()!==1) return false;
    const row=known.get(p.item);
    if (!sameKit(row,p.toolWcid,p.count-1) || !row.targetedKit ||
        !(p.examined || h.TryGetObjectIntProperty(p.item,92)===p.count-1)) return false;
    const at=seen?.order===p && seen.last<c.now && c.now-seen.last<=1500?seen.at:c.now;
    spentKit={order:p,at,last:c.now};
    const wait=Math.max(3000,Math.min(6000,1.5*(p.treatment?.ms || 2000)));
    if (c.now-at<500 || c.now-p.sent<wait ||
        !care.choose(known,1,true,q=>q.guid!==p.item && !blocked("heal:"+q.guid) &&
          (!q.targetedKit || stam()>=.1))) return false;
    p.chargeSpent=true;
    p.releasedForCare=true;
    escape.spent=care.spent(row,p.sent);
    if (hp()<.35 && c.stats.vitals[1].current<p.before && m.cooldown.flightCare===p.sent+5000)
      delete m.cooldown.flightCare;
    return true;
  }
  function settle(ok) {
    spentKit=undefined;
    const p=m.pending;
    if (walkRecall?.order===p) walkRecall=undefined;
    if (p.kind==="recall" && p.provision) provision.landed(p,ok);

    if (p.kind==="heal") care.finish(p,ok,items,known,study.hitAfter(p.sent,12000));
    if (anchor) anchor.at+=healingDelay(p);
    if (p.kind==="merge") {
      stackAfter=c.now+(ok ? 5000 : 30000);
      if (ok) m.metrics.merges=(m.metrics.merges || 0)+1;
    }
    if (p.kind==="study") {
      if (Array.isArray(items)) p.retained=items.some(i=>i.guid===p.guid && i.wcid===p.wcid);
      if (ok) book.refresh();
      else delayLesson(m.cooldown,p,c.now,scrolls);
    }
    practice.result(p,ok);
    training.result(p,ok);
    model.receipt(p,ok);
    weapons.result(p,ok);
    if (!p.magic) armor.result(p,ok,items,known);
    if (p.kind==="door") {
      passage.result(p,ok);
      // The street route may go through another entrance on the
      // way to the planned one. An opened door alone proves no move.
      const g=c.goal, here=h.snap.pose;
      if (ok && !p.refused && !p.interrupted && p.open && p.door && p.range<=2.4 &&
          g?.kind==="portal" && g.enter && g.untried && g.moving && g.streetStep &&
          !g.fieldSurvey && !g.issued && g.start<=p.sent && p.sent<=c.now && c.now-p.sent<=3500 &&
          here?.cellResolved===true && isOutdoorCell(here.objCellId) &&
          here.objCellId>>>16===g.objCellId>>>16 && distance(here,p.door)<=2.5)
        g.streetDoor={...coord(here),at:c.now};
    }
    // Several different pieces can fail for the same occupied location.
    // Pace the whole slot, without declaring a missing reply a permanent
    // restriction. Login interruptions are not equipment evidence.
    if (p.kind==="equip" && !p.magic && !p.interrupted && p.change!=="restore") {
      const slot="wear:"+p.mask;
      record(m,slot,ok?"success":"unconfirmed",c.now-p.sent);
      if (!ok) {
        const delay=30000*2**Math.min(5,m.places[slot].streak-1);
        m.cooldown[slot]=c.now+delay;
        // Let a different piece compete after the slot reopens. Only a
        // matching rejection puts this particular item on the longer wait.
        if (p.refused) m.cooldown[p.key]=c.now+Math.min(3600000,4*delay);
      }
    }
    if (ok) {
      if (p.kind==="attune") {
        p.advanced=confirmHome(m,p.stone,p.wcid,c.now);
        model.movedHome();
      }
      if (trap && p.kind==="heal" && p.vital===1 && p.sent>=trap.at &&
          !p.refused && !p.interrupted && c.stats.vitals[1].current>p.before) trap.heals++;
      if (pinnedWalk && p.kind==="heal" && p.vital===1 && p.sent>=pinnedWalk.at &&
          !p.refused && !p.interrupted && c.stats.vitals[1].current>p.before) pinnedWalk.heals++;
      if (p.kind==="heal" && p.vital===1 && !p.retreat && !p.interrupted && !p.refused && !escape &&
          !combat.locked && h.snap?.pose && !isEnvCellId(h.snap.pose.objCellId)) {
        const {current,max}=c.stats.vitals[1];
        const underFire=p.before>0 && current-p.before>=max*.2 && p.sent<=c.now && c.now-p.sent<=6000 &&
          study.hitAfter(p.sent-4000,8000);
        recovery={...coord(h.snap.pose),at:c.now,hp:hp(),max,underFire};
      }
      if (p.travel==="recall") m.cooldown.recall=c.now+recallBackoff;
      if (p.kind==="heal" && p.retry && p.retryUntil===m.cooldown[p.key]) delete m.cooldown[p.key];
      const key={raise:"raises",buy:"purchases",sell:"sales",heal:"recoveries"}[p.kind];
      if (key) m.metrics[key]++;
      if (p.kind==="give" && p.interaction) deliveryAt=c.now;
      if (p.kind==="shop" && !p.interrupted) {
        visits.shopped(p,h.snap?.pose);
        shop={guid:p.guid,until:c.now+12000,opened:c.now,key:p.key,resupply:p.resupply,
          extra:new Map(),lessons:new Map(),inspector:stockInspector(h),
          stats:{stock:0,singles:0,hints:0,requests:0,appraised:0,supplies:0,orders:0}};
        m.cooldown.market=c.now+180000;
      }
      if (p.kind==="sell" && m.discovery.goods) delete m.discovery.goods[p.item];
      if (["buy","sell"].includes(p.kind)) {
        if (p.kind==="buy" && p.supply && !p.refused && !p.interrupted)
          rates.costs.acquired(p.wcid,1,c.now-p.sent);
        if (shop?.guid===p.guid && shop.key===p.key) {
          shop.until=Math.min(shop.opened+45000,Math.max(shop.until,c.now+4500));
          if (p.focusSpell && materials.acquired(c.now,p,items))
            shop.focus={id:p.focusSpell,remaining:p.remaining};
          if (p.kind==="buy" && p.supply)
            shop.delivery={wcid:p.wcid,supply:p.supply,before:p.before};
        }
        const v=m.vendors[p.key];
        if (v) v.lastTrade={...(p.parts?{materials:p.units}:{wcid:p.wcid}),cost:p.cost,currency:p.currency,at:c.now};
      }
      progress(m,false);
    } else {
      // Keep the ordinary failure cooldown. One short emergency
      // exception can be used if no other health supply is available.
      if (p.kind==="heal" && p.retreat && p.kit && p.vital===1 && !p.retry &&
          !p.interrupted && !p.refused && !p.errorCode && c.now-p.sent>9000 &&
          !blocked(p.key) && !blocked("flightRetry") && m.recoveringSince==null &&
          escape && hp()<.52 && combat.underAttack() && sameKit(known.get(p.item),p.toolWcid,p.count-1)) {
        p.chargeSpent=true;
        careRetry={at:c.now,item:p.item,wcid:p.toolWcid,charges:p.count-1,until:c.now+120000};
      }
      if (p.kind==="heal" && p.kit && p.vital===1 && p.chargeSpent && !p.retry &&
          !blocked(p.key) && p.count>1 && h.TryGetObjectIntProperty(p.item,92)===p.count-1)
        spentReserve={item:p.item,wcid:p.toolWcid,charges:p.count-1,key:p.key,at:c.now,until:c.now+120000};
      if (p.kind!=="door") m.cooldown[p.key]=Math.max(m.cooldown[p.key] || 0,c.now+120000);
      if (["buy","sell"].includes(p.kind)) {
        if (p.kind==="sell" && m.discovery.goods) delete m.discovery.goods[p.item];
        m.cooldown["trade:"+p.guid]=c.now+3600000;
        closeShop("unconfirmed");
      }
    }
    if (p.interaction) social.settle(p,ok);
    const denied=!ok && p.kind==="portal" && p.errorCode;
    emit(ok?"confirmed":denied?"refused":"unconfirmed",{...p,duration:c.now-p.sent,
      ...(ok && p.kind==="buy" && {spent:p.cost,added:p.units || 1}),
      ...(ok && p.kind==="sell" && {received:-p.cost})});
    if (["shop","portal"].includes(p.kind) || p.kind==="attune" && c.goal?.key===p.key)
      c.finish(ok?"success":denied?p.reason:"unconfirmed");
    m.pending=null;
  }
  function issue(order, send) {
    rates.costs.interrupt(order.kind);
    if (m.pending || h.GetBusyState() || h.snap.castBusy) return;
    if (order.kind!=="heal") releasedRecall=undefined;
    if (spentReserve && order.item===spentReserve.item) spentReserve=undefined;
    if (order.kind!=="heal" || !escape) stop();
    if (c.goal && c.goal.key===order.key) c.goal.issued=true;
    m.pending={...order,sent:c.now,...(["buy","sell"].includes(order.kind) && {quoted:Math.abs(order.cost)})};
    if (order.kind==="raise") training.beforeRaise(m.pending);
    emit("issue",m.pending);
    if (!send()) settle(false);
  }
  // Releasing the receipt permits urgent care. A later exact return
  // can still be observed without settling anything a second time.
  let releasedRecall,lastRescue,walkRecall;
  function rememberRescue(p,cell) {
    if (!cell || !Number.isFinite(p.bound) || p.bound<0 || p.refused || p.interrupted || p.errorCode || m.lossAt!=null ||
        m.recoveringSince!=null || !(m.sanctuary?.wcid && m.sanctuary.at===p.bound) ||
        !(c.now>=p.sent && c.now-p.sent<=30000) || m.cooldown.recall!==p.sent+recallBackoff ||
        cell!==m.sanctuary.objCellId) return;
    lastRescue={cell,bound:p.bound,at:c.now,until:m.cooldown.recall};
  }
  function reconcile() {
    if (releasedRecall && (c.now<releasedRecall.released || c.now-releasedRecall.sent>30000))
      releasedRecall=undefined;
    const p=m.pending;
    if (!p) return;
    if (p.kind==="recall" && (p.trapped || p.provision || p.stalls)) {
      const landing=p.destination && outdoorLanding(p.destination);
      if (p.destination && !(landing && m.sanctuary?.at===p.bound &&
          distance(m.sanctuary,{...landing,z:m.sanctuary.z})<48)) return settle(false);
      // An attack may interrupt the attempt. Release it for care once
      // the player is free and has lost health, without claiming travel.
      if (!p.destination && c.now-p.sent>=2000 && hp()<.8 && !h.GetBusyState() &&
          !h.snap.castBusy && study.hitAfter(p.sent,30000)) {
        if (p.trapped && !p.interrupted && !p.errorCode && !p.refused && m.sanctuary?.at===p.bound &&
            m.sanctuary?.objCellId && c.now-p.sent<30000)
          releasedRecall={sent:p.sent,bound:p.bound,cell:m.sanctuary.objCellId,released:c.now};
        return settle(false);
      }
    }
    const ok=p.interaction?social.receipt(p) : p.kind==="shop"?p.opened && h.TryGetVendorState(p.guid)?.vendorGuid===p.guid :
      p.kind==="portal"?p.arrived : p.kind==="door"?!p.interrupted && !p.locked &&
        h.TryGetObjectWcid(p.guid)===p.wcid && (p.open || p.appraisedOpen ||
          !!(h.TryGetObjectState(p.guid)&4) || h.TryGetObjectBoolProperty(p.guid,2)===true) :
      p.kind==="attune"?attuned(p) : p.kind==="train"?training.confirmed(p) :
      p.kind==="recall"?!!p.destination : p.kind==="cast"?practice.receipt(p,items) : p.kind==="study"?learned(h,p) :
      (p.kind!=="heal" || !p.retry || retryUsed(p)) &&
        receipt(p,items,known,c.stats,["buy","sell"].includes(p.kind)?balance(h,items,p.currency):undefined);
    const threatened=p.interaction && combat.underAttack();
    // Keep a real spellbook addition, even on an incoming hit. An
    // unfinished reading can release the player at once for defence.
    if (!ok && p.kind==="study" && (combat.underAttack() || combat.locked ||
        escape || study.hitAfter(p.sent,12000))) {
      p.interrupted=true;
      studyAfter=Math.max(studyAfter,c.now+30000);
      return settle(false);
    }
    if (!ok && p.kind==="heal" && releaseKit(p)) return settle(false);
    if (!ok && p.kind==="heal" && p.kit && !p.interrupted && !p.refused && !p.examined &&
        c.now-p.sent>=1200 && c.now-p.sent<4000 && items.some(i=>i.guid===p.item))
      p.examined=request(p.item,"kit:"+p.item,6000);
    if (!ok && p.kind==="door" && !p.interrupted && !p.refused && !p.examined && !p.locked &&
        c.now-p.sent>=1200 && c.now-p.sent<3200 && !h.GetBusyState() && !h.snap.castBusy &&
        !combat.underAttack() && h.TryGetObjectWcid(p.guid)===p.wcid && h.TryGetObjectDescFlags(p.guid)&0x1000)
      p.examined=request(p.guid,"door:"+p.guid,6000);
    const wornTimeout=(p.kind==="equip" || p.kind==="unwear" || p.kind==="repack" || p.kind==="merge") &&
      !h.GetBusyState() && !h.snap.castBusy && c.now-p.sent>3500;
    if (ok || threatened || p.interrupted || p.refused || p.locked || wornTimeout ||
        c.now-p.sent>(p.kind==="recall"?30000:p.kind==="cast"?12000:p.kind==="door"?3500:9000)) settle(!!ok);
  }
  const nearbyFoe=p=>p.kind==="creature" && p.distance<=48 && !isEnvCellId(p.objCellId);
  const outmatches=p=>nearbyFoe(p) && m.level>0 && p.level>Math.max(m.level+1,1.2*m.level);
  // Only a direct level or a stable personal reading from the last
  // day of play can establish this risk. It never qualifies a target.
  function beyondTrials(p,limit) {
    if (p.level) return p.level>limit;
    const prior=p.wcid && m.types[p.wcid];
    return p.estimate>limit && prior?.level===p.estimate && !prior.variable &&
      prior.at<=c.now && c.now-prior.at<86400000;
  }
  // A recent attack can outlast the fight. A short scouting leg can
  // also acquire two new risks before the ordinary close check fires.
  // Compare their first measured ranges on this leg with the current
  // ones. Only interrupt a walk that is still closing on both.
  function pairAhead(pose,g,step) {
    if (hard.length<2 || !fieldWalk(g) || g.relief || fight || rest || m.pending ||
        !isOutdoorCell(pose.objCellId) || !isOutdoorCell(step.objCellId) || !(m.level>0)) return false;
    const [x,y]=xy(pose), [u,v]=xy(step), limit=trialCeiling(m.level);
    let first;
    for (const p of hard) {
      const seen=p.nearStart;
      if (!seen || !p.resolvedNear || p.uncertainPosition || p.at!==c.now ||
          !(seen.at>g.start && seen.at<c.now && seen.metres-1-p.distance>=2) ||
          !beyondTrials(p,limit) || m.types[p.wcid]?.variable ||
          !(Math.abs(p.z-pose.z)<=1+.5*p.distance)) continue;
      const [a,b]=xy(p);
      if (!closesOn(u-x,v-y,a-x,b-y,30) || h.TryGetObjectInstanceIdProperty?.(p.guid,44)) continue;
      if (first && first.guid!==p.guid && first.wcid!==p.wcid) return true;
      first ??=p;
    }
    return false;
  }
  // Repeated attempts to move can fail while incidental XP keeps the
  // progress clock fresh. Measure the feet across independent walks.
  // Keep the first failed destination, counters and the latest quiet
  // hop in this session. Losing the observation also loses the retry.
  let obstruction, trap, pinnedWalk;
  const fieldWalk=g=>g && plainWalk(g) && !g.guid && !g.outing && !g.streetStep && !g.departure &&
    !g.enter && !g.issued && isOutdoorCell(g.objCellId);
  // A late sighting can clip the outside of the recovery buffer.
  // Recheck the actual walking leg on each observation. This cannot
  // select a new route, approach a target or raise the challenge limit.
  // A projected gap on a short leg can end before the thing being
  // avoided. Also check the full forward line and other nearby actors.
  // This only applies to a healthy walk towards a remembered entrance.
  // It cannot nominate a fight or pick a destination.
  let passing;
  function passRecord(p) {
    const r=m.discovery.passes?.[p.wcid];
    if (r?.level===m.level && r.enemy===levelOf(p) && c.now>=r.at && c.now-r.at<6*3600000) return r;
  }
  function widePass(pose,g,{nearest:p,gap},step) {
    const level=levelOf(p);
    if (!(g.kind==="scout" && g.frontier?.entrance && !g.frontier.continuing &&
        fieldWalk(g) && isFreeWalk(g) && !g.relief && !g.narrow && !g.closeGroup && !g.crowded &&
        !g.frontier.supplier && !g.frontier.fieldReturn && !m.discovery.outing && !shop &&
        c.lastPenalty===0 && m.vitae===0 && m.lossAt==null && m.recoveringSince==null &&
        !m.recentDeaths?.some(t=>c.now-t<REVIEW_MS) && pose.cellResolved!==false &&
        p.guid && p.wcid && p.at===c.now && !p.approaching && !p.avoid && !p.costly &&
        isOutdoorCell(p.objCellId) && !p.uncertainPosition && p.pressureAt==null && level>1.2*m.level && level<=2*m.level &&
        m.types[p.wcid]?.level===level && !m.types[p.wcid].variable &&
        hp()>=.98 && stam()>=.8 && c.now-stableSince>=10000 && c.pack().kitUses>=6 &&
        !study.hitAfter(c.now-10000,10000) && readPenalty()===0)) return false;
    const r=passRecord(p);
    if (r?.pressed && c.now-r.at<REVIEW_MS || passing && passing.guid!==p.guid) return false;
    // Two completed passes permit testing at most one stride inside
    // the wider of those two actual distances. Keep extra space for
    // a level inferred from other individuals.
    const initial=p.level?40:44;
    const margin=r?.clean>=2 && r.last>0 && r.before>0
      ? Math.min(initial,Math.max(initial-(r.clean>=4?8:4),Math.max(r.last,r.before)-4)) : initial;
    if (!(gap>=margin)) return false;
    const [x,y]=xy(pose), [a,b]=xy(p), [u,v]=xy(step), dx=u-x, dy=v-y;
    const ray=Math.abs((a-x)*dy-(b-y)*dx)/Math.hypot(dx,dy);
    if (!(ray>=margin) || live.some(q=>q.guid!==p.guid && q.kind==="creature" &&
        (q.uncertainPosition || q.distance<=48 || crossings(pose,step,[q],48)>0))) return false;
    if (!p.still) {
      // At most one distant survey to establish motion. Never coast on
      // an actor moving towards us or a missing observation in a pass.
      if (p.motion || passing || g.passCheck || !(Math.hypot(x-a,y-b)>=54)) return false;
      g.passCheck=p.guid;
      return true;
    }
    if (g.passCheck && g.passCheck!==p.guid) return false;
    const d=Math.hypot(x-a,y-b);
    passing ??= {guid:p.guid,wcid:p.wcid,enemy:level,at:c.now,last:c.now,x,y,a,b,
      min:d,low:c.now,health:c.stats.vitals[1].current,margin};
    g.walkMargin ??= {margin,level,estimated:!p.level,metres:Math.round(d),
      projected:Math.floor(gap),wide:true,prior:r?.clean || 0};
    return true;
  }
  function observePass(pose,continuous) {
    const s=passing;
    if (!s) return;
    passing=undefined;
    if (!continuous || c.now<=s.last || c.now-s.last>1500 || c.now-s.at>20000 ||
        !isOutdoorCell(pose.objCellId) || pose.cellResolved===false || m.lossAt!=null) return;
    const p=seen.get(s.guid);
    if (p?.at!==c.now || p.wcid!==s.wcid || levelOf(p)!==s.enemy ||
        m.types[p.wcid]?.variable || p.uncertainPosition) return;
    const [x,y]=xy(pose), [a,b]=xy(p), d=Math.hypot(a-x,b-y);
    const pressed=!!(combat.underAttack() || c.stats.vitals[1].current<s.health);
    if (!pressed) {
      if (combat.locked || escape || !p.still || Math.hypot(s.a-a,s.b-b)>1 || d<s.margin-1 ||
          live.some(q=>q.guid!==p.guid && q.kind==="creature" && q.distance<=48)) return;
      if (d<s.min) { s.min=d; s.low=c.now; }
      const dx=x-s.x, dy=y-s.y;
      if (d<s.min+3 || c.now-s.low<3000 || Math.hypot(dx,dy)<16 || s.min>=48 ||
          dx*(a-s.x)+dy*(b-s.y)<=0 || dx*(a-x)+dy*(b-y)>=0) {
        s.last=c.now;
        passing=s;
        return;
      }
    }
    // Pressure invalidates a tactic. Never attribute it to a bystander.
    // Credit only a real pass and at most once per type in two minutes.
    const prior=passRecord(p);
    if (!pressed && prior && c.now-prior.at<120000) return;
    const rows=m.discovery.passes ??= {};
    const clean=pressed ? 0 : Math.min(4,(prior?.clean || 0)+1);
    rows[p.wcid]={at:c.now,level:m.level,enemy:s.enemy,clean,pressed,
      ...(!pressed && {last:Math.ceil(s.min),before:prior?.last})};
    cap(rows,32);
    emit("walk-pass",{pressed,clean,margin:s.margin,min:Math.round(Math.min(d,s.min)),
      level:s.enemy,ms:c.now-s.at});
  }
  function passingRoom(pose,g,{nearest:p,gap}) {
    if (!(g.kind==="scout" && fieldWalk(g) && isFreeWalk(g) && !g.relief && !g.narrow &&
        !g.closeGroup && !g.crowded && !g.frontier?.continuing && !g.frontier?.supplier &&
        !g.frontier?.fieldReturn && !m.discovery.outing && !shop && !strongSight &&
        c.lastPenalty>0 && c.lastPenalty<=5 && m.vitae===c.lastPenalty && m.lossAt==null &&
        m.recoveringSince==null && !m.recentDeaths?.some(t=>c.now-t<REVIEW_MS) &&
        pose.cellResolved!==false && p.guid && p.wcid && !p.avoid && !p.costly &&
        !p.approaching && !p.uncertainPosition && p.pressureAt==null && p.at===c.now &&
        !live.some(q=>q!==p && q.kind==="creature") &&
        hp()>=.98 && stam()>=.8 && c.now-stableSince>=10000 && c.pack().kitUses>=6 &&
        !study.hitAfter(c.now-10000,10000) && readPenalty()===c.lastPenalty)) return false;
    if (!levelOf(p)) {
      // Give an already submitted appraisal one observation to arrive
      // while the actor is still outside the full margin plus a stride.
      const [x,y]=xy(pose), [u,v]=xy(p);
      if (g.waitedForLevel || seen.get(p.guid)?.askedAt!==c.now || !(Math.hypot(x-u,y-v)>=56)) return false;
      g.waitedForLevel=true;
      return true;
    }
    const margin=study.passingMargin(p);
    if (!margin || !(gap>=margin)) return false;
    g.walkMargin ??= {margin,level:levelOf(p),estimated:!p.level,
      metres:Math.round(p.distance),projected:Math.floor(gap)};
    return true;
  }
  // The closest body can be the opponent we chose. Check the other
  // bodies in reach before waiting for a large hit. Only a current
  // reading or a recent stable estimate suffices on its own. For older
  // estimates require two distinct neighbours, both beyond any trial.
  function besideLock(pose,locked) {
    if (!(m.level>0 && locked?.resolvedNear && locked.distance<=12 &&
        !locked.uncertainPosition && combat.underAttack()) || escape || shop || m.pending) return;
    const limit=trialCeiling(m.level);
    let other;
    for (const p of live) {
      if (p.kind!=="creature" || !p.guid || p.guid===locked.guid || p.at!==c.now ||
          !p.resolvedNear || p.uncertainPosition || !(p.distance<6 && Math.abs(p.z-pose.z)<=2)) continue;
      if (beyondTrials(p,limit)) return true;
      const prior=m.types[p.wcid];
      if (!(p.estimate>limit && prior?.level===p.estimate && !prior.variable &&
          prior.at>=0 && prior.at<=c.now)) continue;
      if (other && other!==p.guid) return true;
      other=p.guid;
    }
  }

  // A nearby unidentified creature need not be the one attacking.
  // During an ordinary walk, two distinct visible opponents beyond
  // even the highest trial level can make waiting for a hit costly.
  function overmatched(pose,cleared,loss) {
    if (escape || fight || combat.locked || shop || m.pending || !(m.level>0) ||
        !isOutdoorCell(pose.objCellId) || pose.cellResolved===false ||
        !combat.underAttack()) return;
    const walk=fieldWalk(c.goal);
    // The last kill can leave an attack indication. Static estimates
    // require a fresh win while hurt. Closing motion is checked separately.
    const fresh=cleared && (walk || !c.goal) && !returns.length;
    const pressed=fresh && hp()<.9;
    if (!walk && !fresh) return;
    // A win can coincide with a large wound. If two more losses of
    // that size would be lethal and a stronger bystander remains in
    // view, begin moving while treating it. The bystander need not
    // have caused the wound. Never disengage a live fight on this cue.
    if (pressed && hp()>=.52 && hp()<=.7 && loss*2>=c.stats.vitals[1].current &&
        !live.some(p=>p.guid!==cleared && nearbyFoe(p) && p.distance<=12) &&
        live.some(p=>p.guid && p.guid!==cleared && p.wcid && p.at===c.now && p.resolvedNear &&
          !p.uncertainPosition && p.distance>12 && levelOf(p)>1.2*m.level &&
          !m.types[p.wcid]?.variable)) return {loss};
    const near=new Set(), measured=new Set(), high=new Set();
    let closing, first, direct, imminent, shrinking;
    const limit=trialCeiling(m.level);
    for (const p of live) {
      if (!nearbyFoe(p) || !p.guid || p.guid===cleared || p.at!==c.now || !isOutdoorCell(p.objCellId)) continue;
      if (p.distance<=12) {
        near.add(p.guid);
        // After two pressured sightings, a rapidly closing actor
        // beyond any voluntary trial can leave no time for a first hit.
        // Require another close opponent and motion by the actor itself.
        if (p.closingLevel>limit && p.closingLevel===levelOf(p) &&
            beyondTrials(p,limit) && !m.types[p.wcid]?.variable) closing=p;
      }
      if (p.level>limit) measured.add(p.guid);
      if (walk && near.size && measured.size>=2) return "measured";
      // Two distinct, independently learned types can corroborate a
      // rapidly shrinking gap even when neither has been reappraised.
      // Only act between fights, on a walk or just after a known kill.
      if (p.lostSpace>limit && p.lostSpace===levelOf(p) && beyondTrials(p,limit) &&
          p.resolvedNear && !p.uncertainPosition && !m.types[p.wcid]?.variable) {
        shrinking ??=p;
        if (shrinking.guid!==p.guid && shrinking.wcid!==p.wcid)
          return {lostSpace:Math.ceil(shrinking.distance)};
      }
      // Don't wait for two opponents to enter melee range together.
      // Require two independent tracks, one repeated direct reading
      // and one projection to within six metres in two seconds.
      if (walk && p.pursuit && p.pursuit.level===levelOf(p) && beyondTrials(p,limit) &&
          !m.types[p.wcid]?.variable) {
        first ??=p;
        direct ||= p.pursuit.direct && p.level>0;
        imminent ||= p.pursuit.close;
        if (p.guid!==first.guid && p.distance>12 && direct && imminent)
          return {converging:Math.ceil(first.distance)};
      }
      if (pressed && beyondTrials(p,limit)) high.add(p.guid);
    }
    if (near.size>=3 && high.size>=3) return "after win";
    if (closing && near.size>=2 && live.some(p=>p.guid!==closing.guid &&
        p.resolvedNear && near.has(p.guid))) return "closing";
  }
  function missedStep(pose,g) {
    if (!fieldWalk(g) || !isOutdoorCell(pose.objCellId) || pose.cellResolved===false ||
        escape || m.pending || combat.locked || !g.key) return;
    // Keep physical immobility separate from a particular retreat.
    // A gap in attacks or an intervening heal cannot move our feet.
    const stuck=pinnedWalk ??= {...coord(pose),at:c.now,last:c.now,first:g.key,attempts:0,
      hp:c.stats.vitals[1].current,max:c.stats.vitals[1].max,losses:0,heals:0};
    stuck.attempts++;
    stuck.tried=c.now;
    if (stuck.first!==g.key) stuck.different=true;
    if (stuck.attempts===4) {
      // Once per stationary episode. Horizontal proximity is evidence
      // for checking collision, never proof of who blocked a move.
      const [x,y]=xy(pose);
      let nearest, height;
      for (const p of live) if (p.kind==="creature" && isOutdoorCell(p.objCellId) &&
          !p.uncertainPosition && p.at===c.now && Number.isFinite(p.z)) {
        const [u,v]=xy(p), d=Math.hypot(u-x,v-y);
        if (d<(nearest ?? Infinity)) { nearest=d; height=Math.abs(p.z-pose.z); }
      }
      emit("walk-stall",{ms:c.now-stuck.at,distinct:!!stuck.different,grounded:grounded(pose),
        pressure:!!combat.underAttack(),losses:stuck.losses,heals:stuck.heals,
        ...(nearest!=null && {horizontal:Math.round(nearest*10)/10,vertical:Math.round(height*10)/10})});
    }
    const r=obstruction ??= {...coord(pose),at:c.now,last:c.now,healthy:c.now,
      first:g.key,turns:0,hp:c.stats.vitals[1].current};
    r.turns++;
    r.tried=c.now;
    if (g.key!==r.first) r.different=true;
  }
  // A runner can be taking damage outside the ordinary melee radius.
  // Track only losses on consecutive, stationary live sheets. A single
  // hit, a nearby spectator or an old attack warning cannot qualify.
  function checkFire(pose,health) {
    if (!combat.underAttack() || pose.cellResolved===false || !isOutdoorCell(pose.objCellId) ||
        m.recoveringSince!=null || !(health>0)) { incoming=undefined; return; }
    const max=c.stats.vitals[1].max;
    if (!incoming || incoming.max!==max || c.now<incoming.at || c.now-incoming.at>2000 ||
        pose.objCellId!==incoming.objCellId || !(distance(pose,incoming)<.5 && Math.abs(pose.z-incoming.z)<.3))
      incoming={...coord(pose),at:c.now,max,health};
    else {
      if (c.now>incoming.at && health<incoming.health) {
        incoming.previous=incoming.hit;
        incoming.hit=c.now;
      }
      incoming.health=health;
      incoming.at=c.now;
    }
  }
  const repeatedHits=()=>incoming?.at===c.now && incoming.previous<incoming.hit &&
    c.now-incoming.previous<=24000 && c.now-incoming.hit<=12000 && combat.underAttack();
  const heldUnderFire=()=>repeatedHits() &&
    live.some(p=>p.kind==="creature" && p.distance>12 && p.distance<=60 && isOutdoorCell(p.objCellId));
  function checkStep(pose,health,continuous) {
    checkFire(pose,health);
    const q=pinnedWalk;
    if (q) {
      if (!continuous || c.now<q.last || c.now-q.last>2000 || c.now-q.tried>120000 ||
          pose.cellResolved===false || pose.objCellId!==q.objCellId || !isOutdoorCell(pose.objCellId) ||
          !(distance(pose,q)<.5 && Math.abs(pose.z-q.z)<.3) || m.recoveringSince!=null ||
          m.lossAt!=null || combat.locked || q.max!==c.stats.vitals[1].max) pinnedWalk=undefined;
      else {
        if (q.quietHop && (pose.cellResolved!==true || q.hp>health || combat.underAttack() ||
            escape || !(distance(q.quietHop,pose)<.4) || m.pending)) delete q.quietHop;
        if (q.hp>health && combat.underAttack() && !(c.now-q.hit<4000)) {
          q.losses++;
          q.hit=c.now;
        }
        q.hp=health;
        q.last=c.now;
      }
    }
    if (trap) {
      if (!(c.now>=trap.last && c.now-trap.last<=2000 && c.now-trap.at<=120000 &&
          pose.cellResolved!==false && pose.objCellId===trap.objCellId && distance(pose,trap)<.5 &&
          Math.abs(pose.z-trap.z)<.3 && combat.underAttack() && m.recoveringSince==null)) trap=undefined;
      else trap.last=c.now;
    }
    const r=obstruction;
    if (!r) return;
    if (c.now<r.last || c.now-r.last>2000 || c.now-r.tried>120000 || pose.cellResolved===false ||
        pose.objCellId!==r.objCellId || !(distance(pose,r)<.5) || Math.abs(pose.z-r.z)>.3 ||
        escape || m.recoveringSince!=null) {
      obstruction=undefined;
      return;
    }
    if (health<r.hp) r.healthy=c.now;
    if (combat.locked || !combat.underAttack() || m.pending || rest) delete r.pressure;
    else r.pressure ??= c.now;
    r.hp=health;
    r.last=c.now;
  }
  // A pursuer can pin an ordinary scout without hurting the player.
  // Share the escape collision checks only after several failed steps
  // from the same feet. Do not manufacture a retreat or a danger mark.
  function pressedScout(pose,g) {
    const r=obstruction;
    // Brief gaps in pressure are common. Two distinct health losses
    // under attack during the same failed walk also justify a probe.
    // All heading, footing, burden, overhead and landing checks remain.
    const q=pinnedWalk;
    const intermittent=q?.different && q.last===c.now && q.attempts>=4 && q.losses>=2 &&
      c.now-q.hit<=15000 && c.now-q.at>=20000 && hp()>=.9 && stam()>=.75;
    return !!(r?.different && r.turns>=3 && r.last===c.now && c.now-r.at>=15000 &&
      (intermittent || c.now-r.pressure>=5000 && combat.underAttack()) &&
      c.now-r.tried<20000 && !escape && !combat.locked &&
      !rest && !shop && !m.pending && !practice.busy() && !armor.busy() &&
      hp()>=.8 && stam()>=.65 && ready() && !returns.length && !social.lootTask() &&
      fieldWalk(g) && g.moving && isOutdoorCell(pose.objCellId) && !g.relief &&
      !live.some(p=>["portal","door","shop","attune"].includes(p.kind) && p.distance<12) &&
      live.some(p=>p.kind==="creature" && isOutdoorCell(p.objCellId) && p.distance<=12));
  }
  function physicallyStuck(pose) {
    const r=obstruction;
    // A nearby opponent may have been blocking the walk. Give the
    // router a chance to try from these feet after the fight. One
    // allowance per obstruction, even if further kills are reported.
    if (r?.cleared && c.now-r.cleared.at<30000 &&
        (c.now-r.cleared.at<12000 || r.turns-r.cleared.turns<2)) return false;
    if (!r?.different || r.turns<4 || c.now-r.at<75000 || c.now-r.healthy<15000 ||
        c.now!==r.last || c.goal && !fieldWalk(c.goal) || !ready() || !h.RecallToLifestone ||
        escape || rest || shop || m.pending || practice.busy() || armor.busy() ||
        combat.locked || busyLoot() || returns.length || social.seeking() || social.lootTask() ||
        social.interested(committed) || m.discovery.outing || m.lossAt!=null || hp()<.92 || stam()<.75 ||
        study.hitAfter(c.now-15000,15000)) return false;
    // A completed emergency return can be followed by a different
    // obstruction far from home. Use that receipt once for a prolonged
    // quiet stop. A refusal or an unrelated wait grants nothing.
    if (blocked("recall")) {
      const home=m.sanctuary, last=lastRescue;
      if (!last || last.until!==m.cooldown.recall || last.at>r.at || c.now-r.at<120000 ||
          typeof h.RecallToLifestone!=="function" || h.has?.("RecallToLifestone")===false ||
          home?.at!==last.bound || home.objCellId!==last.cell || !isOutdoorCell(last.cell) ||
          !(distance(home,pose)>144) || m.danger[tile(home)]>c.now ||
          combat.underAttack() || live.some(p=>p.kind==="creature")) return false;
    }
    // A lone distant opponent can keep missing for minutes. Demand a
    // known manageable level, no close threat and a live ground check.
    let foes=0;
    for (const p of live) {
      if (p.kind==="portal" && p.distance<6) return false;
      if (p.kind!=="creature") continue;
      const lv=levelOf(p);
      if (++foes>1 || !(p.distance>12 && lv>0 && lv<=m.level) || isEnvCellId(p.objCellId) ||
          m.types[p.wcid]?.variable || model.beyondRecovery(lv)) return false;
    }
    if (!foes && combat.underAttack()) return false;
    return grounded(pose);
  }
  function grounded(pose) {
    const p=h.TryGetPlayerPoseLive?.();
    return p?.isOnGround===true && p.landblockId>>>16===pose.objCellId>>>16 &&
      Math.hypot(p.x-pose.x,p.y-pose.y,p.z-pose.z)<.25;
  }
  function trapped(pose) {
    const r=trap, home=m.sanctuary;
    return r?.blocked>=2 && r.last===c.now && c.now-r.at>=30000 && c.now-r.tried<15000 &&
      (r.heals>=2 || r.blocked>=3 && c.now-r.at>=60000 && c.pack().kitUses===0) &&
      home?.wcid && home.at>=0 && home.at<r.at && isOutdoorCell(home.objCellId) &&
      distance(home,pose)>144 && !(m.danger[tile(home)]>c.now) &&
      !blocked("recall") && typeof h.RecallToLifestone==="function" &&
      !combat.locked && !m.pending && !shop && !loading && !armor.busy() && !practice.busy() &&
      (!escape ? !c.goal : r.blocked>=3 && !escape.moved && (!c.goal || fieldWalk(c.goal))) &&
      combat.underAttack() && hp()>=.9 && stam()>=.4 &&
      !live.some(p=>p.kind==="portal" && p.distance<6) &&
      (live.some(p=>p.kind==="creature" && p.distance<12 && isOutdoorCell(p.objCellId)) ||
        r.ranged && heldUnderFire()) && grounded(pose);
  }
  // A spellcaster may stop between attacks. If several actual walks
  // and treatments at the same spot failed to free us, use a healthy
  // instant for one normal recall. This never grants a combat lock.
  function pinnedAfterCare(pose) {
    const r=pinnedWalk, home=m.sanctuary;
    return r?.different && r.last===c.now && c.now-r.at>=75000 && r.attempts>=4 &&
      r.losses>=2 && r.heals>=2 && c.now-r.hit<=90000 && c.now-r.tried<=60000 &&
      home?.wcid && home.at>=0 && home.at<r.at && isOutdoorCell(home.objCellId) &&
      distance(home,pose)>144 && !(m.danger[tile(home)]>c.now) &&
      !blocked("recall") && typeof h.RecallToLifestone==="function" && h.has?.("RecallToLifestone")!==false &&
      !escape && !combat.locked && !m.pending && !shop && !loading && !practice.busy() && !armor.busy() &&
      !busyLoot() && !returns.length && !social.lootTask() && !m.discovery.outing && !binding() &&
      (!c.goal || fieldWalk(c.goal)) && hp()>=.9 && stam()>=.5 &&
      !live.some(p=>p.kind==="portal" && p.distance<6) && grounded(pose);
  }
  function recallFromTrap(immobile) {
    const order={kind:"recall",key:"recall",reason:"blocked retreats",trapped:true,
      bound:m.sanctuary.at,attempts:immobile?.attempts ?? trap.blocked,heals:(immobile || trap).heals,
      ...(immobile ? {reason:"stationary care",losses:immobile.losses,ms:c.now-immobile.at} :
        trap.ranged && {ranged:true})};
    pinnedWalk=undefined;
    if (immobile && c.goal) c.finish("blocked","stationary care");
    if (escape) {
      order.inFlight=true;
      const stalled=!!escape.stalled;
      const pursuit=study.escaped(stalled ? false : undefined);
      escape=undefined;
      rest=true;
      c.finish(stalled?"blocked":"interrupted","blocked retreats");
      emit("retreat-end",{...(pursuit && {pursuit}),...(stalled && {blocked:true}),recalling:true});
    }
    trap=undefined;
    m.cooldown.recall=c.now+recallBackoff;
    return issue(order,()=>h.RecallToLifestone());
  }
  let surveyedAt;
  c.logout=playerLogout(c, ()=>{
    if (surveyedAt!=null && Date.now()-surveyedAt<1200)
      return live.filter(p=>p.kind==="creature" && p.distance<=12);
  }, ()=>{
    // Only a short retreat to a previously clear point from this life.
    // Do not open doors, use portals or pick a new exploration goal.
    const pose=h.snap.pose;
    if (!safe || c.now-safe.at>90000 || isEnvCellId(pose.objCellId)!==isEnvCellId(safe.objCellId) ||
        !(distance(pose,safe)>3 && distance(pose,safe)<=45) || m.danger[tile(safe)]>c.now ||
        live.some(p=>p.kind==="creature" && distance(p,safe)<=12)) return;
    const legs=route(graph,pose,safe);
    if (!legs?.length || legs.some(l=>l.portal || l.stitch)) return;
    const via=approach(h.s,pose,legs[0]);
    router.follow(via?.length?[...via,...legs]:legs);
  });
  // Forecast a finish only from this uninterrupted lock. A stale bar,
  // an incoming hit or a new neighbour ends the extra time immediately.
  function finishStop(locked,age) {
    const left=locked.targetHp, drop=fight.targetHp-left;
    const noBar=left===-1 && fight.targetHp===-1;
    if (age>=60000 || c.now>=fight.finishBy) return "deadline";
    if (fight.probe || m.lossAt!=null || m.pending) return "unresolved";
    if (hp()<.9) return "health";
    if (stam()<.45) return "stamina";
    if (live.some(p=>p.kind==="creature" && p.guid!==locked.guid && p.distance<12)) return "company";
    if (!noBar && !(left>0 && fight.low>0 && drop>0)) return "bar";
    const rise=!noBar && left>fight.low;
    if (rise) {
      // A tiny uptick after substantial progress can fit the original
      // forecast. Bound it by half an observed average strike and by the
      // new progress. Never move the low point or restart either clock.
      const landed=study.exchange(locked)?.landed;
      if (!(stam()>=.65 && c.lastPenalty>=0 && c.lastPenalty<=5 && c.lastPenalty===m.vitae &&
          fight.fallAt<=c.now && c.now-fight.fallAt<2500 && left<=.5*fight.finishLeft &&
          c.now+1.5*age*left/drop<=fight.finishBy && landed>0 &&
          2*landed*(left-fight.low)<=drop && 5*(left-fight.low)<=fight.finishLeft-left)) return "bar";
    }
    if (!noBar && !(fight.fallAt<=c.now && c.now-fight.fallAt<5000)) return "stale bar";
    const spending=stam()<.6;
    if (c.lastPenalty || noBar || fight.sustained || spending || rise) {
      const level=levelOf(locked);
      // A visible drop after the first forecast can bridge a slightly
      // longer interval between blows, only if the new estimate still
      // fits the original deadline. The finish clock is never restarted.
      const onPace=!noBar && left<fight.finishLeft && c.now+age*left/drop<=fight.finishBy;
      if (!(hp()>=.95)) return "health";
      if (!(level>0 && level<=m.level && level===levelOf(fight)) ||
          m.types[locked.wcid]?.variable || model.beyondRecovery(level)) return "level";
      if (c.lastPenalty && c.lastPenalty!==m.vitae) return "vitae";
      const stop=study.exchangeStop(locked,fight.start,"sustained",onPace);
      if (stop) return stop;
      if (rise && !fight.riseSeen) {
        fight.riseSeen=true;
        emit("fight-recheck",{left:Math.round(100*left),riseBp:Math.round(10000*(left-fight.low)),
          remainingMs:fight.finishBy-c.now});
      }
      if (spending) {
        if (!onPace || left>.25) return "pace";
        if (c.lastPenalty || m.vitae!==0) return "vitae";
        const reserve=study.finishReserve(locked,fight.start,left/drop);
        if (!(reserve>=.35)) return "reserve";
        if (!fight.budgeted) emit("fight-reserve",{ms:age,left:Math.round(100*left),
          stamina:Math.round(100*stam()),reserve:Math.floor(100*reserve)});
        fight.budgeted=true;
      }
      fight.sustained=true;
    } else {
      const stop=study.exchangeStop(locked,fight.start,"ordinary");
      if (stop) return stop;
    }
    if (!fight.finishBy) {
      // No estimate from a missing bar. Only allow one brief extension
      // while actual damage and replies continue. Never renew the clock.
      const remaining=noBar?null:age*left/drop;
      if (!noBar && !(remaining<=60000-age)) return "projection";
      const extra=Math.min(60000-age,noBar?10000:Math.max(4000,Math.ceil(remaining*1.5)));
      fight.finishBy=c.now+extra;
      if (!noBar) fight.finishLeft=left;
      emit("fight-progress",{ms:age,extra,...(noBar?{damageOnly:true}:
        {left:Math.round(100*left),expectedMs:Math.round(remaining)}),...(c.lastPenalty && {vitae:c.lastPenalty})});
    }
  }
  // Compare health across an immediate change of target in the same
  // close group. Only the interruption can be inferred from the loss.
  function lossOnSwitch(locked,surrounded,continuous,health,max) {
    const start=fight?.crowd;
    if (!start) return;
    if (!surrounded || !continuous || start.max!==max || c.now<fight.start ||
        c.now-fight.start>6000 || combat.kills!==lastKills) {
      delete fight.crowd;
      return;
    }
    if (locked.guid===fight.guid || fight.challenge || fight.repel ||
        !(locked.level>0 && locked.level<=1.2*m.level && hp()>=.52 && hp()<=.7)) return;
    const loss=start.hp-health;
    if (loss>=.32*max && live.some(p=>p.guid===fight.guid && p.wcid===fight.wcid &&
        nearbyFoe(p) && p.distance<=12)) return loss;
  }
  // A close attacker has already forced the encounter. After a real
  // evade, allow one short answer before using its level as a veto.
  // No approach, change of target or extension on reacquisition.
  let lastReply;
  function insideReply(pose,p,continuous) {
    const level=levelOf(p);
    if (!continuous || !p.wcid || !(level>Math.max(m.level+1,1.2*m.level) &&
        level<=trialCeiling(m.level) && p.distance<5 && p.at===c.now) ||
        !isEnvCellId(p.objCellId) || p.objCellId>>>16!==pose.objCellId>>>16 ||
        p.avoid || p.costly || p.uncertainPosition || m.types[p.wcid]?.variable ||
        !visits.sampling(pose) || company(p) || !combat.underAttack() ||
        lastReply && c.now-lastReply.at<(lastReply.guid===p.guid?60000:7000) ||
        !ready() || escape || rest || shop || m.pending || binding() || armor.busy() || practice.busy() ||
        c.lastPenalty!==0 || m.vitae!==0 || m.lossAt!=null ||
        m.recentDeaths?.some(t=>c.now-t<600000) || !(hp()>=.95 && stam()>=.8 && c.pack().kitUses>=6) ||
        !study.defendedOpening() || study.retreatCost(p,false,REVIEW_MS)) return;
    lastReply={guid:p.guid,at:c.now};
    return level;
  }
  function replyStop(pose,p,continuous) {
    if (!continuous || p.at!==c.now || p.uncertainPosition || p.avoid || p.costly ||
        levelOf(p)!==fight.reply || p.distance>=5 || !isEnvCellId(p.objCellId) ||
        p.objCellId>>>16!==pose.objCellId>>>16 || !visits.sampling(pose)) return "changed";
    if (company(p)) return "company";
    if (hp()<.85 || stam()<.55 || c.lastPenalty || m.lossAt!=null || m.pending) return "reserves";
    return study.replyStop(p,fight.start);
  }
  function losing(locked) {
    const age=c.now-fight.start;
    if (locked.targetHp>=0 && locked.targetHp<=1) {
      if (!(fight.targetHp>=0 && fight.targetHp<=1)) fight.targetHp=locked.targetHp;
      if (locked.targetHp<(fight.low ?? fight.targetHp)) {
        fight.low=locked.targetHp;
        fight.fallAt=c.now;
      }
    }
    if (age>35000) {
      fight.finishStop=finishStop(locked,age);
      return !!fight.finishStop;
    }
    const loss=fight.startHp-hp();
    const winning=locked.targetHp>=0 && fight.targetHp-locked.targetHp>Math.max(.1,loss);
    if (locked.level) return loss>=.32 && hp()<=.7 && !winning;
    if (loss>=.15 && !winning) return true;
    if (!fight.probe) return false;
    if (hp()<.8 || stam()<.55) return true;
    // Let an ID arrive before a crowd alone triggers retreat. A healthy
    // player visibly winning an unknown fight gets one more short window.
    if (winning && age<=16000) return false;
    if (winning) {
      // Repeating a failed retreat can leave the player standing in
      // reach. Keep only a productive, inexpensive defensive lock. The
      // ordinary 35-second limit and the other retreat rules still apply.
      if (!trap || trap.last!==c.now || trap.at>fight.start || c.lastPenalty || m.lossAt!=null ||
          m.pending || locked.distance>=5 || hp()<.9 || !combat.underAttack() ||
          !combat.recentAttacker(h.TryGetObjectName(locked.guid)) ||
          !(fight.fallAt<=c.now && c.now-fight.fallAt<5000) ||
          live.some(p=>p.kind==="creature" && p.guid!==locked.guid && p.distance<12) ||
          !study.inexpensiveDefence(locked,fight.start)) return true;
      if (!fight.cornered) {
        fight.cornered=true;
        emit("cornered-defence",{ms:age,left:Math.round(100*locked.targetHp)});
      }
      return false;
    }
    if (age>8000) return true;
    if (age<3000 || live.filter(p=>p.kind==="creature" && p.distance<12).length<=1) return false;
    // In close defence, a landed hit and a personal evade or resist
    // can justify using the rest of the original eight-second window.
    // Never authorize a new fight or borrow a past opponent's results.
    if (age>=8000 || c.lastPenalty || m.lossAt!=null || hp()<.9 || stam()<.6 ||
        locked.distance>=5 || !combat.underAttack() || study.exchangeStop(locked,fight.start) ||
        !combat.recentAttacker(h.TryGetObjectName(locked.guid))) return true;
    if (!fight.defending) {
      fight.defending=true;
      emit("defence-window",{ms:age});
    }
    return false;
  }
  // A successful sprint may leave one pursuer in reach while natural
  // recovery stalls. Track one uninterrupted stop. A fresh health loss
  // can restart ordinary flight without crediting a hit to any creature.
  function failedRest(pose,continuous) {
    const r=follower;
    if (!r) return false;
    const same=live.find(p=>p.guid===r.guid && p.wcid===r.wcid && nearbyFoe(p));
    if (!rest || escape || !continuous || c.now<r.last || c.now-r.last>2000 ||
        c.now-r.at>180000 || pose.cellResolved===false || !isOutdoorCell(pose.objCellId) ||
        distance(pose,r)>6 || Math.abs(pose.z-r.z)>2 || !same ||
        same.level!==r.level || live.some(p=>p!==same && nearbyFoe(p)) ||
        c.stats.vitals[1].max!==r.max || !r.caught && c.now-r.at>10000) {
      follower=undefined;
      return false;
    }
    r.last=c.now;
    if (same.distance<=10 && combat.underAttack() && combat.recentAttacker(h.TryGetObjectName(same.guid)))
      r.caught=true;
    if (!r.caught || same.distance>10 || !combat.underAttack() || combat.locked || m.pending ||
        shop || !ready() || busyLoot() || practice.busy() || armor.busy() || router.state==="WALK") {
      delete r.stop;
      return false;
    }
    const here=r.stop;
    if (!here || distance(pose,here)>1 || Math.abs(pose.z-here.z)>.5)
      r.stop={...coord(pose),at:c.now,high:hp()};
    else here.high=Math.max(here.high,hp());
    return c.now-r.stop.at>=12000 && r.stop.high-hp()>=.15 && hp()>=.52 && hp()<.85 &&
      stam()>=.55 && !c.goal && !h.GetBusyState() && !h.snap.castBusy &&
      study.hitAfter(c.now-1500,1500) && grounded(pose);
  }
  c.observe=({continuous=true,wall=Date.now()}={})=>{
    const pose=h.snap.pose;
    if (!continuous && c.goal?.streetDoor) delete c.goal.streetDoor;
    if (!continuous && c.goal?.courtWait) c.goal.courtWait.interrupted=true;
    if (!continuous && c.goal?.courtExit) c.goal.courtExit.interrupted=true;
    if (!hp()) return;
    condition();
    // An incoming attack can stay recent through the entire corpse
    // search. Charge the active kernel owner while preserving the
    // attack signal for all reactive decisions.
    const looting=kernel.action==="Loot" && !escape;
    const waited=!!preparing || practice.waiting();
    const treated=m.pending?.kind==="heal" || !!m.practice?.boost;
    rates.tick({continuous,wall,health:hp(),stamina:stam(),dead:m.lossAt!=null || m.recoveringSince!=null,
      combat:!looting && !!(kernel.action==="Combat" || combat.locked || combat.underAttack() || escape),loot:looting,
      supply:!!shop || c.goal?.kind==="shop" || !!m.pending?.provision || !!c.goal?.frontier?.supplier ||
        ["buy","sell","shop"].includes(m.pending?.kind),
      rest:!!rest || treated,treated,waited});
    if (careRetry && (c.now-careRetry.at>30000 || c.now<careRetry.at || hp()>=.52 || !combat.underAttack()))
      careRetry=undefined;
    const pressured=escape || combat.locked || combat.underAttack();
    earnings.mana(continuous,(!!rest || waited) && !pressured && !treated);
    const health=c.stats.vitals[1].current;
    if (pressured || isEnvCellId(pose.objCellId) || health<lastHealth) stableSince=undefined;
    else stableSince ??= c.now;
    // Distinguish walking with a small wound from being held at rest.
    // Time only continuous, untreated recovery on this patch of ground.
    if (!rest || stableSince==null || m.pending || treated || looting || waited || shop || c.goal ||
        !(hp()>=.8 && hp()<.9) || pose.cellResolved===false || router.state==="WALK")
      quietRest=undefined;
    else {
      const max=c.stats.vitals[1].max;
      if (!quietRest || quietRest.max!==max || c.now<quietRest.last || c.now-quietRest.last>1500 ||
          distance(pose,quietRest)>1.5) quietRest={...coord(pose),at:c.now,max,health};
      quietRest.last=c.now;
    }
    const sudden=continuous && c.now>previousSurvey && c.now-previousSurvey<=1500 &&
      viewMax===c.stats.vitals[1].max && viewHp<=viewMax && health<viewHp ? viewHp-health : 0;
    lastHealth=health;
    checkStep(pose,health,continuous);
    dry.observe(pose,pressured);
    passage.measure(pose,pressured);
    crossingsSeen.observe(pose,ready() && !m.pending && !escape && !combat.locked &&
      !combat.underAttack() && hp()>=.9 && stam()>=.75,continuous);
    if (m.recoveringSince!=null) {
      emit("respawn",{pose:coord(pose),duration:c.now-m.recoveringSince});
      m.recoveringSince=null;
      rest=true;
    }
    // Avoid an endless pull loop in a new area. This is a brief pause in
    // pursuit, never a claim about a creature's XP. Close defence still wins.
    if (streak && (m.lastXp!==streak.xp || c.now-streak.at>=120000)) streak=undefined;
    let cleared;
    if (combat.kills>lastKills) {
      const objective=c.goal?.objective && c.goal.guid===combat.lastKillGuid;
      const fallen=seen.get(combat.lastKillGuid),single=combat.kills===lastKills+1;
      if (single && fallen?.wcid && fallen.guid===lastLock && fallen.at<=c.now &&
          c.now-fallen.at<=2000 && isOutdoorCell(fallen.objCellId)) cleared=fallen.guid;
      if (cleared && obstruction?.different && !obstruction.cleared && obstruction.last===c.now &&
          distance(fallen,pose)<=12) {
        obstruction.cleared={at:c.now,turns:obstruction.turns};
        emit("field-clearance",{turns:obstruction.turns,stationary:c.now-obstruction.at});
      }
      model.kill(fallen,single,objective);
      const wcid=c.killed(combat.lastKillGuid);
      const expected=wcid && social.seeking(wcid) || objective;
      if (expected) expectedUntil=c.now+4000;
      if (expected || social.awaitingDrop() && (!reserveOnly || social.lootTask())) {
        // An unrelated open request should not keep every empty kill
        // waiting for the full delivery window. Preserve it for a known
        // source, an explicit hunt, or a corpse being processed.
        settleLootUntil=c.now+4000;
        checkLootUntil=expected?settleLootUntil:c.now+1500;
      }
      const count=streak && streak.wcid===wcid ? streak.count+1 : 1;
      const recentGain=m.metrics.lastXpMs!=null && c.now-m.metrics.lastXpMs<=2500;
      streak=wcid && !recentGain && combat.kills===lastKills+1 ? {wcid,count,xp:m.lastXp,at:c.now} : undefined;
    }
    if (pinned && (c.now>=pinned.until || isEnvCellId(pose.objCellId) ||
        distance(pose,pinned)>1.5 || !combat.underAttack())) pinned=undefined;
    const before=m.discovery.blocks?.count;
    survey(pose,continuous);
    losses.view(items,wall,!!shop,continuous,known);
    observePass(pose,continuous);
    viewWall=wall;
    viewHp=health;
    viewMax=c.stats.vitals[1].max;
    viewStamina=c.stats.vitals[3]?.current;
    viewCapacity=c.stats.vitals[3]?.max;
    viewLock=combat.locked;
    viewLeaving=!!escape;
    reviewReserve(pose);
    if (c.now-sessionStart>=90000)
      rates.costs.inventory(items,known,packRoom()?.freeItemSlots,continuous);
    fieldPlan.tick(pose,continuous,track,{health:hp(),stamina:stam(),vitae:c.lastPenalty,
      stock:stock.kitUses+(carriedHealth?1:0),newBlock:m.discovery.blocks?.count>before,
      unopposed:!escape && !rest && !combat.locked && !combat.underAttack(),
      threats:live.filter(p=>p.kind==="creature" && p.distance<48).length});
    surveyedAt=Date.now();
    if (follower && m.pending) delete follower.stop;
    reconcile();
    if (c.exiting) return;
    training.observe(items);
    if (m.pending && c.now-m.pending.sent<0) settle(false);
    const locked=live.find(p=>p.kind==="creature" && p.guid===combat.locked);
    const group=locked ? groupAt(locked) : 1;
    const surrounded=group>=3 && locked?.wcid && locked.distance<=12 && !escape && !m.pending &&
      !shop && combat.underAttack() && pose.cellResolved!==false && isOutdoorCell(pose.objCellId) &&
      isOutdoorCell(locked.objCellId) && live.filter(p=>nearbyFoe(p) && p.distance<=12).length>=3;
    const switchLoss=lossOnSwitch(locked,surrounded,continuous,health,viewMax);
    // Preserve the prior exchange's cost. A new lock alone cannot
    // identify the attacker or establish another failed fight.
    const observing=!binding() && !switchLoss;
    study.track(observing ? locked : undefined,group,observing && continuous && !escape &&
      !shop && !rest && !practice.busy() && !armor.busy() && !m.discovery.outing ? live : undefined);
    if (preparing && (locked || combat.underAttack() || isEnvCellId(pose.objCellId) ||
        live.some(p=>p.kind==="creature" && p.distance<30))) endPreparation("interrupted");
    if (combat.kills>lastKills) {
      closeGroup=undefined;
      lastKills=combat.kills;
      if (c.goal?.guid===combat.lastKillGuid) c.finish("success");
      fight=undefined;
    }
    if (seekStone(pose)) {
      if (loot) loot.deferNewCorpses=true;
      return;
    }
    // Losing the lock cannot buy another full trial on the same walk.
    // A confirmed kill above already ended the attempt successfully.
    if (fight?.challenge && c.goal?.challenge && c.goal.guid===fight.guid &&
        (locked?.guid!==fight.guid || locked.wcid!==fight.wcid)) c.finish("lost","challenge");
    interruptedScouts(locked);
    if (locked && (locked.guid!==lastLock || fight && fight.wcid!==locked.wcid)) {
      fight={...locked,start:c.now,startHp:hp(),probe:!levelOf(locked)};
      if (surrounded && health<=viewMax) fight.crowd={hp:health,max:viewMax};
      if (canRepel(locked)) {
        fight.repel=true;
        trap.countered=true;
        m.cooldown.repel=c.now+90000;
        emit("blocked-defence",{stops:trap.stops,heals:trap.heals,ms:c.now-trap.at});
      }
      if (sameChallenge(c.goal,locked)) {
        fight.challenge=c.goal.challenge;
        if (!fight.challenge.proven) m.cooldown.challenge=c.now+60000;
        if (fight.challenge.peerTrial) m.cooldown.peerTrial=c.now+REVIEW_MS;
      }
      if (!fight.challenge && !fight.repel) fight.reply=insideReply(pose,locked,continuous);
      if (fight.probe) m.cooldown.probe=c.now+120000;
      if (c.goal && c.goal.guid!==fight.guid) c.finish("contact");
      const opponentMax=study.measuredSize(locked);
      emit("field-lock",{wcid:locked.wcid,level:locked.level,estimate:locked.estimate,player:m.level,group,probe:fight.probe,
        ...(opponentMax && {opponentMax}),
        distance:locked.distance,attacking:combat.underAttack(),...(rest && {recovering:true}),
        ...(pinned && rest && (pinned.followed?{followed:true}:{cornered:true})),
        ...(fight.reply && {defensiveReply:true}),...(fight.challenge && {challenge:fight.challenge})});
    }
    lastLock=locked?.guid;
    if (!locked) fight=undefined;
    if (fight) fight.probe=!levelOf(locked);
    const trial=fight?.challenge && c.now-fight.start>20000;
    const cost=trial && !c.lastPenalty && m.lossAt==null && !m.pending ?
      study.trialCost(locked,fight.start) : undefined;
    const failed=fight?.challenge && (stopChallenge(fight,locked,hp(),stam(),c.now-fight.start,
      study.exchange(locked),company(locked),cost) || fight.challenge.recovery &&
      (fight.challenge.recovery!==readPenalty() || fight.challenge.mode!==fightingStyle() ||
       losing(locked)) && "recovery");
    if (!failed && trial && fight.trialUntil && !fight.loggedTrial) {
      fight.loggedTrial=true;
      emit("trial-progress",{ms:c.now-fight.start,limit:fight.trialUntil,
        cost:Math.round(cost*1000),...(locked.targetHp>=0 && {left:Math.round(100*locked.targetHp)})});
    }
    const threat=live.find(p=>p.kind==="creature" && p.distance<=10);
    if (trap?.stops && (threat?.guid!==trap.foe || threat.wcid!==trap.type ||
        !(threat.distance<3) || live.some(q=>q.kind==="creature" && q.guid!==threat.guid && q.distance<=12)))
      trap.stops=0;
    const stand=fight ? holdingBlocker(locked) : !!threat && canRepel(threat);
    const stopReply=fight?.reply && replyStop(pose,locked,continuous);
    const risk=fight && (fight.repel ? !stand : fight.challenge ? failed : fight.reply ? stopReply :
      levelOf(locked)>Math.max(m.level+1,1.2*m.level) || losing(locked));
    // A distant attacker can undo each treatment before the next one.
    // Leave while mobile instead of spending the whole pack in place.
    if (recovery && (escape || combat.locked || c.now<recovery.at || c.now-recovery.at>30000 ||
        recovery.max!==c.stats.vitals[1].max || isEnvCellId(pose.objCellId) || distance(recovery,pose)>2))
      recovery=undefined;
    const exposedCare=recovery && !m.pending && !shop && hp()<.8 && recovery.hp-hp()>=.2 &&
      study.hitAfter(recovery.at);
    // A large heal can hide the cost of the exchange. Use the recovered
    // health to withdraw while still under fire in a mixed group. There
    // is no basis for blaming a particular creature for this pressure.
    const crowdedCare=recovery?.underFire && c.now-recovery.at<=1500 && !m.pending && !shop &&
      combat.underAttack() && hard.some(outmatches) && live.filter(nearbyFoe).length>=3;
    // A lost lock can leave us standing in reach of an opponent we
    // cannot re-engage. A fresh hit with neither treatment nor a fight
    // in progress is grounds to move before reaching half health.
    const unprotected=threat && !combat.locked && !m.pending && !shop && combat.underAttack() &&
      hp()<=.7 && !isEnvCellId(pose.objCellId) && depleted() && exposedWhileWeak(threat) &&
      study.hitAfter(c.now-3000);
    const caught=failedRest(pose,continuous);
    const outmatched=!risk && besideLock(pose,locked) ? "beside" : overmatched(pose,cleared,sudden);
    const areaRisk=outmatched || switchLoss;
    if (!escape && !stand && (risk || exposedCare || crowdedCare || unprotected || caught || areaRisk || ((hp()<.52 || stam()<.2) && (threat || combat.underAttack())) ||
        (threat && levelOf(threat)>1.2*m.level && !sameChallenge(fight,threat) &&
          !(fight?.reply && fight.guid===threat.guid && fight.wcid===threat.wcid) &&
          threat.distance<6 && combat.underAttack()))) {
      const local=!!(fight && c.now-fight.start>35000 && hp()>=.9 && stam()>=.7 &&
        !isEnvCellId(pose.objCellId) && study.harmlessTimeout(locked));
      warn(exposedCare || crowdedCare || caught || areaRisk ? pose : fight || threat,local);
      recovery=undefined;
      const timeout=risk && !fight.challenge && !fight.probe && c.now-fight.start>35000 &&
        isEnvCellId(pose.objCellId) && !m.pending && stam()>=.7 &&
        !live.some(p=>p.kind==="creature" && p.distance<=24 && levelOf(p)>1.2*m.level);
      const reply=!areaRisk && (stopReply==="contact" || stopReply==="progress" || stopReply==="duration");
      visits.caution(false,areaRisk ? undefined : locked || threat,
        timeout || reply ? study.lockCost(locked,fight.start) : undefined,reply);
      model.caution();
      pinned=undefined;
      escape={until:c.now+15000,from:coord(pose),foe:areaRisk?undefined:(fight || threat)?.guid,crowdedCare};
      if (outmatched?.loss) escape.wound=outmatched.loss;
      if (isOutdoorCell(pose.objCellId) && pose.cellResolved!==false) {
        if (typeof h.s?.entityIsProjectile==="function")
          escape.launches={before:launchCount(h.s),active:recentFlights(h.s)?.length || 0,checks:0};
        const close=live.filter(p=>nearbyFoe(p) && p.wcid && p.distance<=12 &&
          levelOf(p)>Math.max(m.level+1,1.2*m.level)).slice(0,6);
        escape.run={point:escape.from,at:c.now,range:0,low:health,high:health,loss:0,held:0,
          max:c.stats.vitals[1].max,close:close.map(p=>[p.guid,p.wcid])};
      }
      // A fresh kit can have started between two retreats. Retain the
      // original issue context while tracking the active pursuit.
      const careInProgress=m.pending;
      if (careInProgress?.kind==="heal" && careInProgress.kit && careInProgress.vital===1 &&
          !careInProgress.retreat && careInProgress.treatment?.urgent && combat.underAttack() &&
          c.now>=careInProgress.sent && c.now-careInProgress.sent<=1500)
        careInProgress.flightOverlap=true;
      provision.finish("danger");
      // A quiet tick after one sprint can be shorter than the time it
      // takes a pursuer to catch us. Track only actors actually close
      // at the start. Do not treat a new sighting as the same pursuit.
      // Also protect a second stop after a large fresh hit erased
      // much of a treatment. Keep critical health free to seek care.
      escape.exposedStop=!!exposedCare && hp()>=.6 && pose.cellResolved!==false;
      escape.recaught=caught;
      if ((depleted() || escape.exposedStop || caught) && hp()<.8 && isOutdoorCell(pose.objCellId))
        escape.near=live.filter(p=>p.kind==="creature" && p.wcid &&
          (p.distance<=12 || p.guid===escape.foe)).slice(0,6).map(p=>[p.guid,p.wcid]);
      const exchange=locked && study.exchange(locked,!!fight?.finishStop);
      if (exchange && (exchange.ms>=35000 || hp()<.52) &&
          Number.isFinite(locked.targetHp) && locked.targetHp>=0 && locked.targetHp<=1) {
        exchange.left=Math.round(locked.targetHp*100);
        if (fight?.fallAt<=c.now) exchange.barMs=c.now-fight.fallAt;
      }
      if (exchange && fight?.finishStop) {
        exchange.stop=fight.finishStop;
        if (fight.finishStop==="bar" && locked.targetHp>fight.low)
          exchange.riseBp=Math.round(10000*(locked.targetHp-fight.low));
        if (fight.fallAt<=c.now) exchange.barMs=c.now-fight.fallAt;
        if (fight.finishBy) exchange.remainingMs=Math.max(0,fight.finishBy-c.now);
      }
      fieldPlan.loss();
      const cause=switchLoss?"switch":failed?"challenge":stopReply?"defence":risk ?
        (levelOf(locked)>Math.max(m.level+1,1.2*m.level)?"level":"exchange") :
        exposedCare?"treatment":crowdedCare?"crowd":unprotected?"unprotected":caught?"caught":outmatched?"outmatched":
        hp()<.52?"health":stam()<.2?"stamina":"stronger attacker";
      const nearby=live.filter(nearbyFoe);
      if (escape.run && nearby.length===1 && threat?.wcid && threat.guid===escape.foe &&
          threat===nearby[0] && threat.level>0 && !m.types[threat.wcid]?.variable)
        escape.single={guid:threat.guid,wcid:threat.wcid,level:threat.level};
      follower=undefined;
      // A health update can precede the first lock. Preserve its timing
      // separately, without charging the new opponent for that damage.
      let opening;
      if (cause==="level" && fight?.start===c.now) {
        const {incoming,lastDrop}=study.lastExchange();
        const trial=range();
        opening={company:company(locked),incoming,lastDrop,
          ...(trial && {limit:trial.limit,assess:canAssess(trial,locked.wcid,levelOf(locked))})};
      }
      emit("retreat",{hp:hp(),stamina:stam(),probe:!!fight?.probe,cause,...(opening && {opening}),
        nearby:nearby.length,unknown:nearby.filter(p=>!levelOf(p)).length,
        higher:nearby.filter(p=>levelOf(p)>1.2*m.level).length,
        estimated:nearby.filter(p=>!p.level && p.estimate>0).length,
        ...(exposedCare && {exposedCare:true}),
        ...(unprotected && {unprotected:true}),
        ...(outmatched && {overmatched:true,...(outmatched==="after win" && {afterWin:true})}),
        ...(outmatched==="closing" && {closing:true}),
        ...(outmatched==="beside" && {beside:true}),
        ...(outmatched?.converging && {converging:outmatched.converging}),
        ...(outmatched?.lostSpace && {lostSpace:outmatched.lostSpace}),
        ...(escape.wound && {wound:escape.wound}),
        ...(switchLoss && {loss:switchLoss}),
        ...(crowdedCare && {crowdedCare:true}),
        ...(failed && {challenge:failed}),...(stopReply && {replyStop:stopReply}),
        ...(local && {local:true}),...(exchange && {exchange})});
      study.finish("retreats");
      practice.abort("retreat");
      c.finish("retreat");
      // An ordinary pause keeps the chase lock. Let the combat loop
      // release a live chase on retreat while preserving pending kills.
      if (!locked || !combat.yieldForRetreat?.(locked.guid)) combat.disengage();
      closeShop("pressure");
      fight=undefined;
    }
    // A distant attacker can keep shooting while a corpse approach owns
    // movement. Require an actual stall plus a fresh loss of health or
    // sustained pressure beyond the attacker's brief grace period.
    const attacked=combat.underAttack();
    if (hopLanding && (!attacked || isEnvCellId(pose.objCellId) || distance(hopLanding,pose)>1.5 ||
        c.now<hopLanding.at || c.now-hopLanding.at>30000 ||
        hopLanding.long && (pose.cellResolved===false || c.now-hopLanding.last>2000 ||
          c.now<hopLanding.last || Math.abs(hopLanding.z-pose.z)>.5) ||
        !live.some(p=>p.kind==="creature" && p.guid===hopLanding.foe && p.wcid===hopLanding.wcid &&
          p.distance<=12))) hopLanding=undefined;
    if (hopLanding?.long) hopLanding.last=c.now;
    if (!attacked || combat.locked || m.pending || loot?.pendingItem || loot?.reservePickup ||
        !loot?.enabled || !["APPROACH","OPEN","LOOT"].includes(loot.state)) lootHold=undefined;
    else if (!lootHold || distance(pose,lootHold)>1.5 || c.now-lootHold.last>2500)
      lootHold={...coord(pose),at:c.now,last:c.now,hp:hp()};
    else lootHold.last=c.now;
    const stalled=!!lootHold && (c.now-lootHold.at>=12000 || c.now-lootHold.at>=4000 && hp()<lootHold.hp);
    const pressure=!!threat && attacked || stalled;
    // Never cancel a recovery walk over and over for a threat that the
    // player cannot engage. Urgent care, flight and live defence still win.
    if (kernel.unwedge?.active?.()) {
      if (stalled || escape && (threat || attacked) ||
          pressure && (combat.locked || hp()<.8 || stam()<.45 || allowed(threat)))
        kernel.unwedge.cancel?.("nearby threat");
      else if (physicallyStuck(pose)) kernel.unwedge.cancel?.("no displacement");
      else if (c.goal && optionalWalk(c.goal) && !blocked("recall") &&
          typeof h.RecallToLifestone==="function" && crossingsSeen.stranded())
        kernel.unwedge.cancel?.("repeated blocked walks");
    }
    if (escape && c.goal?.refuge && !clearSpot(c.goal)) {
      refuges.delete(tile(c.goal));
      c.finish("unsafe");
    }
    const sheltered=escape && isEnvCellId(pose.objCellId) && !combat.underAttack() &&
      clearSpot(pose) && (c.goal?.refuge && distance(pose,c.goal)<3 || !c.goal && distance(escape.from,pose)>3);
    const pursued=escape && !isEnvCellId(pose.objCellId) && live.some(p=>p.kind==="creature" &&
      (p.distance<=12 || p.guid===escape.foe && p.distance<24 || escape.crowdedCare && outmatches(p)));
    if (escape && (isEnvCellId(pose.objCellId) || distance(escape.from,pose)>1.5)) escape.moved=true;
    const trailing=escape?.near?.length && isOutdoorCell(pose.objCellId) &&
      live.some(p=>p.kind==="creature" && p.distance<36 &&
        escape.near.some(([id,type])=>p.guid===id && p.wcid===type));
    const separate=trailing && escape.moved && !escape.stalled && !attacked && !threat &&
      !combat.locked && !m.pending && hp()<.8 && stam()>=.55 &&
      (depleted() || (escape.exposedStop || escape.recaught) && hp()>=.6 && pose.cellResolved!==false) &&
      distance(escape.from,pose)>30;
    if (separate && !escape.extended && c.now<=escape.until) {
      escape.extended=true;
      escape.until+=12000;
      emit("retreat-clearance",{hp:hp(),stamina:stam(),...(escape.exposedStop && {afterCare:true}),
        ...(escape.recaught && {recaught:true})});
    }
    if (escape?.run) running(pose,continuous,health,attacked && pursued);
    const finished=escape?.finishWalk && (escape.finishWalk!==c.goal || router.state!=="WALK" ||
      !escape.run || escape.stalled || combat.locked || stam()<.4 ||
      !m.pending && c.now-escape.run.lastStride>=1500 || exposed(pose,c.goal,live) ||
      crossesOpening(pose,c.goal,openings));
    if (escape && (finished || sheltered || c.now>escape.until ||
        distance(escape.from,pose)>30 && !pursued && !attacked && !separate)) {
      // A timeout alone says nothing about whether a walk was attempted.
      // Require both stalled detours, no progress and continuing pressure.
      const ranged=heldUnderFire();
      const failedTurn=ranged && c.goal?.detours>=2 && anchor && c.now-anchor.at-healingDelay(m.pending)>=1500 &&
        distance(anchor,pose)<.5 && router.state==="WALK";
      const blockedWalk=(escape.stalled || failedTurn) && !escape.moved && (pursued || ranged) && attacked;
      if (blockedWalk && pose.cellResolved!==false && isOutdoorCell(pose.objCellId)) {
        trap ??= {...coord(pose),at:c.now,last:c.now,blocked:0,heals:0};
        if (ranged) trap.ranged=true;
        trap.blocked++;
        trap.tried=c.now;
        if (threat?.wcid && threat.guid===escape.foe && threat.distance<3 && isOutdoorCell(threat.objCellId) &&
            combat.recentAttacker(h.TryGetObjectName(threat.guid)) &&
            !live.some(q=>q.kind==="creature" && q.guid!==threat.guid && q.distance<=12)) {
          trap.stops=(trap.foe===threat.guid && trap.type===threat.wcid ? trap.stops : 0)+1;
          trap.foe=threat.guid;
          trap.type=threat.wcid;
        } else trap.stops=0;
      }
      // Successful movement can still leave a pursuer in reach. Require
      // real separation from the start and a continuing local threat.
      const followed=!!(pursued && attacked && threat && distance(escape.from,pose)>30);
      if (blockedWalk || followed)
        pinned={...coord(pose),at:c.now,until:c.now+30000,followed};
      const hop=escape.hop;
      // A sent jump is not evidence of movement. A later obstruction
      // under continuous pursuit gets one fresh clearance check only
      // after the player actually reached a different patch of ground.
      const moved=hop && distance(hop,pose);
      if (hop && !hop.retry && attacked && pursued && threat?.wcid && threat.guid===escape.foe &&
          pose.cellResolved!==false && c.now>=hop.at && c.now-hop.at<=15000 && moved>=4) {
        // A run can continue after the hop. If caught again farther
        // away, require a grounded stop and an entire new failed escape.
        const dz=Math.abs(hop.z-pose.z),long=moved>12;
        if (long ? moved<=30 && dz<=Math.min(12,.6*moved) && grounded(pose) : dz<=2.5)
          hopLanding={...coord(pose),at:c.now,sent:hop.at,foe:threat.guid,wcid:threat.wcid,
            ...(long && {long:true,last:c.now})};
      }
      const pursuit=study.escaped(sheltered || !pursued && !attacked && !threat && !trailing && escape.moved ? true :
        blockedWalk || followed || attacked && pursued ? false : undefined);
      const summary=c.flightSummary();
      if (escape.single && escape.run && !blockedWalk && !sheltered && escape.run.range>30 &&
          !escape.recaught && live.some(p=>p.guid===escape.single.guid && p.wcid===escape.single.wcid &&
            nearbyFoe(p) && p.distance<36))
        follower={...coord(pose),...escape.single,at:c.now,last:c.now,max:escape.run.max};
      escape=undefined; rest=true;
      // A pursuer can fire again after the last nearby actor disappears.
      // A scroll can hold a stationary reader for nine seconds.
      studyAfter=Math.max(studyAfter,c.now+20000);
      c.finish(blockedWalk?"blocked":"withdrawn");
      emit("retreat-end",{...summary,...(pursuit && {pursuit}),
        ...(blockedWalk?{blocked:true}:followed?{followed:true}:{}),
        ...(blockedWalk && ranged && {ranged:true}),
        ...(hop && {afterHop:Math.round(moved*10)/10})});
    }
    if (!threat && !combat.underAttack() && !escape && !c.goal?.challenge && !fight?.challenge &&
        hp()>.85 && (!safe || distance(safe,pose)>14))
      safe={...coord(pose),at:c.now};
    if (!escape && isEnvCellId(pose.objCellId) && hp()>.85 && !combat.underAttack() && clearSpot(pose)) {
      const key=tile(pose);
      refuges.delete(key);
      refuges.set(key,{...coord(pose),at:c.now});
      if (refuges.size>32) refuges.delete(refuges.keys().next().value);
    }
    if (rest && hp()>=.9 && stam()>=.75) { rest=false; pinned=undefined; }
    if (rest && !pinned && !escape && !shop && !m.pending && !combat.locked && !combat.underAttack() &&
        !c.lastPenalty && m.lossAt==null && isEnvCellId(pose.objCellId) && hp()>=.95 && stam()>=.6 &&
        !m.recentDeaths?.some(t=>c.now-t<600000) && c.pack().kitUses>=6 && clearSpot(pose) &&
        !live.some(p=>p.kind==="creature" && (p.distance<24 ||
          p.distance<36 && (!levelOf(p) || hazardous(p)))) &&
        visits.resumeHunt()) rest=false;
    if (!escape && !combat.locked && (hp()<.7 || stam()<.35)) rest=true;
    // A free observation can confirm a promising area between decisions.
    // Finish only the search preference, never cancel a movement or fight.
    if (m.discovery?.outing?.edge?.kills>=3 && !escape && !rest && !m.pending && !combat.locked &&
        !combat.underAttack() && hp()>=.92 && stam()>=.75 && c.pack().kitUses>=6 && clearSpot(pose) &&
        !live.some(p=>p.kind==="creature" && p.distance<48)) model.settleGround();
    if (loot) {
      const {free}=c.pack();
      reserveOnly=Number.isFinite(free) && !roomForDrops(free);
      loot.deferNewCorpses=!!(pressure || escape || rest || m.pending || armor.busy() || practice.busy() || !ready() || !(free>3));
      if ((pressure || escape) && !loot.pendingItem && !loot.reservePickup &&
          ["APPROACH","OPEN","LOOT"].includes(loot.state)) {
        const state=loot.yieldForRetreat?.(kernel.action==="Loot" && !combat.locked);
        if (state) emit("loot-yield",{state,...(stalled && {stalledMs:c.now-lootHold.at})});
      }
    }
  };

  // A moderate wound can leave a traveller below the ordinary
  // exploration threshold for minutes. At a quiet break compare one
  // known charge against the time already lost and the urgent reserve.
  function approachCare(mode) {
    const pose=h.snap.pose;
    if (mode!==1 || !(hp()>=.95 && stam()>=.55 && stam()<.8 && c.lastPenalty===0 && m.vitae===0 &&
        c.pack().kitUses>=6 && pose?.cellResolved===true && isOutdoorCell(pose.objCellId) &&
        c.now-quietSince>=10000) || rest || m.pending || m.lossAt!=null || m.recoveringSince!=null ||
        m.recentDeaths?.some(t=>c.now-t<120000) || blocked("travelCare") || !h.UseObject ||
        c.goal?.retreat || c.goal?.streetStep || !safeToReplenish() || !grounded(pose) ||
        live.some(p=>p.kind==="portal") ||
        h.GetBusyState() || h.snap.castBusy || readPenalty()!==0) return;
    const idle=router.state==="IDLE" || router.state==="DONE";
    const r=visits.approachRecovery(pose,track,model.eligibleOpening,c.stats.vitals[3],idle);
    if (!r) return;
    const choice=!r.waiting && care.travelDose(known,r.need,r.ms,supplyTarget/2,item=>!blocked("heal:"+item.guid));
    if (choice) return {...choice,approach:r.spent,restMs:r.ms};
    if (r.wait()) return {wait:true};
  }
  // At the end of a long approach a small wound can cost the entire
  // walk. A fresh sighting justifies checking a spare charge without
  // waiting to measure recovery. Always recheck before entry.
  function entranceCare() {
    const key=visits.searchKey(),pose=h.snap.pose;
    if (!key || m.vitae!==0 || c.lastPenalty!==0 || rest || m.pending || stam()<=.8 ||
        blocked("portal") || !visits.surveyReady(key) || readPenalty()!==0 ||
        !grounded(pose) || study.hitAfter(c.now-10000,10000)) return false;
    const p=live.find(o=>o.kind==="portal" && objectKey(o)===key);
    return !!(p && p.distance<=48 && visits.approached(p,key) && markerVisible(p.guid,p.flags,true) &&
      c.portalBook.contactEvidence(p,key,m.portalFacts?.[key])===true && model.canTryPortal(p,key) &&
      !live.some(o=>o.kind==="creature" && distance(o,p)<24) && !exposed(pose,p,live));
  }
  function travelCare(mode) {
    if (mode!==1 || !(hp()>=.8 && hp()<=travelHealth && stam()>=.8) || c.goal) return;
    const minor=hp()>=.9;
    const delay=minor?10000:rest?20000:45000;
    if (!(c.now-stableSince>=delay && c.now-quietSince>=(minor?5000:10000) &&
          (minor || c.now-m.metrics.lastXpMs>=(rest?delay:60000))) ||
        m.lossAt!=null || m.recoveringSince!=null || m.recentDeaths?.some(at=>c.now-at<120000) ||
        blocked("travelCare") || !isOutdoorCell(h.snap.pose.objCellId) || h.snap.pose.cellResolved===false ||
        router.state==="PORTAL" || !safeToReplenish() || social.seeking() ||
        !h.UseItemOnTarget || !h.GetPlayerId?.()) return;
    let recovery;
    if (minor && !entranceCare()) {
      const pose=h.snap.pose;
      if (rest || m.pending || c.lastPenalty || m.vitae || readPenalty()!==0 ||
          c.pack().kitUses<6 || !(c.now-quietSince>=10000) || !grounded(pose) ||
          study.hitAfter(c.now-10000,10000) || m.danger[tile(pose)]>c.now ||
          live.some(p=>p.kind==="portal") || h.GetBusyState() || h.snap.castBusy) return;
      recovery=visits.approachRecovery(pose,track,model.eligibleOpening,c.stats.vitals[1],false,travelHealth);
      if (!recovery) return;
    }
    const r=c.measuredReserve();
    // One use costs at most one expected success and half a health
    // pool under the reserve model. Keep the emergency margin intact.
    if (!(r?.charges>=r.successes && r.successes>=13 && r.pools>=3.5)) return;
    const pool=c.stats.vitals[1];
    const best=care.choose(known,1,false,row=>row.targetedKit && !blocked("heal:"+row.guid));
    const q=best?.q;
    const goal=minor?Math.floor(travelHealth*pool.max)+1:travelHealth*pool.max;
    if (!(q?.n>=1 && q.reliability>=.8 && q.power>=goal-pool.current &&
        q.ms>0 && q.ms<=(minor ? .2 : .1)*(c.now-stableSince))) return;
    if (recovery) return recovery.ms>=10*q.ms ? {...best,walkingKit:recovery.spent,restMs:recovery.ms} : undefined;
    if (minor) return {...best,entranceCare:true};
    if (rest) {
      if (!quietRest || quietRest.last!==c.now || c.now-quietRest.at<delay) return;
      // Give natural healing the next point for free and assume one
      // more than the measured gain. Skip a nearly complete recovery.
      const remaining=Math.ceil(.9*pool.max)-pool.current-1;
      const ms=remaining*(c.now-quietRest.at)/(pool.current-quietRest.health+1);
      if (!(ms>Math.max(delay,10*q.ms))) return;
      return {...best,restMs:Math.round(ms)};
    }
    return best;
  }
  // A pursuer can catch the player again between two treatments.
  // With ample reserves bring one charge forward after a dangerous
  // blow from the same pursuer, or a rapid loss under group pressure.
  function pursuitCare() {
    if (!escape || escape.treatedEarly || !combat.underAttack() || combat.locked ||
        !(hp()>=.6 && hp()<.8 && stam()>=.5) || !h.UseItemOnTarget || !h.GetPlayerId?.()) return;
    const p=live.find(q=>q.kind==="creature" && q.guid===escape.foe && q.distance<=12);
    const crowd=study.rapidLoss() && live.filter(q=>q.kind==="creature" &&
      q.at===c.now && q.resolvedNear && !q.uncertainPosition).length>=3;
    if (!crowd && (!p || !study.repeatThreat(p) || groupAt(p)!==1)) return;
    const r=c.measuredReserve();
    if (!(r?.charges>=r.successes && r.successes>=13 && r.pools>=3.5)) return;
    const best=care.choose(known,1,true,row=>row.targetedKit && !blocked("heal:"+row.guid));
    const q=best?.q;
    if (q?.n>=3 && q.reliability>=.7 && q.ms>0 && q.ms<=2500 &&
        q.power>=.8*c.stats.vitals[1].max-c.stats.vitals[1].current) return {...best,pursuit:true,crowd};
  }
  function supply(extra,early=false) {
    const vital=extra?.approach ? 3 : (extra || hp()<.8)?1:stam()<.45?3:null;
    if (!vital) return false;
    const urgent=!!(escape || combat.underAttack() || study.hitAfter(c.now-4000,4000) ||
      (vital===1?hp()<.5:stam()<.2));
    function use(row,retry=false,count=1,forKit=false,change) {
      const kit=row.targetedKit, key="heal:"+row.guid, slot=forKit?3:vital;
      const again=retry && {retry:true,retryUntil:careRetry.until};
      if (retry) m.cooldown.flightRetry=careRetry.until;
      if (slot===1) careRetry=undefined;
      if (slot===1 && escape) {
        delete escape.spent;
        if (early) escape.advanced=true;
      }
      issue({kind:"heal",key,item:row.guid,kit,vital:slot,before:c.stats.vitals[slot].current,
        ...(change && {afterSpend:{type:change.type,wait:change.wait,early}}),
        ...(forKit && {forKit:true}),
        ...(extra?.approach ? {approachCare:true} : extra?.pursuit ? {pursuitCare:true,...(extra.crowd && {groupLoss:true})} :
          extra && {travelCare:true,stableMs:c.now-stableSince,...(extra.entranceCare && {entranceCare:true})}),
        ...(extra?.restMs && {restMs:extra.restMs}),
        treatment:care.begin(row,urgent,count),
        ...(escape && {retreat:true}),...(kit && {toolWcid:row.wcid}),...again,
        count:kit?row.charges:row.stackSize},()=>kit?h.UseItemOnTarget(row.guid,h.GetPlayerId()):h.UseObject(row.guid));
      return true;
    }
    if (extra) {
      extra.walkingKit?.();
      if (extra.approach) {
        extra.approach();
        if (c.goal) c.goal.moving=false;
      }
      if (extra.pursuit) escape.treatedEarly=true;
      else m.cooldown.travelCare=c.now+300000;
      return use(extra.row,false,extra.count);
    }
    const allowed=row=>!blocked("heal:"+row.guid) && (!row.targetedKit || stam()>=.1);
    if (vital===1 && escape?.spent && combat.underAttack() && !combat.locked) {
      const other=care.replacement(escape.spent,known,allowed,early);
      if (other) return use(other.row,false,other.count,false,escape.spent);
    }
    if (early) return false;
    const best=care.choose(known,vital,urgent,allowed);
    if (best) return use(best.row,false,best.count);
    // At a quiet stop, a drink can make an otherwise usable health
    // tool available again. Record only the stamina action. The next
    // survey must independently establish that healing is possible.
    if (vital===1 && !urgent && !combat.locked && stam()<.1 && clearSpot(h.snap.pose) &&
        care.choose(known,1,false,r=>r.targetedKit && !blocked("heal:"+r.guid))) {
      const pool=c.stats.vitals[3];
      const drink=care.choose(known,3,false,r=>!r.targetedKit && !blocked("heal:"+r.guid) &&
        pool.current+r.boost>=.1*pool.max);
      if (drink) return use(drink.row,false,drink.count,true);
    }
    if (careRetry && escape && vital===1 && hp()<.52 && stam()>=.1 && combat.underAttack() &&
        c.now-careRetry.at>=3000 && c.now-careRetry.at<=30000 && !blocked("flightRetry") &&
        m.cooldown["heal:"+careRetry.item]===careRetry.until) {
      const row=known.get(careRetry.item);
      if (sameKit(row,careRetry.wcid,careRetry.charges)) return use(row,true);
    }
    return false;
  }
  function closeShop(reason) {
    if (!shop) return;
    marketStudy(m.vendors[shop.key],shop.stats,c.now,shop.ordinary);
    provision.finish("market");
    if (shop.resupply && !shop.stats.orders && !shop.stats.supplies &&
        (reason==="timeout" || reason==="closed")) allowAlternative(shop.key);
    emit("shop-survey",{reason,...shop.stats,extra:shop.extra.size});
    shop=undefined;
  }
  function market() {
    const {guid,key,until,extra,stats}=shop;
    const v=h.TryGetVendorState(guid);
    if (c.now<until && v?.vendorGuid===guid && live.some(p=>p.guid===guid && p.kind==="shop" &&
        p.distance<5 && safeEnquiry(p))) {
      const offers=new Map();
      let candidate, priority=0, awaitingKit=false, sample, singles=0,hints=0,written=0,components=0;
      for (const item of v.items) {
        const id=item.itemGuid;
        if (!id || !item.wcid || item.stackSize!==1 || !(item.value>0)) continue;
        singles++;
        // Keep storage and spell preparation separate from supply quotes.
        if (item.packSlot) continue;
        if (item.itemType===0x2000) written++;
        if (item.itemType===0x1000 && !item.packSlot) components++;
        const flags=h.TryGetObjectDescFlags(id);
        const kit=flags&0x10000 || m.kitTypes.includes(item.wcid);
        const hinted=kit || flags&supplyFlags || item.itemType===32 || item.itemType===128;
        if (hinted) hints++;
        // Stock listings can lack the flags of a carried item. While
        // short on supplies, use otherwise idle appraisal slots to sample
        // two inexpensive unfamiliar listings. Never infer a role or
        // charge count from price, type, or another item's appraisal.
        if (!hinted && extra.get(id)!==item.wcid) {
          if (stock.kitUses<6 && extra.size<2 && !extra.has(id) && !item.packSlot &&
              item.wcid!==v.alternateCurrencyWcid && due(id) && (!sample || item.value<sample.value))
            sample=item;
          continue;
        }
        const offer=shop.inspector.read(item,c.now);
        if (offer) { offers.set(id,offer); continue; }
        if (!hinted) continue;
        const rank=kit ? 3 : flags&supplyFlags || item.itemType===32 ? 2 : 1;
        if (kit) awaitingKit=true;
        if (rank>priority && due(id)) {candidate=item; priority=rank;}
      }
      function supplyEnquiry() {
        if (candidate) {
          if (shop.inspector.ask(candidate,request)) stats.requests++;
        } else if (sample && shop.inspector.ask(sample,request)) {
          extra.set(sample.itemGuid,sample.wcid);
          stats.requests++;
        }
      }
      // A long row of possible consumables can occupy every request
      // until closing. Once well stocked, give a complete cast a turn
      // after two supply enquiries. Known trades retain priority.
      const stocked=stock.kits>=supplyTarget && stock.kitUses>=2*supplyTarget &&
        stock.staminaDoses>=supplyTarget;
      const share=stocked && stats.requests>=2 && !shop.delivery &&
        (components || v.items.some(i=>i.packSlot===true)) && (!!candidate || awaitingKit);
      if (!share) supplyEnquiry();
      const quotes=care.quotes(v,offers);
      if (quotes.length) {
        m.vendors[key].offers=quotes;
        m.vendors[key].at=c.now;
        const high=quotes.filter(q=>q.high).length;
        if (high) stats.highQuality=Math.max(stats.highQuality || 0,high);
      } else m.vendors[key].offers ??= [];
      stats.stock=Math.max(stats.stock,v.items.length);
      shop.ordinary=v.alternateCurrencyWcid===0 && components>0;
      if (v.items.length && shop.listed!==v.items.length) {
        shop.listed=v.items.length;
        const evidence=materials.listings(c.now,v,items);
        if (evidence) {
          m.vendors[key].materials=evidence;
          stats.ingredientMatches=evidence.parts.length;
        } else delete m.vendors[key].materials;
      }
      stats.singles=Math.max(stats.singles,singles);
      if (components) stats.components=Math.max(stats.components || 0,components);
      stats.hints=Math.max(stats.hints,hints);
      stats.appraised=Math.max(stats.appraised,offers.size);
      const matched=[...offers.values()].filter(i=>i.stockReply).length;
      if (matched) stats.stockReplies=Math.max(stats.stockReplies || 0,matched);
      stats.supplies=Math.max(stats.supplies,quotes.length);
      // Allow a promising tool time to answer before spending elsewhere.
      if (awaitingKit && stock.kitUses<6 && until-c.now>9000 && ![...offers.values()].some(i=>i.role==="kit")) return;
      const money=balance(h,items,v.alternateCurrencyWcid);
      stats.balanceKnown=Number.isSafeInteger(money) && money>=0;
      if (stats.balanceKnown && shop.reserve==null) {
        shop.reserve=Math.ceil(money/2);
        shop.currency=v.alternateCurrencyWcid;
      }
      if (!stats.balanceKnown || shop.currency!==v.alternateCurrencyWcid) {
        if (share) supplyEnquiry();
        return;
      }
      // Confirm the role of the newly received item before placing
      // another order, even if the merchant lists an alternative.
      if (shop.delivery) {
        const {wcid,supply,before}=shop.delivery;
        const held=items.filter(i=>i.wcid===wcid);
        if (!(stock[supply]>before) || !held.length || held.some(i=>known.get(i.guid)?.wcid!==i.wcid)) return;
        delete shop.delivery;
      }
      const pack=c.pack();
      const firstKit=shop.resupply && !stats.orders && depleted() && suppliesLow() &&
        !social.lootTask() && !social.seeking() && !interested() && !m.discovery.outing;
      let order=trade(v,h.TryGetVendorProfile(guid),items,known,earnedItems(),money,offers,
        pack.free,shop.reserve,pack.main,firstKit,losses.policy());
      if (written) stats.written=Math.max(stats.written || 0,written);
      const freeToAsk=!order && !blocked("trade:"+guid) &&
        !social.lootTask() && !social.seeking() && m.lossAt==null && !m.discovery.outing;
      const spare=freeToAsk && !candidate && !sample && !awaitingKit;
      if ((spare || share && freeToAsk) && (!blocked("marketMaterials") || shop.focus?.remaining>0)) {
        const offer=materials.offer(c.now,v,items,pack,money,shop,due,request);
        if (offer?.waiting) return;
        order=offer?.order;
      }
      if (!order && (spare || share && freeToAsk) && pack.free<=16 && !shop.delivery &&
          stock.kitUses>=6 && !blocked("marketStorage")) {
        const space=extraStorage(h,shop,v,items,money,c.now,due,request);
        if (space?.waiting) return;
        order=space?.order;
      }
      if (share && !order) supplyEnquiry();
      if (spare && written && !order && !stats.orders && !blocked("marketLesson")) {
        const lesson=lessonOffer(h,v,items,known,c.stats,pack,money,shop,blocked,due,m.magic,c.now,scrolls);
        const ask=lesson?.sample;
        if (ask) {
          const {item,...quote}=ask;
          const sent=shop.inspector.ask(item,request);
          shop.lessons.set(ask.id,{...quote,sent});
          if (sent) {
            stats.lessonRequests=(stats.lessonRequests || 0)+1;
            stats.requests++;
          }
        }
        order=lesson?.order;
      }
      // Compare plausible alternatives in the same category before
      // paying for the first reply. Bound the wait on missing replies.
      if (order?.supply && !stats.orders && c.now-shop.opened<4500) {
        const first=offers.get(order.item);
        if (first && v.items.some(i=>i.itemGuid!==order.item && !offers.has(i.itemGuid) &&
            i.itemType===first.itemType && i.stackSize===1 && i.value>0 && !i.packSlot &&
            (i.itemType===32 || i.itemType===128 || m.kitTypes.includes(i.wcid) ||
              h.TryGetObjectDescFlags(i.itemGuid)&supplyFlags))) return;
      }
      // Let other quotes arrive before using the opening reserve.
      if (order?.essential) {
        if (!firstKit || c.now-shop.opened<4500 || (candidate || awaitingKit) && until-c.now>2000) return;
      } else if (order?.kind==="buy" && money-order.cost<shop.reserve) return;
      if (order && !blocked("trade:"+guid)) {
        if (order.lesson) m.cooldown.marketLesson=c.now+3600000;
        if (order.capacity) {
          shop.storageSent=true;
          m.cooldown.marketStorage=c.now+1800000;
        }
        if (order.parts || order.focusSpell) m.cooldown.marketMaterials=c.now+1800000;
        if (order.focusSpell) m.cooldown.focusTrial=c.now+21600000;
        if (order.parts && shop.focus) shop.focus.remaining=0;
        stats.orders++;
        const rows=order.parts?.map(p=>({itemGuid:p.item,amount:p.amount})) || [{itemGuid:order.item,amount:1}];
        issue({...order,key,guid},()=>order.kind==="buy"?h.BuyFromVendor(guid,rows,order.currency):h.SellToVendor(guid,rows));
      }
      return;
    }
    m.cooldown[key]=c.now+600000;
    closeShop(c.now>=until?"timeout":v?.vendorGuid!==guid?"closed":"interrupted");
  }
  function suppliesLow() {
    // Inventory appraisals are staggered over login. Unknown stock alone
    // cannot justify entering every building along a street.
    if (c.pack().kitUses>=6 || carriedHealth) return false;
    return known.size>0 && c.now-sessionStart>90000;
  }
  const supplySafe=p=>loot?.enabled && p.distance<=24 && !p.costly && !p.avoid && freePull() &&
    !rest && !shop && !m.pending && !m.discovery.outing && m.lossAt==null && !c.lastPenalty &&
    !isEnvCellId(h.snap.pose.objCellId) && !isEnvCellId(p.objCellId) && !returns.length &&
    hp()>=.96 && stam()>=.8 && suppliesLow() && roomForDrops(c.pack().free) && !busyLoot() &&
    !armor.busy() && !practice.busy() && !interested() && !social.seeking() && !social.lootTask() &&
    !company(p) && !portalInLine(p) && !(m.danger[tile(h.snap.pose)]>c.now);
  function supplyLead(p,level=p.level) {
    if (!m.kitTypes.length || blocked("sourceTrial") || !level || !supplySafe(p)) return;
    // Older appraisals only distinguished a charged tool. Either kind
    // could help when both reserves are empty.
    const uncertain=c.pack().kitUses===0 && !carriedStamina;
    return model.kitLead(p.wcid,level,uncertain,study.cheapWins);
  }
  // A wall or a single unhelpful stock list tells us nothing about
  // another merchant. Permit one different, previously unopened stall.
  function allowAlternative(key) {
    if (!blocked("secondShop") && suppliesLow())
      otherShop={key,until:m.cooldown.market};
  }
  const availableShop=(p,key)=>!blocked(key) && !blocked("trade:"+p.guid) &&
    (!blocked("market") || otherShop?.until===m.cooldown.market && otherShop.key!==key &&
      !m.vendors[key] && !blocked("secondShop") && (otherShop.material ?
        p.guid!==otherShop.guid && p.distance<=60 && otherShop.material===m.cooldown.materialWalk && !suppliesLow() :
        p.distance<30 && suppliesLow()));
  // Only a live seller can be approached. A useful view from the
  // street is enough to try the ordinary building route, never to
  // assume the door opens or that the listing is still available.
  function shoppingList() {
    if (balance(h,items,0)>0) return materials.need(c.now,items,c.pack());
  }
  function seenIngredients(v) {
    const need=shoppingList();
    return !!materialStock(v,need,c.now) || componentShelf(v,need,c.now);
  }
  function ingredientStop(p,pose,walking=false,second) {
    return p?.kind==="shop" && Number.isSafeInteger(p.wcid) && p.wcid>0 && p.distance<=60 &&
      (!blocked("market") || second===m.cooldown.market) && !blocked("trade:"+p.guid) &&
      (isOutdoorCell(pose.objCellId) || isEnvCellId(pose.objCellId) && isEnvCellId(p.objCellId) &&
        pose.objCellId>>>16===p.objCellId>>>16) &&
      (isOutdoorCell(p.objCellId) || isEnvCellId(p.objCellId)) && pose.cellResolved!==false &&
      hp()>=.95 && stam()>=.8 &&
      m.vitae===c.lastPenalty && c.lastPenalty<15 && readPenalty()===c.lastPenalty &&
      !m.discovery.outing && !returns.length &&
      m.lossAt==null && m.recoveringSince==null && !m.recentDeaths?.some(t=>c.now-t<120000) &&
      !social.seeking() && !social.lootTask() &&
      !blocked("marketMaterials") && !visits.searchKey() && !fieldPlan.direction(pose) &&
      !provision.seeking() && !busyLoot() && !interested() && safeEnquiry(p) &&
      !live.some(q=>q.kind==="creature" && q.distance<48) && !crossings(pose,p,live,48) &&
      !crossesOpening(pose,p,openings) &&
      // During recovery, an actual refusal can justify one short
      // enquiry along the way. Keep the normal material-walk clock,
      // even on a failed approach. A spell card alone is insufficient.
      (c.lastPenalty<=5 ? walking || !!shoppingList() :
        p.distance<=24 && hp()>=.98 && stam()>=.9 && !second &&
        stock.kits>=supplyTarget && stock.staminaDoses>=supplyTarget &&
        !m.recentDeaths?.some(t=>c.now-t<300000) && !!shoppingList()?.refused);
  }
  function safeShop(p) {
    if (p.kind!=="shop" || !safeEnquiry(p)) return false;
    const pose=h.snap.pose;
    if (!(p.distance<30) && !(p.distance<=60 && depleted() && !isEnvCellId(pose.objCellId) &&
        hp()>=.95 && stam()>=.8 && !m.discovery.outing && !returns.length && !social.seeking() &&
        !social.lootTask() && !crossings(pose,p,live,24) && !crossesOpening(pose,p,openings))) return false;
    const {free,main}=c.pack();
    if (free>4 && suppliesLow()) return true;
    // A nearby restock is worthwhile even before an emergency. Keep
    // the regular field reserve and leave an active trip alone.
    if (!known.size || c.now-sessionStart<=90000 || m.discovery.outing || returns.length ||
        social.seeking() || social.lootTask()) return false;
    if (roomForDrops(free) && (stock.kits<supplyTarget || stock.staminaDoses<supplyTarget)) return true;
    // Full packs can still make room for a purchase by selling a spare.
    return (free<=12 || main<=1 || h.TryGetBurden?.()>=100) &&
      spareItems(items,known,earnedItems(),losses.policy()).some(i=>main==null || main>1 || !i.containerId);
  }
  const sessionStart=c.now;
  // No indoor walk can start without its graph. Keep a speculative
  // portal provisional during the initial load and one retry period.
  const geometryDelay=10000;
  const waitForFloor=look=>loading && !look.hub && look.ms<2*geometryDelay;
  function firstRoomReady(pose,mode="empty") {
    if (escape || rest || shop || m.pending || returns.length || combat.locked || combat.underAttack() ||
        busyLoot() || interested() || social.seeking() || social.lootTask() || crossingsSeen.stranded() ||
        c.lastPenalty || m.vitae || m.lossAt!=null || m.recentDeaths?.some(t=>c.now-t<600000) ||
        !(hp()>=.95 && stam()>=.8 && c.pack().kitUses>=6) || !clearSpot(pose) ||
        live.some(p=>p.kind==="creature" && p.distance<=48 &&
          (mode==="empty" || hazardous(p) || p.distance<=12 ||
            mode==="skirt" && !(p.level>0 && p.level<.7*m.level)))) return;
    return visits.firstLook(pose);
  }
  function firstRoomPath(pose,g,rooms,exclude) {
    return isEnvCellId(g.objCellId) && g.objCellId>>>16===pose.objCellId>>>16 &&
      nextRoomOpen(rooms,exclude,pose.objCellId,g.objCellId) && clearSpot(g) &&
      !live.some(p=>p.kind==="portal" && (p.objCellId===g.objCellId ||
        firstBlockingDisk(portalDisk(pose),portalDisk(g),[portalDisk(p)])));
  }
  // A walk to a room centre can trigger a nearby portal. An alternate
  // open neighbour must give even a declined opponent a wide berth.
  function clearBranch(pose,g,rooms,exclude) {
    return Math.abs(g.z-pose.z)<=.75 && !rooms?.get(pose.objCellId)?.stairs?.has(g.objCellId) &&
      firstRoomPath(pose,g,rooms,exclude) &&
      !live.some(p=>p.kind==="creature" && closesOn(g.x-pose.x,g.y-pose.y,p.x-pose.x,p.y-pose.y,12));
  }
  // A room centre can be the trigger itself. Keep its cell for an
  // explicit portal choice during a hunt or an appraised first look.
  // Do not infer where it leads, credit a visit or save a blocked edge.
  function coversCentre(p,g) {
    if (p.objCellId!==g.objCellId || distance(p,g)>2.3 ||
        !markerVisible(p.guid,p.flags) || !reportsContact(h.TryGetObjectState?.(p.guid))) return false;
    const here=h.TryGetObjectPosition(p.guid);
    return here?.objCellId===p.objCellId && here.cellResolved!==false && distance(here,g)<=2.3;
  }
  function protectCentre(pose) {
    if (visits.huntingInside(pose)) return coversCentre;
    if (visits.firstLook(pose)?.hub!==false) return;
    return (p,g)=>{
      if (!coversCentre(p,g) || p.at!==c.now) return false;
      const key=objectKey(p), facts=m.portalFacts?.[key];
      return facts?.advertised>0 && c.portalBook.contactEvidence(p,key,facts)===true;
    };
  }
  // A room centre may be clear while the actual turn into it passes
  // through an exit. Use live disks on each leg, including the segment
  // from the feet. An escape always retains its original fallback.
  function roomHazards(pose,retreat) {
    const disks=[];
    for (const p of live) {
      if (!isEnvCellId(p.objCellId) || p.objCellId>>>16!==pose.objCellId>>>16 ||
          !(p.at<=c.now && c.now-p.at<=1000 && p.distance<=60)) continue;
      if (p.kind==="portal" && markerVisible(p.guid,p.flags) &&
          reportsContact(h.TryGetObjectState?.(p.guid))) disks.push(portalDisk(p));
      else if (!retreat && p.kind==="creature" && m.level>0 &&
          (beyondTrials(p,trialCeiling(m.level)) || p.avoid || p.costly))
        disks.push({...portalDisk(p),r:24});
    }
    return disks;
  }
  function crossesRoomHazard(pose,legs,disks) {
    let from=portalDisk(pose);
    for (const leg of legs) {
      const to=portalDisk(leg);
      if (firstBlockingDisk(from,to,disks)) return true;
      from=to;
    }
    return false;
  }
  function clearRoomChoice(pose,rooms,exclude,ranked,first) {
    const disks=roomHazards(pose,!!escape);
    if (!disks.length) return first;
    const barriers=escape ? undefined : scoutBarriers(rooms,pose,exclude);
    let checks=0;
    for (let i=-1;i<ranked.length;i++) {
      const q=i<0 ? first : ranked[i];
      if (i>=0 && (q===first || (escape ? !q.refuge : q.kind!=="scout" || !optionalWalk(q) || q.guid))) continue;
      if (++checks>6) break;
      const legs=route(rooms,pose,q,barriers,terrain);
      if (legs?.length && !crossesRoomHazard(pose,legs,disks))
        return q===first ? first : {...q,clearRoomRoute:true};
    }
    return escape ? first : ranked.find(q=>q.kind!=="scout" && q.kind!=="revisit");
  }
  const optionalPortal=g=>g.kind==="portal" && !g.departure && !g.untried &&
    !g.repeatVisit && !g.returnPortal && !g.recheck && !g.enter && !g.objective &&
    !g.interaction && !g.contact && !g.plan;
  function scoutBarriers(rooms,pose,exclude) {
    const occupied=rooms && protectCentre(pose);
    if (!occupied) return exclude;
    let gates;
    for (const p of live) {
      if (p.kind!=="portal" || p.objCellId===pose.objCellId || !rooms.has(p.objCellId) ||
          !occupied(p,roomCentre(rooms,p.objCellId))) continue;
      (gates ??= new Set()).add(p.objCellId);
    }
    if (!gates) return exclude;
    const blocked=new Set(exclude || []);
    for (const [id,room] of rooms) for (const to of room.neighbors || [])
      if (gates.has(to)) blocked.add(edgeKey(id,to));
    return blocked;
  }
  function liveRoomPortal(p,key) {
    if (p.kind!=="portal" || !isEnvCellId(p.objCellId) || !p.wcid || p.at!==c.now ||
        !markerVisible(p.guid,p.flags,true) || blocked(key) || m.portals[key] ||
        m.danger[tile(p)]>c.now || !model.eligibleOpening(key,p) ||
        live.some(q=>q.kind==="portal" && q.guid!==p.guid && distance(p,q)<3)) return;
    const a=c.portalBook.read(p,key,undefined,true);
    if (a?.advertised>0 && c.portalBook.allows(key) &&
        c.portalBook.contactEvidence(p,key,a)===true) return a.advertised;
  }
  // In an otherwise exhausted room, compare independent, inspected
  // options. A second copy of the same sign is not a second choice.
  function compareRoomPortals(pose,walkable,add) {
    const quietRoomMs=visits.quietRoom(pose);
    if (!(quietRoomMs>=30000) || !travelReady() || blocked("untriedPortal") || c.lastPenalty ||
        m.vitae || m.lossAt!=null || m.discovery.outing || c.pack().kitUses<6 ||
        m.recentDeaths?.some(t=>c.now-t<600000) || live.some(p=>p.kind==="creature")) return;
    const choices=[];
    for (const p of live) {
      if (p.kind!=="portal" || p.distance>24 || !walkable.has(p.objCellId)) continue;
      const key=objectKey(p),advertised=liveRoomPortal(p,key);
      if (advertised!=null) choices.push({...p,key,advertised,quietRoomMs});
    }
    if (!choices.some(p=>p.wcid!==choices[0].wcid && p.advertised!==choices[0].advertised)) return;
    for (const p of choices) add(p,32);
  }
  function choose(pose,redirect=false,nearbyMarket) {
    const indoor=isEnvCellId(pose.objCellId);
    if (indoor && !redirect && !escape && !c.goal && !combat.locked && !combat.underAttack() &&
        !m.pending && !returns.length && visits.settling()) return;
    const rooms=indoor && graph?.has(pose.objCellId) ? passage.view(graph,passage.observe(live)) : null;
    const reachable=rooms && reachableRooms(rooms,pose.objCellId);
    // A long exit walk may have stopped at the last doorway. While
    // that untried exit is still in view, let normal room choices run
    // before repeating a failed supply stop or spending a recall.
    const coolingExit=!!(indoor && !escape && !rest && !combat.locked && !combat.underAttack() &&
      missedExit && missedExit.until>c.now && (loading || reachable?.has(missedExit.cell)) && visits.leave() &&
      live.some(p=>p.guid===missedExit.guid && p.distance<=24 && outdoorExit(p,missedExit.key) &&
        clearDeparture(p)));
    const exclude=rooms && !escape && crossingsSeen.excluded();
    const open=exclude && reachableRooms(rooms,pose.objCellId,exclude);
    const from=tile(pose);
    const loop=indoor && !escape && !combat.underAttack() && model.loop(from);
    const street=reachable && [...reachable].some(id=>rooms.get(id).exits?.length);
    if (reachable && !street && !loading && !escape && !combat.locked && !combat.underAttack())
      visits.inspectExits(pose,live,open || reachable);
    const roomSearch=indoor && !street && !redirect && !escape && !rest && !shop && !m.pending &&
      !combat.locked && !combat.underAttack() && !social.lootTask() && visits.betweenFights();
    const delay=!escape && street && model.streetDelay();
    const returning=!indoor && pursuing();
    const field=!!delay || !!returning || !escape && (!indoor || street) && model.exploreField();
    const hazards=live.filter(p=>p.kind==="creature" && (escape || hazardous(p) || groups.includes(p)));
    // An already provisioned search may go around a distant group of
    // assessed weak opponents. A clear next leg is still mandatory.
    const nearby=hazards.filter(p=>p.distance<48);
    // A new crowd can be in reach before level replies come back.
    // Price each extra approach on a free walk, as on a retreat.
    // This never starts a retreat or changes a fight or a portal leg.
    const uncertainCrowd=!indoor && freePull() && nearby.length>=3 &&
      nearby.some(p=>p.distance<=12 && !levelOf(p)) && nearby.filter(p=>!levelOf(p)).length>=3;
    const vulnerable=!indoor && hard.length && freePull() && needsSpace();
    const skirting=!escape && !indoor && outward() && nearby.length>0 && !combat.underAttack() &&
      !combat.locked && hp()>=.92 && stam()>=.75 && c.pack().kitUses>=6 &&
      nearby.every(p=>!p.avoid && p.distance>=24 && levelOf(p)>0 && levelOf(p)<.7*m.level);
    const options=[];
    let passedChases=0, passedDetours=0, passedCostly=0, passedSmall=false;
    const passedSites=[];
    const add=(g,priority,pool=options)=>{
      const d=distance(pose,g);
      if (supplyChest(g) && visits.stocked() && !social.lootTask() &&
          ((coolingExit || roomSearch) && m.places[g.key]?.streak>0 ||
            d>4 && visits.browsed() && !social.seeking())) return;
      if (!field && g.accessLead) g={...g,accessLead:false};
      if (returning && g.untried) return;
      if (g.untried && g.kind==="portal") {
        const similar=visits.resemblance(g.key,g);
        if (similar) {
          g={...g,similar};
          priority+=Math.min(7,Math.ceil(similar.net/20000));
        }
      }
      if (field && !g.returnPortal && !g.recheck && !g.untried && !g.repeatVisit && (!committed(g) ||
          g.kind==="portal" || g.kind==="shop" && !g.resupply && !g.ingredients)) return;
      if (blocked(g.key) || !Number.isFinite(d) || (!escape && m.danger[tile(g)]>c.now)) return;
      if (riskyIntroduction(pose,g)) return;
      if (skirting && !g.returnPortal && !g.contact && !g.interaction &&
          ["scout","revisit"].includes(g.kind)) {
        if (cutsGroup(pose,g)) return;
        g.skirt=true;
      }
      const risk=indoor?0:crossings(pose,g,hazards,14,g.challenge && g.guid);
      const threading=uncertainCrowd && isFreeWalk(g) && fieldWalk(g);
      if (threading) g={...g,crowdCrossings:risk};
      if (risk && !escape) g={...g,exposed:true};
      if ((escape?.crowdedCare || escape?.wound) && !risk && crossings(pose,g,hard,48)) priority-=64;
      if (risk) {
        if (g.kind==="hunt" && !combat.underAttack()) return;
        priority-=80+(escape || threading ? 24*(risk-1) : 0);
        if (groups.length && exposed(pose,g,groups)) g.crowded=true;
        if (!escape && hard.length && exposed(pose,g,hard)) g.hazard=true;
      }
      // Replacing an interrupted frontier leg with an ordinary scout
      // should not immediately cut the clearance back to fourteen metres.
      if (vulnerable && !g.hazard && isFreeWalk(g) && crossings(pose,g,hard,48)) {
        if (!risk) priority-=72;
        g.narrow=true;
      }
      // Walking past a group just outside the pull veto can still
      // invite the whole group to follow. Prefer a wider clear leg.
      if (freeApproach(g) && crossings(pose,g,companyRisk,24)) {
        if (!risk) priority-=56;
        g.closeGroup=true;
      }
      // Another building can stream within sight. Beyond use range a
      // failed indoor route would spend the shared market wait before
      // we even start walking. Reconsider from the street or a new room.
      if (reachable && isEnvCellId(g.objCellId) &&
          (g.kind==="shop" ? d>2.3 && !(open || reachable).has(g.objCellId) :
            !reachable.has(g.objCellId))) return;
      if (open && optionalWalk(g) && !open.has(g.objCellId)) return;
      // An exterior object cannot be reached by an indoor room search.
      // Walk out first and let the next survey acquire the target afresh.
      if (indoor && !isEnvCellId(g.objCellId) && g.kind!=="leave") return;
      // A history made up entirely of instant route failures says nothing
      // about using the object. Reconsider it at its ordinary score once
      // the live door graph connects. Keep cooldowns and real attempts.
      const past=m.places[g.key];
      const connected=g.guid && past?.outcome==="blocked" && past.cost===0 &&
        !past.success && !past.deaths && reachable?.has(g.objCellId);
      if (!escape && !g.recheck && !g.returnPortal && !connected && model.exhausted(g,from)) return;
      if (loop && !g.returnPortal && !g.recheck && !g.departure && !connected && g.kind!=="leave" &&
          (g.kind==="scout" || g.kind==="revisit" || loop.has(g.kind+":"+(g.wcid || tile(g))))) return;
      const prior=g.recheck || connected ? 0 : past?.streak || 0;
      const score=priority-d*priorities.distanceCost+
        (escape || g.returnPortal ? -10*prior : model.adjust(g,from,prior));
      // Removing a phantom street exit must not make a recent run of
      // failed, low-priority walks the only activity in an enclosed room.
      if (indoor && score<=0 && prior && past.outcome==="blocked" &&
          !g.returnPortal && c.now-past.at<300000) return;
      pool.push({...g,distance:d,score});
    };
    if (escape && indoor && reachable) {
      // A retreat is not a scouting opportunity. Prefer a recently clear
      // position from this life. If cornered, use a reachable room with
      // better separation from visible threats, favouring known ground.
      for (const [key,p] of refuges) {
        const d=distance(pose,p);
        if (c.now-p.at>90000 || d<=3 || d>45 || !clearSpot(p)) continue;
        add({...point(p,"revisit"),key:"refuge:"+key,refuge:true},120-d*.5);
      }
      if ((!options.length || live.some(p=>p.kind==="portal" && p.distance<=45)) && !clearSpot(pose)) {
        const threats=live.filter(o=>o.kind==="creature" && distance(pose,o)<15);
        for (const id of reachable) {
          if (id===pose.objCellId || !threats.length) continue;
          const p=roomCentre(rooms,id), d=distance(pose,p);
          if (d>30 || d<4 || !clearSpot(p)) continue;
          const separation=Math.min(25,...threats.map(o=>distance(p,o)));
          add({...point(p,"revisit"),key:"refuge:"+id,refuge:true},
            (m.visits[id]?70:40)+separation-d*.5);
        }
      }
    } else if (escape && !indoor && safe && !isEnvCellId(safe.objCellId) && c.now-safe.at<90000 &&
        distance(escape.from,pose)<8 && distance(pose,safe)>3 && distance(pose,safe)<65 &&
        clearSpot(safe) && !exposed(pose,safe,hazards))
      add({...point(safe,"revisit"),refuge:true},120);
    if (!escape) {
      social.goals(add);
      for (const g of returns) add(g,g.guid?112:96);
      const readyForTrial=!redirect && (!indoor || rooms && !street && !loading && visits.sampling(pose)) &&
        !rest && !shop && !m.pending && !armor.busy() &&
        !practice.busy() && !busyLoot() && !combat.locked && !combat.underAttack() &&
        hp()>=.96 && stam()>=.8 && !returns.length && !interested() && !social.seeking() &&
        !social.lootTask() && !m.discovery?.outing?.back && !m.discovery?.outing?.toward;
      const trial=readyForTrial &&
        live.some(p=>p.kind==="creature" && p.level>1.2*m.level && p.distance<=60) &&
        c.pack().kitUses>=6 && range();
      const retest=readyForTrial && !indoor && !returning && !provision.seeking() && !preparing && !loading &&
        c.lastPenalty>0 && c.lastPenalty<15 && !blocked("recoveryTrial") &&
        live.some(p=>p.kind==="creature" && p.level>0 && p.level<=m.level &&
          model.beyondRecovery(p.level) && p.distance<=60) && recoveryState();
      for (const p of live) {
        const key=objectKey(p);
        if (p.kind==="creature") {
          if (portalInLine(p)) continue;
          if ((trial || retest) && !p.costly && !social.wantsHunt(p.guid)) {
            const challenge=trial ? challengeFor(trial,p,m) : recoveryChallenge(m,p,retest);
            if (challenge && clearTrial(p) && !passBy(p) &&
                (!challenge.peerTrial || !returning && !provision.seeking() && !preparing && !loading &&
                  peerReady(challenge,p)) &&
                (!challenge.recovery || challenge.recovery===readPenalty())) {
              const payoff=model.payoff(p.wcid), matchup=study.score(p);
              add({...p,kind:"hunt",key,challenge,payoff,matchup},
                priorities.peer+payoff+matchup-(challenge.proven?0:6));
              continue;
            }
          }
          const peer=levelOf(p)>=.8*m.level && levelOf(p)<=1.2*m.level;
          const enter=!indoor && isEnvCellId(p.objCellId);
          // Only walk toward a distant foe if it has a measured, safe level.
          const approach=p.distance>24 && p.level>0 && p.level<=1.2*m.level && !p.avoid &&
            hp()>=.9 && stam()>=.7 && live.filter(t=>t.kind==="creature" && distance(p,t)<12).length<=2;
          if (allowed(p,false) || (enter?inspectEntrance(p):approach) && !throughGroup(p) && !passBy(p)) {
            const skip=skipReason(p,combat.underAttack() && combat.recentAttacker(h.TryGetObjectName(p.guid)));
            if (skip) {
              if (skip==="damage") {passedCostly++;continue;}
              const forSupplies=skip==="routine" && !redirect && supplyLead(p);
              if (forSupplies) {
                add({...p,kind:"hunt",key,forSupplies},priorities.smaller+8);
                continue;
              }
              passedChases++;
              if (skip==="detour") passedDetours++;
              if (p.distance<=48 && levelOf(p)>0 && levelOf(p)<.7*m.level) passedSmall=true;
              continue;
            }
            const objective=social.wantsHunt(p.guid);
            const payoff=objective?0:model.payoff(p.wcid);
            const matchup=objective?0:Math.round(study.score(p)*10)/10;
            add({...p,kind:"hunt",key,objective,...(enter && {enter:true}),...(payoff && {payoff}),...(matchup && {matchup})},
              objective?104:(peer?priorities.peer:priorities.smaller)+payoff+matchup);
          }
        }
        if (p.kind==="shop" && availableShop(p,key)) {
          const resupply=safeShop(p);
          const browse=!m.vendors[key] && (p.distance<=18 && c.now-m.progress>120000 ||
            p.distance<30 && !redirect && !m.discovery.outing && !returns.length && m.lossAt==null &&
            !social.seeking() && !social.lootTask() && safeEnquiry(p) && balance(h,items,0)>0 &&
            (!blocked("marketMaterials") && materials.interested(c.now,items,c.pack()) ||
             !blocked("marketLesson") && lessonInterest(c.pack(),m.magic,c.now) &&
             lessonRoom(h,items,known,c.pack().free,blocked,scrolls)));
          const v=m.vendors[key];
          // A street geometry refusal before the first step spends no
          // travel. Permit one different unopened stall on the same clock.
          const second=blocked("market") && otherShop?.material ? otherShop.until : undefined;
          const ingredients=!resupply && (!indoor || street) && (!redirect || redirect==="ingredients") && !returning &&
            (!blocked("materialWalk") || merchants.active(key) || second || nearbyMarket?.guid===p.guid) &&
            (!v ? field || p.distance>=30 || redirect==="ingredients" || merchants.active(key) || second :
              v.objCellId===p.objCellId && distance(p,v)<2 && seenIngredients(v)) &&
            ingredientStop(p,pose,false,second);
          if (ingredients || !blocked("market") && (browse || p.distance<3) || resupply && !second) {
            const qualityShop=resupply && m.vendors[key]?.offers?.length ?
              care.preference(m.vendors[key],r=>needSupply(stock,r),balance(h,items,0),depleted()):0;
            // The shorter stop can recover its walking cost, never
            // gain more priority than a new shop already in reach.
            const saved=ingredients && nearbyMarket?.guid===p.guid ?
              Math.min(p.distance,nearbyMarket.saved)*priorities.distanceCost : 0;
            add({...p,key,...(ingredients && {ingredients:true}),...(second && {secondMaterial:second}),
              ...(ingredients && nearbyMarket?.guid===p.guid && {nearbyMarket}),
              ...(resupply && {resupply:true}),...(qualityShop && {qualityShop})},
              resupply?priorities.peer+qualityShop:ingredients && v?priorities.newShop+12:v?20:priorities.newShop+saved);
          }
        }
        const paidSight=p.kind==="portal" && !indoor && visits.paidSight(key,p);
        if (p.kind==="portal" && c.lastPenalty && !paidSight && !visits.surveyReady(key)) continue;
        if (!indoor && p.kind==="portal" && isEnvCellId(p.objCellId)) {
          if (c.lastPenalty>5 || !openForTrial(p,key)) continue;
          const again=!!m.portals[key];
          const transfer=again && visits.transfer(key,p);
          add({...p,key,enter:true,viewpoint:coord(pose),entryPenalty:c.lastPenalty,
            ...(again ? {repeatVisit:true} : {untried:true}),...(transfer && {transfer})},again?96:88);
          continue;
        }
        if (p.kind!=="portal") continue;
        const stop=travelStop();
        if (stop) {
          if (!indoor) visits.holdOpening(p,key,stop);
          continue;
        }
        if (m.portals[key] && visits.repeatable(key,p)) {
          const sample=paidSight && {paidSight,entryPenalty:c.lastPenalty};
          if (openForTrial(p,key,sample)) {
            const transfer=visits.transfer(key,p);
            add({...p,key,repeatVisit:true,...sample,...(transfer && {transfer}),
              ...(transfer && visits.fieldTrial(key) && {fieldSurvey:true,entryPenalty:c.lastPenalty})},96);
          }
        } else if (!m.portals[key]) {
          const denial=m.portalDenials?.[key], prev=m.places[key];
          const recheck=deliveryAt>0 && deliveryAt<=c.now && (!denial || denial.at<deliveryAt) &&
            (prev ? prev.failures>0 && (prev.at<deliveryAt || prev.outcome==="contact") : !!denial) &&
            c.now-deliveryAt<600000 && p.distance<45;
          // The entrance may have been out of sight at handover. Release
          // only the quest delay, leaving any later safety cooldown intact.
          if (recheck && denial && m.cooldown[key]===denial.at+questBackoff)
            delete m.cooldown[key];
          const offer={};
          if (!recheck && openForTrial(p,key,offer)) add({...p,key,untried:true,...offer,
            ...(model.newApproach(p,key) && {newApproach:true}),
            ...(visits.fieldTrial(key) && {fieldSurvey:true,entryPenalty:c.lastPenalty})},88);
          // Once outdoor surveys are available, a dry spell must not
          // bypass their fresh appraisal and safety checks. Preserve
          // early travel, interior exits and earned access rechecks.
          else if (!c.lastPenalty && c.portalBook.allows(key,recheck) &&
              (indoor || !c.portalBook.inactive(p,key)) && (recheck ||
              (indoor || isEnvCellId(p.objCellId) || !(m.discovery.blocks?.count>=8)) && c.now-m.progress>120000 &&
              m.discovery.outing?.entrance!==key && m.discovery.outing?.sought!==key))
            add({...p,key,recheck},recheck?106+model.accessBonus(p.wcid):32);
        }
      }
      for (const site of Object.values(m.sites)) if (c.now-site.at>45000 && c.now-site.at<3600000 &&
          distance(pose,site)>18 && distance(pose,site)<150 && (!site.level || site.level<=1.2*m.level) &&
          !(m.visits[tile(site)]>c.now-40000)) {
        if (model.beyondRecovery(model.siteLevel(site))) continue;
        if (model.weakSite(site)) {passedSites.push(site);continue;}
        add({...point(site,"revisit"),at:site.at},priorities.revisit+Math.min(20,site.kills*3));
      }
    }
    if (indoor) {
      // A measured visit can run dry even as new rooms keep appearing.
      // Prefer a real street exit. Only recover from a quiet, free stop.
      const stranded=reachable && !street && crossingsSeen.stranded();
      if (roomSearch && reachable && !stranded && !returns.length && !loading && !busyLoot() &&
          !options.some(g=>g.guid && !optionalPortal(g) || g.objective || g.interaction || g.contact || g.plan) &&
          !social.interested(committed) && (!c.lastPenalty || readPenalty()===c.lastPenalty) && m.lossAt==null &&
          hp()>=.95 && stam()>=(visits.rested() ? .7 : .8) && c.pack().kitUses>=6 && clearSpot(pose)) {
        const room=visits.paidRoom(pose,p=>(open || reachable).has(p.objCellId) && clearSpot(p) &&
          !blocked("scout:"+tile(p)),(a,b)=>nextRoomOpen(rooms,exclude,a,b));
        if (room) add({...point(room,"scout"),paidRoom:true,...(room.shortCheck && {shortCheck:true}),
          ...(room.pairedRoom && {pairedRoom:room.pairedRoom})},64);
      }
      // A route from a previous life can predate a whole room of
      // freshly inspected alternatives. Keep that route in the list
      // while the other exits compete. Preserve priority for recovery.
      const optional=!redirect && !escape && !rest && !m.pending && !combat.locked &&
        !combat.underAttack() && !social.interested(committed) && !social.lootTask() &&
        !options.some(g=>g.objective || g.interaction || g.contact || g.recheck);
      const compare=optional && (returns.length || visits.rejoined()) && !street && !stranded && !shop && !busyLoot() &&
        !c.goal && m.lossAt==null && m.recoveringSince==null && c.pack().kitUses>=6 &&
        c.lastPenalty<20 && !m.recentDeaths?.some(at=>c.now-at<600000) &&
        travelReady() && pose.cellResolved!==false && !(m.danger[tile(pose)]>c.now) &&
        !live.some(p=>p.kind==="creature" && p.distance<48) && visits.comparingExits(pose);
      if (compare && !visits.leave()) return;
      const free=optional && !loading && (!returns.length || compare && reachable);
      if (free && delay==="blocked street" && !shop && !busyLoot() && !coolingExit &&
          !options.some(g=>g.guid || g.plan) && !blocked("recall") &&
          typeof h.RecallToLifestone==="function" && h.GetCurrentCombatMode()===1 &&
          hp()>=.9 && stam()>=.75 && clearSpot(pose) &&
          !live.some(p=>p.kind==="creature" && p.distance<30)) return recoverRoute(delay);
      const leave=free && (stranded ? "blocked room" : visits.leave());
      // An appraised portal on the current room graph is an opportunity,
      // not evidence of its destination. Do not follow a known indoor
      // loop or make a blind detour past a nearby threat.
      if (leave && !street && travelReady() && reachable) for (const p of live) {
        if (p.kind!=="portal" || !p.wcid || p.distance>60 || !reachable.has(p.objCellId)) continue;
        const key=objectKey(p), cell=m.portals[key]?.cell;
        if (blocked(key) || cell && isEnvCellId(cell) || !c.portalBook.read(p,key,request,true) ||
            !c.portalBook.allows(key) || !clearDeparture(p)) continue;
        if (leave==="connections") {
          const preference=visits.exitPreference(p);
          if (preference==null || !markerVisible(p.guid,p.flags) ||
              c.portalBook.contactEvidence(p,key,m.portalFacts[key])!==true) continue;
          add({...p,key,departure:leave,preference},105+preference);
        } else add({...p,key,departure:leave},cell?120:105);
      }
      // If the object streamed out, try a previous observation point on
      // this same connected floor plan. This walk has no contact leg.
      if (leave && !street && travelReady() && reachable && !options.some(g=>g.departure)) {
        for (const key of visits.sightings()) {
          const v=visits.view(key,pose);
          if (!v || visiblePortal(key) || !reachable.has(v.cell) || !reachable.has(v.point.objCellId) ||
              !clearDeparture(v.point) || !clearSpot(v.point)) continue;
          const d=distance(pose,v.point);
          if (d>5 && d<=96) add({...point(v.point,"revisit"),key:"view:"+key,
            lookForPortal:key,departure:leave},m.portals[key]?.cell?112:96);
        }
      }
      // A sighting through a wall can keep suggesting the same impossible
      // hunt. After repeated failures, still protect close defence and
      // any actual exit from the current survey.
      if (leave && leave!=="connections" && !street && !coolingExit && !blocked("recall") &&
          h.GetCurrentCombatMode()===1 &&
          typeof h.RecallToLifestone==="function" && hp()>=.9 && stam()>=.75 &&
          !live.some(p=>p.kind==="creature" && p.distance<30 &&
            (!stranded || p.distance<5 || p.objCellId===pose.objCellId)) &&
          !options.some(g=>g.departure || g.kind==="hunt" && !stranded)) return recoverRoute(leave);
      if (reachable && !escape) {
        // A dungeon can have travel portals and no outdoor boundary.
        // A cell centre is never an exit on its own.
        const passing=street && free && !shop && !busyLoot() && !options.some(g=>g.guid || g.plan) &&
          visits.passingBuilding(pose);
        if (street) add({...point(pose,"leave"),preferGround:true,...(passing && {passingBuilding:true})},
          loop || field || leave || passing?104:24);
        // Scout and route with the same floor evidence. A single
        // inaccessible gallery can otherwise waste a walk per room.
        const barriers=raisedBarriers(rooms,scoutBarriers(rooms,pose,exclude || undefined));
        const walkable=barriers.size ? reachableRooms(rooms,pose.objCellId,barriers) : reachable;
        for (const id of walkable) {
          if (id!==pose.objCellId && !m.visits[id] && !sideWall(rooms,id,barriers))
            add(point(roomCentre(graph,id),"scout"),28);
        }
        // If every new objective shares the same jammed approach, step
        // back to a recently occupied clear room on another branch.
        if (open && !options.length && !combat.underAttack() && !combat.locked && hp()>.85) {
          for (const p of refuges.values()) {
            if (p.objCellId===pose.objCellId || !open.has(p.objCellId) || c.now-p.at>90000 ||
                distance(pose,p)>36 || !clearSpot(p)) continue;
            add({...point(p,"revisit"),backtrack:true},32);
          }
        }
        // Only fill an idle gap after scouting and backtracking have
        // both run out. Never use an old payment as a live combat lead.
        if (free && !street && !stranded && !options.length && !returns.length && !shop && !busyLoot() &&
            !c.goal && !social.seeking() && hp()>=.95 && stam()>=.8 && clearSpot(pose) &&
            readPenalty()===c.lastPenalty) {
          const prior=visits.priorRoom(pose,p=>(open || reachable).has(p.objCellId) && clearSpot(p) &&
            !blocked("scout:"+tile(p)),(a,b)=>nextRoomOpen(rooms,exclude,a,b));
          if (prior) add({...point(prior,"scout"),paidRoom:true,priorRoom:true,shortCheck:true,
            ...(prior.pairedRoom && {pairedRoom:prior.pairedRoom})},32);
          if (!options.length) compareRoomPortals(pose,walkable,add);
        }
      }
    } else {
      const theta=m.bearing ?? random(m)*Math.PI*2;
      const here=xy(pose);
      const ground=!escape && model.huntingGround();
      const outgrown=ground && model.weakSite(ground);
      // Start only when free. Never interrupt a lock or a task. A short
      // combat tail with no remaining threats should not reverse a walk.
      const free=!escape && !redirect && !combat.locked &&
        !options.some(g=>g.guid || g.interaction || g.contact || g.returnPortal);
      const idle=free && !combat.underAttack();
      const other=options.some(g=>g.challenge) ? nearby.filter(p=>!options.some(g=>sameChallenge(g,p))) : nearby;
      const unsafe=hp()<.8?"health":stam()<.5?"stamina":suppliesLow()?"supplies":c.lastPenalty?"vitae":
        other.length && !skirting ? (other.some(p=>p.avoid || levelOf(p)>1.2*m.level)?"hazard":"group") : false;
      const provisioned=idle && hp()>=.92 && c.pack().kitUses>=6;
      const departing=provisioned && !unsafe && model.canExplore(ground);
      const committedWalk=departing && visits.inTransit(pose,track,model.eligibleOpening);
      if (!redirect && recoverForTravel(departing && !committedWalk &&
          !live.some(p=>p.kind==="creature" && p.distance<30))) return;
      const itinerary=!redirect && model.outing(ground,!committedWalk && provisioned && stam()>=.75,unsafe);
      const continuing=free && itinerary?.radius>300 &&
        !live.some(p=>p.kind==="creature" && p.distance<24);
      const trip=(idle || continuing) && itinerary && !model.promisingGround() ? itinerary : null;
      // Apply local pressure only to free walks. Preserve explicit leads,
      // recovery, combat, entrances, settlement checks and the return leg.
      const local=idle && !rest && !m.pending && (!itinerary || trip && !trip.back && !trip.toward);
      const run=m.discovery.smaller;
      const limited=local && !itinerary && !provisioned && hp()>=.98 && stam()>=.9 &&
        run?.lower>=16 && run.high>0 && run.high<.7*m.level && c.now-run.start>=180000 &&
        c.now>=run.at && c.now-run.at<60000 && !returns.length && !social.seeking() &&
        !social.lootTask() && !interested() && !(m.danger[tile(pose)]>c.now) &&
        !live.some(p=>p.distance<48 && ["shop","portal","creature"].includes(p.kind));
      const pressure=local && fieldPressure(m,pose,c.now,hazards,
        !c.lastPenalty && (limited || provisioned && stam()>=.75),model.siteLevel,limited);
      // A small remaining penalty can persist through a long walk past
      // familiar low returns. Change the bearing of an ordinary step
      // only. Leave the limits on destinations, trials and pulls intact.
      const recoveryHeading=unsafe==="vitae" && m.vitae>0 && m.vitae<=5 && m.vitae===c.lastPenalty &&
        passedSmall && (!ground || outgrown) && c.now-m.metrics.lastXpMs>=90000 &&
        hp()>=.95 && stam()>=.8 && !nearby.length &&
        !live.some(p=>p.kind==="creature" && p.distance<=48 &&
          (p.distance<=12 || !(levelOf(p)>0 && levelOf(p)<.7*m.level)));
      const canTurn=local && !itinerary && provisioned && (!unsafe || recoveryHeading) && stam()>=.75 &&
        m.lossAt==null && !(m.danger[tile(pose)]>c.now) &&
        !m.recentDeaths?.some(t=>c.now-t<600000) && !social.seeking() && !social.lootTask() && !interested();
      const canSearch=canTurn && !unsafe;
      const searching=canSearch && c.now-quietSince>=15000;
      const empty=searching && c.now-quietSince>=60000 && c.now-m.metrics.lastXpMs>=60000 &&
        emptyTrail(track,c.now,Math.max(quietSince,m.metrics.lastXpMs));
      const searched=empty || canSearch && !returns.length && !live.some(p=>p.kind==="creature" &&
        (p.distance<=24 || p.distance<=48 && !(levelOf(p)>0 && levelOf(p)<.7*m.level))) && dry.rechecked();
      const relief=local && !itinerary && !provision.seeking() && needsRelief() && hp()>=.9 && stam()>=.8 &&
        !shop && !busyLoot() && !social.seeking() && !social.lootTask() && !interested() &&
        !(m.danger[tile(pose)]>c.now) && !live.some(p=>p.kind==="creature" && p.distance<24);
      const toward=dry.direction(pose,(searching || relief) && (!ground || outgrown) && !returns.length &&
        !options.some(g=>g.objective || g.kind!=="revisit"),relief);
      const recheckedGround=searched && searched(ground);
      const cleared=outgrown || recheckedGround;
      // Reaching another familiar spawn should not reverse a safe free
      // walk. Only adjust already eligible short legs, never a return.
      const heading=canTurn && !toward && !returns.length &&
        (outgrown || passedSites.length || passedChases) ? openHeading(m.discovery.blocks,pose,m.bearing,h.s,m) : undefined;
      let passed=0;
      // Count independently verified fruitless walks even when their
      // return was already declined on price. Never score a site twice.
      if (searched) for (const site of passedSites) if (searched(site)) passed++;
      if (searched) for (const g of options) {
        if (g.kind!=="revisit" || g.guid || g.refuge || g.returnPortal || g.objective ||
            g.interaction || g.contact || g.crowded || g.hazard || !searched(g)) continue;
        g.score-=48;
        passed++;
      }
      const outside=p=>Math.max(0,distance(p,ground)-55);
      for (let i=0;i<12;i++) {
        const a=(theta+i*Math.PI/6)%(2*Math.PI), d=i%2?36:54;
        const x=here[0]+Math.cos(a)*d, y=here[1]+Math.sin(a)*d;
        if (Math.min(x,y)<0 || Math.max(x,y)>=outdoorSpan) continue;
        const q=worldToOutdoorCell(x,y,pose.z);
        const p={...q,objCellId:q.lb};
        const recent=m.visits[tile(p)]>c.now-180000 && m.visits[tile(p)];
        const closest=Math.min(50,...live.filter(t=>t.kind==="creature").map(t=>distance(p,t)));
        let bias=m.bearing==null ? 0 : Math.cos(a-theta)*12;
        if (Number.isFinite(heading)) bias+=18*Math.cos(a-heading);
        const overlap=escape?0:trailOverlap(track,c.now,here,[x,y]);
        // Search around a recent success without walking back and forth
        // over the exact same point. A dry search loses this bias.
        let search=ground && !cleared ? Math.max(-36,Math.min(36,outside(pose)-outside(p)))*
          Math.min(1,(ground.until-c.now)/60000)*(1-(pressure?.drive || 0)) : 0;
        const returningForXP=relief && toward && !crossings(pose,p,hazards,48) && !crossesOpening(pose,p,openings);
        if (toward && (relief?returningForXP:!exposed(pose,p,hazards))) {
          search=.8*(distance(pose,toward)-distance(p,toward));
          bias=0;
        } else if (trip && !exposed(pose,p,hazards)) {
          const delta=distance(p,trip.home)-distance(pose,trip.home);
          search=18+(trip.back?-delta:delta)*.8+(!trip.back && !m.visits[tile(p)]?12:0);
          if (trip.toward && !trip.back) {
            // A previous success only scores the next visible scouting
            // leg. Reassess proximity, safety and actual gains each turn.
            const gap=q=>Math.max(0,distance(q,trip.toward)-50);
            search=30+1.1*(gap(pose)-gap(p));
            bias=0;
          } else if (!trip.back) {
            // Choose a less travelled direction using only our own tracks.
            // Remember it across fights. Distant samples are for scoring,
            // never for route clearance or movement beyond this local leg.
            bias=Number.isFinite(trip.heading) ? 24*Math.cos(a-trip.heading) : 0;
            for (let step=72;step<=Math.min(360,trip.radius);step+=48) {
              const u=here[0]+Math.cos(a)*step, v=here[1]+Math.sin(a)*step;
              if (Math.min(u,v)<0 || Math.max(u,v)>=outdoorSpan) {bias-=32;break;}
              const key=outdoorTile(u,v);
              if (m.danger[key]>c.now) bias-=20;
              else if (!m.visits[key]) bias+=3;
              else if (m.visits[key]>c.now-1800000) bias-=4;
            }
          }
        }
        const shelter=Math.min(35,...live.filter(t=>t.kind==="shop" || t.kind==="door").map(t=>distance(p,t)));
        const forward=escape?Math.min(25,distance(escape.from,p)-distance(escape.from,pose)):0;
        const repeat=Math.max(recent?priorities.repeatPenalty:0,.7*overlap);
        add({...point(p,"scout"),bearing:a,...(trip && {outing:trip.back?"back":"out"}),
          ...(returningForXP && {relief:true}),
          ...(Number.isFinite(heading) && {freshHeading:true,...(recoveryHeading && {recoveryHeading:true})})},
          escape?closest+forward:priorities.frontier+random(m)*5+
          (trip?.back?0:bias)+search+shelter/3-repeat*(trip?.back ? .25 : 1));
      }
      if (passed || recheckedGround) for (const g of options)
        if (g.kind==="scout" || g.kind==="revisit")
          g.emptySearch={passed,cleared:!!recheckedGround,...(!empty && {rechecked:true})};
      if (pressure) for (const g of options) if ((g.kind==="scout" || g.kind==="revisit") &&
          !g.interaction && !g.returnPortal && !g.contact && !isEnvCellId(g.objCellId)) {
        const area=pressure.area?.(g), trail=pressure.trail?.(g);
        if (area) g.areaShift=area;
        if (trail) g.trailShift=trail;
        g.fieldShift=pressure.shift(g)+(area || 0)+(trail || 0);
        g.coverageDrive=Math.round(pressure.drive*100);
        if (limited && g.coverageDrive) g.limited=true;
        g.score+=g.fieldShift;
      }
    }
    if (!escape) model.plan(options,items);
    // Only collision surfaces in the immediate client neighbourhood.
    // Never wait on a mesh or infer an interactive object from a wall.
    const walls=indoor?[]:wallsAt(pose);
    const solid=walls.length?doorWalls(walls,passage.observe(live)).solid:[];
    const skipped={};
    const choices=fieldRoutes(options,pose,terrain,solid,null,skipped,h.s).sort((a,b)=>b.score-a.score);
    const optional=!escape && !redirect && !indoor && !returns.length && !social.seeking();
    function refine(turns) {
      const pool=[];
      for (const p of turns) add({...point(p,"scout"),bearing:p.bearing},priorities.frontier,pool);
      return fieldRoutes(pool,pose,terrain,solid,null,null,h.s,{strict:true});
    }
    // Legacy contact forecasts remain in the replay diagnostics. Only
    // measured rates can re-order free economic opportunities here.
    const freeStep=optional && !combat.locked && !rest && !shop &&
      !m.pending && !m.discovery.outing && !busyLoot() && !social.lootTask() && !returning;
    const freeChoice=freeStep && !combat.underAttack();
    const run=m.discovery.smaller;
    const intent=freeChoice && fieldPlan.intent({health:hp(),stamina:stam(),vitae:c.lastPenalty,
      stock:stock.kitUses+(carriedHealth?1:0)});
    const ranked=freeChoice ? rates.rank(choices,{free:true,walk:walkingCost(track,c.now),groupAt,intent,
      local:intent?.local || 0,
      health:hp(),stock:stock.kitUses+(carriedHealth?1:0),vitae:c.lastPenalty,
      threats:nearby.length,dry:c.now-(m.economy.productive ?? m.metrics.lastXpMs ?? 0),
      trivial:run && c.now-run.at<120000 && run.kills>0 ? run.lower/run.kills : 0,
      familiar:Math.min(1,(c.now-(m.discovery.blocks?.last ?? c.now))/180000)}) : choices;
    let g=optional ? study.compare(ranked) : ranked[0];
    // A speculative exit can outrank a local hunt after a long approach
    // or a pause between spawns. Keep the exit if nothing safe remains.
    if (rooms && !street && !loading && !redirect && !c.goal && g && optionalPortal(g) &&
        !escape && !rest && !shop && !m.pending && !combat.locked && !combat.underAttack() &&
        !returns.length && !busyLoot() && !social.seeking() && !social.lootTask() && !interested() &&
        visits.sampling(pose) && hp()>=.9 && stam()>=.75 && c.pack().kitUses>=6 &&
        !crossingsSeen.stranded() && !ranked.some(q=>q.departure || q.objective || q.plan || q.recheck)) {
      const better=ranked.find(q=>optionalWalk(q) && !q.interaction && q.score>0 &&
        (q.paidRoom || q.kind==="hunt" && q.distance<=24 && levelOf(q)>0 && !q.forSupplies ||
          q.kind==="scout" && q.distance<=36 && !m.visits[q.objCellId] && clearSpot(q)));
      if (better) g=better;
    }
    // Reserve longer approaches for work worth the walk. Only a
    // previously eligible empty-room scout can take the place of an
    // ordinary search or a distant pursuit of a smaller opponent.
    if (rooms && !street && !redirect && !loading && !escape && !rest && !shop && !m.pending &&
        !c.goal && !returns.length && !combat.locked && !combat.underAttack() && !busyLoot() &&
        !social.lootTask() && !social.seeking() && hp()>=.9 && stam()>=.75 && pose.cellResolved!==false &&
        g && optionalWalk(g) && !g.interaction && !g.paidRoom && !g.forSupplies && !g.challenge &&
        (g.kind==="scout" && !g.guid || g.kind==="hunt" && g.distance>8 &&
          levelOf(g)>0 && levelOf(g)<.7*m.level) && visits.huntingInside(pose) &&
        !ranked.some(q=>q.objective || q.plan || q.interaction || q.contact || q.departure ||
          q.paidRoom || q.returnPortal || q.recheck))
      g=shorterScout(rooms,pose,ranked,exclude,priorities.distanceCost) || g;
    let landing;
    // A long outdoor dry spell can make a speculative onward portal
    // win as soon as the first room loads. Let a fresh interior offer
    // its own evidence before taking that particular fallback.
    if (indoor && !street && !redirect && !c.goal && g && optionalPortal(g) &&
        !ranked.some(q=>q.objective || q.plan || q.interaction || q.contact || q.recheck || q.departure)) {
      const look=firstRoomReady(pose);
      const hunt=ranked.find(q=>q.kind==="hunt");
      if (!hunt && look && (waitForFloor(look) || look.hub && look.ms<8000)) return;
      if (!hunt && look && !look.hub && rooms && !loading) {
        const room=ranked.find(q=>q.kind==="scout" && !q.guid && !q.refuge &&
          !m.visits[q.objCellId] && q.distance<=24 && firstRoomPath(pose,q,rooms,exclude));
        if (room) g={...room,firstRoom:true};
      }
      // Seeing residents is a reason to finish looking. It grants no
      // new fight. Use the best ordinary eligible nearby hunt or a
      // flat, clear branch. Bound the wait for identification and cells.
      if (!look && live.some(p=>p.kind==="creature" && p.distance<=48 &&
          p.objCellId>>>16===pose.objCellId>>>16)) {
        const survey=firstRoomReady(pose,"survey");
        if (survey && !survey.hub) {
          if (rooms && !loading && hunt && hunt.distance<=24 && hunt.score>0 && levelOf(hunt)>0 &&
              !hunt.enter && !hunt.forSupplies && open?.has(hunt.objCellId) &&
              !live.some(p=>p.kind==="portal" &&
                firstBlockingDisk(portalDisk(pose),portalDisk(hunt),[portalDisk(p)]))) g=hunt;
          else if (rooms && !loading && (!hunt || hunt.distance>24)) {
            const room=ranked.find(q=>q.kind==="scout" && !q.guid && !q.refuge && optionalWalk(q) &&
              !m.visits[q.objCellId] && q.distance<=24 && clearBranch(pose,q,rooms,exclude));
            if (room) g={...room,surveyRoom:true};
          }
          if (g.kind==="portal" && (!hunt && waitForFloor(survey) || survey.ms<8000)) return;
        }
      }
      // Distinguish a slow load from a loaded room with no close scout.
      const visit=g.kind==="portal" && visits.firstLook(pose);
      if (visit) landing={ms:visit.ms,floor:loading?"pending":rooms?"ready":"missing",
        scouts:ranked.filter(q=>q.kind==="scout" && q.distance<=24).length,
        unknown:live.filter(q=>q.kind==="creature" && !levelOf(q) && q.distance<=48).length};
    }
    if (rooms && !street && !redirect && !loading && !c.goal && g?.kind==="scout" &&
        !g.guid && !g.firstRoom && !g.paidRoom && optionalWalk(g) && !g.interaction && g.distance<=24 &&
        live.some(p=>p.kind==="portal" && isEnvCellId(p.objCellId) &&
          p.objCellId>>>16===pose.objCellId>>>16 && firstBlockingDisk(portalDisk(pose),portalDisk(g),[portalDisk(p)]) &&
          markerVisible(p.guid,p.flags) && reportsContact(h.TryGetObjectState?.(p.guid))) &&
        nextRoomOpen(rooms,exclude,pose.objCellId,g.objCellId) &&
        !ranked.some(q=>q.objective || q.plan || q.interaction || q.contact || q.recheck ||
          q.departure || q.paidRoom || q.kind==="hunt") && firstRoomReady(pose,"skirt")?.hub===false) {
      const other=ranked.find(q=>q!==g && q.kind==="scout" && !q.guid && optionalWalk(q) &&
        !q.interaction && q.distance<=24 && !m.visits[q.objCellId] && clearBranch(pose,q,rooms,exclude));
      g=other ? {...other,skirtPortal:true} : {...g,portalInPath:true};
    }
    if (rooms && !street && !redirect && (escape ? g?.refuge :
        g?.kind==="scout" && !g.guid && optionalWalk(g) && visits.interior(pose)))
      g=clearRoomChoice(pose,rooms,exclude,ranked,g);
    // Retain a lone way out. When another reachable departure has
    // already qualified, try it before a recently dangerous landing.
    if (indoor && g?.departure && visits.exposedLanding(g.lookForPortal || g.key))
      g=ranked.find(p=>p.departure && !visits.exposedLanding(p.lookForPortal || p.key)) || g;
    if (indoor && g?.returnPortal && reachable && visits.exposedLanding(g.returnPortal))
      g=ranked.find(p=>p.kind==="portal" && p.returnPortal && p.guid && p.distance<=60 &&
        reachable.has(p.objCellId) && outdoorLanding(m.portals[p.returnPortal]?.cell) &&
        !visits.exposedLanding(p.returnPortal) && clearDeparture(p) && !(m.danger[tile(p)]>c.now) &&
        !live.some(q=>q.kind==="portal" && q.guid!==p.guid && distance(q,p)<3) &&
        c.portalBook.read(p,p.returnPortal,undefined,true) && c.portalBook.allows(p.returnPortal)) || g;
    if (optional && field && intent?.mode!=="hunt" && !g?.economics && !c.lastPenalty && g?.kind==="revisit" && !combat.locked && !combat.underAttack() && !rest && !m.pending &&
        !nearby.length && hp()>=.92 && stam()>=.75 && c.pack().kitUses>=6 &&
        !interested() && !social.lootTask() && !model.promisingGround())
      g=onwardChoice(ranked,m,pose,c.now,model.siteLevel,h.s);
    // Prefer leaving known ground at every free decision. The player
    // need not earn a streak on the very opponents it is passing up.
    // While recovering, change only the direction of an existing short
    // scout. Require stable health and give every creature a wide berth.
    const recovering=hp()<.9 && hp()>=.8 && optional && g?.kind==="scout" &&
      !c.lastPenalty && c.now-stableSince>=30000 && c.now-m.metrics.lastXpMs>=45000 &&
      stam()>=.75 && c.pack().kitUses>=6 && !live.some(p=>p.kind==="creature" && p.distance<24);
    const restoring=optional && g?.kind==="scout" && visits.recoveringDirection() &&
      c.lastPenalty<=5 && !openings.length &&
      !live.some(p=>p.kind==="creature" && p.distance<(stam()>=.8?24:48));
    if (optional && !g?.relief && (g?.kind==="scout" || g?.kind==="revisit" && model.weakSite(m.sites[tile(g)])) &&
        !combat.locked && !combat.underAttack() && !shop && !rest && !m.pending &&
        !m.discovery.outing && !social.interested(committed) && !social.lootTask() && !busyLoot() &&
        (hp()>=.9 || recovering) && (stam()>=.65 || restoring) && c.lastPenalty<20 && m.lossAt==null &&
        !m.recentDeaths?.some(t=>c.now-t<120000)) {
      // If already taking a free step, steady health can preserve an
      // existing distant bearing. Never initiate travel while recovering.
      const resume=hp()>=.9 && hp()<.95 && g.kind==="scout" && c.now-stableSince>=30000 &&
        !openings.length && !live.some(p=>p.kind==="creature" && p.distance<24);
      const supplied=stam()>=.8 && c.pack().kitUses>=6;
      const destination=intent?.returning && hp()>=.95 && supplied && c.lastPenalty<=5 &&
        !interested() && fieldPlan.direction(pose);
      const fieldBearing=destination && !live.some(p=>p.kind==="creature" && p.distance<48) && destination;
      const entrance=((hp()>=.95 || resume) && supplied || restoring && c.pack().kitUses>=6) &&
        !interested() && !(m.danger[tile(pose)]>c.now) &&
        visits.direction(pose,track,model.eligibleOpening,resume || restoring,
          !!fieldBearing?.committed && c.lastPenalty===0 && m.vitae===0);
      const supplyLead=!entrance && hp()>=.95 && stam()>=.8 && suppliesLow() &&
        !interested() && !live.some(p=>p.kind==="creature" && p.distance<48) &&
        provision.direction(pose);
      if (entrance || supplyLead) fieldPlan.cancel(entrance?"entrance":"supplies");
      const market=m.discovery.sellers && !entrance && !supplyLead && !fieldBearing && supplied && !suppliesLow() &&
        hp()>=.95 && c.lastPenalty<=5 && c.lastPenalty===m.vitae && readPenalty()===c.lastPenalty &&
        !blocked("market") && !blocked("marketMaterials") && !visits.searchKey() && !provision.seeking() &&
        !loading && !preparing && !social.seeking() && !interested() && !live.some(p=>
          p.kind==="shop" && p.distance<=60 || p.kind==="creature" && p.distance<48) &&
        !(m.danger[tile(pose)]>c.now) && merchants.direction(pose,track,shoppingList);
      const lead=entrance || supplyLead || fieldBearing || market;
      const short=recovering || lead?.continuing;
      const avoid=short?live:live.filter(p=>p.kind==="creature" && (!levelOf(p) || hazards.includes(p)));
      const limit=Math.min(54,g.distance)+.01;
      const provisioned=(!c.lastPenalty || intent?.overmatched && c.lastPenalty<15) &&
        hp()>=.95 && supplied;
      if (stam()>=.65 || entrance) {
        // No GUID, level, route or target permission follows a blip.
        // One ordinary scout can give the next survey a better view.
        const glance=compassPeer?.at===c.now && !lead && !short && freeChoice && provisioned &&
          c.lastPenalty===0 && m.vitae===0 && !blocked("glance") && !interested() && !returns.length &&
          !loading && !preparing && !provision.seeking() && !openings.length && !social.seeking() &&
          !intent?.returning && intent?.mode!=="hunt" && fieldWalk(g) && !g.relief && !g.emptySearch &&
          c.now-m.metrics.lastXpMs>=60000 && pose.cellResolved!==false && compassPeer;
        const retry=!lead && !glance && freeChoice && !short && hp()>=.95 && supplied &&
          !loading && !preparing && !provision.seeking() && !interested() && !returns.length &&
          c.lastPenalty<=5 && m.vitae===c.lastPenalty && interruptedWalks.retryCost(c.now,pose,m);
        // Price the remaining clear bearings together. After repeated
        // interruptions, replacing the winning step later can lose all
        // information about the direction of unexplored ground.
        const screenRetry=retry && intent?.mode==="explore" && !intent.returning &&
          !m.discovery.outing && !openings.length && pose.cellResolved===true &&
          g.kind==="scout" && fieldWalk(g) && !g.relief && !g.emptySearch &&
          !g.departure && !g.streetStep && !live.some(p=>p.kind==="creature") &&
          readPenalty()===c.lastPenalty;
        let screened=0;
        const clear=p=>{
          if (short && !(p.distance<=limit) || crossings(pose,p,avoid,short?(restoring?48:24):18) ||
              crossesOpening(pose,p,openings)) return false;
          if (!(entrance || screenRetry) || !interruptedWalks.crosses(c.now,pose,p)) return true;
          screened++;
          return false;
        };
        const offsetSteps=freeChoice && entrance && !short &&
          (provisioned && c.lastPenalty===0 && m.vitae===0 || entrance.advanceTurn || entrance.loopStart>=0) &&
          !loading && !preparing && !provision.seeking() && pose.cellResolved!==false ?
          first=>interruptedWalks.offsetSteps(c.now,pose,first,refine)?.filter(q=>
            fieldWalk(q) && !crossings(pose,q,live,48)) : undefined;
        // A paid return owns its heading and is not a free scout. Both
        // kinds of search can test terrain after a measured circuit.
        const contour=entrance && !short && skipped.steep>0 && c.now>=nextRidge &&
          (freeChoice || optional && returning && !busyLoot() && !m.discovery.outing) &&
          provisioned && c.lastPenalty===0 && m.vitae===0 && !loading && !preparing &&
          !provision.seeking() && !openings.length && !hard.length && fieldWalk(g) &&
          !live.some(p=>p.kind==="creature" && p.distance<48) ? ()=>{
            nextRidge=c.now+15000;
            const step=ridgeStep(pose,entrance,h.s,walls);
            if (!step) return;
            const [q]=refine([step]);
            if (fieldWalk(q) && !crossings(pose,q,live,48)) return q;
          } : undefined;
        const course=!lead && destination?.committed && freeChoice && fieldWalk(g) && g.kind==="scout" &&
          !g.emptySearch && pose.cellResolved!==false && !loading && !preparing && !provision.seeking() &&
          !openings.length && !companyRisk.length && !hard.length && c.lastPenalty===0 && destination;
        // Recovery still needs a way around a ridge. Preserve the current
        // plan and only reconsider the geometry of a free, quiet scout.
        const clearRecovery=c.lastPenalty>0 && c.lastPenalty<15 && m.vitae===c.lastPenalty &&
          supplied && hp()>=.95 && c.now-stableSince>=30000 && c.now-quietSince>=45000 &&
          !live.some(p=>p.kind==="creature") && readPenalty()===c.lastPenalty;
        const survey=!lead && !short && freeChoice &&
          (provisioned && c.lastPenalty===0 && m.vitae===0 || clearRecovery) &&
          !interested() && !loading && !preparing && !provision.seeking() &&
          !openings.length && !companyRisk.length && !hard.length && fieldWalk(g) &&
          !live.some(p=>p.kind==="portal" && p.distance<60) ? (since,unseen,avoid,stalled)=>{
            const route=surveyRidge(pose,c.now,since,h.s,walls,unseen,avoid,stalled && skipped.steep>0);
            if (!route) return;
            const [step]=refine([route.point]);
            if (fieldWalk(step) && !crossings(pose,step,live,48) && !interruptedWalks.crosses(c.now,pose,step))
              return {step,block:route.block,left:route.left};
          } : undefined;
        const skirt=(freeChoice || optional && returning) && !short && entrance?.skirtSince>=0 &&
          fieldWalk(g) && supplied && c.now-stableSince>=12000 &&
          !loading && !preparing && !provision.seeking() && !interested() &&
          !companyRisk.length && readPenalty()===c.lastPenalty &&
          !live.some(p=>p.kind==="portal" && p.distance<60) ?
          (avoid,stalled)=>{
            const since=Math.max(stableSince,entrance.skirtSince,m.metrics.lastXpMs || 0);
            // Only local warnings can intersect the bounded terrain search.
            const [x,y]=xy(pose);
            const local=avoid.filter(([a,b])=>Math.hypot(a-x,b-y)<=288);
            if (local.length>16) return;
            const view=interruptedWalks.skirt(c.now,pose,entrance,since,local);
            if (!view) return;
            const route=surveySkirt(pose,c.now,since,h.s,walls,null,
              local,stalled && view.ready,view);
            if (!route) return;
            const [step]=refine([route.point]);
            if (fieldWalk(step) && !crossings(pose,step,live,24) && !interruptedWalks.crosses(c.now,pose,step))
              return {step,left:route.left};
          } : undefined;

        g=frontierChoice(g,ranked,m,pose,c.now,clear,lead,provisioned?model.siteLevel:undefined,hard,
          {session:h.s,track,intent,glance,retry,offsetSteps,contour,course,live,survey,skirt,
            terrainFallback:skipped.terrainFallback,
            recoverySurvey:clearRecovery ? quietSince : undefined,
            quietSince:!lead && freeChoice && !short && provisioned && !c.lastPenalty && !m.vitae &&
              !loading && !preparing && !provision.seeking() && !openings.length &&
              fieldWalk(g) ? quietSince : undefined,
            pocket:interruptedWalks.leftBehind(c.now,pose,m)});
        if (returning && entrance && !short && !g.frontier && fieldWalk(g)) {
          const steps=interruptedWalks.returnSteps(c.now,pose,g,entrance,refine);
          if (steps?.length) {
            const forward=q=>fieldWalk(q) && !q.relief && !q.emptySearch &&
              !crossings(pose,q,live,48) && clear(q);
            g=frontierChoice(g,steps,m,pose,c.now,forward,entrance,undefined,hard,{session:h.s,track});
            if (g.frontier?.entrance) g.frontier.short=true;
          }
        }
        if (screened && (g.frontier?.entrance || screenRetry && g.frontier?.block!=null))
          g.frontier.screened=screened;
      }
      if (recovering && g.frontier) g.frontier.recovering=true;
    } else if (freeChoice && c.lastPenalty>=20 && m.vitae===c.lastPenalty &&
        g?.kind==="scout" && fieldWalk(g) && !g.relief && !g.narrow && !g.hazard &&
        !loading && !provision.seeking() && !interested() && !openings.length &&
        hp()>=.95 && stam()>=.8 && c.pack().kitUses>=6 && m.lossAt==null && m.recoveringSince==null &&
        c.now-stableSince>=30000 && c.now-quietSince>=15000 &&
        c.now-m.economy.productive>=180000 &&
        !m.recentDeaths?.some(t=>c.now-t<120000) && !model.huntingGround()) {
      // A serious penalty still rules out expeditions. On a long empty
      // walk we can leave familiar ground on an equally short clear step.
      const limit=Math.min(54,g.distance)+.01;
      g=frontierChoice(g,ranked,m,pose,c.now,q=>fieldWalk(q) && q.distance<=limit &&
        !q.relief && !crossings(pose,q,live,48),undefined,undefined,hard,{session:h.s,track});
      if (g.frontier) g.frontier.recoverySearch=true;
    }
    // A lost sighting may change only a free walking choice. Use a
    // different already-ranked clear leg or leave the choice intact.
    if (optional && g?.kind==="scout" && isFreeWalk(g) && fieldWalk(g) &&
        !g.frontier?.entrance && !g.frontier?.supplier && !g.frontier?.fieldReturn &&
        !m.discovery.outing && !social.lootTask() && !shop && !busyLoot()) {
      const other=interruptedWalks.alternative(c.now,pose,g,ranked,m,q=>
        q.kind==="scout" && fieldWalk(q) &&
        !q.hazard && !q.narrow && !q.crowded && !q.closeGroup && !q.avoid && !q.frontier?.entrance &&
        !(m.danger[tile(q)]>c.now) && (!g.relief || q.relief) &&
        (!g.frontier?.recoverySearch || q.distance<=g.distance+.01 && !crossings(pose,q,live,48)) &&
        (hp()>=.9 || q.distance<=g.distance+.01 && !crossings(pose,q,live,24)) &&
        !crossings(pose,q,hazards,48) && !crossesOpening(pose,q,openings));
      if (other) g={...other,avoidedRecent:true};
      if (freeChoice && !g.relief && !provision.seeking() && !intent?.returning &&
          intent?.mode!=="hunt" && !returning && !interested() && !loading &&
          hp()>=.95 && stam()>=.8 && c.pack().kitUses>=6 && c.lastPenalty<20 &&
          m.lossAt==null && !m.recentDeaths?.some(t=>c.now-t<120000))
        g=interruptedWalks.departure(c.now,pose,g,ranked,m,track,h.s,q=>
          fieldWalk(q) && !crossings(pose,q,hazards,48) &&
          !crossings(pose,q,live.filter(p=>p.kind==="creature" && !levelOf(p)),24) &&
          !crossesOpening(pose,q,openings),refine) || g;
    }
    if (closingFoe && closingFoe.at===c.now && freeStep && (freeChoice || closingFoe.closingUnderPressure) &&
        !preparing && !interested() && !loading &&
        g?.kind==="scout" && fieldWalk(g) && !g.relief && !g.frontier?.entrance &&
        !g.frontier?.supplier && !g.frontier?.fieldReturn && !g.frontier?.continuing) {
      const other=giveRoom(pose,g,ranked,closingFoe,solid);
      if (other) g=other;
    }
    if (g?.detourHeading?.stalls && freeChoice && !c.goal && !preparing && !returning &&
        ready() && c.now-quietSince>=5000 && !study.hitAfter(c.now-15000,15000) &&
        h.GetCurrentCombatMode()===1 && !h.GetBusyState() && !h.snap.castBusy &&
        !practice.busy() && !armor.busy() && !returns.length && !interested() &&
        typeof h.RecallToLifestone==="function" && h.has?.("RecallToLifestone")!==false &&
        router.state!=="WALK" && router.state!=="PORTAL" && clearSpot(pose) && grounded(pose) &&
        !live.some(p=>p.distance<=60 && ["creature","shop","attune","portal"].includes(p.kind))) {
      const order=detourRecall(m,pose,g,c.now);
      if (order) {
        m.cooldown.recall=c.now+recallBackoff;
        m.cooldown.detourRecall=c.now+3*REVIEW_MS;
        return issue(order,()=>h.RecallToLifestone());
      }
    }
    if (!g && open && !redirect) crossingsSeen.noAlternative();
    if (!g && skirting && !redirect) model.outing(null,false,"blocked");
    if (!g) return;
    if (redirect) {
      // A hint can be visible yet unreachable or outranked. Keep walking
      // until a different actionable interaction actually wins the choice.
      if (g.key===c.goal.key) return;
      if (redirect==="entrance") {
        if (g.kind!=="portal" || !(g.untried || g.repeatVisit) || g.key!==visits.searchKey()) return;
        g.sightedOnWalk=true;
      } else if (redirect==="shop" || redirect==="ingredients") {
        if (g.kind!=="shop" || !(redirect==="shop"?g.resupply:g.ingredients)) return;
        g.passing=true;
      } else if (!g.interaction && !g.contact && !g.returnPortal) return;
      stop();
    }
    if (g.bearing!=null && !escape) m.bearing=g.bearing;
    c.goal={...g,start:c.now,xp:m.lastXp};
    if (g.kind==="portal" && g.enter) visits.priceDoorway(c.goal);
    if (g.challenge?.recovery) m.cooldown.recoveryTrial=c.now+REVIEW_MS;
    if (g.fieldSurvey) m.cooldown.fieldSurvey=c.now+REVIEW_MS;
    if (g.frontier?.glance) m.cooldown.glance=c.now+60000;
    if (!escape) rates.selected(g,freeChoice);
    if (!escape && g.frontier?.fieldReturn) fieldPlan.selected(g);
    if (g.ingredients && !g.secondMaterial && !blocked("materialWalk")) {
      c.goal.localMaterial=true;
      m.cooldown.materialWalk=c.now+REVIEW_MS;
    }
    if (g.kind==="shop") merchants.cancel("visible");
    else if (g.frontier?.entrance || g.frontier?.fieldReturn) merchants.cancel("diverted");
    if (g.kind==="shop" && blocked("market")) {
      m.cooldown.secondShop=c.now+180000;
      otherShop=undefined;
    }
    if (g.forSupplies) {
      const src=m.discovery.sources[g.wcid+":"+g.forSupplies];
      src.tried=src.at;
      m.cooldown.sourceTrial=c.now+600000;
    }
    if (g.paidRoom) visits.checkedRoom(g);
    if (g.untried || g.repeatVisit) m.cooldown.untriedPortal=c.now+60000;
    if (g.accessLead) m.cooldown.accessLead=c.now+600000;
    if (!escape) model.selected(c.goal);
    if (indoor) c.goal.enteredRooms=new Set([pose.objCellId]);
    emit("decision",{...g,source:origin(g),retreat:!!escape,...(field && {field:true}),
      ...(landing && {landing}),
      ...(passedChases && {passedChases}),
      ...(passedDetours && {passedDetours}),
      ...(passedCostly && {passedCostly}),
      ...(passedSites.length && {passedSites:passedSites.length}),
      ...(skipped.water && {waterCrossingsAvoided:skipped.water}),
      ...(g.frontier?.entrance && skipped.steep>0 && {slopesAvoided:skipped.steep}),
      ...(skipped.walls && {wallCrossingsAvoided:skipped.walls})});
  }
  // Compare the initial direction, not distance to a long endpoint.
  // A side step can still leave a fast pursuer within striking range.
  function giveRoom(pose,g,ranked,foe,solid) {
    const [x,y]=xy(pose),[u,v]=xy(foe),dx=x-u,dy=y-v,r=Math.hypot(dx,dy);
    if (!(r>=.5)) return;
    const away=q=>{
      const [a,b]=xy(q),s=Math.hypot(a-x,b-y);
      return s>0?((a-x)*dx+(b-y)*dy)/(s*r):0;
    };
    const before=away(g);
    if (before>=.75) return;
    const eligible=q=>q.kind==="scout" && q!==g && fieldWalk(q) && !q.relief &&
      q.distance>=12 && q.distance<=54.01 && !q.hazard && !q.narrow && !q.crowded &&
      !q.closeGroup && !q.avoid && !(m.danger[tile(q)]>c.now) &&
      away(q)>=Math.max(.75,before+.2) && !crossings(pose,q,hard,48) &&
      !crossings(pose,q,live,24) && !crossesOpening(pose,q,openings);
    const first=ranked.find(eligible);
    if (!first) return;
    // With two extreme threats in view a turn may need to keep going.
    // Inspect the next stretch only to compare already clear steps.
    // A missing height is no evidence for or against a continuation.
    const extension=q=>{
      const [a,b]=xy(q), d=Math.hypot(a-x,b-y);
      if (!(d>=12 && d<=54.01)) return;
      const u=a+18*(a-x)/d, v=b+18*(b-y)/d;
      if (!(u>=0 && u<outdoorSpan && v>=0 && v<outdoorSpan)) return;
      const p=worldToOutdoorCell(u,v,pose.z);
      const tip={...p,objCellId:p.lb,kind:"scout",distance:18};
      let missing=false;
      const height=(i,j)=>{
        const z=terrain(i,j);
        if (!Number.isFinite(z)) missing=true;
        return z;
      };
      const open=fieldRoutes([tip],q,height,solid,null,null,h.s,{strict:true});
      if (missing) return;
      if (!open.length) return false;
      if (!(m.danger[tile(tip)]>c.now) && !crossings(q,tip,hard,48) &&
          !crossings(q,tip,live,24) && !crossesOpening(q,tip,openings)) return true;
    };
    const limit=trialCeiling(m.level);
    const further=terrain && foe.distance<=12 &&
      hard.some(p=>p.guid!==foe.guid && p.at===c.now && p.resolvedNear && beyondTrials(p,limit)) &&
      extension(first)===false && ranked.find(q=>q!==first && eligible(q) &&
        away(q)>=away(first)-.15 && extension(q)===true &&
        fieldRoutes([q],pose,terrain,solid,null,null,h.s,{strict:true}).length);
    const other=further || first;
    const early=foe.distance>24 && !foe.closingUnderPressure && foe.closingGap!=null;
    return {...other,clearanceTurn:{metres:Math.ceil(foe.distance),estimated:!foe.level,
      ...(further && {continuation:true}),
      ...(foe.closingUnderPressure && {underPressure:true}),
      ...(early && {projected:foe.closingGap}),
      approaching:!!(foe.approaching || foe.closingUnderPressure),
      before:Math.round(before*100),after:Math.round(away(other)*100)}};
  }
  function expired(g,pose) {
    // The default deadline can expire mid-walk on a long indoor route.
    // Only a new occupied cell on this walk extends it. Reissued legs,
    // bouncing between rooms and a door response alone buy no time.
    if (c.now-g.start>120000 || c.now-(g.advancedAt ?? g.start)>35000) return true;
    const id=pose.objCellId;
    if (g.enteredRooms && isEnvCellId(id) && !g.enteredRooms.has(id) &&
        router.state==="WALK" && router.route.slice(Math.max(0,router.leg-3),router.leg+2).some(l=>l.lb===id)) {
      g.enteredRooms.add(id);
      g.advancedAt=c.now;
    }
    return false;
  }
  function recoverRoute(reason,walking=false) {
    // The spell is an alternative only after ordinary travel is already
    // stranded. A failed trial leaves the regular recovery available.
    if (!blocked("spellRecall") && h.GetCurrentCombatMode()===1 && practiceSafe() &&
        !returns.length && !social.interested(committed) && clearSpot(h.snap.pose) &&
        practice.plan(items,known,true,true)) {
      m.cooldown.spellRecall=c.now+900000;
      stop();
      return;
    }
    if (typeof h.RecallToLifestone!=="function") return;
    // Only an ordinary outdoor walk can establish this receipt. Keep
    // the exact order in this session, never infer it from a cooldown.
    const home=m.sanctuary, here=h.snap.pose;
    const departed=walking && !m.pending && !blocked("recall") && !combat.underAttack() &&
      home?.wcid>0 && Number.isSafeInteger(home.at) && home.at>=0 && home.at<c.now &&
      isOutdoorCell(home.objCellId) && here?.cellResolved===true && isOutdoorCell(here.objCellId) &&
      distance(home,here)>144 && m.lossAt==null && m.recoveringSince==null;
    m.cooldown.recall=c.now+recallBackoff;
    issue({kind:"recall",key:"recall",reason},()=>h.RecallToLifestone());
    if (departed && m.pending?.kind==="recall" && m.pending.sent===c.now)
      walkRecall={order:m.pending,home,bound:home.at,until:m.cooldown.recall};
  }
  // Keep the selected merchant, the final approach and the live
  // transaction checks. Only the intervening walk can be corrected.
  const shopWalk=g=>g.kind==="shop" && g.guid && g.wcid && !g.issued && !shop && !m.pending &&
    isEnvCellId(g.objCellId) && safeEnquiry(g) && live.some(p=>p.kind==="shop" &&
      p.guid===g.guid && p.wcid===g.wcid && p.objCellId===g.objCellId && distance(p,g)<2);
  const canRoute=(g,final=false)=>optionalWalk(g) ||
    !final && !g.objective && !g.plan &&
      (supplyChest(g) || leavingPortal(g) || shopWalk(g) || g.kind==="leave" && g.preferGround);
  function clearBend(pose,leg,g) {
    const other=live.filter(p=>p.kind==="portal" && p.guid!==g.guid && isOutdoorCell(p.objCellId));
    const point={...leg,objCellId:leg.lb};
    return isOutdoorCell(pose.objCellId) && pose.cellResolved!==false && isOutdoorCell(leg.lb) &&
      distance(point,g)<=48 &&
      !(m.danger[tile(point)]>c.now) && !crossings(pose,point,live,24) &&
      !crossesOpening(pose,leg,other.map(portalDisk));
  }
  function quietCourt(pose,g) {
    return g.kind==="portal" && g.streetStep && (g.untried || g.repeatVisit) &&
      !g.lookForPortal && !g.paidRoom && !escape && !combat.locked && !combat.underAttack() &&
      !m.pending && grounded(pose) && hp()>=.95 && stam()>=.8 &&
      !live.some(p=>p.kind==="creature" && p.distance<=48);
  }
  // Keep the next doorway as evidence while the walker has only an
  // outdoor leg. A different door still needs a complete indoor path.
  function courtApproach(pose,g,plan,exclude,walls,first,inward) {
    if (!inward?.doorway || g.avoidEntrance || !quietCourt(pose,g)) return;
    const path=(target,inside)=>{
      const via=courtWalk(walls,pose,target,inside,terrain,h.s);
      if (!via || ![...via,target].every((leg,i)=>clearBend(i?
          {...via[i-1],objCellId:via[i-1].lb}:pose,leg,g))) return;
      return via;
    };
    const via=path(first,inward);
    if (via) return {via,inward};
    const other=route(plan,pose,{...g,avoidEntrance:g.streetStep},exclude,terrain);
    if (!other?.length || !isOutdoorCell(other[0].lb)) return;
    const outside={...other[0],objCellId:other[0].lb};
    if (distance(outside,g.streetStep)<1 || exposed(pose,outside,live)) return;
    const turns=path(other[0],other[1]);
    if (turns) return {via:turns,inward:other[1],alternative:other[0]};
  }
  function offsetDeparture(pose,g,plan,legs,retry=false) {
    if (g.kind!=="leave" || !g.preferGround || !legs[0]?.doorway || escape || combat.underAttack() ||
        combat.locked || shop || m.pending || !(hp()>=.9 && stam()>=.7 && grounded(pose)) ||
        live.some(p=>(p.kind==="portal" || p.kind==="creature") && p.distance<=18)) return;
    const turn=clearDoorway(h.s,plan,pose,legs);
    if (!turn) return;
    emit("room-path",{obstacle:turn.kind,probes:turn.probes,queries:turn.queries,
      steps:turn.via.length,doorway:true,...(retry && {retry:true}),...(turn.touching && {touching:true})});
    if (turn.via.length) return [...turn.via,...legs.slice(1)];
  }
  function aroundObstacle(pose,g,leg,final) {
    if (escape || !canRoute(g,final) || combat.locked || combat.underAttack() ||
        !isEnvCellId(pose.objCellId)) return;
    const path=roomPath(h.s,pose,leg,!!g.guid && final);
    if (!path) return;
    if (path.kind==="body") g.bodyBlocked=true;
    emit("room-path",{obstacle:path.kind,probes:path.probes,queries:path.queries,steps:path.via.length,
      ...(path.touching && {touching:true}),...(g.kind==="shop" && {shop:true})});
    // The route assumes a continuous level floor. A measured gap with no
    // supported alternative is a reason to skip this optional walk.
    if (path.kind==="floor" && !path.via.length) return null;
    return path.via;
  }
  function flightTurn(g,pose,leg,failed) {
    if (isEnvCellId(pose.objCellId) || !combat.underAttack() ||
        !escape && !(failed && pressedScout(pose,g))) return;
    if (failed) {
      const [x,y]=xy(pose);
      const angles=g.stalledAngles ??= [];
      angles.push(Math.atan2(worldY(failed.lb,failed.y)-y,worldX(failed.lb,failed.x)-x));
    }
    const run=escape?.run;
    const first=failed && !g.detours && g.stalledAngles.length===1 && run?.at===c.now &&
      !escape.moved && run.held>=1000 && run.range<.5 && pose.cellResolved===true &&
      !blocked("flightHop") && (repeatedHits() || live.filter(p=>nearbyFoe(p) && p.distance<=12).length>=3);
    const preferHop=(first || g.detours===1) && !!h.Jump && (!blocked("flightHop") || !!hopLanding) &&
      stam()>=.4 && c.stats.vitals[3].current>=30 && !combat.locked && !m.pending &&
      !live.some(p=>["portal","door","shop"].includes(p.kind) && p.distance<12);
    const turn=escapeTurn(h.s,pose,leg,live,g.stalledAngles,heldUnderFire(),preferHop && first?"pinned":preferHop);
    if (!turn) return;
    if (!escape && turn.step && (crossesOpening(pose,turn.step,openings) ||
        crossings(pose,{...turn.step,objCellId:turn.step.lb},live,14))) return;
    emit(escape?"escape-turn":"pressure-turn",{reason:turn.reason,queries:turn.queries,found:!!turn.step,
      ...(turn.refined && {refined:turn.refined}),
      ...(preferHop && {headroom:!!turn.headroom,...(first && {first:true})})});
    if (turn.step) return [turn.step];
  }
  // A stalled runner can be moving again when the withdrawal clock
  // expires. Credit only time actually lost at the same feet. The
  // extension can finish the current walk, never start another one.
  function running(pose,continuous,health,pressed) {
    const r=escape.run, dt=c.now-r.at, g=c.goal;
    if (!continuous || dt<0 || dt>1500 || pose.cellResolved===false ||
        !isOutdoorCell(pose.objCellId) || r.max!==c.stats.vitals[1].max) {
      delete escape.run;
      return;
    }
    if (!dt) return;
    const d=distance(pose,r.point), range=distance(pose,escape.from);
    if (d<.4 && pressed && router.state==="WALK") r.held+=dt;
    r.low=Math.min(r.low,health);
    r.high=Math.max(r.high,health);
    r.loss=Math.max(r.loss,r.high-health);
    r.outward=range-r.range;
    r.moving=dt>=200 && d>=.002*dt && d<=.02*dt && r.outward>=.7*d &&
      Math.abs(pose.z-r.point.z)<=Math.max(.5,.6*d);
    r.stride=r.moving ? (r.stride || 0)+dt : 0;
    r.previous=r.moving && dt<=1000 ? r.point : undefined;
    r.previousAt=r.at;
    if (r.moving) r.lastStride=c.now;
    r.range=range;
    r.at=c.now;
    r.point=coord(pose);
    if (!pressed || escape.extended || c.now<=escape.until || c.now-escape.until>1000 ||
        escape.stalled || !r.moving || !(r.held>=2000 && range>30 && r.loss>=.2*r.max) ||
        combat.locked || !(hp()<.8 && stam()>=.5) || !study.hitAfter(c.now-6000,6000) ||
        !fieldWalk(g) || !g.moving || router.state!=="WALK" || router.leg!==router.route.length-1 ||
        !(distance(pose,g)>=5) || exposed(pose,g,live) || crossesOpening(pose,g,openings) ||
        !live.some(p=>nearbyFoe(p) && p.distance<=24 && levelOf(p)>Math.max(m.level+1,1.2*m.level) &&
          r.close.some(([id,type])=>p.guid===id && p.wcid===type))) return;
    const ms=Math.min(6000,r.held);
    escape.extended=true;
    escape.finishWalk=g;
    escape.until+=ms;
    emit("retreat-progress",{ms,range:Math.round(range),low:r.low,health});
  }
  c.lastSight=(wall=Date.now())=>{
    const agoMs=wall-viewWall;
    if (previousSurvey!==c.now || !(agoMs>=0 && agoMs<=1500 && viewHp>0)) return;
    const nearest=[], counted=new Set();
    let close=0;
    for (const p of live) {
      if (p.distance>48) break;
      if (p.kind!=="creature" || p.at!==previousSurvey || counted.has(p.guid)) continue;
      counted.add(p.guid);
      if (p.distance<=12) close++;
      if (nearest.length===3) continue;
      nearest.push({metres:Math.ceil(p.distance),...(p.level ? {level:p.level} :
        p.estimate ? {estimate:p.estimate} : {}),...(p.guid===viewLock && {locked:true}),
        ...(p.nearStart && beyondTrials(p,trialCeiling(m.level)) &&
          {seenMs:p.at-p.nearStart.at,initialMetres:p.nearStart.metres}),
        ...(p.approaching && {approaching:true}),
        ...(p.closingLevel>0 && p.closingLevel===levelOf(p) && {closing:true})});
    }
    return {agoMs,hp:viewHp,maxHp:viewMax,stamina:viewStamina,maxStamina:viewCapacity,
      locked:!!viewLock,underAttack:viewPressed,retreating:viewLeaving,nearby:counted.size,close,nearest};
  };
  c.flightSummary=()=>{
    const r=escape?.run, seen=escape?.launches;
    const started=seen && launchCount(h.s)-seen.before;
    return {...(escape?.shots && {flight:{...escape.shots}}),
      ...(seen && started>=0 && {launches:{...seen,started}}),
      ...(r && {run:{heldMs:r.held,range:Math.round(r.range),low:r.low,max:r.max,loss:r.loss,
        ...(escape.finishWalk && {continued:true})}})};
  };

  // A raw sidestep cancels MoveTo. Keep the router as the sole mover
  // and limit a turn to two temporary legs, then the original course.
  function avoidShot(g,pose,remaining) {
    if (!escape || !remaining.length || !anchor || !isOutdoorCell(pose.objCellId) ||
        !isOutdoorCell(anchor.objCellId) || escape.stalled) return;
    // A completed detour is not a permanent bar on dodging. First
    // require a sustained outward stride on the original clear leg.
    if (g.detours && !escape.arc && !(escape.run?.at===c.now && escape.run.stride>=750 &&
        remaining.length===1 && fieldWalk(g) && !exposed(pose,g,live) &&
        !crossesOpening(pose,g,openings))) return;
    const [x,y]=xy(pose);
    const arc=escape.arc;
    if (arc) {
      const lateral=Math.abs((y-arc.y)*arc.ux-(x-arc.x)*arc.uy);
      if (Number.isFinite(lateral) && lateral<5)
        escape.shots.maxSideCm=Math.max(escape.shots.maxSideCm,Math.round(lateral*100));
      if (remaining[0].dodgeStep && c.now-anchor.at>=1500 && distance(anchor,pose)<.5) {
        // A moving obstacle can invalidate a clear preview. Drop the
        // temporary legs once and restore the ordinary stall handling.
        escape.shots.stalled=true;
        escape.arc=undefined;
        const original=remaining.filter(p=>!p.dodgeStep);
        if (!original.length) return;
        anchor={...coord(pose),at:c.now};
        followWalk(g,original);
        return true;
      }
      if (remaining[0].dodgeStep) return;
      escape.arc=undefined;
    }
    // The stall anchor can include an entire pause for treatment.
    // Use only a fresh outward stride for the first shot after a stop.
    // Keep the original anchor and all movement deadlines unchanged.
    const r=escape.run;
    const recent=c.now-anchor.at>1000 && r?.at===c.now && r.previousAt>=anchor.at && r.previous;
    const dt=(c.now-(recent?r.previousAt:anchor.at))/1000;
    if (!(dt>=.2 && dt<=1 && escape.until-c.now>1800) || m.pending || combat.locked ||
        h.snap.castBusy || h.GetBusyState() || escape.shots?.stalled ||
        escape.shots?.turns>=3 || remaining[0].escapeStep || remaining[0].dodgeStep) return;
    const shots=recentFlights(h.s);
    if (!shots || shots.at(-1).now===escape.handledLaunch) return;
    if (escape.launches) escape.launches.checks++;
    const [a,b]=xy(recent || anchor);
    const turn=dodgeTurn(h.s,pose,remaining[0],live,{vx:(x-a)/dt,vy:(y-b)/dt},shots,escape.side);
    if (!turn) return;
    const stats=escape.shots ??= {warnings:0,turns:0,maxSideCm:0};
    const stamp=shots.at(-1).now;
    if (escape.seenLaunch!==stamp) {stats.warnings++;escape.seenLaunch=stamp;}
    stats.etaMs=turn.etaMs;
    if (!turn.via) {stats.last=turn.reason;return;}
    stats.last="turn";
    stats.turns++;
    escape.handledLaunch=stamp;
    escape.side=turn.side;
    const end=turn.via.at(-1),dx=worldX(end.lb,end.x)-x,dy=worldY(end.lb,end.y)-y,d=Math.hypot(dx,dy);
    escape.arc={x,y,ux:dx/d,uy:dy/d};
    anchor={...coord(pose),at:c.now};
    emit("escape-dodge",{side:turn.side,etaMs:turn.etaMs});
    followWalk(g,[...turn.via,...remaining]);
    return true;
  }
  function followWalk(g,legs) {
    // A street route or a stalled walk can insert a different first
    // turn. Never replace a failed search with a blind straight walk.
    const disks=avoidOpenings(g);
    if (disks && legs.some((leg,i)=>crossesOpening(i?legs[i-1]:h.snap.pose,leg,disks)))
      return c.finish("unsafe","portal path");
    const survey=!g.objective && !g.plan && (g.kind==="leave" && g.preferGround ||
      g.kind==="scout" && !g.guid && optionalWalk(g) ||
      g.kind==="portal" && g.enter && g.untried && !g.repeatVisit && !g.returnPortal);
    if (legs.length<2 || !survey && !canRoute(g) || escape) return router.follow(legs);
    router.follow(legs,{beforeNext(pose,leg,previous,final) {
      // Inserted turns and their final approach were checked together.
      // Only replan original legs, with the geometry at the new feet.
      if (g!==c.goal || leg.localStep || previous?.localStep) return;
      if (survey && !final && previous?.doorway && previous.lb===leg.lb && pose.objCellId!==leg.lb &&
          isEnvCellId(pose.objCellId) && !g.issued && !g.contactReported && !escape && !m.pending &&
          ready() && !combat.locked && !combat.underAttack() && hp()>=.9 && stam()>=.75 &&
          !h.GetBusyState() && !h.snap.castBusy && grounded(pose) &&
          !live.some(p=>p.kind==="creature" && p.distance<=24 || p.kind==="portal" && distance(pose,p)<=6)) {
        const step=finishDoorTurn(h.s,pose,router.route,router.leg);
        if (step) {
          emit("frame-turn",{kind:g.kind});
          return [step];
        }
      }
      const via=aroundObstacle(pose,g,leg,final);
      if (via!==null) return via;
      g.gap=true;
      return false;
    }});
  }
  // The router still owns movement. A low jump may release a collision
  // at the feet, but never resets the stall clock or extends the walk.
  // Two failed turns on a different scout can earn another attempt
  // within the quiet cooldown. Only a sent jump followed by a measured
  // blocked finish at the same feet counts. Never shorten the timer.
  function stalledHop(pose,g) {
    const r=pinnedWalk, q=r?.quietHop;
    if (q && q.count<3 && q.sent+120000===m.cooldown.walkHop &&
        q.blocked>q.sent && q.blocked<g.start && c.now-q.sent>=12000 &&
        g.key && g.key!==q.key && g.kind==="scout" && fieldWalk(g) && !g.relief &&
        r.last===c.now && r.different && r.attempts>=q.attempts+2 &&
        !r.heals && !r.losses && pose.cellResolved===true && distance(q,pose)<.4 &&
        hp()>=.95 && stam()>=.8 && !live.some(p=>p.kind==="creature" && p.distance<=48))
      return q;
  }
  function walkHop(pose,leg,g,noTurn=false,boxed) {
    const pressed=!escape && leg?.escapeStep && pressedScout(pose,g);
    const quiet=!escape && !pressed, owner=escape || g, key=quiet?"walkHop":"flightHop";
    if (quiet && !g.stationary) return;
    const retry=!!(escape && !escape.moved && hopLanding?.wcid && hopLanding.foe===escape.foe &&
      hopLanding.sent+120000===m.cooldown[key] && c.now-hopLanding.sent>=8000 &&
      c.now-hopLanding.at<=30000 && distance(hopLanding,pose)<=1.5 &&
      (!hopLanding.long || trap?.blocked>=1 && trap.at>=hopLanding.at && trap.last===c.now &&
        c.now-hopLanding.at>=15000 && hp()>=.65 && !m.pending) &&
      live.some(p=>p.kind==="creature" && p.guid===hopLanding.foe && p.wcid===hopLanding.wcid && p.distance<=10));
    const aligning=!quiet && owner.aligning;
    if (aligning && (aligning.leg!==leg || aligning.noTurn!==noTurn || c.now<aligning.at ||
        c.now-aligning.at>1500 || !(distance(aligning,pose)<.5))) {
      delete owner.aligning;
      return;
    }
    const again=quiet && blocked(key) && stalledHop(pose,g);
    if (owner.triedHop && !aligning || !leg?.lb || blocked(key) && !retry && !again || combat.locked || m.pending ||
        h.snap.castBusy || h.GetBusyState() || !(stam()>=.4 && c.stats.vitals[3]?.current>=30) ||
        !h.Jump || h.s?.canJumpNow?.()!==true) return;
    if (quiet) {
      if (c.now-g.stationary.at<5500 || !isFreeWalk(g) ||
          g.guid || g.outing || g.streetStep || g.departure || g.hazard || g.crowded ||
          g.enter || m.discovery.outing || m.lossAt!=null || !ready() || !clearSpot(pose) ||
          returns.length || social.seeking() || social.lootTask() || social.interested(committed) ||
          hp()<.9 || stam()<.75 || !g.moving || isEnvCellId(g.objCellId)) return;
    } else if (pressed) {
      if (leg.portal || leg.door || crossings(pose,{...leg,objCellId:leg.lb},live,14) ||
          crossesOpening(pose,leg,openings)) return;
    } else if (!leg.escapeStep || escape.until-c.now<1500 || !combat.underAttack()) return;
    const p=h.TryGetPlayerPoseLive?.(),load=h.TryGetBurden?.();
    if (p?.isOnGround!==true || !(p.landblockId && p.landblockId>>>16===pose.objCellId>>>16) ||
        !(Math.hypot(p.x-pose.x,p.y-pose.y,p.z-pose.z)<.25) ||
        !(Number.isFinite(load) && load>=0 && load<150)) return;
    const feet={...p,objCellId:pose.objCellId};
    if (again && !(Math.cos(feet.heading-again.heading)<=.75)) return;
    const event=quiet?"walk-hop":pressed?"pressure-hop":"escape-hop";
    // An early check cannot use an old landing or wait for alignment.
    // If it fails the second turn and its normal hop are still available.
    if (boxed && (retry || aligning || hopFacing(feet,leg)!==true)) return;
    // A turn in progress is different from a blocked jump. Leave the
    // run intact. On the same stationary step allow a short window for
    // the feet to line up, then repeat every safety check before launch.
    if (!quiet && hopFacing(feet,leg)===false) {
      if (!aligning) {
        owner.triedHop=true;
        owner.aligning={...coord(pose),leg,at:c.now,noTurn};
        emit(event,{clear:false,turning:true,...(retry && {retry:true}),...(noTurn && {noTurn:true})});
      }
      return;
    }
    if (!boxed) owner.triedHop=true;
    delete owner.aligning;
    const reblocked=retry && hopLanding.long;
    if (retry) hopLanding=undefined;
    const proof={...(boxed && {boxed:true,boxReason:boxed}),...(aligning && {alignedMs:c.now-aligning.at}),...(retry && {retry:true}),
      ...(reblocked && {reblocked:true}),...(noTurn && {noTurn:true})};
    if (!clearHop(h.s,feet,leg,live,quiet,!quiet && heldUnderFire(),proof)) {
      emit(event,{clear:false,...proof});
      return;
    }
    m.cooldown[key]=c.now+120000;
    owner.triedHop=true;
    const sent=h.Jump(.01)===true;
    if (sent) owner.hop={...coord(pose),at:c.now,retry,...(boxed && {step:leg})};
    if (quiet && sent && pinnedWalk?.last===c.now && pose.cellResolved===true && g.kind==="scout") {
      const count=again ? again.count+1 : 1;
      pinnedWalk.quietHop={...coord(pose),sent:c.now,key:g.key,attempts:pinnedWalk.attempts,
        heading:feet.heading,count};
      if (again) proof.attempt=count;
    }
    emit(event,{clear:true,sent,...proof});
    return sent;
  }
  // A planned bend around a wall or slope can briefly take a fixed
  // marker off the compass. Let the existing walk run, without reading
  // the object, making a new route or treating a bearing as a sighting.
  function outsideCompass(pose,g) {
    const pass=g.stoneBend;
    if (!pass || g.kind!=="attune" || g.issued || !g.moving || m.pending ||
        router.state!=="WALK" || router.route!==pass.route || !router.route[router.leg] ||
        !isOutdoorCell(pose.objCellId) || pose.cellResolved===false || previousSurvey!==c.now ||
        live.some(p=>p.guid===g.guid) || !anchor || c.now<pass.at || c.now-pass.at>1500) return false;
    const d=distance(pose,g);
    if (!(d>RADAR_RANGE_OUTDOOR && d<=pass.edge+3) ||
        c.now-(pass.out ?? pass.at)>12000 || c.now-anchor.at>4100) return false;
    if (distance(pose,anchor)>1.5) anchor={...coord(pose),at:c.now};
    if (pass.out==null) {
      pass.out=c.now;
      emit("stone-bend",{range:Math.ceil(d),planned:Math.ceil(pass.edge)});
    }
    pass.at=c.now;
    return true;
  }
  // Range on the movement tick can be a step ahead of the survey.
  // Give the next observation a chance to see a near arrival and, if
  // necessary, drive one last precise leg. No use without close sight.
  function finishStoneWalk(pose,g,target) {
    if (!(target.distance<=6)) return false;
    if (g.stopped==null) {
      g.stopped=c.now;
      emit("stone-stop",{state:router.state,distance:target.distance});
    }
    if (c.now-g.stopped<1000) return true;
    if (!g.closing) {
      g.closing=true;
      anchor={...coord(pose),at:c.now};
      followWalk(g,[{lb:target.objCellId,x:target.x,y:target.y,z:target.z,arriveM:1,localStep:true}]);
      return true;
    }
    return false;
  }
  // A completed leg normally yields until the next decision. While a
  // single, much stronger actor is visibly closing, that pause can use
  // up the remaining separation. Only carry a free outdoor scout over.
  const continueScout=Symbol();
  function urgentScout(pose,g) {
    const foe=closingFoe, first=foe?.nearStart;
    return foe?.at===c.now && foe.approaching && first && foe.distance<=24 &&
      c.now-first.at>=1000 && first.metres-1-foe.distance>=8 &&
      Math.abs(foe.z-pose.z)<=1+.5*foe.distance && !m.types[foe.wcid]?.variable &&
      g.kind==="scout" && fieldWalk(g) && isFreeWalk(g) && !g.relief && !g.frontier?.entrance &&
      !g.frontier?.supplier && !g.frontier?.fieldReturn && !g.frontier?.continuing &&
      !shop && !loading && !preparing && !returns.length && !m.discovery.outing && !busyLoot() &&
      !interested() && !social.seeking() && !social.lootTask() && !h.GetBusyState() && !h.snap.castBusy &&
      !live.some(p=>p.kind==="attune" || p.kind==="portal" || p.kind==="creature" && p!==foe);
  }
  function walk(pose) {
    if (c.goal && expired(c.goal,pose)) c.finish("timeout");
    if (escape?.finishWalk && escape.finishWalk!==c.goal) return;
    if (!c.goal && !escape && !loading && !returns.length && !blocked("recall") && !combat.locked && !combat.underAttack() &&
        !social.interested(committed) && clearSpot(pose) && model.stranded(tile(pose)) &&
        typeof h.RecallToLifestone==="function") {
      return recoverRoute("blocked approaches",true);
    }
    if (!c.goal) choose(pose);
    const g=c.goal;
    if (!g) {
      if (preparing) {noRouteSince=undefined;return;}
      if (escape) return;
      // A freshly streamed interior may take several ticks to load. A long
      // dry spell on another map is not evidence that this room is sealed.
      noRouteSince ??= c.now;
      if (!loading && c.now-noRouteSince>30000 && c.now-m.progress>180000 && !blocked("recall") && !combat.underAttack()) {
        recoverRoute("no route",true);
      }
      return;
    }
    // Switching between failed approaches inside the same loop does
    // not demonstrate that the player has found a usable way out.
    if (noRouteSince!=null && !model.loop(tile(pose))) noRouteSince=undefined;
    if (g.refuge && distance(pose,g)<3) {
      refuges.delete(tile(g));
      m.cooldown[g.key]=c.now+30000;
      return c.finish("success");
    }
    // The router can stop near a centre while still behind a wall, or
    // pursue it long after entry. Use the observed cell in both cases.
    if (g.gap) return c.finish("unsafe","unsupported floor");
    const scoutingRoom=g.kind==="scout" && isEnvCellId(g.objCellId);
    if (scoutingRoom && !escape && optionalWalk(g) && g.moving && router.state==="WALK" &&
        visits.interior(pose)) {
      const leg=router.route?.[router.leg], disks=roomHazards(pose,false);
      if (leg?.lb && disks.length && crossesRoomHazard(pose,[leg],disks))
        return c.finish("interrupted","room hazard");
    }
    if (scoutingRoom && !g.guid && !g.paidRoom && optionalWalk(g) && !escape) {
      const occupied=protectCentre(pose);
      if (occupied && live.some(p=>p.kind==="portal" && occupied(p,g))) return c.finish("interrupted");
    }
    if (g.firstRoom && pose.objCellId!==g.objCellId && (firstRoomReady(pose)?.hub!==false ||
        !firstRoomPath(pose,g,passage.view(graph,passage.observe(live)),crossingsSeen.excluded())))
      return c.finish("interrupted");
    if ((g.skirtPortal || g.surveyRoom) && pose.objCellId!==g.objCellId &&
        (firstRoomReady(pose,g.surveyRoom?"survey":"skirt")?.hub!==false ||
        !clearBranch(pose,g,passage.view(graph,passage.observe(live)),crossingsSeen.excluded())))
      return c.finish("interrupted");
    if (g.paidRoom && (visits.leave() || !visits.betweenFights(g) || !visits.roomReady(g) ||
        g.pairedRoom && (m.danger[g.pairedRoom]>c.now || live.some(p=>p.objCellId===g.pairedRoom &&
          (p.kind==="creature" || p.kind==="portal"))) ||
        c.lastPenalty && readPenalty()!==c.lastPenalty || !clearSpot(pose) || !clearSpot(g) ||
        combat.locked || combat.underAttack() || hp()<.9 || stam()<.7 ||
        router.state==="WALK" && !safeViewLeg(pose,router.route?.[router.leg]))) return c.finish("interrupted");
    // The cell can change on the first step, a whole flight above its floor.
    // Let the mover confirm the landing before completing a scout.
    const onStairs=router.state==="WALK" && router.route?.[router.leg]?.stair;
    if (scoutingRoom && pose.objCellId===g.objCellId) g.entered=true;
    if (scoutingRoom && g.entered && !onStairs && router.state!=="FAILED") return c.finish("success");
    const target=g.guid && live.find(p=>p.guid===g.guid && p.wcid===g.wcid);
    if (g.moving && router.state==="WALK" && avoidOpenings(g)) {
      const leg=router.route?.[router.leg];
      if (leg?.lb && crossesOpening(pose,leg,openings)) return c.finish("unsafe","portal path");
    }
    // A pack can stream in after a safe leg started. Reconsider optional
    // walks once. An already unavoidable crossing must not cause a loop.
    if (!escape && !g.crowded && !g.returnPortal && !g.contact && !g.interaction &&
        ["scout","revisit"].includes(g.kind) && groups.length && cutsGroup(pose,g))
      return c.finish("unsafe","group");
    if (!g.crowded && !g.closeGroup && freeApproach(g)) {
      const leg=g.moving && router.state==="WALK" && router.route?.[router.leg];
      if (crossings(pose,g,companyRisk,24) || leg?.lb &&
          crossings(pose,{...leg,objCellId:leg.lb},companyRisk,24))
        return c.finish("unsafe","company");
    }
    // A previously unseen individual can also make the current step
    // unsafe. Test the leg being walked, including a detour. A known
    // crossing already weighed at selection must not cause a retry loop.
    if (hard.length && g.moving && router.state==="WALK" && !escape && !g.hazard && !g.refuge &&
        !g.returnPortal && !g.contact && !g.interaction && !g.objective && !combat.locked &&
        (g.kind==="scout" || g.kind==="revisit" || g.kind==="hunt" && !combat.underAttack())) {
      const leg=router.route?.[router.leg];
      const step=leg?.lb ? {...leg,objCellId:leg.lb} : g;
      const wide=(g.frontier?.block!=null || g.frontier?.entrance || g.frontier?.continuing || g.avoidedRecent || g.detourHeading ||
        !g.narrow && needsSpace()) && isFreeWalk(g);
      const clearance=wide ? 48 : pairAhead(pose,g,step) ? 30 : 14;
      const observation={};
      const count=crossings(pose,step,hard,clearance,g.challenge && g.guid,observation);
      if (count && !(count===1 && clearance===48 && (c.lastPenalty===0 ?
          widePass(pose,g,observation,step) : passingRoom(pose,g,observation)))) {
        // One bounded explanation for the stopped leg, even for a
        // sighting between samples or beyond the ordinary 48 m survey.
        const p=observation.nearest, level=levelOf(p);
        g.warning={count,wcid:p.wcid,metres:Math.round(p.distance),margin:clearance,
          ...(clearance===30 && {pair:true}),
          projected:Math.floor(observation.gap),
          source:p.level?"measured":p.estimate?"estimate":"unknown",level,vitae:c.lastPenalty,
          ...(level>1.2*m.level && {high:true}),
          ...(model.beyondRecovery(level) && {recovery:true}),
          ...(!level && depleted() && {depleted:true}),
          ...(uncertain(p) && freePull() && {recent:true}),
          ...(p.avoid && {avoid:true}),...(p.costly && {costly:true})};
        if (clearance===48 && fieldWalk(g)) {
          const entrance=g.frontier?.entrance;
          const free=!entrance && isFreeWalk(g) && !g.relief && !g.frontier?.supplier &&
            !g.frontier?.fieldReturn && !g.frontier?.continuing;
          g.obstructions=interruptedWalks.mark(c.now,pose,step,hard,
            free ? p=>fieldPlan.obstruct(pose,p) : undefined,entrance);
          if (g.obstructions && entrance) visits.obstruct(pose,entrance);
          if (g.obstructions && g.frontier?.block!=null)
            g.frontierDelay=deferFrontier(m,pose,g,c.now);
        }
        return c.finish("unsafe","hazard");
      }
    }
    if (g.lookForPortal) {
      if (visiblePortal(g.lookForPortal)) {
        visits.forget(g.lookForPortal);
        return c.finish("success");
      }
      if (!visits.view(g.lookForPortal,pose) || !visits.leave() || !travelReady() ||
          !clearDeparture(g) || !clearSpot(g) || combat.locked ||
          router.state==="WALK" && !safeViewLeg(pose,router.route?.[router.leg])) return c.finish("unsafe");
      if (g.objCellId===pose.objCellId && distance(pose,g)<3) {
        visits.forget(g.lookForPortal);
        return c.finish("lost");
      }
    }
    if (g.returnPortal) {
      if (!travelReady()) return c.finish("unsafe");
      const current=returns.find(r=>r.returnPortal===g.returnPortal);
      if (!current || g.guid && current.guid!==g.guid) return c.finish("lost");
      if (!g.guid && current.guid) {
        stop();
        c.goal=undefined;
        return;
      }
    }
    if (g.contact && social.reacquired(g)) {
      return c.finish("success");
    }
    if (g.interaction) {
      if (riskyIntroduction(pose,g)) return c.finish("interrupted","approach risk");
      if (g.accessLead && !g.issued && (!safeEnquiry(g) || !social.currentLead(g))) return c.finish("contact");
      if (social.act(g,pose,issue)!==false) return;
    } else if (g.guid && !target) {
      if (outsideCompass(pose,g)) return;
      return c.finish("lost");
    }
    if (g.kind==="attune") {
      if (!canAttune(target) || g.key!==objectKey(target) || distance(target,g)>=1)
        return c.finish("lost","stone changed");
      if (g.stoneBend) {
        const pass=g.stoneBend;
        if (pass.out!=null) {
          emit("stone-return",{ms:c.now-pass.out,range:Math.ceil(target.distance)});
          delete g.stoneBend;
        } else pass.at=c.now;
      }
      if (target.distance<=2.3) {
        const q=h.TryGetObjectPosition(g.guid), flags=h.TryGetObjectDescFlags(g.guid);
        if (!q?.objCellId || !isOutdoorCell(q.objCellId) || !(distance(pose,q)<=2.3 && distance(g,q)<1) ||
            !stone(flags,h.TryGetObjectIntProperty(g.guid,1)) || !markerVisible(g.guid,flags) ||
            h.ObjectIsPlayer(g.guid) || h.TryGetObjectWcid(g.guid)!==g.wcid ||
            objectKey({...coord(q),kind:g.kind,wcid:g.wcid})!==g.key) return c.finish("lost","unverified stone");
        if (g.platform && !(Math.abs(pose.z-q.z)<=.4) ||
            !fieldRoutes([target],pose,terrain,wallsAt(pose),undefined,undefined,h.s).length)
          return c.finish("blocked","stone out of reach");
        if (h.GetCurrentCombatMode()!==1 || h.CanUseObject?.(g.guid)===false) {
          stop();
          g.moving=false;
          g.waitingSince ??= c.now;
          if (c.now-g.waitingSince<1500) return;
          return c.finish("interrupted","stone unavailable");
        }
        return issue({kind:g.kind,key:g.key,guid:g.guid,wcid:g.wcid,stone:coord(q)},()=>h.UseObject(g.guid));
      }
    }
    if (g.windowStop && (target?.kind!=="shop" || !shopWalk(g) ||
        !isOutdoorCell(pose.objCellId) || pose.cellResolved===false ||
        !(distance(target,g)<.25) || live.some(p=>p.kind==="creature" && p.distance<=48)))
      return c.finish("interrupted","counter");
    if (g.ingredients && !g.issued && (target?.wcid!==g.wcid || objectKey(target)!==g.key ||
        g.nearbyMarket && (m.cooldown.materialWalk!==g.nearbyMarket.clock ||
          !(c.now<g.nearbyMarket.until) || c.lastPenalty>5 || m.vendors[g.key]) ||
        distance(target,g)>=2 || !ingredientStop(target,pose,target.distance>2.3,g.secondMaterial)))
      return c.finish("interrupted","ingredients");
    if (g.resupply && !safeShop(target)) return c.finish("unsafe","supplies");
    if (g.challenge && (g.challenge.recovery ? !retesting(target) :
        !sameChallenge(g,target) || !clearTrial(target) || !peerReady(g.challenge,target) ||
          hp()<.96 || stam()<.8 || combat.underAttack()))
      return c.finish("unsafe","challenge");
    if (g.kind==="hunt") {
      if (portalInLine(target)) return c.finish("unsafe","portal path");
      if (skipReason(target,combat.underAttack() && combat.recentAttacker(h.TryGetObjectName(target.guid))))
        return c.finish("interrupted");
      const reason=target.avoid?"avoid":target.level>1.2*m.level && !g.challenge?"level":
        throughGroup(target) && combat.locked!==target.guid?"group":
        target.distance>24 && !target.level?"unmeasured":undefined;
      if (reason) return c.finish("unsafe",reason);
      // Only an already selected, independently safe approach can
      // occasion a comparison. Never switch during a lock or a cast.
      if (!g.triedWeapon && !g.challenge && !g.enter && !g.moving && !g.objective &&
          target.distance>24 && target.distance<=70 && target.wcid===g.wcid &&
          levelOf(target)===levelOf(g) && !m.pending && !practice.busy() && !armor.busy() &&
          h.GetCurrentCombatMode()===1 && !h.GetBusyState() && !h.snap.castBusy &&
          hp()>=.90 && stam()>=.7 && quietForItems(24) && !study.hitAfter(c.now-6000,6000) &&
          c.pack().main>1 && groupAt(target)===1) {
        g.triedWeapon=true;
        const pick=weapons.choice(target,items,known,blocked);
        if (pick) {
          weapons.sent(pick);
          return issue({kind:"equip",key:"equip:"+pick.guid,...pick},()=>h.SetWielded(pick.guid,pick.mask));
        }
      }
    }
    let crossing,doorAt;
    const wait=g.courtWait;
    if (wait) {
      delete g.courtWait;
      if (wait.interrupted || router.state!=="IDLE" || wait.course!==router.route ||
          !(g.enteredEarly<c.now && c.now-wait.doorAt<=1500 && c.now-g.enteredEarly<=1000) ||
          pose.cellResolved!==true || pose.objCellId!==wait.objCellId || !(distance(pose,wait)<=.65) ||
          g.issued || g.inRoom || g.approached || g.contactReported || m.pending ||
          m.danger[tile(pose)]>c.now || live.some(p=>p.kind==="creature" && p.distance<=48) ||
          readPenalty()!==g.entryPenalty || !grounded(pose)) return c.finish("blocked",undefined,"unsettled doorway");
      crossing=wait.course;
    }
    const entering=(g.kind==="hunt" || g.kind==="portal") && g.enter && !isEnvCellId(pose.objCellId);
    const crowdedStep=entering && g.streetStep && exposed(pose,g.streetStep,live);
    if (entering && (target?.objCellId!==g.objCellId || g.kind==="hunt" && !inspectEntrance(target,!!g.streetStep) ||
        g.streetStep && m.danger[tile(g.streetStep)]>c.now ||
        crowdedStep && !(g.kind==="portal" && g.untried) ||
        g.moving && !g.streetStep && combat.underAttack())) return c.finish("unsafe");
    if (g.kind==="portal") {
      if (target?.kind!=="portal" || objectKey(target)!==g.key || target.wcid!==g.wcid) return c.finish("lost");
      if (!g.departure && !g.issued && !g.contactReported && !m.pending &&
          isOutdoorCell(pose.objCellId) && c.portalBook.inactive(target,g.key))
        return c.finish("interrupted","inactive");
      // The covered part of an outdoor walk ends only at its measured
      // exit. Replan from the actual feet with the original deadline.
      if (g.courtExit) {
        const {landing,rooms,at}=g.courtExit;
        if (pose.cellResolved!==true || g.courtExit.interrupted || c.now<at || c.now-at>15000 ||
            combat.underAttack() || g.entryPenalty!==c.lastPenalty || readPenalty()!==g.entryPenalty ||
            m.danger[tile(landing)]>c.now ||
            live.some(p=>p.kind==="creature" && p.distance<=48) ||
            m.danger[tile(pose)]>c.now || !(hp()>=.95 && stam()>=.8) ||
            !(entering ? isOutdoorCell(pose.objCellId) && pose.objCellId>>>16===landing.objCellId>>>16 &&
              distance(pose,landing)<=2.7 && Math.abs(pose.z-landing.z)<=.45 && grounded(pose) :
              rooms.has(pose.objCellId))) return c.finish("unsafe");
        if (entering) {
          stop();
          g.moving=false;
          g.courtDone=true;
          delete g.enteredEarly;
          delete g.courtExit;
          emit("street-route",{kind:g.kind,courtyard:true});
        }
      }
      if (g.enter && ((g.inRoom || g.enteredEarly) && entering || pose.cellResolved===false ||
          target.objCellId!==g.objCellId || !(distance(target,g)<1))) return c.finish("lost");
      if (c.lastPenalty && !(g.enter && !entering && c.lastPenalty===g.entryPenalty) &&
          !g.departure && !g.paidSight && !outdoorExit(target,g.key) &&
          !((g.untried || g.repeatVisit) && visits.surveyReady(g.key))) return c.finish("interrupted");
      if (g.quietRoomMs && (pose.cellResolved!==true || target.objCellId!==g.objCellId ||
          !(distance(target,g)<1) || live.some(p=>p.kind==="creature") ||
          liveRoomPortal(target,g.key)!==g.advertised)) return c.finish("interrupted");
      if (g.departure && (!visits.leave() || !clearDeparture(target) ||
          !c.portalBook.read(target,g.key,undefined,true))) return c.finish("interrupted");
      if (g.departure==="connections" && (visits.exitPreference(target)==null ||
          pose.cellResolved===false || !markerVisible(g.guid,target.flags) || !(distance(g,target)<1) ||
          c.portalBook.contactEvidence(target,g.key,m.portalFacts[g.key])!==true))
        return c.finish("interrupted");
      if (!c.portalBook.allows(g.key,g.recheck)) return c.finish("interrupted");
      // A resolved crossing at that door supersedes just the outdoor
      // waypoint. Recheck the live entrance below and require a normal
      // indoor route from the new feet. Keep the same goal and timeout.
      const from=g.streetDoor;
      if (from && g.enter && !entering && g.streetStep && g.moving && router.state==="WALK" &&
          !g.issued && !g.inRoom && !g.contactReported && !g.approached && !g.enteredEarly &&
          c.now>from.at && c.now-from.at<=1500 && pose.cellResolved===true &&
          isEnvCellId(pose.objCellId) && pose.objCellId>>>16===from.objCellId>>>16 &&
          distance(from,pose)<=6 && Math.abs(from.z-pose.z)<=.45 &&
          graph?.has(pose.objCellId) && graph.has(g.objCellId)) {
        if (!g.courtDone && g.courtRoute===router.route) {
          crossing=router.route;
          doorAt=from.at;
        }
        delete g.courtRoute;
        delete g.courtInward;
        stop();
        delete g.streetStep;
        delete g.streetDoor;
        g.enteredEarly=c.now;
      }
      if (g.untried || g.repeatVisit) {
        const leg=g.bent && g.moving && router.state==="WALK" && router.route?.[router.leg];
        const delay=entranceDelay(target,g.key,true) ||
          crowdedStep && "crossing" ||
          leg && (!clearBend(pose,leg,g) || !(distance(g,target)<1)) && "approach changed";
        if (delay) {
          // Seeing a trigger in a room does not put the player indoors.
          // Traffic can interrupt the first street approach before the
          // doorway, with no evidence about the trigger or its access.
          const seen=entering && m.discovery.openings?.[g.key];
          const street=seen && g.untried && !g.inRoom && !g.fieldSurvey &&
            (delay==="company" || delay==="crossing") && isEnvCellId(target.objCellId) &&
            g.entryPenalty===0 && !m.portals[g.key] && !m.places[g.key]?.failures &&
            !m.places[g.key]?.deaths && portalView(g) && portalView(seen) &&
            seen.objCellId===target.objCellId && distance(seen,target)<1;
          g.deferred=!g.issued && !g.contactReported && g.contactAt==null && !g.approached &&
            g.errorCode==null && !m.pending && !m.portalDenials?.[g.key] && target.distance>2.3 &&
            isOutdoorCell(pose.objCellId) && (isOutdoorCell(target.objCellId) || street) && distance(g,target)<1;
          if (g.deferred && street) g.streetPause={streetRange:Math.round(target.distance),
            ...(delay==="company" && {streetTraffic:entranceTraffic(target)})};
          return c.finish("unsafe",delay);
        }
      }
      if (combat.underAttack() || hp()<=.95 || stam()<=.8) return c.finish("unsafe");
      if (g.enter && pose.objCellId===g.objCellId) g.inRoom=true;
      // Give the router's contact leg a chance to trigger travel. A nearby
      // point or a successful click alone cannot establish an arrival.
      if (g.moving && (!g.enter || g.inRoom && pose.objCellId===g.objCellId) &&
          target.distance<=2.3 && (router.route?.[router.leg]?.portal || router.failedLegPortal)) {
        const contact=c.observeContact();
        if (contact===false) return c.finish("blocked","no-contact");
        if (!contact) return;
        g.nearSince ??= c.now;
        // Point navigation stops about a metre short. For the final few
        // steps in this cell use the client's normal object approach once.
        if (router.state==="WALK" && c.now-g.nearSince<2500) {
          if (!g.approached && target.objCellId===pose.objCellId &&
              Math.abs(target.z-pose.z)<.5 && target.distance>.6) {
            g.approached=true;
            h.PursueObject?.(target.guid,.2,0,false);
          }
          return;
        }
        if (contact==="walk") return c.finish("blocked","no-crossing");
        m.cooldown.portal=c.now+600000;
        return issue({kind:g.kind,key:g.key,guid:g.guid},()=>h.UseObject(g.guid));
      }
      delete g.nearSince;
    }
    if (g.kind==="shop" && target?.kind==="shop" && target.distance<=2.3 &&
        (!g.windowStop || distance(pose,g.windowStop)<=.45)) {
      if (!safeEnquiry(target) || g.windowStop && (objectKey(target)!==g.key ||
          h.CanUseObject?.(g.guid)===false))
        return c.finish("interrupted","merchant unavailable");
      m.vendors[g.key]??={...coord(g),at:c.now};
      return issue({kind:g.kind,key:g.key,guid:g.guid,...(g.resupply && {resupply:true})},()=>h.UseObject(g.guid));
    }
    const doors=passage.observe(live);
    if (g.pairedRoom && !nextRoomOpen(passage.view(graph,doors),crossingsSeen.excluded(),
        g.objCellId,g.pairedRoom)) return c.finish("interrupted");
    if (passage.handle(graph,pose,doors,stop,issue)) return;
    if (router.state==="WALK") {
      let remaining=router.route.slice(router.leg);
      const retry=crossingsSeen.finishEntry(h.s,pose,remaining.length===1 && remaining[0],
        !escape && !combat.locked && !combat.underAttack());
      if (retry) {
        anchor={...coord(pose),at:c.now};
        return router.follow([retry]);
      }
      if (escape && avoidShot(g,pose,remaining)) return;
      if (!anchor || distance(pose,anchor)>1.5) anchor={...coord(pose),at:c.now};
      // Two close attackers can exhaust a health bar before the usual
      // walking timeout. Respond to lost motion while the threat is live.
      const walkedMs=c.now-anchor.at-healingDelay(m.pending);
      const early=walkedMs<=4100;
      if (g.stationary) {
        const p=g.stationary, gap=c.now-p.last;
        if (gap<0 || gap>1500 || !isFreeWalk(g) || pose.objCellId!==p.objCellId ||
            !(distance(p,pose)<.4 && Math.abs(pose.z-p.z)<.25)) delete g.stationary;
        else p.last=c.now;
      }
      if (early && walkedMs>=1500 && (g.detours===2 || escape?.aligning?.noTurn) && distance(anchor,pose)<.5)
        walkHop(pose,remaining[0],g,!!escape?.aligning?.noTurn);
      const urgent=early && !anchor.tested && escape && !isEnvCellId(pose.objCellId) &&
        combat.underAttack() && !(g.detours>=2) &&
        (live.some(p=>p.kind==="creature" && p.distance<=12) || heldUnderFire());
      if (remaining.length && (!early || urgent && walkedMs>=1500)) {
        // Never replace a measured platform approach with a blind offset.
        if (g.platform) return c.finish("blocked","platform stalled");
        // If a close group has pinned two different walks at the
        // same feet, check the current escape leg before turning away.
        // Keep the original stall and retreat clocks throughout.
        if (urgent && g.detours===1 && remaining[0].escapeStep && escape.firstStop &&
            pose.cellResolved===true && distance(escape.firstStop,pose)<.5 && distance(anchor,pose)<.5 &&
            escape.firstStop.leg===remaining[0] && c.now-escape.firstStop.at<=4100) {
          if (escape.hop?.step===remaining[0] && c.now-escape.hop.at<1000) return;
          const close=live.filter(p=>nearbyFoe(p) && p.distance<=12);
          if (close.length>=3) {
            // A group can overwhelm the player even when each opponent
            // looks manageable. Count a drop from the best health seen
            // during this pinned retreat, including after treatment.
            const r=escape.run;
            const boxed=close.some(p=>levelOf(p)>Math.max(m.level+1,1.2*m.level)) ? "level" :
              r?.at===c.now && !escape.moved && r.range<.5 && r.held>=2000 &&
              r.max>0 && r.loss>=.2*r.max && hp()<.52 && "loss";
            if (boxed && walkHop(pose,remaining[0],g,false,boxed)) return;
          }
        }
        // A blind lateral detour off a measured flight can lead into a shaft.
        if (onStairs) return c.finish("blocked");
        // The remaining courtyard turns describe the opening itself.
        // Dropping them here can send an ordinary sidestep through a wall.
        const attempt=g.detours || 0;
        if (g.courtRoute===router.route && remaining[0].streetCorner) {
          if (attempt>=2 || !entering || !quietCourt(pose,g) || g.issued || g.contactReported || g.quietPath ||
              g.entryPenalty!==c.lastPenalty || readPenalty()!==g.entryPenalty ||
              !(distance(g,target)<1)) return c.finish("blocked");
          const join=resumeCourtTurn(wallsAt(pose),pose,remaining,g.courtInward,terrain,h.s,
            (from,aim)=>clearBend(from,aim,g));
          if (!join || !join.every((leg,i)=>clearBend(i?
              {...join[i-1],objCellId:join[i-1].lb}:pose,leg,g))) return c.finish("blocked");
          g.detours=attempt+1;
          anchor={...coord(pose),at:c.now};
          emit("detour",{attempt:g.detours,kind:g.kind,courtyard:true});
          followWalk(g,join);
          if (c.goal===g && router.state==="WALK") g.courtRoute=router.route;
          return;
        }
        // A moving obstacle may already have left. Replan from the feet
        // to the original step rather than stacking turns on a failed one.
        const local=remaining[0].localStep;
        if (local) {
          const index=remaining.findIndex(l=>!l.localStep);
          if (index<0) return c.finish("blocked");
          remaining=remaining.slice(index);
        }
        if (g.quietPath) return c.finish("blocked");
        const align=!escape && isEnvCellId(pose.objCellId) &&
          !combat.underAttack() && !combat.locked &&
          crossingsSeen.stall(passage.view(graph,doors),pose,remaining,attempt);
        if (attempt>=2) {
          if (escape && !isEnvCellId(pose.objCellId)) escape.stalled=true;
          return c.finish("blocked");
        }
        if (!escape && !isEnvCellId(pose.objCellId) && isEnvCellId(g.objCellId) &&
            hp()>=.85 && stam()>=.6 && clearSpot(pose)) {
          const joined=passage.retry(pose,remaining,doors);
          if (joined) {
            g.detours=attempt+1;
            anchor={...coord(pose),at:c.now};
            return followWalk(g,joined);
          }
        }
        // A prop close to the initial feet can obscure the opening.
        // Recheck from the actual stop on the original detour budget.
        if (!local && g.kind==="leave" && remaining[0]?.doorway) {
          const path=offsetDeparture(pose,g,passage.view(graph,doors),remaining,true);
          if (path) {
            g.detours=attempt+1;
            anchor={...coord(pose),at:c.now};
            return followWalk(g,path);
          }
        }
        const failed=remaining[0];
        if (failed.dodgeStep) remaining=remaining.filter(p=>!p.dodgeStep);
        if (failed.escapeStep && remaining.length>1) remaining=remaining.slice(1);
        // An inserted detour is not a destination. If the entire
        // temporary prefix still matches, retry its original leg once
        // from the same feet. Keep every subsequent leg intact.
        const prior=g.stationary;
        const retire=attempt===1 && prior?.via?.length && prior.next===remaining[prior.via.length] &&
          prior.via.every((p,i)=>p===remaining[i]) ? prior.via.length : 0;
        if (retire) remaining=remaining.slice(retire);
        const leg=remaining[0];
        const outdoor=!isEnvCellId(pose.objCellId) && !isEnvCellId(leg.lb);
        if (outdoor && !attempt && isFreeWalk(g) && distance(anchor,pose)<.4)
          g.stationary={...coord(pose),at:c.now,last:c.now};
        const turn=outdoor && flightTurn(g,pose,leg,failed);
        // A missing or inconclusive early probe cannot replace the
        // route. Wait for the normal timeout before ordinary recovery.
        if (early && !turn) {
          // After the original walk and the first measured escape
          // turn have both stalled, a failed search for another turn
          // must not prevent rechecking the current step for a hop.
          anchor.tested=true;
          if (escape && attempt===1 && failed.escapeStep && distance(anchor,pose)<.5)
            walkHop(pose,failed,g,true);
          return;
        }
        const via=outdoor ? turn || approach(h.s,pose,leg,{stalled:true,failedStep:retire?failed:undefined,
          portals:avoidOpenings(g)}) :
          align || aroundObstacle(pose,g,leg,remaining.length===1);
        if (retire) {
          emit("field-replan",{retired:retire,steps:via?.length || 0});
          if (!via?.length) return c.finish("blocked","no alternate step");
        } else if (g.stationary && !attempt && via?.length && !g.guid && !g.streetStep &&
            !g.enter && !g.departure && !isEnvCellId(g.objCellId)) {
          g.stationary.via=via;
          g.stationary.next=leg;
        }
        if (!outdoor && via===null) return c.finish("unsafe","unsupported floor");
        // Do not substitute an untested sidestep for a failed local
        // collision search. Keep the ordinary leg and measure progress.
        const bypass=via?.length || !outdoor && (local || via) ? via || [] :
          [(outdoor && detour(h.s,pose,leg,attempt)) || sidestep(pose,leg,attempt)];
        g.detours=attempt+1;
        anchor={...coord(pose),at:c.now};
        if (urgent && !attempt && turn?.[0]?.escapeStep && pose.cellResolved===true)
          escape.firstStop={...anchor,leg:turn[0]};
        if (outdoor) missedStep(pose,g);
        emit("detour",{attempt:g.detours,kind:g.kind});
        followWalk(g,[...bypass,...remaining]);
      }
      return;
    }
    if (entering && g.streetStep && router.state==="DONE" && distance(pose,g.streetStep)<=2.5) {
      // Re-plan from the ground outside with the current door states.
      if (combat.underAttack()) return c.finish("unsafe");
      stop();
      g.moving=false;
      delete g.streetStep;
    }
    if (g.moving && ["DONE","FAILED"].includes(router.state)) {
      if (g.kind==="attune" && finishStoneWalk(pose,g,target)) return;
      // A live target can be upstairs within five metres. Its interaction,
      // kill or travel receipt is the only evidence that it was reached.
      // An outdoor frontier carries the starting elevation as a placeholder.
      // Never use its error on a slope to teach that a completed walk failed.
      const arrived=g.kind==="leave" ? !isEnvCellId(pose.objCellId) :
        !g.guid && !g.contact && !g.returnPortal && !g.interaction && !scoutingRoom &&
        (g.kind!=="scout" || !isEnvCellId(pose.objCellId)) && distanceToGoal(pose,g)<5;
      const carry=arrived && router.state==="DONE" && urgentScout(pose,g);
      c.finish(arrived?"success":"blocked");
      if (carry) return continueScout;
      return;
    }
    const cell=isEnvCellId(pose.objCellId)?pose.objCellId:g.objCellId;
    if (needGeometry(cell)) return;
    const exclude=!escape && optionalWalk(g) ? crossingsSeen.excluded() : undefined;
    let streetFailure;
    const plan=passage.view(graph,doors);
    const blockedCentres=!escape && g.kind==="scout" && !g.guid && !g.paidRoom && optionalWalk(g) ?
      scoutBarriers(plan,pose,exclude) : exclude;
    let legs=route(plan,pose,g,blockedCentres,terrain,cause=>{streetFailure=cause;});
    if (!legs?.length && (wait || g.enteredEarly===c.now))
      streetFailure ??= crossing ? "passage conditions" : "indoor route";
    if (!legs?.length && crossing && !combat.underAttack() &&
        readPenalty()===g.entryPenalty &&
        hp()>=.95 && stam()>=.8 && !live.some(p=>p.kind==="creature" && p.distance<=48)) {
      const path=courtyardExit(plan,pose,g,blockedCentres,terrain,crossing);
      streetFailure=path ? "passage clearance" : "passage route";
      if (path) {
        const {landing,step}=path, walls=wallsAt(landing);
        const rooms=new Set([pose.objCellId,...path.legs.slice(0,-1).map(l=>l.lb)]);
        if (!Array.from(rooms).some(id=>m.danger[id]>c.now) && !(m.danger[tile(landing)]>c.now) &&
            walls.length && clearBend(landing,{...step,lb:step.objCellId},g) &&
            !crossesWall(...xy(landing),step.x-landing.x,step.y-landing.y,walls) &&
            fieldRoutes([{...step,kind:"scout",distance:distance(landing,step)}],
              landing,terrain,walls,null,null,h.s,{strict:true}).length) {
          // The cell can resolve on the same tick as a stop at the
          // door. Recheck once, stationary, within the original door
          // receipt. Rebuild the path from the next observed position.
          if (grounded(pose)) {
            legs=path.legs;
            g.courtExit={rooms,landing,at:c.now};
          } else if (!wait && !m.pending && router.state==="IDLE" && c.now-doorAt<1500) {
            g.courtWait={...coord(pose),doorAt,course:crossing};
            emit("street-route",{kind:g.kind,settling:true});
            return;
          } else streetFailure="unsettled doorway";
        }
      }
    }
    if (!legs?.length && g.kind==="leave" && g.preferGround && !g.moving &&
        !escape && !shop && !m.pending && !combat.locked && !combat.underAttack() &&
        hp()>=.95 && stam()>=.8 && grounded(pose) && isEnvCellId(pose.objCellId) &&
        !live.some(p=>p.kind==="creature" && p.distance<=32)) {
      // Ordinary street avoidance ignores mixed indoor/outdoor legs.
      // The shortcut may neither bypass a physical door nor touch a portal.
      const leg=crossingsSeen.backToStreet(h.s,pose,plan?.get(pose.objCellId),p=>
        clearSpot(p) && !live.some(o=>(o.kind==="portal" || o.kind==="door") &&
          firstBlockingDisk(portalDisk(pose),portalDisk(p),[portalDisk(o)])));
      if (leg) {
        legs=[leg];
        emit("street-route",{kind:g.kind,legs:1,observed:true});
      }
    }
    if (!legs?.length && streetFailure==="height" && isOutdoorCell(pose.objCellId) && g.distance<=60 &&
        !escape && !g.moving && shopWalk(g) && target && distance(target,g)<.25 &&
        hp()>=.95 && stam()>=.8 && !live.some(p=>p.kind==="creature" && p.distance<=48)) {
      legs=serviceWindow(plan,pose,g,terrain,(a,b,q)=>clearCounter(h.s,a,b,q,openings));
      if (legs?.length) {
        const end=legs.at(-1);
        g.windowStop={...end,objCellId:end.lb};
        emit("street-route",{kind:g.kind,legs:legs.length,counter:true});
      }
    }
    if (!legs?.length) return c.finish("blocked",
      entering && g.kind==="portal" && graph?.has(g.objCellId) ? "no street route" : undefined,streetFailure);
    if (g.enteredEarly===c.now || wait) emit("street-route",{kind:g.kind,legs:legs.length,inside:true});
    if ((g.lookForPortal || g.paidRoom) && !legs.every(leg=>safeViewLeg(pose,leg))) return c.finish("unsafe");
    let inward;
    if (entering) {
      const outside={...legs[0],objCellId:legs[0].lb};
      if (!outside.objCellId || isEnvCellId(outside.objCellId) || m.danger[tile(outside)]>c.now ||
          exposed(pose,outside,live)) return c.finish("unsafe");
      if (distance(pose,outside)>2.5) {
        g.streetStep=coord(outside);
        inward=legs[1];
        legs.length=1;
      } else if (combat.underAttack()) return c.finish("unsafe");
    }
    requireDoorCrossings(legs);
    legs=offsetDeparture(pose,g,plan,legs) || legs;
    if (g.kind==="portal" && !g.streetStep && !g.courtExit) legs.at(-1).portal=true;
    // Even the router's double-radius completion must fit use range.
    else if (g.kind==="attune") legs.at(-1).arriveM=1.1;
    else if (g.returnPortal) legs.at(-1).arriveM=6;
    else if (scoutingRoom && legs.at(-1).lb===g.objCellId) legs.at(-1).enterCell=true;
    g.moving=true;
    if (g.localMaterial) delete g.localMaterial;
    anchor={...coord(pose),at:c.now};
    let via,courtInward;
    let first=legs[0];
    if (g.kind==="attune") {
      // An exposed path is acceptable. A solid wall still needs a route.
      const walls=wallsAt(pose);
      if (!fieldRoutes([target],pose,terrain,walls,undefined,undefined,h.s).length) {
        via=streetPlan(walls,pose,first,terrain,doors,false,h.s);
        if (!via?.length && legs.length===1 && !escape)
          via=platformApproach(walls,pose,first,terrain,h.s);
        if (!via?.length) return c.finish("blocked","stone terrain");
        if (via.at(-1).stair) g.platform=true;
        emit("street-route",{kind:g.kind,legs:via.length,...(g.platform && {platform:true})});
      }
    } else if (g.kind==="portal" && first.portal && legs.length===1 && !escape && !g.enter &&
        !g.departure && !g.fieldSurvey && !c.lastPenalty && (g.untried || g.repeatVisit) &&
        distance(g,target)<1 && isOutdoorCell(pose.objCellId) && isOutdoorCell(first.lb)) {
      const reason={};
      const bend=entranceBend(pose,first,h.s,wallsAt,reason);
      if (bend?.length && [...bend,first].every((leg,i)=>clearBend(i?
          {...bend[i-1],objCellId:bend[i-1].lb}:pose,leg,g))) {
        via=bend;
        g.bent=true;
        emit("street-route",{kind:g.kind,legs:via.length,...reason});
      }
    } else if (!escape && !isEnvCellId(pose.objCellId) && !isEnvCellId(first.lb) &&
        !first.portal && g.distance>=12 && g.distance<=150) {
      const walls=wallsAt(pose), [x,y]=xy(pose);
      if (walls.length && crossesWall(x,y,worldX(first.lb,first.x)-x,worldY(first.lb,first.y)-y,walls)) {
        via=streetPlan(walls,pose,first,terrain,doors,false,h.s,inward || legs[1]);
        const court=!via && inward && courtApproach(pose,g,plan,exclude,walls,first,inward);
        if (court) {
          via=court.via;
          courtInward=court.inward;
          if (court.alternative) {
            g.avoidEntrance=g.streetStep;
            first=legs[0]=court.alternative;
            g.streetStep=coord({...first,objCellId:first.lb});
          }
        }
        if (via?.length) emit("street-route",{kind:g.kind,legs:via.length,
          ...(court && {court:true,alternate:!!court.alternative})});
      }
    }
    via ??= aroundObstacle(pose,g,first,legs.length===1);
    if (via===null && isEnvCellId(pose.objCellId)) return c.finish("unsafe","unsupported floor");
    const disks=avoidOpenings(g);
    via ??= approach(h.s,pose,first,{portals:disks});
    if (g.quietPath && (via?.length || legs.length!==1 || !first.portal)) {
      g.deferred=true;
      return c.finish("unsafe","indirect approach");
    }
    if (disks && via?.length && crossesOpening(pose,first,disks))
      emit("portal-detour",{kind:g.kind,steps:via.length});
    const course=via?.length?[...via,...legs]:legs;
    if (scoutingRoom && !escape && optionalWalk(g) && visits.interior(pose)) {
      const disks=roomHazards(pose,false);
      if (disks.length && crossesRoomHazard(pose,course,disks))
        return c.finish("interrupted","room hazard");
    }
    const turn=flightTurn(g,pose,course[0]);
    followWalk(g,turn?[...turn,...course]:course);
    if (courtInward && !turn && c.goal===g && router.state==="WALK") {
      g.courtRoute=router.route;
      g.courtInward=courtInward;
    }
    if (g.kind==="attune" && target.compass && via?.length && !turn && c.goal===g &&
        router.state==="WALK" && router.route?.at(-1)===first &&
        course.every(l=>isOutdoorCell(l.lb) && !l.portal && !l.enterCell)) {
      let edge=0;
      for (const l of via) edge=Math.max(edge,distance(g,{...l,objCellId:l.lb}));
      if (Number.isFinite(edge) && edge>RADAR_RANGE_OUTDOOR)
        g.stoneBend={route:router.route,edge,at:c.now};
    }
  }
  function needGeometry(cell) {
    if (!isEnvCellId(cell) || graph?.has(cell)) return false;
    if (!loading && c.now>=geometryRetry) {
      geometryRetry=c.now+geometryDelay;
      loading=playerGraph(cell,globalThis.__hbSceneWasm,emit)
        .then(rows=>{graph=rows; if (!rows) emit("geometry-missing");})
        .catch(()=>emit("geometry-missing")).finally(()=>{loading=null;});
    }
    return true;
  }
  function requestPeace(mode) {
    if (!(mode>1) || blocked("peace") || !h.ChangeCombatMode) return false;
    m.cooldown.peace=c.now+5000;
    h.ChangeCombatMode(1);
    peaceUntil=c.now+1200;
    return true;
  }
  function quietForItems(range,resting=false) {
    return (!rest || resting) && !shop && !escape && !m.armorTrial && !combat.locked && !combat.underAttack() &&
      !busyLoot() && !c.goal?.challenge && !c.goal?.interaction && !c.goal?.returnPortal && !c.goal?.departure &&
      !c.goal?.untried && !c.goal?.repeatVisit && !c.goal?.issued &&
      !live.some(p=>p.kind==="creature" && p.distance<range);
  }
  function practiceSafe(rested=true) {
    return hp()>=.95 && stam()>=(rested ? .75 : .55) && quietForItems(30);
  }
  // Check voluntary study again before each gear change or cast.
  // A much stronger creature can enter view before ever attacking.
  function quietLesson(rested=true) {
    if (!practiceSafe(rested)) return false;
    const pose=h.snap.pose, outside=m.level>0 && pose?.cellResolved!==false && isOutdoorCell(pose?.objCellId);
    const limit=trialCeiling(m.level);
    return !live.some(p=>p.kind==="creature" &&
      (p.pressureAt!=null && (p.approaching || levelOf(p)>Math.max(m.level+1,1.2*m.level)) ||
       outside && p.at===c.now && p.resolvedNear && beyondTrials(p,limit)));
  }
  function safeToReplenish() {
    const g=c.goal;
    return hp()>=.8 && stam()>=.35 && quietForItems(48,true) && !loading && !returns.length && clearSpot(h.snap.pose) &&
      router.state!=="PORTAL" && !m.discovery?.outing && !interested() && !social.lootTask() &&
      (g ? !g.guid && !g.plan && !g.contact && !g.refuge && !g.objective && !g.lookForPortal &&
        !g.paidRoom && (g.kind==="scout" || g.kind==="revisit") : router.state!=="WALK");
  }
  function consolidate() {
    if (c.now<stackAfter || !h.MergeStacks || h.has?.("MergeStacks")===false ||
        m.discovery?.outing || hp()<.85 || stam()<.75) return false;
    // A single internal transfer needs no gear change. While recovering,
    // require extra clearance and a full main pack at the loot reserve.
    const recovering=hp()<.95;
    if (!quietForItems(recovering ? 48 : 30) || social.lootTask()) return false;
    const pack=c.pack(), {main,free}=pack;
    if (recovering && (main!==0 || !Number.isSafeInteger(free) || roomForDrops(free))) return false;
    stackAfter=c.now+15000;
    const reserve=lessonReserve(h,items,known,free,blocked,scrolls);
    const forPractice=free>reserve && practice.needsMainSlot(main);
    const forMaterials=!forPractice && free>reserve && main<=8 && items.some(i=>i.containerId===0 && partialStack(i)) &&
      balance(h,items,0)>0 && materials.needsMainSlot(c.now,items,pack);
    const mainOnly=forPractice || forMaterials;
    inspectStacksUntil=reserve>12 || mainOnly ? stackAfter:0;
    const active=model.active();
    // The next survey can coincide with the inspection deadline and
    // discard a still-visible reply. Re-read cached stack appraisals on
    // demand. Only the normal survey can request a missing appraisal.
    let checked=known;
    if (free>12 && (mainOnly || free<=reserve)) {
      for (const i of items) if (partialStack(i) && !known.has(i.guid)) {
        const row=inspectCarried(i);
        if (!row) continue;
        if (checked===known) checked=new Map(known);
        checked.set(i.guid,row);
      }
    }
    const order=stackPlan(items,checked,free,
      wcid=>active.some(t=>t.wanted.includes(wcid) || model.leads(t,wcid)),blocked,mainOnly?free:reserve);
    if (!order || mainOnly && !items.some(i=>i.guid===order.src && i.containerId===0)) return false;
    if (forPractice) order.forPractice=true;
    if (forMaterials) order.forMaterials=true;
    issue(order,()=>h.MergeStacks(order.src,order.dst,order.amount));
    return true;
  }
  function tick() {
    // Keep the single outstanding receipt, but allow evasive movement
    // while it is pending. No second item use can be issued here.
    const evade=escape && ["heal","equip","unwear","repack","merge","raise","cast","study","train"].includes(m.pending?.kind);
    if (!ready() || c.now<next || m.pending && !evade || !hp()) return;
    next=c.now+250;
    const pose=h.snap.pose;
    if (binding()) {
      if (expired(c.goal,pose)) return c.finish("timeout");
      if (h.GetBusyState() || h.snap.castBusy) return;
      const mode=h.GetCurrentCombatMode();
      if (mode!==1) { requestPeace(mode); return; }
      return walk(pose);
    }
    if (!c.goal) needGeometry(pose.objCellId);
    if (escape) {
      // A heal can buy a safe instant that is gone at the end of the
      // walk. Only stop an ordinary escape after three measured stalls.
      if (trap?.blocked>=3 && !m.pending && !h.GetBusyState() && !h.snap.castBusy &&
          h.GetCurrentCombatMode()===1 && trapped(pose)) return recallFromTrap();
      // Repeated retreats can leave no turn for care. Keep running, use
      // only a health supply in confirmed peace and wait for its receipt.
      // Once in this flight a different, proven supply can use the
      // remainder of an inconclusive treatment's own five-second wait.
      const early=!!(escape.spent && !escape.advanced && hp()<.2 && hp()>0 &&
        blocked("flightCare") && m.cooldown.flightCare===escape.spent.sent+5000 &&
        combat.underAttack() && !combat.locked && ready());
      if (!m.pending && hp()<.8 && (!blocked("flightCare") || early) && !h.GetBusyState() && !h.snap.castBusy) {
        const mode=h.GetCurrentCombatMode();
        if (hp()<.6) {
          if (mode!==1) {if (!early) requestPeace(mode);}
          else if (supply(undefined,early)) m.cooldown.flightCare=c.now+5000;
        } else if (mode===1) {
          const earlier=pursuitCare();
          if (earlier && supply(earlier)) m.cooldown.flightCare=c.now+5000;
        }
      }
      return walk(pose);
    }
    if (h.GetBusyState() || h.snap.castBusy) return;
    if (trap?.stops>=2 && !combat.locked && live.some(p=>p.kind==="creature" && canRepel(p))) return;
    const mode=h.GetCurrentCombatMode();
    if (practice.busy()) {
      const safe=m.practice.boost?safeToReplenish():m.practice.travel==="recall"?practiceSafe():quietLesson();
      return practice.step(items,known,safe);
    }
    if (requestPeace(mode)) return;
    // The host can confirm the change earlier. Keep the quiet period
    // for a delayed update and always respect its live busy flag.
    if (mode!==1 && c.now<peaceUntil) return;
    if (mode===1 && trapped(pose)) return recallFromTrap();
    if (mode===1 && pinnedAfterCare(pose)) return recallFromTrap(pinnedWalk);
    if (mode===1 && !escape && !shop && !m.armorTrial && !combat.locked && !combat.underAttack() &&
        !busyLoot() && !m.pending && hp()>=.75 && !live.some(p=>p.kind==="creature" && p.distance<12)) {
      const restore=weapons.recover(items,known);
      if (restore) return issue(restore,()=>h.SetWielded(restore.guid,restore.mask));
    }
    if (mode===1 && physicallyStuck(pose)) {
      if (blocked("recall")) emit("walk-rescue",{ms:c.now-obstruction.at,attempts:obstruction.turns,
        sinceReturn:c.now-lastRescue.at,remaining:m.cooldown.recall-c.now});
      obstruction=lastRescue=undefined;
      if (c.goal) c.finish("blocked","no displacement");
      return recoverRoute("no displacement",true);
    }
    if (mode===1 && (hp()<=.9 || stam()<=.6) && safeToReplenish() && practice.replenish(items,known)) {
      stop();
      if (c.goal) c.goal.moving=false;
      return;
    }
    const extraCare=travelCare(mode) || approachCare(mode);
    if (extraCare?.wait || supply(extraCare)) return;
    if (m.armorTrial && armor.step(items,known,!rest && !shop && !combat.locked && !combat.underAttack() &&
        !busyLoot() && h.GetCurrentCombatMode()===1 && router.state!=="WALK" && hp()>=.9 && stam()>=.7 &&
        !live.some(p=>p.kind==="creature" && p.distance<24))) return;
    if (rest) { stop(); return; }
    if (shop) return market();
    if (busyLoot()) {
      stop();
      return;
    }
    // The private credit property can be brief. A free field walk can
    // pause on clear ground for an independently verified purchase.
    // Issue stops the router. The next step replans the same walk.
    const g=c.goal;
    const freeWalk=g?.moving && router.state==="WALK" && !isEnvCellId(pose.objCellId) &&
      !isEnvCellId(g.objCellId) && !g.contact && !g.plan && !g.refuge && !g.guid &&
      (g.kind==="scout" || g.kind==="revisit");
    if (mode===1 && (!g && router.state!=="WALK" && router.state!=="PORTAL" || freeWalk) &&
        !loading && !returns.length && !m.discovery?.outing && practiceSafe() && !interested() &&
        !social.lootTask() && training.step(items)) {
      if (freeWalk) g.moving=false;
      return;
    }
    if (mode===1 && quietLesson(false) && practice.plan(items,known,stam()>=.75)) {
      stop();
      return;
    }
    if (mode===1 && c.now>=studyAfter && quietLesson() && !social.lootTask() && h.UseObject) {
      studyAfter=c.now+30000;
      const lesson=lessonFromPack(h,items,known,c.stats,
        i=>model.active().some(t=>t.wanted.includes(i.wcid)),blocked,scrolls);
      if (lesson) return issue(lesson,()=>h.UseObject(lesson.guid));
    }
    if (mode===1 && consolidate()) return;
    if (["scout","leave","revisit"].includes(c.goal?.kind) && !c.goal.returnPortal &&
        (interested() || returns.length) && !combat.underAttack()) {
      choose(pose,true);
    } else if (freeWalk && isFreeWalk(g) && g.kind==="scout" && !g.relief && !g.outing &&
        !g.frontier?.continuing && !g.frontier?.supplier && !g.frontier?.fieldReturn &&
        !loading && !preparing && !m.discovery.outing && !social.lootTask() && !social.seeking() &&
        travelReady() && visits.searchKey() && c.now>=(g.checkEntranceAt ?? 0) &&
        live.some(p=>p.kind==="portal" && p.at===c.now && p.distance<=48 &&
          objectKey(p)===visits.searchKey())) {
      // A long scout can pass the entrance before the next decision.
      // Rebid the live object with the normal safety and access checks.
      // The unfinished scout earns neither a success nor a failure.
      g.checkEntranceAt=c.now+2000;
      choose(pose,"entrance");
    } else if (freeWalk && g.kind==="scout" && !g.checkedMarket && !g.issued && !g.outing &&
        !g.frontier?.entrance && !g.relief && !m.discovery.outing && !loading && isFreeWalk(g) &&
        depleted() && !social.lootTask() && !social.seeking() &&
        live.some(p=>p.kind==="shop" && availableShop(p,objectKey(p)) && safeShop(p))) {
      g.checkedMarket=true;
      choose(pose,"shop");
    } else if (freeWalk && g.kind==="scout" && isFreeWalk(g) && !g.checkedIngredients &&
        !g.issued && !g.outing && !g.relief && !g.departure && !g.forSupplies && !g.frontier?.entrance &&
        !g.frontier?.fieldReturn && !m.discovery.outing && !loading && !preparing &&
        !blocked("market") && !blocked("marketMaterials")) {
      const direct=live.some(p=>p.kind==="shop" && availableShop(p,objectKey(p)) &&
        (g.frontier?.materials ? merchants.active(objectKey(p)):!blocked("materialWalk")) &&
        ingredientStop(p,pose));
      const closer=!direct && g.frontier?.materials && c.lastPenalty<=5 && !suppliesLow() &&
        merchants.nearer(pose,live,shoppingList,(p,k)=>availableShop(p,k) && ingredientStop(p,pose,true));
      // Reconsider once on this step. Keep the search clock and
      // prefer the original seller if it has come into view.
      if (direct || closer) {
        g.checkedIngredients=true;
        choose(pose,"ingredients",closer);
      }
    }
    if (c.now>=nextRaise && router.state!=="WALK") {
      nextRaise=c.now+5000;
      const equip=!m.armorTrial && upgrade(items,known,c.stats,blocked,weapons.holdUpgrade());
      if (equip && !combat.underAttack()) return issue({kind:"equip",key:"equip:"+equip.guid,
        wcid:known.get(equip.guid).wcid,...equip},()=>h.SetWielded(equip.guid,equip.mask));
      const weapon=instrument();
      const needs=practice.needs();
      const firstLesson=()=>practiceSafe() && practice.first(items,known);
      const waiting=r=>practiceSafe() && !social.lootTask() && !loading && !returns.length &&
        !m.discovery?.outing && !interested() && (!g || isFreeWalk(g) && !g.guid && !g.frontier?.entrance &&
          !g.forSupplies && !g.relief && !g.departure) && waitingLesson(h,items,known,c.stats,
          i=>model.active().some(t=>t.wanted.includes(i.wcid)),m.cooldown,r);
      const first=advance(c.stats,known.get(weapon?.guid)?.skill || weapon?.weaponSkill,blocked,
        {...needs,...training.needs(needs,firstLesson,waiting)},m.training?.returns,training.upkeep(),earnings.values());
      if (first) {
        // Catch up after a windfall in small batches. Every step still
        // requires a changed rank and a fresh cost on the character sheet.
        const quiet=!combat.underAttack() && !combat.locked && !live.some(p=>p.kind==="creature" && p.distance<12);
        const raise=quiet && hp()>=.9 && stam()>=.75 && !live.some(p=>p.kind==="creature" && p.distance<30) &&
          training.explore(first,blocked) || first;
        if (quiet && c.stats.unspentXp>=2*raise.cost && ++raises<3) nextRaise=c.now+500;
        else raises=0;
        return issue({kind:"raise",...raise},()=>
          h[{skills:"RaiseSkill",attributes:"RaiseAttribute",vitals:"RaiseVital"}[raise.group]](raise.id,raise.cost));
      }
      raises=0;
    }
    if (c.now>=nextMove && !c.goal && mode===1 && !loading && !returns.length &&
        c.now-sessionStart>=90000 && !m.discovery?.outing && !practice.busy() && !armor.busy() &&
        isOutdoorCell(pose.objCellId) && pose.cellResolved!==false && m.kitTypes.length &&
        suppliesLow() && c.pack().free>4 && hp()>=.95 && stam()>=.8 && quietForItems(48) &&
        clearSpot(pose) && !interested() && !social.seeking() && !social.lootTask() &&
        m.lossAt==null && c.lastPenalty<20 && !m.recentDeaths?.some(t=>c.now-t<120000) &&
        !live.some(p=>p.distance<=60 && ["shop","attune","portal"].includes(p.kind)) &&
        !pursuing() && router.state!=="WALK" && router.state!=="PORTAL") {
      const canRecall=typeof h.RecallToLifestone==="function" && h.has?.("RecallToLifestone")!==false &&
        grounded(pose) && !study.hitAfter(c.now-15000,15000);
      const order=provision.examine(pose,track,{stock,empty:depleted(),money:balance(h,items,0),canRecall});
      if (order) {
        m.cooldown.recall=c.now+recallBackoff;
        return issue(order,()=>h.RecallToLifestone());
      }
    }
    if (c.now>=nextMove && walk(pose)===continueScout) {
      // Rank once with the completed walk recorded. Only another scout
      // may start here, with every ordinary route check still in place.
      choose(pose);
      if (c.goal && urgentScout(pose,c.goal)) {
        emit("scout-continuation",{metres:Math.ceil(closingFoe.distance),estimated:!closingFoe.level});
        walk(pose);
      }
    }
  }
  const slot={name:"Progression",rank:()=>binding() || escape || practice.busy()?"beforeCombatPinned":"beforeIdle",enabled:()=>true,
    wants:ctx=>binding() || !!escape || practice.busy() || !ctx.lootPinned && !ctx.buffPinned,
    tick:()=>{try { tick(); } catch (e) {
      emit("error",{reason:"player tick",operation:e.name}); c.finish("error"); nextMove=next=c.now+5000;
    }},onLeave:c.leave};
  kernel.aux.slots.push(slot);
  c.detach=()=>{
    stop();
    delete combat.allowTarget;
    if (loot) Object.assign(loot,{classify:classifier,allowSearch:searchPolicy,stopSearchWalk,stopSearchOpen,onSearchComplete,onSearchTiming});
    combat.preferredTargetFn=oldPreference;
    kernel.aux.slots.splice(kernel.aux.slots.indexOf(slot),1);
  };
}
