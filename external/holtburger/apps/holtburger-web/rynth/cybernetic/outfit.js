// Only the ordinary character sheet, inventory and appraisal replies are
// inputs here. The wiki's "typical" armor level may differ for each copy.
import { trinket } from "./fieldwork.js";

const HAND = 0x100000, SHIELD = 0x200000, TRINKET = 0x4000000;
const BODY = 0x7e00 | 0x100 | 0x20 | 1;
const wearable = i => i.equipMask || (i.validLocations & (HAND | SHIELD | 0x7fff)) ||
  /^(Pathwarden (Token|Trinket|Supply Key)|Facility Hub Portal Gem|Superior Helmet|Fiery Shield)$/.test(i.name);

export function appraisal(host, item) {
  const { guid, wcid, name, equipMask, validLocations, itemType } = item;
  const reply = host.TryGetObjectAppraisal?.(guid);
  if (!reply?.identifySuccess || reply.guid !== guid) return;
  const prop = id => host.TryGetObjectIntProperty(guid, id);
  const requirements = [158, 270, 273, 276].filter(k => prop(k))
    .map(k => [prop(k), prop(k + 1), prop(k + 2)]);
  const w = reply.weaponProfile;
  return { guid, wcid, name, equipMask, validLocations, itemType, requirements,
    spells: reply.spellBook?.length, armor: prop(28), burden: prop(5),
    ...(trinket(item) && { difficulty: prop(109), mana: prop(107), xpSpell: reply.spellBook?.includes(5154) }),
    skill: w?.weapon_skill || prop(48) || item.weaponSkill,
    ...(w && { damage: w.damage, variance: w.damage_variance, delay: w.weapon_time, offense: w.weapon_offense }),
  };
}

// Only accept known requirement types. Skill and raw skill differ under
// vitae and enchantments. An invalid requirement is never a free pass.
export function meets(requirements, stats) {
  return Array.isArray(requirements) && requirements.every(([kind, id, threshold]) => {
    if (!Number.isInteger(threshold) || threshold < 0) return false;
    switch (kind) {
      case 1: return stats.skills?.[id]?.current >= threshold;
      case 2: return stats.skills?.[id]?.base >= threshold;
      case 3: return stats.attributes?.[id]?.current >= threshold;
      case 4: return stats.attributes?.[id]?.base >= threshold;
      case 7: return stats.level >= threshold;
      case 8: return stats.skills?.[id]?.training >= threshold;
      default: return false;
    }
  });
}

const bits = mask => mask ? 1 + bits(mask & (mask - 1)) : 0;
const meanRoll = p => p?.damage > 0 && p.variance >= 0 && p.variance <= 1
  ? p.damage * (1 - p.variance / 2) : 0;

// Compare non-overlapping sets. A high-AL breastplate may prevent wearing
// a shirt with nearly the same AL across three body regions. The objective
// is unweighted coverage, not a prediction of damage reduction.
function protection(pieces) {
  const sets = new Map([[0, { value: 0, rows: [] }]]);
  for (const p of pieces) {
    for (const [slots, set] of [...sets]) {
      if (slots & p.mask) continue;
      const mask = slots | p.mask;
      const value = set.value + p.value * bits(p.mask);
      if (!(sets.get(mask)?.value >= value))
        sets.set(mask, { value, rows: [...set.rows, p] });
    }
  }
  return [...sets.values()].sort((a, b) => b.value - a.value)[0].rows;
}

export function upgrade(items, known, stats, memory, room, experiment = !!memory.research) {
  const get = i => {
    const row = known.get(i.guid);
    if (row && i.wcid && row.wcid === i.wcid && i.name === row.name &&
        i.validLocations === row.validLocations && i.itemType === row.itemType) return row;
  };
  const worn = items.filter(i => i.equipMask);
  const shield = stats.skills?.[48];
  const cap = shield?.training >= 2 ? Math.floor(shield.current / (shield.training === 3 ? 1 : 2)) : 0;
  const choices = [], hands = [];
  for (const i of items) {
    const mask = i.equipMask || i.validLocations;
    const p = get(i);
    if (!p || !mask || ![1, 2, 4].includes(i.itemType) ||
        (!i.equipMask && i.wcid === 1517 && memory.trip?.id === "helm" && !memory.trip.shown)) continue;
    const key = "upgrade:" + i.guid;
    const order = { kind: "equip", key, item: i.guid, wcid: i.wcid, mask, upgrade: true };
    const overlap = worn.filter(x => x.equipMask & mask);
    const swap = !i.equipMask && (mask === 1 || experiment && !(mask & ~BODY)) &&
      overlap.length === 1 && overlap[0].equipMask === mask && overlap[0].validLocations === mask;
    if (!i.equipMask && ((swap ? memory.cooldown.headChange : memory.cooldown[key]) > memory.elapsed ||
        !meets(p.requirements, stats) ||
        overlap.length > 1 || overlap.some(x => (x.equipMask & mask) !== x.equipMask || !get(x) ||
          get(x).spells > 0 || !(room?.main?.free >= 1)))) continue;
    const replaced = overlap[0] && get(overlap[0]);
    if (mask === HAND && i.itemType === 1 && !i.equipMask) {
      // For a trained Soldier, demand a strict improvement in the
      // appraised roll without a slower animation or lower offense.
      if (stats.skills?.[p.skill]?.training !== 3 || !meanRoll(p) ||
          (replaced && (replaced.skill !== p.skill || !meanRoll(replaced) ||
            !(p.delay <= replaced.delay && p.offense >= replaced.offense &&
              meanRoll(p) > 1.10 * meanRoll(replaced))))) continue;
      hands.push({ ...order, value: meanRoll(p), before: meanRoll(replaced), skill: p.skill });
    } else if (!(mask & ~(BODY | SHIELD)) && (mask === SHIELD || !(mask & SHIELD)) &&
        [2, 4].includes(i.itemType) && p.armor > 0) {
      const value = mask === SHIELD ? Math.min(cap, p.armor) : p.armor;
      const before = replaced ? (mask === SHIELD ? Math.min(cap, replaced.armor) : replaced.armor) : 0;
      if (value > 0 && (i.equipMask || value > before))
        choices.push({ ...order, value, before, worn: !!i.equipMask,
          ...(swap && { replace: { item: overlap[0].guid, wcid: overlap[0].wcid } }) });
    }
  }
  const set = protection(choices.sort((a, b) => +b.worn - +a.worn));
  // Fill empty slots first. This frees space for returns to the main pack.
  return set.filter(p => !p.worn).sort((a, b) => a.before - b.before || b.value - a.value)[0]
    || hands.sort((a, b) => b.value - a.value)[0];
}

export function loreOrder(stats, memory) {
  const lore = stats.skills?.[14], charm = memory.charm;
  if (!charm?.xpSpell || charm.active || charm.difficulty !== 15 || !(lore?.training >= 2) ||
      !Number.isInteger(lore.ranks) || !(lore.current < charm.difficulty) || lore.ranks >= 15 ||
      !(lore.nextCost > 0 && lore.nextCost <= stats.unspentXp) || memory.cooldown["skills:14"] > memory.elapsed ||
      memory.elapsed < memory.creditAfter) return;
  return { key: "skills:14", group: "skills", id: 14, before: lore.ranks, cost: lore.nextCost };
}

// An occupied clothing slot rejected SetWielded on two separate characters.
// The autonomous trial reproduced this on shoes. Reuse the persisted
// headChange transaction for an exact coverage match. The prior piece
// stays in inventory and can be restored after a failed replacement.
export function headOrder(items, memory) {
  const change = memory.headChange;
  if (!change || !items.length) return;
  const mask = change.next.mask;
  if (items.some(i => i.equipMask & mask)) {
    delete memory.headChange;
    return;
  }
  const held = piece => items.some(i => i.guid === piece.item && i.wcid === piece.wcid &&
    i.validLocations === mask && !i.equipMask);
  if (!change.restore && held(change.next))
    return { ...change.next, key: "wearHead", change: true };
  if (held(change.previous))
    return { ...change.previous, kind: "equip", mask, key: "restoreHead", restore: true };
}

export function outfit(c) {
  const host = c.bot.host;
  const known = new Map(), asked = new Map();
  let after = 0, last, since, outstanding, signatureCharm, lastStats, nextStats = 0;
  delete c.memory.charm;
  function survey(items) {
    if (!items.length || c.now < after || c.stats.level < c.memory.level) return;
    since ??= c.now;
    after = c.now + 1500;
    if (c.now >= nextStats && c.stats.attributes?.[2] && c.stats.skills?.[44]) {
      nextStats = c.now + 15000;
      const stats = c.stats;
      const development = {
        health: stats.vitals[1]?.max, stamina: stats.vitals[3]?.max,
        endurance: stats.attributes[2].base, quickness: stats.attributes[3]?.base,
        defense: stats.skills[6]?.base, heavy: stats.skills[44].base,
        shield: stats.skills[48]?.base, dirty: stats.skills[52]?.base,
        enduranceRanks: stats.attributes[2].ranks, quicknessRanks: stats.attributes[3]?.ranks,
        dirtyRanks: stats.skills[52]?.ranks,
      };
      const signature = JSON.stringify(development);
      if (signature !== lastStats) {
        lastStats = signature;
        c.emit("development", development);
      }
    }
    const list = items.filter(wearable).sort((a, b) => +trinket(b) - +trinket(a) ||
      Number(!!b.equipMask) - Number(!!a.equipMask) ||
      Number(b.validLocations === HAND) - Number(a.validLocations === HAND) || a.guid - b.guid);
    const signature = list.map(i => i.guid + "/" + i.wcid + "/" + i.equipMask).join(",");
    if (signature !== last) {
      last = signature;
      const skills = Object.fromEntries(Object.entries(c.stats.skills || {}).filter(([, s]) => s.training >= 2));
      c.emit("loadout", { skills, level: c.stats.level, items: list.map(i => ({
        guid: i.guid, wcid: i.wcid, name: i.name, mask: i.equipMask, slots: i.validLocations, main: !i.containerId,
      })) });
      for (const [id, row] of known) if (!list.some(i => i.guid === id && i.wcid === row.wcid)) known.delete(id);
    }
    let request;
    for (const item of list) {
      if (known.has(item.guid) || (!trinket(item) && !(item.validLocations & (HAND | SHIELD | 0x7fff)))) continue;
      const row = appraisal(host, item);
      if (row) {
        known.set(item.guid, row);
        c.emit("appraisal", row);
      } else if (!request && !(asked.get(item.guid) > c.now)) request = item;
    }
    const charm = list.find(trinket);
    if (c.memory.restoreCharm && c.memory.restoreCharm !== charm?.guid &&
        since + 10000 < c.now && !c.memory.pending) delete c.memory.restoreCharm;
    const row = charm && known.get(charm.guid);
    if (row && row.wcid === charm.wcid && row.name === charm.name) {
      const spells = host.TryGetSelfEnchantments?.();
      const active = spells?.some(e => e.spellId === 5154);
      const lore = c.stats.skills?.[14]?.current;
      const check = { active, xpSpell: row.xpSpell, difficulty: row.difficulty, lore,
        equipped: charm.equipMask === TRINKET, mana: row.mana };
      const signature = JSON.stringify(check);
      if (signature !== signatureCharm) {
        signatureCharm = signature;
        c.emit("trinket", check);
        c.memory.charm = { ...check, at: c.now };
      }
    } else if (!charm) delete c.memory.charm;
    outstanding = !!request || list.some(i => (i.validLocations & (HAND | SHIELD | 0x7fff)) && !known.has(i.guid));
    if (request && host.RequestId && !c.memory.pending && !host.snap.busy && !host.snap.castBusy) {
      asked.set(request.guid, c.now + 60000);
      host.RequestId(request.guid);
    }
  }
  return { survey, known, ready: () => since != null && (!outstanding || c.now - since > 90000),
    order(items) {
      if (c.outfit !== "auto" || !c.memory.quests.earlyExit) return;
      const m = c.memory, check = m.charm, item = items.find(trinket);
      if (m.headChange) return headOrder(items, m);
      const room = host.TryGetPackRoomCached?.();
      if (item?.validLocations === TRINKET && m.quests.pathLoot) {
        // One reactivation attempt after a confirmed requirement is met.
        // Re-equip that same trinket only, never displace another item.
        if (m.restoreCharm === item.guid && !items.some(i => i.equipMask & TRINKET) &&
            !(m.cooldown.trinket > c.now))
          return { kind: "equip", key: "trinket", item: item.guid, wcid: item.wcid, mask: TRINKET, reactivate: true };
        if (check?.active === false && check.equipped && item.equipMask === TRINKET && check.xpSpell &&
            check.difficulty === 15 && check.lore >= 15 && check.mana > 0 && c.now - check.at >= 2500 &&
            !m.triedCharm && room?.main?.free >= 1 && host.UnwieldItem && !(m.cooldown.reactivate > c.now))
          return { kind: "unwear", key: "reactivate", item: item.guid, wcid: item.wcid, mask: TRINKET };
      }
      if (this.ready()) {
        const result = upgrade(items, known, c.stats, m, room, !!c.research);
        if (!result?.replace) return result;
        if (!host.UnwieldItem || host.snap.busy || host.snap.castBusy) return;
        const { replace, ...next } = result;
        return { kind: "removeHead", key: "headChange", ...replace, next };
      }
    } };
}
