import { evaluate, switchbacks } from "./evaluate.mjs";

// Played-time windows include completely quiet intervals. Use the cumulative
// XP high-water mark so that a partial snapshot after login adds no XP.
const interval = 600000;
export function progressHistory(elapsed, initial, events) {
  const windows = Array.from({ length: Math.ceil(elapsed / interval) }, (_, i) => ({
    startMs: i * interval, endMs: Math.min(elapsed, (i + 1) * interval),
    xp: 0, kills: 0, loot: 0, lootMs: 0, deaths: 0, respawns: 0,
  }));
  const afterDeaths = [];
  if (!windows.length) return { windows, afterDeaths };
  let high = initial, kills = 0, loot = 0, lastSample;
  for (const { type, data } of events) {
    const e = JSON.parse(data);
    if (type === "sample") {
      // Approximate time in Loot from adjacent observations. Split at
      // window boundaries, including an interval without any pickups.
      if (lastSample?.action === "Loot") {
        for (let t = lastSample.at; t < Math.min(elapsed, e.at);) {
          const part = windows[Math.floor(t / interval)];
          const end = Math.min(part.endMs, e.at);
          part.lootMs += end - t;
          t = end;
        }
      }
      lastSample = e;
      continue;
    }
    const w = windows[Math.max(0, Math.ceil(e.at / interval) - 1)];
    if (!w) continue;
    if (type === "xp" && e.total > high) {
      w.xp += e.total - high;
      high = e.total;
      // A final hit can pay out before the lifestone arrival. It still
      // counts towards total XP but says nothing about recovery.
      const last = afterDeaths.at(-1);
      if (last?.respawnMs != null && last.nextXpMs == null) last.nextXpMs = e.at;
    }
    if (type === "session") {
      kills = loot = 0;
      lastSample = undefined;
      // A new session can be automatic or manual. Keep it visible when
      // attributing recovery instead of treating both as uninterrupted.
      const last = afterDeaths.at(-1);
      if (last && last.nextXpMs == null) last.resumedMs ??= e.at;
    }
    if (type === "activity") {
      w.kills += Math.max(0, e.kills - kills);
      w.loot += Math.max(0, e.loot - loot);
      kills = e.kills;
      loot = e.loot;
    }
    if (type === "death") {
      w.deaths++;
      afterDeaths.push({ deathMs: e.at, respawnMs: null, nextXpMs: null });
    }
    if (type === "respawn") {
      w.respawns++;
      const last = afterDeaths.at(-1);
      if (last) last.respawnMs ??= e.at;
    }
  }
  return { windows, afterDeaths };
}

// Export only experimental results. Do not copy a full run config, character
// name, account, server messages, object GUIDs or live positions into the file.
function select(row, keys) {
  return Object.fromEntries(keys.filter(key => row[key] != null).map(key => [key, row[key]]));
}

export function trialEvidence(store, sources) {
  const r = store.report();
  if (r.running) throw new Error("Pause the campaign before exporting " + r.id);
  const row = select(r, [
    "id", "variant", "autonomous", "seed", "town", "profession", "academy", "seconds", "level", "xp", "exitXp",
    "xpExcludingExit", "firstXpMs", "lastXpMs", "kills", "loot", "deaths", "raises", "purchases",
    "sales", "rewards", "merges", "packMoves", "recalls", "upgrades", "combatRaises", "lootPauses", "unspent", "discoveries", "longestGap", "stalledMs", "objectives",
  ]);
  for (const { data } of store.db.prepare("SELECT data FROM events WHERE type='run' ORDER BY seq").all()) {
    for (const { name, sha256 } of JSON.parse(data).sources || [])
      if (!sources.some(s => s.name === name && s.sha256 === sha256)) sources.push({ name, sha256 });
  }
  const installs = store.db.prepare("SELECT data FROM events WHERE type='controller-build' ORDER BY seq").all()
    .map(({ data }) => select(JSON.parse(data), ["at", "policy", "wasmSha256"]));
  if (installs.length) row.installs = installs;
  if (r.research) row.research = r.research;
  const evaluation = evaluate(store.db).summary;
  if (evaluation.n) row.evaluation = evaluation;
  const studies = switchbacks(store.db);
  if (studies.length) row.switchbacks = studies;
  row.policies = [...new Set([...r.runs, ...installs].map(run => run.policy).filter(Boolean))];
  // A resumed character may span multiple policies. Preserve the cumulative
  // counters at each clean stop, even if a ten-minute window spans a change.
  if (r.runs.length > 1 && row.policies.length) {
    row.stops = store.db.prepare(`SELECT data,
      (SELECT data->>'policy' FROM events WHERE type='run' AND seq<e.seq ORDER BY seq DESC LIMIT 1) policy,
      (SELECT data FROM events WHERE type='sample' AND seq<e.seq ORDER BY seq DESC LIMIT 1) sample
      FROM events e WHERE type='end' ORDER BY seq`).all().map(({ data, policy, sample }) => ({
        policy, ...select(JSON.parse(sample) || {}, ["at", "unspent"]),
        ...select(JSON.parse(data), ["level", "xp", "kills", "loot", "deaths", "respawns", "raises",
          "combatRaises", "lootPauses", "merges", "packMoves", "recalls", "purchases", "sales", "discoveries", "stalledMs", "longestGap"]),
      }));
  }
  row.sessions = Object.fromEntries(r.sessions.map(s => [s.type, s.n]));
  row.decisions = {};
  for (const { source, n } of r.decisions) {
    const key = source ?? "unknown";
    row.decisions[key] = (row.decisions[key] || 0) + n;
  }
  row.windows = r.windows;
  row.afterDeaths = r.afterDeaths;
  // A yield is a same-tick XP change alongside a single observed kill.
  // Preserve variation (some hits include small skill awards) and counts.
  const payouts = store.db.prepare(`SELECT data->>'wcid' wcid, data->>'gain' gain, count(*) n
    FROM events WHERE type='combat-yield' GROUP BY 1,2 ORDER BY 1,n DESC,2`).all();
  if (payouts.length) row.payouts = payouts;
  const sheets = store.db.prepare("SELECT data FROM events WHERE type='development' ORDER BY seq").all();
  if (sheets.length) {
    const keys = ["at", "health", "stamina", "endurance", "quickness", "defense", "heavy", "shield",
      "dirty", "enduranceRanks", "quicknessRanks", "dirtyRanks"];
    row.development = [sheets[0], sheets.at(-1)].map(s => select(JSON.parse(s.data), keys));
  }
  const events = store.db.prepare(`SELECT seq,type,data FROM events WHERE type IN
    ('death','respawn','arrival','xp','refresh','landing-mismatch','stage','shop-skip','shop-in-reach',
     'task-start','task-kill','task-sighting','task-count','task-end','sheet-fallback','sheet-current',
     'trinket','journey','gate-level','den-chest','warden-verified',
     'supply-assessed','supply-outcome','load-hold','load-clear','loot-walk-ended','continue-return','continue-shop','operator-probe') OR
    (type='confirmed' AND data->>'kind' IN ('give','portal','merge')) OR
    (type IN ('confirmed','unconfirmed') AND data->>'kind' IN
      ('shop','buy','sell','recall','cram','equip','unwear','removeHead','exchange','unlock','open','retrieve','travel','show')) OR
    (type='approach' AND data->>'source'='buildings') OR
    (type='decision' AND (data->>'kind' IN ('retrace','revisit','shop') OR data->>'counter'=1)) OR
    (type='outcome' AND (data->>'key' LIKE 'retrace:%' OR data->>'key' LIKE 'revisit:%'
      OR data->>'key' LIKE 'shop:%')) ORDER BY seq`).all();
  // Preserve first and last XP events, level changes and the first XP after
  // each death. Ten-minute windows cover the rest of an extended session.
  const lastXp = events.findLast(e => e.type === "xp");
  row.milestones = [];
  let level;
  const recovered = new Set(r.afterDeaths.map(d => d.nextXpMs));
  for (const event of events) {
    const data = JSON.parse(event.data);
    if (event.type === "xp") {
      if (events.length > 60 && data.level === level && data.gain < 10000 && !recovered.has(data.at) && event !== lastXp) continue;
      level = data.level;
    }
    if (event.type === "outcome") data.kind = data.key.split(":")[0];
    // The acknowledgement has no payout. Keep the request's starting
    // balance and the first saved observation after its verification.
    let trade;
    if (event.type === "confirmed" && ["sell", "buy"].includes(data.kind)) {
      const order = store.db.prepare(`SELECT data->>'wcid' wcid,data->>'coins' before FROM events
        WHERE type='issue' AND data->>'kind'=? AND seq<? ORDER BY seq DESC LIMIT 1`).get(data.kind, event.seq);
      const sample = store.db.prepare(`SELECT json_extract(data,'$.pack.pyreals') coins FROM events
        WHERE type='sample' AND seq>? ORDER BY seq LIMIT 1`).get(event.seq);
      if (order && Number.isFinite(sample?.coins)) trade = { wcid: order.wcid, coinsBefore: order.before, coinsAfter: sample.coins };
    }
    row.milestones.push({ event: event.type,
      ...trade,
      ...(event.type === "trinket" ? select(data, ["active", "xpSpell", "difficulty", "lore", "equipped", "mana"]) : {}),
      ...(event.type === "confirmed" && data.kind === "equip" ?
        select(data, ["wcid", "mask", "before", "value", "skill"]) : {}),
      ...(["journey", "gate-level", "den-chest", "warden-verified"].includes(event.type) ?
        select(data, ["id", "phase", "reason", "xp", "kills", "min", "max", "wcid", "locked", "matched"]) : {}),
      ...(event.type.startsWith("task-") ?
        select(data, ["task", "reason", "kills", "deaths", "count", "reward", "xp", "after", "wcid"]) : {}),
      ...(event.type === "approach" ? { source: data.source, purpose: data.key.split(":")[0],
        waypoints: data.via.length, ...select(data, ["stalled"]) } : {}),
      ...(event.type === "decision" && Number.isFinite(data.distance) ? { distanceM: Math.round(data.distance) } : {}),
      ...(event.type.startsWith("continue-") && Number.isFinite(data.remaining) ? { remainingM: Math.round(data.remaining) } : {}),
      ...select(data, ["at", "level", "gain", "total", "duration", "kind", "counter", "stock", "outcome", "state", "burden"]),
      ...(event.type.startsWith("supply-") ? select(data,
        ["wcid", "itemType", "usable", "booster", "boost", "special", "identified", "reduced", "delta", "restored",
          "beforeUses", "remaining", "failed"]) : {}) });
  }
  return row;
}

// Keep each event on its own line in journal diffs.
export function formatTrials(sources, trials) {
  const blocks = trials.map(({ stops, windows, afterDeaths, milestones, ...row }) => {
    const lines = Object.entries(row).map(([key, value]) => JSON.stringify(key) + ": " + JSON.stringify(value));
    for (const [name, entries] of Object.entries({ stops, windows, afterDeaths, milestones })) {
      if (!entries) continue;
      const body = entries.length ? "\n        " + entries.map(e => JSON.stringify(e)).join(",\n        ") + "\n      " : "";
      lines.push(JSON.stringify(name) + ": [" + body + "]");
    }
    return "    {\n      " + lines.join(",\n      ") + "\n    }";
  });
  return '{\n  "sources": ' + JSON.stringify(sources) + ',\n  "trials": [\n' + blocks.join(",\n") + '\n  ]\n}';
}
