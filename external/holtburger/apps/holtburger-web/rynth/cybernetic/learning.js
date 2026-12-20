// One observation per selected outdoor goal. An XP opportunity and a
// confirmed kill of the requested creature answer different questions.
// This module never sees an object GUID or calls a host action.
const sources = ["live", "memory", "atlas"];
const width = 4;
const ridge = 2;
const clip = x => Math.min(1, Math.max(0, x));

export function origin(g) {
  return g.trail ? "trail" : g.kind === "revisit" ? "history" :
    g.guid ? "live" : g.at != null ? "memory" : g.via ? "atlas" : "geometry";
}

function context(g, source, gap) {
  if (!g.objCellId || (g.objCellId & 65535) >= 256 || !(g.distance >= 0 && Number.isFinite(g.distance))) return;
  const arm = g.kind === "hunt" && sources.includes(source) ? source :
    ["scout", "revisit"].includes(g.kind) ? g.kind : null;
  if (!arm) return;
  return { arm, x: [1, +(g.distance < 24), clip(g.distance / 120), clip(gap / 120000)] };
}

export const newExperience = () => ({ version: 1, arms: {}, count: 0, hits: 0, shifts: 0 });

// Alternate AB and BA pairs on one character. The assignment is fixed
// before seeing any outcomes and never interrupts a walk in progress.
export const blockMs = 180000;
export function assignment(mode, start, now) {
  if (mode !== "switchback") return { active: mode === "active" };
  const block = Math.floor(Math.max(0, now - start) / blockMs);
  return { active: [1, 2].includes(block % 4), block };
}

function freshArm() {
  return { n: 0, hits: 0, a: Array.from({ length: width }, (_, i) =>
    Array.from({ length: width }, (_, j) => i === j ? ridge : 0)),
    b: Array(width).fill(0), mean: 0, sum: 0, low: 0, since: 0 };
}

const dot = (a, b) => a.reduce((total, v, j) => total + v * b[j], 0);

// LinUCB with a separate ridge regression per observation source. Solve
// L y = x and L z = b for A = L Lᵀ. Then y·z is the estimate relative to
// the 0.5 prior and y·y is the squared uncertainty radius.
function estimate(model, { arm, x }) {
  const { a, b } = model.arms[arm] || freshArm();
  const l = [], y = [], z = [];
  for (let i = 0; i < width; i++) {
    l[i] = [];
    for (let j = 0; j <= i; j++) {
      let v = a[i][j];
      for (let k = 0; k < j; k++) v -= l[i][k] * l[j][k];
      l[i][j] = i === j ? Math.sqrt(v) : v / l[j][j];
    }
    y.push((x[i] - dot(y, l[i])) / l[i][i]);
    z.push((b[i] - dot(z, l[i])) / l[i][i]);
  }
  const mean = clip(.5 + dot(y, z));
  return { mean, upper: clip(mean + .18 * Math.sqrt(dot(y, y))) };
}

function learn(model, pending, reward) {
  const { arm, x, mean } = pending;
  const s = model.arms[arm] ??= freshArm();
  // Page-Hinkley on overprediction. A sustained shortfall discounts
  // old evidence for this arm only. Keep the ridge and lifetime counts.
  const error = mean - reward;
  s.mean += (error - s.mean) / ++s.since;
  s.sum = .99 * s.sum + error - s.mean - .03;
  s.low = Math.min(s.low, s.sum);
  const shift = s.since >= 30 && s.sum - s.low > 6;
  if (shift) {
    s.since = s.mean = s.low = s.sum = 0;
    model.shifts++;
  }
  for (let i = 0; i < width; i++) {
    if (shift) s.b[i] *= .25;
    s.b[i] += (reward - .5) * x[i];
    for (let j = 0; j < width; j++) {
      if (shift) s.a[i][j] = s.a[i][j] * .25 + (i === j ? ridge * .75 : 0);
      s.a[i][j] += x[i] * x[j];
    }
  }
  s.n++;
  s.hits += reward;
  model.count++;
  model.hits += reward;
  return shift;
}

// Replay and live training share this exact event boundary. A session
// change or portal censors a pending observation. Death ends the trial
// with the same label as any trip that produced no XP before it ended.
export function observer(model, record = () => {}, lastXp = 0) {
  let pending, player=false;
  function finish(at,hit) {
    const trial=pending;
    pending=null;
    const shift=learn(model,trial,+hit);
    record({...trial,reward:+hit,duration:at-trial.at,shift});
  }
  return (type, e) => {
    if (type === "session") player=e.variant==="player";
    if (type === "session" || type === "arrival") pending = null;
    if (type === "xp") lastXp = e.at;
    // Combat interrupts a player's outdoor walk at acquisition. Its XP
    // cannot have arrived yet. Follow just that lock, within the original
    // 30 seconds. Sheet changes alone cannot pay for an interrupted walk.
    if (pending?.contactAt!=null) {
      if (type==="field-lock" && !pending.contactType && e.at===pending.contactAt && e.wcid>0) {
        pending.contactType=e.wcid;
        return;
      }
      if (type==="combat-yield") {
        const hit=pending.contactType>0 && e.wcid===pending.contactType &&
          e.gain>0 && e.at>pending.contactAt && e.at-pending.at<=30000;
        return finish(e.at,hit);
      }
      if (!["death","retreat","decision","field-lock"].includes(type)) return;
      finish(e.at,false);
    }
    if (type === "decision") {
      pending = null;
      // Both a withdrawal and a directed journey deliberately pass up
      // local XP. Their outcomes belong to the longer experiments.
      if (e.retreat || e.journey || e.conserve) return;
      const ctx = context(e, e.source, e.at - lastXp);
      if (ctx) pending = { ...ctx, ...estimate(model, ctx), at: e.at, key: e.key };
      return;
    }
    if (!pending) return;
    const dt = e.at - pending.at;
    if (player && type==="outcome" && e.key===pending.key && e.outcome==="contact" &&
        (pending.arm==="scout" || pending.arm==="revisit") && dt>=0 && dt<30000) {
      pending.contactAt=e.at;
      return;
    }
    const hit = type === "xp" && e.gain > 0 && dt > 0 && dt <= 30000;
    if (!hit && type !== "death" && !(type === "outcome" && e.key === pending.key)) return;
    finish(e.at,hit);
  };
}

// Scoring operates inside the set of eligible field goals. It cannot
// revive a rejected route or create a target. Never demote urgent work.
export function prioritize(options, model, gap, active) {
  const first = options[0];
  if (!first || !context(first, origin(first), gap)) return options;
  const scores = new Map();
  for (const g of options) {
    const ctx = context(g, origin(g), gap);
    if (!ctx) continue;
    const { mean, upper } = estimate(model, ctx);
    const adjustment = 24 * (upper - .5);
    g.forecast = { arm: ctx.arm, mean, upper, adjustment, observations: model.arms[ctx.arm]?.n || 0 };
    scores.set(g, g.score + adjustment);
  }
  const ranked = [...scores.keys()].sort((a, b) => scores.get(b) - scores.get(a));
  if (ranked[0] !== first) {
    const selected = active ? ranked[0] : first;
    selected.forecast.alternative = active ? first.forecast.arm : ranked[0].forecast.arm;
    selected.forecast.changed = true;
  }
  if (!active) return options;
  let i = 0;
  return options.map(g => scores.has(g) ? ranked[i++] : g);
}
