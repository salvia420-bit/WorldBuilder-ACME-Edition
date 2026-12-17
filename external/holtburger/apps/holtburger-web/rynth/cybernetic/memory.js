// The only clock persisted in a campaign is *played* time. Overnight pauses
// or a long login do not accrue stalls or silently expire an in-flight order.
export function freshMemory(seed) {
  return {
    seed: seed >>> 0, elapsed: 0, progress: 0, taskProgress: 0,
    places: {}, seen: {}, visits: {}, cooldown: {}, quests: {}, pending: null,
    metrics: { xp: 0, kills: 0, loot: 0, deaths: 0, raises: 0, rewards: 0, purchases: 0,
      sales: 0, discoveries: 0, recoveries: 0, stalledMs: 0, longestGap: 0 },
  };
}

export function random(memory) {
  memory.seed = (Math.imul(memory.seed, 1664525) + 1013904223) >>> 0;
  return memory.seed / 4294967296;
}

export function progress(memory, strategic = true) {
  memory.taskProgress = memory.elapsed;
  if (strategic) memory.progress = memory.elapsed;
}

export function observe(memory, stats, dt, emit) {
  const m = memory.metrics;
  const gap = memory.elapsed - memory.progress;
  memory.elapsed += dt;
  m.longestGap = Math.max(m.longestGap, gap + dt);
  m.stalledMs += Math.min(dt, Math.max(0, gap + dt - 120000));
  if (memory.lastXp != null && stats.totalXp > memory.lastXp) {
    const gain = stats.totalXp - memory.lastXp;
    m.firstXpMs ??= memory.elapsed;
    m.lastXpMs = memory.elapsed;
    if (memory.lossAt != null && memory.recoveringSince == null) {
      m.lastDeathToXpMs = memory.elapsed - memory.lossAt;
      emit("post-death-xp", { duration: m.lastDeathToXpMs, gain });
      memory.lossAt = null;
    }
    memory.creditAfter = memory.elapsed + 1500;
    progress(memory);
    // The sheet can change before the NPC reply. Flag the timing
    // without inferring which quest paid or whether a give succeeded.
    const contact=memory.pending?.sent &&
      ["talk","give","show","exchange"].includes(memory.pending.kind);
    emit("xp", { gain, level: stats.level, total: stats.totalXp, ...(contact && {contact:true}) });
  }
  // ACE can publish a transient zero before its first full login snapshot.
  memory.lastXp = Math.max(memory.lastXp ?? 0, stats.totalXp);
  // Campaign accounts start at level one with zero earned XP.
  memory.initialXp ??= memory.firstLevel === 1 ? 0 : stats.totalXp;
  m.xp = memory.lastXp - memory.initialXp;
  memory.firstLevel ??= stats.level;
  memory.level = Math.max(memory.level || 0, stats.level);
}

export function stage(memory) {
  const idle = memory.elapsed - memory.progress;
  return idle >= 900000 ? "diagnose" : idle >= 300000 ? "relocate"
    : idle >= 120000 ? "replan" : "work";
}

// A successful visit, a dry visit and an impossible path have different
// implications. Keep them distinct even if the current policy ignores history.
export function record(memory, key, outcome, duration, gain = 0) {
  const row = memory.places[key] ??= { success: 0, failures: 0, deaths: 0, reward: 0, streak: 0 };
  row.at = memory.elapsed;
  row.outcome = outcome;
  row.cost = row.cost == null ? duration : row.cost * .7 + duration * .3;
  if (outcome === "success") {
    row.success++;
    row.streak = 0;
    row.reward = row.reward * .7 + gain * .3;
  } else {
    row.failures++;
    row.streak++;
    if (outcome === "death") {
      row.deaths++;
      row.lastDeath = memory.elapsed;
    }
  }
  if (row.streak >= 3 || outcome === "death")
    memory.cooldown[key] = Math.max(memory.cooldown[key] || 0, memory.elapsed + 120000);
}

export function utility(goal, memory, adaptive) {
  if ((memory.cooldown[goal.key] ?? 0) > memory.elapsed) return -Infinity;
  const r = adaptive && memory.places[goal.key];
  const reliability = r ? (2 + r.success) / (3 + r.success + r.failures) : 2 / 3;
  // Count all deaths in the record, but prefer recent evidence and avoid
  // abandoning a viable site forever after one bad encounter.
  const recent = r?.lastDeath == null ? 0 : Math.max(0, 1 - (memory.elapsed - r.lastDeath) / 600000);
  const risk = r ? 20 * recent + 8 * Math.min(3, r.streak) : 0;
  const arrived = goal.kind === "shop" && goal.guid && goal.distance < 2.7;
  const time = goal.distance / 5 + (r && !arrived ? r.cost / 2000 : 0);
  return goal.priority + reliability * (goal.reward + (r ? Math.min(30, r.reward) : 0))
    + (r ? 0 : 6) - risk - time;
}
