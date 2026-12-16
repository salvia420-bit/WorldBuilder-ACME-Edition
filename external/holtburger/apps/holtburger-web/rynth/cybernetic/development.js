// Compare investment strategies over played windows. Skills come from
// the observed build. Wield costs come from the next live sheet rank.
// These are policy comparisons under changing conditions, not estimates
// of the causal effect of a permanent rank.
import { solve } from "./planning.js";
import { meets } from "./outfit.js";
import { context } from "./experiment.js";

function candidates(stats, memory, equipment) {
  const roles = new Map();
  function offer(group, id, role, value) {
    const row = stats[group]?.[id], key = group + ":" + id;
    if (!Number.isInteger(row?.ranks) || !(row.nextCost > 0 && row.nextCost <= stats.unspentXp) ||
        (group === "skills" && !(row.training >= 2)) || memory.cooldown[key] > memory.elapsed) return;
    const order = { key, group, id, cost: row.nextCost, before: row.ranks };
    const score = value / row.nextCost;
    if (!roles.has(role) || score > roles.get(role).score) roles.set(role, { role, score, order });
  }
  const shield = stats.skills?.[48];
  const held = equipment.find(p => p.equipped && p.mask === 0x100000);
  const guard = equipment.find(p => p.equipped && p.mask === 0x200000);
  if (held?.skill) offer("skills", held.skill, "progression", 3);
  if (shield && guard?.armor && shield.current < guard.armor * (shield.training === 3 ? 1 : 2))
    offer("skills", 48, "equipment", 1);
  offer("skills", 6, "survival", 4);
  offer("vitals", 1, "survival", 2.5);
  offer("attributes", 2, "survival", 1.8);
  offer("attributes", 3, "mobility", .8);
  offer("attributes", 1, "mobility", memory.burdenHold ? 4 : 1.5);
  offer("attributes", 4, "progression", 1.5);
  offer("skills", 21, "resources", 1);
  offer("vitals", 3, "resources", .35);
  if (held && stats.skills?.[52]?.current < stats.skills[held.skill]?.current)
    offer("skills", 52, "progression", .55);
  return [...roles.values()];
}

// Regress a prospective upgrade through its appraised requirements.
// Recheck marginal price and rank after each real raise. Only pursue
// strictly better comparable items within a few ranks of eligibility.
export function unlock(stats, memory, equipment) {
  candidate: for (const p of equipment) {
    if (p.equipped || !(p.armor > 0) || !p.mask || !p.requirements?.length ||
        meets(p.requirements, stats) || memory.cooldown["upgrade:" + p.guid] > memory.elapsed) continue;
    const overlap = equipment.filter(x => x.equipped && x.mask & p.mask);
    if (overlap.length > 1 || overlap.some(x => x.spells || x.mask !== p.mask || !(p.armor > x.armor))) continue;
    const have = new Set(), actions = [], need = [];
    for (const req of p.requirements) {
      const [kind, id, minimum] = req;
      if (meets([req], stats)) continue;
      const group = [1, 2].includes(kind) ? "skills" : [3, 4].includes(kind) ? "attributes" : null;
      const row = stats[group]?.[id], key = group + ":" + id;
      const from = row?.[kind % 2 ? "current" : "base"];
      if (!group || !Number.isInteger(minimum) || !Number.isInteger(from) || minimum - from > 5 ||
          !Number.isInteger(row.ranks) || !(row.nextCost > 0 && row.nextCost <= stats.unspentXp) ||
          (group === "skills" && !(row.training >= 2)) || memory.cooldown[key] > memory.elapsed) continue candidate;
      const prefix = kind + "/" + id + "/";
      have.add(prefix + from);
      need.push(prefix + minimum);
      for (let n = from; n < minimum; n++)
        actions.push({ need: [prefix + n], add: [prefix + (n + 1)], order:
          { group, id, key, before: row.ranks, cost: row.nextCost } });
    }
    if (!need.length) continue;
    actions.push({ need, add: ["wear"] });
    const plan = solve(have, actions, ["wear"]);
    if (plan?.steps[0]?.order) return { order: plan.steps[0].order, wcid: p.wcid, steps: plan.steps.length };
  }
}

export function development(c, lab, clothes) {
  const m = c.memory, choices = m.research.investments;
  let run;
  function choose(items) {
    if (m.elapsed < m.creditAfter || !lab.drives || !m.quests.earlyExit) return;
    const gear = items.flatMap(i => {
      const p = clothes.known.get(i.guid);
      return p && p.name === i.name && p.wcid === i.wcid ?
        [{ ...p, equipped: !!i.equipMask, mask: i.equipMask || i.validLocations }] : [];
    });
    const options = candidates(c.stats, m, gear);
    const prospect = unlock(c.stats, m, gear);
    if (prospect) options.push({ ...prospect, role: "equipment", score: 5 / prospect.order.cost });
    if (!options.length) return;
    const bestPrice = Math.max(...options.map(o => o.score));
    const ctx = context(lab.drives, m);
    for (const o of options) {
      const s = choices[ctx + "/" + o.role];
      o.value = o.score / bestPrice + .5 * lab.drives[o.role] + .2 * (s?.value || 0)
        + .35 / Math.sqrt(1 + (s?.n || 0)) + (run?.role === o.role ? .28 : 0);
    }
    options.sort((a, b) => b.value - a.value);
    const first = options[0];
    return { ...first.order, development: { role: first.role, ctx, wcid: first.wcid, steps: first.steps,
      alternatives: options.slice(1).map(o => [o.role, o.order.key, o.value]) } };
  }
  function sent(order) {
    if (!order.development || !m.pending?.sent || lab.onMission) return;
    if (!run) {
      const { role, ctx } = order.development;
      run = { role, ctx, at: c.now, xp: m.lastXp, deaths: m.metrics.deaths, raises: m.metrics.raises,
        upgrades: m.metrics.upgrades || 0, need: lab.drives[role], rate: m.research.rate ?? 0, costs: {}, spent: 0 };
      c.emit("development-test", { ...order.development, key: order.key, rate: run.rate });
    }
  }
  function confirmed(p) {
    if (run && p.development) {
      const role = p.development.role;
      run.costs[role] = (run.costs[role] || 0) + p.cost;
      run.spent += p.cost;
    }
  }
  function observe() {
    if (!run) return;
    if (lab.onMission) {
      c.emit("development-censored", { role: run.role, ctx: run.ctx, reason: "quest" });
      run = null;
      return;
    }
    if (c.now - run.at < 60000) return;
    const { ctx, role, at, spent, costs } = run;
    const xp = m.lastXp - run.xp, deaths = m.metrics.deaths - run.deaths;
    const upgrades = (m.metrics.upgrades || 0) - run.upgrades;
    const duration = c.now - at;
    const relief = run.need - lab.drives[role];
    const reward = Math.min(2, Math.max(-2, (xp * 60000 / duration - run.rate) / Math.max(run.rate, 500)
      + relief + .35 * upgrades - .5 * deaths));
    // Attribute the mixed window in proportion to confirmed XP spent.
    for (const [key, amount] of Object.entries(costs)) {
      const s = choices[ctx + "/" + key] ??= { n: 0, value: 0 };
      s.n += amount / spent;
      s.value += .35 * amount / spent * (reward - s.value);
    }
    c.emit("development-result", { ctx, role, duration, xp, deaths, relief, reward, upgrades,
      raises: m.metrics.raises - run.raises, spent, costs });
    run = null;
  }
  return { choose, sent, confirmed, observe };
}
