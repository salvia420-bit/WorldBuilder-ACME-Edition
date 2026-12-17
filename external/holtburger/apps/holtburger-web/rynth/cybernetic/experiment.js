// An option spans execution, incidental encounters and any recovery.
// The field LinUCB predicts near-term XP. This slower loop learns the
// value of pursuing a strategy, including costs and later opportunities.
import { isEnvCellId, worldX, worldY } from "../nav_frame.js";
import { compareOptions, beginComparison, endComparison } from "./comparison.js";
import { reviewContract } from "./contracts.js";
import { missions } from "./planning.js";
import { staminaFraction } from "./provision.js";
import { distance } from "./trail.js";

const clip = n => Math.max(0, Math.min(1, n));
const limit = n => Math.max(-4, Math.min(4, n));
const radius = (pose, center) => Math.hypot(worldX(pose.objCellId, pose.x) - center[0],
  worldY(pose.objCellId, pose.y) - center[1]);
const patch = g => Math.floor(worldX(g.objCellId, g.x) / 96) + "," + Math.floor(worldY(g.objCellId, g.y) / 96);
const strength = m => ({ level: m.level, upgrades: m.metrics.upgrades || 0, ranks: m.metrics.raises });
const improved = (a, b) => a.level > b.level || a.upgrades > b.upgrades || a.ranks - b.ranks >= 12;

export function needs(m, stats, pack, worn) {
  const hp = stats.vitals[1], health = hp.max > 0 ? clip(hp.current / hp.max) : 0;
  const loss = m.danger ? clip((m.danger.until - m.elapsed) / 120000) : 0;
  const stagnation = clip((m.elapsed - m.progress) / 150000);
  const load = clip(((pack?.burdenPercent ?? 100) - 115) / 65);
  const capacity = clip(1 - (pack?.free ?? 12) / 12);
  const survival = clip(1.4 * (1 - health) + loss * .6);
  const fatigue = clip(1 - (staminaFraction(stats) ?? 1) / .20);
  const resources = Math.max(capacity, pack?.kits ? .15 : .8, fatigue);
  const protection = worn.reduce((n, p) => n + Math.min(100, p.armor || 0), 0);
  const equipment = clip(1 - protection / (100 + 15 * m.level) + survival * .25);
  const mobility = Math.max(load, clip((m.elapsed - m.taskProgress) / 90000));
  const exploration = clip(.25 + stagnation * .75 + (m.research?.dry || 0) * .15 - survival * .6);
  const progression = clip(.55 + (m.elapsed - (m.metrics.lastXpMs || 0)) / 180000 - survival * .55);
  return { survival, equipment, resources, mobility, exploration, progression, stagnation, fatigue };
}

export function context(d, m) {
  const pressure = d.survival > .55 ? "hurt" : d.fatigue >= .75 ? "tired" :
    d.resources > .75 || d.mobility > .65 ? "short" :
    d.stagnation > .5 ? "dry" : "steady";
  return (m.quests.earlyExit ? "field" : "start") + "/" + pressure;
}

function arm(g) {
  if (g.investigation) return "quest/" + g.investigation.effect;
  if (g.kind === "recover" && g.initialStamina != null) return "recover/stamina";
  if (g.kind === "hunt") return "hunt/" + g.wcid;
  if (g.kind === "revisit") return "ground/" + patch(g);
  if (g.kind === "shop") return "vendor/" + g.wcid;
  return g.quest ? "task/" + g.quest : g.kind;
}

function estimate(state, ctx, name, now, ability) {
  const local = state.q[ctx]?.[name], all = state.arms[name];
  const revisit = all?.failures > 0 && improved(ability, all.ability);
  const n = revisit ? 0 : (local?.n || 0);
  const expected = revisit ? 0 : (local?.value ?? (all?.mean || 0) * .45);
  const uncertainty = Math.sqrt(Math.log(2 + state.trials) / (1 + n));
  const parked = !!(all?.until > now && !revisit);
  return { n, expected, uncertainty, parked, revisit: !!revisit };
}

export function learn(state, trial, result, nextContext, now) {
  const { name, ctx, ability } = trial;
  const s = state.arms[name] ??= { n: 0, mean: 0, failures: 0, since: 0, sum: 0, low: 0 };
  const row = state.q[ctx] ??= {};
  const q = row[name] ??= { value: 0, n: 0 };
  const repeat = trial.revisit ? 0 : s.failures;
  // Value and cost of this time at the pre-decision earning rate. No
  // counterfactual XP is counted as a reward or an observed loss.
  const opportunityXp = trial.rate * result.elapsedMs / 60000;
  const production = limit((result.xp - opportunityXp) / Math.max(100, trial.rate * .5));
  // Recovery has an observed benefit even when it earns no XP. Measure
  // the net change during the rest itself, before any following combat.
  const recovered = name === "recover" ? (result.recoveredHp || 0) / 5 :
    name === "recover/stamina" && !result.consumed ? (result.recoveredStamina || 0) / 10 : 0;
  const relief = !result.death && result.outcome === "success" ? clip(recovered) : 0;
  // A deliberate escape and a search for creatures have different
  // objectives. Charge the travel and opportunity cost of both, but
  // only count actual outward movement or a first visit as progress.
  const moved = !result.death && result.outcome === "success" &&
    ((name === "depart" && result.outwardM >= 12) ||
      (["scout","journey"].includes(name) && result.newTiles > 0));
  const useful = result.newEvidence > 0 || result.upgrades > 0 || result.trades > 0 || result.milestones > 0 ||
    relief > 0 || moved;
  const information = (useful ? .55 : result.death || result.failure ? .22 : 0) / Math.sqrt(1 + trial.n);
  const dry = !result.xp && !useful;
  const failure = result.failure || (dry && !result.death);
  // A respawn can cost half the purse. Purchases have already been
  // counted, and net coin gains need not imply a successful sale.
  const lostCoins = result.death ? Math.max(0, -(result.coins || 0) - result.spent) : 0;
  const cost = .12 * result.consumed + result.spent / 2000 + Math.min(2, lostCoins / 2000) +
    result.travelMs / 180000 + result.recoveryMs / 90000 + result.stalledMs / 30000;
  const reward = limit(production + information + result.upgrades * .8 + result.trades * .5 +
    result.milestones * .8 + relief * .5 - cost - (result.death ? .35 : 0) -
    (failure ? .65 + Math.min(2, repeat * .75) : 0) - (dry && result.elapsedMs > 15000 ? .6 : 0));
  // Page-Hinkley on a sustained fall in realized utility.
  s.n++;
  s.mean += (reward - s.mean) / ++s.since;
  s.sum = .99 * s.sum + s.mean - reward - .05;
  s.low = Math.min(s.low, s.sum);
  const drift = s.since >= 8 && s.sum - s.low > 5;
  if (drift) {
    for (const values of Object.values(state.q)) if (values[name]) {
      values[name].value *= .25;
      values[name].n = Math.floor(values[name].n / 4);
    }
    s.mean = s.sum = s.low = s.since = 0;
    state.shifts++;
  }
  const future = Math.max(0, ...Object.entries(state.q[nextContext] || {})
    .filter(([key]) => !(state.arms[key]?.until > now)).map(([, v]) => v.value));
  // Semi-Markov TD update discounts the wait until the next decision.
  const target = reward + (result.death ? 0 : .65 ** (1 + result.elapsedMs / 60000) * future);
  q.value += (target - q.value) * (trial.revisit ? .65 : .35);
  q.n++;
  s.ability = ability;
  s.failures = failure || result.death ? repeat + 1 : 0;
  s.until = s.failures >= 2 ? now + Math.min(600000, 30000 * 2 ** Math.min(5, s.failures)) : 0;
  state.dry = dry ? state.dry + 1 : 0;
  if (result.elapsedMs >= 5000 && !name.startsWith("quest/") && !result.milestones) {
    const rate = 60000 * result.xp / result.elapsedMs;
    state.rate = state.rate == null ? rate : state.rate * .83 + .17 * Math.min(rate, 4 * state.rate + 2000);
  }
  state.trials++;
  return { reward, opportunityXp, lostCoins, information, drift, failures: s.failures, until: s.until, q: q.value };
}

export const newResearch = () => ({ trials: 0, shifts: 0, arms: {}, q: {}, dry: 0, sites: {}, investments: {} });

function snapshot(m, pack) {
  const v = m.metrics;
  return { xp: m.lastXp, trades: v.purchases + v.sales, upgrades: v.upgrades || 0,
    coins: pack?.pyreals, deaths: v.deaths, kills: v.kills, stalled: v.stalledMs, rewards: v.rewards };
}

export function laboratory(c, clothes) {
  const { memory: m, research: rules, emit } = c;
  const state = m.research ??= newResearch();
  if (state.pair) {
    emit("comparison-censored", { id: state.pair.id, reason: "session boundary" });
    delete state.pair;
  }
  let trial, last = c.now, drives;
  const worn = items => items.filter(i => i.equipMask).map(i => clothes?.known.get(i.guid)).filter(Boolean);
  const read = items => needs(m, c.stats, c.pack(), worn(items));
  function finish(outcome, pose) {
    if (!trial) return;
    // Credit the cost of reaching the next real decision, even if the
    // selected creature disappeared before the incidental fight began.
    trial.outcome = outcome;
    if (trial.center && pose?.objCellId && !isEnvCellId(pose.objCellId))
      trial.outwardM = radius(pose, trial.center) - trial.initialRadius;
    if (trial.visits != null) trial.newTiles = m.metrics.discoveries - trial.visits;
    if (outcome === "death") trial.diedAt = c.now;
  }
  function settle() {
    if (!trial) return;
    const t = trial, after = snapshot(m, c.pack()), elapsedMs = c.now - t.start;
    trial = null;
    const result = { elapsedMs, travelMs: t.travelMs, recoveryMs: t.diedAt == null ? 0 : c.now - t.diedAt,
      outcome: t.outcome, death: t.diedAt != null, failure: ["blocked", "unreachable", "timeout", "error", "failure", "missing", "unavailable"].includes(t.outcome),
      xp: after.xp - t.before.xp, kills: after.kills - t.before.kills,
      consumed: t.consumed, spent: t.spent, coins: (after.coins ?? 0) - (t.before.coins ?? 0),
      recoveredHp: t.recoveredHp, recoveredStamina: t.recoveredStamina,
      outwardM: t.outwardM, newTiles: t.newTiles,
      newEvidence: t.newEvidence, trades: after.trades - t.before.trades, upgrades: after.upgrades - t.before.upgrades,
      milestones: Math.max(after.rewards - t.before.rewards, +(t.outcome === "success" && t.remaining === 1)),
      stalledMs: after.stalled - t.before.stalled };
    const update = learn(state, t, result, context(drives, m), c.now);
    emit("experiment-result", { id: t.id, name: t.name, ctx: t.ctx, ...result, ...update });
    endComparison(m, t, result, update, emit);
  }
  function observe(items, live, walking) {
    reviewContract(c);
    drives = read(items);
    const dt = c.now - last;
    last = c.now;
    if (trial && walking && !trial.outcome) trial.travelMs += Math.min(dt, c.now - trial.start);
    for (const p of live) {
      if (p.kind !== "creature" || !p.wcid || isEnvCellId(p.objCellId)) continue;
      const first=c.fieldSightings?.get(p.guid);
      const origin=first?.wcid===p.wcid ? first : p;
      const key = p.wcid + "/" + patch(origin);
      if (Object.hasOwn(state.sites, key)) continue;
      state.sites[key] = true;
      emit("habitat", { cell: origin.objCellId, wcid: p.wcid, name: p.name });
      if (trial && c.now > trial.start) trial.newEvidence++;
    }
    if (trial?.diedAt != null && m.recoveringSince == null) settle();
  }
  function event(type, e) {
    if (!trial) return;
    if (type === "rest-result" && trial.name === "recover") trial.recoveredHp = e.change;
    if (type === "stamina-rest" && trial.name === "recover/stamina") trial.recoveredStamina = e.change;
    if (type === "supply-outcome" && e.reduced) trial.consumed++;
    if (type === "confirmed" && e.kind === "buy") trial.spent += Math.max(0, e.spent || 0);
    if (type === "combat-yield" && m.yields?.[e.wcid]?.n === 1) trial.newEvidence++;
  }
  function rank(inputs, base, skipComparison = false) {
    drives = read(inputs.items);
    const { pose } = inputs, ctx = context(drives, m), ability = strength(m);
    const extra = missions(rules, inputs, base);
    // Delay credit assignment across verified prerequisites. The previous
    // exchange can pay after the next decision and before a chest opens.
    // Only continue if the next observed inventory really shortens the plan.
    const continuing = trial?.outcome === "success" && trial.remaining > 1 &&
      extra.some(g => arm(g) === trial.name && g.investigation.plan.length < trial.remaining);
    if (!continuing) settle();
    const options = [];
    for (const g of [...extra, ...base]) {
      const departing = g.kind === "scout" && m.roaming?.departing && !g.quest && !g.investigation && !g.search && !g.nest;
      const name = departing ? "depart" : arm(g);
      const forecast = estimate(state, ctx, name, c.now, ability);
      const { expected, uncertainty, revisit, parked } = forecast;
      const a = g.investigation;
      let merit = g.score + (g.forecast?.adjustment || 0);
      if (a) merit = 78 + 65 * drives[a.motive] + 55 * a.confidence + (a.bonus || 0) - 4 * a.cost +
        Math.min(45, 12 * Math.log2(1 + (a.xp || 0) / Math.max(500, state.rate || 0)));
      else if (g.kind === "shop") {
        const stock = rules.evidence.filter(o => o.wcid === g.wcid && o.predicate === "stockedKits");
        merit += 22 * drives.resources + 15 * drives.mobility;
        if (!c.pack()?.kits) merit += stock.some(o => o.value) ? 12 : stock.length ? -10 : rules.supplies.includes(g.name) ? 6 : 0;
        // A repeated obstruction discounts optional travel only. A direct
        // observation, actual need or evidence of access can override it.
        else if (g.distance > 5 && g.priority < 100 && drives.resources < .5 && drives.mobility < .5 && !m.places[g.key]?.success) {
          const visits = rules.evidence.filter(o => o.wcid === g.wcid && o.value === g.objCellId && o.name === g.name);
          const votes = p => visits.find(o => o.predicate === p)?.samples || 0;
          const blocks = votes("blockedApproach") - votes("openedShop");
          merit -= blocks >= 2 ? 55 : blocks === 1 ? 12 : 0;
        }
      } else if (g.kind === "hunt") {
        const known = rules.evidence.some(o => o.predicate === "awardedXp" && o.wcid === g.wcid);
        // Re-evaluate a familiar target against today's level. A large
        // history of easy kills should not crowd out a suitable live one.
        const level = rules.creatureLevels?.[g.wcid];
        if (m.quests.earlyExit && !g.quest && !isEnvCellId(pose.objCellId) && level > 0 &&
            level === g.level && m.level >= 10 && drives.survival < .5) {
          const ratio = level / m.level;
          if (ratio < .6) merit -= 38;
          else if (ratio < .8) merit += 8;
          else if (ratio <= 1.2 && level <= m.level + 2 && (level <= m.level || c.pack()?.kitUses >= 3))
            merit += g.guid ? 55 : 20;
        }
        // Prior sightings support an exploration trip, never a stale
        // interaction target. Defer to local observations once in range.
        if (g.via === "observation" && !g.guid) {
          if (g.distance < 36 || state.sites[g.wcid + "/" + patch(g)]) continue;
          merit += Math.min(8, 3 + g.samples) * drives.exploration;
        }
        merit += 18 * drives.progression + 8 * drives.equipment + (known ? 5 : 0) -
          drives.survival * 12 * Math.max(0, (g.level || m.level) - m.level);
        if (!m.yields?.[g.wcid] && rules.listed[g.wcid]) merit += Math.min(8, Math.log2(rules.listed[g.wcid]));
      } else if (name === "recover/stamina") merit += 50 * drives.fatigue;
      else if (g.kind === "scout") merit += 38 * drives.exploration + 25 * drives.stagnation;
      else if (g.kind === "revisit") merit += 28 * drives.stagnation + 12 * drives.progression;
      else if (g.kind === "leave") merit += 35 * drives.mobility;
      // All the old goals remain in reserve, even if all experimental
      // routes prove infeasible. Critical transfers and retreat keep priority.
      const protectedGoal = g.kind === "leave" || g.kind === "retrace" || (g.quest && g.item) ||
        (g.kind === "shop" && (g.distance < 4 || g.restock)) || (m.exploreUntil > c.now && g.kind === "scout");
      const resume = continuing && trial.name === name && a?.plan.length < trial.remaining;
      const score = merit + (resume ? 40 : 0) + 14 * limit(expected) + 11 * drives.exploration * uncertainty +
        (revisit ? 16 : 0) - (parked && !protectedGoal ? 500 : 0) + (protectedGoal ? 100 : 0);
      options.push({ ...g, score, test: { name, ctx, ability, ...forecast } });
    }
    const unique = new Map();
    for (const g of options.sort((a,b) => b.score - a.score)) if (!unique.has(g.key)) unique.set(g.key, g);
    return skipComparison ? [...unique.values()] : compareOptions([...unique.values()], m, emit, drives, c.pack());
  }
  function begin(g, options, pose) {
    if (g.journey && g.kind === "scout") {
      const name = "journey";
      g = { ...g, comparison: undefined, test: { ...g.test, name,
        ...estimate(state, g.test.ctx, name, c.now, g.test.ability) } };
    }
    if (trial && g.test.name === trial.name && g.investigation?.plan.length < trial.remaining) {
      trial.remaining = g.investigation.plan.length;
      trial.outcome = null;
      emit("experiment-step", { id: trial.id, name: trial.name, key: g.key, plan: g.investigation.plan });
      return;
    }
    settle();
    const alternatives = new Map();
    for (const a of options) if (a.test.name !== g.test.name && !alternatives.has(a.test.name))
      alternatives.set(a.test.name, { name: a.test.name, score: a.score, expected: a.test.expected, parked: a.test.parked });
    beginComparison(m, g, emit);
    const rate = state.rate ?? 0;
    state.sequence = (state.sequence ?? state.trials) + 1;
    trial = { ...g.test, id: state.sequence, start: c.now, rate, before: snapshot(m, c.pack()),
      comparison: g.comparison, remaining: g.investigation?.plan.length, travelMs: 0, newEvidence: 0, spent: 0, consumed: 0 };
    if (trial.name === "depart" && m.roaming?.center && pose?.objCellId) {
      trial.center = m.roaming.center;
      trial.initialRadius = radius(pose, trial.center);
    }
    if (["scout","journey"].includes(trial.name) && pose?.objCellId && !isEnvCellId(pose.objCellId))
      trial.visits = m.metrics.discoveries;
    emit("experiment", { id: trial.id, ...g.test, rate, key: g.key, drives, score: g.score,
      evidence: g.via, comparison: g.comparison?.id, mode: g.comparison ? "compare" : g.test.revisit ? "revisit" :
        g.test.n ? "exploit" : "explore",
      plan: g.investigation?.plan, refs: g.refs, alternatives: [...alternatives.values()].slice(0, 5) });
  }
  function grounds(pose) {
    if (isEnvCellId(pose.objCellId)) return [];
    return rules.grounds.filter(p => p.level > 0 && p.level <= m.level + 3 &&
      distance({ ...p, z: pose.z }, pose) <= 300).map(p => ({ ...p, z: pose.z }));
  }
  return { observe, event, rank, begin, finish, settle, grounds, get drives() { return drives; },
    get onMission() { return !!trial?.remaining; } };
}
