import { IT, PROP, VITAL, classifyConsumable, itemSpellIds, objInt } from "../vt/support/consumables.js";
import { healingKit } from "./economy.js";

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

const axes = {
  HealthKit: VITAL.HEALTH,
  HealthFood: VITAL.HEALTH, HealthPotion: VITAL.HEALTH, StaminaFood: VITAL.STAMINA,
  StaminaPotion: VITAL.STAMINA, ManaPotion: VITAL.MANA,
};

// Item names alone cannot distinguish food, a spell, or a quest hand-in.
// Only use an observed, positive vital boost on an ordinary looted item.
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
  const special = !!(quest || retained || (flags & (RETAINED | RARE)) || itemSpellIds(h, id, appraisal).length ||
    appraisal?.identifySuccess === false);
  const usable = flags == null ? item.itemType === IT.FOOD : !!(flags & FOOD);
  let type;
  if (usable && !special && [2, 4, 6].includes(booster) && Number.isFinite(boost) && boost > 0) {
    const kind = classifyConsumable({ ...item, itemType: IT.FOOD }, { ints: { BoosterEnum: booster } });
    if (axes[kind] === booster - 1) type = kind;
  }
  return { booster, boost, usable, special, identified: !!appraisal && appraisal.identifySuccess !== false, type };
}

export function provision(c) {
  const { bot, memory, emit } = c;
  const h = bot.host;
  const requested = new Map(), assessed = new Map(), logged = new Set();
  let nextId = 0, lastAction, pending, receipt, kitHeld = false, reserving = false;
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
    const action = supplies.status().lastAction;
    // A VTank use request is only an attempt. Record the two observed
    // changes separately. Regeneration or damage can coincide with a use.
    if (action !== lastAction && action?.kind === "use" && axes[action.type]) {
      const old = previous.find(i => i.guid === action.guid);
      const before = previousVital[axes[action.type]];
      if (old && Number.isFinite(before)) pending = { old, action, before, at: c.now, uses: charges.get(old.guid),
        stamina: previousVital[VITAL.STAMINA] };
    }
    lastAction = action;
    for (const id of Object.values(VITAL)) previousVital[id] = vitals[id]?.current;
    charges.clear();
    for (const i of items) if (healingKit(i)) charges.set(i.guid, objInt(h, i.guid, PROP.STRUCTURE));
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
        const result = kit ? { beforeUses: pending.uses, remaining, failed: matched ? receipt.amount == null : undefined,
          staminaBefore: pending.stamina, staminaAfter: previousVital[VITAL.STAMINA] } : {};
        emit("supply-outcome", { kind, wcid: old.wcid, reduced, delta, ...result,
          restored: matched ? receipt.amount : undefined, duration: c.now - at });
        pending = null;
      }
    }
    const rows = [];
    const held = new Set();
    const dry = c.variant === "adaptive" && exhausted(c.stats);
    const hp = vitals[VITAL.HEALTH];
    // The idle top-off can use a charge at 94% health. Keep enough
    // stamina to attempt a useful heal when the next encounter begins.
    // Below the ordinary 60% threshold even a small heal may matter.
    const stamina = vitals[VITAL.STAMINA]?.current;
    const reserve = c.variant === "adaptive" && staminaFraction(c.stats) > 0 &&
      hp?.max > 0 && hp.current >= hp.max * .60 && stamina * 5 <= hp.max * .10;
    const topOff = reserve && hp.current < hp.max * .95 && items.some(healingKit);
    if (topOff && !reserving) emit("kit-reserve", { hp: hp.current, max: hp.max, stamina });
    reserving = topOff;
    const hold = dry && hp?.current > 0 && hp.current < hp.max * .60 && items.some(healingKit);
    if (hold && !kitHeld) emit("kit-exhausted", { hp: hp.current, max: hp.max });
    kitHeld = hold;
    for (const item of items) {
      const { guid, wcid } = item;
      if (!guid || !wcid || item.equipMask || item.stackSize < 1) continue;
      if (healingKit(item)) {
        if (!dry && !reserve) rows.push({ guid, wcid, type: "HealthKit" });
        continue;
      }
      if (c.variant !== "adaptive" || ![IT.FOOD, IT.MISC, cooking].includes(item.itemType) || item.attuned || item.bonded ||
          memory.loot?.[guid] !== wcid) continue;
      held.add(guid);
      let result = assessed.get(guid);
      if (result?.wcid !== wcid) {
        const flags = h.TryGetObjectDescFlags?.(guid);
        if (item.itemType === IT.MISC && !(flags & FOOD)) continue;
        const info = examine(h, item, flags);
        if (info.usable && !info.identified && !info.special && (info.booster == null || info.boost == null)) {
          if (!requested.has(wcid) && requested.size < 32 && h.RequestId) {
            if (nextId > c.now || memory.pending || memory.recoveringSince != null ||
                bot.loot?.pendingItem || h.GetBusyState?.() || h.itemActionToken) continue;
            nextId = c.now + 2000;
            requested.set(wcid, c.now);
            h.RequestId(guid);
          }
          if (requested.has(wcid) && c.now < requested.get(wcid) + 5000) continue;
        }
        result = { wcid, ...info };
        assessed.set(guid, result);
        if (!logged.has(wcid)) {
          logged.add(wcid);
          emit("supply-assessed", { wcid, itemType: item.itemType, usable: info.usable, booster: info.booster, boost: info.boost,
            special: info.special, identified: info.identified, kind: info.type });
        }
      }
      const vital = vitals[axes[result.type]];
      if (vital && (vital.max - vital.current >= result.boost || vital.current < vital.max * .6))
        rows.push({ guid, wcid, type: result.type });
    }
    for (const id of assessed.keys()) if (!held.has(id)) assessed.delete(id);
    supplies.setSessionItems(rows);
  };
}
