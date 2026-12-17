import { vendorLineCost, vendorRemaining } from "../../plugins/commerce_logic.js";
import { SKILL } from "../buff_families.js";
import { itemSpellIds } from "../vt/support/consumables.js";
import { skillChance } from "../vt/support/supplies.js";
import { count, reserveSlots } from "./economy.js";

// ACC cooking-recipes-20261103h-35 and -57, ACE cook_book and recipe 4277.
// Both outcomes consume ONE package. Only success creates a stack of 25.
// The infinite and elaborate packages use different recipes.
const pot = { wcid:4759, name:"Cooking Pot", type:0x400000, value:50 };
const dried = { wcid:23327, name:"Simple Dried Rations", type:0x400000, value:1500 };
const food = { wcid:23329, name:"Simple Field Rations", type:32 };
const skill = SKILL.Cooking, cost = 4, difficulty = 100, amount = 25;
const cookKey = "cook:" + food.wcid;
// ACE SkillCheck.GetSkillChance first reaches 75% at Cooking 137.
const minimum = 137;
const trained = row => row?.training === 2 || row?.training === 3;
const matches = (item, rule) => item.wcid === rule.wcid && item.name === rule.name && item.itemType === rule.type;

export function rationGuide(claims, xp, skills) {
  if (!Array.isArray(claims)) return;
  if (skills !== undefined) {
    const row = Array.isArray(skills) && skills.find(p => p.skillIdInt === skill);
    const f = row?.formula;
    if (row?.name !== "Cooking" || row.trainedCost !== cost || row.minLevel !== 2 ||
        f?.attribute1Int !== 4 || f.attribute2Int !== 5 || f.divisor !== 3 ||
        f.attribute1Multiplier !== 1 || f.attribute2Multiplier !== 1 || f.additiveBonus !== 0) return;
  }
  const cited = claims.filter(p => Array.isArray(p.refs) && p.refs.length &&
    (p.name === "Cooking" || p.name === food.name));
  const refs = new Set();
  function rule(kind, name, property, ...values) {
    const rows = cited.filter(p => p.kind === kind && p.name === name && p.property === property);
    if (!rows.length || rows.some(p => !values.includes(p.value))) return false;
    for (const row of rows) for (const ref of row.refs) refs.add(ref);
    return true;
  }
  const recipe = { recipe_id:"4277", tool:pot.name, target:dried.name, yield:"25", difficulty:"100" };
  if (!rule("skill", "Cooking", "skill_id", "0x27 (39)", "39") ||
      !rule("skill", "Cooking", "train_cost", "4 skill credits", "4") ||
      !rule("skill", "Cooking", "usable_untrained", "no") ||
      !Object.entries(recipe).every(([k,v]) => rule("recipe", food.name, k, v))) return;
  // The untrained sheet can show zero. ACE starts later training at rank
  // zero and rounds the sum of Coordination and Focus divided by three.
  const formula = cited.filter(p => p.kind === "skill" && p.name === "Cooking" && p.property === "formula" &&
    typeof p.value === "string" && p.value.startsWith("("));
  if (!formula.length || formula.some(p => p.value !== "(Coordination + Focus) / 3")) return;
  for (const p of formula) for (const ref of p.refs) refs.add(ref);
  const costs = {};
  for (const [training,table] of [[2,xp?.trainedSkills],[3,xp?.specializedSkills]]) {
    if (!Array.isArray(table) || table.length <= minimum || table[0] !== 0 ||
        table[1] !== (training === 2 ? 58 : 23)) continue;
    const rows = table.slice(0,minimum+1);
    if (rows.every((n,i) => Number.isSafeInteger(n) && (!i || n > rows[i-1]))) costs[training] = rows;
  }
  return { skill, cost, recipe:4277, tool:pot.wcid, target:dried.wcid, wcid:food.wcid,
    difficulty, amount, stamina:75, costs, refs:[...refs] };
}

// ACE weenie_properties_create_list, destination 4, and SellPrice (38).
// Use these prices only to avoid walks we cannot afford. Only a live
// vendor quote can authorize a purchase.
const sellers = new Map([
  [672,1.45], [734,1.55], [865,1.45], [1053,1.7], [4551,1.35], [4681,1.25],
  [11385,1.35], [11388,1.35], [11398,1.35], [24219,1.9], [24592,1.8],
  [30036,1.35], [30070,1.7], [31955,1.35], [24595,1.4], [34839,1.35],
]);
export const rationVendorIds = [...sellers.keys()];

function ordinary(h, item, rule) {
  if (!item?.guid || !matches(item,rule) || item.equipMask || item.validLocations || item.requiresBackpackSlot ||
      item.bonded || item.attuned || !Number.isInteger(item.stackSize) || item.stackSize < 1 ||
      item.stackSize > (rule === pot ? 1 : 100) || item.value > rule.value*item.stackSize ||
      (h.TryGetObjectDescFlags?.(item.guid) & 0x11000000) || h.TryGetObjectBoolProperty?.(item.guid,91) ||
      [7,33,37].some(k => h.TryGetObjectStringProperty?.(item.guid,k))) return false;
  const appraisal = h.TryGetObjectAppraisal?.(item.guid);
  const props = appraisal?.properties ?? appraisal;
  return !(appraisal?.identifySuccess === false || props?.bools?.Retained || props?.bools?.[91] ||
    props?.strings?.Quest || props?.strings?.QuestRestriction || props?.strings?.Inscription ||
    [7,33,37].some(k => props?.strings?.[k]) ||
    itemSpellIds(h,item.guid,appraisal).length);
}

function plan(c, items, room, pending) {
  const { stats, memory:m, bot:{host:h,combat}, now } = c;
  const g = c.research?.rations, need = m.staminaDemand, row = stats?.skills?.[skill];
  const hp = stats?.vitals?.[1], st = stats?.vitals?.[3], str = stats?.attributes?.[1];
  if (c.variant !== "adaptive" || c.expedition || !m.quests?.earlyExit || m.assignment || m.dungeons?.open ||
      m.withdrawing || m.fatigue || m.recoveringSince != null || m.burdenHold || m.danger?.until > now ||
      m.pending && m.pending !== pending || m.cooldown[cookKey] > now || combat.locked ||
      combat.underAttack?.() !== false || h.snap?.busy || h.snap?.castBusy || c.supplyAfter > now ||
      !(hp?.max > 0 && hp.current >= .75*hp.max && st?.max >= 75 && st.current >= .5*st.max) ||
      !(need?.n >= 2 && need.level <= stats.level && stats.level >= 10 &&
        Number.isFinite(need.at) && need.at >= 0 && need.at <= now && now-need.at <= 1800000) ||
      g?.skill !== skill || g.cost !== cost || g.recipe !== 4277 || g.difficulty !== difficulty ||
      g.tool !== pot.wcid || g.target !== dried.wcid || g.wcid !== food.wcid || g.amount !== amount ||
      !g.refs?.length || ![1,2,3].includes(row?.training) || !Number.isInteger(row.current) || !items?.length ||
      items.some(i => i.wcid === food.wcid || i.wcid === 23328)) return;
  const wanted = [], held = [];
  for (const rule of [pot,dried]) {
    const rows = items.filter(i => i.wcid === rule.wcid);
    if (!rows.length) wanted.push(rule);
    else if (rows.length !== 1 || !ordinary(h,rows[0],rule)) return;
    held.push(rows[0]);
  }
  const [tool,pack] = held;
  if (tool && pack && (tool.guid === pack.guid || !h.CanUseWith?.(tool.guid,pack.guid))) return;
  // Leave a main slot for the output and keep the usual space for loot
  // and change. Do not depend on a temporary Strength buff lasting.
  if (!(room?.main?.free >= wanted.length + 1 && room.freeItemSlots >= wanted.length + 1 + reserveSlots &&
        str?.current > 0 && str.base > 0)) return;
  const burden = h.TryGetBurden?.();
  const added = (tool ? 0 : 150) + 75 * (amount - (pack ? 1 : 0));
  const projected = ((burden + .5)*str.current + 100*added/150) / Math.min(str.base,str.current);
  if (!(burden > 0 && projected <= 100)) return;
  const ready = trained(row) && row.current >= minimum;
  if (!ready || wanted.length) {
    if (!(trained(stats.skills[SKILL.ManaConversion]) && trained(stats.skills[SKILL.ItemEnchantment]) && Number.isFinite(m.auraAt) &&
        m.auraAt >= 0 && m.auraAt <= now && c.kitUses >= 6) || c.health?.vitae ||
        c.health?.deficit >= 3 || c.health?.pressure >= .55 || m.creditAfter > now ||
        count(items,2470) >= 4) return;
  }
  const p = { row, tool, pack, wanted, projected:Math.ceil(projected), ready };
  if (ready && (!wanted.length || row.base >= minimum)) return p;
  // Cost the whole goal before committing credits or pyreals. Limit the
  // skill to 6% of earned XP. The next purchase must fit actual unspent
  // XP and the live sheet can be cheaper from incidental proficiency.
  const untrained = row.training === 1, credits = untrained ? h.TryGetSkillCredits?.() : undefined;
  if (untrained && (!Number.isInteger(credits) || credits < cost || row.ranks !== 0 ||
      typeof h.TrainSkill !== "function" || m.cooldown["train:"+skill] > now)) return;
  const coord = stats.attributes[4]?.base, focus = stats.attributes[5]?.base;
  const base = untrained ? Math.round((coord + focus)/3) : row.base;
  if (!(Number.isInteger(base) && base > 0 && Number.isInteger(row.ranks) && row.ranks >= 0 &&
      (untrained ? coord > 0 && focus > 0 : row.current >= base))) return;
  const goal = row.ranks + minimum - base;
  if (goal > row.ranks) {
    const table = g.costs?.[untrained ? 2 : row.training];
    const price = untrained ? table?.[1] : row.nextCost;
    if (!table || !(table[goal] <= .06*stats.totalXp && Number.isSafeInteger(price) && price > 0 &&
        price <= table[row.ranks+1]-table[row.ranks] && Number.isSafeInteger(stats.unspentXp) &&
        price <= stats.unspentXp) || m.cooldown["skills:"+skill] > now || typeof h.RaiseSkill !== "function") return;
  }
  return { ...p, credits };
}

export function rationTraining(c,items,room) {
  if (c.stats?.skills?.[skill]?.training !== 1) return;
  const p = plan(c,items,room);
  if (p && !p.wanted.length)
    return { kind:"train", key:"train:"+skill, id:skill, cost, before:1, beforeCredits:p.credits,
      refs:c.research.rations.refs };
}

export function rationRank(c,items,room) {
  const row = c.stats?.skills?.[skill];
  if (!trained(row) || row.current >= minimum) return;
  const p = plan(c,items,room);
  if (p && !p.wanted.length)
    return { group:"skills", key:"skills:"+skill, id:skill, cost:p.row.nextCost, before:p.row.ranks };
}

export function rationNeeds(c,items,room) {
  const p = plan(c,items,room);
  if (!p?.wanted.length) return;
  // Keep 285 for the most expensive listed Stamina Elixir and at least
  // 100 more for kits and change.
  const coins = count(items,273), reserve = 400;
  if (coins >= reserve + p.wanted.reduce((n,i) => n+i.value,0))
    return { wanted:p.wanted, coins, reserve };
}

export function rationMarket(m,needs,shop,key,metres) {
  const rate = sellers.get(shop.wcid), site = m.markets?.[key], now = m.elapsed;
  if (!needs || !rate || shop.kind !== "vendor" || !(metres <= 360) || m.shopAfter > now ||
      m.cooldown[key] > now || site?.blocked >= 2 || m.danger?.until > now) return;
  const q = m.rationStock?.[key], fresh = q && q.at <= now && now-q.at < 3600000;
  let price = 0;
  for (const r of needs.wanted) {
    if (shop.wcid === 24595 && r.wcid === pot.wcid || shop.wcid === 34839 && r.wcid === dried.wcid) return;
    const quote = fresh ? q.prices?.[r.wcid] : vendorLineCost({ ...r, itemType:r.type, stackSize:1 }, { sellMultiplier:rate });
    if (!(quote > 0)) return;
    price += quote;
  }
  if (price <= needs.coins-needs.reserve) return fresh ? 154 : 136;
}

export function rationOrder(c,vendor,items,room,key) {
  const needs = rationNeeds(c,items,room);
  if (!needs || !vendor?.vendorGuid || !Array.isArray(vendor.items) ||
      !(vendor.sellMultiplier > 0 && vendor.sellMultiplier <= 1.900001)) return;
  const id = c.bot.host.TryGetObjectWcid?.(vendor.vendorGuid);
  if (!sellers.has(id) || !key?.startsWith("shop:"+id+":") || c.memory.cooldown[key] > c.now ||
      c.bot.host.TryGetObjectDataIdProperty?.(vendor.vendorGuid,57)) return;
  const prices = {}, stock = [];
  for (const rule of needs.wanted) {
    const item = vendor.items.find(i => i.itemGuid && matches(i,rule) && i.stackSize === 1 &&
      !i.packSlot && i.value === rule.value && vendorRemaining(i) > 0);
    if (!item) continue;
    const price = vendorLineCost(item,vendor,1);
    if (!(price > 0)) continue;
    prices[rule.wcid] = price;
    stock.push(item);
  }
  (c.memory.rationStock ??= {})[key] = { at:c.now, prices };
  c.emit("ration-quote",{ key, prices });
  // Avoid buying a pot alone if the grocer cannot supply the package.
  if (stock.length !== needs.wanted.length ||
      Object.values(prices).reduce((a,b) => a+b,0) > needs.coins-needs.reserve) return;
  const first = stock[0];
  return { kind:"buy", guid:vendor.vendorGuid, item:first.itemGuid, amount:1, wcid:first.wcid,
    before:0, coins:needs.coins, quoted:prices[first.wcid], ration:true };
}

export function rationCraft(c,items,room,pending) {
  const row = c.stats?.skills?.[skill];
  if (!trained(row) || !(row.current >= minimum)) return;
  const p = plan(c,items,room,pending);
  if (!p?.ready || p.wanted.length) return;
  return { kind:"cook", key:cookKey, item:p.tool.guid, guid:p.pack.guid, driedBefore:p.pack.stackSize,
    wcid:food.wcid, before:0, amount, projected:p.projected, chance:skillChance(p.row.current,difficulty) };
}

// The optional ACE CraftInteraction prompt has no item identifiers.
// Keep authority to answer local to a single issued request and session.
const requests = new WeakMap();
const same = (a,b) => b && ["kind","key","item","guid","driedBefore","wcid","before","amount","chance"]
  .every(k => a[k] === b[k]);

export function sendRation(c,order) {
  const h = c.bot.host;
  if (!order || c.memory.pending || h.itemActionToken?.owner !== "cybernetic") return false;
  requests.delete(c);
  if (h.snap?.combatMode !== 1 || !h.GetPlayerId?.() || h.TryGetPendingConfirmations?.()?.length !== 0 ||
      !same(order,rationCraft({ ...c, stats:h.TryGetPlayerStats() },h.TryGetPlayerInventory(),h.TryGetPackRoom()))) return false;
  if (!h.UseItemOnTarget(order.item,order.guid)) return false;
  requests.set(c,{ order:{...order}, at:c.now, session:h.s, player:h.GetPlayerId() });
  return true;
}

export function rationPrompt(c,p,items) {
  const h = c.bot.host, request = requests.get(c);
  if (!request || c.memory.pending !== p || !p.sent || p.at !== request.at || h.s !== request.session ||
      h.GetPlayerId() !== request.player || !same(request.order,p) || c.now < p.at || c.now-p.at > 5000) return;
  const dialogs = h.TryGetPendingConfirmations();
  if (!dialogs?.length) return;
  requests.delete(c);
  const d = dialogs[0], percent = Math.round(p.chance*100);
  if (dialogs.length !== 1 || d.confirmType !== 5 || !Number.isInteger(d.context) || d.context < 1 ||
      d.text !== "You determine that you have a "+percent+" percent chance to succeed." ||
      h.snap?.combatMode !== 1 || !same(p,rationCraft({ ...c, stats:h.TryGetPlayerStats() },items,h.TryGetPackRoom(),p)) ||
      !h.tryClaimItemAction("cybernetic")) return;
  p.answered = h.SendConfirmationResponse(5,d.context,true);
  return p.answered;
}

export function rationConfirmed(order,items) {
  if (!order.sent || order.kind !== "cook" || order.key !== cookKey || order.wcid !== food.wcid ||
      order.before !== 0 || order.amount !== amount || !(order.driedBefore >= 1) || !items?.length) return false;
  const target = items.find(i => i.guid === order.guid);
  return items.some(i => i.guid === order.item && matches(i,pot) && i.stackSize === 1) &&
    (order.driedBefore === 1 ? !target : !!target && matches(target,dried) && target.stackSize === order.driedBefore-1) &&
    count(items,dried.wcid) === order.driedBefore-1 && count(items,food.wcid) === amount &&
    items.some(i => i.guid && matches(i,food) && i.stackSize === amount && !i.equipMask && !i.attuned && !i.bonded);
}
