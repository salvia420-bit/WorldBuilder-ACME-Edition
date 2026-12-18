import { IT, PROP, VITAL, classifyConsumable, itemSpellIds, objInt } from "../vt/support/consumables.js";
import { healingKit } from "./economy.js";
import { observeStamina, recordedSupply } from "./stamina.js";

// Inventory categories and object behavior are independent. ACE marks
// usable Food objects even when the category is Misc or CraftCookingBase.
const FOOD = 0x8000, RETAINED = 0x1000000, RARE = 0x10000000;
const cooking = 0x400000;
// Local ACE caps a heal at five points per remaining stamina before
// ratings. At zero a kit can lose a charge without restoring any HP.
// A missing or incomplete vitals snapshot is not evidence of exhaustion.
export function staminaFraction(stats) {
  const stamina = stats?.vitals?.[VITAL.STAMINA];
  if (Number.isFinite(stamina?.max) && stamina.max > 0 && Number.isFinite(stamina.current) &&
      stamina.current >= 0 && stamina.current <= stamina.max) return stamina.current / stamina.max;
}

export function exhausted(stats) {
  return staminaFraction(stats) === 0;
}

// With no eligible items the Supplies slot can be disabled between
// sending a kit and receiving UseDone. status() is a passive snapshot.
// Let the owner settle its own receipt or timeout before waiting on it.
export function supplyBusy(c) {
  const supplies = c.bot.vt?.support?.supplies;
  return c.supplyAfter > c.now || !!(supplies?.slot?.pinned?.() ?? supplies?.status().inFlight);
}

const axes = {
  HealthKit: VITAL.HEALTH,
  HealthFood: VITAL.HEALTH, HealthPotion: VITAL.HEALTH, StaminaFood: VITAL.STAMINA,
  StaminaPotion: VITAL.STAMINA, ManaPotion: VITAL.MANA,
};

// Item names alone cannot distinguish food, a spell, or a quest hand-in.
// Only use an observed, positive vital boost on an ordinary known item.
function examine(h, item, flags) {
  const id = item.guid;
  const appraisal = h.TryGetObjectAppraisal?.(id);
  const props = appraisal?.properties ?? appraisal;
  const read = (name, key) => props?.ints?.[name] ?? props?.ints?.[key] ?? objInt(h, id, key);
  const booster = read("BoosterEnum", PROP.BOOSTER_ENUM);
  const boost = read("BoostValue", PROP.BOOST_VALUE);
  const quest = props?.strings?.Quest || props?.strings?.[33] || props?.strings?.QuestRestriction ||
    props?.strings?.[37] || h.TryGetObjectStringProperty?.(id, 33) || h.TryGetObjectStringProperty?.(id, 37);
  const retained = props?.bools?.Retained || props?.bools?.[PROP.BOOL_RETAINED] ||
    h.TryGetObjectBoolProperty?.(id, PROP.BOOL_RETAINED);
  const inscribed=props?.strings?.Inscription || props?.strings?.[7] || h.TryGetObjectStringProperty?.(id,7);
  const special = !!(quest || retained || inscribed || (flags & (RETAINED | RARE)) || itemSpellIds(h, id, appraisal).length ||
    appraisal?.identifySuccess === false);
  const usable = flags == null ? item.itemType === IT.FOOD : !!(flags & FOOD);
  let type;
  if (usable && !special && [2, 4, 6].includes(booster) && Number.isFinite(boost) && boost > 0) {
    const kind = classifyConsumable({ ...item, itemType: IT.FOOD }, { ints: { BoosterEnum: booster } });
    if (axes[kind] === booster - 1) type = kind;
  }
  return { booster, boost, usable, special, identified: !!appraisal && appraisal.identifySuccess !== false, type };
}

// Walking clear can consume the entire break before a dungeon trip.
// Help finish a funded rest without spending the combat reserve.
// The normal supplies loop handles identification, thresholds and use.
function prepBottle(c,hp,st) {
  const m=c.memory,run=m.fatigue;
  if (!(run?.dungeon && run.prepDoses>=0 && run.prepDoses<2 &&
      run.start===m.dungeons?.preparation?.start && c.now-run.start>=10000 && c.now-run.start<85000 &&
      hp.current>=.9*hp.max && st.current>.25*st.max && c.kitUses>=12 &&
      !m.pending && !m.withdrawing && !m.assignment && m.recoveringSince==null &&
      !c.bot.combat.locked && !supplyBusy(c))) return;
  const scan=c.fieldContext?.(c.bot.host.snap?.pose);
  if (!(scan?.underAttack===false && scan.within12===0 && scan.above120===0 && scan.unknown===0)) return;
  const stock=c.routeStock?.(),need=run.target-st.current;
  if (!(stock?.quest==="free" && stock.active>=3 && stock.elixirs>=1)) return;
  if (!run.prepDoses && stock.elixirs>3 && need>=45 && need<=75 && st.max-st.current>=65) return 2470;
  // Keep a full dose for combat and at least 195 points in total
  // even when the healer sold mostly small bottles.
  const small=2-run.prepDoses;
  if (stock.potions>=4 && stock.elixirs*65+(stock.potions-small)*25>=195 &&
      need>=15 && need<=25*small+10 && st.max-st.current>=25) return 378;
}

export function provision(c) {
  const { bot, memory, emit } = c;
  const h = bot.host;
  const checks={supplied:memory.bottleChecks || {}};
  delete memory.bottleChecks;
  const requested = new Map(), assessed = new Map(), logged = new Set();
  let nextId = 0, lastAction, pending, receipt, kitHeld = false, reserving = false;
  let busyKits=0;
  let zeroUntil = 0, zeroHeal, urgentSince, healedForReturn, parkedAt;
  const previousVital = {};
  const charges = new Map();
  c.supplyMessage = text => {
    // Never store raw chat or treat a line as evidence without the actual
    // VTank action and a matching inventory decrease.
    const action = bot.vt?.support?.supplies?.status().lastAction;
    if (action?.kind !== "use") return;
    if (action.type === "HealthKit") {
      const kit = /^You (?:fail to heal yourself|(?:expertly )?heal yourself for (\d+) Health points)\. Your (.+) (?:has (\d+) uses? left|is used up)\.$/.exec(text);
      if (kit) receipt = { action, name: kit[2], remaining: Number(kit[3] || 0),
        amount: kit[1] == null ? undefined : Number(kit[1]) };
      return;
    }
    const match = /^The (.+) restores (\d+) points of your (Health|Stamina|Mana)\.$/.exec(text);
    if (match && action.type?.startsWith(match[3]))
      receipt = { action, name: match[1], amount: Number(match[2]) };
  };
  return (items, previous) => {
    const supplies = bot.vt?.support?.supplies;
    if (!supplies?.setSessionItems) return;
    const { vitals } = c.stats;
    let status = supplies.status();
    if (status.busyKits>busyKits) {
      emit("kit-busy",{count:status.busyKits-busyKits,hp:vitals[VITAL.HEALTH]?.current,
        stamina:vitals[VITAL.STAMINA]?.current});
      busyKits=status.busyKits;
    }
    const action = status.lastAction;
    // A VTank use request is only an attempt. Record the two observed
    // changes separately. Regeneration or damage can coincide with a use.
    if (action !== lastAction && action?.kind === "use" && axes[action.type]) {
      if (action.type==="HealthKit" && memory.dungeons?.open?.phase==="return")
        healedForReturn=memory.dungeons.open;
      zeroHeal=undefined;
      if (action.retryAfterZero) emit("kit-retry",{stamina:vitals[VITAL.STAMINA]?.current,
        hp:vitals[VITAL.HEALTH]?.current});
      // UseDone can release the shared slot before the animation finishes.
      // Allow a quiet interval before a transfer that requires idle hands.
      c.supplyAfter = c.now + 1500;
      const old = previous.find(i => i.guid === action.guid);
      if (action.type==="StaminaPotion" && memory.fatigue?.prepDoses!=null)
        memory.fatigue.prepDoses+=old?.wcid===378 ? 1 : 2;
      const before = previousVital[axes[action.type]];
      if (old && Number.isFinite(before)) pending = { old, action, before, at: c.now, uses: charges.get(old.guid),
        stamina: previousVital[VITAL.STAMINA] };
    }
    lastAction = action;
    for (const id of Object.values(VITAL)) previousVital[id] = vitals[id]?.current;
    charges.clear();
    for (const i of items) if (healingKit(i)) charges.set(i.guid, objInt(h, i.guid, PROP.STRUCTURE));
    // Two identical kits may have very different reserves. Preserve
    // unknown Structure values instead of assuming fresh vendor stock.
    const uses = [...charges.values()];
    c.kitUses = items.length && uses.every(n => Number.isInteger(n) && n >= 0)
      ? uses.reduce((a,b) => a + b,0) : undefined;
    if (pending) {
      const { old, at, action: use } = pending;
      const kind = use.type;
      const held = items.find(i => i.guid === old.guid && i.wcid === old.wcid);
      const kit = kind === "HealthKit";
      const remaining = held ? charges.get(old.guid) : 0;
      const reduced = items.length > 0 && (kit ? pending.uses > 0 && remaining === pending.uses - 1 :
        (held?.stackSize ?? 0) < old.stackSize);
      const delta = previousVital[axes[kind]] - pending.before;
      const matched = reduced && receipt?.action === use && receipt.name === old.name &&
        (!kit || receipt.remaining === remaining);
      if (!previousVital[VITAL.HEALTH] || memory.recoveringSince != null || c.now - at > 4000) pending = null;
      else if (matched || (!kit && reduced && delta > 0) || c.now - at >= 3000) {
        // ACE can report a failed heal that consumed a charge. A success
        // message gives the attempted amount before incoming damage.
        const result = kit ? { beforeUses: pending.uses, remaining, hpPercentAtUse:use.hpPercent,
          failed: matched ? receipt.amount == null : undefined,
          staminaBefore: pending.stamina, staminaAfter: previousVital[VITAL.STAMINA] } : {};
        emit("supply-outcome", { kind, wcid: old.wcid, reduced, delta, ...result,
          restored: matched ? receipt.amount : undefined, duration: c.now - at });
        if (kit && matched && receipt.amount>0 && delta>0 && vitals[VITAL.HEALTH]?.max>0) {
          supplies.kitProgress?.(use,100*Math.min(delta,receipt.amount)/vitals[VITAL.HEALTH].max);
          if (status.parkedAxes?.includes("hp")) status=supplies.status();
        }
        if (kit && matched && receipt.amount === 0 && pending.stamina <= 2) {
          zeroUntil=c.now+6000;
          if (remaining>0 && !use.retryAfterZero && previousVital[VITAL.STAMINA]===0)
            zeroHeal={at:c.now,use,remaining,wcid:old.wcid};
        }
        pending = null;
      }
    }
    const rows = [];
    const held = new Set();
    const dry = c.variant === "adaptive" && exhausted(c.stats);
    const hp = vitals[VITAL.HEALTH];
    const parked = status.parkedAxes?.includes("hp") === true;
    if (parked !== (parkedAt != null)) {
      emit("health-hold",{parked,hp:hp?.current,max:hp?.max,kitUses:c.kitUses,
        elapsedMs:parked ? undefined : c.now-parkedAt});
      parkedAt=parked ? c.now : undefined;
    }
    const autonomous = c.variant==="adaptive" && !!c.research && !c.expedition && memory.quests?.earlyExit;
    const urgent = autonomous && hp?.current>0 && hp.current<=.5*hp.max && !dry &&
      memory.recoveringSince==null && charges.size>0 && c.kitUses!==0;
    // Give VT a short chance to finish a heal or try again before
    // looting or initiating another fight. A refusal cannot pin play.
    if (!urgent) urgentSince=undefined;
    else urgentSince ??= c.now;
    c.urgentHeal=!!urgent && c.now-urgentSince<4000;
    // The idle top-off can use a charge at 94% health. Keep enough
    // stamina to attempt a useful heal when the next encounter begins.
    // Below the ordinary 60% threshold even a small heal may matter.
    const stamina = vitals[VITAL.STAMINA]?.current;
    const fraction = staminaFraction(c.stats);
    if (autonomous) observeStamina(c,fraction);
    // Standing still can regenerate just enough to spend a charge,
    // then immediately drop back to zero. Keep a rest from feeding
    // that loop while the sheet still shows a usable health margin.
    const saving = c.health?.healing && (memory.fatigue || c.goal?.initialStamina != null || fraction <= .05);
    const lowStamina = c.variant === "adaptive" && fraction > 0 &&
      hp?.max > 0 && hp.current >= hp.max * .60 &&
      (saving && (!autonomous || hp.current>.75*hp.max) || stamina * 5 <= hp.max * .10);
    // A quiet top-off for a small scratch can spend the last charge.
    // Only use a fresh assessment and never withhold an emergency heal.
    const check = c.health?.healing;
    const dungeon=memory.dungeons?.open, journey=memory.prospects?.open;
    const step=dungeon?.phase==="inside" && dungeon.stepUp && dungeon.returnFloor>0;
    // Kits also need stamina. A crowd drained the last 48 points in
    // seven seconds despite repeated heals. Use the same full-dose
    // threshold as a difficult dungeon while that danger is present.
    const field=autonomous && fraction<=.5 && !step && c.fieldContext?.(bot.host.snap?.pose);
    const crowded=field?.underAttack && field.within12>=4 &&
      (field.above120>=3 || memory.withdrawing && memory.withdrawalOrigin?.crowd);
    const peers=journey?.challenge && journey.target>=.8*c.stats.level && journey.arrived!=null &&
      journey.left==null;
    // Start early even between journeys. Keep an earlier, skill-based
    // line when a peer group or dungeon exit needs more reserve.
    const assessedAt=c.variant==="adaptive" && (step || peers) && check?.skill>0 &&
      check.topOffBelow>0 && c.kitUses>=6 && fraction>=.35 && hp?.max>0
      ? Math.min(85,Math.ceil(100*Math.max(1-check.topOffBelow/hp.max,
        step ? dungeon.returnFloor/hp.max+.05 : 0))) : undefined;
    const combatAt=autonomous ? Math.max(75,assessedAt || 0) : assessedAt;
    const scratch = check && hp?.max > 0 && hp.current > .8 * hp.max &&
      !(hp.current*100 <= combatAt*hp.max) &&
      hp.max - hp.current === check.missing && check.missing < check.topOffBelow;
    // A reported zero-point heal consumed a charge while the animation
    // spent the last point of stamina. Space out just the next attempt.
    // At half health let a campaign try again as soon as stamina
    // returns. The VT item cooldown and no-progress limit still apply.
    const emptyHeal = c.health?.healing && c.now < zeroUntil && fraction > 0 && stamina <= 2 &&
      hp?.max > 0 && hp.current >= .4*hp.max;
    const reserve = lowStamina || scratch || (emptyHeal && !urgent);
    // At 12/146 HP the no-progress hold outlasted a real stamina
    // recovery. Offer the exact same kit once after a verified zero
    // heal, only during a quiet withdrawal with enough stamina to
    // support a quarter-bar heal. VT still checks the live inventory.
    if (zeroHeal && (memory.recoveringSince!=null || action!==zeroHeal.use ||
        !(hp?.current>0 && hp.current<=.35*hp.max) || c.now-zeroHeal.at>60000)) zeroHeal=undefined;
    const retry=zeroHeal && c.variant==="adaptive" && memory.withdrawing && !memory.pending &&
      c.now-zeroHeal.at>=6000 && hp.current<=.25*hp.max && fraction>0 &&
      stamina>=Math.max(6,.05*hp.max) && !bot.combat?.locked && bot.combat?.underAttack?.()===false;
    const topOff = reserve && hp.current < hp.max * .95 && items.some(healingKit);
    if (topOff && !reserving) emit("kit-reserve", { hp: hp.current, max: hp.max, stamina,
      reason: lowStamina ? "stamina" : emptyHeal ? "zero-heal" : "small-heal", missing: check?.missing, threshold: check?.topOffBelow });
    reserving = topOff;
    const hold = dry && hp?.current > 0 && (autonomous ? hp.current<=hp.max*.75 : hp.current<hp.max*.60) &&
      items.some(healingKit);
    if (hold && !kitHeld) emit("kit-exhausted", { hp: hp.current, max: hp.max });
    kitHeld = hold;
    const bottles=[];
    const prep=autonomous && memory.fatigue?.prepDoses!=null ?
      prepBottle(c,hp,vitals[VITAL.STAMINA]) : undefined;
    // Consider only items already present on entry. Seeing a GUID
    // disappear, change or grow invalidates it for this whole session.
    if (items.length) for (const id of Object.keys(checks.supplied)) {
      const i=items.find(i=>i.guid===+id);
      if (!i || !recordedSupply(checks,i) || i.attuned || i.bonded ||
          i.equipMask || i.requiresBackpackSlot || recordedSupply(memory,i)) delete checks.supplied[id];
    }
    for (const item of items) {
      const { guid, wcid } = item;
      if (!guid || !wcid || item.equipMask || item.stackSize < 1) continue;
      if (healingKit(item)) {
        if (!dry && !reserve && charges.get(guid)!==0) rows.push({ guid, wcid, type: "HealthKit", ...(combatAt ? {combatAt} : {}),
          ...(retry && zeroHeal.use.guid===guid && zeroHeal.wcid===wcid && zeroHeal.remaining===charges.get(guid)
            ? {retryAfterZero:true} : {}) });
        continue;
      }
      if (c.variant !== "adaptive" || ![IT.FOOD, IT.MISC, cooking].includes(item.itemType) || item.attuned || item.bonded) continue;
      const checking=autonomous && recordedSupply(checks,item);
      const paid=checking || autonomous && recordedSupply(memory,item);
      if (!paid && memory.loot?.[guid]!==wcid) continue;
      held.add(guid);
      let result = assessed.get(guid);
      // The server appraises a particular object. A five-dose refill
      // and a leftover single share a WCID but need separate replies.
      // Keep the original per-template limit for incidental loot.
      const request=paid || wcid===2470 ? guid : -wcid;
      if (result?.wcid !== wcid || result.awaiting && h.TryGetObjectAppraisal?.(guid)) {
        const flags = h.TryGetObjectDescFlags?.(guid);
        if (item.itemType === IT.MISC && !(flags & FOOD)) continue;
        const info = examine(h, item, flags);
        if (info.usable && !info.identified && !info.special && (checking || info.booster == null || info.boost == null)) {
          if (!requested.has(request) && (paid || requested.size < 32) && h.RequestId) {
            if (nextId > c.now || memory.pending || memory.recoveringSince != null ||
                bot.loot?.pendingItem || h.GetBusyState?.() || h.itemActionToken) continue;
            nextId = c.now + 2000;
            requested.set(request, c.now);
            h.RequestId(guid);
          }
          if (requested.has(request) && c.now < requested.get(request) + 5000) continue;
          // A delayed response can still qualify this exact stack.
          if ((paid || wcid===2470) && requested.has(request)) info.awaiting=true;
        }
        result = { wcid, ...info };
        assessed.set(guid, result);
        if (!logged.has(request) && !info.awaiting) {
          logged.add(request);
          emit("supply-assessed", { wcid, itemType: item.itemType, usable: info.usable, booster: info.booster, boost: info.boost,
            special: info.special, identified: info.identified, kind: info.type, paidStack:paid && !checking ? item.stackSize:undefined });
        }
      }
      const vital = vitals[axes[result.type]];
      if (paid && (result.boost!==paid.boost || result.booster!==4 || !result.usable || result.special)) continue;
      if (checking) {
        if (!result.identified || result.type!=="StaminaPotion") continue;
        (memory.supplied ??= {})[guid]={wcid,remaining:item.stackSize};
        delete checks.supplied[guid];
        emit("supply-rechecked",{wcid,remaining:item.stackSize,boost:result.boost});
      }
      // VT normally tops off idle stamina at 95%. Hold a bottle for
      // the point where a few swings could strand the next kit use.
      if (autonomous && result.type==="StaminaPotion") {
        const early=(step || crowded) && wcid===2470 && result.boost===65 && vitals[VITAL.STAMINA].max-stamina>=65;
        if (fraction<=.25 || early && fraction<=.50 ||
            prep===wcid && paid && result.boost===(wcid===2470 ? 65:25))
          bottles.push({guid,wcid,type:result.type,boost:result.boost,...(early && {combatAt:50})});
        continue;
      }
      if (vital && (vital.max - vital.current >= result.boost || vital.current < vital.max * .6))
        rows.push({ guid, wcid, type: result.type });
    }
    if (bottles.length) {
      // Fresh spent several small doses a few seconds apart while
      // withdrawing, then reached 10 stamina. Keep the 25% trigger
      // and favor a full dose while fighting or trying to get clear.
      const pressured=memory.withdrawing || bot.combat?.underAttack?.()===true;
      const strong=fraction<=.12 || pressured && vitals[VITAL.STAMINA].max-stamina>=65;
      bottles.sort((a,b)=>strong ? b.boost-a.boost : a.boost-b.boost);
      rows.push(...bottles.map(({boost,...row})=>row));
      // At zero the HP kit has already been withheld. Avoid spending
      // the remaining item action on mana while a bottle is usable.
      if (fraction<=.12 && !status.parkedAxes?.includes("stam")) {
        for (let i=rows.length-1;i>=0;i--) if (rows[i].type==="ManaPotion") rows.splice(i,1);
      }
    }
    for (const id of assessed.keys()) if (!held.has(id)) assessed.delete(id);
    for (const ids of [requested,logged]) for (const id of ids.keys())
      if (id>0 && !held.has(id)) ids.delete(id);
    // A UseDone can release the shared item token before a gem has
    // actually moved the character. Avoid an optional top-off during
    // that interval. A kit and RecallToLifestone can also compete
    // during a withdrawal. Keep emergency healing available.
    const phase = memory.dungeons?.open?.phase;
    const moving = (phase === "prepare" || phase === "transit") &&
      hp?.max > 0 && hp.current >= .7 * hp.max && staminaFraction(c.stats) >= .3;
    if (phase!=="return") healedForReturn=undefined;
    // Allow one earlier kit while still waiting to dispatch a recall.
    // Repeated top-offs must not keep the exit waiting indefinitely.
    const beforeReturn=autonomous && phase==="return" && healedForReturn!==dungeon &&
      hp?.current<=.75*hp?.max && hp.current>=.6*hp.max;
    const returning = phase === "return" && hp?.max > 0 && hp.current >= .6 * hp.max;
    // Field and dungeon returns both occupy ACE until landing. Six
    // rejected attempts during one field recall disabled healing after
    // arrival. Never suspend it for a proposed or refused recall.
    const recalling = ["recall","portal-recall"].includes(memory.pending?.kind) &&
      memory.pending.sent && !memory.pending.refused && !memory.pending.destination;
    if (moving || recalling) supplies.setSessionItems([]);
    else if (returning) supplies.setSessionItems(rows.filter(r=>beforeReturn && r.type==="HealthKit" ||
      autonomous && fraction<=.12 && r.type==="StaminaPotion"));
    else supplies.setSessionItems(rows);
  };
}
