// A sanitized report of chosen options. Never impute a result for an
// untried alternative, an orphaned event, or an interrupted observation.
const fields = (e, keys) => Object.fromEntries(keys.split(" ").filter(k => e[k] != null).map(k => [k,e[k]]));
const rounded = n => Math.round(1000 * n) / 1000;

export function findings(db) {
  const totals = new Map();
  const grounds = new Map();
  function label(name) {
    if (!name?.startsWith("ground/")) return name;
    if (!grounds.has(name)) grounds.set(name, "ground/" + (grounds.size + 1));
    return grounds.get(name);
  }
  const started = new Map(), plans = [], comparisons = [], investments = [];
  const result = { started: 0, completed: 0, compared: 0, censoredPairs: 0, deferred: 0, revisits: 0,
    shifts: 0, observedSites: 0, modes: {}, strategies: [], plans, comparisons, investments, departures: [],
    huntMatches: 0, incidentalKills: 0, locks: {} };
  const rows = db.prepare(`SELECT type,data FROM events WHERE type IN
    ('run','session','experiment','experiment-result','experiment-step','development-result','development-censored',
    'comparison-result','comparison-censored','habitat','departure-result','hunt-result','field-lock') ORDER BY seq`);
  for (const { type, data } of rows.iterate()) {
    const e = JSON.parse(data);
    if (type === "session" || type === "run") started.clear();
    if (type === "habitat") result.observedSites++;
    if (type === "departure-result") result.departures.push(fields(e, "at metres elapsedMs outcome"));
    if (type === "hunt-result") result[e.matched ? "huntMatches" : "incidentalKills"]++;
    if (type === "field-lock" && Number.isFinite(e.metres)) {
      const key = e.departing ? "departing" : e.goal || "idle";
      const row = result.locks[key] ??= { n: 0, maxMetres: 0 };
      row.n++;
      row.maxMetres = rounded(Math.max(row.maxMetres, e.metres));
    }
    if (type === "comparison-result") {
      result.compared++;
      comparisons.push({ id: e.id, delta: rounded(e.delta), preferred: label(e.preferred),
        options: [e.first,e.second].map(a => ({ ...fields(a, "id reward xp elapsedMs"), name: label(a.name) })) });
    }
    if (type === "comparison-censored") result.censoredPairs++;
    if (type === "development-censored") result.censoredInvestments = (result.censoredInvestments || 0) + 1;
    if (type === "development-result") investments.push({ ...fields(e, "at ctx role duration xp deaths upgrades raises spent"),
      costs: fields(e.costs, "survival progression resources mobility equipment"), reward: rounded(e.reward) });
    if (type === "experiment") {
      result.started++;
      if (e.mode) result.modes[e.mode] = (result.modes[e.mode] || 0) + 1;
      if (e.revisit) result.revisits++;
      const entry = { name: e.name, ctx: e.ctx };
      if (e.plan) {
        entry.plan = { ...fields(e,"id at name refs"), steps: e.plan.map(p => fields(p, "action name need produces")),
          alternatives: e.alternatives.map(a => label(a.name)), executed: [e.plan[0].action] };
        plans.push(entry.plan);
      }
      started.set(e.id,entry);
    }
    if (type === "experiment-step") started.get(e.id)?.plan?.executed.push(e.plan[0].action);
    if (type !== "experiment-result") continue;
    const entry = started.get(e.id);
    if (!entry || entry.name !== e.name || entry.ctx !== e.ctx) throw new Error("Unmatched experiment result " + e.id);
    started.delete(e.id);
    if (entry.plan) entry.plan.observed = fields(e,"elapsedMs outcome xp upgrades milestones");
    result.completed++;
    if (e.until > e.at) result.deferred++;
    if (e.drift) result.shifts++;
    const key = e.ctx + "/" + e.name;
    if (!totals.has(key)) totals.set(key, { name: label(e.name), context: e.ctx, trials: 0, deaths: 0, failures: 0, reward: 0 });
    const row = totals.get(key);
    row.trials++;
    row.deaths += +e.death;
    row.failures += +e.failure;
    row.reward += e.reward;
    for (const k of ["elapsedMs","travelMs","recoveryMs","stalledMs","consumed","spent","xp","kills",
      "trades","upgrades","newEvidence","opportunityXp","information"])
      row[k] = (row[k] || 0) + e[k];
    if (e.coins != null) row.netCoins = (row.netCoins || 0) + e.coins;
  }
  for (const { reward,...r } of totals.values()) {
    result.strategies.push({ ...r, opportunityXp: rounded(r.opportunityXp), information: rounded(r.information),
      meanReward: rounded(reward / r.trials) });
  }
  result.unresolved = result.started - result.completed;
  return result;
}
