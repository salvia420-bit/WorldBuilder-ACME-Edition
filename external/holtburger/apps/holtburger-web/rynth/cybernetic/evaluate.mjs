import { assignment, blockMs, newExperience, observer } from "./learning.js";

// This is also the invalidation set for a saved online observer. An
// ordinary run/end log after a save has no bearing on a field decision.
const observations="('session','arrival','decision','death','outcome','xp','field-lock','combat-yield','retreat')";

export function observationsCurrent(db,seq) {
  return Number.isSafeInteger(seq) && seq>0 &&
    db.prepare("SELECT type FROM events WHERE seq=?").get(seq)?.type==="sample" &&
    !db.prepare(`SELECT 1 FROM events WHERE seq>? AND type IN ${observations} LIMIT 1`).get(seq);
}

// Predict before each update. These are outcomes of actions actually
// taken. There is no logged propensity for unchosen actions, so this
// cannot estimate the XP rate of a different controller.
export function evaluate(db, cutoff = Infinity) {
  const model = newExperience(), groups = {};
  let n = 0, hits = 0;
  const loss = { constant: 0, perArm: 0, q: 0, contextual: 0 };
  const q = new Map();
  const collect = observer(model, ({ arm, x, reward, mean }) => {
    const group = groups[arm] ??= { n: 0, hits: 0, near: 0, nearHits: 0 };
    const state = [arm, x[1], +(x[2] > .5), +(x[3] >= .5)].join("/");
    // Tabular Q with terminal one-step returns (gamma=0). A nonzero
    // bootstrap would predict a different target from the other models.
    const old = q.get(state) ?? .5;
    const predictions = { constant: (hits + 1) / (n + 2), perArm: (group.hits + 1) / (group.n + 2),
      q: old, contextual: mean };
    for (const [key, value] of Object.entries(predictions)) loss[key] += (reward - value) ** 2;
    q.set(state, old + .15 * (reward - old));
    n++;
    hits += reward;
    group.n++;
    group.hits += reward;
    group.near += x[1];
    group.nearHits += x[1] * reward;
  });
  for (const { type, data } of db.prepare(`SELECT type,data FROM events WHERE type IN ${observations} ORDER BY seq`).iterate()) {
    const e = JSON.parse(data);
    if (e.at > cutoff) break;
    collect(type, e);
  }
  const brier = Object.fromEntries(Object.entries(loss).map(([key, sum]) => [key, n ? sum / n : null]));
  return { model, summary: { n, hits, brier, groups, shifts: model.shifts } };
}

// Count outcomes in their actual played-time block, including time spent
// walking or recovering, and retain the last partial block for inspection.
// Adjacent blocks share a world and inventory. Never infer a reward for
// an alternative action from these observations.
export function switchbacks(db) {
  const studies = [];
  let study, lastXp = 0, cursor = 0, kills = 0, high = 0;
  function interval(at) {
    const { block, active } = assignment("switchback", study.startMs, at);
    return study.blocks[block] ??= { block, active, playedMs: 0, xp: 0, kills: 0, deaths: 0,
      decisions: 0, reordered: 0, seekXp: 0, xpDryMs: 0, trades: 0 };
  }
  for (const { type, data } of db.prepare(`SELECT type, CASE WHEN type='sample'
    THEN json_object('at',data->>'at') ELSE data END data FROM events
    WHERE type IN ('run','session','decision','sample','activity','xp','death','confirmed') ORDER BY seq`).iterate()) {
    const e = JSON.parse(data);
    if (type === "run") {
      study = null;
      if (e.learning === "switchback") {
        cursor = e.learningStart;
        study = { startMs: cursor, blocks: [] };
        studies.push(study);
      }
      continue;
    }
    if (type === "session") kills = 0;
    if (study && Number.isFinite(e.at)) {
      while (cursor < e.at) {
        const w = interval(cursor);
        const end = Math.min(study.startMs + (w.block + 1) * blockMs, e.at);
        w.playedMs += end - cursor;
        w.xpDryMs += Math.max(0, end - Math.max(cursor, lastXp + 60000));
        cursor = end;
      }
      const w = interval(e.at);
      if (type === "xp") w.xp += Math.max(0, e.total - high);
      if (type === "activity") w.kills += Math.max(0, e.kills - kills);
      if (type === "death") w.deaths++;
      if (type === "confirmed" && ["buy", "sell"].includes(e.kind)) w.trades++;
      if (type === "decision") {
        w.decisions++;
        if (e.experiment?.reordered) w.reordered++;
        if (e.experiment?.seekXp) w.seekXp++;
      }
    }
    if (type === "xp" && e.total > high) { high = e.total; lastXp = e.at; }
    if (type === "activity") kills = e.kills;
  }
  return studies;
}
