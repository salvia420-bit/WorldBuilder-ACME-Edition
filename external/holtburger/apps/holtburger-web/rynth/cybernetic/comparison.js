// Short, within-character comparisons of similarly ranked field options.
// Plan both arms before the first walk. The alternative must independently
// qualify again, in the same context, before receiving any credit.
import { isEnvCellId } from "../nav_frame.js";
const eligible = g => ["scout", "hunt", "revisit"].includes(g.kind) && !g.quest && !g.investigation &&
  !g.test.parked && !g.test.revisit && g.distance <= 120 && !isEnvCellId(g.objCellId);

export function compareOptions(options, memory, emit, drives, pack) {
  const s = memory.research, now = memory.elapsed, first = options[0];
  const pair = s.pair;
  if (pair && (now - pair.at > 90000 || memory.level !== pair.level || memory.metrics.deaths !== pair.deaths ||
      memory.metrics.upgrades !== pair.upgrades)) {
    emit("comparison-censored", { id: pair.id, reason: now - pair.at > 90000 ? "expired" : "capability or death" });
    delete s.pair;
    return options;
  }
  if (!first) return options;
  const ctx = first.test.ctx;
  if (pair && pair.ctx !== ctx) {
    emit("comparison-censored", { id: pair.id, reason: "context changed" });
    delete s.pair;
    return options;
  }
  if (!eligible(first) || !memory.quests.earlyExit || memory.roaming?.departing ||
      memory.roaming?.avoidUntil > now || memory.withdrawing || memory.assignment ||
      memory.exploreUntil > now || s.compareAfter > now) return options;
  // A scarce kit or two free slots can last for an entire outing. In
  // that context compare only live, nearby opportunities when the
  // character is healthy, mobile and making progress. Keep the existing
  // scouting and revisiting experiments exclusive to steady conditions.
  const short = ctx === "field/short" && drives?.survival <= .28 && drives.mobility < .65 &&
    drives.stagnation < .45 && pack?.free > 0 && !memory.burdenHold;
  if (ctx !== "field/steady" && !short) return options;
  const qualifies = g => eligible(g) && g.test.ctx === ctx && (!short ||
    (g.kind === "hunt" && g.guid && g.distance <= 60 && !g.search && !g.nest));
  if (!qualifies(first)) return options;
  const close = options.filter(g => qualifies(g) && g.score >= first.score - 16);
  let selected, proposal;
  if (pair) {
    selected = close.find(g => g.test.name === pair.second);
    if (!selected || !pair.result) return options;
    proposal = { id: pair.id, phase: 2 };
  } else {
    const other = close.find(g => g.test.name !== first.test.name);
    if (!other || s.trials < 2) return options;
    const id = (s.serial || 0) + 1;
    // Alternate incumbent-first and challenger-first to reduce order bias.
    const [a, b] = id % 2 ? [first, other] : [other, first];
    selected = a;
    proposal = { id, ctx, phase: 1, first: a.test.name, second: b.test.name, at: now, level: memory.level,
      deaths: memory.metrics.deaths, upgrades: memory.metrics.upgrades };
  }
  // The router may still reject this path. Only begin() commits the pair.
  return [{ ...selected, comparison: proposal }, ...options.filter(g => g !== selected)];
}

export function beginComparison(memory, g, emit) {
  if (g.comparison?.phase !== 1) return;
  memory.research.serial = g.comparison.id;
  memory.research.pair = { ...g.comparison };
  emit("comparison-start", g.comparison);
}

export function endComparison(memory, trial, result, update, emit) {
  const s = memory.research, pair = s.pair;
  if (!pair || pair.id !== trial.comparison?.id) return;
  if (result.death || update.drift || memory.level !== pair.level || memory.metrics.upgrades !== pair.upgrades ||
      memory.elapsed - pair.at > 90000) {
    emit("comparison-censored", { id: pair.id, reason: "conditions changed" });
    delete s.pair;
    return;
  }
  const summary = { id: trial.id, name: trial.name, reward: update.reward, xp: result.xp, elapsedMs: result.elapsedMs };
  if (trial.comparison.phase === 1) { pair.result = summary; return; }
  const delta = summary.reward - pair.result.reward;
  const winner = Math.abs(delta) < .1 ? null : delta > 0 ? summary : pair.result;
  emit("comparison-result", { id: pair.id, first: pair.result, second: summary, delta, preferred: winner?.name });
  // Both options already updated the Q table. Keep this paired evidence
  // separate to avoid counting either observation twice.
  delete s.pair;
  s.compareAfter = memory.elapsed + 30000;
}
