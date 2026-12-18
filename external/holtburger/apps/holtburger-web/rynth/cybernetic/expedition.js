// A bounded field trial. Route candidates come from the atlas. Only live
// inventory and the actual destination can advance a trip. A new campaign
// invocation may request another trial, a browser reconnect may not.
import { isEnvCellId } from "../nav_frame.js";
import { distance } from "./trail.js";
import { den } from "./necklace.js";

export function inHub(pose, plan) {
  return !!plan && pose?.objCellId >>> 16 === plan.hub;
}

export function isProof(plan, item) {
  return !!plan?.proof && plan.proof.wcid === item.wcid && plan.proof.name === item.name;
}

const hubGem = i => i.guid && i.wcid === 49563 && i.name === "Facility Hub Portal Gem" && !i.equipMask;

// ACC lists four fixed spawns. The outdoor generator can add a second
// group between the landing and camp. Never walk towards a map pin to
// discover which group is actually there.
function campView(plan,pose,live) {
  let target, guards=0;
  const seen=new Set();
  for (const p of live) {
    if (p.kind!=="creature" || distance(p,pose)>84 && distance(p,plan.camp)>44) continue;
    if (!p.guid || seen.has(p.guid) || p.name!=="Banderling Bandit" ||
        !(distance(p,plan.camp)<=65)) return {unsafe:true};
    seen.add(p.guid);
    if (p.wcid===plan.target && !target) target=p;
    else if (p.wcid!==22809 || ++guards>3) return {unsafe:true};
  }
  return {target, guards};
}

// The Warden pays once. Keep the proof, quest state and eligibility
// local. A clear departure and this pilot's wins against both variants
// are mandatory before deliberately meeting four level-50 bandits.
export function staffTrip(c,pose,items,live,preparing=false) {
  const {research:r,memory:m,stats,health,bot,now}=c,plan=r?.staff;
  if (!plan?.camp || !m.quests.earlyExit || stats.level<plan.tier || m.trip?.shown && m.trip.id===plan.id ||
      !pose?.objCellId || isEnvCellId(pose.objCellId) || !m.returnPoint?.objCellId ||
      m.pending || m.withdrawing || m.fatigue || m.recoveringSince!=null || m.danger?.until>now ||
      m.assignment || m.burdenHold || m.headChange || m.magicSwap || m.roaming?.departing ||
      m.research?.pair || m.dungeons?.recovery || m.dungeons?.open || m.prospects?.open ||
      m.dungeons?.hubAfter>now || m.cooldown["hub-gem"]>now || !items.some(hubGem) ||
      !bot.host.RecallToLifestone || !bot.host.UseObject || !bot.host.GiveObject ||
      bot.combat.locked || bot.combat.underAttack?.()!==false || !Array.isArray(live) ||
      live.some(p=>p.kind==="creature" && !(distance(pose,p)>48))) return;
  const proof=items.find(i=>isProof(plan,i)),previous=m.trip?.id===plan.id && m.trip;
  if (proof?.equipMask) return;
  if (!preparing && previous && (previous.offered || previous.retry || now-previous.at<300000 ||
      previous.attempts && !proof)) return;
  const hp=stats.vitals[1],st=stats.vitals[3],pack=c.pack(),stock=c.routeStock?.();
  if (!pack || health?.vitae || !(hp.current>=.95*hp.max && st.current>=.8*st.max &&
      health?.deficit<=3 && health.pressure<=.35 && stock?.quest==="free" && pack.burdenPercent<=95)) return;
  if (!proof && !(hp.max>=150 && m.meleeBuild && m.armor?.bare===0 &&
      (bot.host.nearbyRangeM===0 || bot.host.nearbyRangeM>=48) &&
      pack.kitUses>=20 && pack.mainFree>=2 && pack.free>=3 &&
      stock.active>=4 && stock.elixirs>=3 && m.yields?.[plan.target]?.n>=1 && m.yields?.[22809]?.n>=3)) return;
  return {...plan,run:now,auto:true,retry:!!previous};
}

export function missionGoals(plan, trip, pose, items, live, atlas, memory) {
  if (!inHub(pose, plan)) return;
  const result = [];
  function add(wcid, name, kind, extra = {}) {
    const p = [...live, ...atlas].find(r => r.objCellId >>> 16 === plan.hub &&
      r.wcid === wcid && r.name === name && (kind !== "portal" || r.kind === "portal"));
    const key = kind + ":" + wcid + ":hub";
    if (p && !(memory.cooldown[key] > memory.elapsed))
      result.push({ ...p, key, kind, hub:plan.hub, refs: plan.refs, score: 300 - result.length,
        distance: distance(pose, p), ...extra });
  }
  const proof = items.find(i => isProof(plan, i) && !i.equipMask);
  if (proof && trip.verified && !trip.shown && !trip.offered)
    add(plan.warden, "Warden", "show", { item: proof.guid, proof: proof.wcid });
  if (plan.warden && !trip.spoken && !trip.shown) add(plan.warden, "Warden", "talk", { quest: "warden-" + plan.id });
  if (!proof && !trip.shown && (!plan.camp || trip.verified && trip.admitted))
    add(plan.portal, plan.name, "portal", { destination: plan.exterior || plan.destination });
  return result;
}

export function expedition(c, plan) {
  const { bot: { host, loot }, memory: m, emit } = c;
  if (!plan) return;
  if (plan.id === "necklace") return den(c, plan);
  if (m.trip?.id !== plan.id || m.trip.run !== plan.run) {
    m.trip = { id: plan.id, run: plan.run, phase: "prepare", at: c.now, attempts: 0 };
    if (plan.auto) Object.assign(m.trip,{auto:true,retry:plan.retry});
    emit("expedition", { id: plan.id, listedXp: plan.listedXp, refs: plan.refs, population: plan.population });
  }
  const trip = m.trip;
  const transition = (phase, reason) => {
    if (phase === trip.phase) return;
    trip.phase = phase;
    trip.at = c.now;
    emit("journey", { id: plan.id, phase, reason,
      duration: c.now - (trip.start ?? c.now), xp: m.lastXp - (trip.xp ?? m.lastXp),
      kills: m.metrics.kills - (trip.kills ?? m.metrics.kills) });
  };
  const classifier = loot?.classify;
  if (loot && plan.proof) loot.classify = (guid, context) => {
    if (trip.phase !== "hunt") return classifier?.call(loot, guid, context);
    return isProof(plan, { wcid: host.TryGetObjectWcid(guid), name: host.TryGetObjectName(guid) })
      ? "pickup" : "skip";
  };
  let probeAt, inspected, readyAt, carrier;
  // The furthest guards are beyond the ordinary 60 m snapshot. Widen
  // observation during this trip only. Combat keeps its own pull range.
  const range=host.nearbyRangeM;
  if (plan.camp && range>=48 && range<96) host.nearbyRangeM=96;
  function observe(pose, items, live = []) {
    if (trip.phase === "done" || m.recoveringSince != null) return;
    const region = pose.objCellId >>> 16;
    if (plan.camp && region===plan.destination) {
      if (m.withdrawing || m.fatigue || c.health?.vitae)
        return transition("done","withdrawal");
      if ((trip.phase==="leave" || !carrier && trip.phase!=="return") &&
          (c.bot.combat.locked || c.bot.combat.underAttack?.()))
        return transition("done","withdrawal");
    }
    if (region === plan.hub && trip.phase !== "leave") {
      trip.start ??= c.now;
      trip.xp ??= m.lastXp;
      trip.kills ??= m.metrics.kills;
      if (trip.phase !== "hub") {
        trip.spoken = false;
        delete trip.admitted;
        transition("hub", "observed");
        probeAt = inspected = undefined;
      }
      const gate = live.find(i => i.wcid === plan.portal && i.name === plan.name && i.kind === "portal");
      if (gate && gate.guid && !inspected && !m.pending) {
        if (probeAt == null && host.RequestId && !host.snap?.busy && !host.snap?.castBusy) {
          host.RequestId(gate.guid);
          probeAt = c.now;
        }
        const min = host.TryGetObjectIntProperty?.(gate.guid, 86);
        const max = host.TryGetObjectIntProperty?.(gate.guid, 87);
        if (min != null || max != null || c.now - probeAt >= 5000) {
          inspected = true;
          emit("gate-level", { id: plan.id, min, max, level: c.stats.level });
          if (min > c.stats.level || (max > 0 && max < c.stats.level)) transition("leave", "gate-level");
          else if (plan.camp && min===plan.tier) trip.admitted=true;
        }
      }
      if (c.stats.level < plan.tier && c.now - trip.at > 8000) transition("leave", "below-tier");
      if (m.cooldown["portal:" + plan.portal + ":hub"] > c.now + 60000 &&
          c.now - trip.at > 8000 && !m.pending) transition("leave", "gate-blocked");
      // A long wing can take over a minute at high burden. Only allow
      // the extension after actually descending into the lower corridor.
      const budget = pose.z > 4 ? 45000 : pose.z < -4 ? 150000 : 90000;
      if (trip.shown || trip.offered && !m.pending) transition("leave",trip.paid ? "reward":"unconfirmed");
      else if (c.now-trip.at>budget) transition("leave","hub-timeout");
      if (plan.camp && trip.spoken && !trip.verified && !m.pending && c.now-(trip.heard ?? trip.at)>15000)
        transition("leave","warden-unconfirmed");
    } else if (region === plan.destination && trip.phase !== "leave") {
      if (plan.camp && trip.phase==="hub" && (!trip.verified || !trip.admitted ||
          isEnvCellId(pose.objCellId) || !(distance(pose,plan.landing)<=24)))
        return transition("leave","unexpected-landing");
      trip.start ??= c.now;
      trip.xp ??= m.lastXp;
      trip.kills ??= m.metrics.kills;
      if (trip.phase !== "hunt" && trip.phase !== "return") transition("hunt", "observed");
      const proof=items.find(i=>isProof(plan,i) && !i.equipMask);
      if (proof) {
        if (plan.camp && !trip.proof) {
          trip.proof=proof.guid;
          emit("trophy-pickup",{lb:region,wcid:proof.wcid,name:proof.name,source:plan.target,
            recipient:plan.warden,listedXp:plan.listedXp,show:true,refs:plan.refs});
        }
        transition("return", "proof");
      }
      if (plan.camp && trip.phase==="hunt") {
        const view=campView(plan,pose,live);
        if (view.unsafe || !(host.nearbyRangeM===0 || host.nearbyRangeM>=84)) {
          if (c.bot.combat.locked || c.bot.combat.underAttack?.()) return transition("done","withdrawal");
          return transition("leave","unsafe-camp");
        }
        if (!carrier) {
          if (!view.target || view.guards!==3 || c.bot.combat.underAttack?.()!==false) readyAt=undefined;
          else readyAt ??= c.now;
          if (c.now-trip.at>=6000 && c.now-readyAt>=2000) carrier=view.target.guid;
          else if (c.now-trip.at>=10000) return transition("leave","unverified-camp");
        } else if (!trip.guardian && view.target?.guid!==carrier && !c.bot.combat.locked)
          return transition("leave","lost-target");
      }
      if (plan.camp && (c.now-trip.at>180000 ||
          trip.phase==="return" && (c.now-trip.at>60000 || !proof || !items.some(hubGem))))
        transition("leave","withdrawal");
      if (trip.phase === "hunt") {
        const dry = c.now - Math.max(trip.at, m.metrics.lastXpMs || 0);
        const duration = c.now - (trip.start ?? trip.at);
        if (dry >= 120000) transition("leave", "no-xp");
        else if (duration >= 480000 && (m.lastXp - trip.xp) * 60000 / duration < 2500)
          transition("leave", "low-rate");
      }
    } else if (trip.phase === "hub" && !m.pending) {
      // Some Hub portals deposit the user *outside* the dungeon.
      // Never mark that as an indoor arrival.
      transition("outside", region === plan.exterior ? "trailhead" : "unexpected-landing");
      emit("approach-region", { id: plan.id, cell: pose.objCellId });
    } else if (trip.phase === "leave" && region !== plan.destination && region !== plan.hub && !m.pending)
      transition("done", "back");
    if (trip.phase === "outside" && c.now - trip.at > 90000) transition("done", "unresolved");
    if (trip.phase === "travel" && !m.pending && c.now - trip.at > 20000) {
      if (trip.attempts >= 2) transition("done", "gem-failed");
      else transition("prepare", "retry");
    }
    if (loot && trip.phase === "hunt" && plan.hunt) loot.deferNewCorpses = true;
    if (loot && trip.phase === "hunt" && plan.proof) {
      // Leave the reserve available for a verified trophy. Ordinary
      // corpses otherwise compete with a limited number of pack slots.
      loot.reserveSlots = 1;
      if (!trip.guardian && !plan.camp) loot.deferNewCorpses = true;
    }
  }

  return {
    observe,
    target: wcid => { if (plan.target && wcid === plan.target && trip.phase === "hunt") trip.guardian = true; },
    died: () => { if (trip.phase !== "prepare") transition("done", "death"); },
    focus: () => ["travel", "return", "leave"].includes(trip.phase) || !!plan.auto && trip.phase==="prepare" ||
      !!plan.camp && trip.phase==="hunt" && !carrier,
    goals: (pose, items, live, atlas) => {
      if (plan.camp && trip.phase==="hunt") {
        const p=carrier && !trip.guardian && campView(plan,pose,live).target;
        if (!p || p.guid!==carrier || m.cooldown["hunt:"+p.guid]>c.now) return [];
        return [{...p,kind:"hunt",key:"hunt:"+p.guid,distance:distance(pose,p),score:300}];
      }
      if (trip.phase === "outside") {
        const p = [...live, ...atlas].find(i => i.kind === "portal" && i.name === plan.dungeon &&
          (!plan.entrance || i.wcid === plan.entrance) && !isEnvCellId(i.objCellId) && distance(pose, i) <= 100);
        if (p) {
          const key = "portal:" + p.wcid + ":entrance";
          if (!(m.cooldown[key] > c.now)) return [{ ...p, kind: "portal", key, score: 300,
            distance: distance(pose, p), destination: plan.destination, refs: plan.refs }];
        }
      }
      if (trip.phase === "hub") return c.stats.level < plan.tier ? [] :
        missionGoals(plan, trip, pose, items, live, atlas, m);
    },
    order(pose, items, prepared, live) {
      if (trip.phase === "leave") {
        if ((trip.recalls || 0) >= 2 && c.now - trip.at > 60000) {
          transition("done", "recall-failed");
          return;
        }
        if (c.now >= (trip.nextRecall || 0) && host.RecallToLifestone)
          return { kind: "recall", key: "recall", from: pose };
        return;
      }
      if (trip.phase !== "prepare" && trip.phase !== "return") return;
      if (plan.auto && trip.phase==="prepare" && (c.now-trip.at>20000 || !staffTrip(c,pose,items,live,true)))
        return transition("done","preparation");
      // Our first equipped Soldier wandered at 27–31 HP for minutes,
      // fighting between regeneration ticks while waiting for 35%. The
      // gem goes to a safe staging area. Keep the combat and motion locks.
      if (trip.phase === "prepare" && ((!prepared && !(m.metrics.upgrades && c.now - trip.at > 8000)) ||
          !m.quests.earlyExit || c.stats.level < plan.tier || isEnvCellId(pose.objCellId) ||
          !(c.stats.vitals[1].current > 0))) return;
      const item = items.find(hubGem);
      if (plan.camp && trip.phase==="return" && c.now-trip.gemAt<31000) return;
      if (!item || m.cooldown["hub-gem"] > c.now) return;
      return { kind: "travel", key: "hub-gem", guid: item.guid, wcid: item.wcid, from: pose, expected: plan.hub };
    },
    sent(order) {
      if (order.kind === "recall") {
        trip.recalls = (trip.recalls || 0) + 1;
        trip.nextRecall = c.now + 30000;
      } else {
        trip.attempts++;
        trip.gemAt=c.now;
        trip.start ??= c.now;
        trip.xp ??= m.lastXp;
        trip.kills ??= m.metrics.kills;
        transition("travel", "gem");
      }
    },
    detach() {
      if (loot && plan.proof) loot.classify = classifier;
      if (plan.camp && range>=48 && range<96 && host.nearbyRangeM===96) host.nearbyRangeM=range;
    },
  };
}
