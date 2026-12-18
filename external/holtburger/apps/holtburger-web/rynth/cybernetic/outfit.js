// Only the ordinary character sheet, inventory and appraisal replies are
// inputs here. The wiki's "typical" armor level may differ for each copy.
import { meets, slot, surveyArmor, wieldRequirements } from "./armor.js";
export { meets } from "./armor.js";
import { trinket } from "./fieldwork.js";
import { tradeAppraisal } from "./town_trade.js";
import { chargeOrder, chargeType } from "./mana_charge.js";

const HAND = 0x100000, SHIELD = 0x200000, TRINKET = 0x4000000;
const BODY = 0x7e00 | 0x100 | 0x20 | 1;
const wearable = i => i.equipMask || i.validLocations || i.itemType===524288 && chargeType(i) ||
  /^(Pathwarden (Token|Trinket|Supply Key)|Facility Hub Portal Gem|Superior Helmet|Fiery Shield)$/.test(i.name);

export function appraisal(host, item) {
  const { guid, wcid, name, equipMask, validLocations, itemType } = item;
  const reply = host.TryGetObjectAppraisal?.(guid);
  if (!reply?.identifySuccess || reply.guid !== guid) return;
  const prop = id => host.TryGetObjectIntProperty(guid, id);
  const requirements=wieldRequirements(prop);
  const w = reply.weaponProfile;
  return { guid, wcid, name, equipMask, validLocations, itemType, requirements,
    spells: reply.spellBook?.length, book: reply.spellBook, armor: prop(28), burden: prop(5),
    coverage:prop(4), set:prop(265), difficulty:prop(109), mana:prop(107),
    // ACE sends ItemSkillLimit (DID 37) as AppraisalItemSkill (int 176).
    limit:prop(115), limitSkill:prop(176) || host.TryGetObjectDataIdProperty?.(guid,37),
    useSkill:prop(366), useLevel:prop(367), specialized:prop(368), level:prop(369),
    restricted:!!(prop(188) || prop(257) || prop(259)),
    ...(itemType===32768 && {conversion:host.TryGetObjectDoubleProperty?.(guid,144)}),
    ...([32768,1].includes(itemType) && {defense:host.TryGetObjectDoubleProperty?.(guid,29)}),
    ...(trinket(item) && { xpSpell: reply.spellBook?.includes(5154) }),
    skill: w?.weapon_skill || prop(48) || item.weaponSkill,
    ...(w && { damage: w.damage, damageType:w.damage_type || prop(45),
      variance: w.damage_variance, delay: w.weapon_time, offense: w.weapon_offense }),
  };
}

const bits = mask => mask ? 1 + bits(mask & (mask - 1)) : 0;
const overlaps=(a,b)=>!!(slot(a)&slot(b));
const unavailable=(row,stats)=>row.spells>0 && (row.mana===0 ||
  row.difficulty>stats.skills?.[14]?.current);
const meanRoll = p => p?.damage > 0 && p.variance >= 0 && p.variance <= 1
  ? p.damage * (1 - p.variance / 2) : 0;

// ACE StaminaTable applies the 1600, 1200 and 700 bands in descending
// order to the combined burden in both hands, with integer remainders.
// Never approve a slower swap if it costs more at any power setting.
function swings(units) {
  const top=Math.floor(units/1600), middle=Math.floor(units%1600/1200),
    small=Math.floor(units%1600%1200/700);
  return [Math.max(1,1.5*top+middle+small),Math.max(1,3*top+2*middle+small),
    Math.max(1,6*top+4*middle+2*small)];
}

// For the listed melee Tuskers ACE ResistElectric is .25, ResistPierce
// and ResistFire are 1.0. Their fire and pierce armor are also lower.
// Compare conservative appraised rolls, with no credit for new spells.
// A fast, light blade can beat a spear when both hands cross 1200 BU.
export function tuskerWeapon(items,known,stats,room) {
  const heavy=stats.skills?.[44], quick=stats.attributes?.[3]?.current;
  if (!(quick>0 && heavy?.training===3 && heavy.current>=220)) return;
  const held=items.find(i=>i.equipMask===HAND), shield=items.find(i=>i.equipMask===SHIELD);
  const exact=i=>{
    const row=i && known.get(i.guid);
    if (row && row.wcid===i.wcid && row.name===i.name && row.validLocations===i.validLocations &&
        i.itemType===row.itemType && Number.isInteger(row.burden) && row.burden>0 &&
        !row.restricted && meets(row.requirements,stats)) return row;
  };
  const old=exact(held), offhand=shield ? exact(shield)?.burden : 0;
  if (!old || offhand==null || old.skill!==44 || old.itemType!==1 || old.validLocations!==HAND ||
      !meanRoll(old) || !Number.isInteger(old.delay)) return;
  const bestType=p=>p.damageType===16 || p.damageType===2;
  const info=p=>({item:p.guid,wcid:p.wcid,damageType:p.damageType});
  if (bestType(old)) return info(old);
  if (old.damageType!==64 || !(room?.main?.free>=2)) return;
  const speed=p=>Math.max(.5,Math.min(2,1-quick/300+p.delay/150));
  const rate=p=>meanRoll(p)/speed(p)/Math.sqrt(swings(p.burden+offhand)[1]);
  let best;
  for (const item of items) {
    if (item.equipMask || item.itemType!==1 || item.validLocations!==HAND) continue;
    const p=exact(item);
    if (!p || !bestType(p) || p.skill!==44 || !(p.offense>=1 && p.defense>=1 && p.burden+offhand<1600) ||
        !(p.delay>=0 && meanRoll(p)>0) || rate(p)<1.2*.25*rate(old) ||
        best && rate(p)<=rate(best)) continue;
    best=p;
  }
  if (best) return {...info(best),previous:info(old)};
}

export function huntSwap(c,items,known) {
  const m=c.memory, run=m.dungeons?.open, old=m.huntHand;
  if (m.magicSwap || m.headChange || m.withdrawing || m.recoveringSince!=null || m.pending || !items.length) return;
  const equipped=row=>items.some(i=>i.guid===row.item && i.wcid===row.wcid && i.equipMask===HAND);
  const ready=!c.bot.combat.locked && c.bot.combat.underAttack?.()===false &&
    !c.bot.host.snap?.busy && !c.bot.host.snap?.castBusy;
  if (old && !run) {
    const previous=items.find(i=>i.guid===old.previous.item && i.wcid===old.previous.wcid);
    if (!equipped(old) || !previous || previous.equipMask) { delete m.huntHand; return; }
    const p=known.get(old.previous.item);
    if (!p) return;
    if (p.wcid!==previous.wcid || p.name!==previous.name || p.skill!==44 ||
        p.validLocations!==HAND || p.restricted || !meets(p.requirements,c.stats)) {
      delete m.huntHand;
      return;
    }
    if (ready && !(m.cooldown["hunt-restore"]>c.now))
      return {kind:"equip",key:"hunt-restore",item:p.guid,wcid:p.wcid,mask:HAND,huntRestore:true};
    return;
  }
  const hand=run?.trial?.hand;
  if (!old && ready && run?.phase==="prepare" && hand?.previous && !equipped(hand) &&
      equipped(hand.previous) && !(m.cooldown["hunt-equip"]>c.now)) {
    const plan=c.tuskerWeapon?.();
    if (plan?.item===hand.item && plan.wcid===hand.wcid && plan.damageType===hand.damageType)
      return {kind:"equip",key:"hunt-equip",item:hand.item,wcid:hand.wcid,mask:HAND,huntHand:hand};
  }
}

// The field experiment found a Finesse weapon with two spells on a
// Heavy specialist, and a Training Dirk surviving 24 levels because
// every stronger blade had a slightly slower animation. Compare bare
// rolls at the character's Quickness. Ignore any speculative spell bonus.
function handChange(stats,next,old,guard) {
  const quick=stats.attributes?.[3]?.current, heavy=stats.skills?.[44];
  if (next.skill!==44 || heavy?.training!==3 || !(heavy.current>0) ||
      !(quick>0) || !(Number.isInteger(guard) && guard>=0) ||
      ![next,old].every(p=>p && p.validLocations===HAND && p.itemType===1 &&
        meanRoll(p)>0 && p.offense>0 && Number.isInteger(p.burden) && p.burden>0 &&
        Number.isInteger(p.delay) && p.delay>=0)) return;
  const from=swings(old.burden+guard), to=swings(next.burden+guard);
  if (to.some((n,i)=>n>from[i])) return;
  const rate=p=>meanRoll(p)/Math.max(.5,Math.min(2,1-quick/300+p.delay/150));
  const prior=stats.skills?.[old.skill];
  const wrong=[45,46].includes(old.skill) && prior?.training===1 &&
    heavy.current>=prior.current+35 && meanRoll(next)>=meanRoll(old) && rate(next)>=.9*rate(old);
  const stronger=old.skill===44 && old.spells===0 && meanRoll(next)>meanRoll(old)*1.1 &&
    rate(next)>=1.2*rate(old);
  // For a much faster, lighter weapon allow one percentage point in
  // either modifier only when both rolls were observed out of hand.
  if (next.offense<old.offense && !(stronger && !old.equipMask && !next.equipMask &&
      heavy.current>=200 && next.delay<old.delay && next.burden<old.burden &&
      next.offense>=old.offense-.010001 && old.defense>0 && next.defense>=old.defense-.010001)) return;
  if (wrong || stronger) return {fromSkill:old.skill,heldBurden:next.burden+guard,
    previousBurden:old.burden+guard,rate:rate(next)};
}

// Compare non-overlapping sets. A high-AL breastplate may prevent wearing
// a shirt with nearly the same AL across three body regions. The objective
// is unweighted coverage, not a prediction of damage reduction.
function protection(pieces) {
  const sets = new Map([[0, { value: 0, rows: [] }]]);
  for (const p of pieces) {
    for (const [slots, set] of [...sets]) {
      if (slots & slot(p.mask)) continue;
      const mask = slots | slot(p.mask);
      const value = set.value + p.value * bits(slot(p.mask));
      if (!(sets.get(mask)?.value >= value))
        sets.set(mask, { value, rows: [...set.rows, p] });
    }
  }
  return [...sets.values()].sort((a, b) => b.value - a.value)[0].rows;
}

// A single coat can block several independently better pieces. Only
// start if the appraised set covers every old slot, without borrowing
// a single point from an inactive spell or leaving a gap.
function splitArmor(items,get,stats,memory,room) {
  if (!(room?.main?.free>=2) || memory.cooldown.headChange>memory.elapsed) return;
  for (const old of items) {
    const mask=old.equipMask,prior=get(old);
    if (!(mask && !(mask&~0x7e00) && bits(mask)>1 && old.validLocations===mask &&
        prior?.armor>0 && (!prior.spells || unavailable(prior,stats)))) continue;
    const pieces=[];
    for (const i of items) {
      const p=get(i), part=i.validLocations;
      if (i.equipMask || i.itemType!==2 || !(part && part!==mask && (part&mask)===part) ||
          !(p?.armor>prior.armor) || !meets(p.requirements,stats) ||
          memory.cooldown["upgrade:"+i.guid]>memory.elapsed) continue;
      pieces.push({kind:"equip",item:i.guid,wcid:i.wcid,mask:part,upgrade:true,
        before:prior.armor,value:p.armor});
    }
    const set=protection(pieces);
    if (set.reduce((v,p)=>v|p.mask,0)!==mask) continue;
    const [first,...rest]=set.sort((a,b)=>bits(b.mask)-bits(a.mask) || b.value-a.value);
    return {...first,rest,replace:{item:old.guid,wcid:old.wcid,mask}};
  }
}

export function upgrade(items, known, stats, memory, room, experiment = !!memory.research) {
  const get = i => {
    const row = known.get(i.guid);
    if (row && i.wcid && row.wcid === i.wcid && i.name === row.name &&
        i.validLocations === row.validLocations && i.itemType === row.itemType) return row;
  };
  const worn = items.filter(i => i.equipMask);
  const offhand = worn.find(i => i.equipMask & SHIELD);
  const guard = !offhand ? 0 : offhand.equipMask===SHIELD ? get(offhand)?.burden : undefined;
  const shield = stats.skills?.[48];
  const cap = shield?.training >= 2 ? Math.floor(shield.current / (shield.training === 3 ? 1 : 2)) : 0;
  const choices = [], hands = [];
  for (const i of items) {
    const mask = i.equipMask || i.validLocations;
    const p = get(i);
    if (!p || !mask || ![1, 2, 4].includes(i.itemType) ||
        (!i.equipMask && !memory.trip?.shown &&
          (i.wcid === 1517 && memory.trip?.id === "helm" || i.wcid===1481 && i.name==="Quarter Staff of Fire"))) continue;
    const key = "upgrade:" + i.guid;
    const order = { kind: "equip", key, item: i.guid, wcid: i.wcid, mask, upgrade: true };
    const overlap = worn.filter(x => overlaps(x.equipMask,mask));
    const hand = experiment && !i.equipMask && mask===HAND && overlap.length===1 &&
      overlap[0].equipMask===HAND && handChange(stats,p,get(overlap[0]),guard);
    const swap = !i.equipMask && (mask === 1 || experiment && (!(slot(mask) & ~BODY) || mask===SHIELD)) &&
      overlap.length === 1 && (slot(overlap[0].equipMask) === slot(mask) ||
        experiment && (slot(mask)&memory.armor?.bare) && !(slot(overlap[0].equipMask)&~slot(mask))) &&
      overlap[0].validLocations === overlap[0].equipMask;
    if (!i.equipMask && ((swap ? memory.cooldown.headChange : memory.cooldown[key]) > memory.elapsed ||
        experiment && mask!==HAND && overlap.length && !swap ||
        !meets(p.requirements, stats) ||
        overlap.length > 1 || overlap.some(x => (slot(x.equipMask) & slot(mask)) !== slot(x.equipMask) || !get(x) ||
          !hand && get(x).spells > 0 && !(experiment && swap && unavailable(get(x),stats)) ||
          !(room?.main?.free >= 1)))) continue;
    const replaced = overlap[0] && get(overlap[0]);
    if (mask === HAND && i.itemType === 1 && !i.equipMask) {
      if (memory.huntHand || memory.dungeons?.open?.trial?.hand) continue;
      // For a trained Soldier, demand a strict improvement in the
      // appraised roll without a slower animation or lower offense.
      if (stats.skills?.[p.skill]?.training !== 3 || !meanRoll(p) ||
          (replaced && !hand && (replaced.skill !== p.skill || !meanRoll(replaced) ||
            !(p.delay <= replaced.delay && p.offense >= replaced.offense &&
              meanRoll(p) > 1.10 * meanRoll(replaced))))) continue;
      hands.push({ ...order, value: meanRoll(p), before: meanRoll(replaced), skill: p.skill,
        ...(hand && {hand}) });
    } else if (!(slot(mask) & ~(BODY | SHIELD)) && (mask === SHIELD || !(mask & SHIELD)) &&
        [2, 4].includes(i.itemType) && p.armor > 0) {
      const value = mask === SHIELD ? Math.min(cap, p.armor) : p.armor;
      const before = replaced ? (mask === SHIELD ? Math.min(cap, replaced.armor) : replaced.armor) : 0;
      if (experiment && mask===SHIELD && replaced && !i.equipMask && !(p.burden>0 && p.burden<=replaced.burden)) continue;
      if (value > 0 && (i.equipMask || value > before))
        choices.push({ ...order, value, before, worn: !!i.equipMask,
          ...(swap && { replace: { item: overlap[0].guid, wcid: overlap[0].wcid,
            ...(mask!==overlap[0].equipMask && {mask:overlap[0].equipMask}) } }) });
    }
  }
  const set = protection(choices.sort((a, b) => +b.worn - +a.worn));
  // Fill empty slots first. This frees space for returns to the main pack.
  return set.filter(p => !p.worn).sort((a, b) => a.before - b.before || b.value - a.value)[0]
    || (experiment && splitArmor(items,get,stats,memory,room))
    || hands.sort((a, b) => b.value - a.value || (a.hand?.heldBurden||0)-(b.hand?.heldBurden||0))[0];
}

// A bracelet's valid locations are both wrists. Ask ACE for one free
// wrist at a time. A matching piece of clothing can replace a plain
// layer without disturbing the armor or the Pathwarden trinket.
const jewelrySlots=new Map([[0x8000,[0x8000]],[0x30000,[0x10000,0x20000]],[0xc0000,[0x40000,0x80000]]]);
// Unequipping a bracelet restores both valid wrists. The transaction
// must still put its successor (or the original) on the chosen side.
export const fitsSlot=(i,mask)=>i.validLocations===mask ||
  !!(i.itemType===8 && jewelrySlots.get(i.validLocations)?.includes(mask));
const cloak=0x8000000;
function extraSlots(i) {
  if (i.itemType===8) return jewelrySlots.get(i.validLocations);
  if (i.itemType===4 && (i.validLocations===cloak || i.validLocations>0 && !(i.validLocations&~0xde)))
    return [i.validLocations];
}

function usable(a,stats) {
  return !a.restricted && a.mana>1 && Number.isInteger(a.difficulty) && a.difficulty>=0 &&
    (!a.limit || stats.skills?.[a.limitSkill]?.current>=a.limit) &&
    (!a.useSkill || stats.skills?.[a.useSkill]?.training>=2 &&
      stats.skills[a.useSkill].current>=(a.useLevel || 0)) &&
    (!a.specialized || stats.skills?.[a.specialized]?.training===3) &&
    (!a.level || stats.level>=a.level);
}

// A stowed focus does not need Arcane Lore to cast. Only count its
// Hermetic Link when its spells can actually activate. ACE multiplies
// the base mana conversion bonus, leaving zero conversion at zero.
export function implement(items,known,stats) {
  let first,best,bonus=-1,defense=-1;
  for (const i of items) {
    if (i.itemType!==32768 || !i.guid || i.equipMask || i.validLocations!==0x1000000) continue;
    const a=known?.get(i.guid);
    if (!a) { first ??= i; continue; }
    if (a.wcid!==i.wcid || a.name!==i.name || a.itemType!==i.itemType ||
        a.validLocations!==i.validLocations || !meets(a.requirements,stats) || a.restricted) continue;
    let tier=0;
    if (a.difficulty<=stats.skills?.[14]?.current && usable(a,stats))
      for (const id of a.book || []) if (id>=1475 && id<=1478) tier=Math.max(tier,id-1474);
    const value=(a.conversion ?? 0)*(1+tier/10), guard=a.defense ?? 0;
    if (value>bonus || value===bonus && guard>defense) {
      best=i;
      bonus=value;
      defense=guard;
    }
  }
  return best || first;
}

export function accessories(items,known,c,room,study=false) {
  const {stats,memory:m,now}=c, buffs=c.research?.trade?.wearable;
  if (!buffs || !m.meleeBuild) return;
  const worn=items.filter(i=>i.equipMask),families=new Set();
  for (const i of worn) {
    const a=known.get(i.guid);
    if (!a || unavailable(a,stats) || !usable(a,stats)) continue;
    for (const id of a.book || []) if (buffs[id]) families.add(buffs[id].family);
  }
  // A zero-mana appraisal can precede the server dropping the spells.
  // Keep the original until both observations agree. This never
  // justifies buying Lore or replacing armor, a set or a trinket.
  function spent(old,i) {
    const a=known.get(old.guid),host=c.bot?.host;
    if (study || c.bot?.combat?.locked || c.bot?.combat?.underAttack?.()!==false ||
        old.itemType!==i.itemType || old.validLocations!==i.validLocations ||
        a?.wcid!==old.wcid || a.name!==old.name || a.validLocations!==old.validLocations ||
        a.itemType!==old.itemType || a.armor || a.set || a.restricted ||
        !a.book?.length || a.mana!==0 || host?.TryGetObjectIntProperty?.(old.guid,107)!==0 ||
        !(host.TryGetObjectIntProperty(i.guid,107)>1)) return false;
    const active=host.TryGetSelfEnchantments?.();
    return Array.isArray(active) && !active.some(e=>a.book.includes(e.spellId));
  }
  let best;
  for (const i of items) {
    if (i.equipMask || !i.guid || !i.wcid || m.loot?.[i.guid]!==i.wcid) continue;
    const slots=extraSlots(i), a=known.get(i.guid), key="upgrade:"+i.guid;
    if (!slots || !a || a.name!==i.name || a.wcid!==i.wcid || a.itemType!==i.itemType ||
        a.validLocations!==i.validLocations || !meets(a.requirements,stats) || m.cooldown[key]>now) continue;
    let value=0;
    if (i.validLocations===cloak) {
      // Ordinary Weaves start at level 30. Favor an appropriate set
      // while the slot is empty. No unearned set bonus is assumed.
      if (study || !(stats.level>=30 && i.wcid>=44840 && i.wcid<=44858 && /\bCloak$/.test(i.name) &&
          a.requirements.some(([type,,level])=>type===7 && level>=30))) continue;
      value=[50,61,62,65,68,70,71,72,76,84,86,87,88].includes(a.set) ? 1:.5;
    } else {
      const lore=stats.skills?.[14]?.current;
      if (!usable(a,stats) || !(study ? a.difficulty>lore : lore>=a.difficulty)) continue;
      for (const id of a.book || []) {
        const spell=buffs[id];
        if (spell && !families.has(spell.family)) value+=spell.tier;
      }
    }
    if (!(value>0 && (!best || (study ? a.difficulty<best.difficulty : value>best.value)))) continue;
    const empty=slots.find(mask=>!worn.some(p=>overlaps(p.equipMask,mask)));
    for (const mask of empty ? [empty]:slots) {
      const overlap=worn.filter(p=>overlaps(p.equipMask,mask)), old=overlap[0];
      if (old) {
        if (mask===cloak || overlap.length!==1 || slot(old.equipMask)!==slot(mask) ||
            !fitsSlot(old,old.equipMask) || !(room?.main?.free>=1) || m.cooldown.headChange>now) continue;
        const plain=i.itemType===4 && old.itemType===4 && known.get(old.guid)?.spells===0 && !known.get(old.guid).armor;
        if (!plain && !spent(old,i)) continue;
      }
      best=study ? a : {kind:"equip",item:i.guid,wcid:i.wcid,key,mask,upgrade:true,value,before:0,
        ...(old && {replace:{item:old.guid,wcid:old.wcid,mask:old.equipMask}})};
      break;
    }
  }
  return best;
}

// Only train for an actual spell on a worn piece or a usable layer with
// room to wear it. Re-evaluate after every purchase and equipment change.
function enchanted(i,known,c) {
  const a=known.get(i.guid), guide=c.research?.trade;
  return i.equipMask && i.equipMask===i.validLocations && (i.equipMask & (BODY|SHIELD|HAND)) &&
    a?.name===i.name && a.wcid===i.wcid && a.validLocations===i.validLocations &&
    meets(a.requirements,c.stats) && usable(a,c.stats) &&
    a.book?.some(id=>guide?.wearable?.[id] || guide?.enchantment?.[id]) ? a : null;
}

export function gearRank(items,known,c,room) {
  const {memory:m,stats,now,health}=c, lore=stats.skills?.[14],key="skills:14";
  if (!m.meleeBuild || !(lore?.training>=2 && Number.isInteger(lore.ranks) && lore.current>=15 &&
      Number.isSafeInteger(lore.nextCost) && lore.nextCost>0 && lore.nextCost<=stats.unspentXp &&
      lore.nextCost<=stats.skills?.[32]?.nextCost && m.auraAt<=now && m.auraAt!=null &&
      c.life?.conversion?.training>=2 && c.kitUses>=6 && health?.pressure<=.3 && health.deficit<3 &&
      health.load?.percent<=100) || health.vitae || m.fatigue || m.withdrawing || m.magicSwap ||
      m.headChange || m.cooldown[key]>now || m.gearAfter>now || m.creditAfter>now) return;
  let target=accessories(items,known,c,room,true);
  for (const i of items) {
    const a=enchanted(i,known,c);
    if (a && a.difficulty>lore.current && (!target || a.difficulty<target.difficulty)) target=a;
  }
  if (target) return {key,group:"skills",id:14,before:lore.ranks,cost:lore.nextCost,
    unlock:target.wcid,difficulty:target.difficulty};
}

// ACE activates item spells on equip. A new Lore rank alone leaves a
// previously blocked item dormant. Only retry the same observed piece
// once, using the ordinary remove, wear and restore transaction.
function awaken(items,known,c,room) {
  const {memory:m,stats,now}=c;
  if (!m.dormant || !(room?.main?.free>=1) || m.cooldown.headChange>now ||
      m.creditAfter>now || c.health?.vitae || c.bot.combat?.locked) return;
  for (const i of items) {
    if (m.dormant[i.guid]!==i.wcid) continue;
    const a=enchanted(i,known,c);
    if (!a || !(stats.skills?.[14]?.current>=a.difficulty)) continue;
    if (c.bot.host.TryGetSelfEnchantments?.()?.some(e=>e.casterGuid===i.guid && a.book.includes(e.spellId))) {
      delete m.dormant[i.guid];
      continue;
    }
    const piece={item:i.guid,wcid:i.wcid,mask:i.equipMask};
    return {...piece,kind:"equip",awaken:true,replace:piece};
  }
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
  const held = piece => items.some(i => i.guid === piece.item && i.wcid === piece.wcid &&
    fitsSlot(i,piece.mask ?? mask) && !i.equipMask);
  if (change.parts && (change.restore || !held(change.next))) {
    change.restore=true;
    const piece=change.parts.find(p=>items.some(i=>i.guid===p.item && i.wcid===p.wcid &&
      i.equipMask===p.mask));
    if (piece) return {kind:"removeHead",key:"undoArmor",item:piece.item,wcid:piece.wcid,
      mask:piece.mask,rollback:true};
  }
  if (items.some(i => overlaps(i.equipMask,change.restore ? change.previous.mask ?? mask : mask))) {
    delete memory.headChange;
    return;
  }
  if (!change.restore && held(change.next))
    return { ...change.next, key: "wearHead", change: true };
  if (held(change.previous))
    return { ...change.previous, kind: "equip", mask:change.previous.mask ?? mask, key: "restoreHead", restore: true };
}

export function outfit(c) {
  const host = c.bot.host;
  const known = new Map(), asked = new Map();
  let after = 0, last, since, outstanding, signatureCharm, lastStats, nextStats = 0;
  delete c.memory.charm;
  // Worn weapon profiles include the player's active auras. Re-identify
  // once during a normal wand swap, without delaying combat or restoration.
  let checking;
  function stowed(items) {
    const swap=c.memory.magicSwap, main=swap?.find(p=>p.mask===HAND);
    const old=main && known.get(main.guid);
    if (!(old?.equipMask===HAND && old.spells===0 && host.GetLastIdTime && host.RequestId)) return;
    const item=items.find(i=>i.guid===main.guid && i.wcid===main.wcid && !i.equipMask);
    if (!item || !items.some(i=>i.equipMask===0x1000000)) return;
    const stamp=host.GetLastIdTime(item.guid);
    if (checking?.swap!==swap) {
      if (!c.memory.pending && !host.snap.busy && !host.snap.castBusy && !c.bot.combat?.locked) {
        checking={swap,stamp};
        host.RequestId(item.guid);
      }
    } else if (stamp>checking.stamp) {
      const row=appraisal(host,item);
      if (row?.damage>0) {
        known.set(row.guid,row);
        c.emit("appraisal",row);
      }
    }
  }
  function survey(items) {
    if (c.memory.magicSwap) stowed(items);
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
      if (known.has(item.guid)) continue;
      const row = appraisal(host, item);
      if (row) {
        known.set(item.guid, row);
        c.emit("appraisal", row);
      } else if (!request && !(asked.get(item.guid) > c.now)) request = item;
    }
    const m=c.memory;
    if (c.research?.trade && c.outfit==="auto" && m.quests.earlyExit && c.stats.level>=10)
      surveyArmor(c,list,known);
    if (c.research?.trade && m.meleeBuild && !m.pending && !m.headChange && !m.magicSwap &&
        !c.health?.vitae && c.stats.skills?.[14]?.current>=15) {
      for (const id of Object.keys(m.dormant || {}))
        if (!list.some(i=>i.equipMask && i.guid===+id && i.wcid===m.dormant[id])) delete m.dormant[id];
      for (const i of list) {
        const a=enchanted(i,known,c);
        if (a && a.difficulty>c.stats.skills[14].current) (m.dormant ??= {})[i.guid]=i.wcid;
      }
    }
    const charm = list.find(trinket);
    if (c.memory.restoreCharm && c.memory.restoreCharm !== charm?.guid &&
        since + 10000 < c.now && !c.memory.pending) delete c.memory.restoreCharm;
    const row = charm && known.get(charm.guid);
    if (row && row.wcid === charm.wcid && row.name === charm.name) {
      const spells = host.TryGetSelfEnchantments?.();
      const active = spells?.some(e => e.spellId === 5154);
      const lore = c.stats.skills?.[14]?.current;
      // Mana drains between appraisals. Ask again after the effect
      // expires and read the fresh value after a confirmed recharge.
      if (!active && row.mana>0 && m.charm?.active && !request) request=charm;
      row.mana=host.TryGetObjectIntProperty?.(charm.guid,107) ?? row.mana;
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
    // Rings, launchers and two-handers fall outside the armor survey. Check one
    // witnessed drop at a time, behind equipment and combat.
    if (!request && c.research?.trade && c.memory.meleeBuild && host.RequestId &&
        !c.memory.pending && !host.snap.busy && !host.snap.castBusy && !c.bot.combat?.locked) {
      const extra=items.find(i=>!i.equipMask && c.memory.loot?.[i.guid]===i.wcid &&
        tradeAppraisal(i) && !(asked.get(i.guid)>c.now) && !host.TryGetObjectAppraisal?.(i.guid)?.identifySuccess);
      if (extra) {
        asked.set(extra.guid,c.now+60000);
        host.RequestId(extra.guid);
      }
    }
  }
  return { survey, known, ready: () => since != null && (!outstanding || c.now - since > 90000),
    order(items) {
      if (c.outfit !== "auto" || !c.memory.quests.earlyExit) return;
      const m = c.memory, check = m.charm, item = items.find(trinket);
      if (m.headChange) return headOrder(items, m);
      const room = host.TryGetPackRoomCached?.();
      if (item?.validLocations === TRINKET && m.quests.pathLoot) {
        const refill=chargeOrder(c,items);
        if (refill) return refill;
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
      const ready=this.ready();
      if (ready || m.armor?.bare) {
        const gear=upgrade(items, known, c.stats, m, room, !!c.research);
        if (!ready && (!(gear?.mask&m.armor.bare) || gear.replace)) return;
        const result = gear ||
          accessories(items,known,c,room) || awaken(items,known,c,room);
        if (!result?.replace) return result;
        if (!host.UnwieldItem || host.snap.busy || host.snap.castBusy ||
            c.bot.combat?.underAttack?.() || m.withdrawing || m.fatigue || m.magicSwap) return;
        const { replace, ...next } = result;
        return { kind: "removeHead", key: "headChange", ...replace, next };
      }
    } };
}
